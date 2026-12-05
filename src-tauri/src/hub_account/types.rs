//! Wire and view types for the Hub account client.
//!
//! Hub contract: AgenTeam-Protocol `hub-api/auth.openapi.yaml`.

use serde::{Deserialize, Serialize};

/// The client's credential state. Only a Hub `401` moves `SignedIn` to
/// `NeedsRelogin`; network errors, `403`, `429` and `5xx` never touch it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum AccountState {
    #[default]
    SignedOut,
    SignedIn,
    NeedsRelogin,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LoginKind {
    Sms,
    Email,
}

impl LoginKind {
    pub fn path_segment(self) -> &'static str {
        match self {
            LoginKind::Sms => "sms",
            LoginKind::Email => "email",
        }
    }

    pub fn field(self) -> &'static str {
        match self {
            LoginKind::Sms => "phone",
            LoginKind::Email => "email",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubIdentityView {
    pub kind: String,
    pub value: String,
}

/// What the Renderer may see. Never contains a token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubAccountStatus {
    pub base_url: Option<String>,
    pub state: AccountState,
    pub user_id: Option<String>,
    pub device_id: Option<String>,
    pub identities: Vec<HubIdentityView>,
    pub display_name: Option<String>,
    /// Hex SHA-256 of the avatar; fetch the image with `cmd_hub_avatar`.
    pub avatar_sha256: Option<String>,
    /// Increments (per process) whenever the signed-in account changes: login,
    /// logout, a 401 that requires relogin. Consumers drop data that belongs to
    /// an older generation.
    pub generation: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeSentView {
    pub cooldown_seconds: u64,
    pub expires_in_seconds: u64,
}

/// Error surfaced to the Renderer. `code` is either a local code below or the
/// Hub's stable `error.code` passed through unchanged (e.g. `invalid_code`,
/// `not_invited`, `rate_limited`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubAccountError {
    pub code: String,
    pub message: String,
    pub retry_after_seconds: Option<u64>,
}

impl std::fmt::Display for HubAccountError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for HubAccountError {}

impl HubAccountError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        HubAccountError {
            code: code.to_string(),
            message: message.into(),
            retry_after_seconds: None,
        }
    }
}

/// Local error codes (Hub codes are passed through as-is).
pub mod codes {
    pub const INVALID_BASE_URL: &str = "invalid_base_url";
    pub const NETWORK: &str = "network";
    pub const INVALID_RESPONSE: &str = "invalid_response";
    pub const KEYCHAIN_UNAVAILABLE: &str = "keychain_unavailable";
    pub const SIGNED_OUT: &str = "signed_out";
    pub const NEEDS_RELOGIN: &str = "needs_relogin";
    pub const INTERNAL: &str = "internal";
    pub const INVALID_AVATAR: &str = "invalid_avatar";
    pub const INVALID_PROFILE: &str = "invalid_profile";
}

// ------------------------------------------------------------- Hub wire types

#[derive(Debug, Clone, Deserialize)]
pub struct WireCodeSent {
    pub cooldown_seconds: u64,
    pub expires_in_seconds: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WireTokenPair {
    pub access_token: String,
    pub access_expires_in: u64,
    pub refresh_token: String,
    pub refresh_expires_in: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WireId {
    pub id: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct WireAvatar {
    pub sha256: String,
}

/// `User` from Hub. Profile fields are absent on Hubs older than auth 0.2.0.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct WireUser {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub avatar: Option<WireAvatar>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WireSessionGrant {
    #[serde(flatten)]
    pub tokens: WireTokenPair,
    pub user: WireUser,
    pub device: WireId,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WireIdentity {
    pub kind: String,
    pub value: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WireMe {
    #[serde(default)]
    pub user: WireUser,
    pub identities: Vec<WireIdentity>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WireErrorBody {
    pub error: WireError,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WireError {
    pub code: String,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub retry_after_seconds: Option<u64>,
}
