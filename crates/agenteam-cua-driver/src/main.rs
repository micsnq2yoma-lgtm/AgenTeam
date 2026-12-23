mod dpi;
#[cfg(test)]
mod tests;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
#[derive(Deserialize, Copy, Clone, PartialEq)]
#[serde(deny_unknown_fields)]
struct Rect {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}
#[derive(Deserialize, Copy, Clone, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Op {
    Check,
}
#[derive(Deserialize, Copy, Clone, PartialEq)]
#[serde(deny_unknown_fields)]
struct Request {
    action_id: u64,
    #[serde(deserialize_with = "object_rect")]
    rect: Rect,
    op: Op,
}
// serde structs also accept tuples by default. Require an object here.
fn object_rect<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Rect, D::Error> {
    struct Object;
    impl<'de> serde::de::Visitor<'de> for Object {
        type Value = Rect;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("physical rectangle")
        }
        fn visit_map<A: serde::de::MapAccess<'de>>(self, map: A) -> Result<Rect, A::Error> {
            Rect::deserialize(serde::de::value::MapAccessDeserializer::new(map))
        }
    }
    d.deserialize_map(Object)
}
fn decode(data: &[u8]) -> Option<Request> {
    if data.len() > 512 || data.first() != Some(&b'{') {
        return None;
    }
    let q: Request = serde_json::from_slice(data).ok()?;
    (q.action_id != 0 && valid(q.rect)).then_some(q)
}
#[derive(Serialize, Copy, Clone, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Status {
    NotExecuted,
    Dispatched,
    Verified,
    ResultUnknown,
}
fn receipt(action_id: u64, status: Status) -> String {
    #[derive(Serialize)]
    struct Receipt {
        action_id: u64,
        status: Status,
    }
    serde_json::to_string(&Receipt { action_id, status }).unwrap()
}
#[derive(Default)]
struct Ledger(BTreeMap<u64, (Request, Status)>);
impl Ledger {
    fn once(&mut self, q: Request, f: impl FnOnce() -> Status) -> Status {
        if let Some((old, s)) = self.0.get(&q.action_id) {
            return if old == &q { *s } else { Status::NotExecuted };
        }
        if self.0.len() >= 64 {
            return Status::NotExecuted;
        }
        self.0.insert(q.action_id, (q, Status::Dispatched));
        let s = f();
        self.0.insert(q.action_id, (q, s));
        s
    }
}
fn run(
    q: Request,
    ack: Option<Request>,
    password: Option<bool>,
    effect: impl FnOnce() -> Status,
) -> Status {
    if !valid(q.rect) || password != Some(false) || ack != Some(q) {
        return Status::NotExecuted;
    }
    effect()
}
fn valid(r: Rect) -> bool {
    (r.x, r.y) != (0, 0)
        && r.w > 0
        && r.h > 0
        && r.x.checked_add(r.w).is_some()
        && r.y.checked_add(r.h).is_some()
}
mod native;
// Diagnostic protocol only. stdin never grants access to another process.
fn serve() {
    use std::{
        io::{BufRead, Read, Write},
        sync::mpsc::sync_channel,
        time::Duration,
    };
    let (tx, rx) = sync_channel(0);
    std::thread::spawn(move || {
        let mut input = std::io::stdin().lock();
        loop {
            let mut line = Vec::new();
            let Ok(n) = input.by_ref().take(513).read_until(b'\n', &mut line) else {
                break;
            };
            if n == 0 || tx.send(line).is_err() {
                break;
            }
        }
    });
    let mut ledger = Ledger::default();
    let mut out = std::io::stdout().lock();
    for _ in 0..128 {
        let Ok(line) = rx.recv() else { break };
        let Some(q) = decode(&line) else {
            let _ = writeln!(out, "{}", receipt(0, Status::NotExecuted));
            break;
        };
        let mut stop = false;
        let s = ledger.once(q, || {
            if q.rect != native::BOX {
                return Status::NotExecuted;
            }
            if writeln!(out, r#"{{"prepare":{}}}"#, q.action_id).is_err() || out.flush().is_err() {
                stop = true;
                return Status::NotExecuted;
            }
            let ack = rx
                .recv_timeout(Duration::from_millis(250))
                .ok()
                .and_then(|b| decode(&b));
            if ack != Some(q) {
                stop = true;
                return Status::NotExecuted;
            }
            native::check(q, ack, false).unwrap_or(Status::NotExecuted)
        });
        if writeln!(out, "{}", receipt(q.action_id, s)).is_err() || stop {
            break;
        }
    }
}
fn main() {
    std::panic::set_hook(Box::new(|_| {}));
    if std::env::args_os().len() != 1
        || !matches!(
            std::thread::spawn(dpi::owned_thread(serve)).join(),
            Ok(Ok(()))
        )
    {
        std::process::exit(1)
    }
}
