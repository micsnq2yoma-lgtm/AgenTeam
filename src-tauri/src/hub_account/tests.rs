//! Hub account client against a loopback fake Hub (no network, no real keychain).

use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde_json::{json, Value};

use super::challenge::{normalize_challenge_identifier, target_sha256_hex, verify_pow};
use super::device_key::{verify_challenge, MemoryDeviceKeyStore};
use super::manager::{normalize_base_url, Clock, DeviceInfo, HubAccountManager};
use super::store::{self, MemoryVault, TokenVault};
use super::types::{codes, AccountState, HubAccountStatus, LoginKind};

#[derive(Default)]
struct FakeHub {
    access: Mutex<String>,
    refresh: Mutex<String>,
    spent_refresh: Mutex<Vec<String>>,
    serial: AtomicU32,
    refresh_calls: AtomicU32,
    proofs: Mutex<Vec<axum::http::HeaderMap>>,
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
    speech_not_enabled: AtomicBool,
    speech_body_sizes: Mutex<Vec<usize>>,
    // Challenge & PoW
    challenge_enabled: AtomicBool,
    last_challenge_body: Mutex<Option<Value>>,
    last_send_body: Mutex<Option<Value>>,
    last_verify_body: Mutex<Option<Value>>,
    // Teams, quota & account deletion
    teams: Mutex<Vec<Value>>,
    speech_quota: Mutex<Option<Value>>,
    delete_calls: AtomicU32,
    // Skills center
    catalog: Mutex<Vec<Value>>,
    bundles: Mutex<std::collections::HashMap<(String, String), Vec<u8>>>,
    reports: Mutex<Vec<Value>>,
    // Profile
    last_client_id: Mutex<Option<String>>,
    display_name: Mutex<Option<String>>,
    avatar: Mutex<Option<Vec<u8>>>,
    avatar_gets: AtomicU32,
    avatar_reject_413: AtomicBool,
    // Org icons (ISS-029 7A)
    team_icons: Mutex<std::collections::HashMap<String, Vec<u8>>>,
    team_icon_content_types: Mutex<std::collections::HashMap<String, String>>,
    team_icon_gets: AtomicU32,
    team_icon_304s: AtomicU32,
    team_icon_gate: Mutex<Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>>,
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

async fn challenge(State(hub): State<Shared>, Json(body): Json<Value>) -> Response {
    *hub.last_challenge_body.lock().unwrap() = Some(body);
    if !hub.challenge_enabled.load(Ordering::SeqCst) {
        return error(StatusCode::NOT_FOUND, "not_found");
    }
    Json(json!({
        "challenge_id": "ch-test-1234",
        "nonce": "nonce-1",
        "difficulty": 10,
        "expires_in": 120,
    }))
    .into_response()
}

async fn send(State(hub): State<Shared>, Json(body): Json<Value>) -> Response {
    *hub.last_send_body.lock().unwrap() = Some(body.clone());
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
    *hub.last_verify_body.lock().unwrap() = Some(body.clone());
    if let Some((status, code)) = hub.verify_error.lock().unwrap().take() {
        return error(status, code);
    }
    assert_eq!(body["device"]["platform"], "macos");
    assert_eq!(body["device"]["name"], "Test Mac");
    *hub.last_client_id.lock().unwrap() = body["device"]["client_id"].as_str().map(str::to_string);
    if body["code"] != "123456" {
        return error(StatusCode::BAD_REQUEST, "invalid_code");
    }
    let mut grant = mint(&hub);
    grant["user"] = user_json(&hub);
    grant["device"] = json!({ "id": "device-1" });
    grant["new_account"] = json!(false);
    Json(grant).into_response()
}

async fn refresh(State(hub): State<Shared>, headers: axum::http::HeaderMap, Json(body): Json<Value>) -> Response {
    hub.proofs.lock().unwrap().push(headers);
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

fn user_json(hub: &FakeHub) -> Value {
    let avatar = hub.avatar.lock().unwrap().as_ref().map(|bytes| {
        json!({ "sha256": super::avatar::sha256_hex(bytes), "updated_at": "2026-12-02T00:00:00Z" })
    });
    json!({ "id": "user-1", "created_at": "2026-12-02T00:00:00Z",
            "display_name": *hub.display_name.lock().unwrap(), "avatar": avatar })
}

fn me_json(hub: &FakeHub) -> Value {
    let mut body = json!({
        "user": user_json(hub),
        "identities": [{ "kind": "email", "value": "a@example.com", "verified": true }],
        "device_id": "device-1",
        "teams": *hub.teams.lock().unwrap(),
    });
    if let Some(quota) = hub.speech_quota.lock().unwrap().clone() {
        body["speech_quota"] = quota;
    }
    body
}

async fn join_team_handler(
    State(hub): State<Shared>,
    h: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !authed(&hub, &h) {
        return error(StatusCode::UNAUTHORIZED, "invalid_token");
    }
    if body["code"].as_str() != Some("AT9K-7M2P-X4WQ") {
        return error(StatusCode::FORBIDDEN, "invalid_team_code");
    }
    *hub.teams.lock().unwrap() = vec![json!({
        "id": "team-founders",
        "slug": "founders",
        "name": "核心团队",
        "role": "member",
        "joined_at": "2026-12-06T00:00:00Z",
    })];
    *hub.speech_quota.lock().unwrap() = Some(json!({
        "enabled": true,
        "daily_minutes": 120,
        "monthly_minutes": 1800,
    }));
    Json(json!({ "ok": true })).into_response()
}

async fn leave_team_handler(
    State(hub): State<Shared>,
    h: HeaderMap,
    axum::extract::Path(team_id): axum::extract::Path<String>,
) -> Response {
    if !authed(&hub, &h) {
        return error(StatusCode::UNAUTHORIZED, "invalid_token");
    }
    hub.teams
        .lock()
        .unwrap()
        .retain(|t| t["id"].as_str() != Some(team_id.as_str()));
    *hub.speech_quota.lock().unwrap() = Some(json!({
        "enabled": false,
        "daily_minutes": 0,
        "monthly_minutes": 0,
    }));
    StatusCode::NO_CONTENT.into_response()
}

async fn send_delete_code_handler(
    State(hub): State<Shared>,
    h: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !authed(&hub, &h) {
        return error(StatusCode::UNAUTHORIZED, "invalid_token");
    }
    *hub.last_send_body.lock().unwrap() = Some(body);
    (
        StatusCode::ACCEPTED,
        Json(json!({ "cooldown_seconds": 60, "expires_in_seconds": 300 })),
    )
        .into_response()
}

async fn delete_me_handler(
    State(hub): State<Shared>,
    h: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !authed(&hub, &h) {
        return error(StatusCode::UNAUTHORIZED, "invalid_token");
    }
    if body["code"].as_str() != Some("654321") {
        return error(StatusCode::BAD_REQUEST, "invalid_code");
    }
    hub.delete_calls.fetch_add(1, Ordering::SeqCst);
    StatusCode::NO_CONTENT.into_response()
}

async fn me(State(hub): State<Shared>, h: HeaderMap) -> Response {
    if bearer(&h) != *hub.access.lock().unwrap() {
        return error(StatusCode::UNAUTHORIZED, "invalid_token");
    }
    Json(me_json(&hub)).into_response()
}

async fn patch_me(State(hub): State<Shared>, h: HeaderMap, Json(body): Json<Value>) -> Response {
    if !authed(&hub, &h) {
        return error(StatusCode::UNAUTHORIZED, "invalid_token");
    }
    if hub.speech_not_enabled.load(Ordering::SeqCst) {
        return error(StatusCode::FORBIDDEN, "speech_not_enabled");
    }
    *hub.display_name.lock().unwrap() = body["display_name"].as_str().map(str::to_string);
    Json(me_json(&hub)).into_response()
}

async fn get_avatar(State(hub): State<Shared>, h: HeaderMap) -> Response {
    if !authed(&hub, &h) {
        return error(StatusCode::UNAUTHORIZED, "invalid_token");
    }
    if hub.speech_not_enabled.load(Ordering::SeqCst) {
        return error(StatusCode::FORBIDDEN, "speech_not_enabled");
    }
    hub.avatar_gets.fetch_add(1, Ordering::SeqCst);
    match hub.avatar.lock().unwrap().clone() {
        Some(bytes) => bytes.into_response(),
        None => error(StatusCode::NOT_FOUND, "not_found"),
    }
}

async fn get_team_icon(
    State(hub): State<Shared>,
    h: HeaderMap,
    axum::extract::Path(team_id): axum::extract::Path<String>,
) -> Response {
    if !authed(&hub, &h) {
        return error(StatusCode::UNAUTHORIZED, "invalid_token");
    }
    hub.team_icon_gets.fetch_add(1, Ordering::SeqCst);
    let Some(bytes) = hub.team_icons.lock().unwrap().get(&team_id).cloned() else {
        return error(StatusCode::NOT_FOUND, "not_found");
    };
    let content_type = hub
        .team_icon_content_types
        .lock()
        .unwrap()
        .get(&team_id)
        .cloned()
        .unwrap_or_else(|| {
            super::org_icon::sniff_mime(&bytes)
                .unwrap_or("application/octet-stream")
                .to_string()
        });
    let gate = hub.team_icon_gate.lock().unwrap().take();
    if let Some((arrived, release)) = gate {
        arrived.notify_one();
        release.notified().await;
    }
    let etag = format!("\"{}\"", super::org_icon::sha256_hex(&bytes));
    if h.get(axum::http::header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        == Some(etag.as_str())
    {
        hub.team_icon_304s.fetch_add(1, Ordering::SeqCst);
        return StatusCode::NOT_MODIFIED.into_response();
    }
    (
        StatusCode::OK,
        [
            (axum::http::header::CONTENT_TYPE, content_type.as_str()),
            (axum::http::header::CACHE_CONTROL, "private, max-age=86400"),
            (axum::http::header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (axum::http::header::ETAG, etag.as_str()),
        ],
        bytes,
    )
        .into_response()
}

async fn put_avatar(State(hub): State<Shared>, h: HeaderMap, body: axum::body::Bytes) -> Response {
    if !authed(&hub, &h) {
        return error(StatusCode::UNAUTHORIZED, "invalid_token");
    }
    if hub.speech_not_enabled.load(Ordering::SeqCst) {
        return error(StatusCode::FORBIDDEN, "speech_not_enabled");
    }
    if hub.avatar_reject_413.load(Ordering::SeqCst) {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    let declared = h
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if super::avatar::sniff_mime(&body) != Some(declared) || body.len() > 256 * 1024 {
        return error(StatusCode::BAD_REQUEST, "invalid_avatar");
    }
    *hub.avatar.lock().unwrap() = Some(body.to_vec());
    Json(me_json(&hub)).into_response()
}

async fn delete_avatar(State(hub): State<Shared>, h: HeaderMap) -> Response {
    if !authed(&hub, &h) {
        return error(StatusCode::UNAUTHORIZED, "invalid_token");
    }
    if hub.speech_not_enabled.load(Ordering::SeqCst) {
        return error(StatusCode::FORBIDDEN, "speech_not_enabled");
    }
    *hub.avatar.lock().unwrap() = None;
    Json(me_json(&hub)).into_response()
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
    if hub.speech_not_enabled.load(Ordering::SeqCst) {
        return error(StatusCode::FORBIDDEN, "speech_not_enabled");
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
    if hub.speech_not_enabled.load(Ordering::SeqCst) {
        return error(StatusCode::FORBIDDEN, "speech_not_enabled");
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
    if hub.speech_not_enabled.load(Ordering::SeqCst) {
        return error(StatusCode::FORBIDDEN, "speech_not_enabled");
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
    if hub.speech_not_enabled.load(Ordering::SeqCst) {
        return error(StatusCode::FORBIDDEN, "speech_not_enabled");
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
        .route("/v1/auth/challenge", post(challenge))
        .route("/v1/auth/{kind}/send", post(send))
        .route("/v1/auth/{kind}/verify", post(verify))
        .route("/v1/auth/refresh", post(refresh))
        .route("/v1/auth/logout", post(logout))
        .route("/v1/me", get(me).patch(patch_me).delete(delete_me_handler))
        .route("/v1/me/delete-code", post(send_delete_code_handler))
        .route("/v1/teams/join", post(join_team_handler))
        .route("/v1/me/teams/{id}", delete(leave_team_handler))
        .route(
            "/v1/me/avatar",
            get(get_avatar).put(put_avatar).delete(delete_avatar),
        )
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
        .route("/v1/teams/{team_id}/icon", get(get_team_icon))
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
    device_keys: Arc<MemoryDeviceKeyStore>,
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
            device_keys: Arc::new(MemoryDeviceKeyStore::default()),
            now: Arc::new(AtomicI64::new(1_800_000_000)),
            events: Arc::default(),
            base,
            hub,
        }
    }

    fn manager(&self) -> HubAccountManager {
        self.manager_for(&self.base)
    }

    fn manager_for(&self, base: &str) -> HubAccountManager {
        let now = Arc::clone(&self.now);
        let clock: Clock = Arc::new(move || now.load(Ordering::SeqCst));
        let events = Arc::clone(&self.events);
        HubAccountManager::new(
            self.path.clone(),
            self.vault.clone(),
            // The fake Hub is on loopback; never route it through a proxy.
            crate::local_http::json_client(std::time::Duration::from_secs(10)),
            clock,
            base.to_string(),
            DeviceInfo {
                name: "Test Mac".into(),
                platform: "macos",
                client_id: Some("client-1".into()),
            },
            Some(Arc::new(move |s| events.lock().unwrap().push(s))),
        )
        .with_device_keys(self.device_keys.clone())
    }

    pub(crate) async fn signed_in(&self) -> HubAccountManager {
        let m = self.manager();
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
    assert_eq!(m.status().await.base_url.as_deref(), Some(f.base.as_str()));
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
    assert_eq!(
        f.hub.last_client_id.lock().unwrap().as_deref(),
        Some("client-1"),
        "login carries the stable installation id"
    );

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
async fn a_login_from_another_hub_is_discarded_at_start() {
    let f = Fixture::new().await;
    drop(f.signed_in().await);
    // Same Hub: the login survives a restart.
    assert_eq!(f.manager().status().await.state, AccountState::SignedIn);

    // A build pointing at another Hub (e.g. the former user-entered URL):
    // signed out, tokens of the old Hub deleted, file rewritten.
    let m = f.manager_for("https://api.agenteamhub.com");
    let s = m.status().await;
    assert_eq!(s.state, AccountState::SignedOut);
    assert_eq!(s.base_url.as_deref(), Some("https://api.agenteamhub.com"));
    assert!(s.user_id.is_none());
    assert!(f.stored_access().is_none());
    let file = std::fs::read_to_string(&f.path).unwrap();
    assert!(file.contains("api.agenteamhub.com"), "{file}");
    assert!(!file.contains("user-1"), "{file}");
}

#[tokio::test]
async fn generation_changes_only_at_account_boundaries() {
    let f = Fixture::new().await;
    let m = f.manager();
    assert_eq!(m.status().await.generation, 0);
    m.verify_code(LoginKind::Email, "a@example.com", "123456")
        .await
        .unwrap();
    let signed_in = m.status().await.generation;
    assert_eq!(signed_in, 1);
    // Profile edits keep the generation.
    m.update_display_name(Some("Alice")).await.unwrap();
    assert_eq!(m.status().await.generation, signed_in);
    m.logout().await.unwrap();
    assert_eq!(m.status().await.generation, signed_in + 1);
}

#[tokio::test]
async fn profile_is_persisted_and_validated_locally() {
    let f = Fixture::new().await;
    let m = f.signed_in().await;
    assert_eq!(m.status().await.display_name, None);
    let s = m.update_display_name(Some("  爱丽丝 ")).await.unwrap();
    assert_eq!(s.display_name.as_deref(), Some("爱丽丝"));
    assert_eq!(
        f.hub.display_name.lock().unwrap().as_deref(),
        Some("爱丽丝")
    );
    assert_eq!(
        f.events
            .lock()
            .unwrap()
            .last()
            .unwrap()
            .display_name
            .as_deref(),
        Some("爱丽丝"),
        "profile changes are broadcast"
    );
    // Survives restart without a network call.
    assert_eq!(
        f.manager().status().await.display_name.as_deref(),
        Some("爱丽丝")
    );
    let e = m
        .update_display_name(Some(&"x".repeat(33)))
        .await
        .unwrap_err();
    assert_eq!(e.code, codes::INVALID_PROFILE);
    let s = m.update_display_name(Some("   ")).await.unwrap();
    assert_eq!(s.display_name, None);
    assert_eq!(*f.hub.display_name.lock().unwrap(), None);

    // A change made on another device shows up on refresh.
    *f.hub.display_name.lock().unwrap() = Some("Bob".into());
    let s = m.refresh_profile().await.unwrap();
    assert_eq!(s.display_name.as_deref(), Some("Bob"));
}

#[tokio::test]
async fn avatar_upload_is_normalized_cached_and_cleared() {
    let f = Fixture::new().await;
    let m = f.signed_in().await;
    assert_eq!(m.avatar_data_url().await.unwrap(), None);

    let img = image::RgbaImage::from_pixel(600, 400, image::Rgba([10, 120, 200, 255]));
    let mut png = std::io::Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(img)
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    let s = m.set_avatar_from_image(png.into_inner()).await.unwrap();
    let stored = f.hub.avatar.lock().unwrap().clone().unwrap();
    let decoded = image::load_from_memory(&stored).unwrap();
    assert_eq!((decoded.width(), decoded.height()), (256, 256));
    assert_eq!(
        s.avatar_sha256.as_deref(),
        Some(super::avatar::sha256_hex(&stored).as_str())
    );

    // Served from the cache written at upload time: no download.
    let url = m.avatar_data_url().await.unwrap().unwrap();
    assert!(url.starts_with("data:image/webp;base64,"), "{}", &url[..30]);
    assert_eq!(f.hub.avatar_gets.load(Ordering::SeqCst), 0);

    // A fresh install (empty cache) downloads once and verifies the hash.
    std::fs::remove_dir_all(f.path.parent().unwrap().join("avatar")).unwrap();
    assert!(m.avatar_data_url().await.unwrap().is_some());
    assert!(m.avatar_data_url().await.unwrap().is_some());
    assert_eq!(f.hub.avatar_gets.load(Ordering::SeqCst), 1);

    assert_eq!(
        m.set_avatar_from_image(b"nope".to_vec())
            .await
            .unwrap_err()
            .code,
        codes::INVALID_AVATAR
    );
    let s = m.clear_avatar().await.unwrap();
    assert_eq!(s.avatar_sha256, None);
    assert_eq!(m.avatar_data_url().await.unwrap(), None);
}

#[tokio::test]
async fn avatar_upload_empty_413_maps_to_payload_too_large() {
    let f = Fixture::new().await;
    let m = f.signed_in().await;
    f.hub.avatar_reject_413.store(true, Ordering::SeqCst);

    let img = image::RgbaImage::from_pixel(64, 64, image::Rgba([10, 120, 200, 255]));
    let mut png = std::io::Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(img)
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    let err = m.set_avatar_from_image(png.into_inner()).await.unwrap_err();
    assert_eq!(err.code, codes::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn a_profile_answer_for_an_older_account_is_dropped() {
    let f = Fixture::new().await;
    let m = f.signed_in().await;
    m.logout().await.unwrap();
    let e = m.update_display_name(Some("Late")).await.unwrap_err();
    assert_eq!(e.code, codes::SIGNED_OUT);
    assert_eq!(m.status().await.display_name, None);
}

#[tokio::test]
async fn keychain_failure_never_leaves_an_unsaved_session() {
    let f = Fixture::new().await;
    let m = f.manager();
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

    // A corrupt file is treated as signed out, not as a crash.
    std::fs::write(&f.path, b"{not json").unwrap();
    assert_eq!(store::load_file(&f.path), store::AccountFile::default());
    assert_eq!(f.manager().status().await.state, AccountState::SignedOut);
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

#[tokio::test]
async fn pow_challenge_solver_and_ed25519_signature_verify_end_to_end() {
    let f = Fixture::new().await;
    f.hub.challenge_enabled.store(true, Ordering::SeqCst);
    let manager = f.manager();

    let sent = manager
        .send_code(LoginKind::Email, "alice@example.com")
        .await
        .unwrap();
    assert_eq!(sent.cooldown_seconds, 60);

    let first_body = f.hub.last_send_body.lock().unwrap().clone().unwrap();
    let challenge_id = first_body["challenge_id"].as_str().unwrap();
    let counter = first_body["counter"].as_u64().unwrap();
    let pubkey = first_body["device_pubkey"].as_str().unwrap();
    let sig = first_body["device_sig"].as_str().unwrap();

    assert_eq!(challenge_id, "ch-test-1234");
    assert!(verify_pow(challenge_id, counter, 10));
    assert!(verify_challenge(
        pubkey,
        "send_code",
        challenge_id,
        "email",
        "alice@example.com",
        counter,
        sig,
    ));

    // A second send reuses the exact same persisted Ed25519 device public key.
    manager
        .send_code(LoginKind::Email, "alice@example.com")
        .await
        .unwrap();
    let second_body = f.hub.last_send_body.lock().unwrap().clone().unwrap();
    assert_eq!(second_body["device_pubkey"].as_str(), Some(pubkey));
}

#[tokio::test]
async fn challenge_normalizes_phone_and_email_identifiers_consistently_with_hub() {
    let f = Fixture::new().await;
    f.hub.challenge_enabled.store(true, Ordering::SeqCst);
    let manager = f.manager();

    let expected_phone = "+8613800138000";
    let expected_phone_hash = target_sha256_hex(expected_phone);
    for raw_phone in [
        "13800138000",
        "138-0013-8000",
        "86 138 0013 8000",
        "008613800138000",
        "+86 (138) 0013.8000",
    ] {
        assert_eq!(
            normalize_challenge_identifier(LoginKind::Sms, raw_phone),
            expected_phone
        );
        manager.send_code(LoginKind::Sms, raw_phone).await.unwrap();
        let ch_body = f.hub.last_challenge_body.lock().unwrap().clone().unwrap();
        assert_eq!(ch_body["purpose"].as_str(), Some("send_code"));
        assert_eq!(ch_body["kind"].as_str(), Some("sms"));
        assert_eq!(
            ch_body["target_sha256"].as_str(),
            Some(expected_phone_hash.as_str())
        );

        let send_body = f.hub.last_send_body.lock().unwrap().clone().unwrap();
        let challenge_id = send_body["challenge_id"].as_str().unwrap();
        let counter = send_body["counter"].as_u64().unwrap();
        let pubkey = send_body["device_pubkey"].as_str().unwrap();
        let sig = send_body["device_sig"].as_str().unwrap();
        assert!(verify_challenge(
            pubkey,
            "send_code",
            challenge_id,
            "sms",
            expected_phone,
            counter,
            sig,
        ));
    }

    let expected_email = "alice@example.com";
    let expected_email_hash = target_sha256_hex(expected_email);
    manager
        .send_code(LoginKind::Email, "  Alice@Example.COM  ")
        .await
        .unwrap();
    let ch_body = f.hub.last_challenge_body.lock().unwrap().clone().unwrap();
    assert_eq!(
        ch_body["target_sha256"].as_str(),
        Some(expected_email_hash.as_str())
    );
    let send_body = f.hub.last_send_body.lock().unwrap().clone().unwrap();
    let challenge_id = send_body["challenge_id"].as_str().unwrap();
    let counter = send_body["counter"].as_u64().unwrap();
    let pubkey = send_body["device_pubkey"].as_str().unwrap();
    let sig = send_body["device_sig"].as_str().unwrap();
    assert!(verify_challenge(
        pubkey,
        "send_code",
        challenge_id,
        "email",
        expected_email,
        counter,
        sig,
    ));
}

#[tokio::test]
async fn verify_code_sends_persisted_device_pubkey_and_succeeds_when_keychain_unavailable() {
    let f = Fixture::new().await;
    f.hub.challenge_enabled.store(true, Ordering::SeqCst);
    let manager = f.manager();

    manager
        .send_code(LoginKind::Email, "a@example.com")
        .await
        .unwrap();
    let send_pubkey = f
        .hub
        .last_send_body
        .lock()
        .unwrap()
        .clone()
        .unwrap()["device_pubkey"]
        .as_str()
        .unwrap()
        .to_string();

    manager
        .verify_code(LoginKind::Email, "a@example.com", "123456")
        .await
        .unwrap();
    let verify_body = f.hub.last_verify_body.lock().unwrap().clone().unwrap();
    assert_eq!(
        verify_body["device"]["device_pubkey"].as_str(),
        Some(send_pubkey.as_str())
    );

    // Keychain failure must not block verify_code; device_pubkey is simply omitted.
    f.device_keys.fail.store(true, Ordering::SeqCst);
    manager
        .verify_code(LoginKind::Email, "a@example.com", "123456")
        .await
        .unwrap();
    let verify_body_fallback = f.hub.last_verify_body.lock().unwrap().clone().unwrap();
    assert!(verify_body_fallback["device"].get("device_pubkey").is_none());
}

#[tokio::test]
async fn send_code_gracefully_falls_back_when_hub_lacks_challenge_endpoint() {
    let f = Fixture::new().await;
    // challenge_enabled defaults to false -> /v1/auth/challenge returns 404
    let manager = f.manager();
    let sent = manager
        .send_code(LoginKind::Sms, "+8613800138000")
        .await
        .unwrap();
    assert_eq!(sent.cooldown_seconds, 60);
    let body = f.hub.last_send_body.lock().unwrap().clone().unwrap();
    assert!(body.get("challenge_id").is_none());
}

#[tokio::test]
async fn join_and_leave_team_updates_account_status_and_persists_teams_and_quota() {
    let f = Fixture::new().await;
    let manager = f.signed_in().await;
    assert!(manager.status().await.teams.is_empty());

    let bad = manager.join_team("WRONG-CODE").await.unwrap_err();
    assert_eq!(bad.code, "invalid_team_code");

    let joined = manager.join_team("AT9K-7M2P-X4WQ").await.unwrap();
    assert_eq!(joined.teams.len(), 1);
    assert_eq!(joined.teams[0].slug, "founders");
    assert_eq!(joined.teams[0].name, "核心团队");
    let quota = joined.speech_quota.as_ref().unwrap();
    assert!(quota.enabled);
    assert_eq!(quota.daily_minutes, 120);
    assert_eq!(quota.monthly_minutes, 1800);

    // Persisted to AccountFile and emitted on hub-account:changed.
    let saved = store::load_file(&f.path);
    assert_eq!(saved.teams, joined.teams);
    assert_eq!(saved.speech_quota, joined.speech_quota);

    let left = manager.leave_team("team-founders").await.unwrap();
    assert!(left.teams.is_empty());
    assert_eq!(left.speech_quota.as_ref().map(|q| q.enabled), Some(false));
}

#[tokio::test]
async fn delete_account_sends_code_deletes_remote_and_wipes_local_state() {
    let f = Fixture::new().await;
    f.hub.challenge_enabled.store(true, Ordering::SeqCst);
    let manager = f.signed_in().await;

    let sent = manager.send_delete_code(LoginKind::Email).await.unwrap();
    assert_eq!(sent.cooldown_seconds, 60);
    assert_eq!(sent.expires_in_seconds, 300);
    let del_ch_body = f.hub.last_challenge_body.lock().unwrap().clone().unwrap();
    assert_eq!(del_ch_body["purpose"].as_str(), Some("delete_account"));
    assert_eq!(
        del_ch_body["target_sha256"].as_str(),
        Some(target_sha256_hex("a@example.com").as_str())
    );
    let del_send_body = f.hub.last_send_body.lock().unwrap().clone().unwrap();
    assert_eq!(del_send_body["kind"].as_str(), Some("email"));
    assert_eq!(del_send_body["challenge_id"].as_str(), Some("ch-test-1234"));
    let del_counter = del_send_body["counter"].as_u64().unwrap();
    let del_pubkey = del_send_body["device_pubkey"].as_str().unwrap();
    let del_sig = del_send_body["device_sig"].as_str().unwrap();
    assert!(verify_challenge(
        del_pubkey,
        "delete_account",
        "ch-test-1234",
        "email",
        "a@example.com",
        del_counter,
        del_sig,
    ));
    assert!(!verify_challenge(
        del_pubkey,
        "send_code",
        "ch-test-1234",
        "email",
        "a@example.com",
        del_counter,
        del_sig,
    ));

    let bad = manager
        .delete_account(LoginKind::Email, "000000")
        .await
        .unwrap_err();
    assert_eq!(bad.code, "invalid_code");
    assert_eq!(manager.status().await.state, AccountState::SignedIn);

    manager
        .delete_account(LoginKind::Email, "654321")
        .await
        .unwrap();
    assert_eq!(f.hub.delete_calls.load(Ordering::SeqCst), 1);

    let after = manager.status().await;
    assert_eq!(after.state, AccountState::SignedOut);
    assert!(after.user_id.is_none());
    assert!(after.teams.is_empty());
    assert!(after.speech_quota.is_none());
    assert!(f.vault.load(&f.base).unwrap().is_none());
    let saved = store::load_file(&f.path);
    assert_eq!(saved.state, AccountState::SignedOut);
    assert!(saved.user_id.is_none());
}

#[tokio::test]
async fn speech_upload_surfaces_terminal_speech_not_enabled_on_403() {
    let f = Fixture::new().await;
    let manager = f.signed_in().await;
    f.hub.speech_not_enabled.store(true, Ordering::SeqCst);
    let owner = manager.speech_owner().await.unwrap();
    let config = f._dir.path().join("config.json");
    let file = f._dir.path().join("sample.ogg");
    std::fs::write(&config, br#"{"cloudSpeechUploadConsent":true}"#).unwrap();
    std::fs::write(&file, vec![0u8; 64]).unwrap();

    let err = manager
        .upload_speech(
            &owner,
            uuid::Uuid::new_v4(),
            &file,
            "audio/ogg",
            false,
            &config,
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, "speech_not_enabled");
}

#[tokio::test]
async fn refresh_pending_survives_restart_and_resigns() {
    let f = Fixture::new().await;
    let m = f.signed_in().await;
    f.advance(900);
    *f.hub.refresh_status.lock().unwrap() = Some(StatusCode::SERVICE_UNAVAILABLE);
    assert!(m.access_token().await.is_err());
    let restarted = f.manager();
    restarted.access_token().await.unwrap();
    let proofs = f.hub.proofs.lock().unwrap();
    assert_eq!(proofs.len(), 2);
    assert_eq!(proofs[0]["idempotency-key"], proofs[1]["idempotency-key"]);
    assert_ne!(proofs[0]["x-hub-nonce"], proofs[1]["x-hub-nonce"]);
    assert_ne!(proofs[0]["x-hub-device-sig"], proofs[1]["x-hub-device-sig"]);
}

#[tokio::test]
async fn background_rotation_starts_only_below_one_fifth() {
    let f = Fixture::new().await;
    let m = f.signed_in().await;
    f.advance(720);
    m.pre_refresh().await;
    assert_eq!(f.hub.refresh_calls.load(Ordering::SeqCst), 0);
    f.advance(1);
    m.pre_refresh().await;
    assert_eq!(f.hub.refresh_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn production_issuer_migrates_legacy_vault_without_trusting_other_origins() {
    let f = Fixture::new().await;
    drop(f.signed_in().await);
    let legacy = "https://api.agenteamhub.com";
    let mut file = store::load_file(&f.path);
    file.base_url = Some(legacy.into());
    store::save_file(&f.path, &file).unwrap();
    let tokens = f.vault.load(&f.base).unwrap().unwrap();
    f.vault.save(legacy, &tokens).unwrap();
    let manager = f.manager_for(legacy);
    assert_eq!(manager.status().await.state, AccountState::SignedIn);
    assert_eq!(f.vault.load("agenteam-production-v1").unwrap(), Some(tokens));
    assert!(f.vault.load(legacy).unwrap().is_none());
    let other = f.manager_for("https://api.agenteamhub.com.invalid");
    assert_eq!(other.status().await.state, AccountState::SignedOut);
}

fn tiny_png(seed: u8) -> Vec<u8> {
    let img = image::RgbaImage::from_pixel(4, 4, image::Rgba([seed, 90, 140, 255]));
    let mut out = std::io::Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(img)
        .write_to(&mut out, image::ImageFormat::Png)
        .unwrap();
    out.into_inner()
}

#[tokio::test]
async fn org_icon_fetches_with_bearer_validates_sha_and_reuses_304_etag() {
    let f = Fixture::new().await;
    let png = tiny_png(42);
    let sha = super::org_icon::sha256_hex(&png);
    *f.hub.teams.lock().unwrap() = vec![json!({
        "id": "team-eent",
        "slug": "eentmzk",
        "name": "EENT 麻醉科",
        "role": "member",
        "joined_at": "2026-12-06T00:00:00Z",
        "icon_mode": "uploaded",
        "icon_preset": null,
        "icon_sha256": sha,
        "icon_content_type": "image/png"
    })];
    f.hub
        .team_icons
        .lock()
        .unwrap()
        .insert("team-eent".into(), png.clone());

    let m = f.signed_in().await;
    let first = m.org_icon_data_url("team-eent").await.unwrap().unwrap();
    assert!(first.starts_with("data:image/png;base64,"));
    assert_eq!(f.hub.team_icon_gets.load(Ordering::SeqCst), 1);

    // Second call hits verified local cache without network
    let second = m.org_icon_data_url("team-eent").await.unwrap().unwrap();
    assert_eq!(second, first);
    assert_eq!(f.hub.team_icon_gets.load(Ordering::SeqCst), 1);

    // Conditional revalidation sends If-None-Match and reuses cached bytes on 304
    let revalidated = m
        .org_icon_data_url_with_options("team-eent", true)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(revalidated, first);
    assert_eq!(f.hub.team_icon_gets.load(Ordering::SeqCst), 2);
    assert_eq!(f.hub.team_icon_304s.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn org_icon_rejects_svg_and_sha_mismatch_without_caching() {
    let f = Fixture::new().await;
    let svg = br#"<svg xmlns="http://www.w3.org/2000/svg"></svg>"#.to_vec();
    let svg_sha = super::org_icon::sha256_hex(&svg);
    let png = tiny_png(99);
    let wrong_sha = "b".repeat(64);
    *f.hub.teams.lock().unwrap() = vec![
        json!({
            "id": "team-svg",
            "slug": "svgorg",
            "name": "SVG Org",
            "role": "member",
            "joined_at": "2026-12-06T00:00:00Z",
            "icon_mode": "uploaded",
            "icon_sha256": svg_sha,
            "icon_content_type": "image/svg+xml"
        }),
        json!({
            "id": "team-badsha",
            "slug": "badsha",
            "name": "Bad SHA",
            "role": "member",
            "joined_at": "2026-12-06T00:00:00Z",
            "icon_mode": "uploaded",
            "icon_sha256": wrong_sha,
            "icon_content_type": "image/png"
        }),
    ];
    f.hub
        .team_icons
        .lock()
        .unwrap()
        .insert("team-svg".into(), svg);
    f.hub
        .team_icons
        .lock()
        .unwrap()
        .insert("team-badsha".into(), png);

    let m = f.signed_in().await;
    assert_eq!(m.org_icon_data_url("team-svg").await.unwrap(), None);
    assert_eq!(m.org_icon_data_url("team-badsha").await.unwrap(), None);
    assert_eq!(
        super::org_icon::load_cached(m.org_icon_cache_dir(), &f.base, "u_1", "team-svg", &svg_sha),
        None
    );
    assert_eq!(
        super::org_icon::load_cached(
            m.org_icon_cache_dir(),
            &f.base,
            "u_1",
            "team-badsha",
            &wrong_sha
        ),
        None
    );
}

#[tokio::test]
async fn org_icon_cache_clears_on_team_leave_and_logout() {
    let f = Fixture::new().await;
    let png_a = tiny_png(11);
    let png_b = tiny_png(22);
    let sha_a = super::org_icon::sha256_hex(&png_a);
    let sha_b = super::org_icon::sha256_hex(&png_b);
    *f.hub.teams.lock().unwrap() = vec![
        json!({
            "id": "team-a",
            "slug": "teama",
            "name": "Team A",
            "role": "member",
            "joined_at": "2026-12-06T00:00:00Z",
            "icon_mode": "uploaded",
            "icon_sha256": sha_a,
            "icon_content_type": "image/png"
        }),
        json!({
            "id": "team-b",
            "slug": "teamb",
            "name": "Team B",
            "role": "member",
            "joined_at": "2026-12-06T00:00:00Z",
            "icon_mode": "uploaded",
            "icon_sha256": sha_b,
            "icon_content_type": "image/png"
        }),
    ];
    {
        let mut icons = f.hub.team_icons.lock().unwrap();
        icons.insert("team-a".into(), png_a);
        icons.insert("team-b".into(), png_b);
    }

    let m = f.signed_in().await;
    let user_id = m.status().await.user_id.unwrap();
    assert!(m.org_icon_data_url("team-a").await.unwrap().is_some());
    assert!(m.org_icon_data_url("team-b").await.unwrap().is_some());

    // Leave team-a: its cached icon is removed immediately while team-b stays
    m.leave_team("team-a").await.unwrap();
    assert_eq!(
        super::org_icon::load_cached(m.org_icon_cache_dir(), &f.base, &user_id, "team-a", &sha_a),
        None
    );
    assert!(
        super::org_icon::load_cached(m.org_icon_cache_dir(), &f.base, &user_id, "team-b", &sha_b)
            .is_some()
    );

    // Logout: remaining cached icons under the issuer are wiped
    m.logout().await.unwrap();
    assert_eq!(
        super::org_icon::load_cached(m.org_icon_cache_dir(), &f.base, &user_id, "team-b", &sha_b),
        None
    );
}

#[tokio::test]
async fn org_icon_rejects_mismatched_or_svg_content_type_header() {
    let f = Fixture::new().await;
    let png = tiny_png(55);
    let sha = super::org_icon::sha256_hex(&png);
    *f.hub.teams.lock().unwrap() = vec![json!({
        "id": "team-mime",
        "slug": "mimeorg",
        "name": "Mime Org",
        "role": "member",
        "joined_at": "2026-12-06T00:00:00Z",
        "icon_mode": "uploaded",
        "icon_sha256": sha,
        "icon_content_type": "image/png"
    })];
    f.hub
        .team_icons
        .lock()
        .unwrap()
        .insert("team-mime".into(), png);
    f.hub
        .team_icon_content_types
        .lock()
        .unwrap()
        .insert("team-mime".into(), "image/svg+xml".into());

    let m = f.signed_in().await;
    let user_id = m.status().await.user_id.unwrap();
    assert_eq!(m.org_icon_data_url("team-mime").await.unwrap(), None);
    assert_eq!(
        super::org_icon::load_cached(m.org_icon_cache_dir(), &f.base, &user_id, "team-mime", &sha),
        None
    );

    // Declared image/webp for PNG bytes must also be rejected
    f.hub
        .team_icon_content_types
        .lock()
        .unwrap()
        .insert("team-mime".into(), "image/webp".into());
    assert_eq!(m.org_icon_data_url("team-mime").await.unwrap(), None);
}

#[tokio::test]
async fn org_icon_cache_clears_on_needs_relogin_and_restart_without_tokens() {
    let f = Fixture::new().await;
    let png = tiny_png(77);
    let sha = super::org_icon::sha256_hex(&png);
    *f.hub.teams.lock().unwrap() = vec![json!({
        "id": "team-rel",
        "slug": "relorg",
        "name": "Relogin Org",
        "role": "member",
        "joined_at": "2026-12-06T00:00:00Z",
        "icon_mode": "uploaded",
        "icon_sha256": sha,
        "icon_content_type": "image/png"
    })];
    f.hub
        .team_icons
        .lock()
        .unwrap()
        .insert("team-rel".into(), png);

    let m = f.signed_in().await;
    let user_id = m.status().await.user_id.unwrap();
    assert!(m.org_icon_data_url("team-rel").await.unwrap().is_some());
    assert!(
        super::org_icon::load_cached(m.org_icon_cache_dir(), &f.base, &user_id, "team-rel", &sha)
            .is_some()
    );

    // Path A: 401 refresh rejection transitions into NeedsRelogin and wipes cache
    f.hub.reject_all.store(true, Ordering::SeqCst);
    *f.hub.refresh_status.lock().unwrap() = Some(StatusCode::UNAUTHORIZED);
    f.advance(900);
    assert!(m.access_token().await.is_err());
    assert_eq!(m.status().await.state, AccountState::NeedsRelogin);
    assert_eq!(
        super::org_icon::load_cached(m.org_icon_cache_dir(), &f.base, &user_id, "team-rel", &sha),
        None
    );

    // Path B: Restart with signedIn account file but empty keychain enters NeedsRelogin and wipes cache
    f.hub.reject_all.store(false, Ordering::SeqCst);
    *f.hub.refresh_status.lock().unwrap() = None;
    let m2 = f.signed_in().await;
    let user_id_2 = m2.status().await.user_id.unwrap();
    assert!(m2.org_icon_data_url("team-rel").await.unwrap().is_some());
    f.vault.delete(&f.base).unwrap();
    let restarted = f.manager();
    assert_eq!(restarted.status().await.state, AccountState::NeedsRelogin);
    assert_eq!(
        super::org_icon::load_cached(
            restarted.org_icon_cache_dir(),
            &f.base,
            &user_id_2,
            "team-rel",
            &sha
        ),
        None
    );
}

#[tokio::test]
async fn org_icon_stale_download_does_not_overwrite_newer_icon() {
    let f = Fixture::new().await;
    let png_old = tiny_png(12);
    let png_new = tiny_png(88);
    let sha_old = super::org_icon::sha256_hex(&png_old);
    let sha_new = super::org_icon::sha256_hex(&png_new);
    *f.hub.teams.lock().unwrap() = vec![json!({
        "id": "team-race",
        "slug": "raceorg",
        "name": "Race Org",
        "role": "member",
        "joined_at": "2026-12-06T00:00:00Z",
        "icon_mode": "uploaded",
        "icon_sha256": sha_old,
        "icon_content_type": "image/png"
    })];
    f.hub
        .team_icons
        .lock()
        .unwrap()
        .insert("team-race".into(), png_old.clone());

    let arrived = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    *f.hub.team_icon_gate.lock().unwrap() = Some((Arc::clone(&arrived), Arc::clone(&release)));

    let m = Arc::new(f.signed_in().await);
    let user_id = m.status().await.user_id.unwrap();

    // Start downloading old icon and pause inside FakeHub
    let m_bg = Arc::clone(&m);
    let stale_task = tauri::async_runtime::spawn(async move {
        m_bg.org_icon_data_url("team-race").await
    });
    arrived.notified().await;

    // While old request is in flight, Hub rotates the icon to sha_new and client refreshes + caches it
    *f.hub.teams.lock().unwrap() = vec![json!({
        "id": "team-race",
        "slug": "raceorg",
        "name": "Race Org",
        "role": "member",
        "joined_at": "2026-12-06T00:00:00Z",
        "icon_mode": "uploaded",
        "icon_sha256": sha_new,
        "icon_content_type": "image/png"
    })];
    f.hub
        .team_icons
        .lock()
        .unwrap()
        .insert("team-race".into(), png_new.clone());
    m.refresh_profile().await.unwrap();
    let fresh = m.org_icon_data_url("team-race").await.unwrap();
    assert!(fresh.is_some());

    // Release the stale response: it must be discarded without overwriting sha_new
    release.notify_one();
    let stale_res = stale_task.await.unwrap().unwrap();
    assert_eq!(stale_res, None);
    assert_eq!(
        super::org_icon::load_cached(m.org_icon_cache_dir(), &f.base, &user_id, "team-race", &sha_new),
        Some(png_new)
    );
    assert_eq!(
        super::org_icon::load_cached(m.org_icon_cache_dir(), &f.base, &user_id, "team-race", &sha_old),
        None
    );
}
