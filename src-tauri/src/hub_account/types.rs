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

    pub fn parse_str(raw: &str) -> Result<Self, HubAccountError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "sms" | "phone" => Ok(LoginKind::Sms),
            "email" => Ok(LoginKind::Email),
            _ => Err(HubAccountError::new("invalid_request", "无效的验证方式")),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubIdentityView {
    pub kind: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubTeamView {
    pub id: String,
    pub slug: String,
    pub name: String,
    pub role: String,
    pub joined_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon_preset: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon_content_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSpeechQuotaSummary {
    pub enabled: bool,
    pub daily_minutes: u32,
    pub monthly_minutes: u32,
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
    #[serde(default)]
    pub teams: Vec<HubTeamView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speech_quota: Option<HubSpeechQuotaSummary>,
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

pub type SendCodeResponse = CodeSentView;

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
    pub const PAYLOAD_TOO_LARGE: &str = "payload_too_large";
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
pub struct WireTeam {
    pub id: String,
    pub slug: String,
    pub name: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub joined_at: String,
    #[serde(default)]
    pub icon_mode: Option<String>,
    #[serde(default)]
    pub icon_preset: Option<String>,
    #[serde(default)]
    pub icon_sha256: Option<String>,
    #[serde(default)]
    pub icon_content_type: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WireSpeechQuota {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub daily_minutes: u32,
    #[serde(default)]
    pub monthly_minutes: u32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WireMe {
    #[serde(default)]
    pub user: WireUser,
    #[serde(default)]
    pub identities: Vec<WireIdentity>,
    #[serde(default)]
    pub teams: Vec<WireTeam>,
    #[serde(default)]
    pub speech_quota: Option<WireSpeechQuota>,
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
