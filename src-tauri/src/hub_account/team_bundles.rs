//! Host-owned proxy for organization team-bundle Hub endpoints (ISS-020).
//!
//! Child plugin scripts (`team-copy`) call `agenteam hub team-bundle <action>`
//! which talks to the local Sidecar → Host `management_api` (`/api/hub/team-bundle`,
//! guarded by `require_internal_cli_request`). Rust reads the OS Keychain access
//! token and Ed25519 device signing key, signs each attempt with `AT-TB-POP-1`,
//! enforces `egress_restriction::admit_async` before every hop, retries once on
//! `401` with a freshly generated nonce/timestamp/signature, and streams raw zip
//! bytes directly without ever exposing tokens or keys outside the host process.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use axum::http::StatusCode;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::types::{codes, AccountState, HubAccountError};
use super::HubAccountManager;

/// Domain-separated PoP tag frozen in ISS-020 contract §2.1.
pub const POP_DOMAIN_TAG: &str = "AT-TB-POP-1";
/// Maximum upload archive size enforced on the client before transmission (8 MiB).
pub const MAX_ARCHIVE_BYTES: usize = 8 * 1024 * 1024;
/// Upload / download timeout per contract (65s).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(65);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

static BUNDLE_HTTP_CLIENT: LazyLock<Mutex<Option<(String, reqwest::Client)>>> =
    LazyLock::new(|| Mutex::new(None));

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamBundleProxyRequest {
    pub action: String,
    pub org: String,
    #[serde(default)]
    pub bundle: Option<String>,
    #[serde(default)]
    pub version: Option<u32>,
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub offset: Option<u32>,
    #[serde(default)]
    pub file: Option<String>,
    #[serde(default)]
    pub out: Option<String>,
    #[serde(default)]
    pub if_match: Option<String>,
    #[serde(default)]
    pub idempotency_key: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PopHeaders {
    pub device_id: String,
    pub timestamp: String,
    pub nonce: String,
    pub signature: String,
    pub body_sha256: String,
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest.iter() {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// Build the exact UTF-8 `AT-TB-POP-1` canonical signing string (contract §2.1).
///
/// Format (`\n` separated, no trailing newline):
/// ```text
/// AT-TB-POP-1
/// <METHOD_UPPER>
/// <PATH_WITH_QUERY>
/// <TIMESTAMP>
/// <NONCE>
/// <BODY_SHA256_LOWER_HEX>
/// <IF_MATCH_OR_EMPTY>
/// <IDEMPOTENCY_KEY_OR_EMPTY>
/// ```
pub fn build_pop_canonical(
    method: &str,
    path_with_query: &str,
    timestamp: &str,
    nonce: &str,
    body_sha256: &str,
    if_match: Option<&str>,
    idempotency_key: Option<&str>,
) -> String {
    format!(
        "{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}",
        POP_DOMAIN_TAG,
        method.to_ascii_uppercase(),
        path_with_query,
        timestamp,
        nonce,
        body_sha256,
        if_match.unwrap_or(""),
        idempotency_key.unwrap_or(""),
    )
}

fn slug_is_safe(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 64
        && slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

fn id_segment_is_safe(segment: &str) -> bool {
    !segment.is_empty()
        && segment.len() <= 128
        && segment
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
        && segment != "."
        && segment != ".."
}

fn normalize_if_match(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2 {
        trimmed.to_string()
    } else {
        format!("\"{trimmed}\"")
    }
}

fn validate_non_symlink_abs_path(raw: &str, label: &str) -> Result<PathBuf, (StatusCode, Value)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(error_json(
            StatusCode::BAD_REQUEST,
            "ARGUMENT_REQUIRED",
            &format!("{label} is required"),
        ));
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(error_json(
            StatusCode::BAD_REQUEST,
            "INVALID_PATH",
            &format!("{label} must be an absolute path"),
        ));
    }
    if let Ok(meta) = fs::symlink_metadata(&path) {
        if meta.file_type().is_symlink() {
            return Err(error_json(
                StatusCode::BAD_REQUEST,
                "UNSAFE_PATH",
                &format!("{label} cannot be a symbolic link"),
            ));
        }
    }
    Ok(path)
}

fn error_json(status: StatusCode, code: &str, message: &str) -> (StatusCode, Value) {
    (
        status,
        json!({
            "success": false,
            "ok": false,
            "code": code,
            "error": message,
        }),
    )
}

fn map_hub_account_error(error: &HubAccountError) -> (StatusCode, Value) {
    let status = match error.code.as_str() {
        codes::SIGNED_OUT | codes::NEEDS_RELOGIN => StatusCode::UNAUTHORIZED,
        codes::NETWORK => StatusCode::BAD_GATEWAY,
        _ => StatusCode::SERVICE_UNAVAILABLE,
    };
    error_json(status, &error.code, &error.message)
}

fn bundle_http_client() -> Result<reqwest::Client, String> {
    let fingerprint = crate::proxy_config::general_proxy_config_fingerprint()?;
    let mut guard = BUNDLE_HTTP_CLIENT
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some((_, cached)) = guard.as_ref().filter(|(fp, _)| fp == &fingerprint) {
        return Ok(cached.clone());
    }
    #[allow(clippy::disallowed_methods)]
    // External Hub HTTPS client following user's general proxy settings.
    let builder = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none());
    let client = crate::proxy_config::build_client_with_proxy(builder)?;
    *guard = Some((fingerprint, client.clone()));
    Ok(client)
}

struct PreparedHubCall {
    method: Method,
    path_with_query: String,
    content_type: Option<&'static str>,
    body: Vec<u8>,
    if_match: Option<String>,
    idempotency_key: Option<String>,
    download_out: Option<PathBuf>,
}

fn prepare_hub_call(req: &TeamBundleProxyRequest) -> Result<PreparedHubCall, (StatusCode, Value)> {
    let org = req.org.trim();
    if !slug_is_safe(org) {
        return Err(error_json(
            StatusCode::BAD_REQUEST,
            "INVALID_ORG",
            "Invalid --org slug",
        ));
    }

    let action = req.action.trim().to_ascii_lowercase();
    match action.as_str() {
        "list" => {
            let limit = req.limit.unwrap_or(50).clamp(1, 100);
            let offset = req.offset.unwrap_or(0);
            Ok(PreparedHubCall {
                method: Method::GET,
                path_with_query: format!(
                    "/v1/orgs/{org}/team-bundles?limit={limit}&offset={offset}"
                ),
                content_type: None,
                body: Vec::new(),
                if_match: None,
                idempotency_key: None,
                download_out: None,
            })
        }
        "show" => {
            let bundle = req.bundle.as_deref().map(str::trim).unwrap_or("");
            if !id_segment_is_safe(bundle) {
                return Err(error_json(
                    StatusCode::BAD_REQUEST,
                    "INVALID_BUNDLE_ID",
                    "show requires a valid --bundle <bundleId>",
                ));
            }
            Ok(PreparedHubCall {
                method: Method::GET,
                path_with_query: format!("/v1/orgs/{org}/team-bundles/{bundle}"),
                content_type: None,
                body: Vec::new(),
                if_match: None,
                idempotency_key: None,
                download_out: None,
            })
        }
        "push" => {
            let file_raw = req.file.as_deref().unwrap_or("");
            let file_path = validate_non_symlink_abs_path(file_raw, "--file")?;
            let bytes = fs::read(&file_path).map_err(|err| {
                error_json(
                    StatusCode::BAD_REQUEST,
                    "FILE_READ_FAILED",
                    &format!("Failed to read archive file: {err}"),
                )
            })?;
            if bytes.is_empty() || bytes.len() > MAX_ARCHIVE_BYTES {
                return Err(error_json(
                    StatusCode::BAD_REQUEST,
                    "ARCHIVE_SIZE_INVALID",
                    &format!(
                        "Archive size must be between 1 and {} bytes",
                        MAX_ARCHIVE_BYTES
                    ),
                ));
            }
            let idem = req
                .idempotency_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            Ok(PreparedHubCall {
                method: Method::POST,
                path_with_query: format!("/v1/orgs/{org}/team-bundles"),
                content_type: Some("application/zip"),
                body: bytes,
                if_match: None,
                idempotency_key: Some(idem),
                download_out: None,
            })
        }
        "update" => {
            let bundle = req.bundle.as_deref().map(str::trim).unwrap_or("");
            if !id_segment_is_safe(bundle) {
                return Err(error_json(
                    StatusCode::BAD_REQUEST,
                    "INVALID_BUNDLE_ID",
                    "update requires a valid --bundle <bundleId>",
                ));
            }
            let raw_if_match = req.if_match.as_deref().map(str::trim).unwrap_or("");
            if raw_if_match.is_empty() {
                return Err(error_json(
                    StatusCode::BAD_REQUEST,
                    "IF_MATCH_REQUIRED",
                    "update requires --if-match <revision>",
                ));
            }
            let file_raw = req.file.as_deref().unwrap_or("");
            let file_path = validate_non_symlink_abs_path(file_raw, "--file")?;
            let bytes = fs::read(&file_path).map_err(|err| {
                error_json(
                    StatusCode::BAD_REQUEST,
                    "FILE_READ_FAILED",
                    &format!("Failed to read archive file: {err}"),
                )
            })?;
            if bytes.is_empty() || bytes.len() > MAX_ARCHIVE_BYTES {
                return Err(error_json(
                    StatusCode::BAD_REQUEST,
                    "ARCHIVE_SIZE_INVALID",
                    &format!(
                        "Archive size must be between 1 and {} bytes",
                        MAX_ARCHIVE_BYTES
                    ),
                ));
            }
            let idem = req
                .idempotency_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            Ok(PreparedHubCall {
                method: Method::POST,
                path_with_query: format!("/v1/orgs/{org}/team-bundles/{bundle}/versions"),
                content_type: Some("application/zip"),
                body: bytes,
                if_match: Some(normalize_if_match(raw_if_match)),
                idempotency_key: Some(idem),
                download_out: None,
            })
        }
        "download" => {
            let bundle = req.bundle.as_deref().map(str::trim).unwrap_or("");
            if !id_segment_is_safe(bundle) {
                return Err(error_json(
                    StatusCode::BAD_REQUEST,
                    "INVALID_BUNDLE_ID",
                    "download requires a valid --bundle <bundleId>",
                ));
            }
            let version = req.version.filter(|v| *v >= 1).ok_or_else(|| {
                error_json(
                    StatusCode::BAD_REQUEST,
                    "VERSION_REQUIRED",
                    "download requires --version <N> (>= 1)",
                )
            })?;
            let out_raw = req.out.as_deref().unwrap_or("");
            let out_path = validate_non_symlink_abs_path(out_raw, "--out")?;
            Ok(PreparedHubCall {
                method: Method::GET,
                path_with_query: format!(
                    "/v1/orgs/{org}/team-bundles/{bundle}/versions/{version}/archive"
                ),
                content_type: None,
                body: Vec::new(),
                if_match: None,
                idempotency_key: None,
                download_out: Some(out_path),
            })
        }
        "yank" => {
            let bundle = req.bundle.as_deref().map(str::trim).unwrap_or("");
            if !id_segment_is_safe(bundle) {
                return Err(error_json(
                    StatusCode::BAD_REQUEST,
                    "INVALID_BUNDLE_ID",
                    "yank requires a valid --bundle <bundleId>",
                ));
            }
            let version = req.version.filter(|v| *v >= 1).ok_or_else(|| {
                error_json(
                    StatusCode::BAD_REQUEST,
                    "VERSION_REQUIRED",
                    "yank requires --version <N> (>= 1)",
                )
            })?;
            let reason = req.reason.as_deref().map(str::trim).unwrap_or("");
            let payload = serde_json::to_vec(&json!({ "reason": reason })).map_err(|_| {
                error_json(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "SERIALIZE_ERROR",
                    "Failed to serialize yank payload",
                )
            })?;
            Ok(PreparedHubCall {
                method: Method::POST,
                path_with_query: format!(
                    "/v1/orgs/{org}/team-bundles/{bundle}/versions/{version}/yank"
                ),
                content_type: Some("application/json"),
                body: payload,
                if_match: None,
                idempotency_key: None,
                download_out: None,
            })
        }
        "delete" => {
            let bundle = req.bundle.as_deref().map(str::trim).unwrap_or("");
            if !id_segment_is_safe(bundle) {
                return Err(error_json(
                    StatusCode::BAD_REQUEST,
                    "INVALID_BUNDLE_ID",
                    "delete requires a valid --bundle <bundleId>",
                ));
            }
            let reason = req.reason.as_deref().map(str::trim).unwrap_or("");
            let payload = serde_json::to_vec(&json!({ "reason": reason })).map_err(|_| {
                error_json(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "SERIALIZE_ERROR",
                    "Failed to serialize delete payload",
                )
            })?;
            Ok(PreparedHubCall {
                method: Method::DELETE,
                path_with_query: format!("/v1/orgs/{org}/team-bundles/{bundle}"),
                content_type: Some("application/json"),
                body: payload,
                if_match: None,
                idempotency_key: None,
                download_out: None,
            })
        }
        "claim" => {
            let bundle = req.bundle.as_deref().map(str::trim).unwrap_or("");
            if !id_segment_is_safe(bundle) {
                return Err(error_json(
                    StatusCode::BAD_REQUEST,
                    "INVALID_BUNDLE_ID",
                    "claim requires a valid --bundle <bundleId>",
                ));
            }
            Ok(PreparedHubCall {
                method: Method::POST,
                path_with_query: format!("/v1/orgs/{org}/team-bundles/{bundle}/claim"),
                content_type: None,
                body: Vec::new(),
                if_match: None,
                idempotency_key: None,
                download_out: None,
            })
        }
        other => Err(error_json(
            StatusCode::BAD_REQUEST,
            "UNKNOWN_ACTION",
            &format!("Unsupported team-bundle action: '{other}'"),
        )),
    }
}

async fn sign_pop_headers(
    manager: &HubAccountManager,
    device_id: &str,
    call: &PreparedHubCall,
) -> Result<PopHeaders, (StatusCode, Value)> {
    let timestamp = chrono::Utc::now().timestamp().to_string();
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let body_sha256 = sha256_hex(&call.body);
    let canonical = build_pop_canonical(
        call.method.as_str(),
        &call.path_with_query,
        &timestamp,
        &nonce,
        &body_sha256,
        call.if_match.as_deref(),
        call.idempotency_key.as_deref(),
    );
    let signature = manager
        .sign_device_pop(&canonical)
        .await
        .map_err(|err| map_hub_account_error(&err))?;
    Ok(PopHeaders {
        device_id: device_id.to_string(),
        timestamp,
        nonce,
        signature,
        body_sha256,
    })
}

async fn send_signed_once(
    client: &reqwest::Client,
    manager: &HubAccountManager,
    device_id: &str,
    base_url: &str,
    token: &str,
    call: &PreparedHubCall,
) -> Result<reqwest::Response, (StatusCode, Value)> {
    if crate::egress_restriction::admit_async(crate::egress_restriction::ADMISSION_HOLD_TIMEOUT)
        .await
        .is_err()
    {
        return Err(error_json(
            StatusCode::FORBIDDEN,
            "EGRESS_RESTRICTED",
            crate::proxy_config::MODEL_EGRESS_LOCKED,
        ));
    }

    let pop = sign_pop_headers(manager, device_id, call).await?;
    let url = format!("{base_url}{}", call.path_with_query);
    let mut builder = client
        .request(call.method.clone(), url)
        .bearer_auth(token)
        .header("X-AgenTeam-Device-Id", pop.device_id.as_str())
        .header("X-AgenTeam-Timestamp", pop.timestamp.as_str())
        .header("X-AgenTeam-Nonce", pop.nonce.as_str())
        .header("X-AgenTeam-Signature", pop.signature.as_str());
    if let Some(ct) = call.content_type {
        builder = builder.header("Content-Type", ct);
    }
    if let Some(if_match) = call.if_match.as_deref() {
        builder = builder.header("If-Match", if_match);
    }
    if let Some(idem) = call.idempotency_key.as_deref() {
        builder = builder.header("Idempotency-Key", idem);
    }
    if !call.body.is_empty() {
        builder = builder.body(call.body.clone());
    }

    builder.send().await.map_err(|err| {
        let kind = if err.is_timeout() {
            "timeout"
        } else if err.is_connect() {
            "connect"
        } else {
            "transport"
        };
        crate::ulog_warn!(
            "[hub-team-bundle] Hub request failed path={} kind={}",
            call.path_with_query,
            kind
        );
        error_json(
            StatusCode::BAD_GATEWAY,
            "HUB_TRANSPORT_ERROR",
            &format!("Failed to reach AgenTeam Hub ({kind})"),
        )
    })
}

fn write_archive_atomically(out_path: &Path, bytes: &[u8]) -> Result<(), (StatusCode, Value)> {
    let parent = out_path.parent().ok_or_else(|| {
        error_json(
            StatusCode::BAD_REQUEST,
            "INVALID_PATH",
            "--out path has no parent directory",
        )
    })?;
    fs::create_dir_all(parent).map_err(|err| {
        error_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            "IO_ERROR",
            &format!("Failed to create parent directory: {err}"),
        )
    })?;
    let tmp_name = format!(
        ".team-bundle-{}.tmp",
        uuid::Uuid::new_v4().simple()
    );
    let tmp_path = parent.join(tmp_name);
    if let Err(err) = fs::write(&tmp_path, bytes) {
        let _ = fs::remove_file(&tmp_path);
        return Err(error_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            "IO_ERROR",
            &format!("Failed to write temporary archive: {err}"),
        ));
    }
    if let Err(err) = fs::rename(&tmp_path, out_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(error_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            "IO_ERROR",
            &format!("Failed to atomically move archive into place: {err}"),
        ));
    }
    Ok(())
}

/// Execute one team-bundle proxy call using explicit dependencies (used by both
/// production handler and unit tests).
pub async fn execute_with(
    manager: &HubAccountManager,
    client: &reqwest::Client,
    device_id: &str,
    req: TeamBundleProxyRequest,
) -> (StatusCode, Value) {
    let call = match prepare_hub_call(&req) {
        Ok(call) => call,
        Err(err) => return err,
    };

    let (base_url, token) = match manager.access_token().await {
        Ok(pair) => pair,
        Err(err) => return map_hub_account_error(&err),
    };

    let mut response = match send_signed_once(client, manager, device_id, &base_url, &token, &call)
        .await
    {
        Ok(resp) => resp,
        Err(err) => return err,
    };

    // On 401, refresh the bearer token once and re-sign with a fresh nonce & timestamp.
    if response.status() == reqwest::StatusCode::UNAUTHORIZED {
        let (refreshed_base, refreshed_token) = match manager.refresh_after_rejection(&token).await
        {
            Ok(pair) => pair,
            Err(err) => return map_hub_account_error(&err),
        };
        response = match send_signed_once(
            client,
            manager,
            device_id,
            &refreshed_base,
            &refreshed_token,
            &call,
        )
        .await
        {
            Ok(resp) => resp,
            Err(err) => return err,
        };
    }

    let status = StatusCode::from_u16(response.status().as_u16())
        .unwrap_or(StatusCode::BAD_GATEWAY);
    let etag = response
        .headers()
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let archive_sha_header = response
        .headers()
        .get("x-bundle-archive-sha256")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_ascii_lowercase());
    let manifest_sha_header = response
        .headers()
        .get("x-bundle-manifest-sha256")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_ascii_lowercase());

    let raw_bytes = match response.bytes().await {
        Ok(bytes) => bytes,
        Err(err) => {
            return error_json(
                StatusCode::BAD_GATEWAY,
                "HUB_RESPONSE_READ_FAILED",
                &format!("Failed to read Hub response body: {err}"),
            );
        }
    };

    if !status.is_success() {
        let parsed_err = serde_json::from_slice::<Value>(&raw_bytes).ok();
        let code = parsed_err
            .as_ref()
            .and_then(|v| v.get("code").or_else(|| v.get("error").and_then(|e| e.get("code"))))
            .and_then(Value::as_str)
            .unwrap_or("HUB_REQUEST_FAILED");
        let message = parsed_err
            .as_ref()
            .and_then(|v| {
                v.get("message")
                    .or_else(|| v.get("error").and_then(Value::as_str).map(|_| v.get("error").unwrap()))
                    .or_else(|| v.get("error").and_then(|e| e.get("message")))
            })
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("Hub returned HTTP {}", status.as_u16()));
        return (
            status,
            json!({
                "success": false,
                "ok": false,
                "httpStatus": status.as_u16(),
                "code": code,
                "error": message,
                "details": parsed_err,
            }),
        );
    }

    if let Some(out_path) = call.download_out {
        let actual_sha = sha256_hex(&raw_bytes);
        let expected_sha = match archive_sha_header.as_deref().filter(|s| !s.is_empty()) {
            Some(sha) => sha,
            None => {
                return error_json(
                    StatusCode::BAD_GATEWAY,
                    "ARCHIVE_SHA256_MISSING",
                    "Hub download response is missing required X-Bundle-Archive-Sha256 header",
                );
            }
        };
        if expected_sha != actual_sha {
            return error_json(
                StatusCode::BAD_GATEWAY,
                "ARCHIVE_SHA256_MISMATCH",
                &format!(
                    "Downloaded archive SHA-256 mismatch (expected {expected_sha}, got {actual_sha})"
                ),
            );
        }
        if let Err(err) = write_archive_atomically(&out_path, &raw_bytes) {
            return err;
        }
        return (
            StatusCode::OK,
            json!({
                "success": true,
                "ok": true,
                "outPath": out_path.to_string_lossy(),
                "bytes": raw_bytes.len(),
                "archiveSha256": actual_sha,
                "manifestSha256": manifest_sha_header,
            }),
        );
    }

    let data: Value = if raw_bytes.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&raw_bytes).unwrap_or_else(|_| {
            json!({ "raw": String::from_utf8_lossy(&raw_bytes).to_string() })
        })
    };

    (
        status,
        json!({
            "success": true,
            "ok": true,
            "httpStatus": status.as_u16(),
            "etag": etag,
            "data": data,
        }),
    )
}

/// Resolve the Hub server-issued device UUID stored in `account.json` (`grant.device.id`).
///
/// Never falls back to `crate::device_identity::get_or_create_device_id()` (which is the local
/// installation `client_id` and would fail Hub `AT-TB-POP-1` `X-AgenTeam-Device-Id` validation).
async fn resolve_hub_device_id(
    manager: &HubAccountManager,
) -> Result<String, (StatusCode, Value)> {
    let status = manager.status().await;
    match status.state {
        AccountState::SignedOut => {
            return Err(error_json(
                StatusCode::UNAUTHORIZED,
                codes::SIGNED_OUT,
                "Hub account is signed out; sign in to AgenTeam Hub first",
            ));
        }
        AccountState::NeedsRelogin => {
            return Err(error_json(
                StatusCode::UNAUTHORIZED,
                codes::NEEDS_RELOGIN,
                "Hub session expired; sign in again before accessing team bundles",
            ));
        }
        AccountState::SignedIn => {}
    }
    match status
        .device_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(id) => Ok(id.to_string()),
        None => Err(error_json(
            StatusCode::UNAUTHORIZED,
            codes::NEEDS_RELOGIN,
            "Hub device identity is missing from account state; sign in again",
        )),
    }
}

async fn execute_with_manager(
    manager: &HubAccountManager,
    client: &reqwest::Client,
    req: TeamBundleProxyRequest,
) -> (StatusCode, Value) {
    let device_id = match resolve_hub_device_id(manager).await {
        Ok(id) => id,
        Err(err) => return err,
    };
    execute_with(manager, client, &device_id, req).await
}

/// Entrypoint called by `management_api` (`/api/hub/team-bundle`).
pub async fn execute(req: TeamBundleProxyRequest) -> (StatusCode, Value) {
    let manager = match tauri::async_runtime::spawn_blocking(super::manager).await {
        Ok(Ok(manager)) => manager,
        Ok(Err(err)) => return map_hub_account_error(&err),
        Err(_) => {
            return error_json(
                StatusCode::INTERNAL_SERVER_ERROR,
                codes::INTERNAL,
                "Hub account manager task failed",
            );
        }
    };
    let client = match bundle_http_client() {
        Ok(client) => client,
        Err(err) => {
            return error_json(
                StatusCode::BAD_GATEWAY,
                "HTTP_CLIENT_UNAVAILABLE",
                &format!("Failed to initialize Hub HTTP client: {err}"),
            );
        }
    };
    execute_with_manager(&manager, &client, req).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine as _;
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};

    use crate::hub_account::device_key::{generate_signing_key, public_key_b64, sign_request};

    #[test]
    fn pop_canonical_vector_matches_contract_and_verifies_ed25519() {
        let empty_sha = sha256_hex(b"");
        assert_eq!(
            empty_sha,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );

        let canonical = build_pop_canonical(
            "post",
            "/v1/orgs/agenteam-dev/team-bundles/b-1/versions",
            "1734048000",
            "0123456789abcdef0123456789abcdef",
            &empty_sha,
            Some("\"3\""),
            Some("idem-key-1"),
        );
        assert_eq!(
            canonical,
            concat!(
                "AT-TB-POP-1\n",
                "POST\n",
                "/v1/orgs/agenteam-dev/team-bundles/b-1/versions\n",
                "1734048000\n",
                "0123456789abcdef0123456789abcdef\n",
                "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\n",
                "\"3\"\n",
                "idem-key-1"
            )
        );
        assert!(!canonical.ends_with('\n'));

        let signing_key = generate_signing_key();
        let sig_b64 = sign_request(&signing_key, &canonical);
        let pub_b64 = public_key_b64(&signing_key);

        let pk_bytes: [u8; 32] = URL_SAFE_NO_PAD
            .decode(&pub_b64)
            .unwrap()
            .try_into()
            .unwrap();
        let sig_bytes: [u8; 64] = URL_SAFE_NO_PAD
            .decode(&sig_b64)
            .unwrap()
            .try_into()
            .unwrap();
        let vk = VerifyingKey::from_bytes(&pk_bytes).unwrap();
        let sig = Signature::from_bytes(&sig_bytes);
        assert!(vk.verify(canonical.as_bytes(), &sig).is_ok());
    }

    #[test]
    fn normalize_if_match_quotes_bare_revision_and_preserves_quoted() {
        assert_eq!(normalize_if_match("7"), "\"7\"");
        assert_eq!(normalize_if_match("\"7\""), "\"7\"");
    }

    #[test]
    fn prepare_hub_call_rejects_path_traversal_and_relative_file_paths() {
        let bad_org = TeamBundleProxyRequest {
            action: "list".to_string(),
            org: "../evil".to_string(),
            bundle: None,
            version: None,
            limit: None,
            offset: None,
            file: None,
            out: None,
            if_match: None,
            idempotency_key: None,
            reason: None,
        };
        let (status, body) = prepare_hub_call(&bad_org).err().unwrap();
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "INVALID_ORG");

        let rel_file = TeamBundleProxyRequest {
            action: "push".to_string(),
            org: "agenteam-dev".to_string(),
            bundle: None,
            version: None,
            limit: None,
            offset: None,
            file: Some("relative/bundle.zip".to_string()),
            out: None,
            if_match: None,
            idempotency_key: None,
            reason: None,
        };
        let (status, body) = prepare_hub_call(&rel_file).err().unwrap();
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "INVALID_PATH");
    }

    #[tokio::test]
    async fn retry_after_401_recomputes_fresh_nonce_and_signature() {
        use axum::body::Body;
        use axum::http::HeaderMap;
        use axum::routing::{get, post};
        use axum::Router;
        use std::sync::{Arc, Mutex as StdMutex};

        use crate::hub_account::device_key::MemoryDeviceKeyStore;
        use crate::hub_account::manager::{Clock, DeviceInfo};
        use crate::hub_account::store::{save_file, AccountFile, MemoryVault, TokenSet, TokenVault};

        let seen_nonces: Arc<StdMutex<Vec<String>>> = Arc::new(StdMutex::new(Vec::new()));
        let seen_sigs: Arc<StdMutex<Vec<String>>> = Arc::new(StdMutex::new(Vec::new()));
        let seen_auths: Arc<StdMutex<Vec<String>>> = Arc::new(StdMutex::new(Vec::new()));
        let nonces_for_list = Arc::clone(&seen_nonces);
        let sigs_for_list = Arc::clone(&seen_sigs);
        let auths_for_list = Arc::clone(&seen_auths);

        let app = Router::new()
            .route(
                "/v1/orgs/agenteam-dev/team-bundles",
                get(move |headers: HeaderMap| {
                    let nonces = Arc::clone(&nonces_for_list);
                    let sigs = Arc::clone(&sigs_for_list);
                    let auths = Arc::clone(&auths_for_list);
                    async move {
                        let auth = headers
                            .get("authorization")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        let nonce = headers
                            .get("x-agenteam-nonce")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        let sig = headers
                            .get("x-agenteam-signature")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        nonces.lock().unwrap().push(nonce);
                        sigs.lock().unwrap().push(sig);
                        auths.lock().unwrap().push(auth.clone());

                        if auth == "Bearer at_stale_token" {
                            (
                                StatusCode::UNAUTHORIZED,
                                axum::Json(json!({ "code": "UNAUTHORIZED", "message": "expired" })),
                            )
                        } else {
                            (
                                StatusCode::OK,
                                axum::Json(json!({ "items": [], "total": 0 })),
                            )
                        }
                    }
                }),
            )
            .route(
                "/v1/auth/refresh",
                post(|| async {
                    (
                        StatusCode::OK,
                        axum::Json(json!({
                            "token_type": "Bearer",
                            "access_token": "at_fresh_token",
                            "access_expires_in": 900,
                            "refresh_token": "rt_fresh_token",
                            "refresh_expires_in": 2_592_000
                        })),
                    )
                }),
            )
            .fallback(|| async { (StatusCode::NOT_FOUND, Body::empty()) });

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tauri::async_runtime::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base_url = format!("http://{addr}");
        let temp_dir = tempfile::tempdir().unwrap();
        let account_path = temp_dir.path().join("account.json");
        let now = 1_800_000_000i64;
        save_file(
            &account_path,
            &AccountFile {
                base_url: Some(base_url.clone()),
                state: AccountState::SignedIn,
                user_id: Some("u-1".into()),
                device_id: Some("dev-test-1".into()),
                ..AccountFile::default()
            },
        )
        .unwrap();
        let vault = Arc::new(MemoryVault::default());
        vault
            .save(
                &base_url,
                &TokenSet {
                    access_token: "at_stale_token".into(),
                    access_expires_at: now + 900,
                    refresh_token: "rt_initial_token".into(),
                    refresh_expires_at: now + 2_592_000,
                    pending: None,
                    issued_at: now,
                },
            )
            .unwrap();
        let device_keys = Arc::new(MemoryDeviceKeyStore::default());
        let http = crate::local_http::json_client(Duration::from_secs(10));
        let clock: Clock = Arc::new(move || now);
        let manager = HubAccountManager::new(
            account_path,
            vault,
            http.clone(),
            clock,
            base_url,
            DeviceInfo {
                name: "Test".into(),
                platform: "windows",
                client_id: Some("dev-test-1".into()),
            },
            None,
        )
        .with_device_keys(device_keys);

        let req = TeamBundleProxyRequest {
            action: "list".to_string(),
            org: "agenteam-dev".to_string(),
            bundle: None,
            version: None,
            limit: Some(20),
            offset: Some(0),
            file: None,
            out: None,
            if_match: None,
            idempotency_key: None,
            reason: None,
        };
        let (status, body) = execute_with(&manager, &http, "dev-test-1", req).await;
        server.abort();

        assert_eq!(status, StatusCode::OK, "body={body}");
        assert_eq!(body["success"], true);
        let nonces = seen_nonces.lock().unwrap();
        let sigs = seen_sigs.lock().unwrap();
        let auths = seen_auths.lock().unwrap();
        assert_eq!(nonces.len(), 2, "must attempt once then retry after 401");
        assert_ne!(nonces[0], nonces[1], "401 retry MUST recompute a fresh nonce");
        assert_ne!(sigs[0], sigs[1], "401 retry MUST recompute a fresh signature");
        assert_eq!(auths[0], "Bearer at_stale_token");
        assert_eq!(auths[1], "Bearer at_fresh_token");
    }

    #[tokio::test]
    async fn execute_uses_hub_server_device_id_not_local_client_id() {
        use axum::body::Body;
        use axum::http::HeaderMap;
        use axum::routing::get;
        use axum::Router;
        use std::sync::{Arc, Mutex as StdMutex};

        use crate::hub_account::device_key::MemoryDeviceKeyStore;
        use crate::hub_account::manager::{Clock, DeviceInfo};
        use crate::hub_account::store::{save_file, AccountFile, MemoryVault, TokenSet, TokenVault};

        let seen_device_ids: Arc<StdMutex<Vec<String>>> = Arc::new(StdMutex::new(Vec::new()));
        let ids_for_list = Arc::clone(&seen_device_ids);

        let app = Router::new()
            .route(
                "/v1/orgs/agenteam-dev/team-bundles",
                get(move |headers: HeaderMap| {
                    let ids = Arc::clone(&ids_for_list);
                    async move {
                        let dev_id = headers
                            .get("x-agenteam-device-id")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        ids.lock().unwrap().push(dev_id);
                        (
                            StatusCode::OK,
                            axum::Json(json!({ "items": [], "total": 0 })),
                        )
                    }
                }),
            )
            .fallback(|| async { (StatusCode::NOT_FOUND, Body::empty()) });

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tauri::async_runtime::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base_url = format!("http://{addr}");
        let temp_dir = tempfile::tempdir().unwrap();
        let now = 1_800_000_000i64;
        let http = crate::local_http::json_client(Duration::from_secs(10));
        let clock: Clock = Arc::new(move || now);

        // Case 1: AccountFile.device_id ("hub-device-uuid-999") differs from local client_id.
        let account_path = temp_dir.path().join("account-signed-in.json");
        save_file(
            &account_path,
            &AccountFile {
                base_url: Some(base_url.clone()),
                state: AccountState::SignedIn,
                user_id: Some("u-1".into()),
                device_id: Some("hub-device-uuid-999".into()),
                ..AccountFile::default()
            },
        )
        .unwrap();
        let vault = Arc::new(MemoryVault::default());
        vault
            .save(
                &base_url,
                &TokenSet {
                    access_token: "at_valid_token".into(),
                    access_expires_at: now + 900,
                    refresh_token: "rt_valid_token".into(),
                    refresh_expires_at: now + 2_592_000,
                    pending: None,
                    issued_at: now,
                },
            )
            .unwrap();
        let manager = HubAccountManager::new(
            account_path,
            vault,
            http.clone(),
            Arc::clone(&clock),
            base_url.clone(),
            DeviceInfo {
                name: "Test".into(),
                platform: "windows",
                client_id: Some("local-install-client-id-111".into()),
            },
            None,
        )
        .with_device_keys(Arc::new(MemoryDeviceKeyStore::default()));

        let make_req = || TeamBundleProxyRequest {
            action: "list".to_string(),
            org: "agenteam-dev".to_string(),
            bundle: None,
            version: None,
            limit: None,
            offset: None,
            file: None,
            out: None,
            if_match: None,
            idempotency_key: None,
            reason: None,
        };

        let (status, body) = execute_with_manager(&manager, &http, make_req()).await;
        assert_eq!(status, StatusCode::OK, "body={body}");
        assert_eq!(
            seen_device_ids.lock().unwrap().as_slice(),
            &["hub-device-uuid-999".to_string()],
            "X-AgenTeam-Device-Id MUST come from Hub AccountFile.device_id, never local client_id"
        );

        // Case 2: AccountFile.device_id is None -> reject with needs_relogin, zero network call.
        let missing_dev_path = temp_dir.path().join("account-missing-dev.json");
        save_file(
            &missing_dev_path,
            &AccountFile {
                base_url: Some(base_url.clone()),
                state: AccountState::SignedIn,
                user_id: Some("u-1".into()),
                device_id: None,
                ..AccountFile::default()
            },
        )
        .unwrap();
        let missing_manager = HubAccountManager::new(
            missing_dev_path,
            Arc::new(MemoryVault::default()),
            http.clone(),
            Arc::clone(&clock),
            base_url.clone(),
            DeviceInfo {
                name: "Test".into(),
                platform: "windows",
                client_id: Some("local-install-client-id-111".into()),
            },
            None,
        )
        .with_device_keys(Arc::new(MemoryDeviceKeyStore::default()));

        let (status, body) = execute_with_manager(&missing_manager, &http, make_req()).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body["code"], codes::NEEDS_RELOGIN);

        // Case 3: SignedOut -> reject with signed_out.
        let signed_out_path = temp_dir.path().join("account-signed-out.json");
        let signed_out_manager = HubAccountManager::new(
            signed_out_path,
            Arc::new(MemoryVault::default()),
            http.clone(),
            clock,
            base_url,
            DeviceInfo {
                name: "Test".into(),
                platform: "windows",
                client_id: Some("local-install-client-id-111".into()),
            },
            None,
        )
        .with_device_keys(Arc::new(MemoryDeviceKeyStore::default()));

        let (status, body) = execute_with_manager(&signed_out_manager, &http, make_req()).await;
        server.abort();
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body["code"], codes::SIGNED_OUT);
        assert_eq!(seen_device_ids.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn download_requires_and_verifies_archive_sha256_header() {
        use axum::body::Body;
        use axum::http::header::HeaderName;
        use axum::http::{HeaderValue, Response};
        use axum::routing::get;
        use axum::Router;
        use std::sync::Arc;

        use crate::hub_account::device_key::MemoryDeviceKeyStore;
        use crate::hub_account::manager::{Clock, DeviceInfo};
        use crate::hub_account::store::{save_file, AccountFile, MemoryVault, TokenSet, TokenVault};

        let archive_bytes: &'static [u8] = b"PK\x03\x04fake-zip-archive-bytes";
        let expected_sha = sha256_hex(archive_bytes);
        let sha_for_ok = expected_sha.clone();

        let app = Router::new()
            .route(
                "/v1/orgs/agenteam-dev/team-bundles/b-missing/versions/1/archive",
                get(move || async move {
                    Response::builder()
                        .status(StatusCode::OK)
                        .body(Body::from(archive_bytes))
                        .unwrap()
                }),
            )
            .route(
                "/v1/orgs/agenteam-dev/team-bundles/b-ok/versions/1/archive",
                get(move || {
                    let sha = sha_for_ok.clone();
                    async move {
                        Response::builder()
                            .status(StatusCode::OK)
                            .header(
                                HeaderName::from_static("x-bundle-archive-sha256"),
                                HeaderValue::from_str(&sha).unwrap(),
                            )
                            .body(Body::from(archive_bytes))
                            .unwrap()
                    }
                }),
            )
            .fallback(|| async { (StatusCode::NOT_FOUND, Body::empty()) });

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tauri::async_runtime::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base_url = format!("http://{addr}");
        let temp_dir = tempfile::tempdir().unwrap();
        let account_path = temp_dir.path().join("account.json");
        let now = 1_800_000_000i64;
        save_file(
            &account_path,
            &AccountFile {
                base_url: Some(base_url.clone()),
                state: AccountState::SignedIn,
                user_id: Some("u-1".into()),
                device_id: Some("hub-device-uuid-dl".into()),
                ..AccountFile::default()
            },
        )
        .unwrap();
        let vault = Arc::new(MemoryVault::default());
        vault
            .save(
                &base_url,
                &TokenSet {
                    access_token: "at_dl_token".into(),
                    access_expires_at: now + 900,
                    refresh_token: "rt_dl_token".into(),
                    refresh_expires_at: now + 2_592_000,
                    pending: None,
                    issued_at: now,
                },
            )
            .unwrap();
        let http = crate::local_http::json_client(Duration::from_secs(10));
        let clock: Clock = Arc::new(move || now);
        let manager = HubAccountManager::new(
            account_path,
            vault,
            http.clone(),
            clock,
            base_url,
            DeviceInfo {
                name: "Test".into(),
                platform: "windows",
                client_id: Some("local-client-id".into()),
            },
            None,
        )
        .with_device_keys(Arc::new(MemoryDeviceKeyStore::default()));

        let missing_out = temp_dir.path().join("missing-header.zip");
        let (status, body) = execute_with_manager(
            &manager,
            &http,
            TeamBundleProxyRequest {
                action: "download".to_string(),
                org: "agenteam-dev".to_string(),
                bundle: Some("b-missing".to_string()),
                version: Some(1),
                limit: None,
                offset: None,
                file: None,
                out: Some(missing_out.to_string_lossy().to_string()),
                if_match: None,
                idempotency_key: None,
                reason: None,
            },
        )
        .await;
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert_eq!(body["code"], "ARCHIVE_SHA256_MISSING");
        assert!(!missing_out.exists());

        let ok_out = temp_dir.path().join("verified.zip");
        let (status, body) = execute_with_manager(
            &manager,
            &http,
            TeamBundleProxyRequest {
                action: "download".to_string(),
                org: "agenteam-dev".to_string(),
                bundle: Some("b-ok".to_string()),
                version: Some(1),
                limit: None,
                offset: None,
                file: None,
                out: Some(ok_out.to_string_lossy().to_string()),
                if_match: None,
                idempotency_key: None,
                reason: None,
            },
        )
        .await;
        server.abort();
        assert_eq!(status, StatusCode::OK, "body={body}");
        assert_eq!(body["archiveSha256"], expected_sha);
        assert_eq!(fs::read(&ok_out).unwrap(), archive_bytes);
    }
}
