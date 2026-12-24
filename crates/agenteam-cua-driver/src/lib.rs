//! In-process boundary for the signed host adapter. No deserializable grants.
pub mod dpi;
pub mod wire;
mod snapshot;
use serde::{Deserialize, Serialize};
pub use snapshot::*;
use std::{
    collections::BTreeMap,
    fs::{File, OpenOptions},
    io::{self, Read, Write},
    os::windows::fs::OpenOptionsExt,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use windows::Win32::Security::Cryptography::{BCRYPT_HMAC_SHA256_ALG_HANDLE, BCryptHash};

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Window {
    pub hwnd: isize,
    pub pid: u32,
    pub instance: u64,
    pub root: isize,
    pub layout: u64,
    pub dpi: u32,
    /// Signed physical x, y, width, height.
    pub rect: [i32; 4],
}
impl Window {
    fn valid(self) -> bool {
        let [x, y, w, h] = self.rect;
        self.hwnd != 0
            && self.pid != 0
            && self.instance != 0
            && self.root != 0
            && self.layout != 0
            && self.dpi != 0
            && (x, y) != (0, 0)
            && w > 0
            && h > 0
            && x.checked_add(w).is_some()
            && y.checked_add(h).is_some()
    }
}
#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
pub struct ElementToken {
    pub window: Window,
    pub snapshot: u64,
    pub index: usize,
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    #[default]
    Background,
    ExplicitForeground,
}
#[derive(Serialize, Clone, PartialEq, Eq)]
pub enum Op {
    Invoke,
    Scroll,
    ReplaceSelection(String),
    Capture {
        capture_id: u64,
        page: u32,
        previous: Option<u64>,
    },
}
#[derive(Serialize, Clone, PartialEq, Eq)]
pub struct Action {
    pub id: u64,
    pub generation: u64,
    pub target: ElementToken,
    pub mode: Mode,
    pub op: Op,
}
/// Only the trusted adapter may issue this after consuming one host approval.
pub struct Grant {
    bound: Action,
    deadline: Instant,
}
impl Grant {
    pub fn issue(action: &Action, deadline: Instant) -> Self {
        Self {
            bound: action.clone(),
            deadline,
        }
    }
}
#[derive(Clone)]
pub struct Control(Arc<AtomicU64>);
impl Control {
    pub fn new(generation: u64) -> Self {
        Self(Arc::new(AtomicU64::new(generation)))
    }
    pub fn revoke(&self) {
        self.0.store(0, Ordering::Release)
    }
    /// Dedicated channel. EOF, error or any byte permanently revokes this lease.
    pub fn listen(
        &self,
        mut stop: impl Read + Send + 'static,
    ) -> io::Result<std::thread::JoinHandle<()>> {
        let c = self.clone();
        std::thread::Builder::new()
            .spawn(move || {
                let _ = stop.read_exact(&mut [0]);
                c.revoke()
            })
            .inspect_err(|_| self.revoke())
    }
}
#[derive(Clone, Copy)]
pub struct Observation {
    pub token: ElementToken,
    pub foreground: isize,
    pub password: Option<bool>,
    pub sensitive: Option<bool>,
    pub visible: bool,
}
#[derive(Clone, Copy, Serialize, Deserialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Error {
    PausedSensitiveHandover,
    StaleElement,
    ScrollRequired,
    Unauthorized,
    FocusChanged,
    IdempotencyConflict,
    Journal,
    Unsupported,
    InvalidFrame,
}
#[derive(Clone, Copy, Serialize, Deserialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    NotExecuted,
    Dispatched,
    Verified,
    ResultUnknown,
}
#[derive(Clone, Copy, Serialize, Deserialize)]
struct Checkpoint {
    collection: u64,
    page: u32,
    anchors: [u8; 32],
}
#[derive(Clone, Copy, Serialize, Deserialize)]
pub struct Receipt {
    checkpoint: Option<Checkpoint>,
    pub action_id: u64,
    pub status: Status,
    pub error: Option<Error>,
    pub fingerprint: [u8; 32],
}
pub enum Delivery {
    Posted,
    Postcondition(bool),
    Uncertain,
    Rejected(Error),
}

pub struct Engine {
    control: Control,
    key: [u8; 32],
    file: File,
    entries: BTreeMap<u64, Receipt>,
    broken: bool,
    restored: std::collections::BTreeSet<u64>,
}
fn mac(key: &[u8; 32], bytes: &[u8]) -> io::Result<[u8; 32]> {
    let mut out = [0; 32];
    if bytes.len() > u32::MAX as usize {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    // SAFETY: CNG pseudo handle, all buffers borrowed for this synchronous call.
    unsafe { BCryptHash(BCRYPT_HMAC_SHA256_ALG_HANDLE, Some(key), bytes, &mut out) }
        .ok()
        .map_err(|_| io::ErrorKind::InvalidData)?;
    Ok(out)
}
impl Engine {
    /// Exclusive lease journal. Host retains its random secret across restarts.
    pub fn open(path: &Path, key: [u8; 32], control: Control) -> io::Result<Self> {
        let mut file = OpenOptions::new()
            .read(true)
            .append(true)
            .create(true)
            .share_mode(0)
            .open(path)?;
        let mut bytes = vec![];
        (&mut file).take(4_194_305).read_to_end(&mut bytes)?;
        if key == [0; 32]
            || bytes.len() > 4_194_304
            || (!bytes.is_empty() && !bytes.ends_with(b"\n"))
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut entries = BTreeMap::new();
        for line in bytes.split_inclusive(|b| *b == 10) {
            let (r, tag): (Receipt, [u8; 32]) = serde_json::from_slice(line)?;
            if mac(&key, &serde_json::to_vec(&r)?)? != tag {
                return Err(io::ErrorKind::InvalidData.into());
            }
            entries.insert(r.action_id, r);
        }
        Ok(Self {
            control,
            key,
            file,
            restored: entries
                .values()
                .filter_map(|r| r.checkpoint.map(|c| c.collection))
                .collect(),
            entries,
            broken: false,
        })
    }
    pub fn lookup(&self, id: u64) -> Option<Receipt> {
        self.entries.get(&id).copied()
    }
    fn append(&mut self, r: Receipt) -> io::Result<()> {
        let tag = mac(&self.key, &serde_json::to_vec(&r)?)?;
        let mut line = serde_json::to_vec(&(r, tag))?;
        line.push(10);
        self.file.write_all(&line)?;
        self.file.sync_data()?;
        self.entries.insert(r.action_id, r);
        Ok(())
    }
    fn check(&self, a: &Action, g: &Grant) -> Result<(), Error> {
        if a.id == 0
            || a.generation == 0
            || a.generation != self.control.0.load(Ordering::Acquire)
            || Instant::now() >= g.deadline
            || g.bound != *a
            || !dpi::current_thread_uses_per_monitor_v2()
            || !a.target.window.valid()
            || a.target.snapshot == 0
        {
            return Err(Error::Unauthorized);
        }
        Ok(())
    }
    fn observe(
        &self,
        a: &Action,
        g: &Grant,
        o: Observation,
        fg: Option<isize>,
    ) -> Result<isize, Error> {
        if o.password != Some(false) || o.sensitive != Some(false) {
            return Err(Error::PausedSensitiveHandover);
        }
        if a.target != o.token {
            return Err(Error::StaleElement);
        }
        if !o.visible {
            return Err(Error::ScrollRequired);
        }
        if o.foreground == 0
            || fg.is_some_and(|f| f != o.foreground)
            || (a.mode == Mode::ExplicitForeground && o.foreground != a.target.window.root)
        {
            return Err(Error::FocusChanged);
        }
        self.check(a, g)?;
        Ok(o.foreground)
    }
    /// Trusted platform adapter supplies fresh observations and a single effect.
    pub fn execute(
        &mut self,
        a: &Action,
        g: Grant,
        read: impl FnMut() -> Observation,
        send: impl FnOnce() -> Delivery,
    ) -> Receipt {
        self.run(a, g, read, None, send)
    }
    fn run(
        &mut self,
        a: &Action,
        g: Grant,
        mut read: impl FnMut() -> Observation,
        capture: Option<&std::cell::Cell<Option<Checkpoint>>>,
        send: impl FnOnce() -> Delivery,
    ) -> Receipt {
        let mut r = Receipt {
            action_id: a.id,
            status: Status::NotExecuted,
            error: Some(Error::Journal),
            fingerprint: [0; 32],
            checkpoint: None,
        };
        let Ok(fp) = mac(&self.key, &serde_json::to_vec(a).unwrap()) else {
            return r;
        };
        r.fingerprint = fp;
        if let Some(old) = self.lookup(a.id) {
            if old.fingerprint == fp {
                return old;
            }
            r.error = Some(Error::IdempotencyConflict);
            return r;
        }
        if self.broken || self.entries.len() >= 2048 {
            return r;
        }
        let result = (|| {
            self.check(a, &g)?;
            if matches!(a.op, Op::Capture { .. }) != capture.is_some() {
                return Err(Error::Unsupported);
            }
            let fg = self.observe(a, &g, read(), None)?;
            // Write-ahead uncertainty survives a crash anywhere around delivery.
            let intent = Receipt {
                status: Status::ResultUnknown,
                error: None,
                ..r
            };
            self.append(intent).map_err(|_| Error::Journal)?;
            self.check(a, &g)?;
            self.observe(a, &g, read(), Some(fg))?;
            let delivery = send();
            if self.check(a, &g).is_err() {
                return Ok(Status::ResultUnknown);
            }
            match delivery {
                Delivery::Rejected(e) => Err(e),
                Delivery::Posted => Ok(Status::Dispatched),
                Delivery::Postcondition(true) if self.observe(a, &g, read(), Some(fg)).is_ok() => {
                    Ok(Status::Verified)
                }
                _ => Ok(Status::ResultUnknown),
            }
        })();
        if matches!(result, Ok(Status::Verified)) {
            r.checkpoint = capture.and_then(|c| c.get());
        }
        r.error = result.err();
        r.status = result.unwrap_or(Status::NotExecuted);
        if r.error == Some(Error::Journal) || self.append(r).is_err() {
            self.broken = true;
            r.error = Some(Error::Journal);
            if r.status != Status::NotExecuted {
                r.status = Status::ResultUnknown
            }
        }
        r
    }
}
mod platform;
pub use platform::NativeTarget;
