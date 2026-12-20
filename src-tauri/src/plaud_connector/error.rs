//! Stable, secret-free error codes for the Plaud recording connector.
//!
//! The Settings page and logs see only these codes. Bodies returned by the
//! Plaud authorization server or MCP endpoint are never copied into an error:
//! they can echo account identifiers or tokens.

use std::fmt;

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PlaudErrorCode {
    /// No Plaud account is connected.
    NotConnected,
    /// The authorization expired or was revoked; the user must reconnect.
    AuthRequired,
    /// Restricted mode did not admit traffic to Plaud.
    EgressBlocked,
    NetworkUnreachable,
    Timeout,
    RateLimited,
    /// Plaud answered in a way the connector does not understand.
    ProtocolError,
    /// The OS keychain could not be used.
    KeychainUnavailable,
    StateCorrupt,
    /// The user cancelled a sign-in before it finished.
    Cancelled,
    /// A sign-in or sync is already running.
    Busy,
    InvalidRequest,
    Internal,
}

impl PlaudErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotConnected => "not_connected",
            Self::AuthRequired => "auth_required",
            Self::EgressBlocked => "egress_blocked",
            Self::NetworkUnreachable => "network_unreachable",
            Self::Timeout => "timeout",
            Self::RateLimited => "rate_limited",
            Self::ProtocolError => "protocol_error",
            Self::KeychainUnavailable => "keychain_unavailable",
            Self::StateCorrupt => "state_corrupt",
            Self::Cancelled => "cancelled",
            Self::Busy => "busy",
            Self::InvalidRequest => "invalid_request",
            Self::Internal => "internal",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PlaudError {
    pub code: PlaudErrorCode,
    /// Fixed English description chosen by the connector, never server text.
    pub detail: &'static str,
}

impl PlaudError {
    pub fn new(code: PlaudErrorCode, detail: &'static str) -> Self {
        Self { code, detail }
    }
}

impl fmt::Display for PlaudError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.detail)
    }
}

impl std::error::Error for PlaudError {}

pub type PlaudResult<T> = Result<T, PlaudError>;

pub(crate) fn err(code: PlaudErrorCode, detail: &'static str) -> PlaudError {
    PlaudError::new(code, detail)
}
