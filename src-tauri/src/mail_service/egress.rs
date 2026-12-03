//! Restricted-mode egress for mail traffic.
//!
//! When the owner turned on restricted mode, mail may only leave through the
//! admitted exit. Two layers, the same as every other model-adjacent request
//! (see `knowledge/online_embedding.rs`):
//!
//! 1. [`MailEgress::admit_session`] runs **before** the credential is read, the
//!    mailbox host is resolved or any socket is opened. A refusal means the
//!    keychain was never touched and the mail server saw zero connections.
//! 2. [`MailEgress::admitted`] is asked before every socket read and write
//!    (through the transport's `Admission` gate). If the exit stops being
//!    admitted mid-session the gate latches: the running operation fails with
//!    `egress_blocked`, nothing is retried, and a policy that flips back cannot
//!    revive the session.
//!
//! Known limit, to be stated in the docs and on the Settings page: the exit
//! check measures the HTTP path, while IMAP follows the system TCP route. With
//! only an HTTP proxy configured, mail may not use the same exit; users who
//! need a strict guarantee must use a global proxy or TUN. No gateway
//! component is added.

use std::time::Duration;

use super::error::{MailError, MailErrorCode, MailResult};

/// How fresh the exit-IP evidence must be when a session starts.
const EXIT_EVIDENCE_MAX_AGE: Duration = Duration::from_secs(3);

pub trait MailEgress: Send + Sync {
    /// Pre-flight for one mail session. May block while the exit is re-probed.
    /// Must be called from a blocking context, never from an async task.
    fn admit_session(&self) -> MailResult<()>;
    /// Cheap, non-blocking check asked before each socket operation.
    fn admitted(&self) -> bool;
}

fn blocked() -> MailError {
    MailError::new(
        MailErrorCode::EgressBlocked,
        "restricted mode: this device's exit is not admitted for mail",
    )
}

/// The running host's gate: `proxy_config::ensure_model_egress_admitted()` plus a
/// fresh exit IP.
pub struct HostEgress;

impl MailEgress for HostEgress {
    fn admit_session(&self) -> MailResult<()> {
        crate::proxy_config::ensure_model_egress_admitted().map_err(|_| blocked())?;
        tauri::async_runtime::block_on(crate::egress_restriction::fresh_exit_ip(
            EXIT_EVIDENCE_MAX_AGE,
        ))
        .map_err(|_| blocked())?;
        Ok(())
    }

    fn admitted(&self) -> bool {
        crate::proxy_config::ensure_model_egress_admitted().is_ok()
    }
}

#[cfg(test)]
pub use tests::FakeEgress;

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    use super::*;

    /// A switchable egress that records how it was used.
    #[derive(Default)]
    pub struct FakeEgress {
        pub allow_session: AtomicBool,
        pub allow_traffic: AtomicBool,
        pub session_checks: AtomicUsize,
    }

    impl FakeEgress {
        pub fn open() -> Self {
            Self {
                allow_session: AtomicBool::new(true),
                allow_traffic: AtomicBool::new(true),
                session_checks: AtomicUsize::new(0),
            }
        }
    }

    impl MailEgress for FakeEgress {
        fn admit_session(&self) -> MailResult<()> {
            self.session_checks.fetch_add(1, Ordering::SeqCst);
            if self.allow_session.load(Ordering::SeqCst) {
                Ok(())
            } else {
                Err(blocked())
            }
        }

        fn admitted(&self) -> bool {
            self.allow_traffic.load(Ordering::SeqCst)
        }
    }

    #[test]
    fn the_host_gate_admits_when_no_restriction_is_configured() {
        // Test binaries never inherit a developer's private restriction.
        assert!(HostEgress.admitted());
        assert!(HostEgress.admit_session().is_ok());
    }

    #[test]
    fn a_refusal_maps_to_the_egress_blocked_code() {
        assert_eq!(blocked().code, MailErrorCode::EgressBlocked);
    }
}
