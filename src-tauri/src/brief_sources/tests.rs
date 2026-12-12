use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use axum::body::Bytes;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::IntoResponse;
use axum::Router;
use serde_json::json;

use super::*;
use crate::mcp_credentials::VaultUnavailable;

// ------------------------------------------------------------ test seams

#[derive(Default)]
pub(super) struct MemoryVault(Mutex<HashMap<String, Vec<u8>>>);

impl SecretStore for MemoryVault {
    fn load(&self, key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, VaultUnavailable> {
        Ok(self.0.lock().unwrap().get(key).cloned().map(Zeroizing::new))
    }
    fn save(&self, key: &str, bytes: &[u8]) -> Result<(), VaultUnavailable> {
        self.0
            .lock()
            .unwrap()
            .insert(key.to_string(), bytes.to_vec());
        Ok(())
    }
    fn delete(&self, key: &str) -> Result<(), VaultUnavailable> {
        self.0.lock().unwrap().remove(key);
        Ok(())
    }
}

pub(super) fn memory_vault() -> &'static MemoryVault {
    static VAULT: OnceLock<MemoryVault> = OnceLock::new();
    VAULT.get_or_init(MemoryVault::default)
}

pub(super) fn state_path() -> PathBuf {
    static PATH: OnceLock<PathBuf> = OnceLock::new();
    PATH.get_or_init(|| {
        std::env::temp_dir()
            .join(format!(
                "agenteam-brief-sources-{}",
                uuid::Uuid::new_v4().simple()
            ))
            .join("sources.json")
    })
    .clone()
}

fn overrides() -> &'static Mutex<HashMap<String, String>> {
    static MAP: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(super) fn base_override(provider: &str) -> Option<String> {
    overrides().lock().unwrap().get(provider).cloned()
}

#[derive(Debug, Clone)]
struct Seen {
    method: String,
    path: String,
    query: String,
    headers: HeaderMap,
    body: String,
}

/// Loopback stand-in for a provider. `status` and `body` are returned for every request.
async fn mock_provider(provider: &str, status: u16, body: Value) -> Arc<Mutex<Vec<Seen>>> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let captured = Arc::clone(&seen);
    let app = Router::new().fallback(
        move |method: Method, uri: Uri, headers: HeaderMap, bytes: Bytes| {
            let captured = Arc::clone(&captured);
            let body = body.clone();
            async move {
                captured.lock().unwrap().push(Seen {
                    method: method.to_string(),
                    path: uri.path().to_string(),
                    query: uri.query().unwrap_or("").to_string(),
                    headers,
                    body: String::from_utf8_lossy(&bytes).to_string(),
                });
                (StatusCode::from_u16(status).unwrap(), axum::Json(body)).into_response()
            }
        },
    );
    tauri::async_runtime::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    overrides()
        .lock()
        .unwrap()
        .insert(provider.to_string(), format!("http://127.0.0.1:{port}"));
    seen
}

fn store_key(provider: &str, secret: &str) {
    memory_vault()
        .save(&vault_key(provider), secret.as_bytes())
        .unwrap();
    update_state(|state| {
        state
            .providers
            .entry(provider.to_string())
            .or_default()
            .connected = true;
        Ok(())
    })
    .unwrap();
}

fn params(value: Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap()
}

// ----------------------------------------------------------------- tests

#[test]
fn catalog_is_well_formed() {
    let mut ids = std::collections::HashSet::new();
    for def in &catalog().providers {
        assert!(ids.insert(def.id.clone()), "duplicate provider {}", def.id);
        assert!(
            def.base_url.starts_with("https://"),
            "{} must use https",
            def.id
        );
        assert!(!def.base_url.ends_with('/'));
        assert!(!def.platforms.is_empty());
        assert!(def.default_daily_budget > 0 && def.default_daily_budget <= MAX_DAILY_BUDGET);
        let validate = def
            .endpoints
            .get(&def.validate.endpoint)
            .expect("validate endpoint exists");
        validate_params(validate, &def.validate.params).expect("validate params are whitelisted");
        for (id, endpoint) in &def.endpoints {
            assert!(endpoint.path.starts_with('/'), "{}.{id}", def.id);
            assert!(
                !endpoint.path.contains("..") && !endpoint.path.contains('?'),
                "{}.{id}",
                def.id
            );
            if endpoint.method == HttpMethod::GET {
                assert_eq!(endpoint.params_in, ParamsIn::Query, "{}.{id}", def.id);
            }
            if matches!(&def.auth, AuthDef::Body { .. }) {
                assert_eq!(
                    endpoint.method,
                    HttpMethod::POST,
                    "{}.{id}: a body-auth key needs a JSON POST body",
                    def.id
                );
            }
        }
    }
    // The user chooses one of the two X providers.
    let x: Vec<_> = catalog()
        .providers
        .iter()
        .filter(|p| p.platforms.iter().any(|x| x == "x"))
        .map(|p| p.id.as_str())
        .collect();
    assert_eq!(x, vec!["twitterapi"]);
    let wechat: Vec<_> = catalog()
        .providers
        .iter()
        .filter(|p| p.platforms.iter().any(|x| x == "wechat"))
        .map(|p| p.id.as_str())
        .collect();
    assert_eq!(wechat, vec!["dajiala"]);
}

#[test]
fn only_industry_brief_tasks_are_eligible() {
    assert!(detector_eligible(&[
        "daily".into(),
        INDUSTRY_BRIEF_TAG.into()
    ]));
    assert!(!detector_eligible(&["daily".into()]));
    assert!(!detector_eligible(&[]));
}

#[test]
fn grants_cover_connected_providers_and_die_with_the_run() {
    assert!(
        issue_grant_on_port(0, 1000).is_none(),
        "no management API, no grant"
    );
    store_key("brave", "k-brave");
    let (input, guard) = issue_grant_on_port(4242, 1000).expect("grant");
    assert_eq!(
        input.endpoint,
        "http://127.0.0.1:4242/api/brief-sources/fetch"
    );
    assert!(input.providers.contains(&"brave".to_string()));
    assert_eq!(input.token.len(), 64);
    assert!(check_grant(&input.token, "brave").is_ok());
    assert_eq!(
        check_grant(&input.token, "not-connected"),
        Err("credential_missing")
    );
    assert_eq!(check_grant("forged", "brave"), Err("forbidden"));
    assert_eq!(check_grant("", "brave"), Err("forbidden"));
    drop(guard);
    assert_eq!(check_grant(&input.token, "brave"), Err("forbidden"));
}

#[test]
fn expired_grants_are_rejected() {
    store_key("brave", "k-brave");
    let (input, _guard) = issue_grant_on_port(4242, 0).expect("grant");
    grants()
        .lock()
        .unwrap()
        .get_mut(&digest(&input.token))
        .unwrap()
        .expires_at = Instant::now() - Duration::from_secs(1);
    assert_eq!(check_grant(&input.token, "brave"), Err("forbidden"));
}

#[tokio::test]
async fn proxy_injects_the_header_key_only_toward_the_provider() {
    let seen = mock_provider("brave", 200, json!({"results": [{"title": "t"}]})).await;
    store_key("brave", "secret-brave");
    let (grant, _guard) = issue_grant_on_port(1, 60_000).unwrap();
    let out = proxy_fetch(
        &grant.token,
        FetchRequest {
            provider: "brave".into(),
            endpoint: "newsSearch".into(),
            params: params(json!({"q": "机器人", "count": 5})),
        },
    )
    .await
    .unwrap();
    assert_eq!(out["data"]["results"][0]["title"], "t");
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].method, "GET");
    assert_eq!(seen[0].path, "/res/v1/news/search");
    assert!(seen[0].query.contains("count=5"));
    assert_eq!(
        seen[0].headers.get("x-subscription-token").unwrap(),
        "secret-brave"
    );
    assert!(
        !out.to_string().contains("secret-brave"),
        "the key never comes back"
    );
}

#[tokio::test]
async fn auth_and_post_bodies_follow_the_catalog() {
    let seen = mock_provider("dajiala", 200, json!({"code": 0, "data": []})).await;
    store_key("dajiala", "secret-dajiala");
    let (grant, _guard) = issue_grant_on_port(1, 60_000).unwrap();
    proxy_fetch(
        &grant.token,
        FetchRequest {
            provider: "dajiala".into(),
            endpoint: "kwSearch".into(),
            params: params(json!({"kw": "ai"})),
        },
    )
    .await
    .unwrap();
    let seen = seen.lock().unwrap();
    let call = &seen[0];
    assert_eq!(call.method, "POST");
    assert!(call.query.is_empty(), "{}", call.query);
    let body: Value = serde_json::from_str(&call.body).unwrap();
    assert_eq!(body["key"], "secret-dajiala");
    assert_eq!(body["kw"], "ai");
    assert_eq!(body["verifycode"], "");

    let seen = mock_provider(
        "producthunt",
        200,
        json!({"data": {"posts": {"nodes": []}}}),
    )
    .await;
    store_key("producthunt", "secret-ph");
    let (grant, _guard) = issue_grant_on_port(1, 60_000).unwrap();
    proxy_fetch(
        &grant.token,
        FetchRequest {
            provider: "producthunt".into(),
            endpoint: "posts".into(),
            params: params(json!({"postedAfter": "2026-12-01T00:00:00Z"})),
        },
    )
    .await
    .unwrap();
    let seen = seen.lock().unwrap();
    let body: Value = serde_json::from_str(&seen[0].body).unwrap();
    assert!(body["query"]
        .as_str()
        .unwrap()
        .contains("posts(order: NEWEST"));
    assert_eq!(body["variables"]["postedAfter"], "2026-12-01T00:00:00Z");
    assert_eq!(
        seen[0].headers.get("authorization").unwrap(),
        "Bearer secret-ph"
    );
}

#[tokio::test]
async fn unlisted_endpoints_and_params_are_refused_without_a_request() {
    let seen = mock_provider("serper", 200, json!({})).await;
    store_key("serper", "secret-serper");
    let (grant, _guard) = issue_grant_on_port(1, 60_000).unwrap();
    let bad_endpoint = proxy_fetch(
        &grant.token,
        FetchRequest {
            provider: "serper".into(),
            endpoint: "admin".into(),
            params: Map::new(),
        },
    )
    .await;
    assert_eq!(bad_endpoint, Err("unknown_endpoint"));
    let bad_param = proxy_fetch(
        &grant.token,
        FetchRequest {
            provider: "serper".into(),
            endpoint: "news".into(),
            params: params(json!({"q": "x", "url": "http://evil"})),
        },
    )
    .await;
    assert_eq!(bad_param, Err("invalid_params"));
    let nested = proxy_fetch(
        &grant.token,
        FetchRequest {
            provider: "serper".into(),
            endpoint: "news".into(),
            params: params(json!({"q": {"a": 1}})),
        },
    )
    .await;
    assert_eq!(nested, Err("invalid_params"));
    assert!(seen.lock().unwrap().is_empty());
}

#[tokio::test]
async fn provider_errors_map_to_codes_without_echoing_text() {
    let _seen = mock_provider(
        "youtube",
        401,
        json!({"detail": {"error": "key secret-youtube is invalid"}}),
    )
    .await;
    store_key("youtube", "secret-youtube");
    let (grant, _guard) = issue_grant_on_port(1, 60_000).unwrap();
    let out = proxy_fetch(
        &grant.token,
        FetchRequest {
            provider: "youtube".into(),
            endpoint: "search".into(),
            params: params(json!({"q": "x"})),
        },
    )
    .await;
    assert_eq!(out, Err("credential_invalid"));
    let view = snapshot()
        .providers
        .into_iter()
        .find(|p| p.id == "youtube")
        .unwrap();
    assert_eq!(
        view.last_check.unwrap().code.as_deref(),
        Some("credential_invalid")
    );
}

#[tokio::test]
async fn daily_budget_is_enforced() {
    let seen = mock_provider("serper", 200, json!({"news": []})).await;
    store_key("serper", "secret-serper");
    set_budget("serper", 2).unwrap();
    let (grant, _guard) = issue_grant_on_port(1, 60_000).unwrap();
    for _ in 0..2 {
        proxy_fetch(
            &grant.token,
            FetchRequest {
                provider: "serper".into(),
                endpoint: "news".into(),
                params: params(json!({"q": "x"})),
            },
        )
        .await
        .unwrap();
    }
    let third = proxy_fetch(
        &grant.token,
        FetchRequest {
            provider: "serper".into(),
            endpoint: "news".into(),
            params: params(json!({"q": "x"})),
        },
    )
    .await;
    assert_eq!(third, Err("budget_exhausted"));
    assert_eq!(seen.lock().unwrap().len(), 2);
    let view = snapshot()
        .providers
        .into_iter()
        .find(|p| p.id == "serper")
        .unwrap();
    assert_eq!((view.used_today, view.daily_budget), (2, 2));
    assert_eq!(set_budget("serper", 0), Err("invalid_budget"));
}

#[tokio::test]
async fn connect_validates_before_storing_and_reads_the_balance() {
    let _seen = mock_provider("twitterapi", 401, json!({"message": "API key is invalid"})).await;
    assert_eq!(
        connect("twitterapi".into(), "bad".into()).await,
        Err("credential_invalid")
    );
    assert!(memory_vault()
        .load(&vault_key("twitterapi"))
        .unwrap()
        .is_none());

    let seen = mock_provider("twitterapi", 200, json!({"recharge_credits": 1234})).await;
    let state = connect("twitterapi".into(), "  good-key \n".into())
        .await
        .unwrap();
    let view = state
        .providers
        .iter()
        .find(|p| p.id == "twitterapi")
        .unwrap();
    assert!(view.connected);
    assert_eq!(
        view.last_check.as_ref().unwrap().balance.as_deref(),
        Some("1234")
    );
    assert_eq!(
        &**memory_vault()
            .load(&vault_key("twitterapi"))
            .unwrap()
            .unwrap(),
        b"good-key"
    );
    assert_eq!(
        seen.lock().unwrap()[0].headers.get("x-api-key").unwrap(),
        "good-key"
    );

    let state = disconnect("twitterapi".into()).await.unwrap();
    assert!(
        !state
            .providers
            .iter()
            .find(|p| p.id == "twitterapi")
            .unwrap()
            .connected
    );
    assert!(memory_vault()
        .load(&vault_key("twitterapi"))
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn envelope_failures_in_a_200_body_fail_validation() {
    let _seen = mock_provider("tikhub", 200, json!({"code": 401, "message": "invalid"})).await;
    assert_eq!(
        connect("tikhub".into(), "k".into()).await,
        Err("credential_invalid")
    );
    let _seen = mock_provider(
        "tikhub",
        200,
        json!({"code": 200, "user_data": {"balance": 9.5}}),
    )
    .await;
    let state = connect("tikhub".into(), "k".into()).await.unwrap();
    let view = state.providers.iter().find(|p| p.id == "tikhub").unwrap();
    assert_eq!(
        view.last_check.as_ref().unwrap().balance.as_deref(),
        Some("9.5")
    );
}

#[tokio::test]
async fn dajiala_posts_the_key_in_the_json_body_and_reads_its_balance() {
    let _seen = mock_provider("dajiala", 200, json!({"code": 10002, "msg": "key有误"})).await;
    assert_eq!(
        connect("dajiala".into(), "k".into()).await,
        Err("credential_invalid")
    );
    let seen = mock_provider("dajiala", 200, json!({"code": 0, "remain_money": 100.5})).await;
    let state = connect("dajiala".into(), "dj-key".into()).await.unwrap();
    let view = state.providers.iter().find(|p| p.id == "dajiala").unwrap();
    assert_eq!(view.platforms, vec!["wechat"]);
    assert_eq!(
        view.last_check.as_ref().unwrap().balance.as_deref(),
        Some("100.5")
    );
    let seen = seen.lock().unwrap();
    let call = seen.last().unwrap();
    assert_eq!(call.method, "POST");
    assert_eq!(call.path, "/fbmain/monitor/v3/get_remain_money");
    assert!(call.query.is_empty(), "{}", call.query);
    let body: Value = serde_json::from_str(&call.body).unwrap();
    assert_eq!(body["key"], "dj-key");
    assert_eq!(body["verifycode"], "");
}

#[test]
fn secrets_are_bounded() {
    assert_eq!(validate_secret(""), Err("invalid_secret"));
    assert_eq!(validate_secret("a\u{0007}b"), Err("invalid_secret"));
    assert_eq!(
        validate_secret(&"a".repeat(MAX_SECRET_BYTES + 1)),
        Err("invalid_secret")
    );
    assert!(validate_secret("sk-123").is_ok());
}
