use super::*;
pub struct Budget {
    pub nodes: usize,
    pub depth: usize,
    pub time: Duration,
}
#[derive(Clone, Copy, Serialize)]
pub struct Node {
    pub depth: usize,
    pub field_unknown: bool,
}
#[derive(Serialize)]
pub struct Snapshot {
    window: Window,
    id: u64,
    compact: Vec<Node>,
    pub truncated: bool,
}
impl Snapshot {
    /// Input is read-only, preorder. A blocked provider belongs on an isolated
    /// worker. The receiver below bounds even a non-returning next() call.
    pub fn walk(
        window: Window,
        id: u64,
        b: Budget,
        source: impl Iterator<Item = Node> + Send + 'static,
    ) -> Self {
        let end = Instant::now() + b.time.min(Duration::from_millis(500));
        let mut s = Self {
            window,
            id,
            compact: vec![],
            truncated: true,
        };
        let count = b.nodes.min(2048);
        if count == 0 || !window.valid() || id == 0 {
            return s;
        }
        let (tx, rx) = std::sync::mpsc::sync_channel(0);
        let depth = b.depth.min(32);
        if std::thread::Builder::new()
            .spawn(move || {
                if dpi::use_per_monitor_v2_for_current_thread().is_err() {
                    return;
                }
                for node in source.take(count) {
                    if Instant::now() >= end || node.depth > depth || tx.send(Some(node)).is_err() {
                        return;
                    }
                }
                let _ = tx.send(None);
            })
            .is_err()
        {
            return s;
        }
        while s.compact.len() < count && Instant::now() < end {
            match rx.recv_timeout(end.saturating_duration_since(Instant::now())) {
                Ok(Some(n)) if n.depth <= s.compact.last().map_or(0, |x| x.depth + 1) => {
                    s.compact.push(n)
                }
                Ok(None) => {
                    s.truncated = false;
                    break;
                }
                _ => break,
            }
        }
        s
    }
    pub fn unique(&self) -> bool {
        !self.truncated && self.compact.len() == 1 && !self.compact[0].field_unknown
    }
    pub fn valid(&self, t: ElementToken, current: Window) -> bool {
        self.window == current
            && t.window == current
            && t.snapshot == self.id
            && t.index < self.compact.len()
    }
    pub fn page(&self, offset: usize, limit: usize, scope: Option<ElementToken>) -> &[Node] {
        let nodes = if let Some(t) = scope {
            if !self.valid(t, self.window) {
                return &[];
            }
            let children = &self.compact[t.index + 1..];
            &children[..children
                .iter()
                .take_while(|n| n.depth > self.compact[t.index].depth)
                .count()]
        } else {
            &self.compact
        };
        let tail = nodes.get(offset..).unwrap_or_default();
        &tail[..tail.len().min(limit).min(128)]
    }
}
/// A trusted one-shot window provider must supply acquisition time, not receipt time.
/// None denotes missing provenance, including any desktop crop.
#[derive(Clone)]
pub struct Frame {
    pub source: Option<Window>,
    pub at: Instant,
    pub hash: u64,
    pub anchors: Vec<u64>,
}
pub fn stable(w: Window, hidden: Instant, a: &Frame, b: &Frame, previous: &[u64]) -> bool {
    let n = a.anchors.len();
    if !w.valid()
        || a.source != Some(w)
        || b.source != Some(w)
        || a.at < hidden
        || a.at >= b.at
        || a.hash == 0
        || a.hash != b.hash
        || a.anchors != b.anchors
        || !(3..=256).contains(&n)
        || previous.len() > 256
    {
        return false;
    }
    let mut seen = std::collections::BTreeSet::new();
    if !a.anchors.iter().all(|x| *x != 0 && seen.insert(x)) {
        return false;
    }
    previous.is_empty() || (2..n.min(previous.len())).any(|k| previous.ends_with(&a.anchors[..k]))
}
pub struct Page<'a> {
    pub hidden: Instant,
    pub previous_anchors: &'a [u64],
    /// On recovery, query the last receipt and start a fresh collection.
    pub recovery: Option<(u64, u64)>,
}
impl Engine {
    pub fn capture(
        &mut self,
        a: &Action,
        mut g: Grant,
        mut read: impl FnMut() -> Observation,
        page: Page<'_>,
        acquire: impl FnMut(Instant) -> Option<Frame> + Send + 'static,
    ) -> (Receipt, Option<Frame>) {
        let start = Instant::now();
        g.deadline = g.deadline.min(start + Duration::from_millis(750));
        let deadline = g.deadline;
        let control = self.control.clone();

        let key = self.key;
        let checkpoint = std::cell::Cell::new(None);
        let digest = |anchors: &[u64]| {
            mac(
                &key,
                &serde_json::to_vec(&(
                    a.target.window.instance,
                    a.target.window.pid,
                    a.target.window.hwnd,
                    anchors,
                ))
                .ok()?,
            )
            .ok()
        };
        let (collection, number, previous) = match a.op {
            Op::Capture {
                capture_id,
                page,
                previous,
            } => (capture_id, page, previous),
            _ => (0, 0, None),
        };
        let used = self
            .entries
            .values()
            .filter_map(|r| r.checkpoint)
            .filter(|c| c.collection == collection)
            .map(|c| c.page)
            .max();
        let valid = !self.restored.contains(&collection)
            && collection != 0
            && number < 128
            && page.previous_anchors.len() <= 256
            && match previous {
                None => {
                    number == 0
                        && used.is_none()
                        && page.previous_anchors.is_empty()
                        && page.recovery.is_none()
                }
                Some(id) => self.lookup(id).and_then(|r| r.checkpoint).is_some_and(|c| {
                    if digest(page.previous_anchors) != Some(c.anchors) || number != c.page + 1 {
                        return false;
                    }
                    match page.recovery {
                        None => c.collection == collection && used == Some(c.page),
                        Some((last, old)) => {
                            last == id && old == c.collection && old != collection && used.is_none()
                        }
                    }
                }),
            };
        let mut output = None;
        let reader = std::cell::RefCell::new(&mut read);
        let first_fg = std::cell::Cell::new(0);
        let r = self.run(
            a,
            g,
            || {
                let o = reader.borrow_mut()();
                first_fg.set(o.foreground);
                o
            },
            Some(&checkpoint),
            || {
                if !valid || page.hidden > start {
                    return Delivery::Rejected(Error::InvalidFrame);
                }
                let Some((f, acquire)) =
                    one_frame(acquire, deadline, control.clone(), a.generation)
                else {
                    return Delivery::Rejected(Error::InvalidFrame);
                };
                let o = reader.borrow_mut()();
                if o.password != Some(false) || o.sensitive != Some(false) {
                    return Delivery::Rejected(Error::PausedSensitiveHandover);
                }
                if !o.visible
                    || o.token != a.target
                    || o.foreground != first_fg.get()
                    || control.0.load(Ordering::Acquire) != a.generation
                    || Instant::now() >= deadline
                    || !dpi::current_thread_uses_per_monitor_v2()
                {
                    return Delivery::Rejected(Error::Unauthorized);
                }
                let Some((b, _)) = one_frame(acquire, deadline, control.clone(), a.generation)
                else {
                    return Delivery::Rejected(Error::InvalidFrame);
                };
                if f.at < start
                    || b.at > Instant::now()
                    || !stable(a.target.window, page.hidden, &f, &b, page.previous_anchors)
                {
                    return Delivery::Rejected(Error::InvalidFrame);
                }
                let Some(anchors) = digest(&b.anchors) else {
                    return Delivery::Rejected(Error::Journal);
                };
                checkpoint.set(Some(Checkpoint {
                    collection,
                    page: number,
                    anchors,
                }));
                output = Some(b);
                Delivery::Postcondition(true)
            },
        );
        if r.status != Status::Verified {
            output = None
        }
        (r, output)
    }
}

// A late provider cannot publish a frame or start the next acquisition.
fn one_frame<F: FnMut(Instant) -> Option<Frame> + Send + 'static>(
    mut acquire: F,
    deadline: Instant,
    control: Control,
    generation: u64,
) -> Option<(Frame, F)> {
    let (tx, rx) = std::sync::mpsc::sync_channel(0);
    std::thread::Builder::new()
        .spawn(move || {
            if dpi::use_per_monitor_v2_for_current_thread().is_err()
                || control.0.load(Ordering::Acquire) != generation
                || Instant::now() >= deadline
            {
                return;
            }
            if let Some(frame) = acquire(deadline) {
                let _ = tx.send((frame, acquire));
            }
        })
        .ok()?;
    rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .ok()
}
