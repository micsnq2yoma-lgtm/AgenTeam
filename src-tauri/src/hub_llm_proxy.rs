//! Local loopback gateway for organization models (ISS-008 §4).
//!
//! The Sidecar points the Claude Agent SDK at
//! `http://127.0.0.1:<mgmt>/api/hub/llm/<slug>` with `ANTHROPIC_CUSTOM_HEADERS`
//! carrying only the *Sidecar identity* (never the Hub bearer). This module
//! authenticates that identity, then per request:
//!
//! 1. reads the current Hub access token from the account manager (OS Keychain
//!    backed, refreshed ahead of expiry, one single-flight refresh on `401`);
//! 2. hashes the body and signs `METHOD\nPATH\nTS\nNONCE\nSHA256` with the
//!    keychain Ed25519 device key (Device PoP);
//! 3. streams the request to `{hub}/v1/orgs/<slug>/llm/anthropic/<path>` and
//!    streams the SSE answer back chunk-for-chunk with no rebuffering.
//!
//! The Hub bearer lives only in this process for the duration of the forward.

use std::io::Write as _;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::Path;
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::Response;
use flate2::{write::GzEncoder, Compression};
use serde_json::json;

use crate::hub_account::types::{codes, HubAccountError};
use crate::hub_account::HubAccountManager;

/// The Sidecar identity headers the SDK carries (set by the Sidecar, not the
/// user). The generation header is validated by
/// [`crate::management_api::validate_current_sidecar_request`].
const SIDECAR_ID_HEADER: &str = "x-agenteam-sidecar-id";
/// SSE requests may legitimately carry multi-megabyte conversation history.
pub const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
/// Payloads at or above 4 KiB are automatically gzip-compressed before signing
/// and transmission (only when compression strictly shrinks the wire size).
const GZIP_MIN_BODY_BYTES: usize = 4096;
/// Cross-border connection and streaming budgets (aligned with Hub Caddy
/// `dial_timeout 15s` and `response_header_timeout 180s`; no total timeout so
/// long reasoning streams can run to completion).
const GATEWAY_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const GATEWAY_READ_TIMEOUT: Duration = Duration::from_secs(180);
const GATEWAY_POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
const GATEWAY_TCP_KEEPALIVE: Duration = Duration::from_secs(30);
/// Headers forwarded from the SDK to the Hub (everything else is dropped).
const FORWARD_REQUEST_HEADERS: &[&str] = &["content-type", "anthropic-version", "anthropic-beta"];
/// Response headers that matter to the SDK (SSE content type and backpressure).
const FORWARD_RESPONSE_HEADERS: &[&str] = &[
    "content-type",
    "cache-control",
    "retry-after",
    "request-id",
    "x-request-id",
    "anthropic-version",
];

fn slug_is_safe(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 64
        && slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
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

fn anthropic_error(status: StatusCode, code: &str, message: &str) -> Response {
    let error_type = match status {
        StatusCode::UNAUTHORIZED => "authentication_error",
        StatusCode::TOO_MANY_REQUESTS => "rate_limit_error",
        _ => "api_error",
    };
    let body = json!({
        "type": "error",
        "error": { "type": error_type, "code": code, "message": message },
    });
    let mut response = Response::new(Body::from(
        serde_json::to_string(&body).unwrap_or_else(|_| "{}".to_string()),
    ));
    *response.status_mut() = status;
    response.headers_mut().insert("x-should-retry", HeaderValue::from_static("false"));
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn hub_error_response(error: &HubAccountError) -> Response {
    match error.code.as_str() {
        codes::SIGNED_OUT | codes::NEEDS_RELOGIN => {
            anthropic_error(StatusCode::UNAUTHORIZED, &error.code, &error.message)
        }
        codes::NETWORK => anthropic_error(
            StatusCode::BAD_GATEWAY,
            "upstream_unavailable",
            "无法连接 AgenTeam Hub",
        ),
        _ => anthropic_error(StatusCode::SERVICE_UNAVAILABLE, &error.code, &error.message),
    }
}

static GATEWAY_CLIENT: LazyLock<Mutex<Option<(String, reqwest::Client)>>> =
    LazyLock::new(|| Mutex::new(None));

fn resolve_cached_client<T: Clone>(
    cache: &Mutex<Option<(String, T)>>,
    fingerprint: &str,
    build: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let mut guard = cache
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some((_, cached_val)) = guard.as_ref().filter(|(fp, _)| fp == fingerprint) {
        return Ok(cached_val.clone());
    }
    let built = build()?;
    *guard = Some((fingerprint.to_string(), built.clone()));
    Ok(built)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct WireBody {
    bytes: Bytes,
    gzipped: bool,
}

/// Prepare the exact wire payload sent to the Hub LLM gateway.
///
/// Payloads `< 4 KiB` stay uncompressed. Payloads `>= 4 KiB` are compressed
/// with standard RFC 1952 gzip and sent with `Content-Encoding: gzip` only when
/// the compressed payload is strictly smaller than the original bytes.
fn prepare_wire_body(raw: Bytes) -> WireBody {
    if raw.len() < GZIP_MIN_BODY_BYTES {
        return WireBody {
            bytes: raw,
            gzipped: false,
        };
    }
    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    if encoder.write_all(&raw).is_ok() {
        if let Ok(compressed) = encoder.finish() {
            if compressed.len() < raw.len() {
                return WireBody {
                    bytes: Bytes::from(compressed),
                    gzipped: true,
                };
            }
        }
    }
    WireBody {
        bytes: raw,
        gzipped: false,
    }
}

/// Build `(body_sha256, canonical)` for Device PoP signing over the exact
/// `wire_bytes` transmitted on the wire (ISS-008 §3 + gzip contract §1).
fn build_pop_canonical(
    method: &Method,
    upstream_path: &str,
    timestamp: &str,
    nonce: &str,
    wire_bytes: &[u8],
) -> (String, String) {
    let body_sha256 = sha256_hex(wire_bytes);
    let canonical = format!(
        "{}\n{}\n{}\n{}\n{}",
        method.as_str(),
        upstream_path,
        timestamp,
        nonce,
        body_sha256
    );
    (body_sha256, canonical)
}

fn is_anthropic_error_json(content_type: Option<&str>, body: &[u8]) -> bool {
    let ct_is_json = content_type
        .map(|ct| ct.to_ascii_lowercase().contains("application/json"))
        .unwrap_or(false);
    if !ct_is_json || body.is_empty() {
        return false;
    }
    serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .and_then(|value| {
            value
                .get("type")
                .and_then(serde_json::Value::as_str)
                .map(|kind| kind == "error")
        })
        .unwrap_or(false)
}

/// Normalize bare reverse-proxy `502` / `504` responses (HTML, plain text, or
/// empty body) into a structured Anthropic error JSON so the SDK surfaces a
/// clear message instead of crashing with an opaque exit code.
fn normalize_gateway_error_response(
    status: StatusCode,
    content_type: Option<&str>,
    body: &[u8],
) -> Option<Response> {
    if status != StatusCode::BAD_GATEWAY && status != StatusCode::GATEWAY_TIMEOUT {
        return None;
    }
    if is_anthropic_error_json(content_type, body) {
        return None;
    }
    let (code, message) = match status {
        StatusCode::GATEWAY_TIMEOUT => (
            "upstream_gateway_timeout",
            "组织模型网关响应超时（HTTP 504），请检查网络连接或尝试开启新轮次",
        ),
        _ => (
            "upstream_bad_gateway",
            "组织模型网关瞬时不可用（HTTP 502），请稍后重试或尝试开启新轮次",
        ),
    };
    Some(anthropic_error(status, code, message))
}

fn transport_error_response(is_timeout: bool) -> Response {
    if is_timeout {
        anthropic_error(
            StatusCode::GATEWAY_TIMEOUT,
            "upstream_timeout",
            "组织模型网关请求超时，请检查网络连接或尝试开启新轮次",
        )
    } else {
        anthropic_error(
            StatusCode::BAD_GATEWAY,
            "upstream_unavailable",
            "组织模型网关暂不可用或连接中断，请检查网络连接后重试",
        )
    }
}

fn build_gateway_client_builder() -> reqwest::ClientBuilder {
    #[allow(clippy::disallowed_methods)]
    // External host (not a local Sidecar): the localhost builder rule does not
    // apply; this follows the user's general proxy settings.
    // `http1_only` avoids HTTP/2 single-connection head-of-line stalls across
    // cross-border links when multiple agents stream concurrently; short idle
    // timeout + TCP keepalive evict half-open NAT sockets before reuse.
    reqwest::Client::builder()
        .retry(reqwest::retry::never())
        .http1_only()
        .connect_timeout(GATEWAY_CONNECT_TIMEOUT)
        .read_timeout(GATEWAY_READ_TIMEOUT)
        .pool_idle_timeout(GATEWAY_POOL_IDLE_TIMEOUT)
        .tcp_keepalive(GATEWAY_TCP_KEEPALIVE)
        .tcp_nodelay(true)
        .redirect(reqwest::redirect::Policy::none())
}

/// Dynamic proxy-aware client: Hub traffic follows the user's current general
/// proxy configuration and automatically rebuilds whenever `proxySettings`
/// changes, keeping a 15 s connect budget, a 180 s read budget, 30 s idle pool
/// eviction + TCP keepalive, HTTP/1.1 per-stream isolation, and **no total
/// timeout** so long reasoning streams can finish.
fn gateway_client() -> Result<reqwest::Client, String> {
    let fingerprint = crate::proxy_config::general_proxy_config_fingerprint()?;
    resolve_cached_client(&GATEWAY_CLIENT, &fingerprint, || {
        crate::proxy_config::build_client_with_proxy(build_gateway_client_builder())
    })
}

fn check_egress_admission_result(verdict: Result<Option<std::net::IpAddr>, String>) -> Result<(), Response> {
    match verdict {
        Ok(_) => Ok(()),
        Err(_) => Err(anthropic_error(
            StatusCode::FORBIDDEN,
            "egress_restricted",
            crate::proxy_config::MODEL_EGRESS_LOCKED,
        )),
    }
}

async fn admit_hub_llm_egress() -> Result<(), Response> {
    let verdict =
        crate::egress_restriction::admit_async(crate::egress_restriction::ADMISSION_HOLD_TIMEOUT)
            .await;
    check_egress_admission_result(verdict)
}

struct ForwardRequest<'a> {
    operation_id: &'a str,
    method: Method,
    upstream_path: &'a str,
    query: Option<&'a str>,
    headers: &'a HeaderMap,
    body: Bytes,
    content_encoding_gzip: bool,
}

#[derive(Clone)]
struct NotSubmitted;

// Hub Authed rejects invalid_token before entering the LLM route. Reject
// generic upstream 401s, including Anthropic authentication_error envelopes.
fn rejected_before_forward(body: &[u8]) -> bool {
    serde_json::from_slice::<serde_json::Value>(body).is_ok_and(|v| {
        v.get("type").is_none() && v["error"]["code"] == "invalid_token"
            && v["error"]["message"] == "token is invalid, expired or revoked"
    })
}

async fn forward(
    manager: &HubAccountManager,
    base: &str,
    token: &str,
    request: ForwardRequest<'_>,
) -> Result<reqwest::Response, Response> {
    admit_hub_llm_egress().await?;
    let client = gateway_client().map_err(|message| {
        crate::ulog_warn!("[hub-llm-proxy] gateway client unavailable: {}", message);
        anthropic_error(
            StatusCode::BAD_GATEWAY,
            "upstream_unavailable",
            "组织模型网关暂不可用",
        )
    })?;

    let timestamp = chrono::Utc::now().timestamp().to_string();
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let (body_sha256, canonical) = build_pop_canonical(
        &request.method,
        request.upstream_path,
        &timestamp,
        &nonce,
        &request.body,
    );
    let signature = manager
        .sign_device_pop(&canonical)
        .await
        .map_err(|error| hub_error_response(&error))?;

    let url = match request.query {
        Some(query) => format!("{base}{}?{query}", request.upstream_path),
        None => format!("{base}{}", request.upstream_path),
    };
    let mut outgoing = client
        .request(request.method.clone(), url)
        .bearer_auth(token)
        .header("x-operation-id", request.operation_id)
        .header("x-hub-timestamp", timestamp.as_str())
        .header("x-hub-nonce", nonce.as_str())
        .header("x-hub-body-sha256", body_sha256.as_str())
        .header("x-hub-device-sig", signature.as_str());
    if request.content_encoding_gzip {
        outgoing = outgoing.header(header::CONTENT_ENCODING, "gzip");
    }
    outgoing = outgoing.body(request.body);
    for name in FORWARD_REQUEST_HEADERS {
        if let Some(value) = request.headers.get(*name) {
            outgoing = outgoing.header(*name, value.clone());
        }
    }

    match outgoing.send().await {
        Ok(response) => Ok(response),
        Err(error) => {
            crate::ulog_info!(
                "[hub-llm-proxy] hub request failed path={} kind={}",
                request.upstream_path,
                if error.is_timeout() {
                    "timeout"
                } else if error.is_connect() {
                    "connect"
                } else {
                    "transport"
                }
            );
            let mut response = transport_error_response(error.is_timeout());
            if error.is_connect() {
                GATEWAY_CLIENT.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take();
                response.extensions_mut().insert(NotSubmitted);
            }
            Err(response)
        }
    }
}

async fn upstream_response(upstream: reqwest::Response) -> Response {
    let status = upstream.status();
    // A quota rejection means the settings card's percentage is stale; refresh
    // the catalogue in the background (Rust throttles this).
    if status == StatusCode::TOO_MANY_REQUESTS && !crate::qa_sandbox::is_qa_sandbox() {
        crate::hub_account::llm::spawn_sync();
    }
    let forwarded: Vec<(axum::http::HeaderName, HeaderValue)> = upstream
        .headers()
        .iter()
        .filter(|(name, _)| FORWARD_RESPONSE_HEADERS.contains(&name.as_str()))
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect();
    if status == StatusCode::BAD_GATEWAY || status == StatusCode::GATEWAY_TIMEOUT {
        let content_type = upstream
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        let body_bytes = upstream.bytes().await.unwrap_or_default();
        if let Some(normalized) =
            normalize_gateway_error_response(status, content_type.as_deref(), &body_bytes)
        {
            crate::ulog_warn!(
                "[hub-llm-proxy] normalized non-JSON upstream gateway error status={} body_len={}",
                status.as_u16(),
                body_bytes.len()
            );
            return normalized;
        }
        let mut response = Response::new(Body::from(body_bytes));
        *response.status_mut() = status;
        response.headers_mut().insert("x-should-retry", HeaderValue::from_static("false"));
        for (name, value) in forwarded {
            response.headers_mut().insert(name, value);
        }
        return response;
    }
    // `bytes_stream` hands each decoded chunk straight to the SDK; the body is
    // never assembled in memory on this side of the hop.
    let mut response = Response::new(Body::from_stream(upstream.bytes_stream()));
    *response.status_mut() = status;
    response.headers_mut().insert("x-should-retry", HeaderValue::from_static("false"));
    for (name, value) in forwarded {
        response.headers_mut().insert(name, value);
    }
    response
}

async fn proxy_inner(
    slug: String,
    tail: String,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !slug_is_safe(&slug) {
        return anthropic_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "无效的组织标识",
        );
    }
    let sidecar_id = headers
        .get(SIDECAR_ID_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let Some(sidecar_id) = sidecar_id else {
        return anthropic_error(
            StatusCode::UNAUTHORIZED,
            "sidecar_unauthorized",
            "Sidecar identity is required",
        );
    };
    if crate::management_api::validate_current_sidecar_request(&headers, sidecar_id).is_err() {
        return anthropic_error(
            StatusCode::UNAUTHORIZED,
            "sidecar_unauthorized",
            "Sidecar identity is no longer current",
        );
    }
    if method != Method::POST && method != Method::GET {
        return anthropic_error(
            StatusCode::METHOD_NOT_ALLOWED,
            "invalid_request",
            "Unsupported method",
        );
    }

    let manager = match tauri::async_runtime::spawn_blocking(crate::hub_account::manager).await {
        Ok(Ok(manager)) => manager,
        _ => {
            return anthropic_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "hub_unavailable",
                "AgenTeam 账号服务不可用",
            )
        }
    };
    let status = manager.status().await;
    if status.state == crate::hub_account::types::AccountState::NeedsRelogin {
        return anthropic_error(StatusCode::UNAUTHORIZED, codes::NEEDS_RELOGIN, "组织登录已失效，请重新登录");
    }
    if status.state != crate::hub_account::types::AccountState::SignedIn
        || !status.teams.iter().any(|team| team.slug == slug)
    {
        return anthropic_error(
            StatusCode::FORBIDDEN,
            "permission_error",
            "Organization membership required",
        );
    }
    let (base, token) = match manager.access_token().await {
        Ok(pair) => pair,
        Err(error) => return hub_error_response(&error),
    };

    let tail = tail.trim_start_matches('/');
    let upstream_path = format!("/v1/orgs/{slug}/llm/anthropic/{tail}");
    let query = uri.query();
    let wire_body = prepare_wire_body(body);
    let operation_id = uuid::Uuid::new_v4().to_string();
    let request = || ForwardRequest {
        operation_id: &operation_id,
        method: method.clone(),
        upstream_path: &upstream_path,
        query,
        headers: &headers,
        body: wire_body.bytes.clone(),
        content_encoding_gzip: wire_body.gzipped,
    };

    let (base, token) = match forward(&manager, &base, &token, request()).await {
        Ok(response) if response.status() == StatusCode::UNAUTHORIZED => {
            let body = response.bytes().await.unwrap_or_default();
            if !rejected_before_forward(&body) {
                return anthropic_error(StatusCode::UNAUTHORIZED, "authentication_error", "组织模型认证失败");
            }
            match manager.refresh_after_rejection(&token).await {
                Ok(pair) => pair,
                Err(error) => return hub_error_response(&error),
            }
        }
        Err(response) if response.extensions().get::<NotSubmitted>().is_some() => {
            tokio::time::sleep(Duration::from_millis(200)).await;
            (base, token)
        }
        Ok(response) => return upstream_response(response).await,
        Err(response) => return response,
    };
    let current = manager.status().await;
    if current.generation != status.generation || !current.teams.iter().any(|team| team.slug == slug) {
        return anthropic_error(StatusCode::FORBIDDEN, "permission_error", "组织身份已变更");
    }
    match forward(&manager, &base, &token, request()).await {
        Ok(response) => upstream_response(response).await,
        Err(response) => response,
    }
}

/// `POST /api/hub/llm/{org_slug}/{*path}` — SDK `/v1/messages` and friends.
pub async fn proxy(
    Path((slug, tail)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    proxy_inner(slug, tail, method, uri, headers, body).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_hub_auth_rejection_permits_replay() {
        assert!(!rejected_before_forward(b"Unauthorized"));
        assert!(!rejected_before_forward(br#"{"error":{"code":"invalid_token"}}"#));
        assert!(rejected_before_forward(br#"{"error":{"code":"invalid_token","message":"token is invalid, expired or revoked"}}"#));
    }

    #[test]
    fn sha256_hex_matches_known_vector() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn slugs_reject_path_traversal() {
        assert!(slug_is_safe("eentmzk"));
        assert!(slug_is_safe("team-1_a"));
        assert!(!slug_is_safe("../etc"));
        assert!(!slug_is_safe("org/other"));
        assert!(!slug_is_safe(""));
    }

    #[test]
    fn gateway_client_rebuilds_when_proxy_fingerprint_changes() {
        let cache: Mutex<Option<(String, usize)>> = Mutex::new(None);
        let mut builds = 0usize;

        let c1 = resolve_cached_client(&cache, "inherited", || {
            builds += 1;
            Ok(builds)
        })
        .unwrap();
        let c2 = resolve_cached_client(&cache, "inherited", || {
            builds += 1;
            Ok(builds)
        })
        .unwrap();
        assert_eq!(c1, 1);
        assert_eq!(c2, 1);

        // Changing proxy configuration must rebuild instead of serving a stale client.
        let c3 = resolve_cached_client(&cache, "agenteam:http://127.0.0.1:7890", || {
            builds += 1;
            Ok(builds)
        })
        .unwrap();
        assert_eq!(c3, 2);

        let c4 = resolve_cached_client(&cache, "agenteam:socks5://127.0.0.1:1080", || {
            builds += 1;
            Ok(builds)
        })
        .unwrap();
        assert_eq!(c4, 3);
    }

    #[test]
    fn egress_admission_rejection_returns_403_egress_restricted() {
        assert!(check_egress_admission_result(Ok(None)).is_ok());
        assert!(check_egress_admission_result(Ok(Some("1.1.1.1".parse().unwrap()))).is_ok());
        let resp = check_egress_admission_result(Err("egress_restriction_locked".into()))
            .expect_err("locked egress must refuse hub llm forwarding");
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    }

    #[test]
    fn small_body_under_4kib_stays_uncompressed_and_pops_raw_bytes() {
        let raw = Bytes::from_static(br#"{"model":"deepseek-flash","messages":[{"role":"user","content":"hi"}]}"#);
        assert!(raw.len() < GZIP_MIN_BODY_BYTES);
        let wire = prepare_wire_body(raw.clone());
        assert!(!wire.gzipped);
        assert_eq!(wire.bytes, raw);

        let (body_sha, canonical) = build_pop_canonical(
            &Method::POST,
            "/v1/orgs/eentmzk/llm/anthropic/v1/messages",
            "1734172800",
            "nonce123",
            &wire.bytes,
        );
        assert_eq!(body_sha, sha256_hex(&raw));
        assert!(canonical.ends_with(&body_sha));
    }

    #[test]
    fn large_json_body_auto_gzips_roundtrips_and_pops_wire_bytes() {
        use std::io::Read as _;

        use ed25519_dalek::{Signer as _, SigningKey, Verifier as _};
        use flate2::read::GzDecoder;

        // Simulate a ~176 KiB multi-turn Anthropic JSON payload.
        let chunk = r#"{"role":"user","content":"请分析以下临床排班数据并输出结构化建议：手术间 01-20 均满负荷运行，请核对交接班记录与备班安排。"}"#;
        let mut payload = String::from(r#"{"model":"deepseek-v4-pro","messages":["#);
        for i in 0..1200 {
            if i > 0 {
                payload.push(',');
            }
            payload.push_str(chunk);
        }
        payload.push_str("]}");
        let raw = Bytes::from(payload.into_bytes());
        assert!(raw.len() >= 170 * 1024, "expected >= 170 KiB payload, got {}", raw.len());

        let wire = prepare_wire_body(raw.clone());
        assert!(wire.gzipped, "large JSON payload must be gzip-compressed");
        assert!(
            wire.bytes.len() * 4 < raw.len(),
            "expected significant gzip ratio, raw={} wire={}",
            raw.len(),
            wire.bytes.len()
        );

        // Decompress and verify 100% byte-for-byte identity with original JSON.
        let mut decoder = GzDecoder::new(wire.bytes.as_ref());
        let mut decompressed = Vec::new();
        decoder.read_to_end(&mut decompressed).unwrap();
        assert_eq!(decompressed, raw.as_ref());

        // Verify Device PoP signature binds to exact compressed wire_bytes (not raw_bytes).
        let (wire_sha, wire_canonical) = build_pop_canonical(
            &Method::POST,
            "/v1/orgs/eentmzk/llm/anthropic/v1/messages",
            "1734172800",
            "nonce456",
            &wire.bytes,
        );
        assert_eq!(wire_sha, sha256_hex(&wire.bytes));
        assert_ne!(wire_sha, sha256_hex(&raw));

        let signing_key = SigningKey::from_bytes(&[7u8; 32]);
        let verifying_key = signing_key.verifying_key();
        let signature = signing_key.sign(wire_canonical.as_bytes());
        assert!(verifying_key
            .verify(wire_canonical.as_bytes(), &signature)
            .is_ok());

        let (_, raw_canonical) = build_pop_canonical(
            &Method::POST,
            "/v1/orgs/eentmzk/llm/anthropic/v1/messages",
            "1734172800",
            "nonce456",
            &raw,
        );
        assert!(verifying_key
            .verify(raw_canonical.as_bytes(), &signature)
            .is_err());
    }

    #[test]
    fn incompressible_large_body_falls_back_to_plain_bytes() {
        // Deterministic pseudo-random bytes (xorshift64) that gzip cannot shrink.
        let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut raw_vec = Vec::with_capacity(8192);
        for _ in 0..(8192 / 8) {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            raw_vec.extend_from_slice(&state.to_le_bytes());
        }
        let raw = Bytes::from(raw_vec);
        let wire = prepare_wire_body(raw.clone());
        assert!(
            !wire.gzipped,
            "incompressible payload must fall back to plain bytes"
        );
        assert_eq!(wire.bytes, raw);
    }

    #[tokio::test]
    async fn gateway_502_504_and_timeouts_return_structured_anthropic_error_json() {
        // 1. Bare reverse-proxy HTML 502 -> structured Anthropic JSON.
        let resp_502 = normalize_gateway_error_response(
            StatusCode::BAD_GATEWAY,
            Some("text/html; charset=utf-8"),
            b"<html><body>502 Bad Gateway</body></html>",
        )
        .expect("bare HTML 502 must be normalized");
        assert_eq!(resp_502.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(
            resp_502.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()),
            Some("application/json")
        );
        let body_502 = axum::body::to_bytes(resp_502.into_body(), 64 * 1024)
            .await
            .unwrap();
        let json_502: serde_json::Value = serde_json::from_slice(&body_502).unwrap();
        assert_eq!(json_502["type"], "error");
        assert_eq!(json_502["error"]["type"], "api_error");
        assert_eq!(json_502["error"]["code"], "upstream_bad_gateway");
        assert!(json_502["error"]["message"].as_str().unwrap().contains("502"));

        // 2. Empty 504 -> structured Anthropic JSON.
        let resp_504 = normalize_gateway_error_response(StatusCode::GATEWAY_TIMEOUT, None, b"")
            .expect("empty 504 must be normalized");
        assert_eq!(resp_504.status(), StatusCode::GATEWAY_TIMEOUT);
        let body_504 = axum::body::to_bytes(resp_504.into_body(), 64 * 1024)
            .await
            .unwrap();
        let json_504: serde_json::Value = serde_json::from_slice(&body_504).unwrap();
        assert_eq!(json_504["type"], "error");
        assert_eq!(json_504["error"]["type"], "api_error");
        assert_eq!(json_504["error"]["code"], "upstream_gateway_timeout");
        assert!(json_504["error"]["message"].as_str().unwrap().contains("504"));

        // 3. Valid Anthropic error JSON on 502 is preserved as-is (returns None).
        let already_structured = br#"{"type":"error","error":{"type":"api_error","message":"upstream custom"}}"#;
        assert!(normalize_gateway_error_response(
            StatusCode::BAD_GATEWAY,
            Some("application/json"),
            already_structured,
        )
        .is_none());

        // 4. Client timeout transport error -> structured 504 Anthropic JSON.
        let resp_timeout = transport_error_response(true);
        assert_eq!(resp_timeout.status(), StatusCode::GATEWAY_TIMEOUT);
        let body_timeout = axum::body::to_bytes(resp_timeout.into_body(), 64 * 1024)
            .await
            .unwrap();
        let json_timeout: serde_json::Value = serde_json::from_slice(&body_timeout).unwrap();
        assert_eq!(json_timeout["type"], "error");
        assert_eq!(json_timeout["error"]["type"], "api_error");
        assert_eq!(json_timeout["error"]["code"], "upstream_timeout");

        // 5. Client disconnect/transport error -> structured 502 Anthropic JSON.
        let resp_conn = transport_error_response(false);
        assert_eq!(resp_conn.status(), StatusCode::BAD_GATEWAY);
        let body_conn = axum::body::to_bytes(resp_conn.into_body(), 64 * 1024)
            .await
            .unwrap();
        let json_conn: serde_json::Value = serde_json::from_slice(&body_conn).unwrap();
        assert_eq!(json_conn["type"], "error");
        assert_eq!(json_conn["error"]["type"], "api_error");
        assert_eq!(json_conn["error"]["code"], "upstream_unavailable");
    }

    #[test]
    fn gateway_client_builder_configures_cross_border_http1_client() {
        let client = build_gateway_client_builder().build();
        assert!(client.is_ok(), "gateway client builder must succeed: {:?}", client.err());
    }
}
