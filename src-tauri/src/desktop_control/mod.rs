//! Native pilot boundary. No renderer command or implicit grant from skill discovery.
#![allow(dead_code)] // Private until the signed driver and native overlay adapters land together.
mod avoidance;
mod cua_pilot_installer;
mod process;
#[cfg(test)]
mod tests;
#[path = "../../../crates/agenteam-cua-driver/src/wire.rs"]
mod wire;

use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::{
    collections::HashMap,
    os::windows::io::{FromRawHandle, OwnedHandle},
    time::{Duration, Instant},
};
use uuid::Uuid;
use windows_sys::Win32::{
    Foundation::{GetLastError, ERROR_ALREADY_EXISTS},
    System::Threading::CreateMutexW,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Engine {
    Cuse,
    Pilot,
}
#[derive(Default)]
struct Host {
    sessions: HashMap<u128, Engine>,
}
struct Lease {
    _mutex: OwnedHandle,
    engine: Engine,
}
impl Host {
    fn freeze(
        &mut self,
        session: u128,
        opt_in: bool,
        verified: Option<&cua_pilot_installer::VerifiedImage>,
    ) -> Engine {
        *self
            .sessions
            .entry(session)
            .or_insert(if opt_in && verified.is_some() {
                Engine::Pilot
            } else {
                Engine::Cuse
            })
    }
    // Called after the session is drained. Existing leases retain the OS mutex.
    fn close(&mut self, session: u128) {
        self.sessions.remove(&session);
    }
    fn acquire(&self, session: u128) -> Option<Lease> {
        let engine = *self.sessions.get(&session)?;
        // Existence, not recursive thread ownership, locks the interactive session.
        let name: Vec<_> = "Local\\AgenTeam.DesktopControl.v1\0"
            .encode_utf16()
            .collect();
        unsafe {
            let raw = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
            let existing = GetLastError() == ERROR_ALREADY_EXISTS;
            if raw.is_null() {
                return None;
            }
            let handle = OwnedHandle::from_raw_handle(raw);
            (!existing).then_some(Lease {
                _mutex: handle,
                engine,
            })
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Timeout {
    Short,
    Long,
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Invoke,
    Edit,
    Scroll,
    CaptureWindow,
    Physical,
}
#[derive(Clone, Copy)]
struct Action<'a> {
    id: u128,
    kind: Kind,
    rect: Option<[i32; 4]>,
    payload: &'a [u8],
}
#[derive(Clone, Copy, PartialEq, Eq)]
struct PrepareStep {
    grant: wire::Step,
    generation: u64,
    seq: u64,
    action_kind: Kind,
    target_rect_phys: Option<[i32; 4]>,
    layout_version: u64,
    deadline: Instant,
}
#[derive(Clone, Copy)]
enum Ack {
    Clear,
    Moved,
    Hidden,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Receipt {
    NotExecuted,
    Dispatched,
    Verified,
    ResultUnknown,
}
#[derive(Clone, Copy)]
struct Observation {
    window: u128,
    layout: Option<u64>,
    focused: bool,
    takeover: bool,
    safe: bool,
}
struct Gate {
    task: u128,
    window: u128,
    timeout: Timeout,
    generation: u64,
    seq: u64,
    foreground: bool,
    paused: bool,
    pending: Option<(PrepareStep, u128)>,
    key: Uuid,
    ledger: HashMap<u128, ([u8; 32], Receipt)>,
}
impl Gate {
    fn new(task: u128, window: u128, timeout: Timeout) -> Self {
        Self {
            task,
            window,
            timeout,
            generation: Uuid::new_v4().as_u128() as u64,
            seq: 0,
            foreground: false,
            paused: false,
            pending: None,
            key: Uuid::new_v4(),
            ledger: HashMap::new(),
        }
    }
    // Called exclusively by native consent handling after the user brings the target forward.
    fn approve(&mut self, task: u128, window: u128, obs: Observation) -> bool {
        if self.pending.is_some()
            || self.foreground
            || task != self.task
            || window != self.window
            || !obs.focused
            || !self.observe(obs)
        {
            return false;
        }
        self.foreground = true;
        true
    }
    fn pause(&mut self) {
        self.paused = true;
        self.foreground = false;
        self.pending = None;
        for (_, state) in self.ledger.values_mut() {
            if *state == Receipt::Dispatched {
                *state = Receipt::ResultUnknown
            }
        }
    }
    fn observe(&mut self, o: Observation) -> bool {
        if self.window == 0
            || o.window != self.window
            || matches!(o.layout, None | Some(0))
            || !o.safe
            || o.takeover
            || (self.foreground && !o.focused)
            || self
                .pending
                .is_some_and(|(s, _)| Some(s.layout_version) != o.layout)
        {
            self.pause()
        }
        !self.paused
    }
    fn fingerprint(&self, a: Action) -> [u8; 32] {
        let mut mac = Hmac::<Sha256>::new_from_slice(self.key.as_bytes()).expect("HMAC key");
        mac.update(&[a.kind as u8, u8::from(a.rect.is_some())]);
        for v in a.rect.unwrap_or_default() {
            mac.update(&v.to_le_bytes())
        }
        mac.update(a.payload);
        mac.finalize().into_bytes().into()
    }
    fn lookup(&self, a: Action) -> Result<Option<Receipt>, ()> {
        match self.ledger.get(&a.id) {
            None => Ok(None),
            Some((digest, r)) if *digest == self.fingerprint(a) => Ok(Some(*r)),
            _ => Err(()),
        }
    }
    fn prepare(&mut self, a: Action, o: Observation, now: Instant) -> Option<PrepareStep> {
        self.expire(now);
        if !self.observe(o) || self.pending.is_some() || self.ledger.contains_key(&a.id) {
            return None;
        }
        self.ledger
            .insert(a.id, (self.fingerprint(a), Receipt::NotExecuted));
        if a.id == 0
            || (a.kind == Kind::Physical && (!self.foreground || a.rect.is_none()))
            || a.rect.is_some_and(|[x, y, w, h]| {
                w <= 0 || h <= 0 || x.checked_add(w).is_none() || y.checked_add(h).is_none()
            })
        {
            self.pause();
            return None;
        }
        self.seq = self.seq.checked_add(1)?;
        let timeout_ms = match self.timeout {
            Timeout::Short => 120,
            Timeout::Long => 250,
        };
        let deadline = now + Duration::from_millis(timeout_ms);
        let clock = wire::clock_ms()?;
        let remaining = deadline.checked_duration_since(Instant::now())?.as_millis() as u64;
        let step = PrepareStep {
            grant: wire::Step {
                generation: self.generation,
                seq: self.seq,
                layout: o.layout?,
                hwnd: u64::try_from(self.window).ok()?,
                deadline_ms: clock.checked_add(remaining.min(timeout_ms))?,
                op: match a.kind {
                    Kind::Invoke => wire::Operation::Invoke,
                    Kind::Edit => wire::Operation::Edit,
                    Kind::Scroll => wire::Operation::Scroll,
                    Kind::CaptureWindow => wire::Operation::Capture,
                    Kind::Physical => wire::Operation::Physical,
                },
                rect: a.rect,
                nonce: *Uuid::new_v4().as_bytes(),
                binding: self.fingerprint(a),
            },
            generation: self.generation,
            seq: self.seq,
            action_kind: a.kind,
            target_rect_phys: a.rect,
            layout_version: o.layout?,
            deadline,
        };
        self.pending = Some((step, a.id));
        Some(step)
    }
    fn expire(&mut self, now: Instant) {
        if self.pending.is_some_and(|(s, _)| now >= s.deadline) {
            self.pause()
        }
    }
    fn consume(&mut self, step: PrepareStep, _ack: Ack, o: Observation, now: Instant) -> bool {
        self.expire(now);
        if !self.observe(o) {
            return false;
        }
        let Some((expected, id)) = self.pending.take() else {
            self.pause();
            return false;
        };
        if expected != step {
            self.pause();
            return false;
        }
        self.foreground = false;
        self.ledger.get_mut(&id).expect("pending action").1 = Receipt::Dispatched;
        true
    }
    fn verified(&mut self, id: u128) -> bool {
        if let Some((_, r @ Receipt::Dispatched)) = self.ledger.get_mut(&id) {
            *r = Receipt::Verified;
            true
        } else {
            false
        }
    }
}
