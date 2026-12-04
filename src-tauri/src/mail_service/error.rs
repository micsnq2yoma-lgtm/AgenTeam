//! Stable, secret-free error codes for the mail connector.
//!
//! Every failure the Agent or the Settings page can see is one of these codes.
//! Messages never carry server banners, addresses or credentials: a raw IMAP
//! reply can echo the login name, so callers map failures to a code at the
//! boundary instead of forwarding text.

use std::fmt;

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MailErrorCode {
    /// The server rejected the credential (wrong password / revoked code).
    AuthFailed,
    /// The provider requires IMAP access to be switched on in its web settings.
    ImapDisabled,
    /// The stored credential is missing or can no longer be used.
    CredentialInvalid,
    /// DNS, TCP or TLS could not be established.
    NetworkUnreachable,
    /// The provider throttled the account.
    RateLimited,
    /// A single operation exceeded its deadline.
    Timeout,
    /// Restricted mode: the local egress check did not admit mail traffic.
    EgressBlocked,
    /// The OS keychain is locked or unavailable.
    KeychainUnavailable,
    AccountNotFound,
    AccountExists,
    InvalidAccount,
    InvalidRequest,
    /// The mailbox has no message matching the request, or it was renumbered
    /// (UIDVALIDITY changed) since the caller's search.
    MessageNotFound,
    /// The account has no drafts folder the connector can identify. The
    /// connector never creates one.
    DraftsMailboxNotFound,
    /// A message or attachment exceeds the configured size limit.
    TooLarge,
    /// The server answered in a way this connector does not understand.
    ProtocolError,
    /// The user stopped a Settings sign-in before it finished.
    Cancelled,
    Internal,
}

impl MailErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AuthFailed => "auth_failed",
            Self::ImapDisabled => "imap_disabled",
            Self::CredentialInvalid => "credential_invalid",
            Self::NetworkUnreachable => "network_unreachable",
            Self::RateLimited => "rate_limited",
            Self::Timeout => "timeout",
            Self::EgressBlocked => "egress_blocked",
            Self::KeychainUnavailable => "keychain_unavailable",
            Self::AccountNotFound => "account_not_found",
            Self::AccountExists => "account_exists",
            Self::InvalidAccount => "invalid_account",
            Self::InvalidRequest => "invalid_request",
            Self::MessageNotFound => "message_not_found",
            Self::DraftsMailboxNotFound => "drafts_mailbox_not_found",
            Self::TooLarge => "too_large",
            Self::ProtocolError => "protocol_error",
            Self::Cancelled => "cancelled",
            Self::Internal => "internal",
        }
    }
}

impl fmt::Display for MailErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A mail failure: a code plus a fixed, caller-chosen detail with no secrets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MailError {
    pub code: MailErrorCode,
    pub detail: &'static str,
}

impl MailError {
    pub const fn new(code: MailErrorCode, detail: &'static str) -> Self {
        Self { code, detail }
    }
}

impl fmt::Display for MailError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.detail)
    }
}

impl std::error::Error for MailError {}

pub type MailResult<T> = Result<T, MailError>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_serialize_to_their_documented_names() {
        for (code, name) in [
            (MailErrorCode::AuthFailed, "auth_failed"),
            (MailErrorCode::ImapDisabled, "imap_disabled"),
            (MailErrorCode::CredentialInvalid, "credential_invalid"),
            (MailErrorCode::NetworkUnreachable, "network_unreachable"),
            (MailErrorCode::RateLimited, "rate_limited"),
            (MailErrorCode::Timeout, "timeout"),
            (MailErrorCode::EgressBlocked, "egress_blocked"),
            (MailErrorCode::KeychainUnavailable, "keychain_unavailable"),
            (MailErrorCode::Cancelled, "cancelled"),
        ] {
            assert_eq!(code.as_str(), name);
            assert_eq!(serde_json::to_string(&code).unwrap(), format!("\"{name}\""));
        }
    }
}
