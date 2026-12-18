//! Mail connector kernel (M1).
//!
//! The Agent gets exactly four mail abilities - search, read, fetch an
//! attachment, save a reply draft - implemented in-process so that no
//! executable able to send, delete or move mail exists for it to call, and no
//! plaintext credential exists for it to read. See
//! `specs/handoff/mail_assistant/PLAN.md` for the plan and
//! `specs/tech_docs/mail_connector.md` for what is built.
//!
//! Layers: [`account`] (metadata in `config.json`, secrets only in the OS
//! keychain through [`vault`]) -> IMAP transport -> service actions ->
//! Management API. Provider quirks proven in M0 are data in [`provider`].
//!
//! Surfaces: [`app`] is the one process-wide wiring; the Agent reaches the
//! four actions only through `management_api/mail.rs` (`agenteam mail`), and
//! the user manages accounts only through [`commands`] (Settings).

pub mod account;
pub mod app;
pub mod commands;
pub mod egress;
pub mod error;
pub mod html_clean;
pub mod oauth;
pub mod provider;
pub mod proxy;
pub mod safe_attachment;
pub mod service;
pub mod transport;
pub mod vault;

#[cfg(all(test, windows))]
mod live_tests;
#[cfg(test)]
mod oauth_tests;
#[cfg(test)]
mod service_tests;
#[cfg(test)]
mod surface_tests;
#[cfg(test)]
mod transport_tests;
