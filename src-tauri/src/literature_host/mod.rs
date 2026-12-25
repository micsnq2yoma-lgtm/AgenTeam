//! ISS-042 Wave 2: Literature v2.0 Rust Host Capabilities.
//!
//! Responsibilities (per ISS-042 §3.3 & §3.5):
//! 1. `keychain` — Zero-plaintext OS keychain storage for academic API keys
//!    with atomic write -> read-back verification -> plaintext purge migration.
//! 2. `login_window` — User-driven Tauri WebView window with isolated
//!    `data_directory` and `on_download` PDF/CAJ interception (zero LLM/Agent
//!    tool exposure, zero auto-fill / CAPTCHA bypass).
//! 3. `download_claim` — Consent-gated "Downloads" folder monitor that only
//!    claims newly added PDF/CAJ files during an active waiting window, copying
//!    (never moving) verified files without scanning historical files.

pub mod download_claim;
pub mod keychain;
pub mod login_window;

pub use download_claim::{
    cmd_literature_claim_poll_once, cmd_literature_claim_set_consent,
    cmd_literature_claim_start_wait, cmd_literature_claim_status, cmd_literature_claim_stop_wait,
};
pub use keychain::{
    cmd_literature_secret_delete, cmd_literature_secret_set, cmd_literature_secrets_migrate,
    cmd_literature_secrets_status,
};
pub use login_window::{
    cmd_literature_clear_login_session, cmd_literature_close_login_window,
    cmd_literature_login_session_status, cmd_literature_open_login_window,
};
