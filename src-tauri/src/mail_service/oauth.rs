//! Gmail OAuth 2.0 for desktop apps (Google "testing" mode).
//!
//! The user registers their own Google Cloud *desktop* OAuth client and enters
//! its id and secret in Settings; AgenTeam ships no shared client. Sign-in is
//! the loopback authorization-code flow with PKCE (S256): a one-shot listener
//! on `127.0.0.1` receives the redirect, the `state` is checked, the code is
//! exchanged for tokens, and the refresh token goes to the OS keychain with the
//! account. IMAP then authenticates with `XOAUTH2`.
//!
//! Honest limit: Google issues refresh tokens for apps in "testing" status that
//! expire after about seven days, so an account needs re-authorizing weekly.
//! Refresh failures surface as `credential_invalid` so Settings can say so.
//!
//! No token, code, secret or response body is ever put in an error, a log or
//! the redirect page; the page is static and echoes nothing.

use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;
use zeroize::Zeroizing;

use super::account::{validate_address, validate_name, MailAccount, MailAccountStore};
use super::egress::MailEgress;
use super::error::{MailError, MailErrorCode, MailResult};
use super::provider::{AuthKind, Provider};
use super::vault::{MailSecret, MailVault};

pub const GMAIL_SCOPE: &str = "https://mail.google.com/";
const AUTHORIZATION_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
/// Google expires refresh tokens of "testing" apps about this long after
/// sign-in. Settings shows it as the expected expiry; it is not enforced here.
pub const TESTING_REFRESH_TOKEN_LIFETIME_MS: u64 = 7 * 24 * 60 * 60 * 1000;
/// How long a sign-in waits for the browser redirect.
pub const AUTHORIZATION_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// Renew an access token this long before it expires.
const REFRESH_MARGIN_MS: u64 = 5 * 60 * 1000;
const HTTP_TIMEOUT: Duration = Duration::from_secs(15);
/// The proxy settings key used for these requests (no per-provider override
/// exists for it, so the general proxy applies).
const PROXY_PROVIDER_ID: &str = "gmail-mail";
const CLIENTS_CONFIG_KEY: &str = "mailOAuthClients";

fn err(code: MailErrorCode, detail: &'static str) -> MailError {
    MailError::new(code, detail)
}

// -------------------------------------------------------------------- client

/// A user-registered OAuth client. Its secret is zeroized and never printed.
pub struct OAuthClient {
    pub client_id: String,
    pub client_secret: Zeroizing<String>,
}

impl std::fmt::Debug for OAuthClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "OAuthClient({}, <redacted>)", self.client_id)
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredClient {
    client_id: String,
}

fn client_secret_key(provider: Provider) -> String {
    format!("oauth-client:{}", provider.as_str())
}

/// Where the user's client id (config.json, not secret) and secret (keychain)
/// are kept.
pub struct OAuthClientStore {
    config_path: std::path::PathBuf,
    vault: Arc<dyn MailVault>,
}

impl OAuthClientStore {
    pub fn new(config_path: std::path::PathBuf, vault: Arc<dyn MailVault>) -> Self {
        Self { config_path, vault }
    }

    pub fn set(&self, provider: Provider, client_id: &str, client_secret: &str) -> MailResult<()> {
        let id = client_id.trim();
        let valid = |value: &str| {
            !value.is_empty()
                && value.len() <= 300
                && !value.chars().any(|c| c.is_whitespace() || c.is_control())
        };
        if !provider.spec().supports_oauth || !valid(id) || !valid(client_secret.trim()) {
            return Err(err(
                MailErrorCode::InvalidAccount,
                "the OAuth client id or secret is not valid",
            ));
        }
        self.vault
            .save(
                &client_secret_key(provider),
                &MailSecret::Password {
                    value: client_secret.trim().to_string(),
                },
            )
            .map_err(|_| {
                err(
                    MailErrorCode::KeychainUnavailable,
                    "the system keychain is unavailable",
                )
            })?;
        let stored = StoredClient {
            client_id: id.to_string(),
        };
        let key = provider.as_str();
        crate::config_io::with_config_lock(&self.config_path, false, move |config| {
            let object = config.as_object_mut().ok_or("internal")?;
            let clients = object
                .entry(CLIENTS_CONFIG_KEY)
                .or_insert_with(|| serde_json::json!({}));
            clients.as_object_mut().ok_or("internal")?.insert(
                key.to_string(),
                serde_json::to_value(&stored).map_err(|_| "internal")?,
            );
            Ok(())
        })
        .map(|_| ())
        .map_err(|_| {
            err(
                MailErrorCode::Internal,
                "mail configuration could not be written",
            )
        })
    }

    /// The registered client id (config.json only; the keychain is not read),
    /// for Settings to show which client is in use.
    pub fn client_id(&self, provider: Provider) -> MailResult<Option<String>> {
        if !self.config_path.try_exists().unwrap_or(false) {
            return Ok(None);
        }
        let root = crate::config_io::read_config_json(&self.config_path)
            .map_err(|_| err(MailErrorCode::Internal, "mail configuration is unreadable"))?;
        Ok(root
            .get(CLIENTS_CONFIG_KEY)
            .and_then(|c| c.get(provider.as_str()))
            .and_then(|entry| serde_json::from_value::<StoredClient>(entry.clone()).ok())
            .map(|stored| stored.client_id))
    }

    pub fn get(&self, provider: Provider) -> MailResult<Option<OAuthClient>> {
        if !self.config_path.try_exists().unwrap_or(false) {
            return Ok(None);
        }
        let root = crate::config_io::read_config_json(&self.config_path)
            .map_err(|_| err(MailErrorCode::Internal, "mail configuration is unreadable"))?;
        let Some(entry) = root
            .get(CLIENTS_CONFIG_KEY)
            .and_then(|c| c.get(provider.as_str()))
        else {
            return Ok(None);
        };
        let stored: StoredClient = serde_json::from_value(entry.clone())
            .map_err(|_| err(MailErrorCode::Internal, "mail configuration is unreadable"))?;
        match self.vault.load(&client_secret_key(provider)).map_err(|_| {
            err(
                MailErrorCode::KeychainUnavailable,
                "the system keychain is unavailable",
            )
        })? {
            Some(MailSecret::Password { ref value }) => Ok(Some(OAuthClient {
                client_id: stored.client_id,
                client_secret: Zeroizing::new(value.clone()),
            })),
            _ => Ok(None),
        }
    }

    pub fn remove(&self, provider: Provider) -> MailResult<()> {
        self.vault
            .delete(&client_secret_key(provider))
            .map_err(|_| {
                err(
                    MailErrorCode::KeychainUnavailable,
                    "the system keychain is unavailable",
                )
            })?;
        let key = provider.as_str();
        crate::config_io::with_config_lock(&self.config_path, false, move |config| {
            if let Some(clients) = config
                .get_mut(CLIENTS_CONFIG_KEY)
                .and_then(|c| c.as_object_mut())
            {
                clients.remove(key);
            }
            Ok(())
        })
        .map(|_| ())
        .map_err(|_| {
            err(
                MailErrorCode::Internal,
                "mail configuration could not be written",
            )
        })
    }
}

// ---------------------------------------------------------------------- PKCE

pub struct Pkce {
    pub verifier: String,
    pub challenge: String,
}

/// RFC 7636 S256: `BASE64URL(SHA256(verifier))` without padding.
pub fn challenge_for(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn random_bytes<const N: usize>() -> [u8; N] {
    // Each UUIDv4 carries 122 random bits from the OS generator.
    let mut out = [0u8; N];
    for chunk in out.chunks_mut(16) {
        let id = uuid::Uuid::new_v4();
        chunk.copy_from_slice(&id.as_bytes()[..chunk.len()]);
    }
    out
}

impl Pkce {
    pub fn generate() -> Self {
        // 48 random bytes -> 64 URL-safe characters (RFC 7636 allows 43-128).
        let verifier = URL_SAFE_NO_PAD.encode(random_bytes::<48>());
        let challenge = challenge_for(&verifier);
        Self {
            verifier,
            challenge,
        }
    }
}

pub fn random_state() -> String {
    random_bytes::<24>()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub fn authorization_url(
    client: &OAuthClient,
    redirect_uri: &str,
    state: &str,
    challenge: &str,
    login_hint: &str,
) -> String {
    Url::parse_with_params(
        AUTHORIZATION_URL,
        &[
            ("client_id", client.client_id.as_str()),
            ("redirect_uri", redirect_uri),
            ("response_type", "code"),
            ("scope", GMAIL_SCOPE),
            ("code_challenge", challenge),
            ("code_challenge_method", "S256"),
            ("state", state),
            // Ask for a refresh token every time; without consent Google may
            // omit it on a repeat authorization.
            ("access_type", "offline"),
            ("prompt", "consent"),
            ("login_hint", login_hint),
        ],
    )
    .expect("the authorization endpoint is a constant valid URL")
    .into()
}

// ------------------------------------------------------------- loopback page

fn constant_time_eq(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |acc, (x, y)| acc | (x ^ y))
            == 0
}

/// One-shot listener for the browser redirect on `127.0.0.1`.
pub struct LoopbackReceiver {
    listener: TcpListener,
    port: u16,
}

enum Visit {
    Code(String),
    Denied,
    Ignore,
}

const DONE_PAGE: &str = "<!doctype html><meta charset=utf-8><title>AgenTeam</title><p>AgenTeam: authorization received. You can close this window.</p><p>授权已完成，可以关闭此窗口。</p>";
const FAILED_PAGE: &str = "<!doctype html><meta charset=utf-8><title>AgenTeam</title><p>AgenTeam: authorization was not completed. You can close this window.</p><p>授权未完成，可以关闭此窗口。</p>";

fn respond(stream: &mut TcpStream, status: &str, body: &str) {
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.flush();
}

impl LoopbackReceiver {
    pub fn bind() -> MailResult<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|_| {
            err(
                MailErrorCode::Internal,
                "could not open the local sign-in listener",
            )
        })?;
        let port = listener
            .local_addr()
            .map_err(|_| {
                err(
                    MailErrorCode::Internal,
                    "could not open the local sign-in listener",
                )
            })?
            .port();
        Ok(Self { listener, port })
    }

    pub fn redirect_uri(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    /// Wait for the authorization code. Requests that are not the redirect
    /// (favicon, probes, a wrong `state`) are ignored and never end the wait.
    #[cfg(test)]
    pub fn wait_for_code(self, expected_state: &str, timeout: Duration) -> MailResult<String> {
        self.wait_for_code_until(expected_state, timeout, &AtomicBool::new(false))
    }

    /// As [`Self::wait_for_code`], ending early with `cancelled` once `cancel`
    /// is set (the user pressed Cancel in Settings).
    pub fn wait_for_code_until(
        self,
        expected_state: &str,
        timeout: Duration,
        cancel: &AtomicBool,
    ) -> MailResult<String> {
        self.listener.set_nonblocking(true).map_err(|_| {
            err(
                MailErrorCode::Internal,
                "could not open the local sign-in listener",
            )
        })?;
        let deadline = Instant::now() + timeout;
        loop {
            if cancel.load(Ordering::SeqCst) {
                return Err(err(MailErrorCode::Cancelled, "sign-in was cancelled"));
            }
            if Instant::now() >= deadline {
                return Err(err(
                    MailErrorCode::Timeout,
                    "sign-in was not completed in time",
                ));
            }
            match self.listener.accept() {
                Ok((mut stream, _)) => match visit(&mut stream, expected_state) {
                    Visit::Code(code) => return Ok(code),
                    Visit::Denied => {
                        return Err(err(
                            MailErrorCode::AuthFailed,
                            "authorization was not granted",
                        ))
                    }
                    Visit::Ignore => {}
                },
                Err(error) if error.kind() == ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(_) => {
                    return Err(err(
                        MailErrorCode::Internal,
                        "the local sign-in listener failed",
                    ))
                }
            }
        }
    }
}

fn visit(stream: &mut TcpStream, expected_state: &str) -> Visit {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let mut request = Vec::new();
    let mut buffer = [0u8; 1024];
    while request.len() < 8192 && !request.windows(4).any(|w| w == b"\r\n\r\n") {
        match stream.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(n) => request.extend_from_slice(&buffer[..n]),
        }
    }
    let text = String::from_utf8_lossy(&request);
    let mut line = text.lines().next().unwrap_or("").split_whitespace();
    let (method, target) = (line.next().unwrap_or(""), line.next().unwrap_or(""));
    let parsed = Url::parse(&format!("http://127.0.0.1{target}"));
    let Ok(url) = parsed else {
        respond(stream, "400 Bad Request", FAILED_PAGE);
        return Visit::Ignore;
    };
    if method != "GET" || url.path() != "/" {
        respond(stream, "404 Not Found", FAILED_PAGE);
        return Visit::Ignore;
    }
    let param = |name: &str| {
        url.query_pairs()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
    };
    // Anything without the state we issued is not our redirect, whatever else
    // it claims (a local page cannot end or hijack the sign-in).
    if !param("state").is_some_and(|s| constant_time_eq(&s, expected_state)) {
        respond(stream, "400 Bad Request", FAILED_PAGE);
        return Visit::Ignore;
    }
    if param("error").is_some() {
        respond(stream, "200 OK", FAILED_PAGE);
        return Visit::Denied;
    }
    match param("code") {
        Some(code) if !code.is_empty() && code.len() <= 2048 => {
            respond(stream, "200 OK", DONE_PAGE);
            Visit::Code(code)
        }
        _ => {
            respond(stream, "400 Bad Request", FAILED_PAGE);
            Visit::Ignore
        }
    }
}

// ------------------------------------------------------------ token endpoint

#[derive(Clone, PartialEq, Eq)]
pub struct TokenGrant {
    pub access_token: String,
    /// Google returns a refresh token on the first exchange only.
    pub refresh_token: Option<String>,
    pub expires_at_ms: u64,
}

impl std::fmt::Debug for TokenGrant {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TokenGrant(<redacted>)")
    }
}

pub trait TokenEndpoint: Send + Sync {
    fn exchange_code(
        &self,
        client: &OAuthClient,
        code: &str,
        verifier: &str,
        redirect_uri: &str,
        now_ms: u64,
    ) -> MailResult<TokenGrant>;
    fn refresh(
        &self,
        client: &OAuthClient,
        refresh_token: &str,
        now_ms: u64,
    ) -> MailResult<TokenGrant>;
}

/// Google's token endpoint over HTTPS, through the product's proxy and
/// restricted-mode egress rules.
pub struct HttpTokenEndpoint {
    url: String,
}

impl HttpTokenEndpoint {
    pub fn google() -> Self {
        Self {
            url: TOKEN_URL.to_string(),
        }
    }

    #[cfg(test)]
    pub(super) fn for_test(url: String) -> Self {
        Self { url }
    }

    fn client() -> MailResult<reqwest::blocking::Client> {
        // External host: the localhost-only builder rule does not apply, so the
        // construction carries the documented exception.
        #[allow(clippy::disallowed_methods)]
        let builder = reqwest::blocking::Client::builder()
            .timeout(HTTP_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none());
        crate::proxy_config::build_blocking_client_with_proxy_for_provider(
            builder,
            PROXY_PROVIDER_ID,
        )
        .map_err(|_| {
            if crate::proxy_config::ensure_model_egress_admitted().is_err() {
                err(
                    MailErrorCode::EgressBlocked,
                    "mail traffic was not admitted",
                )
            } else {
                err(
                    MailErrorCode::NetworkUnreachable,
                    "the network client could not be created",
                )
            }
        })
    }

    fn post(&self, form: &[(&str, &str)], now_ms: u64) -> MailResult<TokenGrant> {
        let response = Self::client()?
            .post(&self.url)
            .form(form)
            .send()
            .map_err(|error| {
                if error.is_timeout() {
                    err(
                        MailErrorCode::Timeout,
                        "the sign-in service took too long to answer",
                    )
                } else {
                    err(
                        MailErrorCode::NetworkUnreachable,
                        "could not reach the sign-in service",
                    )
                }
            })?;
        let status = response.status();
        let body: serde_json::Value = response.json().unwrap_or(serde_json::Value::Null);
        if !status.is_success() {
            // Only the standard OAuth error *code* is looked at; the body is
            // never copied into the error.
            return Err(match body.get("error").and_then(|e| e.as_str()) {
                Some("invalid_grant") => err(
                    MailErrorCode::CredentialInvalid,
                    "the authorization expired or was revoked; sign in again",
                ),
                Some("invalid_client") | Some("unauthorized_client") => err(
                    MailErrorCode::CredentialInvalid,
                    "the OAuth client was not accepted; check its id and secret",
                ),
                _ if status.as_u16() == 429 => err(
                    MailErrorCode::RateLimited,
                    "the sign-in service is limiting requests",
                ),
                _ if status.is_server_error() => err(
                    MailErrorCode::NetworkUnreachable,
                    "the sign-in service is unavailable",
                ),
                _ => err(
                    MailErrorCode::ProtocolError,
                    "the sign-in service refused the request",
                ),
            });
        }
        let bad = || {
            err(
                MailErrorCode::ProtocolError,
                "the sign-in service answered unexpectedly",
            )
        };
        let access_token = body
            .get("access_token")
            .and_then(|v| v.as_str())
            .filter(|t| !t.is_empty())
            .ok_or_else(bad)?
            .to_string();
        let expires_in = body
            .get("expires_in")
            .and_then(|v| v.as_u64())
            .unwrap_or(3600);
        Ok(TokenGrant {
            access_token,
            refresh_token: body
                .get("refresh_token")
                .and_then(|v| v.as_str())
                .filter(|t| !t.is_empty())
                .map(str::to_string),
            expires_at_ms: now_ms + expires_in.min(86_400) * 1000,
        })
    }
}

impl TokenEndpoint for HttpTokenEndpoint {
    fn exchange_code(
        &self,
        client: &OAuthClient,
        code: &str,
        verifier: &str,
        redirect_uri: &str,
        now_ms: u64,
    ) -> MailResult<TokenGrant> {
        self.post(
            &[
                ("grant_type", "authorization_code"),
                ("code", code),
                ("code_verifier", verifier),
                ("redirect_uri", redirect_uri),
                ("client_id", &client.client_id),
                ("client_secret", client.client_secret.as_str()),
            ],
            now_ms,
        )
    }

    fn refresh(
        &self,
        client: &OAuthClient,
        refresh_token: &str,
        now_ms: u64,
    ) -> MailResult<TokenGrant> {
        self.post(
            &[
                ("grant_type", "refresh_token"),
                ("refresh_token", refresh_token),
                ("client_id", &client.client_id),
                ("client_secret", client.client_secret.as_str()),
            ],
            now_ms,
        )
    }
}

fn system_now_ms() -> u64 {
    u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or(0)
}

// ------------------------------------------------------------ token upkeep

/// Keeps an OAuth account's access token usable: reuse while valid, refresh
/// shortly before it expires, persist the result in the keychain. One refresh
/// at a time, so a burst of operations never spends the refresh token twice.
pub struct OAuthTokens {
    clients: Arc<OAuthClientStore>,
    endpoint: Arc<dyn TokenEndpoint>,
    store: Arc<MailAccountStore>,
    now_ms: fn() -> u64,
    refresh_lock: Mutex<()>,
}

impl OAuthTokens {
    pub fn new(
        clients: Arc<OAuthClientStore>,
        endpoint: Arc<dyn TokenEndpoint>,
        store: Arc<MailAccountStore>,
    ) -> Self {
        Self {
            clients,
            endpoint,
            store,
            now_ms: system_now_ms,
            refresh_lock: Mutex::new(()),
        }
    }

    #[cfg(test)]
    pub(super) fn with_clock(mut self, now_ms: fn() -> u64) -> Self {
        self.now_ms = now_ms;
        self
    }

    /// The account's secret with an access token valid for at least the margin.
    pub fn fresh_secret(&self, account: &MailAccount) -> MailResult<MailSecret> {
        let _only_one = self
            .refresh_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // Re-read under the lock: another operation may have just refreshed.
        let secret = self.store.secret(account)?;
        let MailSecret::OAuth {
            refresh_token,
            access_token,
            access_expires_at_ms,
        } = &secret
        else {
            return Ok(secret);
        };
        let now = (self.now_ms)();
        if access_token.is_some()
            && access_expires_at_ms.is_some_and(|expires| expires > now + REFRESH_MARGIN_MS)
        {
            return Ok(secret);
        }
        let client = self.clients.get(account.provider)?.ok_or(err(
            MailErrorCode::CredentialInvalid,
            "the Google OAuth client is not configured",
        ))?;
        let grant = match self.endpoint.refresh(&client, refresh_token, now) {
            Ok(grant) => grant,
            Err(error) => {
                if error.code == MailErrorCode::CredentialInvalid {
                    // Settings shows "re-authorize"; no browser is opened here.
                    let _ = self.store.record_authorization(&account.id, None);
                }
                return Err(error);
            }
        };
        let renewed = MailSecret::OAuth {
            // Google omits the refresh token on a refresh; keep the stored one.
            refresh_token: grant.refresh_token.unwrap_or_else(|| refresh_token.clone()),
            access_token: Some(grant.access_token),
            access_expires_at_ms: Some(grant.expires_at_ms),
        };
        self.store.update_secret(account, &renewed)?;
        Ok(renewed)
    }
}

// ----------------------------------------------------------- authorization

/// A sign-in that has produced its authorization URL and is waiting for the
/// browser redirect. The URL goes to the Renderer, which opens it; the Renderer
/// never sees a code or token.
pub struct PendingAuthorization {
    receiver: LoopbackReceiver,
    pkce: Pkce,
    state: String,
    client: OAuthClient,
    name: String,
    address: String,
    /// Re-authorizing keeps this account and replaces only its credential.
    existing: Option<MailAccount>,
    cancel: Arc<AtomicBool>,
}

pub fn begin_authorization(
    store: &MailAccountStore,
    clients: &OAuthClientStore,
    egress: &dyn MailEgress,
    name: &str,
    address: &str,
) -> MailResult<PendingAuthorization> {
    validate_name(name)?;
    validate_address(address)?;
    if store.find(name).is_ok() {
        return Err(err(
            MailErrorCode::AccountExists,
            "an account with that name exists",
        ));
    }
    let client = clients.get(Provider::Gmail)?.ok_or(err(
        MailErrorCode::InvalidAccount,
        "enter the Google OAuth client id and secret first",
    ))?;
    pending(egress, client, name, address, None)
}

/// Sign an existing Gmail OAuth account in again (its refresh token expired or
/// was revoked). Only ever started by the user from Settings.
pub fn begin_reauthorization(
    store: &MailAccountStore,
    clients: &OAuthClientStore,
    egress: &dyn MailEgress,
    name: &str,
) -> MailResult<PendingAuthorization> {
    let account = store.find(name)?;
    if account.auth != AuthKind::OAuth {
        return Err(err(
            MailErrorCode::InvalidAccount,
            "only OAuth accounts are re-authorized",
        ));
    }
    let client = clients.get(account.provider)?.ok_or(err(
        MailErrorCode::InvalidAccount,
        "enter the Google OAuth client id and secret first",
    ))?;
    let (name, address) = (account.name.clone(), account.address.clone());
    pending(egress, client, &name, &address, Some(account))
}

fn pending(
    egress: &dyn MailEgress,
    client: OAuthClient,
    name: &str,
    address: &str,
    existing: Option<MailAccount>,
) -> MailResult<PendingAuthorization> {
    // Refuse before opening a listener or giving out a URL.
    egress.admit_session()?;
    let receiver = LoopbackReceiver::bind()?;
    Ok(PendingAuthorization {
        receiver,
        pkce: Pkce::generate(),
        state: random_state(),
        client,
        name: name.to_string(),
        address: address.to_string(),
        existing,
        cancel: Arc::new(AtomicBool::new(false)),
    })
}

impl PendingAuthorization {
    /// Setting the returned flag ends [`Self::complete`] with `cancelled`.
    pub fn canceller(&self) -> Arc<AtomicBool> {
        self.cancel.clone()
    }

    pub fn authorization_url(&self) -> String {
        authorization_url(
            &self.client,
            &self.receiver.redirect_uri(),
            &self.state,
            &self.pkce.challenge,
            &self.address,
        )
    }

    /// Wait for the redirect, exchange the code and create the account.
    pub fn complete(
        self,
        endpoint: &dyn TokenEndpoint,
        store: &MailAccountStore,
        timeout: Duration,
    ) -> MailResult<MailAccount> {
        let redirect_uri = self.receiver.redirect_uri();
        let code = self
            .receiver
            .wait_for_code_until(&self.state, timeout, &self.cancel)?;
        let grant = endpoint.exchange_code(
            &self.client,
            &code,
            &self.pkce.verifier,
            &redirect_uri,
            system_now_ms(),
        )?;
        let refresh_token = grant.refresh_token.ok_or(err(
            MailErrorCode::CredentialInvalid,
            "Google did not return a refresh token; authorize again",
        ))?;
        if let Some(account) = self.existing {
            store.update_secret(
                &account,
                &MailSecret::OAuth {
                    refresh_token,
                    access_token: Some(grant.access_token),
                    access_expires_at_ms: Some(grant.expires_at_ms),
                },
            )?;
            store.record_authorization(&account.id, Some(super::account::now_ms()))?;
            return store.find(&account.name);
        }
        store.add(
            &self.name,
            Provider::Gmail,
            &self.address,
            AuthKind::OAuth,
            &MailSecret::OAuth {
                refresh_token,
                access_token: Some(grant.access_token),
                access_expires_at_ms: Some(grant.expires_at_ms),
            },
        )
    }
}
