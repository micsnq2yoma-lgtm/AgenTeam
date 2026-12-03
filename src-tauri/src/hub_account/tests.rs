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
    speech_requests: AtomicU32,
    speech_deletes: AtomicU32,
    speech_failure: AtomicBool,
    speech_limited: AtomicBool,
    speech_body_sizes: Mutex<Vec<usize>>,
    // Skills center
    catalog: Mutex<Vec<Value>>,
    bundles: Mutex<std::collections::HashMap<(String, String), Vec<u8>>>,
    reports: Mutex<Vec<Value>>,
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

fn authed(hub: &FakeHub, h: &HeaderMap) -> bool {
    bearer(h) == *hub.access.lock().unwrap()
}

async fn catalog(State(hub): State<Shared>, h: HeaderMap) -> Response {
    if !authed(&hub, &h) {
        return error(StatusCode::UNAUTHORIZED, "invalid_token");
    }
    Json(json!({ "skills": *hub.catalog.lock().unwrap() })).into_response()
}

async fn bundle(
    State(hub): State<Shared>,
    h: HeaderMap,
    axum::extract::Path((name, version)): axum::extract::Path<(String, String)>,
) -> Response {
    if !authed(&hub, &h) {
        return error(StatusCode::UNAUTHORIZED, "invalid_token");
    }
    match hub.bundles.lock().unwrap().get(&(name, version)) {
        Some(bytes) => bytes.clone().into_response(),
        None => error(StatusCode::NOT_FOUND, "not_found"),
    }
}

async fn report(State(hub): State<Shared>, h: HeaderMap, Json(body): Json<Value>) -> Response {
    if !authed(&hub, &h) {
        return error(StatusCode::UNAUTHORIZED, "invalid_token");
    }
    hub.reports.lock().unwrap().push(body);
    StatusCode::NO_CONTENT.into_response()
}

async fn speech_upload(
    State(hub): State<Shared>,
    h: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    hub.speech_requests.fetch_add(1, Ordering::SeqCst);
    hub.speech_body_sizes.lock().unwrap().push(body.len());
    if !authed(&hub, &h) {
        return error(StatusCode::UNAUTHORIZED, "invalid_token");
    }
    (
        StatusCode::ACCEPTED,
        Json(json!({"job_id": h["idempotency-key"].to_str().unwrap()})),
    )
        .into_response()
}

async fn speech_poll(
    State(hub): State<Shared>,
    h: HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Response {
    if hub.reject_all.load(Ordering::SeqCst) || !authed(&hub, &h) {
        return error(StatusCode::UNAUTHORIZED, "invalid_token");
    }
    if id == uuid::Uuid::nil().to_string() || hub.speech_limited.swap(false, Ordering::SeqCst) {
        return (StatusCode::TOO_MANY_REQUESTS, Json(json!({"error": {
            "code": "quota_exceeded", "message": "synthetic-private-result-sentinel", "retry_after_seconds":42
        }}))).into_response();
    }
    if hub.speech_failure.load(Ordering::SeqCst) {
        return Json(json!({"job_id":id,"state":"failed","error":{"code":"transcription_failed","message":"failed"}})).into_response();
    }
    Json(json!({"job_id":id, "state":"succeeded","segments":[]})).into_response()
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
        .route("/v1/speech/jobs", post(speech_upload))
        .route(
            "/v1/speech/jobs/{id}",
            get(speech_poll).delete(|State(hub): State<Shared>, h: HeaderMap| async move {
                if authed(&hub, &h) {
                    hub.speech_deletes.fetch_add(1, Ordering::SeqCst);
                    StatusCode::NO_CONTENT
                } else {
                    StatusCode::UNAUTHORIZED
                }
            }),
        )
        .route("/v1/skills", get(catalog))
        .route("/v1/skills/{name}/versions/{version}/bundle", get(bundle))
        .route("/v1/devices/current/skills", axum::routing::put(report))
        .with_state(hub.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tauri::async_runtime::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://127.0.0.1:{}", addr.port()), hub)
}

pub(crate) struct Fixture {
    _dir: tempfile::TempDir,
    path: std::path::PathBuf,
    vault: Arc<MemoryVault>,
    now: Arc<AtomicI64>,
    events: Arc<Mutex<Vec<HubAccountStatus>>>,
    base: String,
    hub: Shared,
}

impl Fixture {
    pub(crate) fn speech_counts(&self) -> (u32, u32) {
        (
            self.hub.speech_requests.load(Ordering::SeqCst),
            self.hub.speech_deletes.load(Ordering::SeqCst),
        )
    }
    pub(crate) fn limit_speech_poll(&self) {
        self.hub.speech_limited.store(true, Ordering::SeqCst);
    }
    pub(crate) fn reject_speech_tokens(&self, reject: bool) {
        self.hub.reject_all.store(reject, Ordering::SeqCst);
    }
    pub(crate) fn fail_speech(&self) {
        self.hub.speech_failure.store(true, Ordering::SeqCst);
    }
    pub(crate) async fn new() -> Self {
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

    pub(crate) async fn signed_in(&self) -> HubAccountManager {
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

// ------------------------------------------------------------- team Skills

mod skills_sync {
    use super::*;
    use crate::hub_account::skills::{
        signed_message, skill_codes, HubSkillStatus, HubSkills, InstallFuture, InstallOutcome,
        SkillInstaller, TrustedKeys,
    };
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;
    use ed25519_dalek::{Signer, SigningKey};
    use sha2::{Digest, Sha256};

    const KEY_ID: &str = "skills-2026";

    fn signer() -> SigningKey {
        SigningKey::from_bytes(&[7u8; 32])
    }

    fn trusted() -> TrustedKeys {
        let pk = STANDARD.encode(signer().verifying_key().to_bytes());
        TrustedKeys::from_json(&format!(r#"{{"keys":{{"{KEY_ID}":"{pk}"}}}}"#)).unwrap()
    }

    /// `pinned()` falls back to "no keys" (refuse every install) on a bad
    /// file, so a malformed pin would only surface as a runtime warning.
    #[test]
    fn pinned_key_file_parses_and_trusts_the_ci_signing_key() {
        let file = include_str!("../../../src/shared/hub-skill-keys.json");
        let keys = TrustedKeys::from_json(file).expect("pinned key file must be valid");
        assert!(!keys.is_empty());
        let ids: serde_json::Value = serde_json::from_str(file).unwrap();
        assert!(ids["keys"][KEY_ID].is_string());
    }

    fn hexsha(bytes: &[u8]) -> String {
        Sha256::digest(bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    /// Publish `bytes` as `name@version` on the fake Hub, signed by `key`.
    fn publish(
        hub: &FakeHub,
        key: &SigningKey,
        name: &str,
        version: &str,
        policy: &str,
        bytes: &[u8],
    ) {
        let sha = hexsha(bytes);
        let sig = key.sign(signed_message(name, version, &sha).as_bytes());
        let entry = json!({
            "name": name, "description": format!("{name} skill"), "policy": policy,
            "current": { "version": version, "sha256": sha, "size": bytes.len(),
                         "signature": STANDARD.encode(sig.to_bytes()), "key_id": KEY_ID,
                         "commit": "abcdef0", "published_at": "2026-12-02T00:00:00Z", "yanked": false }
        });
        let mut catalog = hub.catalog.lock().unwrap();
        catalog.retain(|e| e["name"] != name);
        catalog.push(entry);
        hub.bundles
            .lock()
            .unwrap()
            .insert((name.into(), version.into()), bytes.to_vec());
    }

    #[derive(Default)]
    struct FakeInstaller {
        calls: Mutex<Vec<(String, bool, Vec<u8>)>>,
        conflict: Mutex<std::collections::HashSet<String>>,
        fail: AtomicBool,
    }

    impl SkillInstaller for FakeInstaller {
        fn install_zip<'a>(
            &'a self,
            zip_path: &'a std::path::Path,
            folder: &'a str,
            overwrite: bool,
        ) -> InstallFuture<'a> {
            Box::pin(async move {
                let bytes = std::fs::read(zip_path).map_err(|e| e.to_string())?;
                self.calls
                    .lock()
                    .unwrap()
                    .push((folder.to_string(), overwrite, bytes));
                if self.fail.load(Ordering::SeqCst) {
                    return Err("disk full".into());
                }
                if !overwrite && self.conflict.lock().unwrap().contains(folder) {
                    return Ok(InstallOutcome::Conflict);
                }
                Ok(InstallOutcome::Installed)
            })
        }
    }

    struct SkillsFixture {
        f: Fixture,
        installer: Arc<FakeInstaller>,
        skills: HubSkills,
    }

    async fn setup(keys: TrustedKeys) -> SkillsFixture {
        let f = Fixture::new().await;
        let account = Arc::new(f.signed_in().await);
        let installer = Arc::new(FakeInstaller::default());
        let now = Arc::clone(&f.now);
        let skills = HubSkills::new(
            account,
            installer.clone(),
            keys,
            f.path.parent().unwrap().join("skills.json"),
            Arc::new(move || now.load(Ordering::SeqCst)),
            None,
        );
        SkillsFixture {
            f,
            installer,
            skills,
        }
    }

    fn status_of(state: &crate::hub_account::skills::HubSkillsState, name: &str) -> HubSkillStatus {
        state.skills.iter().find(|s| s.name == name).unwrap().status
    }

    #[tokio::test]
    async fn required_skills_install_and_others_wait_for_the_user() {
        let t = setup(trusted()).await;
        publish(
            &t.f.hub,
            &signer(),
            "invoice",
            "1",
            "required",
            b"zip-invoice-1",
        );
        publish(
            &t.f.hub,
            &signer(),
            "notes",
            "1",
            "recommended",
            b"zip-notes-1",
        );
        let state = t.skills.sync(true).await.unwrap();
        assert_eq!(status_of(&state, "invoice"), HubSkillStatus::Installed);
        assert_eq!(status_of(&state, "notes"), HubSkillStatus::NotInstalled);
        let calls = t.installer.calls.lock().unwrap().clone();
        assert_eq!(calls.len(), 1);
        assert_eq!((calls[0].0.as_str(), calls[0].1), ("invoice", false));
        assert_eq!(
            calls[0].2, b"zip-invoice-1",
            "installer gets the exact verified bytes"
        );
        assert_eq!(
            t.f.hub.reports.lock().unwrap().last().unwrap()["installed"],
            json!([{ "name": "invoice", "version": "1" }])
        );
        // Nothing changes on a second sync.
        t.skills.sync(true).await.unwrap();
        assert_eq!(t.installer.calls.lock().unwrap().len(), 1);

        // The user installs a recommended Skill on request.
        let state = t.skills.install("notes").await.unwrap();
        assert_eq!(status_of(&state, "notes"), HubSkillStatus::Installed);
        assert_eq!(
            t.f.hub.reports.lock().unwrap().last().unwrap()["installed"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
    }

    #[tokio::test]
    async fn new_versions_update_and_yanks_roll_back_hub_installed_skills() {
        let t = setup(trusted()).await;
        publish(&t.f.hub, &signer(), "invoice", "1", "required", b"v1");
        t.skills.sync(true).await.unwrap();
        publish(&t.f.hub, &signer(), "invoice", "2", "required", b"v2");
        let state = t.skills.sync(true).await.unwrap();
        assert_eq!(state.skills[0].installed_version.as_deref(), Some("2"));
        assert!(
            t.installer.calls.lock().unwrap()[1].1,
            "update overwrites our own folder"
        );
        // Admin yanks 2: the catalog points back at 1 and the client follows.
        publish(&t.f.hub, &signer(), "invoice", "1", "required", b"v1");
        let state = t.skills.sync(true).await.unwrap();
        assert_eq!(state.skills[0].installed_version.as_deref(), Some("1"));
        assert_eq!(t.installer.calls.lock().unwrap().len(), 3);

        // Optional Skills installed earlier only show that an update exists.
        publish(&t.f.hub, &signer(), "extra", "1", "optional", b"e1");
        t.skills.install("extra").await.unwrap();
        publish(&t.f.hub, &signer(), "extra", "2", "optional", b"e2");
        let state = t.skills.sync(true).await.unwrap();
        assert_eq!(status_of(&state, "extra"), HubSkillStatus::UpdateAvailable);
    }

    #[tokio::test]
    async fn bundles_that_fail_verification_never_reach_the_installer() {
        let t = setup(trusted()).await;
        // Signed by a key the app does not pin.
        let rogue = SigningKey::from_bytes(&[9u8; 32]);
        publish(&t.f.hub, &rogue, "rogue", "1", "required", b"evil");
        // Hub serves different bytes than the catalog describes.
        publish(&t.f.hub, &signer(), "swapped", "1", "required", b"good");
        t.f.hub
            .bundles
            .lock()
            .unwrap()
            .insert(("swapped".into(), "1".into()), b"evil".to_vec());
        let state = t.skills.sync(true).await.unwrap();
        let err = |n: &str| {
            state
                .skills
                .iter()
                .find(|s| s.name == n)
                .unwrap()
                .error
                .clone()
        };
        assert_eq!(
            err("rogue").as_deref(),
            Some(skill_codes::INVALID_SIGNATURE)
        );
        assert_eq!(
            err("swapped").as_deref(),
            Some(skill_codes::BUNDLE_MISMATCH)
        );
        assert!(t.installer.calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn without_pinned_keys_nothing_is_installed() {
        let t = setup(TrustedKeys::default()).await;
        publish(&t.f.hub, &signer(), "invoice", "1", "required", b"v1");
        let state = t.skills.sync(true).await.unwrap();
        assert!(!state.trusted_keys);
        assert_eq!(
            state.skills[0].error.as_deref(),
            Some(skill_codes::NO_TRUSTED_KEYS)
        );
        assert!(t.installer.calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_users_own_skill_with_the_same_name_is_never_overwritten() {
        let t = setup(trusted()).await;
        t.installer
            .conflict
            .lock()
            .unwrap()
            .insert("invoice".into());
        publish(&t.f.hub, &signer(), "invoice", "1", "required", b"v1");
        let state = t.skills.sync(true).await.unwrap();
        assert_eq!(status_of(&state, "invoice"), HubSkillStatus::Conflict);
        assert!(
            !t.installer.calls.lock().unwrap()[0].1,
            "never asked to overwrite"
        );
        // Later syncs do not keep retrying the conflicting folder.
        t.skills.sync(true).await.unwrap();
        assert_eq!(t.installer.calls.lock().unwrap().len(), 1);
        // After the user removes their copy, an explicit install succeeds.
        t.installer.conflict.lock().unwrap().clear();
        let state = t.skills.install("invoice").await.unwrap();
        assert_eq!(status_of(&state, "invoice"), HubSkillStatus::Installed);
    }

    #[tokio::test]
    async fn installer_failure_is_reported_and_retried_next_time() {
        let t = setup(trusted()).await;
        t.installer.fail.store(true, Ordering::SeqCst);
        publish(&t.f.hub, &signer(), "invoice", "1", "required", b"v1");
        let state = t.skills.sync(true).await.unwrap();
        assert_eq!(
            state.skills[0].error.as_deref(),
            Some(skill_codes::INSTALL_FAILED)
        );
        assert_eq!(status_of(&state, "invoice"), HubSkillStatus::NotInstalled);
        t.installer.fail.store(false, Ordering::SeqCst);
        let state = t.skills.sync(true).await.unwrap();
        assert_eq!(status_of(&state, "invoice"), HubSkillStatus::Installed);
        assert!(state.skills[0].error.is_none());
    }

    #[tokio::test]
    async fn signed_out_sync_changes_nothing() {
        let t = setup(trusted()).await;
        publish(&t.f.hub, &signer(), "invoice", "1", "required", b"v1");
        // logout via a fresh manager view is not possible here; simulate by
        // making Hub reject the session for good.
        t.f.hub.reject_all.store(true, Ordering::SeqCst);
        *t.f.hub.access.lock().unwrap() = "revoked".into();
        *t.f.hub.refresh.lock().unwrap() = "revoked".into();
        let e = t.skills.sync(true).await.unwrap_err();
        assert_eq!(e.code, codes::NEEDS_RELOGIN);
        assert!(t.installer.calls.lock().unwrap().is_empty());
        assert!(t.skills.state().await.last_error.is_some());
    }

    #[tokio::test]
    async fn the_install_record_survives_restart() {
        let t = setup(trusted()).await;
        publish(&t.f.hub, &signer(), "invoice", "1", "required", b"v1");
        t.skills.sync(true).await.unwrap();
        let record = t.f.path.parent().unwrap().join("skills.json");
        let text = std::fs::read_to_string(&record).unwrap();
        assert!(
            text.contains("\"invoice\"") && text.contains("\"version\": \"1\""),
            "{text}"
        );
        assert!(!text.contains("at_"), "no tokens in the record");
    }
}

#[tokio::test]
async fn speech_upload_requires_consent_and_same_member_and_replays_the_body_after_refresh() {
    let f = Fixture::new().await;
    let manager = f.signed_in().await;
    let owner = manager.speech_owner().await.unwrap();
    let key = uuid::Uuid::new_v4();
    let config = f._dir.path().join("config.json");
    let file = f._dir.path().join("fixture.ogg");
    let bytes = vec![1u8; 131_079];
    std::fs::write(&file, &bytes).unwrap();
    let upload = || manager.upload_speech(&owner, key, &file, "audio/ogg", true, &config);
    assert_eq!(upload().await.unwrap_err().code, "speech_consent_required");
    std::fs::write(&config, br#"{"cloudSpeechUploadConsent":true}"#).unwrap();
    let mut wrong = owner.clone();
    wrong.user_id.push('x');
    assert!(manager
        .upload_speech(&wrong, key, &file, "audio/ogg", true, &config)
        .await
        .is_err());
    assert_eq!(f.hub.speech_requests.load(Ordering::SeqCst), 0);
    *f.hub.access.lock().unwrap() = "rotated".into();
    assert_eq!(upload().await.unwrap(), key);
    assert_eq!(
        *f.hub.speech_body_sizes.lock().unwrap(),
        vec![bytes.len(), bytes.len()]
    );
    assert_eq!(f.hub.refresh_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        manager
            .poll_speech(&owner, key)
            .await
            .unwrap()
            .segments
            .unwrap()
            .len(),
        0
    );
    let busy = manager
        .poll_speech(&owner, uuid::Uuid::nil())
        .await
        .err()
        .unwrap();
    assert_eq!(busy.code, "quota_exceeded");
    assert!(!busy
        .to_string()
        .contains("synthetic-private-result-sentinel"));
    assert_eq!(busy.retry_after_seconds, Some(42));
    f.hub.reject_all.store(true, Ordering::SeqCst);
    assert_eq!(
        manager.poll_speech(&owner, key).await.err().unwrap().code,
        codes::NEEDS_RELOGIN
    );
    assert_eq!(manager.status().await.state, AccountState::NeedsRelogin);
    assert!(upload().await.is_err());
    assert_eq!(f.hub.speech_requests.load(Ordering::SeqCst), 2);
}
