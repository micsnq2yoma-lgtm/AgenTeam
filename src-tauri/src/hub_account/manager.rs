//! AgenTeam account lifecycle against the official Hub: login by one-time code,
//! token refresh, logout, profile.
//!
//! Invariants (see specs/tech_docs/hub_account.md):
//! * The Hub URL is fixed per build (official Hub unless a developer override is
//!   compiled in). A stored login issued by any other Hub is discarded at start.
//! * Rust is the only owner of Hub credentials. Tokens stay in the keychain and
//!   in this process; the Renderer only sees [`HubAccountStatus`].
//! * Only a Hub `401` invalidates the login. Network failures, `403`, `429` and
//!   `5xx` return an error and leave the credential state unchanged.
//! * Refresh is single-flight via a dedicated rotation lock and generation check;
//!   concurrent callers wait and then reuse the rotated pair, and a logout or URL
//!   change can never be overwritten by a refresh that finishes late.

#[path = "speech.rs"]
pub mod speech;

use std::path::PathBuf;
use std::sync::Arc;

use reqwest::StatusCode;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tokio::sync::Mutex;

use super::avatar;
use super::challenge::{self, SolvedChallenge, WireChallengeResponse};
use super::device_key::{self, DeviceKeyStore, OsKeychainDeviceKeyStore};
use super::org_icon;
use super::store::{self, AccountFile, TokenSet, TokenVault};
use super::types::{
    codes, AccountState, CodeSentView, HubAccountError, HubAccountStatus, HubIdentityView,
    HubSpeechQuotaSummary, HubTeamView, LoginKind, SendCodeResponse, WireCodeSent, WireErrorBody,
    WireIdentity, WireMe, WireSessionGrant, WireSpeechQuota, WireTeam, WireTokenPair, WireUser,
};

/// Refresh this many seconds before the access token's nominal expiry.
const EXPIRY_SKEW_SECONDS: i64 = 30;
const MAX_CODE_LEN: usize = 16;
/// Upper bound for any JSON response from Hub.
const MAX_JSON_BYTES: usize = 4 * 1024 * 1024;
const MAX_IDENTIFIER_LEN: usize = 254;
const MAX_DISPLAY_NAME_CHARS: usize = 32;

pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

pub fn system_clock() -> Clock {
    Arc::new(|| chrono::Utc::now().timestamp())
}

/// Normalize and validate a Hub base URL: `https://host[:port]`, or plain http
/// only for loopback (local development). No path, query, fragment or userinfo.
pub fn normalize_base_url(raw: &str) -> Result<String, HubAccountError> {
    let invalid = || {
        HubAccountError::new(
            codes::INVALID_BASE_URL,
            "Hub 地址须为 https://域名（本机调试可用 http://127.0.0.1）",
        )
    };
    let url = url::Url::parse(raw.trim()).map_err(|_| invalid())?;
    let host = url.host_str().ok_or_else(invalid)?.to_ascii_lowercase();
    let loopback = matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]");
    let scheme_ok = url.scheme() == "https" || (url.scheme() == "http" && loopback);
    if !scheme_ok
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !(url.path().is_empty() || url.path() == "/")
    {
        return Err(invalid());
    }
    Ok(match url.port() {
        Some(port) => format!("{}://{}:{}", url.scheme(), host, port),
        None => format!("{}://{}", url.scheme(), host),
    })
}

/// Request body for one Hub call.
enum Payload {
    Json(Value),
    Refresh(Value, String),
    Bytes {
        content_type: &'static str,
        bytes: Vec<u8>,
    },
}

impl Payload {
    fn duplicate(&self) -> Payload {
        match self {
            Payload::Refresh(v, key) => Payload::Refresh(v.clone(), key.clone()),
            Payload::Json(v) => Payload::Json(v.clone()),
            Payload::Bytes {
                content_type,
                bytes,
            } => Payload::Bytes {
                content_type,
                bytes: bytes.clone(),
            },
        }
    }
}

/// What this installation reports to Hub when it logs in.
#[derive(Debug, Clone)]
pub struct DeviceInfo {
    pub name: String,
    pub platform: &'static str,
    /// Stable installation id (`~/.agenteam/device_id`). A new login with the
    /// same id supersedes this installation's previous Hub device.
    pub client_id: Option<String>,
}

/// Outcome of one HTTP call to Hub.
enum Call<T> {
    Ok(T),
    /// HTTP 304 — conditional request matched server ETag.
    NotModified,
    /// HTTP 401 — the presented credential is no longer valid.
    Unauthorized(HubAccountError),
    /// Anything else that failed; credential state must not change.
    Failed(HubAccountError),
}

struct Inner {
    file: AccountFile,
    tokens: Option<TokenSet>,
    /// See [`HubAccountStatus::generation`].
    generation: u64,
}

/// Signed-in Hub session authority handed to the updater coordinator.
#[derive(Clone)]
pub struct UpdaterHubSession {
    pub base_url: String,
    pub access_token: String,
    pub user_id: String,
    pub device_id: String,
}

impl std::fmt::Debug for UpdaterHubSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UpdaterHubSession")
            .field("base_url", &self.base_url)
            .field("access_token", &"<redacted>")
            .field("user_id", &self.user_id)
            .field("device_id", &self.device_id)
            .finish()
    }
}

pub struct HubAccountManager {
    inner: Mutex<Inner>,
    vault: Arc<dyn TokenVault>,
    device_keys: Arc<dyn DeviceKeyStore>,
    file_path: PathBuf,
    org_icon_cache_dir: PathBuf,
    http: Option<reqwest::Client>,
    rotation: Mutex<()>,
    clock: Clock,
    device: DeviceInfo,
    on_change: Option<Arc<dyn Fn(HubAccountStatus) + Send + Sync>>,
}

// Only exact, release-approved origins may share this issuer. The immutable
// v1 key scope preserves the original device key (including updater PoP).
const ISSUER_ORIGINS: &[&str] = &["https://api.agenteamhub.com"];
fn issuer(base: &str) -> &str {
    if ISSUER_ORIGINS.contains(&base) { "agenteam-production-v1" } else { base }
}
fn device_scope(base: &str) -> String {
    (if ISSUER_ORIGINS.contains(&base) { ISSUER_ORIGINS[0] } else { base }).to_owned()
}

impl HubAccountManager {
    // Tests inject their loopback client. Production resolves proxy/TUN on
    // each account operation, including every fresh connection attempt.
    fn client(&self) -> Result<reqwest::Client, HubAccountError> {
        self.http.clone().map_or_else(super::account_client, Ok)
    }

    pub fn new(
        file_path: PathBuf,
        vault: Arc<dyn TokenVault>,
        http: impl Into<Option<reqwest::Client>>,
        clock: Clock,
        base_url: String,
        device: DeviceInfo,
        on_change: Option<Arc<dyn Fn(HubAccountStatus) + Send + Sync>>,
    ) -> Self {
        let mut file = store::load_file(&file_path);
        let org_icon_cache_dir = file_path
            .parent()
            .map(|d| d.join("hub-icon-cache"))
            .unwrap_or_else(|| PathBuf::from("hub-icon-cache"));
        if file.base_url.as_deref().map(issuer) == Some(issuer(&base_url)) {
            if file.base_url.as_ref() != Some(&base_url) {
                file.base_url = Some(base_url.clone());
                let _ = store::save_file(&file_path, &file);
            }
        } else {
            // Tokens are bound to the Hub that issued them. A login from another
            // Hub (the former user-entered URL, or a different build override)
            // cannot be used here: forget it and start signed out.
            let previous = file.base_url.take();
            file = AccountFile {
                base_url: Some(base_url.clone()),
                ..AccountFile::default()
            };
            if let Some(previous) = previous {
                org_icon::clear_issuer_cache(&org_icon_cache_dir, issuer(&previous));
                if vault.delete(issuer(&previous)).is_err() {
                    crate::ulog_warn!("[hub-account] keychain delete failed for a former Hub");
                }
                if let Err(error) = store::save_file(&file_path, &file) {
                    crate::ulog_warn!("[hub-account] cannot save account file: {}", error);
                }
                crate::ulog_info!("[hub-account] discarded a login from another Hub");
            }
        }
        // A signed-in file without its tokens (keychain cleared, new machine
        // restored from backup) can only be fixed by logging in again.
        let tokens = match &file.base_url {
            _ if file.state != AccountState::SignedIn => None,
            Some(base) => match vault.load(issuer(base)) {
                Ok(None) if ISSUER_ORIGINS.contains(&base.as_str()) => {
                    ISSUER_ORIGINS.iter().find_map(|old| {
                        let tokens = vault.load(old).ok()??;
                        if vault.save(issuer(base), &tokens).is_ok() {
                            let _ = vault.delete(old);
                        }
                        Some(tokens)
                    })
                }
                result => result.unwrap_or(None),
            },
            None => None,
        };
        if file.state == AccountState::SignedIn && tokens.is_none() {
            file.state = AccountState::NeedsRelogin;
        }
        if file.state != AccountState::SignedIn {
            if let Some(base) = file.base_url.as_deref() {
                org_icon::clear_issuer_cache(&org_icon_cache_dir, issuer(base));
            }
        }
        HubAccountManager {
            inner: Mutex::new(Inner {
                file,
                tokens,
                generation: 0,
            }),
            vault,
            device_keys: Arc::new(OsKeychainDeviceKeyStore),
            file_path,
            org_icon_cache_dir,
            http: http.into(),
            rotation: Mutex::new(()),
            clock,
            device,
            on_change,
        }
    }

    pub fn with_org_icon_cache_dir(mut self, dir: PathBuf) -> Self {
        self.org_icon_cache_dir = dir;
        if let Ok(inner) = self.inner.try_lock() {
            if inner.file.state != AccountState::SignedIn {
                self.clear_org_icon_cache(inner.file.base_url.as_deref());
            }
        }
        self
    }

    #[cfg(test)]
    pub fn org_icon_cache_dir(&self) -> &std::path::Path {
        &self.org_icon_cache_dir
    }

    #[cfg(test)]
    pub fn with_device_keys(mut self, device_keys: Arc<dyn DeviceKeyStore>) -> Self {
        self.device_keys = device_keys;
        self
    }

    fn view(inner: &Inner) -> HubAccountStatus {
        let file = &inner.file;
        HubAccountStatus {
            base_url: file.base_url.clone(),
            state: file.state,
            user_id: file.user_id.clone(),
            device_id: file.device_id.clone(),
            identities: file.identities.clone(),
            teams: file.teams.clone(),
            speech_quota: file.speech_quota.clone(),
            display_name: file.display_name.clone(),
            avatar_sha256: file.avatar_sha256.clone(),
            generation: inner.generation,
        }
    }

    pub async fn status(&self) -> HubAccountStatus {
        Self::view(&*self.inner.lock().await)
    }

    fn avatar_dir(&self) -> PathBuf {
        self.file_path
            .parent()
            .map(|d| d.join("avatar"))
            .unwrap_or_else(|| PathBuf::from("avatar"))
    }

    fn reconcile_org_icon_cache(&self, file: &AccountFile) {
        let Some(base) = file.base_url.as_deref() else {
            return;
        };
        let issuer_id = issuer(base);
        if file.state != AccountState::SignedIn {
            org_icon::clear_issuer_cache(&self.org_icon_cache_dir, issuer_id);
            return;
        }
        let Some(user_id) = file.user_id.as_deref() else {
            org_icon::clear_issuer_cache(&self.org_icon_cache_dir, issuer_id);
            return;
        };
        let active: Vec<(String, Option<String>)> = file
            .teams
            .iter()
            .map(|team| {
                let sha = if team.icon_mode.as_deref() == Some("uploaded") {
                    team.icon_sha256.clone()
                } else {
                    None
                };
                (team.id.clone(), sha)
            })
            .collect();
        org_icon::reconcile_active_teams(&self.org_icon_cache_dir, issuer_id, user_id, &active);
    }

    fn clear_org_icon_cache(&self, base_url: Option<&str>) {
        if let Some(base) = base_url {
            org_icon::clear_issuer_cache(&self.org_icon_cache_dir, issuer(base));
        }
    }

    fn persist(&self, inner: &Inner) -> Result<(), HubAccountError> {
        store::save_file(&self.file_path, &inner.file).map_err(|error| {
            crate::ulog_warn!("[hub-account] cannot save account file: {}", error);
            HubAccountError::new(codes::INTERNAL, "无法保存 Hub 账号状态")
        })?;
        if let Some(cb) = &self.on_change {
            cb(Self::view(inner));
        }
        Ok(())
    }

    /// Keychain access may block or prompt, so it runs off the async executor.
    async fn vault_save(&self, key: &str, tokens: &TokenSet) -> bool {
        let (vault, key, tokens) = (Arc::clone(&self.vault), issuer(key).to_string(), tokens.clone());
        matches!(
            tauri::async_runtime::spawn_blocking(move || vault.save(&key, &tokens)).await,
            Ok(Ok(()))
        )
    }

    async fn drop_tokens(&self, inner: &mut Inner) {
        inner.tokens = None;
        if let Some(base) = inner.file.base_url.clone() {
            let vault = Arc::clone(&self.vault);
            let deleted = tauri::async_runtime::spawn_blocking(move || vault.delete(issuer(&base))).await;
            if !matches!(deleted, Ok(Ok(()))) {
                crate::ulog_warn!("[hub-account] keychain delete failed; tokens may remain");
            }
        }
    }

    // ------------------------------------------------------------- HTTP

    /// One HTTP call; a success yields the raw body (bounded by `max_bytes`).
    async fn call_raw(
        &self,
        base: &str,
        method: reqwest::Method,
        path: &str,
        body: Option<Payload>,
        bearer: Option<&str>,
        max_bytes: usize,
    ) -> Call<Vec<u8>> {
        match self
            .call_raw_with_etag(base, method, path, body, bearer, None, max_bytes)
            .await
        {
            Call::Ok((bytes, _)) => Call::Ok(bytes),
            Call::NotModified => Call::NotModified,
            Call::Unauthorized(e) => Call::Unauthorized(e),
            Call::Failed(e) => Call::Failed(e),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn call_raw_with_etag(
        &self,
        base: &str,
        method: reqwest::Method,
        path: &str,
        body: Option<Payload>,
        bearer: Option<&str>,
        if_none_match: Option<&str>,
        max_bytes: usize,
    ) -> Call<(Vec<u8>, Option<String>)> {
        let mut retry = true;
        let mut resp = loop {
            let client = match self.client() {
                Ok(client) => client,
                Err(e) => return Call::Failed(e),
            };
            let mut req = client.request(method.clone(), format!("{base}{path}"));
            if let Some(token) = bearer {
                req = req.bearer_auth(token);
            }
            if let Some(etag) = if_none_match {
                req = req.header(reqwest::header::IF_NONE_MATCH, etag);
            }
            match &body {
                Some(Payload::Refresh(value, key)) => {
                    let bytes = value.to_string().into_bytes();
                    let timestamp = (self.clock)();
                    let nonce = uuid::Uuid::new_v4().simple().to_string();
                    let hash = avatar::sha256_hex(&bytes);
                    let canonical = format!("POST\n{path}\n{timestamp}\n{nonce}\n{hash}\n{key}");
                    let sig = match self.sign_device_pop(&canonical).await {
                        Ok(sig) => sig,
                        Err(e) => return Call::Failed(e),
                    };
                    req = req.header("content-type", "application/json")
                        .header("idempotency-key", key.as_str())
                        .header("x-hub-timestamp", timestamp.to_string())
                        .header("x-hub-nonce", nonce)
                        .header("x-hub-body-sha256", hash)
                        .header("x-hub-device-sig", sig).body(bytes);
                }
                Some(Payload::Json(value)) => req = req.json(value),
                Some(Payload::Bytes { content_type, bytes }) => {
                    req = req.header(reqwest::header::CONTENT_TYPE, *content_type).body(bytes.clone());
                }
                None => {}
            }
            match req.send().await {
                Ok(response) => break response,
                Err(e) if retry && (e.is_connect() || matches!(&body, Some(Payload::Refresh(..)))) => {
                    retry = false;
                    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                }
                Err(error) => {
                    crate::ulog_info!("[hub-account] request failed path={} kind={}", path, request_error_kind(&error));
                    return Call::Failed(HubAccountError::new(codes::NETWORK, "无法连接 Hub，请检查网络"));
                }
            }
        };
        let status = resp.status();
        if status == StatusCode::NOT_MODIFIED {
            return Call::NotModified;
        }
        if status.is_success() {
            let content_type = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .map(|raw| raw.split(';').next().unwrap_or(raw).trim().to_ascii_lowercase());
            let invalid = || HubAccountError::new(codes::INVALID_RESPONSE, "Hub 返回了无效数据");
            if resp.content_length().is_some_and(|n| n > max_bytes as u64) {
                return Call::Failed(invalid());
            }
            let mut bytes = Vec::new();
            loop {
                match resp.chunk().await {
                    Ok(Some(chunk)) => {
                        if bytes.len() + chunk.len() > max_bytes {
                            return Call::Failed(invalid());
                        }
                        bytes.extend_from_slice(&chunk);
                    }
                    Ok(None) => break,
                    Err(_) => {
                        return Call::Failed(HubAccountError::new(
                            codes::NETWORK,
                            "与 Hub 的连接中断",
                        ))
                    }
                }
            }
            return Call::Ok((bytes, content_type));
        }
        let err = match resp.json::<WireErrorBody>().await {
            Ok(body) => HubAccountError {
                code: body.error.code,
                message: body.error.message,
                retry_after_seconds: body.error.retry_after_seconds,
            },
            Err(_) if status == StatusCode::PAYLOAD_TOO_LARGE => HubAccountError::new(
                codes::PAYLOAD_TOO_LARGE,
                "图片体积过大，请换一张更小的图片",
            ),
            Err(_) => HubAccountError::new(
                codes::INVALID_RESPONSE,
                format!("Hub 返回 HTTP {}", status.as_u16()),
            ),
        };
        crate::ulog_info!(
            "[hub-account] hub error path={} status={} code={}",
            path,
            status.as_u16(),
            err.code
        );
        if status == StatusCode::UNAUTHORIZED {
            Call::Unauthorized(err)
        } else {
            Call::Failed(err)
        }
    }

    async fn call<T: DeserializeOwned>(
        &self,
        base: &str,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
        bearer: Option<&str>,
    ) -> Call<T> {
        match self
            .call_raw(
                base,
                method,
                path,
                body.map(Payload::Json),
                bearer,
                MAX_JSON_BYTES,
            )
            .await
        {
            Call::Ok(bytes) => match decode_json(&bytes) {
                Some(v) => Call::Ok(v),
                None => Call::Failed(HubAccountError::new(
                    codes::INVALID_RESPONSE,
                    "Hub 返回了无效数据",
                )),
            },
            Call::NotModified => Call::Failed(HubAccountError::new(
                codes::INVALID_RESPONSE,
                "Hub 返回了无效数据",
            )),
            Call::Unauthorized(e) => Call::Unauthorized(e),
            Call::Failed(e) => Call::Failed(e),
        }
    }

    /// The Hub this manager talks to (fixed at construction).
    fn base(inner: &Inner) -> Result<String, HubAccountError> {
        inner
            .file
            .base_url
            .clone()
            .ok_or_else(|| HubAccountError::new(codes::INTERNAL, "AgenTeam 账号服务内部错误"))
    }

    // ----------------------------------------------------------------- login

    /// Best-effort lookup/creation of the persisted Ed25519 device public key
    /// for Hub anti-abuse fast-lane registration during `/verify`.
    async fn load_persisted_device_pubkey(&self, base: &str) -> Option<String> {
        let store = Arc::clone(&self.device_keys);
        let key_scope = device_scope(base);
        match tokio::task::spawn_blocking(move || store.load_or_create(&key_scope)).await {
            Ok(Ok(key)) => Some(device_key::public_key_b64(&key)),
            _ => {
                crate::ulog_warn!(
                    "[hub-account] device key unavailable in keychain; omitting device_pubkey from verify"
                );
                None
            }
        }
    }

    /// Transparently requests and solves a PoW + Ed25519 Device PoP challenge.
    ///
    /// Returns `Ok(None)` when talking to an older Hub that does not implement
    /// `POST /v1/auth/challenge` (HTTP 404), allowing graceful fallback.
    async fn solve_send_challenge(
        &self,
        base: &str,
        purpose: &str,
        kind: LoginKind,
        identifier: &str,
    ) -> Result<Option<SolvedChallenge>, HubAccountError> {
        let normalized = challenge::normalize_challenge_identifier(kind, identifier);
        let store = Arc::clone(&self.device_keys);
        let key_scope = device_scope(base);
        let signing_key = match tokio::task::spawn_blocking(move || store.load_or_create(&key_scope))
            .await
        {
            Ok(Ok(key)) => key,
            _ => {
                crate::ulog_warn!(
                    "[hub-account] device key unavailable in keychain; using ephemeral signing key"
                );
                device_key::generate_signing_key()
            }
        };
        let pubkey_b64 = device_key::public_key_b64(&signing_key);
        let req_body = json!({
            "purpose": purpose,
            "kind": kind.path_segment(),
            "target_sha256": challenge::target_sha256_hex(&normalized),
            "device_pubkey": pubkey_b64,
        });

        let mut retry = true;
        let resp = loop {
            match self.client()?.post(format!("{base}/v1/auth/challenge"))
                .json(&req_body).send().await
            {
                Ok(r) => break r,
                Err(e) if retry && e.is_connect() => {
                    retry = false;
                    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                }
                Err(error) => {
                    crate::ulog_info!("[hub-account] challenge request failed kind={}", request_error_kind(&error));
                    return Err(HubAccountError::new(codes::NETWORK, "无法连接 Hub，请检查网络"));
                }
            }
        };

        let status = resp.status();
        if status == StatusCode::NOT_FOUND {
            crate::ulog_info!(
                "[hub-account] Hub returned 404 for /v1/auth/challenge; falling back to direct send"
            );
            return Ok(None);
        }
        if !status.is_success() {
            let err = match resp.json::<WireErrorBody>().await {
                Ok(body) => HubAccountError {
                    code: body.error.code,
                    message: body.error.message,
                    retry_after_seconds: body.error.retry_after_seconds,
                },
                Err(_) => HubAccountError::new(
                    codes::INVALID_RESPONSE,
                    format!("Hub 返回 HTTP {}", status.as_u16()),
                ),
            };
            return Err(err);
        }

        let wire: WireChallengeResponse = resp.json().await.map_err(|_| {
            HubAccountError::new(codes::INVALID_RESPONSE, "Hub 返回了无效的挑战数据")
        })?;
        let counter = challenge::solve_pow_async(wire.challenge_id.clone(), wire.difficulty).await?;
        let sig = device_key::sign_challenge(
            &signing_key,
            purpose,
            &wire.challenge_id,
            kind.path_segment(),
            &normalized,
            counter,
        );
        Ok(Some(SolvedChallenge {
            challenge_id: wire.challenge_id,
            counter,
            device_pubkey: pubkey_b64,
            device_sig: sig,
        }))
    }

    pub async fn send_code(
        &self,
        kind: LoginKind,
        identifier: &str,
    ) -> Result<CodeSentView, HubAccountError> {
        let identifier = validate_identifier(identifier)?;
        let base = Self::base(&*self.inner.lock().await)?;
        let solved = self
            .solve_send_challenge(&base, "send_code", kind, identifier)
            .await?;

        let mut body = serde_json::Map::new();
        body.insert(kind.field().into(), Value::String(identifier.to_string()));
        if let Some(ch) = solved {
            body.insert("challenge_id".into(), Value::String(ch.challenge_id));
            body.insert("counter".into(), json!(ch.counter));
            body.insert("device_pubkey".into(), Value::String(ch.device_pubkey));
            body.insert("device_sig".into(), Value::String(ch.device_sig));
        }
        let body = Value::Object(body);
        match self
            .call::<WireCodeSent>(
                &base,
                reqwest::Method::POST,
                &format!("/v1/auth/{}/send", kind.path_segment()),
                Some(body),
                None,
            )
            .await
        {
            Call::Ok(sent) => Ok(CodeSentView {
                cooldown_seconds: sent.cooldown_seconds,
                expires_in_seconds: sent.expires_in_seconds,
            }),
            Call::NotModified => Err(HubAccountError::new(
                codes::INVALID_RESPONSE,
                "Hub 返回了无效数据",
            )),
            Call::Unauthorized(e) | Call::Failed(e) => Err(e),
        }
    }

    pub async fn verify_code(
        &self,
        kind: LoginKind,
        identifier: &str,
        code: &str,
    ) -> Result<HubAccountStatus, HubAccountError> {
        let identifier = validate_identifier(identifier)?;
        let code = code.trim();
        if code.is_empty() || code.len() > MAX_CODE_LEN || !code.bytes().all(|b| b.is_ascii_digit())
        {
            return Err(HubAccountError::new("invalid_code", "验证码格式不正确"));
        }
        let base = Self::base(&*self.inner.lock().await)?;
        let mut body = serde_json::Map::new();
        body.insert(kind.field().into(), Value::String(identifier.to_string()));
        body.insert("code".into(), Value::String(code.to_string()));
        let mut device = json!({ "name": self.device.name, "platform": self.device.platform });
        if let Some(client_id) = &self.device.client_id {
            device["client_id"] = Value::String(client_id.clone());
        }
        if let Some(pubkey_b64) = self.load_persisted_device_pubkey(&base).await {
            device["device_pubkey"] = Value::String(pubkey_b64);
        }
        body.insert("device".into(), device);
        let body = Value::Object(body);
        let grant = match self
            .call::<WireSessionGrant>(
                &base,
                reqwest::Method::POST,
                &format!("/v1/auth/{}/verify", kind.path_segment()),
                Some(body),
                None,
            )
            .await
        {
            Call::Ok(g) => g,
            Call::NotModified => {
                return Err(HubAccountError::new(
                    codes::INVALID_RESPONSE,
                    "Hub 返回了无效数据",
                ))
            }
            Call::Unauthorized(e) | Call::Failed(e) => return Err(e),
        };
        let now = (self.clock)();
        let tokens = token_set(&grant.tokens, now);
        // Best effort: identities, teams, quota and profile are display-only and refreshable later.
        let (identities, teams, speech_quota, user) = match self
            .call::<WireMe>(
                &base,
                reqwest::Method::GET,
                "/v1/me",
                None,
                Some(&tokens.access_token),
            )
            .await
        {
            Call::Ok(me) => (
                identity_views(me.identities),
                team_views(me.teams),
                speech_quota_view(me.speech_quota),
                me.user,
            ),
            _ => (Vec::new(), Vec::new(), None, grant.user.clone()),
        };

        let mut inner = self.inner.lock().await;
        if inner.file.base_url.as_deref() != Some(base.as_str()) {
            // The URL changed while the code was being verified; this grant
            // belongs to a Hub the user no longer points at.
            drop(inner);
            self.revoke_remote(&base, &tokens.access_token).await;
            return Err(HubAccountError::new(
                codes::SIGNED_OUT,
                "Hub 地址已变更，请重新登录",
            ));
        }
        if !self.vault_save(&base, &tokens).await {
            drop(inner);
            // Never keep a session we cannot store: revoke it on Hub.
            self.revoke_remote(&base, &tokens.access_token).await;
            return Err(HubAccountError::new(
                codes::KEYCHAIN_UNAVAILABLE,
                "无法写入系统钥匙串，未保存登录",
            ));
        }
        inner.tokens = Some(tokens);
        inner.generation += 1;
        inner.file.state = AccountState::SignedIn;
        inner.file.user_id = Some(grant.user.id);
        inner.file.device_id = Some(grant.device.id);
        inner.file.identities = identities;
        inner.file.teams = teams;
        inner.file.speech_quota = speech_quota;
        apply_profile(&mut inner.file, &user);
        self.reconcile_org_icon_cache(&inner.file);
        self.persist(&inner)?;
        crate::ulog_info!("[hub-account] signed in");
        Ok(Self::view(&inner))
    }

    async fn revoke_remote(&self, base: &str, access: &str) {
        let _ = self
            .call::<Value>(
                base,
                reqwest::Method::POST,
                "/v1/auth/logout",
                None,
                Some(access),
            )
            .await;
    }

    pub async fn logout(&self) -> Result<HubAccountStatus, HubAccountError> {
        let (base, access) = {
            let inner = self.inner.lock().await;
            (
                inner.file.base_url.clone(),
                inner.tokens.as_ref().map(|t| t.access_token.clone()),
            )
        };
        // Revoke the device on Hub first (best effort, without refreshing): a
        // failure here must not keep the user signed in locally.
        if let (Some(base), Some(access)) = (&base, &access) {
            self.revoke_remote(base, access).await;
        }
        let mut inner = self.inner.lock().await;
        self.drop_tokens(&mut inner).await;
        let base_url = inner.file.base_url.clone();
        self.clear_org_icon_cache(base_url.as_deref());
        inner.file = AccountFile {
            base_url,
            ..AccountFile::default()
        };
        inner.generation += 1;
        self.persist(&inner)?;
        crate::ulog_info!("[hub-account] signed out");
        Ok(Self::view(&inner))
    }

    // ------------------------------------------------------------ tokens

    /// Mark the login invalid after a Hub `401`. Keeps the URL and the account
    /// summary so the UI can offer "log in again" for the same account.
    async fn invalidate(&self, inner: &mut Inner) {
        self.drop_tokens(inner).await;
        self.clear_org_icon_cache(inner.file.base_url.as_deref());
        inner.file.state = AccountState::NeedsRelogin;
        inner.generation += 1;
        let _ = self.persist(inner);
        crate::ulog_info!("[hub-account] credentials rejected by Hub; needs relogin");
    }

    fn needs_relogin_error() -> HubAccountError {
        HubAccountError::new(codes::NEEDS_RELOGIN, "Hub 登录已失效，请重新登录")
    }

    // Serialize rotations separately. No inner guard across network or PoP.
    async fn token_for(&self, rejected: Option<&str>, background: bool)
        -> Result<(String, String), HubAccountError>
    {
        let _rotation = self.rotation.lock().await;
        let mut inner = self.inner.lock().await;
        match inner.file.state {
            AccountState::SignedIn => {}
            AccountState::SignedOut => return Err(HubAccountError::new(codes::SIGNED_OUT, "尚未登录 Hub")),
            AccountState::NeedsRelogin => return Err(Self::needs_relogin_error()),
        }
        let base = Self::base(&inner)?;
        let mut current = inner.tokens.clone().ok_or_else(Self::needs_relogin_error)?;
        let now = (self.clock)();
        let remaining = current.access_expires_at.saturating_sub(now);
        let ttl = if current.issued_at > 0 {
            current.access_expires_at.saturating_sub(current.issued_at)
        } else { 3600 };
        let fresh = match rejected {
            Some(old) => old != current.access_token,
            None if background => remaining.saturating_mul(5) >= ttl,
            None => remaining > EXPIRY_SKEW_SECONDS,
        };
        if fresh {
            return Ok((base, current.access_token));
        }
        if current.refresh_expires_at <= now {
            self.invalidate(&mut inner).await;
            return Err(Self::needs_relogin_error());
        }
        let generation = inner.generation;
        let key = current.pending
            .get_or_insert_with(|| (uuid::Uuid::new_v4().to_string(), now))
            .0.clone();
        if !self.vault_save(&base, &current).await {
            return Err(HubAccountError::new(codes::KEYCHAIN_UNAVAILABLE, "系统钥匙串不可用"));
        }
        inner.tokens = Some(current.clone());
        drop(inner);
        // ISS-023: token refresh is part of the updater full-chain egress gate.
        // The guard stays alive for the duration of the refresh request and
        // fails closed (never falls back to a direct connection).
        let _egress_access = crate::egress_restriction::subscribe_access();
        if crate::egress_restriction::admit_async(
            crate::egress_restriction::ADMISSION_HOLD_TIMEOUT,
        )
        .await
        .is_err()
        {
            return Err(HubAccountError::new(
                codes::NETWORK,
                "网络出口受限，请稍后重试",
            ));
        }
        let response = self.call_raw(
            &base, reqwest::Method::POST, "/v1/auth/refresh",
            Some(Payload::Refresh(json!({ "refresh_token": current.refresh_token }), key)),
            None, MAX_JSON_BYTES,
        ).await;
        let mut inner = self.inner.lock().await;
        if inner.generation != generation || inner.tokens.as_ref() != Some(&current) {
            return Err(Self::needs_relogin_error());
        }
        let tokens = match response {
            Call::Ok(bytes) => {
                let pair: WireTokenPair = decode_json(&bytes)
                    .ok_or_else(|| HubAccountError::new(codes::INVALID_RESPONSE, "Hub 返回了无效数据"))?;
                let tokens = token_set(&pair, (self.clock)());
                if !self.vault_save(&base, &tokens).await {
                    crate::ulog_warn!("[hub-account] keychain save failed after refresh");
                }
                tokens
            }
            Call::Unauthorized(_) => {
                self.invalidate(&mut inner).await;
                return Err(Self::needs_relogin_error());
            }
            Call::Failed(e) if e.code == "refresh_version_conflict" => {
                let vault = self.vault.clone();
                let scope = issuer(&base).to_owned();
                let path = self.file_path.clone();
                let (file, stored) = tauri::async_runtime::spawn_blocking(move || {
                    (store::load_file(&path), vault.load(&scope).ok().flatten())
                }).await.map_err(|_| Self::needs_relogin_error())?;
                stored.filter(|t| file.state == AccountState::SignedIn
                    && file.user_id == inner.file.user_id && file.device_id == inner.file.device_id
                    && file.base_url.as_deref().map(issuer) == Some(issuer(&base))
                    && t.refresh_token != current.refresh_token && t.pending.is_none())
                    .ok_or(e)?
            }
            Call::NotModified => {
                return Err(HubAccountError::new(
                    codes::INVALID_RESPONSE,
                    "Hub 返回了无效数据",
                ))
            }
            Call::Failed(e) => return Err(e),
        };
        let access = tokens.access_token.clone();
        inner.tokens = Some(tokens);
        Ok((base, access))
    }

    pub async fn pre_refresh(&self) {
        let _ = self.token_for(None, true).await;
    }

    pub async fn access_token(&self) -> Result<(String, String), HubAccountError> {
        self.token_for(None, false).await
    }

    async fn access_token_after_rejection(&self, rejected: &str) -> Result<(String, String), HubAccountError> {
        self.token_for(Some(rejected), false).await
    }

    /// Single-flight token rotation for a caller whose request Hub rejected
    /// with 401 (the ISS-008 loopback proxy replays once with this token).
    pub async fn refresh_after_rejection(
        &self,
        rejected: &str,
    ) -> Result<(String, String), HubAccountError> {
        self.access_token_after_rejection(rejected).await
    }

    /// Active signed-in Hub session for the updater protocol. Tokens stay in
    /// Rust and are only used to build the HTTP request in the coordinator.
    pub async fn updater_session(&self) -> Result<UpdaterHubSession, HubAccountError> {
        let (base_url, access_token) = self.access_token().await?;
        let inner = self.inner.lock().await;
        if inner.file.state != AccountState::SignedIn {
            return Err(HubAccountError::new(codes::SIGNED_OUT, "尚未登录 Hub"));
        }
        if inner.file.base_url.as_deref() != Some(base_url.as_str())
            || inner.tokens.as_ref().is_none_or(|t| t.access_token != access_token)
        {
            return Err(HubAccountError::new(codes::SIGNED_OUT, "Hub 账号已切换"));
        }
        let user_id = inner
            .file
            .user_id
            .clone()
            .ok_or_else(|| HubAccountError::new(codes::SIGNED_OUT, "尚未登录 Hub"))?;
        let device_id = inner
            .file
            .device_id
            .clone()
            .ok_or_else(|| HubAccountError::new(codes::SIGNED_OUT, "缺少设备身份"))?;
        Ok(UpdaterHubSession {
            base_url,
            access_token,
            user_id,
            device_id,
        })
    }

    /// `AT-UPD-POP-1` Ed25519 signature with the existing Hub device identity
    /// key (`AgenTeam.Hub.DeviceKey.v1`). Uses no second keypair.
    pub async fn updater_pop_signature(&self, canonical: &str) -> Result<String, HubAccountError> {
        self.sign_device_pop(canonical).await
    }

    /// Sign a canonical string with this installation's Ed25519 device key
    /// (`AgenTeam.Hub.DeviceKey.v1`). The private key never leaves the keychain
    /// except for the duration of this synchronous signature.
    pub async fn sign_device_pop(&self, canonical: &str) -> Result<String, HubAccountError> {
        let base = {
            let inner = self.inner.lock().await;
            Self::base(&inner)?
        };
        let keys = Arc::clone(&self.device_keys);
        let signing_key = tauri::async_runtime::spawn_blocking(move || {
            keys.load_or_create(&device_scope(&base))
        })
        .await
        .map_err(|_| HubAccountError::new(codes::INTERNAL, "设备签名暂不可用"))?
        .map_err(|_| HubAccountError::new(codes::KEYCHAIN_UNAVAILABLE, "系统钥匙串不可用"))?;
        Ok(device_key::sign_request(&signing_key, canonical))
    }

    /// An authenticated call with one transparent refresh on `401`; returns the
    /// raw body (bounded by `max_bytes`).
    pub async fn authorized_raw(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
        max_bytes: usize,
    ) -> Result<Vec<u8>, HubAccountError> {
        self.authorized_payload(method, path, body.map(Payload::Json), max_bytes)
            .await
    }

    async fn authorized_payload(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Payload>,
        max_bytes: usize,
    ) -> Result<Vec<u8>, HubAccountError> {
        let (base, token) = self.access_token().await?;
        match self
            .call_raw(
                &base,
                method.clone(),
                path,
                body.as_ref().map(Payload::duplicate),
                Some(&token),
                max_bytes,
            )
            .await
        {
            Call::Ok(v) => return Ok(v),
            Call::NotModified => {
                return Err(HubAccountError::new(
                    codes::INVALID_RESPONSE,
                    "Hub 返回了无效数据",
                ))
            }
            Call::Failed(e) => return Err(e),
            Call::Unauthorized(_) => {}
        }
        let (base, token) = self.access_token_after_rejection(&token).await?;
        match self
            .call_raw(&base, method, path, body, Some(&token), max_bytes)
            .await
        {
            Call::Ok(v) => Ok(v),
            Call::NotModified => Err(HubAccountError::new(
                codes::INVALID_RESPONSE,
                "Hub 返回了无效数据",
            )),
            Call::Failed(e) => Err(e),
            Call::Unauthorized(_) => {
                let mut inner = self.inner.lock().await;
                if inner
                    .tokens
                    .as_ref()
                    .is_some_and(|t| t.access_token == token)
                {
                    self.invalidate(&mut inner).await;
                }
                Err(Self::needs_relogin_error())
            }
        }
    }

    /// An authenticated JSON call with one transparent refresh on `401`.
    pub async fn authorized<T: DeserializeOwned>(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<T, HubAccountError> {
        let bytes = self
            .authorized_raw(method, path, body, MAX_JSON_BYTES)
            .await?;
        decode_json(&bytes)
            .ok_or_else(|| HubAccountError::new(codes::INVALID_RESPONSE, "Hub 返回了无效数据"))
    }
}

impl HubAccountManager {
    // ------------------------------------------------------------- profile

    /// Apply a `/v1/me` answer if it still belongs to the account of
    /// `generation` (a logout or account switch in between wins).
    async fn apply_me(
        &self,
        generation: u64,
        me: WireMe,
    ) -> Result<HubAccountStatus, HubAccountError> {
        let mut inner = self.inner.lock().await;
        let same_account = inner.generation == generation
            && inner.file.state == AccountState::SignedIn
            && (me.user.id.is_empty()
                || inner.file.user_id.as_deref() == Some(me.user.id.as_str()));
        if !same_account {
            return Err(HubAccountError::new(
                codes::SIGNED_OUT,
                "账号已变更，请重试",
            ));
        }
        inner.file.identities = identity_views(me.identities);
        inner.file.teams = team_views(me.teams);
        inner.file.speech_quota = speech_quota_view(me.speech_quota);
        apply_profile(&mut inner.file, &me.user);
        self.reconcile_org_icon_cache(&inner.file);
        self.persist(&inner)?;
        Ok(Self::view(&inner))
    }

    async fn current_generation(&self) -> u64 {
        self.inner.lock().await.generation
    }

    /// Re-read identities and profile from Hub.
    pub async fn refresh_profile(&self) -> Result<HubAccountStatus, HubAccountError> {
        let generation = self.current_generation().await;
        let me = self
            .authorized::<WireMe>(reqwest::Method::GET, "/v1/me", None)
            .await?;
        self.apply_me(generation, me).await
    }

    /// Set the display name; `None` or blank clears it.
    pub async fn update_display_name(
        &self,
        raw: Option<&str>,
    ) -> Result<HubAccountStatus, HubAccountError> {
        let name = normalize_display_name(raw)?;
        let generation = self.current_generation().await;
        let me = self
            .authorized::<WireMe>(
                reqwest::Method::PATCH,
                "/v1/me",
                Some(json!({ "display_name": name })),
            )
            .await?;
        self.apply_me(generation, me).await
    }

    /// Normalize a local image (square crop, 256 px) and upload it.
    pub async fn set_avatar_from_image(
        &self,
        image_bytes: Vec<u8>,
    ) -> Result<HubAccountStatus, HubAccountError> {
        let encoded = tauri::async_runtime::spawn_blocking(move || avatar::normalize(&image_bytes))
            .await
            .map_err(|_| HubAccountError::new(codes::INTERNAL, "头像处理失败"))??;
        let generation = self.current_generation().await;
        let bytes = self
            .authorized_payload(
                reqwest::Method::PUT,
                "/v1/me/avatar",
                Some(Payload::Bytes {
                    content_type: encoded.mime,
                    bytes: encoded.bytes.clone(),
                }),
                MAX_JSON_BYTES,
            )
            .await?;
        let me: WireMe = decode_json(&bytes)
            .ok_or_else(|| HubAccountError::new(codes::INVALID_RESPONSE, "Hub 返回了无效数据"))?;
        // The uploaded bytes are exactly what Hub now serves; cache them.
        avatar::store_cached(
            &self.avatar_dir(),
            &avatar::sha256_hex(&encoded.bytes),
            &encoded.bytes,
        );
        self.apply_me(generation, me).await
    }

    pub async fn clear_avatar(&self) -> Result<HubAccountStatus, HubAccountError> {
        let generation = self.current_generation().await;
        let me = self
            .authorized::<WireMe>(reqwest::Method::DELETE, "/v1/me/avatar", None)
            .await?;
        self.apply_me(generation, me).await
    }

    /// The current avatar as a `data:` URL, from the local cache or Hub.
    /// `None` when the account has no avatar or is not signed in.
    pub async fn avatar_data_url(&self) -> Result<Option<String>, HubAccountError> {
        let sha = {
            let inner = self.inner.lock().await;
            if inner.file.state != AccountState::SignedIn {
                return Ok(None);
            }
            inner.file.avatar_sha256.clone()
        };
        let Some(sha) = sha else { return Ok(None) };
        let dir = self.avatar_dir();
        if let Some(bytes) = avatar::load_cached(&dir, &sha) {
            return Ok(avatar::data_url(&bytes));
        }
        let bytes = self
            .authorized_raw(
                reqwest::Method::GET,
                "/v1/me/avatar",
                None,
                avatar::MAX_AVATAR_BYTES,
            )
            .await?;
        if avatar::sha256_hex(&bytes) != sha {
            // Changed on another device since our last /v1/me: pick up the new
            // hash; the status event triggers a fresh fetch.
            let _ = self.refresh_profile().await;
            return Ok(None);
        }
        avatar::store_cached(&dir, &sha, &bytes);
        Ok(avatar::data_url(&bytes))
    }

    /// Return an organization's uploaded icon as a safe `data:image/png|webp;base64,...`
    /// URL from the private local cache, fetching via `GET /v1/teams/{team_id}/icon`
    /// with Bearer auth when absent.
    pub async fn org_icon_data_url(
        &self,
        raw_team_id: &str,
    ) -> Result<Option<String>, HubAccountError> {
        self.org_icon_data_url_with_options(raw_team_id, false).await
    }

    /// Fetch or conditionally revalidate (`If-None-Match` → `304 Not Modified`)
    /// an organization's uploaded icon.
    pub async fn org_icon_data_url_with_options(
        &self,
        raw_team_id: &str,
        revalidate: bool,
    ) -> Result<Option<String>, HubAccountError> {
        let team_id = raw_team_id.trim();
        if !org_icon::valid_team_id(team_id) {
            return Ok(None);
        }
        let (issuer_id, user_id, expected_sha, generation) = {
            let inner = self.inner.lock().await;
            if inner.file.state != AccountState::SignedIn {
                return Ok(None);
            }
            let Some(base) = inner.file.base_url.as_deref() else {
                return Ok(None);
            };
            let Some(user_id) = inner.file.user_id.clone() else {
                return Ok(None);
            };
            let Some(team) = inner.file.teams.iter().find(|t| t.id == team_id) else {
                return Ok(None);
            };
            if team.icon_mode.as_deref() != Some("uploaded") {
                return Ok(None);
            }
            let Some(sha) = team.icon_sha256.clone() else {
                return Ok(None);
            };
            if !org_icon::valid_sha256(&sha) {
                return Ok(None);
            }
            (issuer(base).to_string(), user_id, sha, inner.generation)
        };

        let cached = org_icon::load_cached(
            &self.org_icon_cache_dir,
            &issuer_id,
            &user_id,
            team_id,
            &expected_sha,
        );
        if !revalidate {
            if let Some(bytes) = cached.as_deref() {
                return Ok(org_icon::data_url(bytes));
            }
        }

        let matches_state = |inner: &Inner| {
            inner.generation == generation
                && inner.file.state == AccountState::SignedIn
                && inner.file.user_id.as_deref() == Some(user_id.as_str())
                && inner.file.teams.iter().any(|t| {
                    t.id == team_id
                        && t.icon_mode.as_deref() == Some("uploaded")
                        && t.icon_sha256.as_deref() == Some(expected_sha.as_str())
                })
        };

        let etag = cached
            .as_ref()
            .map(|_| format!("\"{expected_sha}\""));
        let path = format!("/v1/teams/{team_id}/icon");
        let (base, token) = match self.access_token().await {
            Ok(pair) => pair,
            Err(err) if err.code == codes::NETWORK => {
                let inner = self.inner.lock().await;
                if !matches_state(&inner) {
                    return Ok(None);
                }
                return Ok(cached.and_then(|bytes| org_icon::data_url(&bytes)));
            }
            Err(err) => return Err(err),
        };
        let outcome = match self
            .call_raw_with_etag(
                &base,
                reqwest::Method::GET,
                &path,
                None,
                Some(&token),
                etag.as_deref(),
                org_icon::MAX_ORG_ICON_BYTES,
            )
            .await
        {
            Call::Unauthorized(_) => {
                let (base, refreshed) = self.access_token_after_rejection(&token).await?;
                match self
                    .call_raw_with_etag(
                        &base,
                        reqwest::Method::GET,
                        &path,
                        None,
                        Some(&refreshed),
                        etag.as_deref(),
                        org_icon::MAX_ORG_ICON_BYTES,
                    )
                    .await
                {
                    Call::Unauthorized(_) => {
                        let mut inner = self.inner.lock().await;
                        if inner
                            .tokens
                            .as_ref()
                            .is_some_and(|t| t.access_token == refreshed)
                        {
                            self.invalidate(&mut inner).await;
                        }
                        return Err(Self::needs_relogin_error());
                    }
                    other => other,
                }
            }
            other => other,
        };

        match outcome {
            Call::NotModified => {
                let inner = self.inner.lock().await;
                if !matches_state(&inner) {
                    return Ok(None);
                }
                Ok(cached.and_then(|bytes| org_icon::data_url(&bytes)))
            }
            Call::Ok((bytes, content_type)) => {
                let declared_mime = org_icon::normalize_icon_content_type(content_type.as_deref());
                let sniffed_mime = org_icon::validate_bytes(&bytes, &expected_sha);
                if declared_mime.as_deref() != sniffed_mime || sniffed_mime.is_none() {
                    crate::ulog_warn!(
                        "[hub-account] rejected org icon for team={} (content-type/magic/size/sha mismatch)",
                        team_id
                    );
                    return Ok(None);
                }
                // Re-verify under lock right before writing to disk so a stale
                // in-flight response can never overwrite a newer icon hash.
                let inner = self.inner.lock().await;
                if !matches_state(&inner) {
                    return Ok(None);
                }
                let _ = org_icon::store_cached(
                    &self.org_icon_cache_dir,
                    &issuer_id,
                    &user_id,
                    team_id,
                    &expected_sha,
                    &bytes,
                );
                Ok(org_icon::data_url(&bytes))
            }
            Call::Failed(err) if err.code == codes::NETWORK => {
                // Offline or transient network failure during conditional
                // revalidation falls back smoothly to the verified local cache,
                // provided the account/team binding still matches.
                let inner = self.inner.lock().await;
                if !matches_state(&inner) {
                    return Ok(None);
                }
                Ok(cached.and_then(|bytes| org_icon::data_url(&bytes)))
            }
            Call::Failed(_) | Call::Unauthorized(_) => Ok(None),
        }
    }

    // -------------------------------------------------------- teams & delete

    /// Join a team via a rotatable join code and refresh local `teams` / `speech_quota`.
    pub async fn join_team(&self, raw_code: &str) -> Result<HubAccountStatus, HubAccountError> {
        let code = raw_code.trim();
        if code.is_empty() || code.len() > 64 || code.chars().any(char::is_control) {
            return Err(HubAccountError::new(
                "invalid_team_code",
                "请输入有效的组织码",
            ));
        }
        let _: Value = self
            .authorized(
                reqwest::Method::POST,
                "/v1/teams/join",
                Some(json!({ "code": code })),
            )
            .await?;
        self.refresh_profile().await
    }

    /// Leave a joined team and refresh local `teams` / `speech_quota`.
    pub async fn leave_team(&self, raw_team_id: &str) -> Result<HubAccountStatus, HubAccountError> {
        let team_id = raw_team_id.trim();
        if team_id.is_empty()
            || team_id.len() > 128
            || !team_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return Err(HubAccountError::new("invalid_request", "无效的组织标识"));
        }
        let generation = self.current_generation().await;
        let _: Value = self
            .authorized(
                reqwest::Method::DELETE,
                &format!("/v1/me/teams/{team_id}"),
                None,
            )
            .await?;
        // DELETE is authoritative even if the follow-up profile request fails.
        {
            let mut inner = self.inner.lock().await;
            if inner.generation == generation && inner.file.state == AccountState::SignedIn {
                inner.file.teams.retain(|team| team.id != team_id);
                self.reconcile_org_icon_cache(&inner.file);
                self.persist(&inner)?;
            }
        }
        self.refresh_profile().await
    }

    /// Send a step-up verification code for account deletion (`POST /v1/me/delete-code`),
    /// transparently solving PoW + Device PoP when supported by Hub.
    pub async fn send_delete_code(
        &self,
        kind: LoginKind,
    ) -> Result<SendCodeResponse, HubAccountError> {
        let (base, identifier) = {
            let inner = self.inner.lock().await;
            if inner.file.state != AccountState::SignedIn {
                return Err(HubAccountError::new(codes::SIGNED_OUT, "尚未登录 Hub"));
            }
            let base = Self::base(&inner)?;
            let matched = inner
                .file
                .identities
                .iter()
                .find(|id| match kind {
                    LoginKind::Sms => id.kind == "phone" || id.kind == "sms",
                    LoginKind::Email => id.kind == "email",
                })
                .map(|id| id.value.clone())
                .or_else(|| inner.file.user_id.clone())
                .unwrap_or_default();
            (base, matched)
        };
        let solved = self
            .solve_send_challenge(&base, "delete_account", kind, &identifier)
            .await?;
        let mut body = serde_json::Map::new();
        body.insert("kind".into(), Value::String(kind.path_segment().to_string()));
        if let Some(ch) = solved {
            body.insert("challenge_id".into(), Value::String(ch.challenge_id));
            body.insert("counter".into(), json!(ch.counter));
            body.insert("device_pubkey".into(), Value::String(ch.device_pubkey));
            body.insert("device_sig".into(), Value::String(ch.device_sig));
        }
        let sent: WireCodeSent = self
            .authorized(
                reqwest::Method::POST,
                "/v1/me/delete-code",
                Some(Value::Object(body)),
            )
            .await?;
        Ok(SendCodeResponse {
            cooldown_seconds: sent.cooldown_seconds,
            expires_in_seconds: sent.expires_in_seconds,
        })
    }

    /// Permanently delete the signed-in account (`DELETE /v1/me`) and wipe local
    /// keychain tokens and cached account state.
    pub async fn delete_account(
        &self,
        kind: LoginKind,
        raw_code: &str,
    ) -> Result<(), HubAccountError> {
        let code = raw_code.trim();
        if code.is_empty() || code.len() > MAX_CODE_LEN || !code.bytes().all(|b| b.is_ascii_digit())
        {
            return Err(HubAccountError::new("invalid_code", "验证码格式不正确"));
        }
        let _: Value = self
            .authorized(
                reqwest::Method::DELETE,
                "/v1/me",
                Some(json!({
                    "kind": kind.path_segment(),
                    "code": code,
                })),
            )
            .await?;

        let mut inner = self.inner.lock().await;
        self.drop_tokens(&mut inner).await;
        let base_url = inner.file.base_url.clone();
        self.clear_org_icon_cache(base_url.as_deref());
        inner.file = AccountFile {
            base_url,
            ..AccountFile::default()
        };
        inner.generation += 1;
        self.persist(&inner)?;
        crate::ulog_info!("[hub-account] account deleted and local state cleared");
        Ok(())
    }
}

fn identity_views(identities: Vec<WireIdentity>) -> Vec<HubIdentityView> {
    identities
        .into_iter()
        .map(|i| HubIdentityView {
            kind: i.kind,
            value: i.value,
        })
        .collect()
}

fn team_views(teams: Vec<WireTeam>) -> Vec<HubTeamView> {
    teams
        .into_iter()
        .map(|t| HubTeamView {
            id: t.id,
            slug: t.slug,
            name: t.name,
            role: t.role,
            joined_at: t.joined_at,
            icon_mode: org_icon::normalize_icon_mode(t.icon_mode.as_deref()),
            icon_preset: org_icon::normalize_icon_preset(t.icon_preset.as_deref()),
            icon_sha256: org_icon::normalize_icon_sha256(t.icon_sha256.as_deref()),
            icon_content_type: org_icon::normalize_icon_content_type(
                t.icon_content_type.as_deref(),
            ),
        })
        .collect()
}

fn speech_quota_view(quota: Option<WireSpeechQuota>) -> Option<HubSpeechQuotaSummary> {
    quota.map(|q| HubSpeechQuotaSummary {
        enabled: q.enabled,
        daily_minutes: q.daily_minutes,
        monthly_minutes: q.monthly_minutes,
    })
}

fn apply_profile(file: &mut AccountFile, user: &WireUser) {
    file.display_name = user
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(str::to_string);
    file.avatar_sha256 = user
        .avatar
        .as_ref()
        .map(|a| a.sha256.to_ascii_lowercase())
        .filter(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()));
}

/// Same rule as Hub: trim; blank clears; otherwise 1–32 chars, no control chars.
fn normalize_display_name(raw: Option<&str>) -> Result<Option<String>, HubAccountError> {
    let Some(name) = raw.map(str::trim).filter(|n| !n.is_empty()) else {
        return Ok(None);
    };
    if name.chars().count() > MAX_DISPLAY_NAME_CHARS || name.chars().any(char::is_control) {
        return Err(HubAccountError::new(
            codes::INVALID_PROFILE,
            "昵称须为 1–32 个字符",
        ));
    }
    Ok(Some(name.to_string()))
}

/// Empty bodies (204) decode as JSON `null`.
fn decode_json<T: DeserializeOwned>(bytes: &[u8]) -> Option<T> {
    if bytes.is_empty() {
        serde_json::from_value(Value::Null).ok()
    } else {
        serde_json::from_slice(bytes).ok()
    }
}

fn token_set(pair: &WireTokenPair, now: i64) -> TokenSet {
    TokenSet {
        pending: None,
        issued_at: now,
        access_token: pair.access_token.clone(),
        access_expires_at: now.saturating_add(pair.access_expires_in as i64),
        refresh_token: pair.refresh_token.clone(),
        refresh_expires_at: now.saturating_add(pair.refresh_expires_in as i64),
    }
}

fn validate_identifier(raw: &str) -> Result<&str, HubAccountError> {
    let s = raw.trim();
    if s.is_empty() || s.len() > MAX_IDENTIFIER_LEN || s.chars().any(char::is_control) {
        return Err(HubAccountError::new(
            "invalid_request",
            "请输入手机号或邮箱",
        ));
    }
    Ok(s)
}

fn request_error_kind(error: &reqwest::Error) -> &'static str {
    if error.is_timeout() {
        "timeout"
    } else if error.is_connect() {
        "connect"
    } else {
        "other"
    }
}

/// Device name reported to Hub: the machine's host name, trimmed to Hub limits.
pub fn device_name() -> String {
    let raw = crate::device_identity::local_device_name().unwrap_or_default();
    let cleaned: String = raw.chars().filter(|c| !c.is_control()).take(64).collect();
    let cleaned = cleaned.trim().to_string();
    if cleaned.is_empty() {
        "AgenTeam".to_string()
    } else {
        cleaned
    }
}

pub fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "macos",
        "windows" => "windows",
        "linux" => "linux",
        _ => "other",
    }
}
