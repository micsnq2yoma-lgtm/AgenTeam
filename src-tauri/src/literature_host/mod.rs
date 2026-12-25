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
