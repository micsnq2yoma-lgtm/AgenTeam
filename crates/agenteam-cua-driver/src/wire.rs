//! Fixed-width local pipe protocol. No action text or reusable bearer credentials.
//! Pipe authentication and trusted observation are prerequisites for staging.
//! A receipt is not an engine Grant.
use std::io::{self, Read, Write};

#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Operation {
    Invoke = 1,
    Edit,
    Scroll,
    Capture,
    Physical,
}
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Outcome {
    Clear = 1,
    Moved,
    Hidden,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Step {
    pub generation: u64,
    pub seq: u64,
    pub layout: u64,
    pub hwnd: u64,
    pub deadline_ms: u64,
    pub op: Operation,
    pub rect: Option<[i32; 4]>,
    pub nonce: [u8; 16],
    pub binding: [u8; 32],
}
impl Step {
    fn valid(&self, now: u64) -> bool {
        self.generation != 0
            && self.seq != 0
            && self.layout != 0
            && self.hwnd != 0
            && self.deadline_ms > now
            && self.deadline_ms - now <= 250
            && self.nonce != [0; 16]
            && self.binding != [0; 32]
            && match self.rect {
                Some([x, y, w, h]) => {
                    w > 0 && h > 0 && x.checked_add(w).is_some() && y.checked_add(h).is_some()
                }
                None => self.op != Operation::Physical,
            }
    }
    fn encode(&self, outcome: Outcome) -> [u8; 112] {
        let mut b = [0; 112];
        b[..4].copy_from_slice(b"ATG2");
        b[4] = self.op as u8;
        b[5] = outcome as u8;
        b[6] = u8::from(self.rect.is_some());
        for (dst, v) in b[8..48].chunks_exact_mut(8).zip([
            self.generation,
            self.seq,
            self.layout,
            self.hwnd,
            self.deadline_ms,
        ]) {
            dst.copy_from_slice(&v.to_le_bytes());
        }
        for (dst, v) in b[48..64]
            .chunks_exact_mut(4)
            .zip(self.rect.unwrap_or_default())
        {
            dst.copy_from_slice(&v.to_le_bytes());
        }
        b[64..80].copy_from_slice(&self.nonce);
        b[80..].copy_from_slice(&self.binding);
        b
    }
    fn allows(&self, outcome: Outcome) -> bool {
        self.op != Operation::Capture || outcome == Outcome::Hidden
    }
    pub fn send(&self, writer: &mut impl Write, outcome: Outcome, now: u64) -> io::Result<()> {
        if !self.valid(now) || !self.allows(outcome) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        writer.write_all(&self.encode(outcome))
    }
}

/// The trusted driver stages a single expected step before the native avoidance
/// round trip. Consume on *any* read result, including disconnect or mismatch.
pub struct Pending(Step);
impl Pending {
    pub fn stage(expected: Step) -> Self {
        Self(expected)
    }
    pub fn receive(self, reader: &mut impl Read, clock: impl FnOnce() -> u64) -> Option<Outcome> {
        let mut b = [0; 112];
        reader.read_exact(&mut b).ok()?;
        if !self.0.valid(clock()) {
            return None;
        }
        [Outcome::Clear, Outcome::Moved, Outcome::Hidden]
            .into_iter()
            .find(|o| self.0.allows(*o) && self.0.encode(*o) == b)
    }
}

/// System-wide monotonic QPC epoch, shared by host and driver. Round down.
pub fn clock_ms() -> Option<u64> {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn QueryPerformanceCounter(value: *mut i64) -> i32;
        fn QueryPerformanceFrequency(value: *mut i64) -> i32;
    }
    let (mut count, mut freq) = (0, 0);
    // SAFETY: Both calls only write to the supplied LARGE_INTEGER storage.
    unsafe {
        if QueryPerformanceFrequency(&mut freq) == 0
            || QueryPerformanceCounter(&mut count) == 0
            || count < 0
            || freq <= 0
        {
            return None;
        }
    }
    u64::try_from((count as u128) * 1000 / (freq as u128)).ok()
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_stale_truncated_expired_and_changed_capture() {
        let step = Step {
            generation: 9,
            seq: 1,
            layout: 2,
            hwnd: 3,
            deadline_ms: 251,
            op: Operation::Capture,
            rect: Some([-1919, -10, 54, 10]),
            nonce: [4; 16],
            binding: [5; 32],
        };
        let mut b = Vec::new();
        step.send(&mut b, Outcome::Hidden, 1).unwrap();
        let read = |mut bytes: &[u8], now| Pending::stage(step).receive(&mut bytes, || now);
        assert!(matches!(read(&b, 1), Some(Outcome::Hidden)));
        assert!(read(&b, 251).is_none());
        for i in 0..b.len() {
            assert!(read(&b[..i], 1).is_none());
            let mut bad = b.clone();
            bad[i] ^= 1;
            assert!(read(&bad, 1).is_none());
        }
    }
}
