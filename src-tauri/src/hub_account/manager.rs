//! Hub account lifecycle: login by one-time code, token refresh, logout.
//!
//! Invariants (see specs/tech_docs/hub_account.md):
//! * Rust is the only owner of Hub credentials. Tokens stay in the keychain and
//!   in this process; the Renderer only sees [`HubAccountStatus`].
//! * Only a Hub `401` invalidates the login. Network failures, `403`, `429` and
//!   `5xx` return an error and leave the credential state unchanged.
//! * Refresh is single-flight: the state lock is held across the refresh call, so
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

use super::store::{self, AccountFile, TokenSet, TokenVault};
use super::types::{
    codes, AccountState, CodeSentView, HubAccountError, HubAccountStatus, HubIdentityView,
    LoginKind, WireCodeSent, WireErrorBody, WireMe, WireSessionGrant, WireTokenPair,
};

/// Refresh this many seconds before the access token's nominal expiry.
const EXPIRY_SKEW_SECONDS: i64 = 30;
const MAX_CODE_LEN: usize = 16;
/// Upper bound for any JSON response from Hub.
const MAX_JSON_BYTES: usize = 4 * 1024 * 1024;
const MAX_IDENTIFIER_LEN: usize = 254;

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

/// Outcome of one HTTP call to Hub.
enum Call<T> {
    Ok(T),
    /// HTTP 401 — the presented credential is no longer valid.
    Unauthorized(HubAccountError),
    /// Anything else that failed; credential state must not change.
    Failed(HubAccountError),
}

struct Inner {
    file: AccountFile,
    tokens: Option<TokenSet>,
}

pub struct HubAccountManager {
    inner: Mutex<Inner>,
    vault: Arc<dyn TokenVault>,
    file_path: PathBuf,
    http: reqwest::Client,
    clock: Clock,
    device_name: String,
    platform: &'static str,
    on_change: Option<Arc<dyn Fn(HubAccountStatus) + Send + Sync>>,
}

impl HubAccountManager {
    pub fn new(
        file_path: PathBuf,
        vault: Arc<dyn TokenVault>,
        http: reqwest::Client,
        clock: Clock,
        device_name: String,
        platform: &'static str,
        on_change: Option<Arc<dyn Fn(HubAccountStatus) + Send + Sync>>,
    ) -> Self {
        let mut file = store::load_file(&file_path);
        // A signed-in file without its tokens (keychain cleared, new machine
        // restored from backup) can only be fixed by logging in again.
        let tokens = match &file.base_url {
            Some(base) => vault.load(base).unwrap_or(None),
            None => None,
        };
        if file.state == AccountState::SignedIn && tokens.is_none() {
            file.state = AccountState::NeedsRelogin;
        }
        HubAccountManager {
            inner: Mutex::new(Inner { file, tokens }),
            vault,
            file_path,
            http,
            clock,
            device_name,
            platform,
            on_change,
        }
    }

    fn view(file: &AccountFile) -> HubAccountStatus {
        HubAccountStatus {
            base_url: file.base_url.clone(),
            state: file.state,
            user_id: file.user_id.clone(),
            device_id: file.device_id.clone(),
            identities: file.identities.clone(),
        }
    }

    pub async fn status(&self) -> HubAccountStatus {
        Self::view(&self.inner.lock().await.file)
    }

    fn persist(&self, inner: &Inner) -> Result<(), HubAccountError> {
        store::save_file(&self.file_path, &inner.file).map_err(|error| {
            crate::ulog_warn!("[hub-account] cannot save account file: {}", error);
            HubAccountError::new(codes::INTERNAL, "无法保存 Hub 账号状态")
        })?;
        if let Some(cb) = &self.on_change {
            cb(Self::view(&inner.file));
        }
        Ok(())
    }

    /// Keychain access may block or prompt, so it runs off the async executor.
    async fn vault_save(&self, key: &str, tokens: &TokenSet) -> bool {
        let (vault, key, tokens) = (Arc::clone(&self.vault), key.to_string(), tokens.clone());
        matches!(
            tauri::async_runtime::spawn_blocking(move || vault.save(&key, &tokens)).await,
            Ok(Ok(()))
        )
    }

    async fn drop_tokens(&self, inner: &mut Inner) {
        inner.tokens = None;
        if let Some(base) = inner.file.base_url.clone() {
            let vault = Arc::clone(&self.vault);
            let deleted = tauri::async_runtime::spawn_blocking(move || vault.delete(&base)).await;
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
        body: Option<Value>,
        bearer: Option<&str>,
        max_bytes: usize,
    ) -> Call<Vec<u8>> {
        let mut req = self.http.request(method, format!("{base}{path}"));
        if let Some(token) = bearer {
            req = req.bearer_auth(token);
        }
        if let Some(body) = body {
            req = req.json(&body);
        }
        let mut resp = match req.send().await {
            Ok(r) => r,
            Err(error) => {
                crate::ulog_info!(
                    "[hub-account] request failed path={} kind={}",
                    path,
                    request_error_kind(&error)
                );
                return Call::Failed(HubAccountError::new(
                    codes::NETWORK,
                    "无法连接 Hub，请检查网络",
                ));
            }
        };
        let status = resp.status();
        if status.is_success() {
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
            return Call::Ok(bytes);
        }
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
            .call_raw(base, method, path, body, bearer, MAX_JSON_BYTES)
            .await
        {
            Call::Ok(bytes) => match decode_json(&bytes) {
                Some(v) => Call::Ok(v),
                None => Call::Failed(HubAccountError::new(
                    codes::INVALID_RESPONSE,
                    "Hub 返回了无效数据",
                )),
            },
            Call::Unauthorized(e) => Call::Unauthorized(e),
            Call::Failed(e) => Call::Failed(e),
        }
    }

    fn base(inner: &Inner) -> Result<String, HubAccountError> {
        inner
            .file
            .base_url
            .clone()
            .ok_or_else(|| HubAccountError::new(codes::NOT_CONFIGURED, "尚未设置 Hub 地址"))
    }

    // --------------------------------------------------------- configuration

    /// Set (or clear with `None`) the Hub URL. Changing it signs out: tokens are
    /// bound to the Hub that issued them.
    pub async fn set_base_url(
        &self,
        raw: Option<&str>,
    ) -> Result<HubAccountStatus, HubAccountError> {
        let next = match raw.map(str::trim).filter(|s| !s.is_empty()) {
            Some(r) => Some(normalize_base_url(r)?),
            None => None,
        };
        let mut inner = self.inner.lock().await;
        if inner.file.base_url == next {
            return Ok(Self::view(&inner.file));
        }
        self.drop_tokens(&mut inner).await;
        inner.file = AccountFile {
            base_url: next,
            ..AccountFile::default()
        };
        self.persist(&inner)?;
        Ok(Self::view(&inner.file))
    }

    // ----------------------------------------------------------------- login

    pub async fn send_code(
        &self,
        kind: LoginKind,
        identifier: &str,
    ) -> Result<CodeSentView, HubAccountError> {
        let identifier = validate_identifier(identifier)?;
        let base = Self::base(&*self.inner.lock().await)?;
        let mut body = serde_json::Map::new();
        body.insert(kind.field().into(), Value::String(identifier.to_string()));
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
        body.insert(
            "device".into(),
            json!({ "name": self.device_name, "platform": self.platform }),
        );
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
            Call::Unauthorized(e) | Call::Failed(e) => return Err(e),
        };
        let now = (self.clock)();
        let tokens = token_set(&grant.tokens, now);
        // Best effort: identities are display-only and refreshable later.
        let identities = match self
            .call::<WireMe>(
                &base,
                reqwest::Method::GET,
                "/v1/me",
                None,
                Some(&tokens.access_token),
            )
            .await
        {
            Call::Ok(me) => me
                .identities
                .into_iter()
                .map(|i| HubIdentityView {
                    kind: i.kind,
                    value: i.value,
                })
                .collect(),
            _ => Vec::new(),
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
        inner.file.state = AccountState::SignedIn;
        inner.file.user_id = Some(grant.user.id);
        inner.file.device_id = Some(grant.device.id);
        inner.file.identities = identities;
        self.persist(&inner)?;
        crate::ulog_info!("[hub-account] signed in");
        Ok(Self::view(&inner.file))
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
        inner.file = AccountFile {
            base_url,
            ..AccountFile::default()
        };
        self.persist(&inner)?;
        crate::ulog_info!("[hub-account] signed out");
        Ok(Self::view(&inner.file))
    }

    // ------------------------------------------------------------ tokens

    /// Mark the login invalid after a Hub `401`. Keeps the URL and the account
    /// summary so the UI can offer "log in again" for the same account.
    async fn invalidate(&self, inner: &mut Inner) {
        self.drop_tokens(inner).await;
        inner.file.state = AccountState::NeedsRelogin;
        let _ = self.persist(inner);
        crate::ulog_info!("[hub-account] credentials rejected by Hub; needs relogin");
    }

    fn needs_relogin_error() -> HubAccountError {
        HubAccountError::new(codes::NEEDS_RELOGIN, "Hub 登录已失效，请重新登录")
    }

    /// Refresh under the held lock. `Ok(())` leaves fresh tokens in `inner`.
    async fn refresh_locked(&self, inner: &mut Inner) -> Result<(), HubAccountError> {
        let base = Self::base(inner)?;
        let Some(current) = inner.tokens.clone() else {
            return Err(Self::needs_relogin_error());
        };
        let now = (self.clock)();
        if current.refresh_expires_at <= now {
            self.invalidate(inner).await;
            return Err(Self::needs_relogin_error());
        }
        match self
            .call::<WireTokenPair>(
                &base,
                reqwest::Method::POST,
                "/v1/auth/refresh",
                Some(json!({ "refresh_token": current.refresh_token })),
                None,
            )
            .await
        {
            Call::Ok(pair) => {
                let tokens = token_set(&pair, (self.clock)());
                if !self.vault_save(&base, &tokens).await {
                    // The old refresh token is now spent; without storage the
                    // rotated pair would be lost on restart. Keep it in memory
                    // for this run and report the keychain problem.
                    crate::ulog_warn!("[hub-account] keychain save failed after refresh");
                }
                inner.tokens = Some(tokens);
                Ok(())
            }
            Call::Unauthorized(_) => {
                self.invalidate(inner).await;
                Err(Self::needs_relogin_error())
            }
            Call::Failed(e) => Err(e),
        }
    }

    /// A usable access token, refreshing first if it is about to expire.
    pub async fn access_token(&self) -> Result<(String, String), HubAccountError> {
        let mut inner = self.inner.lock().await;
        match inner.file.state {
            AccountState::SignedIn => {}
            AccountState::SignedOut => {
                return Err(HubAccountError::new(codes::SIGNED_OUT, "尚未登录 Hub"))
            }
            AccountState::NeedsRelogin => return Err(Self::needs_relogin_error()),
        }
        let base = Self::base(&inner)?;
        let fresh = inner
            .tokens
            .as_ref()
            .is_some_and(|t| t.access_expires_at - EXPIRY_SKEW_SECONDS > (self.clock)());
        if !fresh {
            self.refresh_locked(&mut inner).await?;
        }
        let token = inner
            .tokens
            .as_ref()
            .map(|t| t.access_token.clone())
            .ok_or_else(Self::needs_relogin_error)?;
        Ok((base, token))
    }

    /// After Hub rejected `rejected` with 401: refresh once unless another caller
    /// already rotated the pair, then return the current token.
    async fn access_token_after_rejection(
        &self,
        rejected: &str,
    ) -> Result<(String, String), HubAccountError> {
        let mut inner = self.inner.lock().await;
        if inner.file.state != AccountState::SignedIn {
            return Err(Self::needs_relogin_error());
        }
        let base = Self::base(&inner)?;
        let already_rotated = inner
            .tokens
            .as_ref()
            .is_some_and(|t| t.access_token != rejected);
        if !already_rotated {
            self.refresh_locked(&mut inner).await?;
        }
        let token = inner
            .tokens
            .as_ref()
            .map(|t| t.access_token.clone())
            .ok_or_else(Self::needs_relogin_error)?;
        Ok((base, token))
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
        let (base, token) = self.access_token().await?;
        match self
            .call_raw(
                &base,
                method.clone(),
                path,
                body.clone(),
                Some(&token),
                max_bytes,
            )
            .await
        {
            Call::Ok(v) => return Ok(v),
            Call::Failed(e) => return Err(e),
            Call::Unauthorized(_) => {}
        }
        let (base, token) = self.access_token_after_rejection(&token).await?;
        match self
            .call_raw(&base, method, path, body, Some(&token), max_bytes)
            .await
        {
            Call::Ok(v) => Ok(v),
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
    let raw = host_name().unwrap_or_default();
    let cleaned: String = raw.chars().filter(|c| !c.is_control()).take(64).collect();
    let cleaned = cleaned.trim().to_string();
    if cleaned.is_empty() {
        "AgenTeam".to_string()
    } else {
        cleaned
    }
}

#[cfg(unix)]
fn host_name() -> Option<String> {
    let mut buf = [0u8; 256];
    // SAFETY: buf is a valid writable buffer of the given length; gethostname
    // NUL-terminates on success (we also bound the read to the buffer).
    let rc = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) };
    if rc != 0 {
        return None;
    }
    let end = buf.iter().position(|b| *b == 0).unwrap_or(buf.len());
    Some(String::from_utf8_lossy(&buf[..end]).into_owned())
}

#[cfg(windows)]
fn host_name() -> Option<String> {
    std::env::var("COMPUTERNAME").ok()
}

#[cfg(not(any(unix, windows)))]
fn host_name() -> Option<String> {
    None
}

pub fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "macos",
        "windows" => "windows",
        "linux" => "linux",
        _ => "other",
    }
}
