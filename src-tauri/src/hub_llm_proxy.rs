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

use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::Path;
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::Response;
use serde_json::json;

use crate::hub_account::types::{codes, HubAccountError};
use crate::hub_account::HubAccountManager;

/// The Sidecar identity headers the SDK carries (set by the Sidecar, not the
/// user). The generation header is validated by
/// [`crate::management_api::validate_current_sidecar_request`].
const SIDECAR_ID_HEADER: &str = "x-agenteam-sidecar-id";
/// SSE requests may legitimately carry multi-megabyte conversation history.
pub const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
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

/// Dynamic proxy-aware client: Hub traffic follows the user's current general
/// proxy configuration and automatically rebuilds whenever `proxySettings`
/// changes, keeping a 10 s connect budget, a 90 s read budget, and **no total
/// timeout** so long reasoning streams can finish.
fn gateway_client() -> Result<reqwest::Client, String> {
    let fingerprint = crate::proxy_config::general_proxy_config_fingerprint()?;
    resolve_cached_client(&GATEWAY_CLIENT, &fingerprint, || {
        #[allow(clippy::disallowed_methods)]
        // External host (not a local Sidecar): the localhost builder rule
        // does not apply; this follows the user's general proxy settings.
        let builder = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(90))
            .tcp_nodelay(true)
            .redirect(reqwest::redirect::Policy::none());
        crate::proxy_config::build_client_with_proxy(builder)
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
    method: Method,
    upstream_path: &'a str,
    query: Option<&'a str>,
    headers: &'a HeaderMap,
    body: Bytes,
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
    let body_sha256 = sha256_hex(&request.body);
    // Canonical string (ISS-008 contract §3), UTF-8, `\n` separated.
    let canonical = format!(
        "{}\n{}\n{}\n{}\n{}",
        request.method.as_str(),
        request.upstream_path,
        timestamp,
        nonce,
        body_sha256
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
        .header("x-hub-timestamp", timestamp.as_str())
        .header("x-hub-nonce", nonce.as_str())
        .header("x-hub-body-sha256", body_sha256.as_str())
        .header("x-hub-device-sig", signature.as_str())
        .body(request.body);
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
            Err(anthropic_error(
                StatusCode::BAD_GATEWAY,
                "upstream_unavailable",
                "无法连接 AgenTeam Hub",
            ))
        }
    }
}

fn upstream_response(upstream: reqwest::Response) -> Response {
    let status = upstream.status();
    // A quota rejection means the settings card's percentage is stale; refresh
    // the catalogue in the background (Rust throttles this).
    if status == StatusCode::TOO_MANY_REQUESTS {
        crate::hub_account::llm::spawn_sync();
    }
    let forwarded: Vec<(axum::http::HeaderName, HeaderValue)> = upstream
        .headers()
        .iter()
        .filter(|(name, _)| FORWARD_RESPONSE_HEADERS.contains(&name.as_str()))
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect();
    // `bytes_stream` hands each decoded chunk straight to the SDK; the body is
    // never assembled in memory on this side of the hop.
    let mut response = Response::new(Body::from_stream(upstream.bytes_stream()));
    *response.status_mut() = status;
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
    let (base, token) = match manager.access_token().await {
        Ok(pair) => pair,
        Err(error) => return hub_error_response(&error),
    };

    let tail = tail.trim_start_matches('/');
    let upstream_path = format!("/v1/orgs/{slug}/llm/anthropic/{tail}");
    let query = uri.query();
    let request = || ForwardRequest {
        method: method.clone(),
        upstream_path: &upstream_path,
        query,
        headers: &headers,
        body: body.clone(),
    };

    match forward(&manager, &base, &token, request()).await {
        Ok(response) if response.status() == StatusCode::UNAUTHORIZED => {
            // The token may have expired between the freshness check and the
            // request. Rotate once (single-flight) and replay with the new one.
            let (base, token) = match manager.refresh_after_rejection(&token).await {
                Ok(pair) => pair,
                Err(error) => return hub_error_response(&error),
            };
            match forward(&manager, &base, &token, request()).await {
                Ok(response) => upstream_response(response),
                Err(response) => response,
            }
        }
        Ok(response) => upstream_response(response),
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
}
