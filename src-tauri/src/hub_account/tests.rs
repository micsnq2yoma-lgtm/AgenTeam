//! Hub account client against a loopback fake Hub (no network, no real keychain).

use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};

use super::manager::{normalize_base_url, Clock, HubAccountManager};
use super::store::{self, MemoryVault, TokenVault};
use super::types::{codes, AccountState, HubAccountStatus, LoginKind};

#[derive(Default)]
struct FakeHub {
    access: Mutex<String>,
    refresh: Mutex<String>,
    spent_refresh: Mutex<Vec<String>>,
    serial: AtomicU32,
    refresh_calls: AtomicU32,
    logout_calls: AtomicU32,
    /// Next refresh answers this status instead of rotating (e.g. 503).
    refresh_status: Mutex<Option<StatusCode>>,
    /// Next verify answers this Hub error.
    verify_error: Mutex<Option<(StatusCode, &'static str)>>,
    /// Protected endpoint rejects even a current token.
    reject_all: AtomicBool,
}

type Shared = Arc<FakeHub>;

fn error(status: StatusCode, code: &str) -> Response {
    let mut body = json!({ "error": { "code": code, "message": code } });
    if status == StatusCode::TOO_MANY_REQUESTS {
        body["error"]["retry_after_seconds"] = json!(42);
    }
    (status, Json(body)).into_response()
}

fn bearer(h: &HeaderMap) -> String {
    h.get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("")
        .to_string()
}

fn mint(hub: &FakeHub) -> Value {
    let n = hub.serial.fetch_add(1, Ordering::SeqCst) + 1;
    let (at, rt) = (format!("at_{n}"), format!("rt_{n}"));
    *hub.access.lock().unwrap() = at.clone();
    *hub.refresh.lock().unwrap() = rt.clone();
    json!({ "token_type": "Bearer", "access_token": at, "access_expires_in": 900,
            "refresh_token": rt, "refresh_expires_in": 2_592_000 })
}

async fn send(Json(body): Json<Value>) -> Response {
    if body
        .get("phone")
        .or(body.get("email"))
        .and_then(Value::as_str)
        == Some("busy@example.com")
    {
        return error(StatusCode::TOO_MANY_REQUESTS, "rate_limited");
    }
    (
        StatusCode::ACCEPTED,
        Json(json!({ "cooldown_seconds": 60, "expires_in_seconds": 600 })),
    )
        .into_response()
}

async fn verify(State(hub): State<Shared>, Json(body): Json<Value>) -> Response {
    if let Some((status, code)) = hub.verify_error.lock().unwrap().take() {
        return error(status, code);
    }
    assert_eq!(body["device"]["platform"], "macos");
    assert_eq!(body["device"]["name"], "Test Mac");
    if body["code"] != "123456" {
        return error(StatusCode::BAD_REQUEST, "invalid_code");
    }
    let mut grant = mint(&hub);
    grant["user"] = json!({ "id": "user-1", "created_at": "2026-12-02T00:00:00Z" });
    grant["device"] = json!({ "id": "device-1" });
    grant["new_account"] = json!(false);
    Json(grant).into_response()
}

async fn refresh(State(hub): State<Shared>, Json(body): Json<Value>) -> Response {
    hub.refresh_calls.fetch_add(1, Ordering::SeqCst);
    if let Some(status) = hub.refresh_status.lock().unwrap().take() {
        return error(status, "upstream_unavailable");
    }
    let presented = body["refresh_token"].as_str().unwrap_or("").to_string();
    if hub.spent_refresh.lock().unwrap().contains(&presented) {
        return error(StatusCode::UNAUTHORIZED, "refresh_token_reused");
    }
    if *hub.refresh.lock().unwrap() != presented {
        return error(StatusCode::UNAUTHORIZED, "invalid_token");
    }
    hub.spent_refresh.lock().unwrap().push(presented);
    Json(mint(&hub)).into_response()
}

async fn me(State(hub): State<Shared>, h: HeaderMap) -> Response {
    if bearer(&h) != *hub.access.lock().unwrap() {
        return error(StatusCode::UNAUTHORIZED, "invalid_token");
    }
    Json(json!({ "user": { "id": "user-1" }, "identities": [{ "kind": "email", "value": "a@example.com", "verified": true }], "device_id": "device-1" })).into_response()
}

async fn devices(State(hub): State<Shared>, h: HeaderMap) -> Response {
    if hub.reject_all.load(Ordering::SeqCst) || bearer(&h) != *hub.access.lock().unwrap() {
        return error(StatusCode::UNAUTHORIZED, "invalid_token");
    }
    Json(json!({ "devices": [] })).into_response()
}

async fn logout(State(hub): State<Shared>) -> StatusCode {
    hub.logout_calls.fetch_add(1, Ordering::SeqCst);
    *hub.access.lock().unwrap() = String::new();
    *hub.refresh.lock().unwrap() = String::new();
    StatusCode::NO_CONTENT
}

async fn start_hub() -> (String, Shared) {
    let hub = Shared::default();
    let app = Router::new()
        .route("/v1/auth/{kind}/send", post(send))
        .route("/v1/auth/{kind}/verify", post(verify))
        .route("/v1/auth/refresh", post(refresh))
        .route("/v1/auth/logout", post(logout))
        .route("/v1/me", get(me))
        .route("/v1/devices", get(devices))
        .with_state(hub.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tauri::async_runtime::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://127.0.0.1:{}", addr.port()), hub)
}

struct Fixture {
    _dir: tempfile::TempDir,
    path: std::path::PathBuf,
    vault: Arc<MemoryVault>,
    now: Arc<AtomicI64>,
    events: Arc<Mutex<Vec<HubAccountStatus>>>,
    base: String,
    hub: Shared,
}

impl Fixture {
    async fn new() -> Self {
        let (base, hub) = start_hub().await;
        let dir = tempfile::tempdir().unwrap();
        Fixture {
            path: dir.path().join("hub").join("account.json"),
            _dir: dir,
            vault: Arc::new(MemoryVault::default()),
            now: Arc::new(AtomicI64::new(1_800_000_000)),
            events: Arc::default(),
            base,
            hub,
        }
    }

    fn manager(&self) -> HubAccountManager {
        let now = Arc::clone(&self.now);
        let clock: Clock = Arc::new(move || now.load(Ordering::SeqCst));
        let events = Arc::clone(&self.events);
        HubAccountManager::new(
            self.path.clone(),
            self.vault.clone(),
            // The fake Hub is on loopback; never route it through a proxy.
            crate::local_http::json_client(std::time::Duration::from_secs(10)),
            clock,
            "Test Mac".into(),
            "macos",
            Some(Arc::new(move |s| events.lock().unwrap().push(s))),
        )
    }

    async fn signed_in(&self) -> HubAccountManager {
        let m = self.manager();
        m.set_base_url(Some(&self.base)).await.unwrap();
        m.send_code(LoginKind::Email, "a@example.com")
            .await
            .unwrap();
        let s = m
            .verify_code(LoginKind::Email, "a@example.com", "123456")
            .await
            .unwrap();
        assert_eq!(s.state, AccountState::SignedIn);
        m
    }

    fn advance(&self, secs: i64) {
        self.now.fetch_add(secs, Ordering::SeqCst);
    }

    fn stored_access(&self) -> Option<String> {
        self.vault.load(&self.base).unwrap().map(|t| t.access_token)
    }
}

#[test]
fn base_url_is_normalized_and_restricted() {
    assert_eq!(
        normalize_base_url(" https://Hub.Example.com/ ").unwrap(),
        "https://hub.example.com"
    );
    assert_eq!(
        normalize_base_url("https://hub.example.com:8443").unwrap(),
        "https://hub.example.com:8443"
    );
    assert_eq!(
        normalize_base_url("http://127.0.0.1:18080").unwrap(),
        "http://127.0.0.1:18080"
    );
    for bad in [
        "http://hub.example.com",
        "https://user:pw@hub.example.com",
        "https://hub.example.com/api",
        "https://hub.example.com?x=1",
        "ftp://hub.example.com",
        "hub.example.com",
    ] {
        assert_eq!(
            normalize_base_url(bad).unwrap_err().code,
            codes::INVALID_BASE_URL,
            "{bad}"
        );
    }
}

#[tokio::test]
async fn login_stores_tokens_only_in_the_vault() {
    let f = Fixture::new().await;
    let m = f.manager();
    assert_eq!(
        m.send_code(LoginKind::Email, "a@example.com")
            .await
            .unwrap_err()
            .code,
        codes::NOT_CONFIGURED
    );
    m.set_base_url(Some(&f.base)).await.unwrap();
    let sent = m
        .send_code(LoginKind::Email, "a@example.com")
        .await
        .unwrap();
    assert_eq!((sent.cooldown_seconds, sent.expires_in_seconds), (60, 600));
    let s = m
        .verify_code(LoginKind::Email, "a@example.com", "123456")
        .await
        .unwrap();
    assert_eq!(s.state, AccountState::SignedIn);
    assert_eq!(s.user_id.as_deref(), Some("user-1"));
    assert_eq!(s.device_id.as_deref(), Some("device-1"));
    assert_eq!(s.identities[0].value, "a@example.com");
    assert_eq!(f.stored_access().as_deref(), Some("at_1"));

    let file = std::fs::read_to_string(&f.path).unwrap();
    for event in f.events.lock().unwrap().iter() {
        let json = serde_json::to_string(event).unwrap();
        assert!(!json.contains("at_") && !json.contains("rt_"), "{json}");
    }
    assert!(
        !file.contains("at_") && !file.contains("rt_"),
        "tokens leaked to file: {file}"
    );
    assert!(file.contains("signedIn"));
}

#[tokio::test]
async fn hub_errors_pass_through_without_changing_state() {
    let f = Fixture::new().await;
    let m = f.manager();
    m.set_base_url(Some(&f.base)).await.unwrap();
    let e = m
        .send_code(LoginKind::Email, "busy@example.com")
        .await
        .unwrap_err();
    assert_eq!(
        (e.code.as_str(), e.retry_after_seconds),
        ("rate_limited", Some(42))
    );
    let e = m
        .verify_code(LoginKind::Email, "a@example.com", "000000")
        .await
        .unwrap_err();
    assert_eq!(e.code, "invalid_code");
    *f.hub.verify_error.lock().unwrap() = Some((StatusCode::FORBIDDEN, "not_invited"));
    let e = m
        .verify_code(LoginKind::Email, "a@example.com", "123456")
        .await
        .unwrap_err();
    assert_eq!(e.code, "not_invited");
    assert_eq!(m.status().await.state, AccountState::SignedOut);
    assert!(f.stored_access().is_none());
    // Malformed input never reaches Hub.
    assert_eq!(
        m.verify_code(LoginKind::Email, "a@example.com", "12ab")
            .await
            .unwrap_err()
            .code,
        "invalid_code"
    );
    assert_eq!(
        m.send_code(LoginKind::Sms, "  ").await.unwrap_err().code,
        "invalid_request"
    );
}

#[tokio::test]
async fn expired_access_is_refreshed_once_for_concurrent_callers() {
    let f = Fixture::new().await;
    let m = Arc::new(f.signed_in().await);
    f.advance(900); // access token (15 min) is now expired
    let mut tasks = Vec::new();
    for _ in 0..6 {
        let m = Arc::clone(&m);
        tasks.push(tauri::async_runtime::spawn(async move {
            m.authorized::<Value>(reqwest::Method::GET, "/v1/devices", None)
                .await
        }));
    }
    for t in tasks {
        t.await.unwrap().unwrap();
    }
    assert_eq!(f.hub.refresh_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        f.stored_access().as_deref(),
        Some("at_2"),
        "rotated pair is persisted"
    );
}

#[tokio::test]
async fn a_401_triggers_one_refresh_and_retry() {
    let f = Fixture::new().await;
    let m = f.signed_in().await;
    // Hub revoked the access token early (e.g. server-side rotation).
    *f.hub.access.lock().unwrap() = "at_server_side".into();
    // The refresh token is still current, so one refresh fixes it.
    let r: Value = m
        .authorized(reqwest::Method::GET, "/v1/devices", None)
        .await
        .unwrap();
    assert_eq!(r["devices"], json!([]));
    assert_eq!(f.hub.refresh_calls.load(Ordering::SeqCst), 1);
    assert_eq!(m.status().await.state, AccountState::SignedIn);
}

#[tokio::test]
async fn only_a_401_from_refresh_invalidates_the_login() {
    let f = Fixture::new().await;
    let m = f.signed_in().await;
    f.advance(900);
    // Hub outage during refresh: error, but still signed in with tokens kept.
    *f.hub.refresh_status.lock().unwrap() = Some(StatusCode::SERVICE_UNAVAILABLE);
    let e = m
        .authorized::<Value>(reqwest::Method::GET, "/v1/devices", None)
        .await
        .unwrap_err();
    assert_eq!(e.code, "upstream_unavailable");
    assert_eq!(m.status().await.state, AccountState::SignedIn);
    assert!(f.stored_access().is_some());

    // Someone else used our refresh token: Hub answers 401 refresh_token_reused.
    f.hub.spent_refresh.lock().unwrap().push("rt_1".into());
    let e = m
        .authorized::<Value>(reqwest::Method::GET, "/v1/devices", None)
        .await
        .unwrap_err();
    assert_eq!(e.code, codes::NEEDS_RELOGIN);
    let s = m.status().await;
    assert_eq!(s.state, AccountState::NeedsRelogin);
    assert_eq!(
        s.user_id.as_deref(),
        Some("user-1"),
        "account summary kept for relogin"
    );
    assert!(f.stored_access().is_none(), "rejected tokens are deleted");
    assert_eq!(
        m.authorized::<Value>(reqwest::Method::GET, "/v1/devices", None)
            .await
            .unwrap_err()
            .code,
        codes::NEEDS_RELOGIN
    );
    // Logging in again recovers.
    let s = m
        .verify_code(LoginKind::Email, "a@example.com", "123456")
        .await
        .unwrap();
    assert_eq!(s.state, AccountState::SignedIn);
}

#[tokio::test]
async fn persistent_401_after_refresh_needs_relogin() {
    let f = Fixture::new().await;
    let m = f.signed_in().await;
    f.hub.reject_all.store(true, Ordering::SeqCst);
    let e = m
        .authorized::<Value>(reqwest::Method::GET, "/v1/devices", None)
        .await
        .unwrap_err();
    assert_eq!(e.code, codes::NEEDS_RELOGIN);
    assert_eq!(m.status().await.state, AccountState::NeedsRelogin);
}

#[tokio::test]
async fn logout_revokes_on_hub_and_forgets_tokens() {
    let f = Fixture::new().await;
    let m = f.signed_in().await;
    let s = m.logout().await.unwrap();
    assert_eq!(f.hub.logout_calls.load(Ordering::SeqCst), 1);
    assert_eq!(s.state, AccountState::SignedOut);
    assert_eq!(
        s.base_url.as_deref(),
        Some(f.base.as_str()),
        "Hub URL is kept"
    );
    assert!(s.user_id.is_none());
    assert!(f.stored_access().is_none());
    assert_eq!(
        m.authorized::<Value>(reqwest::Method::GET, "/v1/devices", None)
            .await
            .unwrap_err()
            .code,
        codes::SIGNED_OUT
    );
}

#[tokio::test]
async fn changing_the_hub_url_signs_out() {
    let f = Fixture::new().await;
    let m = f.signed_in().await;
    let s = m
        .set_base_url(Some("https://other.example.com"))
        .await
        .unwrap();
    assert_eq!(s.state, AccountState::SignedOut);
    assert!(f.stored_access().is_none());
    // Same URL again is a no-op.
    let before = f.events.lock().unwrap().len();
    m.set_base_url(Some("https://other.example.com/"))
        .await
        .unwrap();
    assert_eq!(f.events.lock().unwrap().len(), before);
}

#[tokio::test]
async fn keychain_failure_never_leaves_an_unsaved_session() {
    let f = Fixture::new().await;
    let m = f.manager();
    m.set_base_url(Some(&f.base)).await.unwrap();
    f.vault.fail.store(true, Ordering::SeqCst);
    let e = m
        .verify_code(LoginKind::Email, "a@example.com", "123456")
        .await
        .unwrap_err();
    assert_eq!(e.code, codes::KEYCHAIN_UNAVAILABLE);
    assert_eq!(
        f.hub.logout_calls.load(Ordering::SeqCst),
        1,
        "the orphan device is revoked"
    );
    assert_eq!(m.status().await.state, AccountState::SignedOut);
}

#[tokio::test]
async fn restart_keeps_the_login_only_with_its_tokens() {
    let f = Fixture::new().await;
    drop(f.signed_in().await);
    let restarted = f.manager();
    assert_eq!(restarted.status().await.state, AccountState::SignedIn);
    restarted
        .authorized::<Value>(reqwest::Method::GET, "/v1/devices", None)
        .await
        .unwrap();

    // Keychain emptied (new machine, user cleared it): needs relogin, not signed in.
    f.vault.entries.lock().unwrap().clear();
    let restarted = f.manager();
    assert_eq!(restarted.status().await.state, AccountState::NeedsRelogin);

    // A corrupt file is treated as unconfigured, not as a crash.
    std::fs::write(&f.path, b"{not json").unwrap();
    assert_eq!(store::load_file(&f.path), store::AccountFile::default());
}
