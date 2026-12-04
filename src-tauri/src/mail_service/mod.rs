//! Mail connector kernel (M1).
//!
//! The Agent gets exactly four mail abilities - search, read, fetch an
//! attachment, save a reply draft - implemented in-process so that no
//! executable able to send, delete or move mail exists for it to call, and no
//! plaintext credential exists for it to read. See
//! `specs/handoff/mail_assistant/PLAN.md` for the plan and
//! `specs/handoff/mail_assistant/delivery/M1.md` for what is built so far.
//!
//! Layers: [`account`] (metadata in `config.json`, secrets only in the OS
//! keychain through [`vault`]) -> IMAP transport -> service actions ->
//! Management API. Provider quirks proven in M0 are data in [`provider`].
//!
//! Slice status: the account/credential/error foundation is wired and tested;
//! the transport, the four actions and the Management API are added in the
//! following slices, hence the temporary `dead_code` allowance below.
#![allow(dead_code)]

pub mod account;
pub mod app;
pub mod commands;
pub mod egress;
pub mod error;
pub mod oauth;
pub mod provider;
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
