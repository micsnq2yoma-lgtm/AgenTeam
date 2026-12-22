//! ISS-023 Rust updater coordinator: state machine, channel gate, Hub PoP
//! protocol, cache ownership and command/event integration.
//!
//! Desktop admission is stable-only. Retained ISS-023 wire formats allow
//! old preferences to be rejected and compatibility IPC to fail closed.
//!
//! Security invariants enforced here:
//! - Every outbound Hub/feed/download request passes the egress restriction
//!   gate (`subscribe_access` + `admit_async`) and every redirect hop is gated.
//! - Direct download requests never carry Hub `Authorization` or `AT-UPD-POP-1`
//!   headers; Hub request headers always use fresh timestamp + nonce.
//! - Logs and diagnostic output never contain presigned URL query strings,
//!   `Authorization`/`Bearer`, PoP signatures, admin tokens or R2 secrets.

#[cfg(windows)]
pub(super) mod selfcheck;

use super::cache::{
    self, CacheChannel, CacheMeta, ChannelPreference, StagedDownload, UpdatePreferences,
};
use super::pop::{self, PopHeaders, PopPurpose};
use super::state::{
    CoordinatorCore, OperationTicket, UpdaterChannel, UpdaterErrorCode, UpdaterPhase,
    UpdaterSnapshot,
};
use super::version;
use base64::Engine as _;
use crate::egress_restriction::{self, EgressRestrictionStatus};
use crate::hub_account::types::{codes as hub_codes, AccountState, HubAccountError, HubAccountStatus};
use crate::hub_account::{self, UpdaterHubSession};
use crate::proxy_config;
use crate::ulog_info;
use crate::ulog_warn;
use crate::updater_commands::CheckMode;
use chrono::{DateTime, NaiveDateTime, Utc};
use futures_util::StreamExt;
use reqwest::header::{HeaderName, HeaderValue, LOCATION};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::watch;

const UPDATER_STATE_EVENT: &str = "updater:state-changed";
const LEGACY_DOWNLOAD_STARTED_EVENT: &str = "updater:download-started";
const LEGACY_DOWNLOAD_FAILED_EVENT: &str = "updater:download-failed";
const LEGACY_DOWNLOAD_PROGRESS_EVENT: &str = "updater:download-progress";
const LEGACY_READY_TO_RESTART_EVENT: &str = "updater:ready-to-restart";

const ELIGIBILITY_PATH: &str = "/v1/desktop-updates/eligibility";
const AUTHORIZE_INSTALL_PATH: &str = "/v1/desktop-updates/beta/authorize-install";
const HUB_REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const MANIFEST_REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_REQUEST_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const STABLE_INSTALL_CHECK_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_METADATA_BODY_BYTES: usize = 2 * 1024 * 1024;
const MAX_DOWNLOAD_REDIRECTS: usize = 5;

// ---------------------------------------------------------------------------
// Pure validation helpers
// ---------------------------------------------------------------------------

fn transport_loopback_allowed() -> bool {
    cfg!(debug_assertions) || cfg!(test) || crate::qa_sandbox::is_qa_sandbox()
}

fn is_loopback_host(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]")
}

fn base_allowed_url(url: &reqwest::Url) -> bool {
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    if host.is_empty() {
        return false;
    }
    match url.scheme() {
        "https" => true,
        "http" => transport_loopback_allowed() && is_loopback_host(host),
        _ => false,
    }
}

fn is_allowed_hub_url(raw: &str) -> bool {
    reqwest::Url::parse(raw)
        .map(|url| base_allowed_url(&url))
        .unwrap_or(false)
}

fn is_allowed_download_url(raw: &str) -> bool {
    reqwest::Url::parse(raw)
        .map(|url| base_allowed_url(&url))
        .unwrap_or(false)
}

fn parse_utc_rfc3339(raw: &str) -> Option<DateTime<Utc>> {
    let parsed = DateTime::parse_from_rfc3339(raw).ok()?;
    if parsed.offset().local_minus_utc() != 0 {
        return None;
    }
    Some(parsed.with_timezone(&Utc))
}

fn is_valid_rfc3339(raw: &str) -> bool {
    DateTime::parse_from_rfc3339(raw).is_ok()
}

fn is_amz_date_format(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 16
        && bytes[8] == b'T'
        && bytes[15] == b'Z'
        && bytes[..8].iter().all(|b| b.is_ascii_digit())
        && bytes[9..15].iter().all(|b| b.is_ascii_digit())
}

fn is_valid_amz_credential(value: &str, expected_date: &str, signing_date: &str) -> bool {
    let parts: Vec<&str> = value.split('/').collect();
    if parts.len() != 5 {
        return false;
    }
    let [access_key, date, region, service, terminator] = [parts[0], parts[1], parts[2], parts[3], parts[4]];
    if access_key.is_empty()
        || access_key.len() > 128
        || !access_key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return false;
    }
    date == expected_date
        && signing_date.starts_with(date)
        && region == "auto"
        && service == "s3"
        && terminator == "aws4_request"
}

/// Validate the exact R2 presigned GET URL shape from contract §3:
/// - host `https://<account_id>.r2.cloudflarestorage.com`
/// - path `/<private_bucket>/<percent-encoded-key>` (>= 2 non-empty segments)
/// - exactly six query parameters with the fixed values
/// - `X-Amz-Expires=300` and `expires_at` == signing UTC time + 300s.
fn validate_presigned_r2_url(raw_url: &str, expires_at: &str) -> Result<(), String> {
    let url = reqwest::Url::parse(raw_url).map_err(|_| "invalid presigned URL".to_string())?;
    if url.scheme() != "https" {
        return Err("presigned URL must use https".into());
    }
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err("presigned URL must not contain userinfo or fragment".into());
    }
    if url.port().is_some() {
        return Err("presigned URL must not use a custom port".into());
    }
    let host = url.host_str().ok_or_else(|| "presigned URL missing host".to_string())?;
    let Some((account_id, suffix)) = host.split_once('.') else {
        return Err("presigned URL host is not an R2 endpoint".into());
    };
    if suffix != "r2.cloudflarestorage.com"
        || account_id.is_empty()
        || !account_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err("presigned URL host is not an R2 endpoint".into());
    }
    let path = url.path();
    if !path.starts_with('/') || path.len() <= 1 {
        return Err("presigned URL path is invalid".into());
    }
    let segments: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    if segments.len() < 2
        || segments.iter().any(|segment| {
            segment.is_empty()
                || *segment == "."
                || *segment == ".."
                || segment.to_ascii_lowercase().contains("%2e")
        })
    {
        return Err("presigned URL path is invalid".into());
    }

    if url.query().map(str::is_empty).unwrap_or(true) {
        return Err("presigned URL missing query".into());
    }
    let mut params: HashMap<String, String> = HashMap::new();
    let mut count = 0usize;
    for (key, value) in url.query_pairs() {
        count += 1;
        let key = key.into_owned();
        if params.insert(key, value.into_owned()).is_some() {
            return Err("presigned URL has duplicate query parameters".into());
        }
    }
    if count != 6 || params.len() != 6 {
        return Err("presigned URL must have exactly six query parameters".into());
    }

    let algorithm = params
        .get("X-Amz-Algorithm")
        .ok_or_else(|| "missing X-Amz-Algorithm".to_string())?;
    if algorithm != "AWS4-HMAC-SHA256" {
        return Err("invalid X-Amz-Algorithm".into());
    }
    let credential = params
        .get("X-Amz-Credential")
        .ok_or_else(|| "missing X-Amz-Credential".to_string())?;
    let date = params
        .get("X-Amz-Date")
        .ok_or_else(|| "missing X-Amz-Date".to_string())?;
    if !is_amz_date_format(date) {
        return Err("invalid X-Amz-Date".into());
    }
    if !is_valid_amz_credential(credential, &date[..8], date) {
        return Err("invalid X-Amz-Credential".into());
    }
    let expires = params
        .get("X-Amz-Expires")
        .ok_or_else(|| "missing X-Amz-Expires".to_string())?;
    if expires != "300" {
        return Err("X-Amz-Expires must be 300".into());
    }
    let signed_headers = params
        .get("X-Amz-SignedHeaders")
        .ok_or_else(|| "missing X-Amz-SignedHeaders".to_string())?;
    if signed_headers != "host" {
        return Err("X-Amz-SignedHeaders must be host".into());
    }
    let signature = params
        .get("X-Amz-Signature")
        .ok_or_else(|| "missing X-Amz-Signature".to_string())?;
    if !version::is_valid_sha256(signature) {
        return Err("invalid X-Amz-Signature".into());
    }

    let signing_naive = NaiveDateTime::parse_from_str(date, "%Y%m%dT%H%M%SZ")
        .map_err(|_| "invalid X-Amz-Date".to_string())?;
    let signing = signing_naive.and_utc();
    let expires_dt = parse_utc_rfc3339(expires_at)
        .ok_or_else(|| "invalid expires_at".to_string())?;
    // Allow up to 2s cross-second skew between the Hub clock used to format
    // `expires_at` and the signed `X-Amz-Date`, while X-Amz-Expires itself
    // remains strictly 300.
    if (expires_dt.timestamp() - (signing.timestamp() + 300)).abs() > 2 {
        return Err("expires_at must equal presign time + 300s".into());
    }
    Ok(())
}

fn sanitize_url_for_diag(raw: &str) -> String {
    let Ok(url) = reqwest::Url::parse(raw) else {
        return "<invalid-url>".to_string();
    };
    let Some(host) = url.host_str() else {
        return "<invalid-url>".to_string();
    };
    let port = url
        .port()
        .map(|port| format!(":{port}"))
        .unwrap_or_default();
    format!("{}://{}{}{}", url.scheme(), host, port, url.path())
}

fn build_authorize_install_body(
    release_id: &str,
    target: &str,
    version: &str,
    sha256: &str,
) -> Result<String, String> {
    if !version::is_valid_release_id(release_id)
        || !version::is_valid_target(target)
        || !version::is_strict_version(version)
        || !version::is_valid_sha256(sha256)
    {
        return Err("invalid authorize-install body fields".into());
    }
    Ok(format!(
        r#"{{"release_id":"{release_id}","target":"{target}","version":"{version}","sha256":"{sha256}"}}"#
    ))
}

#[derive(Debug, Clone, Deserialize)]
struct BetaArtifactWire {
    url: String,
    signature: String,
}

#[derive(Debug, Clone, Deserialize)]
struct BetaManifestWire {
    version: String,
    notes: String,
    pub_date: String,
    platforms: HashMap<String, BetaArtifactWire>,
    release_id: String,
    channel: String,
    sha256: String,
    size_bytes: u64,
    generation: u64,
    expires_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BetaManifest {
    version: String,
    notes: String,
    pub_date: String,
    url: String,
    signature: String,
    release_id: String,
    sha256: String,
    size_bytes: u64,
    generation: u64,
    expires_at: String,
}

#[derive(Debug, Clone, Deserialize)]
struct StableArtifactWire {
    signature: String,
    url: String,
}

#[derive(Debug, Clone, Deserialize)]
struct StableManifestWire {
    version: String,
    #[serde(default)]
    notes: Option<String>,
    platforms: HashMap<String, StableArtifactWire>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StableManifest {
    version: String,
    notes: Option<String>,
    url: String,
    signature: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ManifestDecision<T> {
    NoUpdate { head_version: Option<String> },
    Candidate(T),
}

fn evaluate_beta_manifest_value(
    raw: &serde_json::Value,
    expected_target: &str,
    running_version: &str,
) -> Result<ManifestDecision<BetaManifest>, String> {
    if !version::is_valid_target(expected_target) {
        return Err("invalid expected target".into());
    }
    if !version::is_strict_version(running_version) {
        return Err("invalid running version".into());
    }
    let wire: BetaManifestWire =
        serde_json::from_value(raw.clone()).map_err(|_| "invalid beta manifest shape".to_string())?;
    if wire.channel != "beta" {
        return Err("beta manifest channel must be beta".into());
    }
    if !version::is_strict_version(&wire.version) {
        return Err("invalid manifest version".into());
    }
    if !version::is_valid_release_id(&wire.release_id) {
        return Err("invalid manifest release_id".into());
    }
    if !version::is_valid_sha256(&wire.sha256) {
        return Err("invalid manifest sha256".into());
    }
    if wire.size_bytes == 0 {
        return Err("invalid manifest size_bytes".into());
    }
    if wire.generation == 0 {
        return Err("invalid manifest generation".into());
    }
    if !is_valid_rfc3339(&wire.pub_date) {
        return Err("invalid manifest pub_date".into());
    }
    if wire.platforms.len() != 1 {
        return Err("manifest platforms must contain exactly the requested target".into());
    }
    let artifact = wire
        .platforms
        .get(expected_target)
        .ok_or_else(|| "manifest target missing".to_string())?;
    let signature = normalize_beta_signature(&artifact.signature)
        .ok_or_else(|| "manifest signature invalid".to_string())?;
    validate_presigned_r2_url(&artifact.url, &wire.expires_at)?;
    let manifest = BetaManifest {
        version: wire.version.clone(),
        notes: wire.notes,
        pub_date: wire.pub_date,
        url: artifact.url.clone(),
        signature,
        release_id: wire.release_id,
        sha256: wire.sha256,
        size_bytes: wire.size_bytes,
        generation: wire.generation,
        expires_at: wire.expires_at,
    };
    if version::is_strict_newer(&manifest.version, running_version) {
        Ok(ManifestDecision::Candidate(manifest))
    } else {
        Ok(ManifestDecision::NoUpdate {
            head_version: Some(manifest.version),
        })
    }
}

fn evaluate_stable_manifest_value(
    raw: &serde_json::Value,
    expected_target: &str,
    running_version: &str,
) -> Result<ManifestDecision<StableManifest>, String> {
    if !version::is_valid_target(expected_target) {
        return Err("invalid expected target".into());
    }
    if !version::is_strict_version(running_version) {
        return Err("invalid running version".into());
    }
    let wire: StableManifestWire =
        serde_json::from_value(raw.clone()).map_err(|_| "invalid stable manifest shape".to_string())?;
    if !version::is_strict_version(&wire.version) {
        return Err("invalid stable manifest version".into());
    }
    let artifact = wire
        .platforms
        .get(expected_target)
        .ok_or_else(|| "stable manifest target missing".to_string())?;
    if !is_allowed_download_url(&artifact.url) {
        return Err("stable manifest artifact URL not allowed".into());
    }
    if artifact.signature.trim().is_empty() {
        return Err("stable manifest signature missing".into());
    }
    let manifest = StableManifest {
        version: wire.version,
        notes: cache::sanitize_release_notes(wire.notes.as_deref()),
        url: artifact.url.clone(),
        signature: artifact.signature.clone(),
    };
    if version::is_strict_newer(&manifest.version, running_version) {
        Ok(ManifestDecision::Candidate(manifest))
    } else {
        Ok(ManifestDecision::NoUpdate {
            head_version: Some(manifest.version),
        })
    }
}

/// Hub beta manifests carry the raw Minisign `.sig` text, while the Tauri updater
/// plugin and the cache verifier both expect the standard-base64-wrapped form.
/// Normalize raw text into that wrapper and keep already-wrapped input unchanged.
fn normalize_beta_signature(value: &str) -> Option<String> {
    let raw_minisign_text = |text: &str| {
        text.starts_with("untrusted comment:") && text.contains('\n')
    };
    if value.is_empty() {
        return None;
    }
    if raw_minisign_text(value) {
        return Some(base64::engine::general_purpose::STANDARD.encode(value.as_bytes()));
    }
    if value.bytes().any(|byte| byte.is_ascii_whitespace()) {
        return None;
    }
    base64::engine::general_purpose::STANDARD
        .decode(value)
        .ok()
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .filter(|text| raw_minisign_text(text))
        .map(|_| value.to_string())
}

/// Synthetic local-only placeholder artifact URL for the beta install manifest.
/// Never fetched: the already verified bytes are handed to the plugin's
/// `Update::install` directly. The extension mirrors the platform package.
fn beta_install_placeholder_url(target: &str, version: &str) -> String {
    let file_name = match target {
        "windows-x86_64" => format!("AgenTeam_{version}_x64-setup.exe"),
        "darwin-aarch64" => format!("AgenTeam_{version}_aarch64.app.tar.gz"),
        _ => format!("AgenTeam_{version}_update.bin"),
    };
    format!("https://updates.invalid/{file_name}")
}

/// Build the loopback Tauri-updater manifest for beta install directly from the
/// verified active cache metadata. Deliberately avoids a second `beta/latest`
/// request after `authorize-install`: the release may already have been
/// PROMOTED (204) or the beta head may have advanced, while the authorized and
/// verified bytes remain installable.
fn build_beta_install_manifest(
    meta: &CacheMeta,
    target: &str,
) -> Result<serde_json::Value, String> {
    if meta.channel != CacheChannel::Beta
        || !version::is_valid_target(target)
        || meta.target != target
    {
        return Err("beta install metadata mismatch".into());
    }
    let normalized = normalize_beta_signature(&meta.signature)
        .ok_or_else(|| "beta install signature invalid".to_string())?;
    if normalized != meta.signature {
        return Err("beta install signature is not normalized".into());
    }
    if !is_valid_rfc3339(&meta.downloaded_at) {
        return Err("beta install downloaded_at invalid".into());
    }
    Ok(serde_json::json!({
        "version": meta.version,
        "notes": "",
        "pub_date": meta.downloaded_at,
        "platforms": {
            target: {
                "url": beta_install_placeholder_url(target, &meta.version),
                "signature": meta.signature,
            }
        }
    }))
}

#[derive(Debug, Deserialize)]
struct HubErrorWire {
    error: String,
}

fn extract_hub_error_code(body: &[u8]) -> Option<String> {
    let wire: HubErrorWire = serde_json::from_slice(body).ok()?;
    Some(wire.error)
}

fn sanitize_error_code(raw: &str) -> String {
    raw.chars()
        .take(64)
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '_' || *ch == '-')
        .collect()
}

#[derive(Debug, Deserialize)]
struct EligibilityWire {
    eligible: bool,
    org_slug: String,
    default_channel: String,
}

#[derive(Debug, Deserialize)]
struct AuthorizeInstallResponse {
    authorized: bool,
    release_id: String,
    version: String,
    generation: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EligibilityResponse {
    pub eligible: bool,
    pub org_slug: String,
    pub default_channel: String,
}

impl EligibilityResponse {
    fn denied_default() -> Self {
        Self {
            eligible: false,
            org_slug: String::new(),
            default_channel: "stable".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct InstallReadyResponse {
    pub started: bool,
}

fn now_rfc3339() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn stable_template_meta(manifest: &StableManifest, target: &str, downloaded_at: String) -> CacheMeta {
    let placeholder_sha = "0".repeat(64);
    let release_id = version::stable_release_id(&placeholder_sha)
        .unwrap_or_else(|| "rel_stable000000000000000000000000".to_string());
    CacheMeta {
        schema_version: cache::CACHE_SCHEMA_VERSION,
        channel: CacheChannel::Stable,
        target: target.to_string(),
        scope: "stable".to_string(),
        release_id,
        version: manifest.version.clone(),
        sha256: placeholder_sha,
        size_bytes: 1,
        signature: manifest.signature.clone(),
        generation: 0,
        downloaded_at,
    }
}

// ---------------------------------------------------------------------------
// Runtime state and cache cleanup
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
struct AccountKey {
    signed_in: bool,
    base_url: Option<String>,
    user_id: Option<String>,
    device_id: Option<String>,
}

impl AccountKey {
    fn from_status(status: &HubAccountStatus) -> Self {
        Self {
            signed_in: status.state == AccountState::SignedIn,
            base_url: status
                .base_url
                .as_deref()
                .map(|value| value.trim_end_matches('/').to_string()),
            user_id: status.user_id.clone(),
            device_id: status.device_id.clone(),
        }
    }

    fn from_persisted(identity: crate::hub_account::PersistedHubIdentity) -> Self {
        Self {
            signed_in: identity.signed_in,
            base_url: identity
                .base_url
                .as_deref()
                .map(|value| value.trim_end_matches('/').to_string()),
            user_id: identity.user_id,
            device_id: identity.device_id,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BetaBinding {
    base_url: String,
    user_id: String,
    device_id: String,
    org_slug: String,
    scope: String,
    target: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CleanupTarget {
    root: PathBuf,
    scope: String,
    target: String,
}

#[derive(Debug, Clone)]
enum PendingAvailableCandidate {
    Stable {
        manifest: StableManifest,
        target: String,
    },
    Beta {
        manifest: BetaManifest,
        binding: BetaBinding,
        target: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SkipDecision {
    SuppressAsSkipped,
    Proceed,
    ClearSkippedAndProceed,
}

fn evaluate_skip_decision(
    candidate_version: &str,
    skipped_version: Option<&str>,
    mode: CheckMode,
) -> SkipDecision {
    let Some(skipped) = skipped_version else {
        return SkipDecision::Proceed;
    };
    match version::compare_semver(candidate_version, skipped) {
        Some(std::cmp::Ordering::Greater) => SkipDecision::ClearSkippedAndProceed,
        Some(std::cmp::Ordering::Equal) | Some(std::cmp::Ordering::Less) => match mode {
            CheckMode::Auto => SkipDecision::SuppressAsSkipped,
            CheckMode::Manual => SkipDecision::ClearSkippedAndProceed,
        },
        None => SkipDecision::ClearSkippedAndProceed,
    }
}

fn is_beta_url_expiring(expires_at: &str) -> bool {
    let Ok(parsed) = DateTime::parse_from_rfc3339(expires_at) else {
        return true;
    };
    let expiry_utc = parsed.with_timezone(&Utc);
    expiry_utc <= Utc::now() + chrono::Duration::seconds(15)
}

struct RuntimeState {
    core: CoordinatorCore,
    app: Option<AppHandle>,
    updates_root: Option<PathBuf>,
    running_version: String,
    initialized: bool,
    active_cancel: Option<Arc<AtomicBool>>,
    account_key: Option<AccountKey>,
    beta_binding: Option<BetaBinding>,
    channel_preference: Option<ChannelPreference>,
    update_preferences: UpdatePreferences,
    pending_available: Option<PendingAvailableCandidate>,
    pending_cleanup: Vec<CleanupTarget>,
}

impl RuntimeState {
    fn new() -> Self {
        Self {
            core: CoordinatorCore::new("0.0.0"),
            app: None,
            updates_root: None,
            running_version: "0.0.0".to_string(),
            initialized: false,
            active_cancel: None,
            account_key: None,
            beta_binding: None,
            channel_preference: None,
            update_preferences: UpdatePreferences::default(),
            pending_available: None,
            pending_cleanup: Vec::new(),
        }
    }
}

static RUNTIME: OnceLock<Mutex<RuntimeState>> = OnceLock::new();

fn runtime() -> &'static Mutex<RuntimeState> {
    RUNTIME.get_or_init(|| Mutex::new(RuntimeState::new()))
}

fn lock_runtime() -> MutexGuard<'static, RuntimeState> {
    runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn emit_snapshot(app: &AppHandle, snapshot: &UpdaterSnapshot) {
    let _ = app.emit(UPDATER_STATE_EVENT, snapshot);
}

fn emit_legacy_started(app: &AppHandle, version: &str) {
    let _ = app.emit(
        LEGACY_DOWNLOAD_STARTED_EVENT,
        super::UpdateReadyInfo {
            version: version.to_string(),
        },
    );
}

fn emit_legacy_failed(app: &AppHandle, version: &str) {
    let _ = app.emit(
        LEGACY_DOWNLOAD_FAILED_EVENT,
        super::UpdateReadyInfo {
            version: version.to_string(),
        },
    );
}

fn emit_legacy_ready(app: &AppHandle, version: &str) {
    let _ = app.emit(
        LEGACY_READY_TO_RESTART_EVENT,
        super::UpdateReadyInfo {
            version: version.to_string(),
        },
    );
}

fn emit_legacy_progress(app: &AppHandle, downloaded: u64, total: Option<u64>) {
    let percent = total.and_then(|total| {
        if total == 0 {
            None
        } else {
            Some((downloaded.min(total).saturating_mul(100) / total) as u32)
        }
    });
    let _ = app.emit(
        LEGACY_DOWNLOAD_PROGRESS_EVENT,
        super::DownloadProgress {
            downloaded,
            total,
            percent,
        },
    );
}

fn cancel_active_locked(state: &mut RuntimeState) {
    if let Some(token) = state.active_cancel.take() {
        token.store(true, Ordering::SeqCst);
    }
}

fn clear_active_cancel_if_same(state: &mut RuntimeState, cancel: &Arc<AtomicBool>) {
    if state
        .active_cancel
        .as_ref()
        .is_some_and(|active| Arc::ptr_eq(active, cancel))
    {
        state.active_cancel = None;
    }
}

fn schedule_scope_cleanup_locked(state: &mut RuntimeState, scope: &str, target: &str) {
    let Some(root) = state.updates_root.clone() else {
        return;
    };
    if version::is_valid_scope(scope) && version::is_valid_target(target) {
        let _ = cache::clear_active(&root, scope, target);
        let target_entry = CleanupTarget {
            root,
            scope: scope.to_string(),
            target: target.to_string(),
        };
        if !state.pending_cleanup.contains(&target_entry) {
            state.pending_cleanup.push(target_entry);
        }
    }
}

fn cleanup_beta_binding_and_ready_locked(state: &mut RuntimeState) -> bool {
    let mut scheduled = false;
    if let Some(binding) = state.beta_binding.take() {
        let scope = binding.scope.clone();
        let target = binding.target.clone();
        schedule_scope_cleanup_locked(state, &scope, &target);
        scheduled = true;
    }
    if let Some(meta) = state.core.ready_meta() {
        if meta.channel == CacheChannel::Beta {
            let scope = meta.scope.clone();
            let target = meta.target.clone();
            schedule_scope_cleanup_locked(state, &scope, &target);
            scheduled = true;
        }
    }
    scheduled
}

fn flush_pending_cleanup_locked(state: &mut RuntimeState) {
    let pending = std::mem::take(&mut state.pending_cleanup);
    let mut retry = Vec::new();
    for entry in pending {
        if cache::clear_scope_artifacts(&entry.root, &entry.scope, &entry.target).is_err() {
            retry.push(entry);
        }
    }
    if !retry.is_empty() {
        ulog_warn!(
            "[updater] cache cleanup deferred pending_count={}",
            retry.len()
        );
        retry.extend(state.pending_cleanup.drain(..));
        state.pending_cleanup = retry;
    }
}

fn spawn_cleanup_flush() {
    let _ = tauri::async_runtime::spawn(async move {
        let _ = tauri::async_runtime::spawn_blocking(|| {
            let mut state = lock_runtime();
            flush_pending_cleanup_locked(&mut state);
        })
        .await;
    });
}

fn cleanup_beta_scopes_except(root: &Path, current_target: &str, keep_scope: Option<&str>) {
    let v2 = cache::v2_root(root);
    let Ok(entries) = std::fs::read_dir(&v2) else {
        return;
    };
    for entry in entries.flatten() {
        let scope_name = entry.file_name().to_string_lossy().to_string();
        if !scope_name.starts_with("beta-") || !version::is_valid_scope(&scope_name) {
            continue;
        }
        if keep_scope == Some(scope_name.as_str()) {
            continue;
        }
        let Ok(targets) = std::fs::read_dir(entry.path()) else {
            continue;
        };
        for target_entry in targets.flatten() {
            let target_name = target_entry.file_name().to_string_lossy().to_string();
            if !version::is_valid_target(&target_name) {
                continue;
            }
            let _ = cache::clear_scope_artifacts(root, &scope_name, &target_name);
        }
    }
    if version::is_valid_target(current_target) {
        cache::cleanup_temp_dirs(root, "stable", current_target);
    }
}

fn cleanup_beta_scopes(root: &Path, current_target: &str) {
    cleanup_beta_scopes_except(root, current_target, None);
}

fn binding_is_valid_for_target(binding: &BetaBinding, target: &str) -> bool {
    version::is_valid_target(target)
        && binding.base_url == hub_account::OFFICIAL_HUB_URL
        && version::is_valid_user_id(&binding.user_id)
        && !binding.device_id.is_empty()
        && binding.device_id.len() <= 128
        && binding.device_id.bytes().all(|b| b.is_ascii_graphic())
        && version::is_valid_org_slug(&binding.org_slug)
        && binding.target == target
        && version::beta_scope(&binding.org_slug, &binding.user_id).as_deref()
            == Some(binding.scope.as_str())
        && version::is_valid_scope(&binding.scope)
}

fn binding_valid(binding: &BetaBinding) -> bool {
    let target = super::get_update_target();
    binding_is_valid_for_target(binding, &target)
}

fn account_key_matches_preference(key: &AccountKey, preference: &ChannelPreference) -> bool {
    key.signed_in
        && key.base_url.as_deref() == Some(preference.official_origin.as_str())
        && key.user_id.as_deref() == Some(preference.user_id.as_str())
        && key.device_id.as_deref() == Some(preference.device_id.as_str())
}

fn channel_preference_from_binding(
    binding: &BetaBinding,
    selected_channel: CacheChannel,
) -> ChannelPreference {
    ChannelPreference {
        official_origin: binding.base_url.clone(),
        user_id: binding.user_id.clone(),
        device_id: binding.device_id.clone(),
        org_slug: binding.org_slug.clone(),
        scope: binding.scope.clone(),
        selected_channel,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StartupChannelPlan {
    preference: Option<ChannelPreference>,
    clear_preference: bool,
}

// The wire and cache formats still recognize legacy channels. Only the
// public stable feed is admitted by the desktop, including old IPC callers.
fn desktop_channel_supported(channel: UpdaterChannel) -> bool {
    channel == UpdaterChannel::Stable
}

fn stable_runtime(state: &RuntimeState) -> bool {
    desktop_channel_supported(state.core.effective_channel())
        && desktop_channel_supported(state.core.selected_channel())
}

fn stable_ready(state: &RuntimeState) -> bool {
    stable_ready_for_target(state, super::get_update_target())
}

fn stable_ready_for_target(state: &RuntimeState, target: &str) -> bool {
    stable_runtime(state)
        && state.core.is_renderable_ready()
        && matches!(
            state.core.snapshot().error_code,
            None | Some(UpdaterErrorCode::Offline | UpdaterErrorCode::ServerError | UpdaterErrorCode::EgressBlocked)
        )
        && state.core.ready_meta().is_some_and(|meta| {
            meta.channel == CacheChannel::Stable && meta.target == target && meta.validate().is_ok()
        })
}

fn resolve_startup_channel(
    preference: Option<ChannelPreference>,
    identity: Option<&AccountKey>,
    target: &str,
) -> StartupChannelPlan {
    let Some(preference) = preference else {
        return StartupChannelPlan {
            preference: None,
            clear_preference: false,
        };
    };
    let identity_matches = identity
        .is_some_and(|key| account_key_matches_preference(key, &preference));
    if preference.validate().is_err()
        || !version::is_valid_target(target)
        || preference.selected_channel != CacheChannel::Stable
        || !identity_matches
    {
        return StartupChannelPlan {
            preference: None,
            clear_preference: true,
        };
    }
    StartupChannelPlan {
        preference: Some(preference),
        clear_preference: false,
    }
}

fn persist_channel_preference_locked(
    state: &mut RuntimeState,
    preference: ChannelPreference,
) {
    if preference.validate().is_err() {
        clear_channel_preference_locked(state);
        return;
    }
    state.channel_preference = Some(preference.clone());
    if let Some(root) = state.updates_root.as_ref() {
        if cache::write_channel_preference_atomic(root, &preference).is_err() {
            ulog_warn!("[updater] channel preference write failed");
        }
    }
}

fn clear_channel_preference_locked(state: &mut RuntimeState) {
    state.channel_preference = None;
    if let Some(root) = state.updates_root.as_ref() {
        if cache::clear_channel_preference(root).is_err() {
            ulog_warn!("[updater] channel preference remove failed");
        }
    }
}

/// Explicit beta loss / denial removes only a beta preference; a valid stable
/// preference for the same account is harmless and kept.
fn clear_beta_preference_locked(state: &mut RuntimeState) {
    if state
        .channel_preference
        .as_ref()
        .is_some_and(|preference| preference.selected_channel == CacheChannel::Beta)
    {
        clear_channel_preference_locked(state);
    }
}

/// Persist the user's explicit stable switch, preserving the bound account
/// identity when available.
fn persist_stable_preference_locked(state: &mut RuntimeState) {
    let existing_binding = state.beta_binding.clone();
    let existing_preference = state.channel_preference.clone();
    let next = existing_binding
        .as_ref()
        .map(|binding| channel_preference_from_binding(binding, CacheChannel::Stable))
        .filter(|preference| preference.validate().is_ok())
        .or_else(|| {
            existing_preference.and_then(|mut preference| {
                preference.selected_channel = CacheChannel::Stable;
                preference.validate().ok().map(|_| preference)
            })
        });
    match next {
        Some(preference) => persist_channel_preference_locked(state, preference),
        None => clear_channel_preference_locked(state),
    }
}

fn session_matches_binding(session: &UpdaterHubSession, binding: &BetaBinding) -> bool {
    session.base_url.trim_end_matches('/') == binding.base_url
        && session.user_id == binding.user_id
        && session.device_id == binding.device_id
}

fn updater_pubkey(app: &AppHandle) -> Option<String> {
    super::updater_setting(app, "pubkey")
        .ok()
        .and_then(|value| value.as_str())
        .map(|value| value.to_string())
}

fn persist_update_preferences_locked(state: &mut RuntimeState) {
    if let Some(root) = state.updates_root.as_ref() {
        if cache::write_update_preferences_atomic(root, &state.update_preferences).is_err() {
            ulog_warn!("[updater] update preferences write failed");
        }
    }
}

fn clear_skipped_version_pref_locked(state: &mut RuntimeState, channel: UpdaterChannel) -> bool {
    let slot = match channel {
        UpdaterChannel::Stable => &mut state.update_preferences.skipped_stable_version,
        UpdaterChannel::Beta => &mut state.update_preferences.skipped_beta_version,
    };
    let pref_changed = slot.take().is_some();
    let core_changed = state.core.clear_skipped_version_for(channel);
    if pref_changed {
        persist_update_preferences_locked(state);
    }
    pref_changed || core_changed
}

fn resolve_candidate_skip_locked(
    state: &mut RuntimeState,
    channel: UpdaterChannel,
    candidate: &str,
    mode: CheckMode,
) -> SkipDecision {
    let decision = evaluate_skip_decision(candidate, state.core.skipped_version_for(channel), mode);
    if decision == SkipDecision::ClearSkippedAndProceed {
        clear_skipped_version_pref_locked(state, channel);
    }
    decision
}

fn load_and_prune_update_preferences_locked(state: &mut RuntimeState, running: &str) {
    let mut prefs = state
        .updates_root
        .as_ref()
        .map(|root| cache::read_update_preferences_or_default(root))
        .unwrap_or_default();
    let mut dirty = false;
    if let Some(skipped) = prefs.skipped_stable_version.as_deref() {
        if version::compare_semver(running, skipped) != Some(std::cmp::Ordering::Less) {
            prefs.skipped_stable_version = None;
            dirty = true;
        }
    }
    if prefs.skipped_beta_version.take().is_some() {
        dirty = true;
    }
    state.update_preferences = prefs.clone();
    state.core.load_preferences(
        prefs.auto_check_enabled,
        prefs.skipped_stable_version,
        prefs.skipped_beta_version,
    );
    if dirty {
        persist_update_preferences_locked(state);
    }
}

fn is_version_suppressed_by_skip(
    state: &RuntimeState,
    channel: UpdaterChannel,
    candidate_version: &str,
) -> bool {
    evaluate_skip_decision(
        candidate_version,
        state.core.skipped_version_for(channel),
        CheckMode::Auto,
    ) == SkipDecision::SuppressAsSkipped
}

fn restore_stable_startup_cache(
    state: &mut RuntimeState,
    root: &Path,
    target: &str,
    pubkey: Option<&str>,
) {
    if !version::is_valid_target(target) {
        return;
    }
    let running = state.running_version.clone();
    if let Some(pubkey_value) = pubkey {
        let verified = {
            let verifier = |bytes: &[u8], signature: &str| {
                super::verify::verify_with_key(
                    bytes,
                    signature,
                    pubkey_value,
                    "Desktop update",
                )
            };
            cache::load_verified_active(root, "stable", target, &verifier)
        };
        match verified {
            Ok(Some((meta, _bytes))) => {
                let valid_stable = meta.channel == CacheChannel::Stable
                    && meta.scope == "stable"
                    && meta.target == target
                    && meta.generation == 0
                    && version::stable_release_id(&meta.sha256).as_deref()
                        == Some(meta.release_id.as_str())
                    && version::is_strict_newer(&meta.version, &running);
                if valid_stable && !is_version_suppressed_by_skip(state, UpdaterChannel::Stable, &meta.version) {
                    let notes = cache::read_release_notes(root, "stable", target, &meta.release_id);
                    state.core.restore_ready_from_cache_with_notes(meta, notes);
                } else {
                    let _ = cache::clear_scope_artifacts(root, "stable", target);
                }
            }
            Ok(None) => {}
            Err(_) => {
                let _ = cache::clear_scope_artifacts(root, "stable", target);
            }
        }
    } else {
        let _ = cache::clear_scope_artifacts(root, "stable", target);
    }
}

pub(crate) fn initialize_runtime(app: &AppHandle) {
    let running = app.package_info().version.to_string();
    let target = super::get_update_target().to_string();
    let updates_root = crate::app_dirs::agenteam_data_dir().map(|dir| cache::updates_dir_from_data_dir(&dir));
    let pubkey = updater_pubkey(app);

    let mut state = lock_runtime();
    if state.initialized {
        state.app = Some(app.clone());
        return;
    }
    state.app = Some(app.clone());
    state.running_version = running.clone();
    state.updates_root = updates_root.clone();
    state.core = CoordinatorCore::new(running.clone());
    state.active_cancel = None;
    state.beta_binding = None;
    state.channel_preference = None;
    state.pending_available = None;
    state.pending_cleanup.clear();
    load_and_prune_update_preferences_locked(&mut state, &running);

    let existing_account_key = state.account_key.clone();
    let identity = existing_account_key.or_else(|| {
        hub_account::persisted_hub_identity().map(AccountKey::from_persisted)
    });
    state.account_key = identity.clone();

    let loaded_preference = if let Some(root) = updates_root.as_ref() {
        // Legacy v1 quarantine runs once at startup, inside the updater mutex,
        // before any check/download/install can begin. Old JSON is never read.
        let report = cache::quarantine_legacy_cache(root);
        if report.quarantined_dir.is_some() || report.removed_files > 0 {
            ulog_info!(
                "[updater] legacy cache quarantined path={} removed_files={}",
                report
                    .quarantined_dir
                    .as_ref()
                    .map(|path| path.display().to_string())
                    .unwrap_or_else(|| "-".to_string()),
                report.removed_files
            );
        }
        match cache::read_channel_preference(root) {
            Ok(preference) => preference,
            Err(_) => {
                ulog_warn!("[updater] ignoring invalid channel preference");
                if cache::clear_channel_preference(root).is_err() {
                    ulog_warn!("[updater] channel preference remove failed");
                }
                None
            }
        }
    } else {
        None
    };
    let plan = resolve_startup_channel(loaded_preference, identity.as_ref(), &target);
    state.channel_preference = plan.preference;
    if let Some(root) = updates_root.as_ref() {
        if plan.clear_preference && cache::clear_channel_preference(root).is_err() {
            ulog_warn!("[updater] channel preference remove failed");
        }
        cleanup_beta_scopes(root, &target);
        restore_stable_startup_cache(&mut state, root, &target, pubkey.as_deref());
    }
    state.initialized = true;
    let snapshot = state.core.snapshot();
    drop(state);
    emit_snapshot(app, &snapshot);
}

pub(crate) fn ensure_initialized(app: &AppHandle) {
    let initialized = lock_runtime().initialized;
    if !initialized {
        initialize_runtime(app);
    }
}

pub(crate) fn on_hub_account_changed(status: &HubAccountStatus) {
    let key = AccountKey::from_status(status);
    let mut state = lock_runtime();
    if !state.initialized {
        state.account_key = Some(key);
        return;
    }
    if state.account_key.as_ref() == Some(&key) {
        return;
    }
    state.account_key = Some(key.clone());
    // A Hub login or logout does not invalidate a public stable transfer.
    if stable_runtime(&state) {
        return;
    }
    let app = state.app.clone();
    cancel_active_locked(&mut state);
    state.pending_available = None;
    let cleanup = cleanup_beta_binding_and_ready_locked(&mut state);
    clear_channel_preference_locked(&mut state);
    state.core.on_account_session_changed(key.signed_in);
    let snapshot = state.core.snapshot();
    drop(state);
    if let Some(app) = app {
        emit_snapshot(&app, &snapshot);
    }
    if cleanup {
        spawn_cleanup_flush();
    }
}

pub(crate) fn snapshot_now(app: &AppHandle) -> UpdaterSnapshot {
    ensure_initialized(app);
    lock_runtime().core.snapshot()
}

pub(crate) fn pending_ready_version(app: &AppHandle) -> Option<String> {
    ensure_initialized(app);
    let state = lock_runtime();
    if stable_ready(&state) {
        state.core.snapshot().version
    } else {
        None
    }
}

fn current_snapshot() -> UpdaterSnapshot {
    lock_runtime().core.snapshot()
}

// ---------------------------------------------------------------------------
// Egress gate, HTTP transport, PoP signed Hub requests
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GateError {
    Blocked,
    Cancelled,
}

async fn wait_for_cancel(cancel: &Arc<AtomicBool>) {
    if cancel.load(Ordering::SeqCst) {
        return;
    }
    loop {
        tokio::time::sleep(Duration::from_millis(25)).await;
        if cancel.load(Ordering::SeqCst) {
            return;
        }
    }
}

async fn race_admission<F>(
    cancel: &Arc<AtomicBool>,
    admit: F,
    rx: watch::Receiver<EgressRestrictionStatus>,
) -> Result<watch::Receiver<EgressRestrictionStatus>, GateError>
where
    F: Future<Output = Result<Option<std::net::IpAddr>, String>>,
{
    if cancel.load(Ordering::SeqCst) {
        return Err(GateError::Cancelled);
    }
    tokio::pin!(admit);
    tokio::select! {
        biased;
        _ = wait_for_cancel(cancel) => Err(GateError::Cancelled),
        result = &mut admit => match result {
            Ok(_) if egress_restriction::is_allowed() => Ok(rx),
            _ => Err(GateError::Blocked),
        }
    }
}

async fn admit_gate(cancel: &Arc<AtomicBool>) -> Result<watch::Receiver<EgressRestrictionStatus>, GateError> {
    // `admit_async` already implements the finite Suspect hold and immediately
    // returns Err for hard-locked Mismatch/Unavailable states. Never wait on
    // `rx.changed()` without a deadline here: a locked gate would hang forever.
    let rx = egress_restriction::subscribe_access();
    let admit = egress_restriction::admit_async(egress_restriction::ADMISSION_HOLD_TIMEOUT);
    race_admission(cancel, admit, rx).await
}

async fn await_with_gate<F>(
    future: F,
    cancel: &Arc<AtomicBool>,
    rx: &mut watch::Receiver<EgressRestrictionStatus>,
) -> Result<F::Output, GateError>
where
    F: Future,
{
    tokio::pin!(future);
    loop {
        tokio::select! {
            biased;
            _ = wait_for_cancel(cancel) => return Err(GateError::Cancelled),
            changed = rx.changed() => {
                if changed.is_err() {
                    return Err(GateError::Blocked);
                }
                let allowed = rx.borrow().is_allowed();
                if !allowed {
                    return Err(GateError::Blocked);
                }
            }
            output = &mut future => {
                if !egress_restriction::is_allowed() {
                    return Err(GateError::Blocked);
                }
                return Ok(output);
            }
        }
    }
}

// Only fixed labels reach unified logs. reqwest errors and their sources may
// contain signed URLs, proxy credentials or untrusted response text.
fn transport_kind(error: &reqwest::Error) -> &'static str {
    if error.is_timeout() {
        return "timeout";
    }
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        if let Some(io) = cause.downcast_ref::<std::io::Error>() {
            match io.kind() {
                std::io::ErrorKind::ConnectionReset => return "reset",
                std::io::ErrorKind::UnexpectedEof => return "eof",
                _ => {}
            }
        }
        if cause.is::<rustls::Error>() {
            return "tls";
        }
        source = cause.source();
    }
    if error.is_connect() { "connect" }
    else if error.is_body() { "body" }
    else if error.is_decode() { "decode" }
    else if error.is_request() { "request" }
    else { "other" }
}

fn transfer_endpoint(raw: &str) -> String {
    reqwest::Url::parse(raw)
        .ok()
        .and_then(|url| Some(format!("{}{}", url.host_str()?, url.path())))
        .unwrap_or_else(|| "<invalid-url>".into())
}

fn log_transfer_failure(
    stage: &'static str,
    retry: u8,
    raw: &str,
    status: Option<u16>,
    kind: &'static str,
) {
    let endpoint = transfer_endpoint(raw);
    ulog_warn!(
        "[updater] stage={} retry={} endpoint={} status={} kind={}",
        stage, retry, endpoint, status.map_or_else(|| "-".into(), |s| s.to_string()), kind
    );
}

fn classify_reqwest_error(error: &reqwest::Error) -> UpdaterErrorCode {
    if error.is_timeout() || error.is_connect() || error.is_request() {
        UpdaterErrorCode::Offline
    } else {
        UpdaterErrorCode::ServerError
    }
}

fn build_external_client(running: &str, timeout: Duration) -> Result<reqwest::Client, ()> {
    #[allow(clippy::disallowed_methods)]
    let builder = reqwest::Client::builder()
        .http1_only()
        .user_agent(format!("AgenTeam-Updater/{running}"))
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(DOWNLOAD_IDLE_TIMEOUT)
        .timeout(timeout);
    proxy_config::build_client_with_proxy(builder).map_err(|_| ())
}

const LOOPBACK_SERVER_DEADLINE: Duration = Duration::from_secs(20);
const LOOPBACK_CONN_DEADLINE: Duration = Duration::from_secs(3);
const LOOPBACK_MAX_REQUEST_HEADER_BYTES: usize = 16 * 1024;
const MAX_LOG_DETAIL_BYTES: usize = 240;

struct LoopbackManifestServer {
    url: String,
    ca_cert_der: Vec<u8>,
    addr: std::net::SocketAddr,
    stop: Arc<AtomicBool>,
    finished: Arc<AtomicBool>,
    active_stream: Arc<std::sync::Mutex<Option<std::net::TcpStream>>>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl Drop for LoopbackManifestServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.active_stream.lock() {
            if let Some(stream) = guard.take() {
                let _ = stream.shutdown(std::net::Shutdown::Both);
            }
        }
        if !self.finished.load(Ordering::SeqCst) {
            let _ = std::net::TcpStream::connect_timeout(&self.addr, Duration::from_millis(50));
        }
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn is_log_token_delimiter(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, '"' | '\'' | ')' | ']' | '>' | ',' | ';')
}

fn redact_url_userinfo(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    while let Some(rel) = input[cursor..].find("://") {
        let scheme_end = cursor + rel;
        let auth_start = scheme_end + 3;
        let auth_slice = &input[auth_start..];
        let auth_len = auth_slice
            .find(|c: char| matches!(c, '/' | '?' | '#') || is_log_token_delimiter(c))
            .unwrap_or(auth_slice.len());
        let authority = &auth_slice[..auth_len];
        out.push_str(&input[cursor..auth_start]);
        if let Some(at_pos) = authority.rfind('@') {
            out.push_str("<redacted>");
            out.push_str(&authority[at_pos..]);
        } else {
            out.push_str(authority);
        }
        cursor = auth_start + auth_len;
    }
    out.push_str(&input[cursor..]);
    out
}

fn redact_query_and_fragment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '?' || ch == '#' {
            out.push(ch);
            out.push_str("<redacted>");
            while let Some(&next) = chars.peek() {
                if is_log_token_delimiter(next) || (ch == '?' && next == '#') {
                    break;
                }
                chars.next();
            }
        } else {
            out.push(ch);
        }
    }
    out
}

fn redact_all_bearer_tokens(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    while let Some(rel) = lower[cursor..].find("bearer ") {
        let pos = cursor + rel;
        let prev_is_word = pos > 0
            && input[..pos]
                .chars()
                .next_back()
                .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
        if prev_is_word {
            out.push_str(&input[cursor..pos + 7]);
            cursor = pos + 7;
            continue;
        }
        let token_start = pos + 7;
        let rest = &input[token_start..];
        let token_len = rest.find(is_log_token_delimiter).unwrap_or(rest.len());
        out.push_str(&input[cursor..token_start]);
        if token_len > 0 {
            out.push_str("<redacted>");
        }
        cursor = token_start + token_len;
    }
    out.push_str(&input[cursor..]);
    out
}

fn sanitize_error_detail_for_log(raw: &str) -> String {
    // 1. Collapse newlines/tabs/consecutive whitespace to single spaces.
    let mut collapsed = String::with_capacity(raw.len());
    let mut prev_space = false;
    for ch in raw.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                collapsed.push(' ');
                prev_space = true;
            }
        } else {
            collapsed.push(ch);
            prev_space = false;
        }
    }
    // 2. Redact URL userinfo@, ?query, #fragment, and all Bearer tokens.
    let without_userinfo = redact_url_userinfo(&collapsed);
    let without_query_frag = redact_query_and_fragment(&without_userinfo);
    let redacted = redact_all_bearer_tokens(&without_query_frag);
    // 3. Trim and enforce a strict UTF-8 char-boundary byte cap (including "...").
    let trimmed = redacted.trim();
    if trimmed.len() <= MAX_LOG_DETAIL_BYTES {
        return trimmed.to_string();
    }
    let mut end = MAX_LOG_DETAIL_BYTES.saturating_sub(3);
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...", &trimmed[..end])
}

fn build_loopback_tls_config() -> Result<(Arc<rustls::ServerConfig>, Vec<u8>), String> {
    let ca_key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)
        .map_err(|e| format!("loopback CA keygen failed: {e}"))?;
    let mut ca_params = rcgen::CertificateParams::new(Vec::<String>::new())
        .map_err(|e| format!("loopback CA params failed: {e}"))?;
    ca_params.distinguished_name = rcgen::DistinguishedName::new();
    ca_params
        .distinguished_name
        .push(rcgen::DnType::CommonName, "AgenTeam Loopback Updater CA");
    ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    ca_params.key_usages = vec![rcgen::KeyUsagePurpose::KeyCertSign];
    let ca_cert = ca_params
        .self_signed(&ca_key)
        .map_err(|e| format!("loopback CA self-sign failed: {e}"))?;
    let ca_cert_der = ca_cert.der().to_vec();
    let issuer = rcgen::Issuer::new(ca_params, ca_key);

    let leaf_key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)
        .map_err(|e| format!("loopback leaf keygen failed: {e}"))?;
    let mut leaf_params = rcgen::CertificateParams::new(Vec::<String>::new())
        .map_err(|e| format!("loopback leaf params failed: {e}"))?;
    leaf_params.distinguished_name = rcgen::DistinguishedName::new();
    leaf_params
        .distinguished_name
        .push(rcgen::DnType::CommonName, "127.0.0.1");
    leaf_params.subject_alt_names = vec![rcgen::SanType::IpAddress(std::net::IpAddr::V4(
        std::net::Ipv4Addr::LOCALHOST,
    ))];
    leaf_params.is_ca = rcgen::IsCa::ExplicitNoCa;
    leaf_params.key_usages = vec![rcgen::KeyUsagePurpose::DigitalSignature];
    leaf_params.extended_key_usages = vec![rcgen::ExtendedKeyUsagePurpose::ServerAuth];
    let leaf_cert = leaf_params
        .signed_by(&leaf_key, &issuer)
        .map_err(|e| format!("loopback leaf sign failed: {e}"))?;

    let leaf_key_der = rustls::pki_types::PrivateKeyDer::Pkcs8(
        rustls::pki_types::PrivatePkcs8KeyDer::from(leaf_key.serialize_der()),
    );
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut server_config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("loopback TLS versions failed: {e}"))?
        .with_no_client_auth()
        .with_single_cert(vec![leaf_cert.der().clone()], leaf_key_der)
        .map_err(|e| format!("loopback TLS cert config failed: {e}"))?;
    server_config.alpn_protocols = vec![b"http/1.1".to_vec()];
    server_config.max_early_data_size = 0;
    server_config.send_tls13_tickets = 0;
    server_config.session_storage = Arc::new(rustls::server::NoServerSessionStorage {});
    Ok((Arc::new(server_config), ca_cert_der))
}

fn serve_loopback_https_connection(
    stream: std::net::TcpStream,
    server_config: &Arc<rustls::ServerConfig>,
    body: &[u8],
    stop: &Arc<AtomicBool>,
    active_stream: &Arc<std::sync::Mutex<Option<std::net::TcpStream>>>,
    conn_budget: Duration,
) -> bool {
    use std::io::{Read, Write};

    struct ActiveStreamGuard<'a> {
        slot: &'a Arc<std::sync::Mutex<Option<std::net::TcpStream>>>,
    }
    impl Drop for ActiveStreamGuard<'_> {
        fn drop(&mut self) {
            if let Ok(mut guard) = self.slot.lock() {
                *guard = None;
            }
        }
    }

    if let Ok(cloned) = stream.try_clone() {
        if let Ok(mut guard) = active_stream.lock() {
            *guard = Some(cloned);
        }
    }
    let _active_guard = ActiveStreamGuard {
        slot: active_stream,
    };
    if stop.load(Ordering::SeqCst) {
        let _ = stream.shutdown(std::net::Shutdown::Both);
        return false;
    }

    // Accepted sockets inherit nonblocking mode on macOS/BSD; restore blocking
    // I/O so TLS handshake and request reads never race into ConnectionReset.
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_nodelay(true);

    let conn_deadline = Instant::now() + conn_budget;
    let Ok(conn) = rustls::ServerConnection::new(Arc::clone(server_config)) else {
        return false;
    };
    let mut tls = rustls::StreamOwned::new(conn, stream);
    let mut request = Vec::with_capacity(512);
    let mut chunk = [0u8; 1024];
    let mut header_complete = false;

    loop {
        if stop.load(Ordering::SeqCst) {
            return false;
        }
        let Some(remaining) = conn_deadline.checked_duration_since(Instant::now()) else {
            return false;
        };
        let slice_timeout = remaining.min(Duration::from_millis(200));
        let _ = tls.sock.set_read_timeout(Some(slice_timeout));
        let _ = tls.sock.set_write_timeout(Some(slice_timeout));

        match tls.read(&mut chunk) {
            Ok(0) => {
                // Peer closed before sending a complete HTTP header terminator.
                return false;
            }
            Ok(n) => {
                let allowed = LOOPBACK_MAX_REQUEST_HEADER_BYTES.saturating_sub(request.len());
                let take = n.min(allowed);
                request.extend_from_slice(&chunk[..take]);
                if request.windows(4).any(|w| w == b"\r\n\r\n") {
                    header_complete = true;
                    break;
                }
                if request.len() >= LOOPBACK_MAX_REQUEST_HEADER_BYTES {
                    return false;
                }
            }
            Err(err)
                if matches!(
                    err.kind(),
                    std::io::ErrorKind::WouldBlock
                        | std::io::ErrorKind::TimedOut
                        | std::io::ErrorKind::Interrupted
                ) =>
            {
                continue;
            }
            Err(_) => return false,
        }
    }

    if !header_complete || stop.load(Ordering::SeqCst) {
        return false;
    }
    let Some(write_remaining) = conn_deadline.checked_duration_since(Instant::now()) else {
        return false;
    };
    let _ = tls.sock.set_write_timeout(Some(write_remaining));
    let header = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    if tls.write_all(header.as_bytes()).is_err() || tls.write_all(body).is_err() {
        return false;
    }
    let _ = tls.flush();
    tls.conn.send_close_notify();
    while tls.conn.wants_write() {
        if stop.load(Ordering::SeqCst) || Instant::now() >= conn_deadline {
            break;
        }
        match tls.conn.write_tls(&mut tls.sock) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
    }
    let _ = tls.sock.flush();
    let _ = tls.sock.shutdown(std::net::Shutdown::Write);
    let drain_timeout = conn_deadline
        .checked_duration_since(Instant::now())
        .map_or(Duration::from_millis(1), |rem| {
            rem.min(Duration::from_millis(250))
        });
    let _ = tls.sock.set_read_timeout(Some(drain_timeout));
    let mut drain = [0u8; 256];
    let _ = tls.sock.read(&mut drain);
    true
}

fn start_loopback_manifest_server_with_budget(
    body: Vec<u8>,
    conn_budget: Duration,
) -> Result<LoopbackManifestServer, String> {
    let (server_config, ca_cert_der) = build_loopback_tls_config()?;
    let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .map_err(|e| format!("manifest loopback bind failed: {e}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("manifest loopback config failed: {e}"))?;
    let addr = listener
        .local_addr()
        .map_err(|e| format!("manifest loopback addr failed: {e}"))?;
    let stop = Arc::new(AtomicBool::new(false));
    let stop_thread = Arc::clone(&stop);
    let finished = Arc::new(AtomicBool::new(false));
    let finished_thread = Arc::clone(&finished);
    let active_stream: Arc<std::sync::Mutex<Option<std::net::TcpStream>>> =
        Arc::new(std::sync::Mutex::new(None));
    let active_stream_thread = Arc::clone(&active_stream);
    let handle = std::thread::spawn(move || {
        struct FinishedGuard(Arc<AtomicBool>);
        impl Drop for FinishedGuard {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let _done = FinishedGuard(finished_thread);
        let deadline = Instant::now() + LOOPBACK_SERVER_DEADLINE;
        while !stop_thread.load(Ordering::SeqCst) && Instant::now() < deadline {
            match listener.accept() {
                Ok((stream, _)) => {
                    if stop_thread.load(Ordering::SeqCst) {
                        return;
                    }
                    if serve_loopback_https_connection(
                        stream,
                        &server_config,
                        &body,
                        &stop_thread,
                        &active_stream_thread,
                        conn_budget,
                    ) {
                        return;
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(_) => return,
            }
        }
    });
    Ok(LoopbackManifestServer {
        url: format!("https://127.0.0.1:{}/manifest.json", addr.port()),
        ca_cert_der,
        addr,
        stop,
        finished,
        active_stream,
        handle: Some(handle),
    })
}

fn start_loopback_manifest_server(body: Vec<u8>) -> Result<LoopbackManifestServer, String> {
    start_loopback_manifest_server_with_budget(body, LOOPBACK_CONN_DEADLINE)
}

/// Build the plugin `Update` object for an already fetched/validated manifest
/// by serving that manifest once over an ephemeral loopback HTTPS listener
/// (`https://127.0.0.1:<port>/manifest.json`) pinned exclusively to an in-memory
/// ephemeral CA via `tls_certs_only`.
///
/// The plugin version in Cargo.lock has no public constructor for `Update` and
/// rejects plain `http://` endpoints in Release builds (`not(debug_assertions)`)
/// with `Error::InsecureTransportProtocol`. Using ephemeral loopback HTTPS keeps
/// private fields plugin-owned without enabling global `dangerousInsecureTransportProtocol`,
/// while all external manifest/download traffic stays in the gated coordinator paths.
async fn build_plugin_update_from_manifest<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    target: &str,
    raw: &serde_json::Value,
    timeout: Duration,
) -> Result<tauri_plugin_updater::Update, String> {
    let body = serde_json::to_vec(raw).map_err(|e| {
        let detail = sanitize_error_detail_for_log(&e.to_string());
        ulog_warn!(
            "[updater] plugin update build failed stage=encode target={} detail={}",
            target,
            detail
        );
        format!("UPDATER_MANIFEST_ENCODE_FAILED: {detail}")
    })?;
    let server = start_loopback_manifest_server(body).map_err(|e| {
        let detail = sanitize_error_detail_for_log(&e);
        ulog_warn!(
            "[updater] plugin update build failed stage=loopback_server target={} detail={}",
            target,
            detail
        );
        format!("UPDATER_LOOPBACK_SERVER_FAILED: {detail}")
    })?;
    let endpoint = reqwest::Url::parse(&server.url).map_err(|e| {
        let detail = sanitize_error_detail_for_log(&e.to_string());
        ulog_warn!(
            "[updater] plugin update build failed stage=loopback_url target={} detail={}",
            target,
            detail
        );
        format!("UPDATER_LOOPBACK_URL_INVALID: {detail}")
    })?;
    let root_cert = reqwest::Certificate::from_der(&server.ca_cert_der).map_err(|e| {
        let detail = sanitize_error_detail_for_log(&e.to_string());
        ulog_warn!(
            "[updater] plugin update build failed stage=root_cert target={} detail={}",
            target,
            detail
        );
        format!("UPDATER_LOOPBACK_CERT_INVALID: {detail}")
    })?;
    let check_timeout = timeout.min(Duration::from_secs(10));
    let updater = app
        .updater_builder()
        .target(target.to_string())
        .timeout(check_timeout)
        .clear_headers()
        .no_proxy()
        .version_comparator(|_, _| true)
        .configure_client(move |client| client.tls_certs_only([root_cert.clone()]))
        .endpoints(vec![endpoint])
        .map_err(|e| {
            let detail = sanitize_error_detail_for_log(&e.to_string());
            ulog_warn!(
                "[updater] plugin update build failed stage=endpoints target={} detail={}",
                target,
                detail
            );
            format!("UPDATER_ENDPOINTS_FAILED: {detail}")
        })?
        .build()
        .map_err(|e| {
            let detail = sanitize_error_detail_for_log(&e.to_string());
            ulog_warn!(
                "[updater] plugin update build failed stage=builder target={} detail={}",
                target,
                detail
            );
            format!("UPDATER_BUILD_FAILED: {detail}")
        })?;
    let checked = updater.check().await.map_err(|e| {
        let detail = sanitize_error_detail_for_log(&e.to_string());
        ulog_warn!(
            "[updater] plugin update build failed stage=check target={} detail={}",
            target,
            detail
        );
        format!("UPDATER_RESTORE_FAILED: {detail}")
    })?;
    drop(server);
    let mut update = checked.ok_or_else(|| {
        ulog_warn!(
            "[updater] plugin update build failed stage=no_update target={} detail=updater check returned None",
            target
        );
        "UPDATER_RESTORE_FAILED: updater check returned None".to_string()
    })?;
    update.headers.clear();
    Ok(update)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionOutcome {
    SignedOut,
    Offline,
    ServerError,
    Gate(GateError),
}

fn is_egress_hub_error(error: &HubAccountError) -> bool {
    error.message.contains("出口受限") || error.message.to_ascii_lowercase().contains("egress")
}

fn classify_hub_error(error: &HubAccountError) -> SessionOutcome {
    match error.code.as_str() {
        hub_codes::SIGNED_OUT | hub_codes::NEEDS_RELOGIN => SessionOutcome::SignedOut,
        hub_codes::NETWORK => {
            if is_egress_hub_error(error) {
                SessionOutcome::Gate(GateError::Blocked)
            } else {
                SessionOutcome::Offline
            }
        }
        _ => SessionOutcome::ServerError,
    }
}

enum SessionResult {
    Session(UpdaterHubSession),
    Error(SessionOutcome),
}

async fn fetch_hub_session(cancel: &Arc<AtomicBool>) -> SessionResult {
    let mut rx = match admit_gate(cancel).await {
        Ok(rx) => rx,
        Err(error) => return SessionResult::Error(SessionOutcome::Gate(error)),
    };
    let manager = {
        let future = tauri::async_runtime::spawn_blocking(crate::hub_account::manager);
        match await_with_gate(future, cancel, &mut rx).await {
            Ok(Ok(Ok(manager))) => manager,
            Ok(Ok(Err(error))) => return SessionResult::Error(classify_hub_error(&error)),
            Ok(Err(_)) => return SessionResult::Error(SessionOutcome::ServerError),
            Err(error) => return SessionResult::Error(SessionOutcome::Gate(error)),
        }
    };
    let session = match await_with_gate(manager.updater_session(), cancel, &mut rx).await {
        Ok(Ok(session)) => session,
        Ok(Err(error)) => return SessionResult::Error(classify_hub_error(&error)),
        Err(error) => return SessionResult::Error(SessionOutcome::Gate(error)),
    };
    let base_url = session.base_url.trim_end_matches('/').to_string();
    let base_valid = reqwest::Url::parse(hub_account::OFFICIAL_HUB_URL)
        .ok()
        .is_some_and(|official| {
            reqwest::Url::parse(&base_url).ok().is_some_and(|actual| {
                actual.scheme() == official.scheme()
                    && actual.host_str() == official.host_str()
                    && actual.port() == official.port()
                    && actual.path() == "/"
                    && actual.query().is_none()
                    && actual.username().is_empty()
                    && actual.password().is_none()
            })
        });
    let valid = base_valid
        && !session.access_token.is_empty()
        && version::is_valid_user_id(&session.user_id)
        && !session.device_id.is_empty()
        && session.device_id.len() <= 128
        && session.device_id.bytes().all(|byte| byte.is_ascii_graphic());
    if !valid {
        return SessionResult::Error(SessionOutcome::SignedOut);
    }
    SessionResult::Session(UpdaterHubSession {
        base_url,
        access_token: session.access_token,
        user_id: session.user_id,
        device_id: session.device_id,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BodyReadError {
    Gate(GateError),
    Network(UpdaterErrorCode),
}

async fn read_capped_body(
    response: reqwest::Response,
    cancel: &Arc<AtomicBool>,
    rx: &mut watch::Receiver<EgressRestrictionStatus>,
    limit: usize,
) -> Result<Vec<u8>, BodyReadError> {
    let endpoint = response.url().clone();
    let status = response.status().as_u16();
    let mut stream = Box::pin(response.bytes_stream());
    let mut buffer: Vec<u8> = Vec::new();
    loop {
        let next = tokio::select! {
            biased;
            _ = wait_for_cancel(cancel) => return Err(BodyReadError::Gate(GateError::Cancelled)),
            changed = rx.changed() => {
                if changed.is_err() {
                    return Err(BodyReadError::Gate(GateError::Blocked));
                }
                if !rx.borrow().is_allowed() {
                    return Err(BodyReadError::Gate(GateError::Blocked));
                }
                continue;
            }
            next = stream.next() => next,
        };
        match next {
            Some(Ok(chunk)) => {
                if !egress_restriction::is_allowed() {
                    return Err(BodyReadError::Gate(GateError::Blocked));
                }
                if buffer.len().saturating_add(chunk.len()) > limit {
                    return Err(BodyReadError::Network(UpdaterErrorCode::ServerError));
                }
                buffer.extend_from_slice(&chunk);
            }
            Some(Err(error)) => {
                log_transfer_failure("manifest", 0, endpoint.as_str(), Some(status), transport_kind(&error));
                return Err(BodyReadError::Network(classify_reqwest_error(&error)));
            }
            None => return Ok(buffer),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HubHttpOutcome {
    Response { status: u16 },
    SignedOut,
    Offline,
    ServerError,
    Gate(GateError),
}

struct HubHttpResult {
    outcome: HubHttpOutcome,
    body: Vec<u8>,
}

fn hub_outcome_from_error(error: &HubAccountError) -> (HubHttpOutcome, Vec<u8>) {
    match classify_hub_error(error) {
        SessionOutcome::SignedOut => (HubHttpOutcome::SignedOut, Vec::new()),
        SessionOutcome::Offline => (HubHttpOutcome::Offline, Vec::new()),
        SessionOutcome::ServerError => (HubHttpOutcome::ServerError, Vec::new()),
        SessionOutcome::Gate(error) => (HubHttpOutcome::Gate(error), Vec::new()),
    }
}

async fn hub_signed_request(
    session: &UpdaterHubSession,
    method: Method,
    path_and_query: &str,
    body: &[u8],
    purpose: PopPurpose,
    running_version: &str,
    cancel: &Arc<AtomicBool>,
) -> HubHttpResult {
    let fail = |outcome: HubHttpOutcome| HubHttpResult {
        outcome,
        body: Vec::new(),
    };
    let url_string = format!("{}{}", session.base_url, path_and_query);
    if !is_allowed_hub_url(&url_string) {
        return fail(HubHttpOutcome::ServerError);
    }
    let timestamp = Utc::now().timestamp().to_string();
    let nonce = pop::generate_nonce();
    let (canonical, _digest) = pop::canonical_string_for_body(
        method.as_str(),
        path_and_query,
        &timestamp,
        &nonce,
        body,
        &session.device_id,
        purpose,
    );

    let mut rx = match admit_gate(cancel).await {
        Ok(rx) => rx,
        Err(error) => return fail(HubHttpOutcome::Gate(error)),
    };
    let manager = {
        let future = tauri::async_runtime::spawn_blocking(crate::hub_account::manager);
        match await_with_gate(future, cancel, &mut rx).await {
            Ok(Ok(Ok(manager))) => manager,
            Ok(Ok(Err(error))) => {
                let (outcome, body) = hub_outcome_from_error(&error);
                return HubHttpResult { outcome, body };
            }
            Ok(Err(_)) => return fail(HubHttpOutcome::ServerError),
            Err(error) => return fail(HubHttpOutcome::Gate(error)),
        }
    };
    let signature = match await_with_gate(
        manager.updater_pop_signature(&canonical),
        cancel,
        &mut rx,
    )
    .await
    {
        Ok(Ok(signature)) => signature,
        Ok(Err(error)) => {
            let (outcome, body) = hub_outcome_from_error(&error);
            return HubHttpResult { outcome, body };
        }
        Err(error) => return fail(HubHttpOutcome::Gate(error)),
    };
    if !pop::is_valid_signature_format(&signature) {
        return fail(HubHttpOutcome::ServerError);
    }
    let pop_headers = PopHeaders::new(
        &session.access_token,
        &session.device_id,
        purpose,
        &timestamp,
        &nonce,
        &signature,
    );
    let client = match build_external_client(running_version, HUB_REQUEST_TIMEOUT) {
        Ok(client) => client,
        Err(()) => {
            log_transfer_failure("manifest", 0, &url_string, None, "client");
            return fail(HubHttpOutcome::ServerError);
        }
    };
    let mut request = match reqwest::Url::parse(&url_string) {
        Ok(url) => client.request(method.clone(), url),
        Err(_) => return fail(HubHttpOutcome::ServerError),
    };
    request = request.header(reqwest::header::ACCEPT, "application/json");
    if method == Method::POST {
        request = request
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body.to_vec());
    }
    for (name, value) in pop_headers.pairs() {
        let header_name = match HeaderName::from_bytes(name.to_ascii_lowercase().as_bytes()) {
            Ok(name) => name,
            Err(_) => return fail(HubHttpOutcome::ServerError),
        };
        let header_value = match HeaderValue::from_str(value) {
            Ok(value) => value,
            Err(_) => return fail(HubHttpOutcome::ServerError),
        };
        request = request.header(header_name, header_value);
    }
    let response = match await_with_gate(request.send(), cancel, &mut rx).await {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => {
            log_transfer_failure("manifest", 0, &url_string, error.status().map(|s| s.as_u16()), transport_kind(&error));
            let code = classify_reqwest_error(&error);
            return fail(if code == UpdaterErrorCode::Offline {
                HubHttpOutcome::Offline
            } else {
                HubHttpOutcome::ServerError
            });
        }
        Err(error) => return fail(HubHttpOutcome::Gate(error)),
    };
    let status = response.status().as_u16();
    if !response.status().is_success() {
        log_transfer_failure("manifest", 0, &url_string, Some(status), "http");
    }
    let body = match read_capped_body(response, cancel, &mut rx, MAX_METADATA_BODY_BYTES).await {
        Ok(body) => body,
        Err(BodyReadError::Gate(GateError::Cancelled)) => return fail(HubHttpOutcome::Gate(GateError::Cancelled)),
        Err(BodyReadError::Gate(GateError::Blocked)) => return fail(HubHttpOutcome::Gate(GateError::Blocked)),
        Err(BodyReadError::Network(code)) => {
            return fail(if code == UpdaterErrorCode::Offline {
                HubHttpOutcome::Offline
            } else {
                HubHttpOutcome::ServerError
            });
        }
    };
    HubHttpResult {
        outcome: HubHttpOutcome::Response { status },
        body,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PublicFetchOutcome {
    Body,
    HttpStatus(u16),
    Network(UpdaterErrorCode),
    Gate(GateError),
}

struct PublicFetchResult {
    outcome: PublicFetchOutcome,
    body: Vec<u8>,
}

async fn fetch_public_manifest(
    running_version: &str,
    initial_url: &str,
    cancel: &Arc<AtomicBool>,
) -> PublicFetchResult {
    let fail = |outcome: PublicFetchOutcome| PublicFetchResult {
        outcome,
        body: Vec::new(),
    };
    let client = match build_external_client(running_version, MANIFEST_REQUEST_TIMEOUT) {
        Ok(client) => client,
        Err(()) => {
            log_transfer_failure("manifest", 0, initial_url, None, "client");
            return fail(PublicFetchOutcome::Network(UpdaterErrorCode::ServerError));
        }
    };
    let mut current_url = match reqwest::Url::parse(initial_url) {
        Ok(url) if is_allowed_download_url(url.as_str()) => url,
        _ => return fail(PublicFetchOutcome::Network(UpdaterErrorCode::ServerError)),
    };
    let mut redirects = 0usize;
    loop {
        if cancel.load(Ordering::SeqCst) {
            return fail(PublicFetchOutcome::Gate(GateError::Cancelled));
        }
        if !is_allowed_download_url(current_url.as_str()) {
            return fail(PublicFetchOutcome::Network(UpdaterErrorCode::ServerError));
        }
        let mut rx = match admit_gate(cancel).await {
            Ok(rx) => rx,
            Err(error) => return fail(PublicFetchOutcome::Gate(error)),
        };
        let request = client
            .get(current_url.clone())
            .header(reqwest::header::ACCEPT, "application/json");
        let response = match await_with_gate(request.send(), cancel, &mut rx).await {
            Ok(Ok(response)) => response,
            Ok(Err(error)) => {
                log_transfer_failure("manifest", 0, current_url.as_str(), error.status().map(|s| s.as_u16()), transport_kind(&error));
                return fail(PublicFetchOutcome::Network(classify_reqwest_error(&error)));
            }
            Err(error) => return fail(PublicFetchOutcome::Gate(error)),
        };
        let status = response.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let Some(location) = response
                .headers()
                .get(LOCATION)
                .and_then(|value| value.to_str().ok())
                .map(|value| value.to_string())
            else {
                return fail(PublicFetchOutcome::Network(UpdaterErrorCode::ServerError));
            };
            drop(response);
            redirects += 1;
            if redirects > MAX_DOWNLOAD_REDIRECTS {
                return fail(PublicFetchOutcome::Network(UpdaterErrorCode::ServerError));
            }
            let Ok(next_url) = current_url.join(&location) else {
                return fail(PublicFetchOutcome::Network(UpdaterErrorCode::ServerError));
            };
            current_url = next_url;
            continue;
        }
        if status != 200 {
            log_transfer_failure("manifest", 0, current_url.as_str(), Some(status), "http");
            return fail(PublicFetchOutcome::HttpStatus(status));
        }
        match read_capped_body(response, cancel, &mut rx, MAX_METADATA_BODY_BYTES).await {
            Ok(body) => {
                return PublicFetchResult {
                    outcome: PublicFetchOutcome::Body,
                    body,
                };
            }
            Err(BodyReadError::Gate(error)) => return fail(PublicFetchOutcome::Gate(error)),
            Err(BodyReadError::Network(code)) => {
                return fail(PublicFetchOutcome::Network(code));
            }
        }
    }
}

// ---------------------------------------------------------------------------
// State transition helpers bound to a current ticket
// ---------------------------------------------------------------------------

fn apply_error_current(
    app: &AppHandle,
    ticket: &OperationTicket,
    cancel: &Arc<AtomicBool>,
    code: UpdaterErrorCode,
) -> Option<UpdaterSnapshot> {
    let mut state = lock_runtime();
    if !state.core.is_current(ticket) {
        return None;
    }
    let _ = state.core.apply_error(ticket, code);
    clear_active_cancel_if_same(&mut state, cancel);
    let snapshot = state.core.snapshot();
    drop(state);
    emit_snapshot(app, &snapshot);
    Some(snapshot)
}

fn apply_integrity_current(
    app: &AppHandle,
    ticket: &OperationTicket,
    cancel: &Arc<AtomicBool>,
) -> Option<UpdaterSnapshot> {
    let mut state = lock_runtime();
    if !state.core.is_current(ticket) {
        return None;
    }
    let _ = state.core.apply_integrity_error(ticket);
    clear_active_cancel_if_same(&mut state, cancel);
    let snapshot = state.core.snapshot();
    drop(state);
    emit_snapshot(app, &snapshot);
    Some(snapshot)
}

fn apply_egress_current(
    app: &AppHandle,
    ticket: &OperationTicket,
    cancel: &Arc<AtomicBool>,
) -> Option<UpdaterSnapshot> {
    let mut state = lock_runtime();
    if !state.core.is_current(ticket) {
        return None;
    }
    let _ = state.core.apply_egress_blocked(ticket);
    clear_active_cancel_if_same(&mut state, cancel);
    let snapshot = state.core.snapshot();
    drop(state);
    emit_snapshot(app, &snapshot);
    Some(snapshot)
}

fn apply_no_update_current(
    app: &AppHandle,
    ticket: &OperationTicket,
    cancel: &Arc<AtomicBool>,
    head_version: Option<String>,
) -> Option<UpdaterSnapshot> {
    let mut state = lock_runtime();
    if !state.core.is_current(ticket) {
        return None;
    }
    state.pending_available = None;
    let _ = state.core.apply_no_update(ticket, head_version);
    clear_active_cancel_if_same(&mut state, cancel);
    let snapshot = state.core.snapshot();
    drop(state);
    emit_snapshot(app, &snapshot);
    Some(snapshot)
}

// ---------------------------------------------------------------------------
// Download streaming and atomic commit
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StreamOutcome {
    Completed,
    HttpStatus(u16),
    Network(UpdaterErrorCode),
    Integrity,
    Gate(GateError),
    Cancelled,
    Stale,
}

struct DownloadSpec<'a> {
    url: &'a str,
    expected_size: Option<u64>,
    scope: &'a str,
    target: &'a str,
    ticket: &'a OperationTicket,
    cancel: &'a Arc<AtomicBool>,
    legacy_stable: bool,
}

// Neither a policy notification nor a zero-length frame extends the deadline.
async fn next_download_chunk<F: Future>(
    next: F,
    cancel: &Arc<AtomicBool>,
    rx: &mut watch::Receiver<EgressRestrictionStatus>,
    deadline: tokio::time::Instant,
) -> Result<F::Output, StreamOutcome> {
    tokio::pin!(next);
    loop {
        tokio::select! {
            biased;
            _ = wait_for_cancel(cancel) => return Err(StreamOutcome::Cancelled),
            _ = tokio::time::sleep_until(deadline) => {
                return Err(StreamOutcome::Network(UpdaterErrorCode::Offline));
            }
            changed = rx.changed() => {
                if changed.is_err() || !rx.borrow().is_allowed() {
                    return Err(StreamOutcome::Gate(GateError::Blocked));
                }
            }
            chunk = &mut next => return Ok(chunk),
        }
    }
}

fn check_download_length(expected: Option<u64>, actual: Option<u64>) -> Result<(), StreamOutcome> {
    if matches!((expected, actual), (Some(a), Some(b)) if a != b) {
        return Err(StreamOutcome::Integrity);
    }
    Ok(())
}

fn check_download_eof(expected: Option<u64>, written: u64) -> Result<(), StreamOutcome> {
    if written == 0 {
        return Err(StreamOutcome::Integrity);
    }
    check_download_length(expected, Some(written))
}

fn stage_download_chunk(
    stage: &mut StagedDownload,
    chunk: &[u8],
    deadline: &mut tokio::time::Instant,
) -> Result<Option<u64>, StreamOutcome> {
    if chunk.is_empty() {
        return Ok(None);
    }
    *deadline = tokio::time::Instant::now() + DOWNLOAD_IDLE_TIMEOUT;
    stage.write_chunk(chunk).map(Some).map_err(|_| StreamOutcome::Integrity)
}

// One budget per artifact, shared across redirects and range corrections.
async fn retry_transport(
    retries: &mut u8,
    failure: StreamOutcome,
    cancel: &Arc<AtomicBool>,
    rx: &mut watch::Receiver<EgressRestrictionStatus>,
) -> Result<(), StreamOutcome> {
    if *retries >= 3 {
        return Err(failure);
    }
    let delay = Duration::from_secs(1 << *retries);
    #[cfg(test)]
    let delay = Duration::from_millis(delay.as_secs());
    *retries += 1;
    match await_with_gate(tokio::time::sleep(delay), cancel, rx).await {
        Ok(()) => Ok(()),
        Err(GateError::Cancelled) => Err(StreamOutcome::Cancelled),
        Err(error) => Err(StreamOutcome::Gate(error)),
    }
}

async fn stream_download(
    app: &AppHandle,
    stage: &mut StagedDownload,
    spec: &DownloadSpec<'_>,
) -> StreamOutcome {
    let running = {
        let state = lock_runtime();
        state.running_version.clone()
    };
    let client = match build_external_client(&running, DOWNLOAD_REQUEST_TIMEOUT) {
        Ok(client) => client,
        Err(()) => {
            log_transfer_failure("artifact", 0, spec.url, None, "client");
            return StreamOutcome::Network(UpdaterErrorCode::ServerError);
        }
    };
    stream_artifact(
        &client, stage, spec.url, spec.expected_size, spec.cancel,
        is_allowed_download_url, || updater_pubkey(app),
        |written, total| {
            let mut state = lock_runtime();
            if !state.core.is_current(spec.ticket) {
                return Err(StreamOutcome::Stale);
            }
            let changed = state.core.apply_progress(spec.ticket, written, total);
            let snapshot = changed.then(|| state.core.snapshot());
            drop(state);
            if let Some(snapshot) = snapshot {
                emit_snapshot(app, &snapshot);
            }
            if spec.legacy_stable {
                emit_legacy_progress(app, written, total);
            }
            Ok(())
        },
    ).await
}

#[allow(clippy::too_many_arguments)]
async fn stream_artifact(
    client: &reqwest::Client,
    stage: &mut StagedDownload,
    url: &str,
    expected_size: Option<u64>,
    cancel: &Arc<AtomicBool>,
    allowed: fn(&str) -> bool,
    pubkey: impl Fn() -> Option<String>,
    progress: impl Fn(u64, Option<u64>) -> Result<(), StreamOutcome>,
) -> StreamOutcome {
    let mut current_url = match reqwest::Url::parse(url) {
        Ok(url) if allowed(url.as_str()) => url,
        _ => return StreamOutcome::Integrity,
    };
    use crate::resource_download::Action;
    if stage.resume(url).is_err() {
        return StreamOutcome::Integrity;
    }
    let mut restarted = false;
    let mut redirects = 0usize;
    let mut retries = 0;
    'request: loop {
        if cancel.load(Ordering::SeqCst) {
            return StreamOutcome::Cancelled;
        }
        if !allowed(current_url.as_str()) {
            return StreamOutcome::Integrity;
        }
        let mut rx = match admit_gate(cancel).await {
            Ok(rx) => rx,
            Err(GateError::Cancelled) => return StreamOutcome::Cancelled,
            Err(error) => return StreamOutcome::Gate(error),
        };
        // External object download: never attach Hub Authorization or PoP headers.
        let request = client
            .get(current_url.clone())
            .header(reqwest::header::ACCEPT, "application/octet-stream");
        let request = stage.partial().request(request);
        let response = match await_with_gate(request.send(), cancel, &mut rx).await {
            Ok(Ok(response)) => response,
            Ok(Err(error)) => {
                log_transfer_failure("artifact", retries, current_url.as_str(), error.status().map(|s| s.as_u16()), transport_kind(&error));
                let failure = StreamOutcome::Network(classify_reqwest_error(&error));
                if error.is_builder() || error.is_redirect() || error.status().is_some() {
                    return failure;
                }
                if let Err(outcome) = retry_transport(&mut retries, failure, cancel, &mut rx).await {
                    return outcome;
                }
                continue;
            }
            Err(GateError::Cancelled) => return StreamOutcome::Cancelled,
            Err(error) => return StreamOutcome::Gate(error),
        };
        let status = response.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let Some(location) = response
                .headers()
                .get(LOCATION)
                .and_then(|value| value.to_str().ok())
                .map(|value| value.to_string())
            else {
                return StreamOutcome::Network(UpdaterErrorCode::ServerError);
            };
            drop(response);
            redirects += 1;
            if redirects > MAX_DOWNLOAD_REDIRECTS {
                return StreamOutcome::Network(UpdaterErrorCode::ServerError);
            }
            let Ok(next_url) = current_url.join(&location) else {
                return StreamOutcome::Network(UpdaterErrorCode::ServerError);
            };
            current_url = next_url;
            continue;
        }
        if !matches!(status, 200 | 206 | 416) {
            log_transfer_failure("artifact", retries, current_url.as_str(), Some(status), "http");
            if status == 412 && !restarted && stage.partial().written > 0 {
                stage.partial().reset();
                restarted = true;
                continue;
            }
            return StreamOutcome::HttpStatus(status);
        }
        let (action, total) = match stage.partial().accept(&response, expected_size) {
            Ok(info) => info,
            Err(_) => return StreamOutcome::Integrity,
        };
        if action == Action::Restart {
            if restarted { return StreamOutcome::Integrity; }
            restarted = true;
            continue;
        }
        let mut stream = Box::pin(response.bytes_stream());
        let mut last_emit_bytes = 0u64;
        let mut last_emit_at = Instant::now();
        let mut deadline = tokio::time::Instant::now() + DOWNLOAD_IDLE_TIMEOUT;
        loop {
            if action == Action::Complete {
                break; // 416 response bodies never belong to the artifact.
            }
            let (failure, kind) = match next_download_chunk(stream.next(), cancel, &mut rx, deadline).await {
                Ok(Some(Ok(chunk))) => {
                    if cancel.load(Ordering::SeqCst) {
                        return StreamOutcome::Cancelled;
                    }
                    if !egress_restriction::is_allowed() {
                        return StreamOutcome::Gate(GateError::Blocked);
                    }
                    let written = match stage_download_chunk(stage, &chunk, &mut deadline) {
                        Ok(Some(written)) => written,
                        Ok(None) => continue,
                        Err(outcome) => return outcome,
                    };
                    let now = Instant::now();
                    let at_end = total.is_some_and(|total| written >= total);
                    if at_end
                        || written.saturating_sub(last_emit_bytes) >= 256 * 1024
                        || now.duration_since(last_emit_at) >= Duration::from_millis(120)
                    {
                        last_emit_bytes = written;
                        last_emit_at = now;
                        if let Err(outcome) = progress(written, total) { return outcome; }
                    }
                    continue;
                }
                Ok(Some(Err(error))) => (StreamOutcome::Network(classify_reqwest_error(&error)), transport_kind(&error)),
                Ok(None) => break,
                Err(outcome @ StreamOutcome::Network(_)) => (outcome, "timeout"),
                Err(outcome) => return outcome,
            };
            drop(stream);
            log_transfer_failure("artifact", retries, current_url.as_str(), Some(status), kind);
            if let Err(outcome) = retry_transport(&mut retries, failure, cancel, &mut rx).await {
                return outcome;
            }
            continue 'request;
        }
        if cancel.load(Ordering::SeqCst) {
            return StreamOutcome::Cancelled;
        }
        if !egress_restriction::is_allowed() {
            return StreamOutcome::Gate(GateError::Blocked);
        }
        let written = stage.partial().written;
        if let Err(outcome) = check_download_eof(total, written) {
            return outcome;
        }
        let complete = action == Action::Complete;
        let key = if complete { pubkey() } else { None };
        match stage.adopt_partial(complete, key.as_deref()) {
            Ok(true) => {}
            Ok(false) if complete && !restarted => {
                restarted = true;
                continue;
            }
            _ => return StreamOutcome::Integrity,
        }
        return match progress(written, total) {
            Ok(()) => StreamOutcome::Completed,
            Err(outcome) => outcome,
        };
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CommitKind {
    Ready { stable: bool },
    Integrity { stable: bool },
    Egress { stable: bool },
    Stale,
    BindingMismatch,
}

struct CommitOutcome {
    snapshot: Option<UpdaterSnapshot>,
    kind: CommitKind,
}

#[allow(clippy::too_many_arguments)]
async fn finish_and_commit(
    app: &AppHandle,
    stage: StagedDownload,
    ticket: OperationTicket,
    cancel: Arc<AtomicBool>,
    pubkey: String,
    legacy_stable: bool,
    legacy_version: String,
    notes: Option<String>,
    expected_binding: Option<BetaBinding>,
    expected_scope: String,
    expected_target: String,
) -> UpdaterSnapshot {
    let cancel_for_task = cancel.clone();
    let scope_for_task = expected_scope.clone();
    let target_for_task = expected_target.clone();
    let ticket_for_task = ticket.clone();
    let join_result = tauri::async_runtime::spawn_blocking(move || {
        finish_and_commit_blocking(
            stage,
            &ticket_for_task,
            &cancel_for_task,
            &pubkey,
            legacy_stable,
            notes,
            expected_binding,
            &scope_for_task,
            &target_for_task,
        )
    })
    .await;
    let outcome = match join_result {
        Ok(outcome) => outcome,
        Err(_) => {
            let mut state = lock_runtime();
            let snapshot = if state.core.is_current(&ticket) {
                let _ = state.core.apply_integrity_error(&ticket);
                clear_active_cancel_if_same(&mut state, &cancel);
                Some(state.core.snapshot())
            } else {
                None
            };
            drop(state);
            CommitOutcome {
                snapshot,
                kind: CommitKind::Integrity {
                    stable: legacy_stable,
                },
            }
        }
    };
    if let Some(snapshot) = outcome.snapshot.as_ref() {
        emit_snapshot(app, snapshot);
    }
    match outcome.kind {
        CommitKind::Ready { stable: true } => emit_legacy_ready(app, &legacy_version),
        CommitKind::Integrity { stable: true } | CommitKind::Egress { stable: true } => {
            emit_legacy_failed(app, &legacy_version);
        }
        CommitKind::Ready { stable: false }
        | CommitKind::Integrity { stable: false }
        | CommitKind::Egress { stable: false }
        | CommitKind::Stale
        | CommitKind::BindingMismatch => {}
    }
    outcome.snapshot.unwrap_or_else(current_snapshot)
}

#[allow(clippy::too_many_arguments)]
fn finish_and_commit_blocking(
    stage: StagedDownload,
    ticket: &OperationTicket,
    cancel: &Arc<AtomicBool>,
    pubkey: &str,
    legacy_stable: bool,
    notes: Option<String>,
    expected_binding: Option<BetaBinding>,
    expected_scope: &str,
    expected_target: &str,
) -> CommitOutcome {
    let mut state = lock_runtime();
    if !state.core.is_current(ticket) {
        drop(stage);
        return CommitOutcome {
            snapshot: Some(state.core.snapshot()),
            kind: CommitKind::Stale,
        };
    }
    if !egress_restriction::is_allowed() {
        let _ = state.core.apply_egress_blocked(ticket);
        clear_active_cancel_if_same(&mut state, cancel);
        let snapshot = state.core.snapshot();
        drop(stage);
        return CommitOutcome {
            snapshot: Some(snapshot),
            kind: CommitKind::Egress {
                stable: legacy_stable,
            },
        };
    }
    if let Some(binding) = expected_binding.as_ref() {
        if state.beta_binding.as_ref() != Some(binding) {
            drop(stage);
            return CommitOutcome {
                snapshot: Some(state.core.snapshot()),
                kind: CommitKind::BindingMismatch,
            };
        }
    }
    match stage.finish(pubkey) {
        Ok(meta) => {
            if !egress_restriction::is_allowed() {
                if let Some(root) = state.updates_root.clone() {
                    let _ = cache::clear_active(&root, expected_scope, expected_target);
                    let _ = cache::delete_release_dir(
                        &root,
                        expected_scope,
                        expected_target,
                        &meta.release_id,
                    );
                    cache::cleanup_temp_dirs(&root, expected_scope, expected_target);
                }
                let _ = state.core.apply_egress_blocked(ticket);
                clear_active_cancel_if_same(&mut state, cancel);
                let snapshot = state.core.snapshot();
                return CommitOutcome {
                    snapshot: Some(snapshot),
                    kind: CommitKind::Egress {
                        stable: legacy_stable,
                    },
                };
            }
            let applied = state.core.apply_ready_with_notes(ticket, meta, notes);
            if applied {
                state.pending_available = None;
            } else if let Some(root) = state.updates_root.clone() {
                let _ = cache::clear_active(&root, expected_scope, expected_target);
            }
            clear_active_cancel_if_same(&mut state, cancel);
            let snapshot = state.core.snapshot();
            CommitOutcome {
                snapshot: Some(snapshot),
                kind: CommitKind::Ready {
                    stable: legacy_stable,
                },
            }
        }
        Err(_) => {
            if let Some(root) = state.updates_root.clone() {
                cache::cleanup_temp_dirs(&root, expected_scope, expected_target);
            }
            state.pending_available = None;
            let _ = state.core.apply_integrity_error(ticket);
            clear_active_cancel_if_same(&mut state, cancel);
            let snapshot = state.core.snapshot();
            CommitOutcome {
                snapshot: Some(snapshot),
                kind: CommitKind::Integrity {
                    stable: legacy_stable,
                },
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Eligibility query
// ---------------------------------------------------------------------------

struct EligibilitySuccess {
    eligible: bool,
    org_slug: String,
    default_channel: String,
    session: Option<UpdaterHubSession>,
}

enum EligibilityFetchOutcome {
    Success(EligibilitySuccess),
    SignedOut,
    Offline,
    ServerError,
    Gate(GateError),
}

async fn fetch_eligibility_with_session(
    running_version: &str,
    cancel: &Arc<AtomicBool>,
) -> EligibilityFetchOutcome {
    let session = match fetch_hub_session(cancel).await {
        SessionResult::Session(session) => session,
        SessionResult::Error(SessionOutcome::SignedOut) => return EligibilityFetchOutcome::SignedOut,
        SessionResult::Error(SessionOutcome::Offline) => return EligibilityFetchOutcome::Offline,
        SessionResult::Error(SessionOutcome::ServerError) => {
            return EligibilityFetchOutcome::ServerError;
        }
        SessionResult::Error(SessionOutcome::Gate(error)) => {
            return EligibilityFetchOutcome::Gate(error);
        }
    };
    let result = hub_signed_request(
        &session,
        Method::GET,
        ELIGIBILITY_PATH,
        b"",
        PopPurpose::Eligibility,
        running_version,
        cancel,
    )
    .await;
    let HubHttpOutcome::Response { status } = result.outcome else {
        return match result.outcome {
            HubHttpOutcome::SignedOut => EligibilityFetchOutcome::SignedOut,
            HubHttpOutcome::Offline => EligibilityFetchOutcome::Offline,
            HubHttpOutcome::ServerError => EligibilityFetchOutcome::ServerError,
            HubHttpOutcome::Gate(error) => EligibilityFetchOutcome::Gate(error),
            HubHttpOutcome::Response { .. } => EligibilityFetchOutcome::ServerError,
        };
    };
    match status {
        200 => {
            let Ok(wire) = serde_json::from_slice::<EligibilityWire>(&result.body) else {
                return EligibilityFetchOutcome::ServerError;
            };
            let default_valid = wire.default_channel == "stable" || wire.default_channel == "beta";
            let org_valid = version::is_valid_org_slug(&wire.org_slug);
            let scope_valid = version::beta_scope(&wire.org_slug, &session.user_id).is_some();
            let target = super::get_update_target();
            if wire.eligible && org_valid && default_valid && scope_valid && version::is_valid_target(target) {
                EligibilityFetchOutcome::Success(EligibilitySuccess {
                    eligible: true,
                    org_slug: wire.org_slug,
                    default_channel: wire.default_channel,
                    session: Some(session),
                })
            } else {
                let tail = EligibilityFetchOutcome::Success(EligibilitySuccess {
                    eligible: false,
                    org_slug: if org_valid { wire.org_slug } else { String::new() },
                    default_channel: if default_valid {
                        wire.default_channel
                    } else {
                        "stable".to_string()
                    },
                    session: None,
                });
                tail
            }
        }
        401 => EligibilityFetchOutcome::SignedOut,
        403 => EligibilityFetchOutcome::Success(EligibilitySuccess {
            eligible: false,
            org_slug: String::new(),
            default_channel: "stable".to_string(),
            session: None,
        }),
        _ => EligibilityFetchOutcome::ServerError,
    }
}

fn eligibility_response_from_core(core: &CoordinatorCore) -> EligibilityResponse {
    let view = core.eligible_view();
    EligibilityResponse {
        eligible: view.eligible,
        org_slug: view.org_slug,
        default_channel: view.default_channel,
    }
}

fn eligibility_response_from_state() -> EligibilityResponse {
    let state = lock_runtime();
    eligibility_response_from_core(&state.core)
}

pub(crate) async fn check_eligibility(app: &AppHandle) -> EligibilityResponse {
    ensure_initialized(app);
    if !desktop_channel_supported(UpdaterChannel::Beta)
        || super::current_update_disabled_reason().is_some()
    {
        return EligibilityResponse::denied_default();
    }
    let cancel = Arc::new(AtomicBool::new(false));
    let (epochs, running_version) = {
        let state = lock_runtime();
        (state.core.epochs(), state.running_version.clone())
    };
    let outcome = fetch_eligibility_with_session(&running_version, &cancel).await;
    match outcome {
        EligibilityFetchOutcome::Gate(GateError::Blocked) => {
            let changed_snapshot = {
                let mut state = lock_runtime();
                if state.core.apply_gate_lock() {
                    Some(state.core.snapshot())
                } else {
                    None
                }
            };
            if let Some(snapshot) = changed_snapshot {
                emit_snapshot(app, &snapshot);
            }
            eligibility_response_from_state()
        }
        EligibilityFetchOutcome::Gate(GateError::Cancelled) => eligibility_response_from_state(),
        EligibilityFetchOutcome::Success(success) => {
            commit_eligibility_success(app, epochs, success)
        }
        EligibilityFetchOutcome::SignedOut => commit_eligibility_signed_out(app, epochs),
        EligibilityFetchOutcome::Offline | EligibilityFetchOutcome::ServerError => {
            commit_eligibility_transient_unavailable(app, epochs)
        }
    }
}

fn commit_eligibility_success(
    app: &AppHandle,
    expected_epochs: (u64, u64, u64),
    success: EligibilitySuccess,
) -> EligibilityResponse {
    let mut emit_snapshot_value: Option<UpdaterSnapshot> = None;
    let mut schedule_cleanup = false;
    let response;
    {
        let mut state = lock_runtime();
        if state.core.epochs() != expected_epochs {
            drop(state);
            return eligibility_response_from_state();
        }
        let target = super::get_update_target().to_string();
        let valid_binding = if success.eligible && version::is_valid_target(&target) {
            success.session.as_ref().and_then(|session| {
                let scope = version::beta_scope(&success.org_slug, &session.user_id)?;
                Some(BetaBinding {
                    base_url: session.base_url.trim_end_matches('/').to_string(),
                    user_id: session.user_id.clone(),
                    device_id: session.device_id.clone(),
                    org_slug: success.org_slug.clone(),
                    scope,
                    target,
                })
            })
        } else {
            None
        };
        if let Some(binding) = valid_binding {
            state.beta_binding = Some(binding);
            let before = state.core.snapshot().sequence;
            let _ = state.core.set_eligibility_result(
                true,
                Some(success.org_slug.clone()),
                Some(success.default_channel.clone()),
            );
            let snapshot = state.core.snapshot();
            if snapshot.sequence != before {
                emit_snapshot_value = Some(snapshot);
            }
            if state.core.selected_channel() == UpdaterChannel::Beta {
                let preference = state
                    .beta_binding
                    .as_ref()
                    .map(|binding| {
                        channel_preference_from_binding(binding, CacheChannel::Beta)
                    });
                if let Some(preference) = preference {
                    persist_channel_preference_locked(&mut state, preference);
                }
            }
            response = EligibilityResponse {
                eligible: true,
                org_slug: success.org_slug,
                default_channel: success.default_channel,
            };
        } else {
            let org_slug = if success.eligible && !success.org_slug.is_empty() {
                Some(success.org_slug.clone())
            } else if success.org_slug.is_empty() {
                None
            } else {
                Some(success.org_slug.clone())
            };
            let default_channel = if success.default_channel == "stable"
                || success.default_channel == "beta"
            {
                Some(success.default_channel.clone())
            } else {
                None
            };
            schedule_cleanup = commit_eligibility_false_locked(
                &mut state,
                org_slug,
                default_channel,
                &mut emit_snapshot_value,
            );
            response = eligibility_response_from_core(&state.core);
        }
    }
    if let Some(snapshot) = emit_snapshot_value {
        emit_snapshot(app, &snapshot);
    }
    if schedule_cleanup {
        spawn_cleanup_flush();
    }
    response
}

fn commit_eligibility_false_locked(
    state: &mut RuntimeState,
    org_slug: Option<String>,
    default_channel: Option<String>,
    emit_snapshot_value: &mut Option<UpdaterSnapshot>,
) -> bool {
    let previous = state.core.eligible();
    let mut cleanup = false;
    if previous == Some(true) {
        cancel_active_locked(state);
        state.pending_available = None;
        cleanup = cleanup_beta_binding_and_ready_locked(state);
        state.beta_binding = None;
    }
    clear_beta_preference_locked(state);
    let before = state.core.snapshot().sequence;
    let changed = state.core.set_eligibility_result(false, org_slug, default_channel);
    let snapshot = state.core.snapshot();
    if changed || snapshot.sequence != before {
        *emit_snapshot_value = Some(snapshot);
    }
    cleanup
}

fn commit_eligibility_signed_out_locked(
    state: &mut RuntimeState,
    emit_snapshot_value: &mut Option<UpdaterSnapshot>,
) -> bool {
    let previous = state.core.eligible();
    let mut cleanup = false;
    if previous == Some(true)
        || state.beta_binding.is_some()
        || state
            .core
            .ready_meta()
            .is_some_and(|meta| meta.channel == CacheChannel::Beta)
    {
        cancel_active_locked(state);
        state.pending_available = None;
        cleanup = cleanup_beta_binding_and_ready_locked(state);
        state.beta_binding = None;
    }
    clear_beta_preference_locked(state);
    let before = state.core.snapshot().sequence;
    let changed = state.core.set_eligibility_result(false, None, None);
    let snapshot = state.core.snapshot();
    if changed || snapshot.sequence != before {
        *emit_snapshot_value = Some(snapshot);
    }
    cleanup
}

/// Explicit signed-out / 401 / 403 loss: clean beta artifacts and fall back to
/// stable with `eligible = false`.
fn commit_eligibility_signed_out(app: &AppHandle, expected_epochs: (u64, u64, u64)) -> EligibilityResponse {
    let mut emit_snapshot_value: Option<UpdaterSnapshot> = None;
    let cleanup = {
        let mut state = lock_runtime();
        if state.core.epochs() != expected_epochs {
            drop(state);
            return eligibility_response_from_state();
        }
        commit_eligibility_signed_out_locked(&mut state, &mut emit_snapshot_value)
    };
    if let Some(snapshot) = emit_snapshot_value {
        emit_snapshot(app, &snapshot);
    }
    if cleanup {
        spawn_cleanup_flush();
    }
    EligibilityResponse::denied_default()
}

fn commit_eligibility_transient_locked(
    state: &mut RuntimeState,
    emit_snapshot_value: &mut Option<UpdaterSnapshot>,
) {
    // Transient Offline/5xx must preserve an existing `Some(true)` subscription,
    // binding, verified cache and persisted beta preference. Only a never-queried
    // `None` flips to `false` (without touching disk).
    if state.core.eligible().is_none() {
        let before = state.core.snapshot().sequence;
        let changed = state.core.set_eligibility_result(false, None, None);
        let snapshot = state.core.snapshot();
        if changed || snapshot.sequence != before {
            *emit_snapshot_value = Some(snapshot);
        }
    }
}

/// Offline / Hub 5xx: never unsubscribe beta or wipe verified caches.
fn commit_eligibility_transient_unavailable(
    app: &AppHandle,
    expected_epochs: (u64, u64, u64),
) -> EligibilityResponse {
    let mut emit_snapshot_value: Option<UpdaterSnapshot> = None;
    let response;
    {
        let mut state = lock_runtime();
        if state.core.epochs() != expected_epochs {
            drop(state);
            return eligibility_response_from_state();
        }
        commit_eligibility_transient_locked(&mut state, &mut emit_snapshot_value);
        response = eligibility_response_from_core(&state.core);
    }
    if let Some(snapshot) = emit_snapshot_value {
        emit_snapshot(app, &snapshot);
    }
    response
}

// ---------------------------------------------------------------------------
// Stable channel check + download
// ---------------------------------------------------------------------------

fn resolve_stable_endpoint(app: &AppHandle, target: &str, running_version: &str) -> Result<String, ()> {
    let endpoints = super::updater_setting(app, "endpoints").map_err(|_| ())?;
    let raw = endpoints
        .as_array()
        .and_then(|array| array.first())
        .and_then(|value| value.as_str())
        .ok_or(())?;
    let resolved = super::resolve_diagnostic_endpoint_url(raw, target, running_version);
    let url = reqwest::Url::parse(&resolved).map_err(|_| ())?;
    if !is_allowed_download_url(url.as_str()) {
        return Err(());
    }
    Ok(url.to_string())
}

// Called with the runtime locked, after verifying the active package and its manifest binding.
fn restore_verified_stable(
    state: &mut RuntimeState,
    ticket: &OperationTicket,
    cancel: &Arc<AtomicBool>,
    root: &Path,
    meta: CacheMeta,
    notes: Option<String>,
) -> Option<UpdaterSnapshot> {
    if !state.core.is_current(ticket) {
        return None;
    }
    let resolved_notes = if let Some(fresh) = notes {
        let _ = cache::write_release_notes_atomic(
            root, "stable", &meta.target, &meta.release_id, Some(&fresh),
        );
        Some(fresh)
    } else {
        cache::read_release_notes(root, "stable", &meta.target, &meta.release_id)
    };
    state.pending_available = None;
    let _ = state.core.apply_ready_with_notes(ticket, meta, resolved_notes);
    clear_active_cancel_if_same(state, cancel);
    Some(state.core.snapshot())
}

async fn run_stable_check(
    app: &AppHandle,
    ticket: &OperationTicket,
    cancel: &Arc<AtomicBool>,
    mode: CheckMode,
) -> UpdaterSnapshot {
    let (running_version, target) = {
        let state = lock_runtime();
        (
            state.running_version.clone(),
            super::get_update_target().to_string(),
        )
    };
    let Ok(endpoint_url) = resolve_stable_endpoint(app, &target, &running_version) else {
        if let Some(snapshot) = apply_error_current(app, ticket, cancel, UpdaterErrorCode::ServerError) {
            return snapshot;
        }
        return current_snapshot();
    };
    let fetch = fetch_public_manifest(&running_version, &endpoint_url, cancel).await;
    match fetch.outcome {
        PublicFetchOutcome::Gate(GateError::Blocked) => {
            if let Some(snapshot) = apply_egress_current(app, ticket, cancel) {
                emit_legacy_failed(app, "");
                return snapshot;
            }
            return current_snapshot();
        }
        PublicFetchOutcome::Gate(GateError::Cancelled) => return current_snapshot(),
        PublicFetchOutcome::Network(code) => {
            if let Some(snapshot) = apply_error_current(app, ticket, cancel, code) {
                return snapshot;
            }
            return current_snapshot();
        }
        PublicFetchOutcome::HttpStatus(_) => {
            if let Some(snapshot) = apply_error_current(app, ticket, cancel, UpdaterErrorCode::ServerError) {
                return snapshot;
            }
            return current_snapshot();
        }
        PublicFetchOutcome::Body => {}
    }
    let raw: serde_json::Value = match serde_json::from_slice(&fetch.body) {
        Ok(value) => value,
        Err(_) => {
            if let Some(snapshot) = apply_error_current(app, ticket, cancel, UpdaterErrorCode::ServerError) {
                return snapshot;
            }
            return current_snapshot();
        }
    };
    let manifest = match evaluate_stable_manifest_value(&raw, &target, &running_version) {
        Ok(ManifestDecision::Candidate(manifest)) => manifest,
        Ok(ManifestDecision::NoUpdate { head_version }) => {
            if let Some(snapshot) = apply_no_update_current(app, ticket, cancel, head_version) {
                return snapshot;
            }
            return current_snapshot();
        }
        Err(_) => {
            if let Some(snapshot) = apply_error_current(app, ticket, cancel, UpdaterErrorCode::ServerError) {
                return snapshot;
            }
            return current_snapshot();
        }
    };

    let (root, skip_decision) = {
        let mut state = lock_runtime();
        if !state.core.is_current(ticket) {
            return state.core.snapshot();
        }
        let decision = resolve_candidate_skip_locked(
            &mut state,
            UpdaterChannel::Stable,
            &manifest.version,
            mode,
        );
        (state.updates_root.clone(), decision)
    };
    if skip_decision == SkipDecision::SuppressAsSkipped {
        if let Some(snapshot) =
            apply_no_update_current(app, ticket, cancel, Some(manifest.version))
        {
            return snapshot;
        }
        return current_snapshot();
    }

    // If a verified identical package is already cached on disk, transition
    // straight to Ready (carrying notes) instead of re-downloading.
    if let (Some(root_dir), Some(pubkey)) = (root, updater_pubkey(app)) {
        if let Ok(Some((disk_meta, _bytes))) =
            load_verified_active_async(root_dir.clone(), "stable".to_string(), target.clone(), pubkey)
                .await
        {
            if disk_meta.channel == CacheChannel::Stable
                && disk_meta.scope == "stable"
                && disk_meta.target == target
                && disk_meta.version == manifest.version
                && disk_meta.signature == manifest.signature
                && version::is_strict_newer(&disk_meta.version, &running_version)
            {
                let mut state = lock_runtime();
                let Some(snapshot) = restore_verified_stable(
                    &mut state, ticket, cancel, &root_dir, disk_meta, manifest.notes.clone(),
                ) else {
                    return state.core.snapshot();
                };
                drop(state);
                emit_snapshot(app, &snapshot);
                emit_legacy_ready(app, &manifest.version);
                return snapshot;
            }
        }
    }

    // Wait for explicit user confirmation before downloading the package.
    let mut state = lock_runtime();
    if !state.core.is_current(ticket) {
        return state.core.snapshot();
    }
    state.pending_available = Some(PendingAvailableCandidate::Stable {
        manifest: manifest.clone(),
        target,
    });
    let _ = state.core.apply_available(
        ticket,
        &manifest.version,
        None,
        None,
        manifest.notes.clone(),
    );
    clear_active_cancel_if_same(&mut state, cancel);
    let snapshot = state.core.snapshot();
    drop(state);
    emit_snapshot(app, &snapshot);
    snapshot
}

async fn download_stable_candidate(
    app: &AppHandle,
    ticket: &OperationTicket,
    cancel: &Arc<AtomicBool>,
    manifest: StableManifest,
    target: String,
) -> UpdaterSnapshot {
    let root = {
        let mut state = lock_runtime();
        if !state.core.is_current(ticket) {
            return state.core.snapshot();
        }
        let Some(root) = state.updates_root.clone() else {
            let _ = state.core.apply_error(ticket, UpdaterErrorCode::ServerError);
            clear_active_cancel_if_same(&mut state, cancel);
            let snapshot = state.core.snapshot();
            drop(state);
            emit_snapshot(app, &snapshot);
            emit_legacy_failed(app, &manifest.version);
            return snapshot;
        };
        root
    };
    if !egress_restriction::is_allowed() {
        if let Some(snapshot) = apply_egress_current(app, ticket, cancel) {
            emit_legacy_failed(app, &manifest.version);
            return snapshot;
        }
        return current_snapshot();
    }
    let template = stable_template_meta(&manifest, &target, now_rfc3339());
    let mut stage = match StagedDownload::begin_dynamic(&root, "stable", &target, template) {
        Ok(stage) => stage,
        Err(_) => {
            if let Some(snapshot) = apply_integrity_current(app, ticket, cancel) {
                emit_legacy_failed(app, &manifest.version);
                return snapshot;
            }
            return current_snapshot();
        }
    };
    stage.set_notes(manifest.notes.as_deref());
    emit_legacy_started(app, &manifest.version);
    let spec = DownloadSpec {
        url: &manifest.url,
        expected_size: None,
        scope: "stable",
        target: &target,
        ticket,
        cancel,
        legacy_stable: true,
    };
    let stream_outcome = stream_download(app, &mut stage, &spec).await;
    match stream_outcome {
        StreamOutcome::Completed => {
            let Some(pubkey) = updater_pubkey(app) else {
                drop(stage);
                if let Some(snapshot) =
                    apply_error_current(app, ticket, cancel, UpdaterErrorCode::ServerError)
                {
                    emit_legacy_failed(app, &manifest.version);
                    return snapshot;
                }
                return current_snapshot();
            };
            finish_and_commit(
                app,
                stage,
                ticket.clone(),
                cancel.clone(),
                pubkey,
                true,
                manifest.version.clone(),
                manifest.notes.clone(),
                None,
                "stable".to_string(),
                target,
            )
            .await
        }
        StreamOutcome::HttpStatus(_) => {
            drop(stage);
            if let Some(snapshot) =
                apply_error_current(app, ticket, cancel, UpdaterErrorCode::ServerError)
            {
                emit_legacy_failed(app, &manifest.version);
                return snapshot;
            }
            current_snapshot()
        }
        StreamOutcome::Network(code) => {
            drop(stage);
            if let Some(snapshot) = apply_error_current(app, ticket, cancel, code) {
                emit_legacy_failed(app, &manifest.version);
                return snapshot;
            }
            current_snapshot()
        }
        StreamOutcome::Integrity => {
            drop(stage);
            if let Some(snapshot) = apply_integrity_current(app, ticket, cancel) {
                emit_legacy_failed(app, &manifest.version);
                return snapshot;
            }
            current_snapshot()
        }
        StreamOutcome::Gate(GateError::Blocked) => {
            drop(stage);
            if let Some(snapshot) = apply_egress_current(app, ticket, cancel) {
                emit_legacy_failed(app, &manifest.version);
                return snapshot;
            }
            current_snapshot()
        }
        StreamOutcome::Gate(GateError::Cancelled) | StreamOutcome::Cancelled | StreamOutcome::Stale => {
            drop(stage);
            current_snapshot()
        }
    }
}

// ---------------------------------------------------------------------------
// Beta channel protocol
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
enum BetaLatestOutcome {
    Candidate { manifest: BetaManifest, raw: serde_json::Value },
    NoUpdate { head_version: Option<String> },
    ExplicitLoss(UpdaterErrorCode),
    Network(UpdaterErrorCode),
    Gate(GateError),
}

async fn perform_beta_latest(
    session: &UpdaterHubSession,
    target: &str,
    running_version: &str,
    cancel: &Arc<AtomicBool>,
) -> BetaLatestOutcome {
    if !version::is_valid_target(target) || !version::is_strict_version(running_version) {
        return BetaLatestOutcome::Network(UpdaterErrorCode::ServerError);
    }
    let path = format!(
        "/v1/desktop-updates/beta/latest/{target}?current_version={running_version}"
    );
    let result = hub_signed_request(
        session,
        Method::GET,
        &path,
        b"",
        PopPurpose::BetaCheck,
        running_version,
        cancel,
    )
    .await;
    match result.outcome {
        HubHttpOutcome::SignedOut => BetaLatestOutcome::ExplicitLoss(UpdaterErrorCode::Unauthorized),
        HubHttpOutcome::Offline => BetaLatestOutcome::Network(UpdaterErrorCode::Offline),
        HubHttpOutcome::ServerError => BetaLatestOutcome::Network(UpdaterErrorCode::ServerError),
        HubHttpOutcome::Gate(error) => BetaLatestOutcome::Gate(error),
        HubHttpOutcome::Response { status } => match status {
            200 => {
                let Ok(raw) = serde_json::from_slice::<serde_json::Value>(&result.body) else {
                    return BetaLatestOutcome::Network(UpdaterErrorCode::ServerError);
                };
                match evaluate_beta_manifest_value(&raw, target, running_version) {
                    Ok(ManifestDecision::Candidate(manifest)) => {
                        BetaLatestOutcome::Candidate { manifest, raw }
                    }
                    Ok(ManifestDecision::NoUpdate { head_version }) => {
                        BetaLatestOutcome::NoUpdate { head_version }
                    }
                    Err(_) => BetaLatestOutcome::Network(UpdaterErrorCode::ServerError),
                }
            }
            204 => BetaLatestOutcome::NoUpdate { head_version: None },
            400 => {
                let code = extract_hub_error_code(&result.body);
                if code.as_deref() == Some("INVALID_VERSION") {
                    BetaLatestOutcome::Network(UpdaterErrorCode::VersionMismatch)
                } else {
                    BetaLatestOutcome::Network(UpdaterErrorCode::ServerError)
                }
            }
            401 => BetaLatestOutcome::ExplicitLoss(UpdaterErrorCode::Unauthorized),
            403 => BetaLatestOutcome::ExplicitLoss(UpdaterErrorCode::BetaNotEligible),
            _ => BetaLatestOutcome::Network(UpdaterErrorCode::ServerError),
        },
    }
}

fn commit_explicit_loss(
    app: &AppHandle,
    ticket: Option<&OperationTicket>,
    cancel: Option<&Arc<AtomicBool>>,
    code: UpdaterErrorCode,
) -> UpdaterSnapshot {
    let mut state = lock_runtime();
    if let Some(ticket) = ticket {
        if !state.core.is_current(ticket) {
            return state.core.snapshot();
        }
    }
    if let Some(cancel) = cancel {
        cancel.store(true, Ordering::SeqCst);
        clear_active_cancel_if_same(&mut state, cancel);
    } else {
        cancel_active_locked(&mut state);
    }
    let cleanup = cleanup_beta_binding_and_ready_locked(&mut state);
    state.beta_binding = None;
    state.pending_available = None;
    clear_beta_preference_locked(&mut state);
    let _ = state.core.apply_explicit_loss(code);
    let snapshot = state.core.snapshot();
    let app_handle = state.app.clone().unwrap_or_else(|| app.clone());
    drop(state);
    emit_snapshot(&app_handle, &snapshot);
    if cleanup {
        spawn_cleanup_flush();
    }
    ulog_warn!("[updater] beta explicit loss code={}", code.as_str());
    snapshot
}

fn session_error_to_snapshot(
    app: &AppHandle,
    ticket: &OperationTicket,
    cancel: &Arc<AtomicBool>,
    outcome: SessionOutcome,
    default_error: UpdaterErrorCode,
) -> UpdaterSnapshot {
    match outcome {
        SessionOutcome::SignedOut => {
            commit_explicit_loss(app, Some(ticket), Some(cancel), UpdaterErrorCode::Unauthorized)
        }
        SessionOutcome::Offline => apply_error_current(app, ticket, cancel, UpdaterErrorCode::Offline)
            .unwrap_or_else(current_snapshot),
        SessionOutcome::ServerError => {
            apply_error_current(app, ticket, cancel, default_error)
                .unwrap_or_else(current_snapshot)
        }
        SessionOutcome::Gate(GateError::Blocked) => {
            apply_egress_current(app, ticket, cancel).unwrap_or_else(current_snapshot)
        }
        SessionOutcome::Gate(GateError::Cancelled) => current_snapshot(),
    }
}

fn same_beta_candidate(first: &BetaManifest, second: &BetaManifest) -> bool {
    first.release_id == second.release_id
        && first.version == second.version
        && first.sha256 == second.sha256
        && first.size_bytes == second.size_bytes
        && first.signature == second.signature
}

enum BetaDownloadFlowResult {
    Candidate(BetaManifest),
    Done(UpdaterSnapshot),
}

async fn refresh_beta_candidate(
    app: &AppHandle,
    ticket: &OperationTicket,
    cancel: &Arc<AtomicBool>,
    target: &str,
    running_version: &str,
    binding: &BetaBinding,
) -> BetaDownloadFlowResult {
    let session = match fetch_hub_session(cancel).await {
        SessionResult::Session(session) => {
            if !session_matches_binding(&session, binding) {
                return BetaDownloadFlowResult::Done(commit_explicit_loss(
                    app,
                    Some(ticket),
                    Some(cancel),
                    UpdaterErrorCode::Unauthorized,
                ));
            }
            session
        }
        SessionResult::Error(outcome) => {
            return BetaDownloadFlowResult::Done(session_error_to_snapshot(
                app,
                ticket,
                cancel,
                outcome,
                UpdaterErrorCode::ServerError,
            ));
        }
    };
    match perform_beta_latest(&session, target, running_version, cancel).await {
        BetaLatestOutcome::Candidate { manifest, .. } => BetaDownloadFlowResult::Candidate(manifest),
        BetaLatestOutcome::NoUpdate { head_version } => BetaDownloadFlowResult::Done(
            apply_no_update_current(app, ticket, cancel, head_version)
                .unwrap_or_else(current_snapshot),
        ),
        BetaLatestOutcome::ExplicitLoss(code) => {
            BetaDownloadFlowResult::Done(commit_explicit_loss(app, Some(ticket), Some(cancel), code))
        }
        BetaLatestOutcome::Network(code) => BetaDownloadFlowResult::Done(
            apply_error_current(app, ticket, cancel, code).unwrap_or_else(current_snapshot),
        ),
        BetaLatestOutcome::Gate(GateError::Blocked) => BetaDownloadFlowResult::Done(
            apply_egress_current(app, ticket, cancel).unwrap_or_else(current_snapshot),
        ),
        BetaLatestOutcome::Gate(GateError::Cancelled) => {
            BetaDownloadFlowResult::Done(current_snapshot())
        }
    }
}

async fn run_beta_check(
    app: &AppHandle,
    ticket: &OperationTicket,
    cancel: &Arc<AtomicBool>,
    mode: CheckMode,
) -> UpdaterSnapshot {
    let (running_version, target, binding) = {
        let state = lock_runtime();
        let Some(binding) = state.beta_binding.clone() else {
            drop(state);
            return commit_explicit_loss(
                app,
                Some(ticket),
                Some(cancel),
                UpdaterErrorCode::BetaNotEligible,
            );
        };
        (
            state.running_version.clone(),
            super::get_update_target().to_string(),
            binding,
        )
    };
    if !binding_valid(&binding) || binding.target != target {
        return commit_explicit_loss(
            app,
            Some(ticket),
            Some(cancel),
            UpdaterErrorCode::BetaNotEligible,
        );
    }

    let session = match fetch_hub_session(cancel).await {
        SessionResult::Session(session) => {
            if !session_matches_binding(&session, &binding) {
                return commit_explicit_loss(
                    app,
                    Some(ticket),
                    Some(cancel),
                    UpdaterErrorCode::Unauthorized,
                );
            }
            session
        }
        SessionResult::Error(outcome) => {
            return session_error_to_snapshot(
                app,
                ticket,
                cancel,
                outcome,
                UpdaterErrorCode::ServerError,
            );
        }
    };
    let manifest = match perform_beta_latest(&session, &target, &running_version, cancel).await {
        BetaLatestOutcome::Candidate { manifest, .. } => manifest,
        BetaLatestOutcome::NoUpdate { head_version } => {
            return apply_no_update_current(app, ticket, cancel, head_version)
                .unwrap_or_else(current_snapshot);
        }
        BetaLatestOutcome::ExplicitLoss(code) => {
            return commit_explicit_loss(app, Some(ticket), Some(cancel), code);
        }
        BetaLatestOutcome::Network(code) => {
            return apply_error_current(app, ticket, cancel, code)
                .unwrap_or_else(current_snapshot);
        }
        BetaLatestOutcome::Gate(GateError::Blocked) => {
            return apply_egress_current(app, ticket, cancel).unwrap_or_else(current_snapshot);
        }
        BetaLatestOutcome::Gate(GateError::Cancelled) => return current_snapshot(),
    };

    let sanitized_notes = cache::sanitize_release_notes(Some(&manifest.notes));

    let (root, skip_decision) = {
        let mut state = lock_runtime();
        if !state.core.is_current(ticket) || state.beta_binding.as_ref() != Some(&binding) {
            return state.core.snapshot();
        }
        let decision = resolve_candidate_skip_locked(
            &mut state,
            UpdaterChannel::Beta,
            &manifest.version,
            mode,
        );
        (state.updates_root.clone(), decision)
    };
    if skip_decision == SkipDecision::SuppressAsSkipped {
        return apply_no_update_current(app, ticket, cancel, Some(manifest.version))
            .unwrap_or_else(current_snapshot);
    }

    // If a verified identical Beta package is already cached on disk, enter
    // Ready directly (syncing generation and notes.md sidecar).
    if let (Some(root_dir), Some(pubkey)) = (root, updater_pubkey(app)) {
        if let Ok(Some((mut disk_meta, _bytes))) = load_verified_active_async(
            root_dir.clone(),
            binding.scope.clone(),
            target.clone(),
            pubkey,
        )
        .await
        {
            if disk_meta.channel == CacheChannel::Beta
                && disk_meta.scope == binding.scope
                && disk_meta.target == target
                && disk_meta.release_id == manifest.release_id
                && disk_meta.version == manifest.version
                && disk_meta.sha256 == manifest.sha256
                && disk_meta.size_bytes == manifest.size_bytes
                && disk_meta.signature == manifest.signature
            {
                if manifest.generation > disk_meta.generation {
                    if let Ok(updated) = cache::update_active_generation(
                        &root_dir,
                        &binding.scope,
                        &target,
                        &disk_meta.release_id,
                        manifest.generation,
                    ) {
                        disk_meta = updated;
                    }
                }
                let resolved_notes = if let Some(fresh_notes) = sanitized_notes.clone() {
                    let _ = cache::write_release_notes_atomic(
                        &root_dir,
                        &binding.scope,
                        &target,
                        &disk_meta.release_id,
                        Some(&fresh_notes),
                    );
                    Some(fresh_notes)
                } else {
                    cache::read_release_notes(
                        &root_dir,
                        &binding.scope,
                        &target,
                        &disk_meta.release_id,
                    )
                };
                let mut state = lock_runtime();
                if !state.core.is_current(ticket) || state.beta_binding.as_ref() != Some(&binding) {
                    return state.core.snapshot();
                }
                state.pending_available = None;
                let _ = state
                    .core
                    .apply_ready_with_notes(ticket, disk_meta, resolved_notes);
                clear_active_cancel_if_same(&mut state, cancel);
                let snapshot = state.core.snapshot();
                drop(state);
                emit_snapshot(app, &snapshot);
                return snapshot;
            }
        }
    }

    // Wait for explicit user confirmation before downloading the Beta package.
    let mut state = lock_runtime();
    if !state.core.is_current(ticket) || state.beta_binding.as_ref() != Some(&binding) {
        return state.core.snapshot();
    }
    state.pending_available = Some(PendingAvailableCandidate::Beta {
        manifest: manifest.clone(),
        binding,
        target,
    });
    let _ = state.core.apply_available(
        ticket,
        &manifest.version,
        Some(&manifest.release_id),
        Some(manifest.generation),
        sanitized_notes,
    );
    clear_active_cancel_if_same(&mut state, cancel);
    let snapshot = state.core.snapshot();
    drop(state);
    emit_snapshot(app, &snapshot);
    snapshot
}

async fn download_beta_candidate(
    app: &AppHandle,
    ticket: &OperationTicket,
    cancel: &Arc<AtomicBool>,
    mut manifest: BetaManifest,
    binding: BetaBinding,
    target: String,
) -> UpdaterSnapshot {
    let running_version = {
        let state = lock_runtime();
        state.running_version.clone()
    };
    let Some(pubkey) = updater_pubkey(app) else {
        return apply_error_current(app, ticket, cancel, UpdaterErrorCode::ServerError)
            .unwrap_or_else(current_snapshot);
    };

    let mut refreshed = false;
    loop {
        if !refreshed && is_beta_url_expiring(&manifest.expires_at) {
            refreshed = true;
            match refresh_beta_candidate(
                app,
                ticket,
                cancel,
                &target,
                &running_version,
                &binding,
            )
            .await
            {
                BetaDownloadFlowResult::Candidate(next_manifest) => {
                    if !same_beta_candidate(&manifest, &next_manifest)
                        || next_manifest.generation < manifest.generation
                    {
                        return apply_integrity_current(app, ticket, cancel)
                            .unwrap_or_else(current_snapshot);
                    }
                    manifest = next_manifest;
                }
                BetaDownloadFlowResult::Done(snapshot) => return snapshot,
            }
        }
        let sanitized_notes = cache::sanitize_release_notes(Some(&manifest.notes));
        let root = {
            let mut state = lock_runtime();
            if !state.core.is_current(ticket) {
                return state.core.snapshot();
            }
            if state.beta_binding.as_ref() != Some(&binding) {
                return state.core.snapshot();
            }
            if !egress_restriction::is_allowed() {
                drop(state);
                return apply_egress_current(app, ticket, cancel)
                    .unwrap_or_else(current_snapshot);
            }
            let Some(root) = state.updates_root.clone() else {
                let _ = state.core.apply_error(ticket, UpdaterErrorCode::ServerError);
                clear_active_cancel_if_same(&mut state, cancel);
                let snapshot = state.core.snapshot();
                drop(state);
                emit_snapshot(app, &snapshot);
                return snapshot;
            };
            root
        };
        let meta = CacheMeta {
            schema_version: cache::CACHE_SCHEMA_VERSION,
            channel: CacheChannel::Beta,
            target: target.clone(),
            scope: binding.scope.clone(),
            release_id: manifest.release_id.clone(),
            version: manifest.version.clone(),
            sha256: manifest.sha256.clone(),
            size_bytes: manifest.size_bytes,
            signature: manifest.signature.clone(),
            generation: manifest.generation,
            downloaded_at: now_rfc3339(),
        };
        let mut stage = {
            let mut state = lock_runtime();
            if !state.core.is_current(ticket) {
                return state.core.snapshot();
            }
            if state.beta_binding.as_ref() != Some(&binding) {
                return state.core.snapshot();
            }
            if !egress_restriction::is_allowed() {
                drop(state);
                return apply_egress_current(app, ticket, cancel)
                    .unwrap_or_else(current_snapshot);
            }
            match StagedDownload::begin(&root, &binding.scope, &target, meta) {
                Ok(mut stage) => {
                    stage.set_notes(sanitized_notes.as_deref());
                    let began = state.core.begin_download(
                        ticket,
                        &manifest.version,
                        &manifest.release_id,
                        manifest.generation,
                        Some(manifest.size_bytes),
                    );
                    if !began {
                        drop(stage);
                        return state.core.snapshot();
                    }
                    let snapshot = state.core.snapshot();
                    drop(state);
                    emit_snapshot(app, &snapshot);
                    stage
                }
                Err(_) => {
                    let _ = state.core.apply_integrity_error(ticket);
                    clear_active_cancel_if_same(&mut state, cancel);
                    let snapshot = state.core.snapshot();
                    drop(state);
                    emit_snapshot(app, &snapshot);
                    return snapshot;
                }
            }
        };
        let spec = DownloadSpec {
            url: &manifest.url,
            expected_size: Some(manifest.size_bytes),
            scope: &binding.scope,
            target: &target,
            ticket,
            cancel,
            legacy_stable: false,
        };
        let stream_outcome = stream_download(app, &mut stage, &spec).await;
        match stream_outcome {
            StreamOutcome::Completed => {
                return finish_and_commit(
                    app,
                    stage,
                    ticket.clone(),
                    cancel.clone(),
                    pubkey.clone(),
                    false,
                    manifest.version.clone(),
                    sanitized_notes,
                    Some(binding.clone()),
                    binding.scope.clone(),
                    target.clone(),
                )
                .await;
            }
            StreamOutcome::HttpStatus(code) if matches!(code, 400 | 403) && !refreshed => {
                drop(stage);
                refreshed = true;
                match refresh_beta_candidate(
                    app,
                    ticket,
                    cancel,
                    &target,
                    &running_version,
                    &binding,
                )
                .await
                {
                    BetaDownloadFlowResult::Candidate(next_manifest) => {
                        if !same_beta_candidate(&manifest, &next_manifest)
                            || next_manifest.generation < manifest.generation
                        {
                            return apply_integrity_current(app, ticket, cancel)
                                .unwrap_or_else(current_snapshot);
                        }
                        manifest = next_manifest;
                        continue;
                    }
                    BetaDownloadFlowResult::Done(snapshot) => return snapshot,
                }
            }
            StreamOutcome::HttpStatus(_) => {
                drop(stage);
                return apply_error_current(app, ticket, cancel, UpdaterErrorCode::ServerError)
                    .unwrap_or_else(current_snapshot);
            }
            StreamOutcome::Network(code) => {
                drop(stage);
                return apply_error_current(app, ticket, cancel, code)
                    .unwrap_or_else(current_snapshot);
            }
            StreamOutcome::Integrity => {
                drop(stage);
                return apply_integrity_current(app, ticket, cancel)
                    .unwrap_or_else(current_snapshot);
            }
            StreamOutcome::Gate(GateError::Blocked) => {
                drop(stage);
                return apply_egress_current(app, ticket, cancel).unwrap_or_else(current_snapshot);
            }
            StreamOutcome::Gate(GateError::Cancelled)
            | StreamOutcome::Cancelled
            | StreamOutcome::Stale => {
                drop(stage);
                return current_snapshot();
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Channel operations, on-demand download, skip & auto-check preferences
// ---------------------------------------------------------------------------

fn should_skip_auto_check_locked(state: &RuntimeState, mode: CheckMode) -> bool {
    mode == CheckMode::Auto && !state.core.auto_check_enabled()
}

// Covers dropped futures and early exits. Completed and superseded tickets
// are never current, even if the caller receives their reply out of order.
struct TransferGuard<'a, F: Fn(&UpdaterSnapshot)> {
    runtime: &'a Mutex<RuntimeState>,
    emit: F,
    ticket: &'a OperationTicket,
    cancel: &'a Arc<AtomicBool>,
}

fn interrupt_transfer(
    state: &mut RuntimeState,
    ticket: &OperationTicket,
    cancel: &Arc<AtomicBool>,
) -> Option<UpdaterSnapshot> {
    if !state.core.is_current(ticket) {
        return None;
    }
    cancel.store(true, Ordering::SeqCst);
    clear_active_cancel_if_same(state, cancel);
    state.pending_available = None;
    state.core.apply_network_error(ticket, UpdaterErrorCode::Offline);
    Some(state.core.snapshot())
}

impl<F: Fn(&UpdaterSnapshot)> Drop for TransferGuard<'_, F> {
    fn drop(&mut self) {
        let snapshot = {
            let mut state = self.runtime.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            interrupt_transfer(&mut state, self.ticket, self.cancel)
        };
        if let Some(snapshot) = snapshot {
            (self.emit)(&snapshot);
        }
    }
}

async fn check_for_update_inner(app: AppHandle, mode: CheckMode) -> UpdaterSnapshot {
    ensure_initialized(&app);
    if super::current_update_disabled_reason().is_some() {
        return current_snapshot();
    }
    let setup = {
        let mut state = lock_runtime();
        if should_skip_auto_check_locked(&state, mode) {
            return state.core.snapshot();
        }
        if !stable_runtime(&state) || state.core.is_busy() || stable_ready(&state) {
            return state.core.snapshot();
        }
        let mut cleanup_scheduled = false;
        let selected_beta = state.core.selected_channel() == UpdaterChannel::Beta;
        let beta_valid = selected_beta
            && state.core.effective_channel() == UpdaterChannel::Beta
            && state.core.eligible() == Some(true)
            && state
                .beta_binding
                .as_ref()
                .is_some_and(binding_valid);
        if selected_beta && !beta_valid {
            cancel_active_locked(&mut state);
            state.pending_available = None;
            cleanup_scheduled = cleanup_beta_binding_and_ready_locked(&mut state);
            state.beta_binding = None;
            clear_beta_preference_locked(&mut state);
            state.core.switch_to_beta_denied();
        }
        flush_pending_cleanup_locked(&mut state);
        let ticket = state.core.begin_check();
        let cancel = Arc::new(AtomicBool::new(false));
        state.active_cancel = Some(cancel.clone());
        let snapshot = state.core.snapshot();
        let beta_flow = state.core.effective_channel() == UpdaterChannel::Beta
            && state.core.eligible() == Some(true)
            && state
                .beta_binding
                .as_ref()
                .is_some_and(binding_valid);
        (snapshot, ticket, cancel, beta_flow, cleanup_scheduled)
    };
    let (snapshot, ticket, cancel, beta_flow, cleanup_scheduled) = setup;
    let guard = TransferGuard {
        runtime: runtime(),
        emit: |snapshot| emit_snapshot(&app, snapshot),
        ticket: &ticket,
        cancel: &cancel,
    };
    emit_snapshot(&app, &snapshot);
    if cleanup_scheduled {
        spawn_cleanup_flush();
    }
    if beta_flow {
        run_beta_check(&app, &ticket, &cancel, mode).await;
    } else {
        run_stable_check(&app, &ticket, &cancel, mode).await;
    }
    drop(guard);
    let mut state = lock_runtime();
    clear_active_cancel_if_same(&mut state, &cancel);
    state.core.snapshot()
}

// Startup and the older, unqualified check entry points must respect preferences.
pub(crate) async fn check_for_update(app: AppHandle) -> UpdaterSnapshot {
    check_for_update_auto(app).await
}

impl crate::updater_commands::UpdateActions {
    pub(crate) async fn check_manually(app: AppHandle) -> UpdaterSnapshot {
        check_for_update_inner(app, CheckMode::Manual).await
    }

    pub(crate) async fn download(app: AppHandle) -> UpdaterSnapshot {
        download_available(app).await
    }

    pub(crate) fn skip(app: &AppHandle, version: &str) -> UpdaterSnapshot {
        skip_version(app, version)
    }

    pub(crate) async fn clear_skip(app: AppHandle) -> UpdaterSnapshot {
        clear_skipped_version(app).await
    }

    pub(crate) fn auto_check(app: &AppHandle, enabled: bool) -> UpdaterSnapshot {
        set_auto_check(app, enabled)
    }
}

pub(crate) async fn check_for_update_auto(app: AppHandle) -> UpdaterSnapshot {
    check_for_update_inner(app, CheckMode::Auto).await
}

/// Start downloading the currently `Available` release on explicit user action.
/// Single-flight and idempotent: returns current snapshot if already busy,
/// already `Ready`, or not in `Available` phase.
pub(crate) async fn download_available(app: AppHandle) -> UpdaterSnapshot {
    ensure_initialized(&app);
    if super::current_update_disabled_reason().is_some() {
        return current_snapshot();
    }
    let setup = {
        let mut state = lock_runtime();
        if !stable_runtime(&state) || state.core.is_busy() || state.core.phase() != UpdaterPhase::Available {
            return state.core.snapshot();
        }
        match (state.core.effective_channel(), state.pending_available.clone()) {
            (UpdaterChannel::Stable, Some(PendingAvailableCandidate::Stable { manifest, target })) => {
                let Some(ticket) = state.core.begin_download_from_available(None) else {
                    return state.core.snapshot();
                };
                let cancel = Arc::new(AtomicBool::new(false));
                state.active_cancel = Some(cancel.clone());
                let snapshot = state.core.snapshot();
                (
                    snapshot,
                    ticket,
                    cancel,
                    PendingAvailableCandidate::Stable { manifest, target },
                )
            }
            (
                UpdaterChannel::Beta,
                Some(PendingAvailableCandidate::Beta {
                    manifest,
                    binding,
                    target,
                }),
            ) if state.core.eligible() == Some(true)
                && state.beta_binding.as_ref() == Some(&binding)
                && binding_valid(&binding) =>
            {
                let Some(ticket) =
                    state.core.begin_download_from_available(Some(manifest.size_bytes))
                else {
                    return state.core.snapshot();
                };
                let cancel = Arc::new(AtomicBool::new(false));
                state.active_cancel = Some(cancel.clone());
                let snapshot = state.core.snapshot();
                (
                    snapshot,
                    ticket,
                    cancel,
                    PendingAvailableCandidate::Beta {
                        manifest,
                        binding,
                        target,
                    },
                )
            }
            _ => return state.core.snapshot(),
        }
    };
    let (snapshot, ticket, cancel, candidate) = setup;
    let guard = TransferGuard {
        runtime: runtime(),
        emit: |snapshot| emit_snapshot(&app, snapshot),
        ticket: &ticket,
        cancel: &cancel,
    };
    emit_snapshot(&app, &snapshot);
    match candidate {
        PendingAvailableCandidate::Stable { manifest, target } => {
            download_stable_candidate(&app, &ticket, &cancel, manifest, target).await;
        }
        PendingAvailableCandidate::Beta {
            manifest,
            binding,
            target,
        } => {
            download_beta_candidate(&app, &ticket, &cancel, manifest, binding, target).await;
        }
    }
    drop(guard);
    let mut state = lock_runtime();
    clear_active_cancel_if_same(&mut state, &cancel);
    state.core.snapshot()
}

fn skip_version_locked(
    state: &mut RuntimeState,
    raw_version: &str,
) -> (UpdaterSnapshot, bool, bool) {
    let target = super::get_update_target();
    skip_version_locked_for_target(state, raw_version, target)
}

fn skip_version_locked_for_target(
    state: &mut RuntimeState,
    raw_version: &str,
    target: &str,
) -> (UpdaterSnapshot, bool, bool) {
    let trimmed = raw_version.trim();
    // A delayed click from an older preview must not invalidate a newer
    // candidate, its download ticket or its persisted channel preference.
    let current = state.core.snapshot();
    if !version::is_valid_skipped_version(trimmed)
        || current.version.as_deref().is_some_and(|v| v != trimmed)
        || matches!(current.phase, UpdaterPhase::Authorizing | UpdaterPhase::Installing)
    {
        return (current, false, false);
    }
    let channel = state.core.selected_channel();
    match channel {
        UpdaterChannel::Stable => {
            state.update_preferences.skipped_stable_version = Some(trimmed.to_string());
        }
        UpdaterChannel::Beta => {
            state.update_preferences.skipped_beta_version = Some(trimmed.to_string());
        }
    }
    persist_update_preferences_locked(state);

    let mut cleanup_scheduled = false;
    cancel_active_locked(state);
    state.pending_available = None;
    let scope_opt = match channel {
        UpdaterChannel::Stable => Some("stable".to_string()),
        UpdaterChannel::Beta => state
            .beta_binding
            .as_ref()
            .map(|b| b.scope.clone())
            .or_else(|| {
                state
                    .core
                    .ready_meta()
                    .filter(|m| m.channel == CacheChannel::Beta)
                    .map(|m| m.scope.clone())
            }),
    };
    if let (Some(root), Some(scope)) = (state.updates_root.clone(), scope_opt) {
        let ready_matches = state
            .core
            .ready_meta()
            .is_some_and(|meta| meta.scope == scope && meta.version == trimmed);
        let disk_active_matches = version::is_valid_target(target)
            && cache::read_active(&root, &scope, target)
                .ok()
                .flatten()
                .is_some_and(|meta| meta.version == trimmed);
        if ready_matches || disk_active_matches {
            let effective_target = state
                .core
                .ready_meta()
                .filter(|meta| meta.scope == scope)
                .map(|meta| meta.target.clone())
                .unwrap_or_else(|| target.to_string());
            schedule_scope_cleanup_locked(state, &scope, &effective_target);
            cleanup_scheduled = true;
        } else if version::is_valid_target(target) {
            cache::cleanup_temp_dirs(&root, &scope, target);
        }
    }
    let changed = state.core.apply_skip_version(channel, trimmed.to_string());
    (state.core.snapshot(), changed, cleanup_scheduled)
}

pub(crate) fn skip_version(app: &AppHandle, version: &str) -> UpdaterSnapshot {
    ensure_initialized(app);
    let (snapshot, changed, cleanup) = {
        let mut state = lock_runtime();
        skip_version_locked(&mut state, version)
    };
    if changed {
        emit_snapshot(app, &snapshot);
    }
    if cleanup {
        spawn_cleanup_flush();
    }
    snapshot
}

fn clear_skipped_version_locked(state: &mut RuntimeState) -> (UpdaterSnapshot, bool) {
    let channel = state.core.selected_channel();
    let changed = clear_skipped_version_pref_locked(state, channel);
    (state.core.snapshot(), changed)
}

pub(crate) async fn clear_skipped_version(app: AppHandle) -> UpdaterSnapshot {
    ensure_initialized(&app);
    let (snapshot, changed) = {
        let mut state = lock_runtime();
        clear_skipped_version_locked(&mut state)
    };
    if changed {
        emit_snapshot(&app, &snapshot);
    }
    check_for_update_inner(app, CheckMode::Manual).await
}

fn set_auto_check_locked(state: &mut RuntimeState, enabled: bool) -> (UpdaterSnapshot, bool) {
    let pref_changed = state.update_preferences.auto_check_enabled != enabled;
    state.update_preferences.auto_check_enabled = enabled;
    if pref_changed {
        persist_update_preferences_locked(state);
    }
    let core_changed = state.core.set_auto_check_enabled(enabled);
    (state.core.snapshot(), pref_changed || core_changed)
}

pub(crate) fn set_auto_check(app: &AppHandle, enabled: bool) -> UpdaterSnapshot {
    ensure_initialized(app);
    let (snapshot, changed) = {
        let mut state = lock_runtime();
        set_auto_check_locked(&mut state, enabled)
    };
    if changed {
        emit_snapshot(app, &snapshot);
    }
    snapshot
}

pub(crate) async fn set_channel(app: &AppHandle, channel: &str) -> Result<UpdaterSnapshot, String> {
    ensure_initialized(app);
    match channel {
        "stable" => switch_to_stable(app),
        "beta" if desktop_channel_supported(UpdaterChannel::Beta) => switch_to_beta(app).await,
        _ => Err("INVALID_CHANNEL".to_string()),
    }
}

fn switch_to_stable_locked(state: &mut RuntimeState) -> (UpdaterSnapshot, bool) {
    let beta_involved = state.core.selected_channel() != UpdaterChannel::Stable
        || state.core.effective_channel() != UpdaterChannel::Stable
        || state.beta_binding.is_some()
        || state
            .core
            .ready_meta()
            .is_some_and(|meta| meta.channel == CacheChannel::Beta);
    persist_stable_preference_locked(state);
    let mut cleanup = false;
    if beta_involved {
        cancel_active_locked(state);
        state.pending_available = None;
        cleanup = cleanup_beta_binding_and_ready_locked(state);
        state.beta_binding = None;
        state.core.switch_to_stable();
    } else {
        let _ = state.core.clear_stale_beta_error_on_stable();
    }
    (state.core.snapshot(), cleanup)
}

fn switch_to_stable(app: &AppHandle) -> Result<UpdaterSnapshot, String> {
    let (snapshot, cleanup) = {
        let mut state = lock_runtime();
        let (snapshot, cleanup) = switch_to_stable_locked(&mut state);
        drop(state);
        emit_snapshot(app, &snapshot);
        (snapshot, cleanup)
    };
    if cleanup {
        spawn_cleanup_flush();
    }
    let handle = app.clone();
    let _ = tauri::async_runtime::spawn(async move {
        let _ = check_for_update_auto(handle).await;
    });
    Ok(snapshot)
}

async fn switch_to_beta(app: &AppHandle) -> Result<UpdaterSnapshot, String> {
    if super::current_update_disabled_reason().is_some() {
        let snapshot = {
            let mut state = lock_runtime();
            cancel_active_locked(&mut state);
            state.pending_available = None;
            let cleanup = cleanup_beta_binding_and_ready_locked(&mut state);
            state.beta_binding = None;
            clear_beta_preference_locked(&mut state);
            state.core.switch_to_beta_denied();
            let snapshot = state.core.snapshot();
            drop(state);
            emit_snapshot(app, &snapshot);
            (snapshot, cleanup)
        };
        if snapshot.1 {
            spawn_cleanup_flush();
        }
        return Ok(snapshot.0);
    }
    let cancel = Arc::new(AtomicBool::new(false));
    let (epochs_before, running_version) = {
        let state = lock_runtime();
        (state.core.epochs(), state.running_version.clone())
    };
    let outcome = fetch_eligibility_with_session(&running_version, &cancel).await;
    let mut cleanup = false;
    let mut gate_blocked = false;
    let snapshot = {
        let mut state = lock_runtime();
        if state.core.epochs() != epochs_before {
            return Ok(state.core.snapshot());
        }
        let success = match outcome {
            EligibilityFetchOutcome::Success(success) if success.eligible => success,
            EligibilityFetchOutcome::Gate(GateError::Blocked) => {
                gate_blocked = true;
                EligibilitySuccess {
                    eligible: false,
                    org_slug: String::new(),
                    default_channel: "stable".to_string(),
                    session: None,
                }
            }
            _ => EligibilitySuccess {
                eligible: false,
                org_slug: String::new(),
                default_channel: "stable".to_string(),
                session: None,
            },
        };
        let allowed_binding = if success.eligible {
            let target = super::get_update_target().to_string();
            success.session.as_ref().and_then(|session| {
                if !version::is_valid_target(&target) {
                    return None;
                }
                let scope = version::beta_scope(&success.org_slug, &session.user_id)?;
                let binding = BetaBinding {
                    base_url: session.base_url.trim_end_matches('/').to_string(),
                    user_id: session.user_id.clone(),
                    device_id: session.device_id.clone(),
                    org_slug: success.org_slug.clone(),
                    scope,
                    target,
                };
                binding_valid(&binding).then_some(binding)
            })
        } else {
            None
        };
        if let Some(binding) = allowed_binding {
            cancel_active_locked(&mut state);
            state.pending_available = None;
            if let Some(old_binding) = state.beta_binding.take() {
                if old_binding != binding {
                    schedule_scope_cleanup_locked(&mut state, &old_binding.scope, &old_binding.target);
                    cleanup = true;
                }
            }
            let preference = channel_preference_from_binding(&binding, CacheChannel::Beta);
            state.beta_binding = Some(binding);
            let _ = state.core.set_eligibility_result(
                true,
                Some(success.org_slug.clone()),
                Some(success.default_channel.clone()),
            );
            state.core.switch_to_beta_allowed();
            persist_channel_preference_locked(&mut state, preference);
        } else {
            if gate_blocked {
                let _ = state.core.apply_gate_lock();
            }
            cancel_active_locked(&mut state);
            state.pending_available = None;
            cleanup = cleanup_beta_binding_and_ready_locked(&mut state);
            state.beta_binding = None;
            clear_beta_preference_locked(&mut state);
            state.core.switch_to_beta_denied();
        }
        let snapshot = state.core.snapshot();
        drop(state);
        emit_snapshot(app, &snapshot);
        snapshot
    };
    if cleanup {
        spawn_cleanup_flush();
    }
    if snapshot.channel == UpdaterChannel::Beta && snapshot.error_code.is_none() {
        let handle = app.clone();
        let _ = tauri::async_runtime::spawn(async move {
            let _ = check_for_update_auto(handle).await;
        });
    }
    Ok(snapshot)
}

// ---------------------------------------------------------------------------
// Install preparation + platform install handoff
// ---------------------------------------------------------------------------

pub(super) enum InstallPrepOutcome {
    Started(PreparedInstall),
    Failed { snapshot: UpdaterSnapshot, message: String },
}

pub(super) struct PreparedInstall {
    pub(super) update: Update,
    pub(super) bytes: Vec<u8>,
    pub(super) version: String,
    ticket: OperationTicket,
    cancel: Arc<AtomicBool>,
    completed: bool,
}

impl PreparedInstall {
    fn new(update: Update, bytes: Vec<u8>, version: String, ticket: OperationTicket, cancel: Arc<AtomicBool>) -> Self {
        Self {
            update,
            bytes,
            version,
            ticket,
            cancel,
            completed: false,
        }
    }

    pub(super) fn mark_completed(&mut self) {
        if self.completed {
            return;
        }
        self.completed = true;
        let mut state = lock_runtime();
        clear_active_cancel_if_same(&mut state, &self.cancel);
    }

    pub(super) fn fail_with(&mut self, code: UpdaterErrorCode) {
        if self.completed {
            return;
        }
        self.completed = true;
        let mut state = lock_runtime();
        let mut snapshot = None;
        if state.core.is_current(&self.ticket) {
            let _ = state.core.apply_install_local_error(&self.ticket, code);
            clear_active_cancel_if_same(&mut state, &self.cancel);
            snapshot = Some(state.core.snapshot());
        }
        let app = state.app.clone();
        drop(state);
        if let (Some(app), Some(snapshot)) = (app, snapshot) {
            emit_snapshot(&app, &snapshot);
        }
        ulog_warn!("[updater] install aborted code={}", code.as_str());
    }

    fn mark_aborted(&mut self) {
        if self.completed {
            return;
        }
        self.completed = true;
        let mut state = lock_runtime();
        clear_active_cancel_if_same(&mut state, &self.cancel);
    }

    pub(super) fn ensure_still_installable(&mut self) -> Result<(), String> {
        if self.completed {
            return Err("UPDATE_CANCELLED".to_string());
        }
        if self.cancel.load(Ordering::SeqCst) {
            self.mark_aborted();
            return Err("UPDATE_CANCELLED".to_string());
        }
        let mut state = lock_runtime();
        if !state.core.is_current(&self.ticket) {
            self.completed = true;
            clear_active_cancel_if_same(&mut state, &self.cancel);
            return Err("UPDATE_CANCELLED".to_string());
        }
        if !egress_restriction::is_allowed() {
            let _ = state.core.apply_egress_blocked(&self.ticket);
            clear_active_cancel_if_same(&mut state, &self.cancel);
            let snapshot = state.core.snapshot();
            let app = state.app.clone();
            drop(state);
            if let Some(app) = app {
                emit_snapshot(&app, &snapshot);
            }
            self.completed = true;
            return Err("EGRESS_BLOCKED".to_string());
        }
        Ok(())
    }
}

impl Drop for PreparedInstall {
    fn drop(&mut self) {
        if !self.completed {
            self.fail_with(UpdaterErrorCode::ServerError);
        }
    }
}

async fn load_verified_active_async(
    updates_root: PathBuf,
    scope: String,
    target: String,
    pubkey: String,
) -> Result<Option<(CacheMeta, Vec<u8>)>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let verifier = |bytes: &[u8], signature: &str| {
            super::verify::verify_with_key(
                bytes,
                signature,
                &pubkey,
                "Desktop update",
            )
        };
        cache::load_verified_active(&updates_root, &scope, &target, &verifier)
    })
    .await
    .map_err(|_| "cache read task failed".to_string())?
}

fn finish_install_network_error(
    app: &AppHandle,
    ticket: &OperationTicket,
    cancel: &Arc<AtomicBool>,
    code: UpdaterErrorCode,
) -> UpdaterSnapshot {
    let normalized = if matches!(
        code,
        UpdaterErrorCode::Offline | UpdaterErrorCode::ServerError
    ) {
        code
    } else {
        UpdaterErrorCode::ServerError
    };
    let mut state = lock_runtime();
    if !state.core.is_current(ticket) {
        return state.core.snapshot();
    }
    let _ = state.core.apply_install_network_error(ticket, normalized);
    clear_active_cancel_if_same(&mut state, cancel);
    let snapshot = state.core.snapshot();
    drop(state);
    emit_snapshot(app, &snapshot);
    snapshot
}

fn finish_install_cache_failure(
    app: &AppHandle,
    ticket: &OperationTicket,
    cancel: &Arc<AtomicBool>,
    release_id: &str,
    code: UpdaterErrorCode,
    bump_generation: bool,
) -> UpdaterSnapshot {
    let mut state = lock_runtime();
    if !state.core.is_current(ticket) {
        return state.core.snapshot();
    }
    let _ = state
        .core
        .apply_install_cache_failure(release_id, code, bump_generation);
    clear_active_cancel_if_same(&mut state, cancel);
    let snapshot = state.core.snapshot();
    drop(state);
    emit_snapshot(app, &snapshot);
    snapshot
}

fn cleanup_beta_release_cache(root: &Path, scope: &str, target: &str, release_id: &str) {
    match cache::read_active(root, scope, target) {
        Ok(Some(active)) => {
            if active.release_id == release_id {
                let _ = cache::clear_active(root, scope, target);
            }
            let _ = cache::delete_release_dir(root, scope, target, release_id);
        }
        Ok(None) => {
            let _ = cache::delete_release_dir(root, scope, target, release_id);
        }
        Err(_) => {
            let _ = cache::clear_active(root, scope, target);
            let _ = cache::delete_release_dir(root, scope, target, release_id);
        }
    }
    cache::cleanup_temp_dirs(root, scope, target);
}

enum StableResolveOutcome {
    Update(Box<Update>),
    VersionMismatch,
    Network(UpdaterErrorCode),
    Gate(GateError),
    Cancelled,
}

async fn resolve_stable_update_for_install(
    app: &AppHandle,
    target: &str,
    meta: &CacheMeta,
    cancel: &Arc<AtomicBool>,
) -> StableResolveOutcome {
    let running_version = app.package_info().version.to_string();
    let endpoint = match resolve_stable_endpoint(app, target, &running_version) {
        Ok(endpoint) => endpoint,
        Err(()) => {
            ulog_warn!(
                "[updater] stable install endpoint resolve failed target={}",
                target
            );
            return StableResolveOutcome::Network(UpdaterErrorCode::ServerError);
        }
    };
    let mut last_code = UpdaterErrorCode::ServerError;
    for attempt in 1..=3u32 {
        if cancel.load(Ordering::SeqCst) {
            return StableResolveOutcome::Cancelled;
        }
        let fetch = fetch_public_manifest(&running_version, &endpoint, cancel).await;
        let resolved: Result<StableResolveOutcome, (UpdaterErrorCode, String)> = match fetch.outcome
        {
            PublicFetchOutcome::Gate(GateError::Cancelled) => {
                return StableResolveOutcome::Cancelled;
            }
            PublicFetchOutcome::Gate(error) => return StableResolveOutcome::Gate(error),
            PublicFetchOutcome::Network(code) => {
                Err((code, "public manifest network fetch failed".to_string()))
            }
            PublicFetchOutcome::HttpStatus(status) => Err((
                UpdaterErrorCode::ServerError,
                format!("public manifest HTTP {status}"),
            )),
            PublicFetchOutcome::Body => {
                let parsed = serde_json::from_slice::<serde_json::Value>(&fetch.body)
                    .map_err(|e| format!("manifest JSON invalid: {e}"))
                    .and_then(|raw| {
                        let decision =
                            evaluate_stable_manifest_value(&raw, target, &running_version)
                                .map_err(|e| format!("manifest schema invalid: {e}"))?;
                        Ok((raw, decision))
                    });
                match parsed {
                    Err(detail) => Err((
                        UpdaterErrorCode::ServerError,
                        sanitize_error_detail_for_log(&detail),
                    )),
                    Ok((_, ManifestDecision::NoUpdate { .. })) => {
                        Ok(StableResolveOutcome::VersionMismatch)
                    }
                    Ok((raw, ManifestDecision::Candidate(manifest))) => {
                        if manifest.version != meta.version || manifest.signature != meta.signature
                        {
                            Ok(StableResolveOutcome::VersionMismatch)
                        } else {
                            match build_plugin_update_from_manifest(
                                app,
                                target,
                                &raw,
                                STABLE_INSTALL_CHECK_TIMEOUT,
                            )
                            .await
                            {
                                Err(err) => Err((
                                    UpdaterErrorCode::ServerError,
                                    sanitize_error_detail_for_log(&err),
                                )),
                                Ok(mut update) => {
                                    if update.version != meta.version
                                        || update.signature != meta.signature
                                    {
                                        Ok(StableResolveOutcome::VersionMismatch)
                                    } else {
                                        update.headers.clear();
                                        Ok(StableResolveOutcome::Update(Box::new(update)))
                                    }
                                }
                            }
                        }
                    }
                }
            }
        };
        let (code, detail) = match resolved {
            Ok(outcome) => return outcome,
            Err(pair) => pair,
        };
        last_code = code;
        ulog_warn!(
            "[updater] stable install check attempt={}/3 code={} detail={}",
            attempt,
            last_code.as_str(),
            detail
        );
        if attempt < 3 {
            let sleep = tokio::time::sleep(Duration::from_secs(1));
            tokio::select! {
                biased;
                _ = wait_for_cancel(cancel) => return StableResolveOutcome::Cancelled,
                _ = sleep => {}
            }
        }
    }
    StableResolveOutcome::Network(last_code)
}

pub(super) async fn prepare_install(app: &AppHandle) -> InstallPrepOutcome {
    ensure_initialized(app);
    if let Some(reason) = super::current_update_disabled_reason() {
        return InstallPrepOutcome::Failed {
            snapshot: current_snapshot(),
            message: reason.to_string(),
        };
    }
    let branch = {
        let mut state = lock_runtime();
        if state.core.is_busy() {
            return InstallPrepOutcome::Failed {
                snapshot: state.core.snapshot(),
                message: "UPDATE_IN_PROGRESS".to_string(),
            };
        }
        if !stable_ready(&state) {
            return InstallPrepOutcome::Failed {
                snapshot: state.core.snapshot(),
                message: "NO_READY_UPDATE".to_string(),
            };
        }
        flush_pending_cleanup_locked(&mut state);
        if !egress_restriction::is_allowed() {
            let snapshot = state.core.snapshot();
            return InstallPrepOutcome::Failed {
                snapshot,
                message: "EGRESS_BLOCKED".to_string(),
            };
        }
        let target = super::get_update_target().to_string();
        let channel = state.core.effective_channel();
        if channel == UpdaterChannel::Stable {
            let Some(meta) = state.core.ready_meta().cloned() else {
                return InstallPrepOutcome::Failed {
                    snapshot: state.core.snapshot(),
                    message: "NO_READY_UPDATE".to_string(),
                };
            };
            if meta.channel != CacheChannel::Stable || meta.scope != "stable" || meta.target != target {
                if let Some(root) = state.updates_root.clone() {
                    let _ = cache::clear_scope_artifacts(&root, "stable", &target);
                }
                let _ = state.core.apply_install_cache_failure(
                    &meta.release_id,
                    UpdaterErrorCode::IntegrityError,
                    false,
                );
                let snapshot = state.core.snapshot();
                drop(state);
                emit_snapshot(app, &snapshot);
                return InstallPrepOutcome::Failed {
                    snapshot,
                    message: "INTEGRITY_ERROR".to_string(),
                };
            }
            let Some(ticket) = state.core.begin_stable_install() else {
                return InstallPrepOutcome::Failed {
                    snapshot: state.core.snapshot(),
                    message: "NO_READY_UPDATE".to_string(),
                };
            };
            let cancel = Arc::new(AtomicBool::new(false));
            state.active_cancel = Some(cancel.clone());
            let snapshot = state.core.snapshot();
            let root = state.updates_root.clone();
            drop(state);
            emit_snapshot(app, &snapshot);
            InstallBranch::Stable {
                ticket,
                cancel,
                meta,
                root,
                target,
            }
        } else {
            let eligible_ok = state.core.selected_channel() == UpdaterChannel::Beta
                && state.core.eligible() == Some(true);
            let binding = state.beta_binding.clone().filter(binding_valid);
            let meta = state.core.ready_meta().cloned();
            let valid_candidate = eligible_ok
                && binding.is_some()
                && meta.as_ref().is_some_and(|meta| {
                    meta.channel == CacheChannel::Beta
                        && meta.target == target
                        && binding
                            .as_ref()
                            .is_some_and(|binding| meta.scope == binding.scope && meta.generation >= 1)
                });
            let (Some(binding), Some(meta)) = (binding, meta) else {
                cancel_active_locked(&mut state);
                let cleanup = cleanup_beta_binding_and_ready_locked(&mut state);
                state.beta_binding = None;
                let _ = state.core.apply_explicit_loss(UpdaterErrorCode::BetaNotEligible);
                let snapshot = state.core.snapshot();
                drop(state);
                emit_snapshot(app, &snapshot);
                if cleanup {
                    spawn_cleanup_flush();
                }
                return InstallPrepOutcome::Failed {
                    snapshot,
                    message: "BETA_NOT_ELIGIBLE".to_string(),
                };
            };
            if !valid_candidate {
                cancel_active_locked(&mut state);
                let cleanup = cleanup_beta_binding_and_ready_locked(&mut state);
                state.beta_binding = None;
                let _ = state.core.apply_explicit_loss(UpdaterErrorCode::BetaNotEligible);
                let snapshot = state.core.snapshot();
                drop(state);
                emit_snapshot(app, &snapshot);
                if cleanup {
                    spawn_cleanup_flush();
                }
                return InstallPrepOutcome::Failed {
                    snapshot,
                    message: "BETA_NOT_ELIGIBLE".to_string(),
                };
            }
            let ticket = state.core.start_authorize_operation();
            if !state.core.begin_authorize(&ticket) {
                return InstallPrepOutcome::Failed {
                    snapshot: state.core.snapshot(),
                    message: "NO_READY_UPDATE".to_string(),
                };
            }
            let cancel = Arc::new(AtomicBool::new(false));
            state.active_cancel = Some(cancel.clone());
            let snapshot = state.core.snapshot();
            let root = state.updates_root.clone();
            drop(state);
            emit_snapshot(app, &snapshot);
            InstallBranch::Beta {
                ticket,
                cancel,
                meta,
                binding,
                root,
                target,
            }
        }
    };

    match branch {
        InstallBranch::Stable {
            ticket,
            cancel,
            meta,
            root,
            target,
        } => {
            prepare_stable_install(app, ticket, cancel, meta, root, target).await
        }
        InstallBranch::Beta {
            ticket,
            cancel,
            meta,
            binding,
            root,
            target,
        } => {
            prepare_beta_install(app, ticket, cancel, meta, binding, root, target).await
        }
    }
}

enum InstallBranch {
    Stable {
        ticket: OperationTicket,
        cancel: Arc<AtomicBool>,
        meta: CacheMeta,
        root: Option<PathBuf>,
        target: String,
    },
    Beta {
        ticket: OperationTicket,
        cancel: Arc<AtomicBool>,
        meta: CacheMeta,
        binding: BetaBinding,
        root: Option<PathBuf>,
        target: String,
    },
}

async fn prepare_stable_install(
    app: &AppHandle,
    ticket: OperationTicket,
    cancel: Arc<AtomicBool>,
    meta: CacheMeta,
    root: Option<PathBuf>,
    target: String,
) -> InstallPrepOutcome {
    let Some(pubkey) = updater_pubkey(app) else {
        ulog_warn!("[updater] stable install aborted: missing updater pubkey");
        let snapshot = finish_install_network_error(app, &ticket, &cancel, UpdaterErrorCode::ServerError);
        return InstallPrepOutcome::Failed {
            snapshot,
            message: "SERVER_ERROR".to_string(),
        };
    };
    let Some(root) = root else {
        ulog_warn!("[updater] stable install aborted: updates root uninitialized");
        let snapshot = finish_install_network_error(app, &ticket, &cancel, UpdaterErrorCode::ServerError);
        return InstallPrepOutcome::Failed {
            snapshot,
            message: "SERVER_ERROR".to_string(),
        };
    };
    let loaded = load_verified_active_async(
        root.clone(),
        "stable".to_string(),
        target.clone(),
        pubkey,
    )
    .await;
    let bytes = match loaded {
        Ok(Some((disk_meta, bytes))) if disk_meta == meta => bytes,
        other => {
            let reason = match other {
                Ok(Some(_)) => "active cache metadata diverged from Ready snapshot".to_string(),
                Ok(None) => "active cache missing on disk".to_string(),
                Err(err) => sanitize_error_detail_for_log(&err),
            };
            ulog_warn!(
                "[updater] stable install cache verification failed release_id={} detail={}",
                meta.release_id,
                reason
            );
            let _ = cache::clear_scope_artifacts(&root, "stable", &target);
            let snapshot = finish_install_cache_failure(
                app,
                &ticket,
                &cancel,
                &meta.release_id,
                UpdaterErrorCode::IntegrityError,
                false,
            );
            return InstallPrepOutcome::Failed {
                snapshot,
                message: "INTEGRITY_ERROR".to_string(),
            };
        }
    };
    match resolve_stable_update_for_install(app, &target, &meta, &cancel).await {
        StableResolveOutcome::Update(update) => {
            let mut update = *update;
            update.headers.clear();
            InstallPrepOutcome::Started(
                PreparedInstall::new(update, bytes, meta.version, ticket, cancel),
            )
        }
        StableResolveOutcome::VersionMismatch => {
            let _ = cache::clear_scope_artifacts(&root, "stable", &target);
            let snapshot = finish_install_cache_failure(
                app,
                &ticket,
                &cancel,
                &meta.release_id,
                UpdaterErrorCode::VersionMismatch,
                false,
            );
            InstallPrepOutcome::Failed {
                snapshot,
                message: "VERSION_MISMATCH".to_string(),
            }
        }
        StableResolveOutcome::Network(code) => {
            let snapshot = finish_install_network_error(app, &ticket, &cancel, code);
            InstallPrepOutcome::Failed {
                snapshot,
                message: code.as_str().to_string(),
            }
        }
        StableResolveOutcome::Gate(GateError::Blocked) => {
            let snapshot = apply_egress_current(app, &ticket, &cancel)
                .unwrap_or_else(current_snapshot);
            InstallPrepOutcome::Failed {
                snapshot,
                message: "EGRESS_BLOCKED".to_string(),
            }
        }
        StableResolveOutcome::Gate(GateError::Cancelled) | StableResolveOutcome::Cancelled => {
            InstallPrepOutcome::Failed {
                snapshot: current_snapshot(),
                message: "UPDATE_CANCELLED".to_string(),
            }
        }
    }
}

async fn prepare_beta_install(
    app: &AppHandle,
    ticket: OperationTicket,
    cancel: Arc<AtomicBool>,
    mut meta: CacheMeta,
    binding: BetaBinding,
    root: Option<PathBuf>,
    target: String,
) -> InstallPrepOutcome {
    let Some(pubkey) = updater_pubkey(app) else {
        ulog_warn!("[updater] beta install aborted: missing updater pubkey");
        let snapshot = finish_install_network_error(app, &ticket, &cancel, UpdaterErrorCode::ServerError);
        return InstallPrepOutcome::Failed {
            snapshot,
            message: "SERVER_ERROR".to_string(),
        };
    };
    let Some(root) = root else {
        ulog_warn!("[updater] beta install aborted: updates root uninitialized");
        let snapshot = finish_install_cache_failure(
            app,
            &ticket,
            &cancel,
            &meta.release_id,
            UpdaterErrorCode::IntegrityError,
            false,
        );
        return InstallPrepOutcome::Failed {
            snapshot,
            message: "INTEGRITY_ERROR".to_string(),
        };
    };
    let loaded = load_verified_active_async(
        root.clone(),
        binding.scope.clone(),
        target.clone(),
        pubkey.clone(),
    )
    .await;
    // Pre-authorize sanity check: never call the Hub for corrupt cache bytes.
    match loaded {
        Ok(Some((disk_meta, _bytes))) if disk_meta == meta => {}
        other => {
            let reason = match other {
                Ok(Some(_)) => "active cache metadata diverged from Ready snapshot".to_string(),
                Ok(None) => "active cache missing on disk".to_string(),
                Err(err) => sanitize_error_detail_for_log(&err),
            };
            ulog_warn!(
                "[updater] beta pre-authorize cache verification failed release_id={} detail={}",
                meta.release_id,
                reason
            );
            cleanup_beta_release_cache(&root, &binding.scope, &target, &meta.release_id);
            let snapshot = finish_install_cache_failure(
                app,
                &ticket,
                &cancel,
                &meta.release_id,
                UpdaterErrorCode::IntegrityError,
                false,
            );
            return InstallPrepOutcome::Failed {
                snapshot,
                message: "INTEGRITY_ERROR".to_string(),
            };
        }
    }

    let running_version = {
        let state = lock_runtime();
        state.running_version.clone()
    };

    let session = match fetch_hub_session(&cancel).await {
        SessionResult::Session(session) => {
            if !session_matches_binding(&session, &binding) {
                let snapshot = commit_explicit_loss(
                    app,
                    Some(&ticket),
                    Some(&cancel),
                    UpdaterErrorCode::Unauthorized,
                );
                return InstallPrepOutcome::Failed {
                    snapshot,
                    message: "UNAUTHORIZED".to_string(),
                };
            }
            session
        }
        SessionResult::Error(outcome) => {
            match outcome {
                SessionOutcome::SignedOut => {
                    let snapshot = commit_explicit_loss(
                        app,
                        Some(&ticket),
                        Some(&cancel),
                        UpdaterErrorCode::Unauthorized,
                    );
                    return InstallPrepOutcome::Failed {
                        snapshot,
                        message: "UNAUTHORIZED".to_string(),
                    };
                }
                SessionOutcome::Offline => {
                    let snapshot = finish_install_network_error(
                        app,
                        &ticket,
                        &cancel,
                        UpdaterErrorCode::Offline,
                    );
                    return InstallPrepOutcome::Failed {
                        snapshot,
                        message: "OFFLINE".to_string(),
                    };
                }
                SessionOutcome::ServerError => {
                    let snapshot = finish_install_network_error(
                        app,
                        &ticket,
                        &cancel,
                        UpdaterErrorCode::ServerError,
                    );
                    return InstallPrepOutcome::Failed {
                        snapshot,
                        message: "SERVER_ERROR".to_string(),
                    };
                }
                SessionOutcome::Gate(GateError::Blocked) => {
                    let snapshot = apply_egress_current(app, &ticket, &cancel)
                        .unwrap_or_else(current_snapshot);
                    return InstallPrepOutcome::Failed {
                        snapshot,
                        message: "EGRESS_BLOCKED".to_string(),
                    };
                }
                SessionOutcome::Gate(GateError::Cancelled) => {
                    return InstallPrepOutcome::Failed {
                        snapshot: current_snapshot(),
                        message: "UPDATE_CANCELLED".to_string(),
                    };
                }
            }
        }
    };

    let body = match build_authorize_install_body(
        &meta.release_id,
        &target,
        &meta.version,
        &meta.sha256,
    ) {
        Ok(body) => body,
        Err(_) => {
            cleanup_beta_release_cache(&root, &binding.scope, &target, &meta.release_id);
            let snapshot = finish_install_cache_failure(
                app,
                &ticket,
                &cancel,
                &meta.release_id,
                UpdaterErrorCode::IntegrityError,
                false,
            );
            return InstallPrepOutcome::Failed {
                snapshot,
                message: "INTEGRITY_ERROR".to_string(),
            };
        }
    };
    let authorize = hub_signed_request(
        &session,
        Method::POST,
        AUTHORIZE_INSTALL_PATH,
        body.as_bytes(),
        PopPurpose::AuthorizeInstall,
        &running_version,
        &cancel,
    )
    .await;
    match authorize.outcome {
        HubHttpOutcome::Gate(GateError::Blocked) => {
            let snapshot = apply_egress_current(app, &ticket, &cancel)
                .unwrap_or_else(current_snapshot);
            return InstallPrepOutcome::Failed {
                snapshot,
                message: "EGRESS_BLOCKED".to_string(),
            };
        }
        HubHttpOutcome::Gate(GateError::Cancelled) => {
            return InstallPrepOutcome::Failed {
                snapshot: current_snapshot(),
                message: "UPDATE_CANCELLED".to_string(),
            };
        }
        HubHttpOutcome::SignedOut => {
            let snapshot = commit_explicit_loss(
                app,
                Some(&ticket),
                Some(&cancel),
                UpdaterErrorCode::Unauthorized,
            );
            return InstallPrepOutcome::Failed {
                snapshot,
                message: "UNAUTHORIZED".to_string(),
            };
        }
        HubHttpOutcome::Offline => {
            let snapshot = finish_install_network_error(
                app,
                &ticket,
                &cancel,
                UpdaterErrorCode::Offline,
            );
            return InstallPrepOutcome::Failed {
                snapshot,
                message: "OFFLINE".to_string(),
            };
        }
        HubHttpOutcome::ServerError => {
            let snapshot = finish_install_network_error(
                app,
                &ticket,
                &cancel,
                UpdaterErrorCode::ServerError,
            );
            return InstallPrepOutcome::Failed {
                snapshot,
                message: "SERVER_ERROR".to_string(),
            };
        }
        HubHttpOutcome::Response { status } => match status {
            200 => {
                let Ok(parsed) = serde_json::from_slice::<AuthorizeInstallResponse>(&authorize.body) else {
                    cleanup_beta_release_cache(&root, &binding.scope, &target, &meta.release_id);
                    let snapshot = finish_install_cache_failure(
                        app,
                        &ticket,
                        &cancel,
                        &meta.release_id,
                        UpdaterErrorCode::IntegrityError,
                        false,
                    );
                    return InstallPrepOutcome::Failed {
                        snapshot,
                        message: "INTEGRITY_ERROR".to_string(),
                    };
                };
                let valid = parsed.authorized
                    && parsed.release_id == meta.release_id
                    && parsed.version == meta.version
                    && parsed.generation >= meta.generation;
                if !valid {
                    cleanup_beta_release_cache(&root, &binding.scope, &target, &meta.release_id);
                    let snapshot = finish_install_cache_failure(
                        app,
                        &ticket,
                        &cancel,
                        &meta.release_id,
                        UpdaterErrorCode::IntegrityError,
                        false,
                    );
                    return InstallPrepOutcome::Failed {
                        snapshot,
                        message: "INTEGRITY_ERROR".to_string(),
                    };
                }
                let persist_result = {
                    let mut state = lock_runtime();
                    if !state.core.is_current(&ticket) {
                        drop(state);
                        return InstallPrepOutcome::Failed {
                            snapshot: current_snapshot(),
                            message: "UPDATE_CANCELLED".to_string(),
                        };
                    }
                    if !egress_restriction::is_allowed() {
                        drop(state);
                        let snapshot = apply_egress_current(app, &ticket, &cancel)
                            .unwrap_or_else(current_snapshot);
                        return InstallPrepOutcome::Failed {
                            snapshot,
                            message: "EGRESS_BLOCKED".to_string(),
                        };
                    }
                    match cache::update_active_generation(
                        &root,
                        &binding.scope,
                        &target,
                        &meta.release_id,
                        parsed.generation,
                    ) {
                        Ok(updated_meta) => {
                            match state
                                .core
                                .apply_authorized_generation(&ticket, &meta.release_id, parsed.generation)
                            {
                                Ok(true) => {
                                    let snapshot = state.core.snapshot();
                                    drop(state);
                                    emit_snapshot(app, &snapshot);
                                    Ok(updated_meta)
                                }
                                Ok(false) => Err("stale".to_string()),
                                Err(_) => Err("invalid".to_string()),
                            }
                        }
                        Err(_) => Err("invalid".to_string()),
                    }
                };
                match persist_result {
                    Ok(updated_meta) => {
                        meta = updated_meta;
                    }
                    Err(reason) => {
                        if reason != "stale" {
                            cleanup_beta_release_cache(&root, &binding.scope, &target, &meta.release_id);
                            let snapshot = finish_install_cache_failure(
                                app,
                                &ticket,
                                &cancel,
                                &meta.release_id,
                                UpdaterErrorCode::IntegrityError,
                                false,
                            );
                            return InstallPrepOutcome::Failed {
                                snapshot,
                                message: "INTEGRITY_ERROR".to_string(),
                            };
                        }
                        return InstallPrepOutcome::Failed {
                            snapshot: current_snapshot(),
                            message: "UPDATE_CANCELLED".to_string(),
                        };
                    }
                }
            }
            410 => {
                cleanup_beta_release_cache(&root, &binding.scope, &target, &meta.release_id);
                let snapshot = finish_install_cache_failure(
                    app,
                    &ticket,
                    &cancel,
                    &meta.release_id,
                    UpdaterErrorCode::Revoked,
                    true,
                );
                return InstallPrepOutcome::Failed {
                    snapshot,
                    message: "REVOKED".to_string(),
                };
            }
            409 => {
                cleanup_beta_release_cache(&root, &binding.scope, &target, &meta.release_id);
                let snapshot = finish_install_cache_failure(
                    app,
                    &ticket,
                    &cancel,
                    &meta.release_id,
                    UpdaterErrorCode::IntegrityError,
                    false,
                );
                return InstallPrepOutcome::Failed {
                    snapshot,
                    message: "INTEGRITY_ERROR".to_string(),
                };
            }
            404 => {
                cleanup_beta_release_cache(&root, &binding.scope, &target, &meta.release_id);
                let snapshot = finish_install_cache_failure(
                    app,
                    &ticket,
                    &cancel,
                    &meta.release_id,
                    UpdaterErrorCode::ServerError,
                    false,
                );
                return InstallPrepOutcome::Failed {
                    snapshot,
                    message: "SERVER_ERROR".to_string(),
                };
            }
            401 => {
                let snapshot = commit_explicit_loss(
                    app,
                    Some(&ticket),
                    Some(&cancel),
                    UpdaterErrorCode::Unauthorized,
                );
                return InstallPrepOutcome::Failed {
                    snapshot,
                    message: "UNAUTHORIZED".to_string(),
                };
            }
            403 => {
                let snapshot = commit_explicit_loss(
                    app,
                    Some(&ticket),
                    Some(&cancel),
                    UpdaterErrorCode::BetaNotEligible,
                );
                return InstallPrepOutcome::Failed {
                    snapshot,
                    message: "BETA_NOT_ELIGIBLE".to_string(),
                };
            }
            _ => {
                let snapshot = finish_install_network_error(
                    app,
                    &ticket,
                    &cancel,
                    UpdaterErrorCode::ServerError,
                );
                return InstallPrepOutcome::Failed {
                    snapshot,
                    message: "SERVER_ERROR".to_string(),
                };
            }
        },
    }

    // `authorize-install` returned 200 and the authorized generation is
    // persisted. Re-verify the active cache bytes/SHA-256/Minisign, then build
    // the plugin Update from a loopback manifest synthesized from the verified
    // metadata (normalized Base64 signature). No second `beta/latest` request:
    // a PROMOTED (204) candidate or an advanced beta head must not break an
    // already authorized install.
    let reloaded = load_verified_active_async(
        root.clone(),
        binding.scope.clone(),
        target.clone(),
        pubkey,
    )
    .await;
    let bytes = match reloaded {
        Ok(Some((disk_meta, bytes))) if disk_meta == meta => bytes,
        other => {
            let reason = match other {
                Ok(Some(_)) => "post-authorize cache metadata diverged".to_string(),
                Ok(None) => "post-authorize active cache missing on disk".to_string(),
                Err(err) => sanitize_error_detail_for_log(&err),
            };
            ulog_warn!(
                "[updater] beta post-authorize cache verification failed release_id={} detail={}",
                meta.release_id,
                reason
            );
            cleanup_beta_release_cache(&root, &binding.scope, &target, &meta.release_id);
            let snapshot = finish_install_cache_failure(
                app,
                &ticket,
                &cancel,
                &meta.release_id,
                UpdaterErrorCode::IntegrityError,
                false,
            );
            return InstallPrepOutcome::Failed {
                snapshot,
                message: "INTEGRITY_ERROR".to_string(),
            };
        }
    };
    let raw = match build_beta_install_manifest(&meta, &target) {
        Ok(raw) => raw,
        Err(err) => {
            ulog_warn!(
                "[updater] beta install manifest synthesis failed release_id={} detail={}",
                meta.release_id,
                sanitize_error_detail_for_log(&err)
            );
            cleanup_beta_release_cache(&root, &binding.scope, &target, &meta.release_id);
            let snapshot = finish_install_cache_failure(
                app,
                &ticket,
                &cancel,
                &meta.release_id,
                UpdaterErrorCode::IntegrityError,
                false,
            );
            return InstallPrepOutcome::Failed {
                snapshot,
                message: "INTEGRITY_ERROR".to_string(),
            };
        }
    };
    let restored = match build_plugin_update_from_manifest(
        app,
        &target,
        &raw,
        STABLE_INSTALL_CHECK_TIMEOUT,
    )
    .await
    {
        Ok(update) => update,
        Err(err) => {
            ulog_warn!(
                "[updater] beta install plugin update build failed release_id={} detail={}",
                meta.release_id,
                sanitize_error_detail_for_log(&err)
            );
            let snapshot = finish_install_network_error(
                app,
                &ticket,
                &cancel,
                UpdaterErrorCode::ServerError,
            );
            return InstallPrepOutcome::Failed {
                snapshot,
                message: "SERVER_ERROR".to_string(),
            };
        }
    };
    if restored.version != meta.version || restored.signature != meta.signature {
        cleanup_beta_release_cache(&root, &binding.scope, &target, &meta.release_id);
        let snapshot = finish_install_cache_failure(
            app,
            &ticket,
            &cancel,
            &meta.release_id,
            UpdaterErrorCode::IntegrityError,
            false,
        );
        return InstallPrepOutcome::Failed {
            snapshot,
            message: "INTEGRITY_ERROR".to_string(),
        };
    }
    let mut update = restored;
    update.headers.clear();
    let final_snapshot = {
        let mut state = lock_runtime();
        if !state.core.is_current(&ticket) {
            return InstallPrepOutcome::Failed {
                snapshot: state.core.snapshot(),
                message: "UPDATE_CANCELLED".to_string(),
            };
        }
        if state.beta_binding.as_ref() != Some(&binding) {
            return InstallPrepOutcome::Failed {
                snapshot: state.core.snapshot(),
                message: "UPDATE_CANCELLED".to_string(),
            };
        }
        if !egress_restriction::is_allowed() {
            drop(state);
            let snapshot = apply_egress_current(app, &ticket, &cancel)
                .unwrap_or_else(current_snapshot);
            return InstallPrepOutcome::Failed {
                snapshot,
                message: "EGRESS_BLOCKED".to_string(),
            };
        }
        if !state.core.begin_installing(&ticket) {
            return InstallPrepOutcome::Failed {
                snapshot: state.core.snapshot(),
                message: "UPDATE_CANCELLED".to_string(),
            };
        }
        let snapshot = state.core.snapshot();
        drop(state);
        emit_snapshot(app, &snapshot);
        snapshot
    };
    let _ = final_snapshot;
    InstallPrepOutcome::Started(
        PreparedInstall::new(update, bytes, meta.version, ticket, cancel),
    )
}

// ---------------------------------------------------------------------------
// Connectivity diagnostic (sanitized)
// ---------------------------------------------------------------------------

pub(crate) async fn diagnose_connectivity(app: &AppHandle) -> Result<String, String> {
    ensure_initialized(app);
    if let Some(reason) = super::current_update_disabled_reason() {
        return Err(reason.to_string());
    }
    let (running_version, target, channel, binding) = {
        let state = lock_runtime();
        (
            state.running_version.clone(),
            super::get_update_target().to_string(),
            state.core.effective_channel(),
            state.beta_binding.clone().filter(binding_valid),
        )
    };
    if !desktop_channel_supported(channel) {
        return Err("INVALID_CHANNEL".to_string());
    }
    if !version::is_valid_target(&target) {
        return Err("UNSUPPORTED_TARGET".to_string());
    }
    let cancel = Arc::new(AtomicBool::new(false));
    if channel == UpdaterChannel::Beta {
        let binding = binding.ok_or_else(|| "BETA_NOT_ELIGIBLE".to_string())?;
        let session = match fetch_hub_session(&cancel).await {
            SessionResult::Session(session) => session,
            SessionResult::Error(SessionOutcome::SignedOut) => {
                return Err("UNAUTHORIZED".to_string());
            }
            SessionResult::Error(SessionOutcome::Offline) => return Err("OFFLINE".to_string()),
            SessionResult::Error(SessionOutcome::ServerError) => {
                return Err("SERVER_ERROR".to_string());
            }
            SessionResult::Error(SessionOutcome::Gate(_)) => {
                return Err("EGRESS_BLOCKED".to_string());
            }
        };
        if !session_matches_binding(&session, &binding) {
            return Err("UNAUTHORIZED".to_string());
        }
        let path = format!(
            "/v1/desktop-updates/beta/latest/{target}?current_version={running_version}"
        );
        let raw_url = format!("{}{}", session.base_url, path);
        let sanitized = sanitize_url_for_diag(&raw_url);
        let result = hub_signed_request(
            &session,
            Method::GET,
            &path,
            b"",
            PopPurpose::BetaCheck,
            &running_version,
            &cancel,
        )
        .await;
        let outcome = match result.outcome {
            HubHttpOutcome::Response { status } => status,
            HubHttpOutcome::Gate(_) => return Err("EGRESS_BLOCKED".to_string()),
            HubHttpOutcome::SignedOut => return Err("UNAUTHORIZED".to_string()),
            HubHttpOutcome::Offline => return Err("OFFLINE".to_string()),
            HubHttpOutcome::ServerError => return Err("SERVER_ERROR".to_string()),
        };
        let validation = if outcome == 200 {
            match serde_json::from_slice::<serde_json::Value>(&result.body) {
                Ok(raw) => match evaluate_beta_manifest_value(&raw, &target, &running_version) {
                    Ok(ManifestDecision::Candidate(_)) => "manifest valid".to_string(),
                    Ok(ManifestDecision::NoUpdate { .. }) => "no update".to_string(),
                    Err(_) => "invalid beta manifest".to_string(),
                },
                Err(_) => "invalid JSON".to_string(),
            }
        } else if outcome == 204 {
            "no update".to_string()
        } else {
            let code = extract_hub_error_code(&result.body)
                .map(|value| sanitize_error_code(&value))
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| "-".to_string());
            format!("error={code}")
        };
        let report = format!(
            "=== Update Connectivity Test ===\nURL: {}\nTarget: {}\nChannel: beta\nStatus: {}\nValidation: {}",
            sanitized, target, outcome, validation
        );
        ulog_info!("[updater] connectivity {} status={}", sanitized, outcome);
        return Ok(report);
    }

    let endpoint = resolve_stable_endpoint(app, &target, &running_version)
        .map_err(|_| "INVALID_ENDPOINT".to_string())?;
    let sanitized = sanitize_url_for_diag(&endpoint);
    let fetch = fetch_public_manifest(&running_version, &endpoint, &cancel).await;
    let (status, validation) = match fetch.outcome {
        PublicFetchOutcome::Body => {
            let validation = match serde_json::from_slice::<serde_json::Value>(&fetch.body) {
                Ok(raw) => match evaluate_stable_manifest_value(&raw, &target, &running_version) {
                    Ok(ManifestDecision::Candidate(_)) => "manifest valid".to_string(),
                    Ok(ManifestDecision::NoUpdate { .. }) => "no update".to_string(),
                    Err(_) => "invalid stable manifest".to_string(),
                },
                Err(_) => "invalid JSON".to_string(),
            };
            (200u16, validation)
        }
        PublicFetchOutcome::HttpStatus(status) => (status, "non-200 response".to_string()),
        PublicFetchOutcome::Network(code) => {
            return Err(if code == UpdaterErrorCode::Offline {
                "OFFLINE".to_string()
            } else {
                "SERVER_ERROR".to_string()
            });
        }
        PublicFetchOutcome::Gate(GateError::Blocked) => {
            return Err("EGRESS_BLOCKED".to_string());
        }
        PublicFetchOutcome::Gate(GateError::Cancelled) => {
            return Err("CANCELLED".to_string());
        }
    };
    let report = format!(
        "=== Update Connectivity Test ===\nURL: {}\nTarget: {}\nChannel: stable\nStatus: {}\nValidation: {}",
        sanitized, target, status, validation
    );
    ulog_info!("[updater] connectivity {} status={}", sanitized, status);
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID_SHA: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const VALID_SIG_HEX: &str =
        "1111111111111111111111111111111111111111111111111111111111111111";

    fn presign_url(date: &str, expires: &str, expires_at: &str) -> String {
        let _ = expires_at;
        format!(
            "https://abc123.r2.cloudflarestorage.com/private-bucket/updates/beta/pkg.exe?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIA123%2F{}%2Fauto%2Fs3%2Faws4_request&X-Amz-Date={}&X-Amz-Expires={}&X-Amz-SignedHeaders=host&X-Amz-Signature={}",
            &date[..8],
            date,
            expires,
            VALID_SIG_HEX
        )
    }

    fn manifest_json() -> serde_json::Value {
        let date = "20261214T120000Z";
        let signing = NaiveDateTime::parse_from_str(date, "%Y%m%dT%H%M%SZ")
            .unwrap()
            .and_utc();
        let expires_at = (signing + chrono::Duration::seconds(300))
            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        let url = presign_url(date, "300", &expires_at);
        serde_json::json!({
            "version": "0.8.16",
            "notes": "beta notes",
            "pub_date": "2026-12-14T12:00:00Z",
            "platforms": {
                "windows-x86_64": {
                    "url": url,
                    "signature": base64::engine::general_purpose::STANDARD.encode(
                        "untrusted comment: test\nRWTEST\ntrusted comment: file\nRWTEST2\n"
                    )
                }
            },
            "release_id": "rel_01j9z3k4m5n6p7q8r9s0t1u2v3",
            "channel": "beta",
            "sha256": VALID_SHA,
            "size_bytes": 1024,
            "generation": 2,
            "expires_at": expires_at,
        })
    }

    #[test]
    fn presigned_r2_url_validation_accepts_contract_shape_and_rejects_tampering() {
        let date = "20261214T120000Z";
        let signing = NaiveDateTime::parse_from_str(date, "%Y%m%dT%H%M%SZ")
            .unwrap()
            .and_utc();
        let expires_at = (signing + chrono::Duration::seconds(300))
            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        let valid = presign_url(date, "300", &expires_at);
        assert!(validate_presigned_r2_url(&valid, &expires_at).is_ok());

        // X-Amz-Expires must remain strictly 300 even when expires_at matches.
        let long_at = (signing + chrono::Duration::seconds(600))
            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        let wrong_window = presign_url(date, "600", &long_at);
        assert!(validate_presigned_r2_url(&wrong_window, &long_at).is_err());
        // expires_at allows up to 2s cross-second skew around signing + 300s.
        for skew in [-2i64, 2] {
            let ok_at = (signing + chrono::Duration::seconds(300 + skew))
                .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
            assert!(
                validate_presigned_r2_url(&valid, &ok_at).is_ok(),
                "skew {skew} must be accepted"
            );
        }
        for skew in [-3i64, 3] {
            let bad_at = (signing + chrono::Duration::seconds(300 + skew))
                .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
            assert!(
                validate_presigned_r2_url(&valid, &bad_at).is_err(),
                "skew {skew} must be rejected"
            );
        }
        // Credential segment order is <date>/auto/s3/aws4_request.
        let swapped = valid.replace("20261214%2Fauto%2Fs3", "20261214%2Fs3%2Fauto");
        assert!(validate_presigned_r2_url(&swapped, &expires_at).is_err());
        // Missing required query parameter.
        let missing = valid
            .replace("&X-Amz-SignedHeaders=host", "")
            .replace("&X-Amz-Signature=", "&X-Amz-Other=");
        assert!(validate_presigned_r2_url(&missing, &expires_at).is_err());
        // Extra query parameter.
        let extra = format!("{valid}&X-Amz-Extra=1");
        assert!(validate_presigned_r2_url(&extra, &expires_at).is_err());
        // Duplicate query parameter.
        let duplicate = format!("{valid}&X-Amz-Expires=300");
        assert!(validate_presigned_r2_url(&duplicate, &expires_at).is_err());
        // Non-R2 host.
        let wrong_host = valid.replace("abc123.r2.cloudflarestorage.com", "evil.example.com");
        assert!(validate_presigned_r2_url(&wrong_host, &expires_at).is_err());
        // Wrong path (single segment / traversal).
        let bad_path = valid.replace("/private-bucket/updates/beta/pkg.exe", "/private-bucket/../x");
        assert!(validate_presigned_r2_url(&bad_path, &expires_at).is_err());
        // Uppercase signature is not 64 lowercase hex.
        let upper_sig = valid.replace(VALID_SIG_HEX, &"A".repeat(64));
        assert!(validate_presigned_r2_url(&upper_sig, &expires_at).is_err());
        // Userinfo / fragment rejected.
        let fragment = format!("{valid}#frag");
        assert!(validate_presigned_r2_url(&fragment, &expires_at).is_err());
        // Credential date must match X-Amz-Date.
        let wrong_cred_date = valid.replace("20261214%2Fauto", "20261213%2Fauto");
        assert!(validate_presigned_r2_url(&wrong_cred_date, &expires_at).is_err());
    }

    #[test]
    fn beta_manifest_evaluation_enforces_all_contract_fields() {
        let raw = manifest_json();
        let candidate = evaluate_beta_manifest_value(&raw, "windows-x86_64", "0.8.14").unwrap();
        match candidate {
            ManifestDecision::Candidate(manifest) => {
                assert_eq!(manifest.version, "0.8.16");
                assert_eq!(manifest.generation, 2);
                assert_eq!(manifest.size_bytes, 1024);
            }
            _ => panic!("expected candidate"),
        }
        // Same or older version is a validated no-update with head version recorded.
        let same = evaluate_beta_manifest_value(&raw, "windows-x86_64", "0.8.16").unwrap();
        assert_eq!(
            same,
            ManifestDecision::NoUpdate {
                head_version: Some("0.8.16".to_string())
            }
        );
        let older = evaluate_beta_manifest_value(&raw, "windows-x86_64", "0.9.0").unwrap();
        assert_eq!(
            older,
            ManifestDecision::NoUpdate {
                head_version: Some("0.8.16".to_string())
            }
        );

        for mutate in [
            |value: &mut serde_json::Value| {
                value["channel"] = serde_json::json!("stable");
            },
            |value: &mut serde_json::Value| {
                value["version"] = serde_json::json!("v0.8.16");
            },
            |value: &mut serde_json::Value| {
                value["release_id"] = serde_json::json!("rel_bad");
            },
            |value: &mut serde_json::Value| {
                value["sha256"] = serde_json::json!("ABC");
            },
            |value: &mut serde_json::Value| {
                value["size_bytes"] = serde_json::json!(0);
            },
            |value: &mut serde_json::Value| {
                value["generation"] = serde_json::json!(0);
            },
            |value: &mut serde_json::Value| {
                value["pub_date"] = serde_json::json!("not-a-date");
            },
            |value: &mut serde_json::Value| {
                value["platforms"]["darwin-aarch64"] = value["platforms"]["windows-x86_64"].clone();
            },
            |value: &mut serde_json::Value| {
                value["platforms"]["windows-x86_64"]["signature"] = serde_json::json!("other");
            },
            |value: &mut serde_json::Value| {
                value.as_object_mut().unwrap().remove("notes");
            },
        ] {
            let mut tampered = raw.clone();
            mutate(&mut tampered);
            assert!(
                evaluate_beta_manifest_value(&tampered, "windows-x86_64", "0.8.14").is_err()
            );
        }
        // Wrong target requested.
        assert!(evaluate_beta_manifest_value(&raw, "darwin-aarch64", "0.8.14").is_err());
        // Presigned URL with extended expiry is rejected inside evaluation too.
        let mut tampered = raw.clone();
        let url = tampered["platforms"]["windows-x86_64"]["url"]
            .as_str()
            .unwrap()
            .replace("X-Amz-Expires=300", "X-Amz-Expires=600");
        tampered["platforms"]["windows-x86_64"]["url"] = serde_json::json!(url);
        assert!(evaluate_beta_manifest_value(&tampered, "windows-x86_64", "0.8.14").is_err());
    }

    #[test]
    fn beta_manifest_normalizes_raw_minisign_signature_for_plugin_restore() {
        let raw_sig = "untrusted comment: test\nRWTEST\ntrusted comment: file\nRWTEST2\n";
        let base64_sig = base64::engine::general_purpose::STANDARD.encode(raw_sig);
        assert_eq!(normalize_beta_signature(raw_sig).as_deref(), Some(base64_sig.as_str()));
        assert_eq!(
            normalize_beta_signature(&base64_sig).as_deref(),
            Some(base64_sig.as_str())
        );
        // Both wire forms evaluate to the same plugin-compatible base64 signature.
        let mut raw = manifest_json();
        raw["platforms"]["windows-x86_64"]["signature"] = serde_json::json!(raw_sig);
        let ManifestDecision::Candidate(from_raw) =
            evaluate_beta_manifest_value(&raw, "windows-x86_64", "0.8.14").unwrap()
        else {
            panic!("expected candidate");
        };
        let ManifestDecision::Candidate(from_base64) =
            evaluate_beta_manifest_value(&manifest_json(), "windows-x86_64", "0.8.14").unwrap()
        else {
            panic!("expected candidate");
        };
        assert_eq!(from_raw.signature, from_base64.signature);
        assert_eq!(from_raw.signature, base64_sig);
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(&from_raw.signature)
            .unwrap();
        assert_eq!(String::from_utf8(decoded).unwrap(), raw_sig);
        // Malformed base64 or non-minisign text is still rejected.
        assert!(normalize_beta_signature("not-base64-with space").is_none());
        assert!(normalize_beta_signature("").is_none());
        assert!(normalize_beta_signature(&base64::engine::general_purpose::STANDARD.encode("hello")).is_none());
    }

    #[test]
    fn stable_manifest_evaluation_never_downgrades() {
        let raw = serde_json::json!({
            "version": "0.8.16",
            "platforms": {
                "windows-x86_64": {
                    "url": "https://download.agenteamhub.com/releases/AgenTeam_0.8.16.exe",
                    "signature": "sig"
                }
            }
        });
        match evaluate_stable_manifest_value(&raw, "windows-x86_64", "0.8.14").unwrap() {
            ManifestDecision::Candidate(manifest) => assert_eq!(manifest.version, "0.8.16"),
            _ => panic!("expected candidate"),
        }
        assert_eq!(
            evaluate_stable_manifest_value(&raw, "windows-x86_64", "0.8.16").unwrap(),
            ManifestDecision::NoUpdate {
                head_version: Some("0.8.16".to_string())
            }
        );
        assert_eq!(
            evaluate_stable_manifest_value(&raw, "windows-x86_64", "0.8.17").unwrap(),
            ManifestDecision::NoUpdate {
                head_version: Some("0.8.16".to_string())
            }
        );
        assert!(evaluate_stable_manifest_value(&raw, "darwin-aarch64", "0.8.14").is_err());
        let mut bad_url = raw.clone();
        bad_url["platforms"]["windows-x86_64"]["url"] = serde_json::json!("http://example.com/x");
        assert!(evaluate_stable_manifest_value(&bad_url, "windows-x86_64", "0.8.14").is_err());
    }

    #[test]
    fn authorize_install_body_matches_contract_v2_exactly() {
        let body = build_authorize_install_body(
            "rel_01j9z3k4m5n6p7q8r9s0t1u2v3",
            "windows-x86_64",
            "0.8.16",
            VALID_SHA,
        )
        .unwrap();
        assert_eq!(
            body,
            r#"{"release_id":"rel_01j9z3k4m5n6p7q8r9s0t1u2v3","target":"windows-x86_64","version":"0.8.16","sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}"#
        );
        assert_eq!(body.len(), 168);
        assert_eq!(
            pop::body_sha256_hex(body.as_bytes()),
            "ff01053e2353fcf491adf9e6f3a51fca2d5977c7893530d74dc636f7c6815080"
        );
        assert!(build_authorize_install_body("rel_bad", "windows-x86_64", "0.8.16", VALID_SHA).is_err());
        assert!(build_authorize_install_body(
            "rel_01j9z3k4m5n6p7q8r9s0t1u2v3",
            "windows-x86_64",
            "0.8.16",
            "ABC"
        )
        .is_err());
    }

    #[test]
    fn error_body_and_diagnostic_url_helpers_are_sanitized() {
        let code = extract_hub_error_code(br#"{"error":"RELEASE_REVOKED","message":"x"}"#);
        assert_eq!(code.as_deref(), Some("RELEASE_REVOKED"));
        assert_eq!(extract_hub_error_code(b"not-json"), None);
        let sanitized = sanitize_url_for_diag(
            "https://user:secret@api.agenteamhub.com/v1/desktop-updates/beta/latest/windows-x86_64?current_version=0.8.14&X-Amz-Signature=abc",
        );
        assert_eq!(
            sanitized,
            "https://api.agenteamhub.com/v1/desktop-updates/beta/latest/windows-x86_64"
        );
        assert!(!sanitized.contains("secret"));
        assert!(!sanitized.contains('?'));
        assert_eq!(sanitize_url_for_diag("not a url"), "<invalid-url>");
        assert_eq!(sanitize_error_code("RELEASE_REVOKED!bad"), "RELEASE_REVOKEDbad");
    }

    fn mock_updater_app() -> tauri::App<tauri::test::MockRuntime> {
        let mut ctx = tauri::test::mock_context(tauri::test::noop_assets());
        let tauri_conf: serde_json::Value =
            serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        let updater_cfg = tauri_conf["plugins"]["updater"].clone();
        assert_ne!(
            updater_cfg
                .get("dangerousInsecureTransportProtocol")
                .and_then(|v| v.as_bool()),
            Some(true),
            "production tauri.conf.json must NEVER enable dangerousInsecureTransportProtocol"
        );
        let macos_conf: serde_json::Value =
            serde_json::from_str(include_str!("../../tauri.macos.conf.json")).unwrap();
        assert_ne!(
            macos_conf["plugins"]["updater"]
                .get("dangerousInsecureTransportProtocol")
                .and_then(|v| v.as_bool()),
            Some(true),
            "production tauri.macos.conf.json must NEVER enable dangerousInsecureTransportProtocol"
        );
        ctx.config_mut()
            .plugins
            .0
            .insert("updater".to_string(), updater_cfg);
        tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(ctx)
            .unwrap()
    }

    #[tokio::test]
    async fn loopback_manifest_server_serves_exact_json_body_once() {
        let body = br#"{"version":"0.8.18","platforms":{"windows-x86_64":{"url":"https://example.invalid/a.zip","signature":"sig"}}}"#;
        let server = start_loopback_manifest_server(body.to_vec()).unwrap();
        assert!(server.url.starts_with("https://127.0.0.1:"));
        assert!(server.url.ends_with("/manifest.json"));

        // An unpinned client that does not trust our ephemeral CA must reject the connection.
        let unpinned = crate::local_http::builder()
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap();
        assert!(
            unpinned.get(&server.url).send().await.is_err(),
            "unpinned client must reject ephemeral loopback CA"
        );

        // A client pinned exclusively to the ephemeral CA reads the exact JSON cleanly.
        let root_cert = reqwest::Certificate::from_der(&server.ca_cert_der).unwrap();
        let pinned = crate::local_http::builder()
            .timeout(Duration::from_secs(3))
            .tls_certs_only([root_cert])
            .build()
            .unwrap();
        let res = pinned.get(&server.url).send().await.unwrap();
        assert_eq!(res.status(), reqwest::StatusCode::OK);
        let served = res.bytes().await.unwrap();
        assert_eq!(served.as_ref(), body);
        drop(server);
    }

    #[tokio::test]
    async fn release_mode_rejects_plain_http_and_accepts_ephemeral_https_manifest_build() {
        let app = mock_updater_app();

        // Prove the exact Release-only bug class: plain http://127.0.0.1 is
        // rejected with Error::InsecureTransportProtocol when not(debug_assertions).
        let plain_http = reqwest::Url::parse("http://127.0.0.1:1/manifest.json").unwrap();
        let plain_result = app.handle().updater_builder().endpoints(vec![plain_http]);
        #[cfg(not(debug_assertions))]
        assert!(
            matches!(
                plain_result,
                Err(tauri_plugin_updater::Error::InsecureTransportProtocol)
            ),
            "Release build must reject plain http:// loopback endpoints with InsecureTransportProtocol"
        );
        #[cfg(debug_assertions)]
        assert!(
            plain_result.is_ok(),
            "Debug build allows plain http:// endpoints (which is why --release CI gate is mandatory)"
        );

        // 1. Stable manifest path succeeds through the exact production function.
        let raw_sig = "untrusted comment: test\nRWTEST\ntrusted comment: file\nRWTEST2\n";
        let base64_sig = base64::engine::general_purpose::STANDARD.encode(raw_sig);
        let stable_raw = serde_json::json!({
            "version": "0.8.19",
            "notes": "",
            "pub_date": "2026-12-16T05:00:00Z",
            "platforms": {
                "windows-x86_64": {
                    "url": "https://download.agenteamhub.com/releases/v0.8.19/AgenTeam_0.8.19_x64-setup.exe",
                    "signature": base64_sig
                }
            }
        });
        let stable_update = build_plugin_update_from_manifest(
            app.handle(),
            "windows-x86_64",
            &stable_raw,
            Duration::from_secs(10),
        )
        .await
        .expect("stable loopback HTTPS manifest build must succeed in both debug and release");
        assert_eq!(stable_update.version, "0.8.19");
        assert_eq!(stable_update.signature, base64_sig);
        assert!(stable_update.headers.is_empty());

        // 2. Beta synthesized manifest path succeeds through the exact production function.
        let darwin_binding = beta_binding_for("darwin-aarch64");
        let darwin_meta = beta_cache_meta(&darwin_binding);
        let beta_raw = build_beta_install_manifest(&darwin_meta, "darwin-aarch64").unwrap();
        let beta_update = build_plugin_update_from_manifest(
            app.handle(),
            "darwin-aarch64",
            &beta_raw,
            Duration::from_secs(10),
        )
        .await
        .expect("beta loopback HTTPS manifest build must succeed in both debug and release");
        assert_eq!(beta_update.version, darwin_meta.version);
        assert_eq!(beta_update.signature, darwin_meta.signature);
        assert!(beta_update.headers.is_empty());
    }

    #[test]
    fn sanitize_error_detail_for_log_redacts_query_and_bearer() {
        let leaked = "check failed on https://r2.example/pkg.exe?X-Amz-Signature=deadbeef&X-Amz-Credential=ak#frag_secret\nAuthorization: Bearer   secret_token_123  and  bearer\tsecond_secret_456  done";
        let sanitized = sanitize_error_detail_for_log(leaked);
        assert!(!sanitized.contains("deadbeef"));
        assert!(!sanitized.contains("frag_secret"));
        assert!(!sanitized.contains("secret_token_123"));
        assert!(!sanitized.contains("second_secret_456"));
        assert!(!sanitized.contains('\n'));
        assert!(!sanitized.contains('\t'));
        assert!(sanitized.contains("?<redacted>#<redacted>"));
        assert!(sanitized.contains("Bearer <redacted>"));
        assert!(sanitized.contains("bearer <redacted>"));
        assert!(sanitized.len() <= MAX_LOG_DETAIL_BYTES);

        // Userinfo + fragment without query.
        let with_userinfo = "fetch https://alice:super_secret_pw@hub.example/path#access_token=tok999 failed";
        let sanitized_userinfo = sanitize_error_detail_for_log(with_userinfo);
        assert!(!sanitized_userinfo.contains("alice"));
        assert!(!sanitized_userinfo.contains("super_secret_pw"));
        assert!(!sanitized_userinfo.contains("tok999"));
        assert_eq!(
            sanitized_userinfo,
            "fetch https://<redacted>@hub.example/path#<redacted> failed"
        );

        // Over-long multi-byte UTF-8 input is truncated strictly within MAX_LOG_DETAIL_BYTES.
        let long_utf8 = format!(
            "错误🔐{} https://u:p@host/x?sig=secret#frag Bearer tok",
            "中".repeat(120)
        );
        let truncated = sanitize_error_detail_for_log(&long_utf8);
        assert!(truncated.len() <= MAX_LOG_DETAIL_BYTES);
        assert!(truncated.ends_with("..."));
        assert!(!truncated.contains("secret"));
        assert!(!truncated.contains("frag"));
        assert!(!truncated.contains("tok"));

        assert_eq!(
            sanitize_error_detail_for_log("  InsecureTransportProtocol \r\n "),
            "InsecureTransportProtocol"
        );
    }

    #[test]
    fn loopback_manifest_server_drop_exits_promptly_when_unused() {
        let server = start_loopback_manifest_server(b"{}".to_vec()).unwrap();
        let started = Instant::now();
        drop(server);
        assert!(
            started.elapsed() < Duration::from_millis(500),
            "unused loopback server Drop must exit promptly without waiting for deadline"
        );
    }

    #[tokio::test]
    async fn loopback_manifest_server_rejects_incomplete_request_and_drop_interrupts_stalled_connection() {
        use std::io::{Read, Write};

        let body = br#"{"version":"0.8.19","platforms":{"windows-x86_64":{"url":"https://example.invalid/a.exe","signature":"sig"}}}"#;

        // 1. Partial HTTP header followed by EOF must NEVER receive HTTP 200.
        let server = start_loopback_manifest_server_with_budget(
            body.to_vec(),
            Duration::from_millis(400),
        )
        .unwrap();
        let mut roots = rustls::RootCertStore::empty();
        roots
            .add(rustls::pki_types::CertificateDer::from(
                server.ca_cert_der.clone(),
            ))
            .unwrap();
        let client_config = Arc::new(
            rustls::ClientConfig::builder_with_provider(Arc::new(
                rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth(),
        );
        let server_name =
            rustls::pki_types::ServerName::try_from("127.0.0.1".to_string()).unwrap();
        let partial_tcp = std::net::TcpStream::connect(server.addr).unwrap();
        let _ = partial_tcp.set_read_timeout(Some(Duration::from_secs(2)));
        let _ = partial_tcp.set_write_timeout(Some(Duration::from_secs(2)));
        let partial_conn =
            rustls::ClientConnection::new(Arc::clone(&client_config), server_name).unwrap();
        let mut partial_tls = rustls::StreamOwned::new(partial_conn, partial_tcp);
        partial_tls
            .write_all(b"GET /manifest.json HTTP/1.1\r\nHost: 127.0.0.1")
            .unwrap();
        partial_tls.flush().unwrap();
        let _ = partial_tls.sock.shutdown(std::net::Shutdown::Write);
        let mut partial_response = Vec::new();
        let _ = partial_tls.read_to_end(&mut partial_response);
        assert!(
            partial_response.is_empty()
                && !String::from_utf8_lossy(&partial_response).contains("200 OK"),
            "incomplete request header must never receive HTTP 200"
        );

        // 2. Stalled connection hitting the 400ms absolute deadline gets closed without HTTP 200,
        // and the server remains healthy for a subsequent valid pinned HTTPS request.
        let mut stalled_tcp = std::net::TcpStream::connect(server.addr).unwrap();
        let _ = stalled_tcp.set_read_timeout(Some(Duration::from_secs(2)));
        let mut stalled_buf = Vec::new();
        let _ = stalled_tcp.read_to_end(&mut stalled_buf);
        assert!(
            stalled_buf.is_empty(),
            "stalled connection past deadline must never receive HTTP 200"
        );

        let root_cert = reqwest::Certificate::from_der(&server.ca_cert_der).unwrap();
        let pinned = crate::local_http::builder()
            .timeout(Duration::from_secs(3))
            .tls_certs_only([root_cert])
            .build()
            .unwrap();
        let res = pinned.get(&server.url).send().await.unwrap();
        assert_eq!(res.status(), reqwest::StatusCode::OK);
        assert_eq!(res.bytes().await.unwrap().as_ref(), body);
        drop(server);

        // 3. Dropping the server while an active connection is stalled on the full 3s budget
        // must interrupt the blocked socket and finish well below the 3s timeout.
        let server_long = start_loopback_manifest_server(body.to_vec()).unwrap();
        let held_tcp = std::net::TcpStream::connect(server_long.addr).unwrap();
        tokio::time::sleep(Duration::from_millis(60)).await;
        let drop_started = Instant::now();
        drop(server_long);
        let drop_elapsed = drop_started.elapsed();
        drop(held_tcp);
        assert!(
            drop_elapsed < Duration::from_secs(1),
            "Drop must interrupt active stalled socket promptly (took {drop_elapsed:?})"
        );
    }

    #[test]
    fn eligibility_response_serializes_camel_case_and_install_ready_started() {
        let response = EligibilityResponse {
            eligible: true,
            org_slug: "agenteam-dev".to_string(),
            default_channel: "beta".to_string(),
        };
        let value = serde_json::to_value(&response).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "eligible": true,
                "orgSlug": "agenteam-dev",
                "defaultChannel": "beta"
            })
        );
        let ready = serde_json::to_value(InstallReadyResponse { started: true }).unwrap();
        assert_eq!(ready, serde_json::json!({ "started": true }));
    }

    #[test]
    fn stable_template_meta_roundtrips_cache_validation() {
        let manifest = StableManifest {
            version: "0.8.16".to_string(),
            notes: None,
            url: "https://download.agenteamhub.com/releases/AgenTeam.exe".to_string(),
            signature: "sig".to_string(),
        };
        let meta = stable_template_meta(&manifest, "windows-x86_64", "2026-12-14T12:00:00Z".to_string());
        assert!(meta.validate().is_ok());
        assert_eq!(meta.generation, 0);
        assert_eq!(meta.scope, "stable");
        assert!(meta.release_id.starts_with("rel_stable"));
        assert!(!meta.release_id.starts_with("rel_stable_"));
    }

    fn valid_beta_scope() -> String {
        version::beta_scope("agenteam-dev", "user_123").unwrap()
    }

    fn beta_preference(channel: CacheChannel) -> ChannelPreference {
        ChannelPreference {
            official_origin: hub_account::OFFICIAL_HUB_URL.to_string(),
            user_id: "user_123".to_string(),
            device_id: "device-abc-123".to_string(),
            org_slug: "agenteam-dev".to_string(),
            scope: valid_beta_scope(),
            selected_channel: channel,
        }
    }

    fn signed_in_identity() -> AccountKey {
        AccountKey {
            signed_in: true,
            base_url: Some(hub_account::OFFICIAL_HUB_URL.to_string()),
            user_id: Some("user_123".to_string()),
            device_id: Some("device-abc-123".to_string()),
        }
    }

    fn beta_binding_for(target: &str) -> BetaBinding {
        BetaBinding {
            base_url: hub_account::OFFICIAL_HUB_URL.to_string(),
            user_id: "user_123".to_string(),
            device_id: "device-abc-123".to_string(),
            org_slug: "agenteam-dev".to_string(),
            scope: valid_beta_scope(),
            target: target.to_string(),
        }
    }

    fn beta_cache_meta(binding: &BetaBinding) -> CacheMeta {
        let base64_sig = base64::engine::general_purpose::STANDARD.encode(
            "untrusted comment: test\nRWTEST\ntrusted comment: file\nRWTEST2\n",
        );
        CacheMeta {
            schema_version: cache::CACHE_SCHEMA_VERSION,
            channel: CacheChannel::Beta,
            target: binding.target.clone(),
            scope: binding.scope.clone(),
            release_id: "rel_01j9z3k4m5n6p7q8r9s0t1u2v3".to_string(),
            version: "0.8.16".to_string(),
            sha256: VALID_SHA.to_string(),
            size_bytes: 1024,
            signature: base64_sig,
            generation: 2,
            downloaded_at: "2026-12-14T12:00:00Z".to_string(),
        }
    }

    fn write_fake_beta_release(root: &Path, scope: &str, target: &str) -> PathBuf {
        let dir = cache::v2_root(root)
            .join(scope)
            .join(target)
            .join("rel_01j9z3k4m5n6p7q8r9s0t1u2v3");
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("package.bin");
        std::fs::write(&file, b"verified-bytes").unwrap();
        file
    }

    fn runtime_with_beta_ready(root: &Path) -> (RuntimeState, CacheMeta, BetaBinding, PathBuf) {
        let target = "windows-x86_64".to_string();
        let binding = beta_binding_for(&target);
        let meta = beta_cache_meta(&binding);
        let mut state = RuntimeState::new();
        state.updates_root = Some(root.to_path_buf());
        state.running_version = "0.8.14".to_string();
        state.core = CoordinatorCore::new("0.8.14");
        state.core.restore_beta_preference("agenteam-dev".to_string());
        state.beta_binding = Some(binding.clone());
        assert!(state.core.restore_ready_from_cache(meta.clone()));
        cache::write_active_atomic(root, &binding.scope, &target, &meta).unwrap();
        let preference = beta_preference(CacheChannel::Beta);
        cache::write_channel_preference_atomic(root, &preference).unwrap();
        state.channel_preference = Some(preference);
        let release_file = write_fake_beta_release(root, &binding.scope, &target);
        (state, meta, binding, release_file)
    }

    #[test]
    fn beta_install_manifest_uses_verified_normalized_base64_signature_and_platform_extension() {
        let raw_sig = "untrusted comment: test\nRWTEST\ntrusted comment: file\nRWTEST2\n";
        let base64_sig = base64::engine::general_purpose::STANDARD.encode(raw_sig);
        let target = "windows-x86_64";
        let binding = beta_binding_for(target);
        let meta = beta_cache_meta(&binding);
        assert_eq!(meta.signature, base64_sig);
        let raw = build_beta_install_manifest(&meta, target).unwrap();
        assert_eq!(raw["version"], serde_json::json!("0.8.16"));
        assert_eq!(raw["notes"], serde_json::json!(""));
        assert_eq!(raw["pub_date"], serde_json::json!("2026-12-14T12:00:00Z"));
        assert_eq!(raw.as_object().unwrap().len(), 4);
        let platforms = raw["platforms"].as_object().unwrap();
        assert_eq!(platforms.len(), 1);
        let artifact = &platforms[target];
        assert_eq!(artifact["signature"], serde_json::json!(base64_sig));
        assert_ne!(artifact["signature"], serde_json::json!(raw_sig));
        let url = artifact["url"].as_str().unwrap();
        assert!(url.starts_with("https://updates.invalid/"));
        assert!(url.ends_with(".exe"));
        assert!(reqwest::Url::parse(url).is_ok());

        let darwin_binding = beta_binding_for("darwin-aarch64");
        let darwin_meta = beta_cache_meta(&darwin_binding);
        let raw_darwin = build_beta_install_manifest(&darwin_meta, "darwin-aarch64").unwrap();
        let darwin_url = raw_darwin["platforms"]["darwin-aarch64"]["url"]
            .as_str()
            .unwrap();
        assert!(darwin_url.ends_with(".app.tar.gz"));

        // A raw non-normalized signature must be rejected rather than failing the
        // later restored.signature != meta.signature check.
        let mut raw_meta = meta.clone();
        raw_meta.signature = raw_sig.to_string();
        assert!(build_beta_install_manifest(&raw_meta, target).is_err());
        let mut stable_meta = meta.clone();
        stable_meta.channel = CacheChannel::Stable;
        assert!(build_beta_install_manifest(&stable_meta, target).is_err());
        assert!(build_beta_install_manifest(&meta, "darwin-aarch64").is_err());
    }

    #[test]
    fn prepare_beta_install_has_no_second_beta_latest_request() {
        let source = include_str!("coordinator.rs");
        let start = source.find("async fn prepare_beta_install(").unwrap();
        let tail = &source[start..];
        let end = tail
            .find("\n// Connectivity diagnostic")
            .unwrap_or(tail.len());
        let body = &tail[..end];
        assert!(body.contains("build_beta_install_manifest"));
        assert!(body.contains("load_verified_active_async"));
        assert!(!body.contains("perform_beta_latest("));
        assert_eq!(body.matches("fetch_hub_session(").count(), 1);
    }

    #[tokio::test]
    async fn egress_locked_rejection_returns_blocked_without_hanging() {
        let cancel = Arc::new(AtomicBool::new(false));
        let rx = egress_restriction::subscribe_access();
        let started = Instant::now();
        let result = race_admission(
            &cancel,
            async { Err("egress_restriction_locked".to_string()) },
            rx,
        )
        .await;
        let err = match result {
            Err(error) => error,
            Ok(_) => panic!("locked admission must be rejected"),
        };
        assert_eq!(err, GateError::Blocked);
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[tokio::test]
    async fn egress_admission_race_honors_cancel_while_pending() {
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_setter = cancel.clone();
        let rx = egress_restriction::subscribe_access();
        let started = Instant::now();
        let result = tokio::select! {
            result = race_admission(
                &cancel,
                std::future::pending::<Result<Option<std::net::IpAddr>, String>>(),
                rx,
            ) => result,
            _ = async move {
                tokio::time::sleep(Duration::from_millis(60)).await;
                cancel_setter.store(true, Ordering::SeqCst);
                std::future::pending::<()>().await;
            } => unreachable!("cancel trigger must never complete"),
        };
        let err = match result {
            Err(error) => error,
            Ok(_) => panic!("cancelled admission must not succeed"),
        };
        assert_eq!(err, GateError::Cancelled);
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[tokio::test]
    async fn admit_gate_pre_cancelled_returns_cancelled() {
        let cancel = Arc::new(AtomicBool::new(true));
        let result = admit_gate(&cancel).await;
        let err = match result {
            Err(error) => error,
            Ok(_) => panic!("pre-cancelled gate must not succeed"),
        };
        assert_eq!(err, GateError::Cancelled);
    }

    #[test]
    fn eligibility_transient_error_preserves_beta_subscription_binding_and_cache() {
        let temp = tempfile::tempdir().unwrap();
        let (mut state, meta, binding, release_file) = runtime_with_beta_ready(temp.path());
        let mut emit = None;
        commit_eligibility_transient_locked(&mut state, &mut emit);
        assert!(emit.is_none());
        assert_eq!(state.core.default_channel(), "stable");
        assert_eq!(state.core.eligible(), Some(true));
        assert_eq!(state.core.selected_channel(), UpdaterChannel::Beta);
        assert_eq!(state.core.effective_channel(), UpdaterChannel::Beta);
        let response = eligibility_response_from_core(&state.core);
        assert!(response.eligible);
        assert_eq!(response.default_channel, "stable");
        assert_eq!(state.beta_binding.as_ref(), Some(&binding));
        assert_eq!(state.core.ready_meta(), Some(&meta));
        assert_eq!(
            state.channel_preference,
            Some(beta_preference(CacheChannel::Beta))
        );
        assert!(state.pending_cleanup.is_empty());
        assert!(release_file.exists());
        assert!(cache::channel_preference_path(temp.path()).exists());
        assert!(cache::active_path(temp.path(), &binding.scope, &binding.target)
            .unwrap()
            .exists());
    }

    #[test]
    fn eligibility_transient_error_on_unqueried_none_sets_false_without_disk_wipe() {
        let temp = tempfile::tempdir().unwrap();
        let target = "windows-x86_64".to_string();
        let binding = beta_binding_for(&target);
        let release_file = write_fake_beta_release(temp.path(), &binding.scope, &target);
        let mut state = RuntimeState::new();
        state.updates_root = Some(temp.path().to_path_buf());
        state.running_version = "0.8.14".to_string();
        state.core = CoordinatorCore::new("0.8.14");
        let mut emit = None;
        commit_eligibility_transient_locked(&mut state, &mut emit);
        assert!(emit.is_some());
        assert_eq!(state.core.eligible(), Some(false));
        assert_eq!(state.core.selected_channel(), UpdaterChannel::Stable);
        assert!(state.beta_binding.is_none());
        assert!(state.pending_cleanup.is_empty());
        assert!(release_file.exists());
    }

    #[test]
    fn eligibility_signed_out_cleans_beta_and_falls_back_to_stable() {
        let temp = tempfile::tempdir().unwrap();
        let (mut state, _meta, _binding, release_file) = runtime_with_beta_ready(temp.path());
        let mut emit = None;
        let cleanup = commit_eligibility_signed_out_locked(&mut state, &mut emit);
        assert!(cleanup);
        assert!(emit.is_some());
        assert_eq!(state.core.eligible(), Some(false));
        assert_eq!(state.core.selected_channel(), UpdaterChannel::Stable);
        assert_eq!(state.core.effective_channel(), UpdaterChannel::Stable);
        assert!(state.beta_binding.is_none());
        assert!(state.core.ready_meta().is_none());
        assert!(state.channel_preference.is_none());
        assert_eq!(cache::read_channel_preference(temp.path()).unwrap(), None);
        flush_pending_cleanup_locked(&mut state);
        assert!(!release_file.exists());
    }

    #[test]
    fn channel_preference_uses_atomic_strict_six_field_schema() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        assert_eq!(cache::read_channel_preference(root).unwrap(), None);
        let beta = beta_preference(CacheChannel::Beta);
        cache::write_channel_preference_atomic(root, &beta).unwrap();
        assert_eq!(cache::read_channel_preference(root).unwrap(), Some(beta.clone()));
        let raw = std::fs::read_to_string(cache::channel_preference_path(root)).unwrap();
        let value: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let keys: std::collections::BTreeSet<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        let expected: std::collections::BTreeSet<&str> = [
            "official_origin",
            "user_id",
            "device_id",
            "org_slug",
            "scope",
            "selected_channel",
        ]
        .into_iter()
        .collect();
        assert_eq!(keys, expected);
        let mut extra = value.clone();
        extra
            .as_object_mut()
            .unwrap()
            .insert("extra".to_string(), serde_json::json!(1));
        assert!(
            cache::parse_channel_preference_bytes(&serde_json::to_vec(&extra).unwrap()).is_err()
        );
        let mut missing = value.clone();
        missing.as_object_mut().unwrap().remove("scope");
        assert!(
            cache::parse_channel_preference_bytes(&serde_json::to_vec(&missing).unwrap()).is_err()
        );
        let mut wrong_origin = beta.clone();
        wrong_origin.official_origin = "https://evil.example".to_string();
        assert!(cache::write_channel_preference_atomic(root, &wrong_origin).is_err());
        assert_eq!(cache::read_channel_preference(root).unwrap(), Some(beta));
        let stable = beta_preference(CacheChannel::Stable);
        cache::write_channel_preference_atomic(root, &stable).unwrap();
        assert_eq!(cache::read_channel_preference(root).unwrap(), Some(stable));
        assert!(cache::clear_channel_preference(root).unwrap());
        assert_eq!(cache::read_channel_preference(root).unwrap(), None);
        let leftovers: Vec<String> = std::fs::read_dir(cache::v2_root(root))
            .map(|entries| {
                entries
                    .flatten()
                    .map(|entry| entry.file_name().to_string_lossy().to_string())
                    .filter(|name| name.contains(".tmp-"))
                    .collect()
            })
            .unwrap_or_default();
        assert!(leftovers.is_empty());
    }

    #[test]
    fn stable_desktop_ignores_matching_beta_preference_on_both_targets() {
        let identity = signed_in_identity();
        for target in ["windows-x86_64", "darwin-aarch64"] {
            let preference = beta_preference(CacheChannel::Beta);
            assert!(matches!(
                resolve_startup_channel(Some(preference), Some(&identity), target),
                StartupChannelPlan { preference: None, clear_preference: true }
            ));
        }
    }

    #[test]
    fn cold_desktop_discards_beta_skip_without_resetting_stable_preferences() {
        let root = tempfile::tempdir().unwrap();
        let mut state = RuntimeState::new();
        state.updates_root = Some(root.path().into());
        state.update_preferences.auto_check_enabled = false;
        state.update_preferences.skipped_stable_version = Some("0.8.20".into());
        state.update_preferences.skipped_beta_version = Some("0.8.99-beta.1".into());
        persist_update_preferences_locked(&mut state);
        load_and_prune_update_preferences_locked(&mut state, "0.8.19");
        let prefs = cache::read_update_preferences(root.path()).unwrap().unwrap();
        assert!(!prefs.auto_check_enabled);
        assert_eq!(prefs.skipped_stable_version.as_deref(), Some("0.8.20"));
        assert!(prefs.skipped_beta_version.is_none());
    }

    #[test]
    fn startup_preference_requires_matching_signed_in_official_identity() {
        let target = "windows-x86_64";
        let identity = signed_in_identity();
        let beta = beta_preference(CacheChannel::Beta);
        assert!(matches!(
            resolve_startup_channel(Some(beta.clone()), Some(&identity), target),
            StartupChannelPlan { preference: None, clear_preference: true }
        ));
        let mismatches = [
            None,
            Some(AccountKey {
                signed_in: false,
                ..identity.clone()
            }),
            Some(AccountKey {
                user_id: Some("other_user".to_string()),
                ..identity.clone()
            }),
            Some(AccountKey {
                device_id: Some("other-device".to_string()),
                ..identity.clone()
            }),
            Some(AccountKey {
                base_url: Some("https://evil.example".to_string()),
                ..identity.clone()
            }),
        ];
        for case in mismatches {
            let plan = resolve_startup_channel(Some(beta.clone()), case.as_ref(), target);
            assert!(plan.preference.is_none());
            assert!(plan.clear_preference);
        }
        let stable = beta_preference(CacheChannel::Stable);
        match resolve_startup_channel(Some(stable.clone()), Some(&identity), target) {
            StartupChannelPlan {
                preference: Some(kept),
                clear_preference: false,
            } => assert_eq!(kept, stable),
            other => panic!("expected stable preference to remain, got {other:?}"),
        }
        match resolve_startup_channel(Some(beta.clone()), Some(&identity), "linux-x86_64") {
            StartupChannelPlan {
                preference,
                clear_preference: true,
            } => assert!(preference.is_none()),
            other => panic!("expected invalid target to force stable, got {other:?}"),
        }
        assert_eq!(
            resolve_startup_channel(None, Some(&identity), target),
            StartupChannelPlan {
                preference: None,
                clear_preference: false,
            }
        );
    }

    #[test]
    fn startup_cleanup_only_removes_mismatched_beta_scopes() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let target = "windows-x86_64";
        let keep = valid_beta_scope();
        let other = "beta-other-team-user_456";
        let keep_file = write_fake_beta_release(root, &keep, target);
        let other_file = write_fake_beta_release(root, other, target);
        cleanup_beta_scopes_except(root, target, Some(&keep));
        assert!(keep_file.exists());
        assert!(!other_file.exists());

        let other_file_again = write_fake_beta_release(root, other, target);
        cleanup_beta_scopes(root, target);
        assert!(!keep_file.exists());
        assert!(!other_file_again.exists());

        let preference = beta_preference(CacheChannel::Beta);
        cache::write_channel_preference_atomic(root, &preference).unwrap();
        cleanup_beta_scopes(root, target);
        assert!(cache::channel_preference_path(root).exists());
    }

    #[test]
    fn legacy_beta_ready_is_never_installable_or_a_stable_check_result() {
        let root = tempfile::tempdir().unwrap();
        let (state, ..) = runtime_with_beta_ready(root.path());
        assert!(!stable_ready(&state));
        assert!(!stable_runtime(&state));
        assert!(!desktop_channel_supported(UpdaterChannel::Beta));
    }

    #[test]
    fn transfer_endpoint_discards_credentials_and_signed_query() {
        assert_eq!(
            transfer_endpoint("https://name:password@example.org:443/release.exe?token=secret#private"),
            "example.org/release.exe",
        );
        assert_eq!(transfer_endpoint("invalid secret"), "<invalid-url>");
    }

    #[tokio::test]
    async fn artifact_retry_cancel_interrupts_backoff() {
        let mut rx = egress_restriction::subscribe_access();
        let cancel = Arc::new(AtomicBool::new(true));
        let mut retries = 0;
        let failure = StreamOutcome::Network(UpdaterErrorCode::Offline);
        assert_eq!(
            retry_transport(&mut retries, failure, &cancel, &mut rx).await,
            Err(StreamOutcome::Cancelled),
        );
        retries = 3;
        assert_eq!(
            retry_transport(&mut retries, failure, &cancel, &mut rx).await,
            Err(failure),
        );
    }

    async fn interrupted_artifact(disconnects: usize, rejection: Option<u16>) {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/setup?signature=secret", listener.local_addr().unwrap());
        let server = async move {
            let mut offsets: Vec<_> = (0..=disconnects.min(3)).collect();
            if rejection == Some(412) {
                offsets.push(0);
            }
            for (attempt, offset) in offsets.into_iter().enumerate() {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut reader = BufReader::new(&mut socket);
                let mut headers = String::new();
                while !headers.ends_with("\r\n\r\n") {
                    assert!(reader.read_line(&mut headers).await.unwrap() > 0);
                }
                let headers = headers.to_ascii_lowercase();
                assert!(headers.contains("http/1.1"));
                let status = if offset == 0 {
                    assert!(!headers.contains("range:"));
                    "200 OK".to_owned()
                } else {
                    assert!(headers.contains(&format!("range: bytes={offset}-\r\n")));
                    assert!(headers.contains("if-range: \"v1\"\r\n"));
                    format!("206 Partial Content\r\nContent-Range: bytes {offset}-4/5")
                };
                if let Some(code) = rejection.filter(|_| attempt == disconnects) {
                    let reply = format!("HTTP/1.1 {code} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    socket.write_all(reply.as_bytes()).await.unwrap();
                    continue;
                }
                let end = if attempt < disconnects { offset + 1 } else { 5 };
                let reply = format!("HTTP/1.1 {status}\r\nETag: \"v1\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", 5 - offset, &"hello"[offset..end]);
                socket.write_all(reply.as_bytes()).await.unwrap();
                tokio::time::sleep(Duration::from_millis(30)).await;
                socket.shutdown().await.unwrap();
            }
        };
        let root = tempfile::tempdir().unwrap();
        let meta = synthetic_stable_meta();
        let begin = || StagedDownload::begin_dynamic(
            root.path(), "stable", &meta.target, meta.clone(),
        ).unwrap();
        let mut stage = begin();
        let client = crate::local_http::builder().timeout(Duration::from_secs(5)).build().unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let download = stream_artifact(
            &client, &mut stage, &url, None, &cancel,
            |s| s.starts_with("http://127.0.0.1:"), || None, |_, _| Ok(()),
        );
        let (outcome, ()) = tokio::time::timeout(Duration::from_secs(10), async {
            tokio::join!(download, server)
        }).await.expect("unexpected number of artifact requests");
        if rejection == Some(403) {
            assert_eq!(outcome, StreamOutcome::HttpStatus(403));
        } else if disconnects <= 3 {
            assert_eq!(outcome, StreamOutcome::Completed);
            let saved = stage.finish_with_verifier(&|bytes, _| {
                assert_eq!(bytes, b"hello");
                Ok(())
            }).unwrap();
            assert_eq!(saved.sha256, crate::updater::pop::body_sha256_hex(b"hello"));
        } else {
            assert!(matches!(outcome, StreamOutcome::Network(_)));
            drop(stage);
            let mut reopened = begin();
            reopened.resume(&url).unwrap();
            assert_eq!(reopened.bytes_written(), 4);
        }
    }

    #[tokio::test]
    async fn artifact_retry_recovers_twice() {
        interrupted_artifact(2, None).await;
    }

    #[tokio::test]
    async fn artifact_retry_exhaustion_preserves_prefix() {
        interrupted_artifact(4, None).await;
    }

    #[tokio::test]
    async fn artifact_retry_does_not_repeat_forbidden() {
        interrupted_artifact(0, Some(403)).await;
    }

    #[tokio::test]
    async fn artifact_retry_precondition_failure_restarts_without_range() {
        interrupted_artifact(1, Some(412)).await;
    }

    fn synthetic_stable_meta() -> CacheMeta {
        let manifest = StableManifest {
            version: "0.8.20".into(),
            notes: None,
            url: "https://example.invalid/fixture".into(),
            signature: "synthetic".into(),
        };
        stable_template_meta(&manifest, "windows-x86_64", "2026-12-14T12:00:00Z".into())
    }

    #[test]
    fn empty_frames_do_not_renew_the_deadline_or_turn_zero_byte_eof_into_success() {
        let root = tempfile::tempdir().unwrap();
        let meta = synthetic_stable_meta();
        let mut stage = StagedDownload::begin_dynamic(
            root.path(), "stable", &meta.target, meta.clone(),
        ).unwrap();
        let initial = tokio::time::Instant::now();
        let mut deadline = initial;
        for _ in 0..2 {
            assert_eq!(stage_download_chunk(&mut stage, &[], &mut deadline), Ok(None));
            assert_eq!(deadline, initial);
            assert_eq!(stage.bytes_written(), 0);
        }
        assert_eq!(check_download_eof(None, stage.bytes_written()), Err(StreamOutcome::Integrity));
        assert_eq!(check_download_eof(Some(0), 0), Err(StreamOutcome::Integrity));
        assert_eq!(stage_download_chunk(&mut stage, b"abc", &mut deadline), Ok(Some(3)));
        assert!(deadline > initial);
        let renewed = deadline;
        assert_eq!(stage_download_chunk(&mut stage, &[], &mut deadline), Ok(None));
        assert_eq!(deadline, renewed);
        assert_eq!(check_download_eof(None, stage.bytes_written()), Ok(()));
    }

    #[test]
    fn declared_length_rejects_short_and_long_headers_and_eof() {
        for actual in [2, 4] {
            assert_eq!(check_download_length(Some(3), Some(actual)), Err(StreamOutcome::Integrity));
            assert_eq!(check_download_eof(Some(3), actual), Err(StreamOutcome::Integrity));
        }
        assert_eq!(check_download_length(Some(3), None), Ok(()));
        assert_eq!(check_download_length(None, Some(3)), Ok(()));
        assert_eq!(check_download_length(Some(3), Some(3)), Ok(()));
        assert_eq!(check_download_eof(Some(3), 3), Ok(()));
    }

    #[test]
    fn dropping_transfer_guard_releases_current_download_but_not_its_retry() {
        let mut state = RuntimeState::new();
        state.core = CoordinatorCore::new("0.8.19");
        let check = state.core.begin_check();
        assert!(state.core.apply_available(&check, "0.8.20", None, None, None));
        let download = state.core.begin_download_from_available(Some(100)).unwrap();
        assert!(state.core.apply_progress(&download, 23, Some(100)));
        let cancel = Arc::new(AtomicBool::new(false));
        state.active_cancel = Some(cancel.clone());
        let local = Mutex::new(state);
        let emitted = Mutex::new(Vec::new());
        let guard = || TransferGuard {
            runtime: &local,
            emit: |snapshot: &UpdaterSnapshot| {
                assert_eq!(local.try_lock().unwrap().core.snapshot(), *snapshot);
                emitted.lock().unwrap().push(snapshot.clone());
            },
            ticket: &download,
            cancel: &cancel,
        };
        drop(guard());
        let failed = local.lock().unwrap().core.snapshot();
        assert_eq!(failed.phase, UpdaterPhase::Error);
        assert!(failed.progress.is_none());
        assert!(cancel.load(Ordering::SeqCst));
        let next_cancel = Arc::new(AtomicBool::new(false));
        let retry = {
            let mut state = local.lock().unwrap();
            assert!(!state.core.is_busy());
            assert!(state.active_cancel.is_none());
            state.active_cancel = Some(next_cancel.clone());
            state.core.begin_check()
        };
        drop(guard());
        let state = local.lock().unwrap();
        assert!(state.core.is_current(&retry));
        assert!(Arc::ptr_eq(state.active_cancel.as_ref().unwrap(), &next_cancel));
        assert!(!next_cancel.load(Ordering::SeqCst));
        assert_eq!(*emitted.lock().unwrap(), vec![failed]);
    }

    #[test]
    fn obsolete_verified_ticket_cannot_overwrite_newer_stable_notes_on_disk() {
        let root = tempfile::tempdir().unwrap();
        let meta = synthetic_stable_meta();
        let mut state = RuntimeState::new();
        state.core = CoordinatorCore::new("0.8.19");
        let old = state.core.begin_check();
        let old_cancel = Arc::new(AtomicBool::new(false));
        let current = state.core.begin_check();
        let cancel = Arc::new(AtomicBool::new(false));
        state.active_cancel = Some(cancel.clone());
        let ready = restore_verified_stable(
            &mut state, &current, &cancel, root.path(), meta.clone(), Some("winner".into()),
        ).unwrap();
        assert_eq!(ready.phase, UpdaterPhase::Ready);
        assert_eq!(ready.notes.as_deref(), Some("winner"));
        assert!(state.active_cancel.is_none());
        assert!(restore_verified_stable(
            &mut state, &old, &old_cancel, root.path(), meta.clone(), Some("late".into()),
        ).is_none());
        assert_eq!(state.core.snapshot(), ready);
        assert_eq!(
            cache::read_release_notes(root.path(), "stable", &meta.target, &meta.release_id).as_deref(),
            Some("winner"),
        );
        let recheck = state.core.begin_check();
        let restored = restore_verified_stable(
            &mut state, &recheck, &cancel, root.path(), meta, None,
        ).unwrap();
        assert_eq!(restored.notes, ready.notes);
    }

    #[tokio::test]
    async fn interruption_at_zero_or_partial_progress_releases_only_its_own_ticket() {
        for bytes in [0, 23] {
            let mut state = RuntimeState::new();
            state.core = CoordinatorCore::new("0.8.19");
            let check = state.core.begin_check();
            assert!(state.core.apply_available(&check, "0.8.20", None, None, None));
            let download = state.core.begin_download_from_available(Some(100)).unwrap();
            let cancel = Arc::new(AtomicBool::new(false));
            state.active_cancel = Some(cancel.clone());
            assert!(state.core.apply_progress(&download, bytes, Some(100)));
            let (_tx, mut rx) = watch::channel(EgressRestrictionStatus {
                enabled: false,
                expected_ip: String::new(),
                observed_ip: None,
                state: egress_restriction::CheckState::Disabled,
                admission_epoch: 0,
                lock_epoch: 0,
                policy_epoch: 0,
            });
            let deadline = tokio::time::Instant::now();
            assert_eq!(
                next_download_chunk(std::future::pending::<()>(), &cancel, &mut rx, deadline).await,
                Err(StreamOutcome::Network(UpdaterErrorCode::Offline))
            );
            let failed = interrupt_transfer(&mut state, &download, &cancel).unwrap();
            assert_eq!(failed.phase, UpdaterPhase::Error);
            assert!(failed.progress.is_none());
            assert!(!state.core.is_busy());
            assert!(cancel.load(Ordering::SeqCst));
            assert!(state.active_cancel.is_none());
            assert_eq!(
                next_download_chunk(std::future::ready(()), &cancel, &mut rx, deadline).await,
                Err(StreamOutcome::Cancelled)
            );
            let retry = state.core.begin_check();
            assert!(interrupt_transfer(&mut state, &download, &cancel).is_none());
            assert!(state.core.is_current(&retry));
            assert!(state.core.apply_available(&retry, "0.8.20", None, None, None));
        }
    }

    #[test]
    fn switching_to_stable_persists_stable_preference_bound_to_account() {
        let temp = tempfile::tempdir().unwrap();
        let target = "windows-x86_64".to_string();
        let mut state = RuntimeState::new();
        state.updates_root = Some(temp.path().to_path_buf());
        state.beta_binding = Some(beta_binding_for(&target));
        state.core.restore_beta_preference("agenteam-dev".to_string());
        persist_channel_preference_locked(&mut state, beta_preference(CacheChannel::Beta));
        assert!(cache::channel_preference_path(temp.path()).exists());
        persist_stable_preference_locked(&mut state);
        let persisted = cache::read_channel_preference(temp.path())
            .unwrap()
            .expect("stable preference persisted");
        assert_eq!(persisted.selected_channel, CacheChannel::Stable);
        assert_eq!(persisted.official_origin, hub_account::OFFICIAL_HUB_URL);
        assert_eq!(persisted.user_id, "user_123");
        assert_eq!(persisted.device_id, "device-abc-123");
        assert_eq!(persisted.org_slug, "agenteam-dev");
        assert_eq!(persisted.scope, valid_beta_scope());
        assert_eq!(state.channel_preference, Some(persisted));
    }

    #[test]
    fn switch_to_stable_locked_clears_stale_beta_not_eligible_and_is_idempotent() {
        let mut state = RuntimeState::new();
        state.running_version = "0.8.17".to_string();
        state.core = CoordinatorCore::new("0.8.17");

        // Reproduce DEF-006: updater_set_channel("beta") denied -> updater_set_channel("stable").
        state.core.switch_to_beta_denied();
        let after_denied = state.core.snapshot();
        assert_eq!(after_denied.sequence, 1);
        assert_eq!(after_denied.channel_epoch, 0);
        assert_eq!(after_denied.selected_channel, UpdaterChannel::Stable);
        assert_eq!(after_denied.channel, UpdaterChannel::Stable);
        assert_eq!(after_denied.eligible, Some(false));
        assert_eq!(after_denied.phase, UpdaterPhase::Idle);
        assert_eq!(after_denied.error_code, Some(UpdaterErrorCode::BetaNotEligible));

        let (after_stable, cleanup) = switch_to_stable_locked(&mut state);
        assert!(!cleanup);
        assert_eq!(after_stable.sequence, 2);
        assert_eq!(after_stable.channel_epoch, 0);
        assert_eq!(after_stable.selected_channel, UpdaterChannel::Stable);
        assert_eq!(after_stable.channel, UpdaterChannel::Stable);
        assert_eq!(after_stable.phase, UpdaterPhase::Idle);
        assert_eq!(after_stable.error_code, None);

        // Repeated switch_to_stable calls are idempotent and do not bump sequence/channel_epoch.
        let (repeated, cleanup_again) = switch_to_stable_locked(&mut state);
        assert!(!cleanup_again);
        assert_eq!(repeated.sequence, 2);
        assert_eq!(repeated.channel_epoch, 0);
        assert_eq!(repeated.error_code, None);

        // Explicit 401 Unauthorized loss also clears cleanly when switching to stable.
        state
            .core
            .set_eligibility_result(true, Some("agenteam-dev".to_string()), Some("stable".to_string()));
        state.core.switch_to_beta_allowed();
        assert!(state.core.apply_explicit_loss(UpdaterErrorCode::Unauthorized));
        let before_clear = state.core.snapshot();
        assert_eq!(before_clear.error_code, Some(UpdaterErrorCode::Unauthorized));
        let (cleared, cleanup_lost) = switch_to_stable_locked(&mut state);
        assert!(!cleanup_lost);
        assert_eq!(cleared.sequence, before_clear.sequence + 1);
        assert_eq!(cleared.channel_epoch, before_clear.channel_epoch);
        assert_eq!(cleared.error_code, None);
        assert_eq!(cleared.phase, UpdaterPhase::Idle);
    }

    #[test]
    fn switch_to_stable_locked_preserves_stable_errors_and_ready_while_cleaning_active_beta() {
        // Genuine stable-channel error (Offline) is not swallowed and does not bump channel_epoch.
        let mut offline = RuntimeState::new();
        offline.running_version = "0.8.17".to_string();
        offline.core = CoordinatorCore::new("0.8.17");
        let ticket = offline.core.begin_check();
        assert!(offline.core.apply_network_error(&ticket, UpdaterErrorCode::Offline));
        let before_offline = offline.core.snapshot();
        let (after_offline, cleanup) = switch_to_stable_locked(&mut offline);
        assert!(!cleanup);
        assert_eq!(after_offline.sequence, before_offline.sequence);
        assert_eq!(after_offline.channel_epoch, before_offline.channel_epoch);
        assert_eq!(after_offline.phase, UpdaterPhase::Error);
        assert_eq!(after_offline.error_code, Some(UpdaterErrorCode::Offline));

        // Genuine stable-channel EgressBlocked (phase=Idle) is preserved.
        let mut egress = RuntimeState::new();
        egress.running_version = "0.8.17".to_string();
        egress.core = CoordinatorCore::new("0.8.17");
        let ticket = egress.core.begin_check();
        assert!(egress.core.apply_egress_blocked(&ticket));
        let before_egress = egress.core.snapshot();
        let (after_egress, cleanup) = switch_to_stable_locked(&mut egress);
        assert!(!cleanup);
        assert_eq!(after_egress.sequence, before_egress.sequence);
        assert_eq!(after_egress.channel_epoch, before_egress.channel_epoch);
        assert_eq!(after_egress.phase, UpdaterPhase::Idle);
        assert_eq!(after_egress.error_code, Some(UpdaterErrorCode::EgressBlocked));

        // Valid stable Ready candidate is preserved without bumping channel_epoch.
        let mut stable_ready = RuntimeState::new();
        stable_ready.running_version = "0.8.17".to_string();
        stable_ready.core = CoordinatorCore::new("0.8.17");
        let stable_meta = CacheMeta {
            schema_version: cache::CACHE_SCHEMA_VERSION,
            channel: CacheChannel::Stable,
            target: "windows-x86_64".to_string(),
            scope: "stable".to_string(),
            release_id: version::stable_release_id(VALID_SHA).unwrap(),
            version: "0.8.18".to_string(),
            sha256: VALID_SHA.to_string(),
            size_bytes: 1024,
            signature: "sig".to_string(),
            generation: 0,
            downloaded_at: "2026-12-15T05:00:00Z".to_string(),
        };
        assert!(stable_ready.core.restore_ready_from_cache(stable_meta));
        assert!(stable_ready_for_target(&stable_ready, "windows-x86_64"));
        assert!(!stable_ready_for_target(&stable_ready, "darwin-aarch64"));
        let recheck = stable_ready.core.begin_check();
        assert!(stable_ready.core.apply_network_error(&recheck, UpdaterErrorCode::Offline));
        assert!(stable_ready_for_target(&stable_ready, "windows-x86_64"));
        let before_ready = stable_ready.core.snapshot();
        let (after_ready, cleanup) = switch_to_stable_locked(&mut stable_ready);
        assert!(!cleanup);
        assert_eq!(after_ready.sequence, before_ready.sequence);
        assert_eq!(after_ready.channel_epoch, before_ready.channel_epoch);
        assert_eq!(after_ready.phase, UpdaterPhase::Ready);
        assert_eq!(after_ready.version.as_deref(), Some("0.8.18"));
        assert!(stable_ready.core.ready_meta().is_some());

        // Switching from active beta clears binding, ready cache, and error while bumping channel_epoch.
        let temp = tempfile::tempdir().unwrap();
        let (mut beta_state, _meta, _binding, _file) = runtime_with_beta_ready(temp.path());
        let before_beta = beta_state.core.snapshot();
        let (after_beta, cleanup) = switch_to_stable_locked(&mut beta_state);
        assert!(cleanup);
        assert_eq!(after_beta.channel_epoch, before_beta.channel_epoch + 1);
        assert_eq!(after_beta.sequence, before_beta.sequence + 1);
        assert_eq!(after_beta.selected_channel, UpdaterChannel::Stable);
        assert_eq!(after_beta.channel, UpdaterChannel::Stable);
        assert_eq!(after_beta.phase, UpdaterPhase::Idle);
        assert_eq!(after_beta.error_code, None);
        assert!(beta_state.beta_binding.is_none());
        assert!(beta_state.core.ready_meta().is_none());

        // Subsequent allowed beta switch starts clean with error_code = None.
        beta_state.core.switch_to_beta_allowed();
        let back_to_beta = beta_state.core.snapshot();
        assert_eq!(back_to_beta.channel_epoch, after_beta.channel_epoch + 1);
        assert_eq!(back_to_beta.selected_channel, UpdaterChannel::Beta);
        assert_eq!(back_to_beta.channel, UpdaterChannel::Beta);
        assert_eq!(back_to_beta.error_code, None);
    }

    #[test]
    fn capabilities_default_grants_no_updater_permissions() {
        let raw = include_str!("../../capabilities/default.json");
        let json: serde_json::Value = serde_json::from_str(raw).unwrap();
        let permissions = json["permissions"].as_array().unwrap();
        let mut updater_permissions = Vec::new();
        for permission in permissions {
            let identifier = match permission {
                serde_json::Value::String(value) => Some(value.as_str()),
                serde_json::Value::Object(map) => map.get("identifier").and_then(|v| v.as_str()),
                _ => None,
            };
            if let Some(identifier) = identifier {
                if identifier.starts_with("updater:") {
                    updater_permissions.push(identifier.to_string());
                }
            }
        }
        assert!(
            updater_permissions.is_empty(),
            "WebView ACL must not include updater permissions: {updater_permissions:?}"
        );
    }

    #[test]
    fn evaluate_stable_manifest_extracts_sanitizes_and_tolerates_missing_notes() {
        let with_notes = serde_json::json!({
            "version": "0.8.20",
            "notes": "  ### 新增\n- 版本更新说明浮层  \n",
            "platforms": {
                "windows-x86_64": {
                    "url": "https://download.agenteamhub.com/releases/v0.8.20/AgenTeam_0.8.20_x64-setup.exe",
                    "signature": "sig-0820"
                }
            }
        });
        match evaluate_stable_manifest_value(&with_notes, "windows-x86_64", "0.8.19").unwrap() {
            ManifestDecision::Candidate(manifest) => {
                assert_eq!(manifest.version, "0.8.20");
                assert_eq!(
                    manifest.notes.as_deref(),
                    Some("### 新增\n- 版本更新说明浮层")
                );
            }
            other => panic!("expected candidate, got {other:?}"),
        }

        let blank_notes = serde_json::json!({
            "version": "0.8.20",
            "notes": "   \n\t  ",
            "platforms": {
                "windows-x86_64": {
                    "url": "https://download.agenteamhub.com/releases/v0.8.20/AgenTeam_0.8.20_x64-setup.exe",
                    "signature": "sig-0820"
                }
            }
        });
        match evaluate_stable_manifest_value(&blank_notes, "windows-x86_64", "0.8.19").unwrap() {
            ManifestDecision::Candidate(manifest) => assert_eq!(manifest.notes, None),
            other => panic!("expected candidate, got {other:?}"),
        }

        let missing_notes = serde_json::json!({
            "version": "0.8.20",
            "platforms": {
                "windows-x86_64": {
                    "url": "https://download.agenteamhub.com/releases/v0.8.20/AgenTeam_0.8.20_x64-setup.exe",
                    "signature": "sig-0820"
                }
            }
        });
        match evaluate_stable_manifest_value(&missing_notes, "windows-x86_64", "0.8.19").unwrap() {
            ManifestDecision::Candidate(manifest) => assert_eq!(manifest.notes, None),
            other => panic!("expected candidate, got {other:?}"),
        }

        let oversized_notes = serde_json::json!({
            "version": "0.8.20",
            "notes": "更新日志条目".repeat(2000),
            "platforms": {
                "windows-x86_64": {
                    "url": "https://download.agenteamhub.com/releases/v0.8.20/AgenTeam_0.8.20_x64-setup.exe",
                    "signature": "sig-0820"
                }
            }
        });
        match evaluate_stable_manifest_value(&oversized_notes, "windows-x86_64", "0.8.19").unwrap() {
            ManifestDecision::Candidate(manifest) => {
                let notes = manifest.notes.expect("truncated notes");
                assert!(notes.len() <= cache::MAX_RELEASE_NOTES_BYTES);
            }
            other => panic!("expected candidate, got {other:?}"),
        }
    }

    #[test]
    fn skip_decision_covers_auto_manual_supersede_and_beta_prerelease() {
        assert_eq!(
            evaluate_skip_decision("0.8.20", None, CheckMode::Auto),
            SkipDecision::Proceed
        );
        assert_eq!(
            evaluate_skip_decision("0.8.20", Some("0.8.20"), CheckMode::Auto),
            SkipDecision::SuppressAsSkipped
        );
        assert_eq!(
            evaluate_skip_decision("0.8.21", Some("0.8.20"), CheckMode::Auto),
            SkipDecision::ClearSkippedAndProceed
        );
        assert_eq!(
            evaluate_skip_decision("0.8.20", Some("0.8.20"), CheckMode::Manual),
            SkipDecision::ClearSkippedAndProceed
        );
        assert_eq!(
            evaluate_skip_decision("0.8.20-beta.1", Some("0.8.20-beta.1"), CheckMode::Auto),
            SkipDecision::SuppressAsSkipped
        );
        assert_eq!(
            evaluate_skip_decision("0.8.20-beta.2", Some("0.8.20-beta.1"), CheckMode::Auto),
            SkipDecision::ClearSkippedAndProceed
        );
        assert_eq!(
            evaluate_skip_decision("0.8.20", Some("0.8.20-rc.1"), CheckMode::Auto),
            SkipDecision::ClearSkippedAndProceed
        );
    }

    #[test]
    fn auto_check_disabled_blocks_auto_mode_allows_manual_and_persists() {
        let temp = tempfile::tempdir().unwrap();
        let mut state = RuntimeState::new();
        state.updates_root = Some(temp.path().to_path_buf());
        state.running_version = "0.8.19".to_string();
        state.core = CoordinatorCore::new("0.8.19");

        assert!(!should_skip_auto_check_locked(&state, CheckMode::Auto));
        let (snap, changed) = set_auto_check_locked(&mut state, false);
        assert!(changed);
        assert!(!snap.auto_check_enabled);
        assert!(should_skip_auto_check_locked(&state, CheckMode::Auto));
        assert!(!should_skip_auto_check_locked(&state, CheckMode::Manual));

        // Persisted across restart.
        let mut restarted = RuntimeState::new();
        restarted.updates_root = Some(temp.path().to_path_buf());
        restarted.running_version = "0.8.19".to_string();
        restarted.core = CoordinatorCore::new("0.8.19");
        load_and_prune_update_preferences_locked(&mut restarted, "0.8.19");
        assert!(!restarted.core.snapshot().auto_check_enabled);
        assert!(should_skip_auto_check_locked(&restarted, CheckMode::Auto));
    }

    #[test]
    fn ipc_auto_preserves_same_version_skip_until_manual_check() {
        let temp = tempfile::tempdir().unwrap();
        let mut state = RuntimeState::new();
        state.updates_root = Some(temp.path().to_path_buf());
        state.core = CoordinatorCore::new("0.8.19");
        let version = "0.8.20";
        assert!(skip_version_locked_for_target(&mut state, version, "windows-x86_64").1);

        // Simulate the same uncached manifest on both checks without network or a webview.
        for (auto, phase, skipped) in [
            (Some(true), UpdaterPhase::Idle, Some(version)),
            (Some(false), UpdaterPhase::Available, None),
        ] {
            let ticket = state.core.begin_check();
            let decision = resolve_candidate_skip_locked(
                &mut state,
                UpdaterChannel::Stable,
                version,
                CheckMode::from(auto),
            );
            if decision == SkipDecision::SuppressAsSkipped {
                assert!(state.core.apply_no_update(&ticket, Some(version.into())));
            } else {
                assert!(state.core.apply_available(&ticket, version, None, None, None));
            }
            let snapshot = state.core.snapshot();
            assert_eq!(snapshot.phase, phase);
            assert_eq!(snapshot.skipped_version.as_deref(), skipped);
            let prefs = cache::read_update_preferences(temp.path()).unwrap().unwrap();
            assert_eq!(prefs.skipped_stable_version.as_deref(), skipped);
        }
        assert_eq!(state.core.snapshot().version.as_deref(), Some(version));
        assert_eq!(CheckMode::from(None), CheckMode::Manual);
    }

    #[test]
    fn skip_version_cancels_inflight_download_cleans_ready_cache_and_isolates_channels() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let target = "windows-x86_64";
        let release_id = version::stable_release_id(VALID_SHA).unwrap();

        // Populate a verified-looking stable cache directory + notes.md sidecar.
        let meta = CacheMeta {
            schema_version: cache::CACHE_SCHEMA_VERSION,
            channel: CacheChannel::Stable,
            target: target.to_string(),
            scope: "stable".to_string(),
            release_id: release_id.clone(),
            version: "0.8.20".to_string(),
            sha256: VALID_SHA.to_string(),
            size_bytes: 5,
            signature: "sig".to_string(),
            generation: 0,
            downloaded_at: "2026-12-16T00:00:00Z".to_string(),
        };
        let rel_dir = cache::release_dir(root, "stable", target, &release_id).unwrap();
        std::fs::create_dir_all(&rel_dir).unwrap();
        std::fs::write(rel_dir.join(cache::PACKAGE_FILE_NAME), b"hello").unwrap();
        std::fs::write(
            rel_dir.join(cache::META_FILE_NAME),
            cache::serialize_meta(&meta).unwrap(),
        )
        .unwrap();
        cache::write_release_notes_atomic(root, "stable", target, &release_id, Some("### 0.8.20"))
            .unwrap();
        cache::write_active_atomic(root, "stable", target, &meta).unwrap();

        let mut state = RuntimeState::new();
        state.updates_root = Some(root.to_path_buf());
        state.running_version = "0.8.19".to_string();
        state.core = CoordinatorCore::new("0.8.19");
        assert!(state.core.restore_ready_from_cache_with_notes(
            meta.clone(),
            cache::read_release_notes(root, "stable", target, &release_id),
        ));
        assert_eq!(state.core.snapshot().notes.as_deref(), Some("### 0.8.20"));

        // Simulate an active download ticket & cancel token.
        let cancel = Arc::new(AtomicBool::new(false));
        state.active_cancel = Some(cancel.clone());
        let ticket = state.core.begin_check();

        let (snap, changed, cleanup) = skip_version_locked_for_target(&mut state, "0.8.20", target);
        assert!(changed);
        assert!(cleanup);
        assert!(cancel.load(Ordering::SeqCst));
        assert!(!state.core.is_current(&ticket));
        assert_eq!(snap.phase, UpdaterPhase::Idle);
        assert_eq!(snap.version, None);
        assert_eq!(snap.notes, None);
        assert_eq!(snap.skipped_version.as_deref(), Some("0.8.20"));
        assert!(state.pending_available.is_none());

        flush_pending_cleanup_locked(&mut state);
        assert!(!rel_dir.exists());
        assert!(!cache::active_path(root, "stable", target).unwrap().exists());

        // Persisted on disk & isolated to stable channel.
        let disk_prefs = cache::read_update_preferences(root).unwrap().unwrap();
        assert_eq!(disk_prefs.skipped_stable_version.as_deref(), Some("0.8.20"));
        assert_eq!(disk_prefs.skipped_beta_version, None);

        // Reload on same running version preserves skip; reload after upgrade prunes it.
        let mut same_ver = RuntimeState::new();
        same_ver.updates_root = Some(root.to_path_buf());
        same_ver.core = CoordinatorCore::new("0.8.19");
        load_and_prune_update_preferences_locked(&mut same_ver, "0.8.19");
        assert_eq!(
            same_ver.core.snapshot().skipped_version.as_deref(),
            Some("0.8.20")
        );
        assert!(is_version_suppressed_by_skip(
            &same_ver,
            UpdaterChannel::Stable,
            "0.8.20"
        ));
        assert!(!is_version_suppressed_by_skip(
            &same_ver,
            UpdaterChannel::Stable,
            "0.8.21"
        ));

        // Clear skipped version updates memory + disk.
        let (cleared_snap, cleared) = clear_skipped_version_locked(&mut same_ver);
        assert!(cleared);
        assert_eq!(cleared_snap.skipped_version, None);
        assert_eq!(
            cache::read_update_preferences(root)
                .unwrap()
                .unwrap()
                .skipped_stable_version,
            None
        );

        // Re-skip then simulate app upgraded to 0.8.20 -> stale skip pruned.
        let _ = skip_version_locked_for_target(&mut same_ver, "0.8.20", target);
        let mut upgraded = RuntimeState::new();
        upgraded.updates_root = Some(root.to_path_buf());
        upgraded.core = CoordinatorCore::new("0.8.20");
        load_and_prune_update_preferences_locked(&mut upgraded, "0.8.20");
        assert_eq!(upgraded.core.snapshot().skipped_version, None);
        assert_eq!(
            cache::read_update_preferences(root)
                .unwrap()
                .unwrap()
                .skipped_stable_version,
            None
        );
    }

    #[test]
    fn stale_skip_cannot_cancel_a_newer_download_or_change_its_preferences() {
        let mut state = RuntimeState::new();
        state.core = CoordinatorCore::new("0.8.19");
        let ticket = state.core.begin_check();
        assert!(state.core.apply_available(&ticket, "0.8.21", None, None, None));
        let download = state.core.begin_download_from_available(None).unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        state.active_cancel = Some(cancel.clone());
        let (snapshot, changed, cleanup) =
            skip_version_locked_for_target(&mut state, "0.8.20", "windows-x86_64");
        assert!(!changed && !cleanup);
        assert_eq!(snapshot.phase, UpdaterPhase::Downloading);
        assert!(state.core.is_current(&download));
        assert!(!cancel.load(Ordering::SeqCst));
        assert_eq!(state.update_preferences.skipped_stable_version, None);
    }
}
