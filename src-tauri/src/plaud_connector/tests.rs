//! Plaud connector tests against an in-memory Plaud (OAuth discovery,
//! registration, token endpoint and MCP read tools) and a real RecordStore in
//! a temporary directory. No socket, proxy or keychain is touched.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tempfile::tempdir;

use super::error::PlaudErrorCode;
use super::http::{Body, PlaudHttp, Request, Response};
use super::mcp::{parse_rpc_response, tool_error_code, McpSession, READ_TOOLS};
use super::oauth::{authorization_url, discover, normalize_issuer, register_client};
use super::region::{PlaudRegion, READ_SCOPES};
use super::state::{item_key, ConnectorState, StateFile};
use super::sync::{compose, render_item, sync_once, RecordSink, LABELS_EN, MAX_RECORD_BYTES};
use super::vault::{MemoryPlaudVault, PlaudCredential, PlaudVault};
use super::{run_sync_blocking, StoreSink};
use crate::record::{RecordStore, TextRecordUpdateInput};

const MCP: &str = "https://mcp.plaud.ai/mcp";

#[derive(Default)]
struct FakePlaud {
    issuer: Mutex<String>,
    override_endpoint: Mutex<Option<(String, String)>>,
    valid_token: Mutex<String>,
    recordings: Mutex<Vec<Value>>,
    details: Mutex<HashMap<String, Value>>,
    bodies: Mutex<HashMap<String, Value>>,
    tools_called: Mutex<Vec<String>>,
    token_requests: Mutex<Vec<Vec<(String, String)>>>,
    sse: bool,
}

fn ok(body: Value) -> Response {
    Response {
        status: 200,
        headers: vec![("content-type".into(), "application/json".into())],
        body: serde_json::to_vec(&body).unwrap(),
    }
}

fn status(code: u16) -> Response {
    Response {
        status: code,
        headers: vec![],
        body: Vec::new(),
    }
}

impl FakePlaud {
    fn new() -> Arc<Self> {
        let fake = Self::default();
        *fake.issuer.lock().unwrap() = "https://mcp.plaud.ai/".into();
        *fake.valid_token.lock().unwrap() = "access-1".into();
        Arc::new(fake)
    }

    fn sse() -> Arc<Self> {
        let fake = Self {
            sse: true,
            ..Self::default()
        };
        *fake.issuer.lock().unwrap() = "https://mcp.plaud.ai/".into();
        *fake.valid_token.lock().unwrap() = "access-1".into();
        Arc::new(fake)
    }

    fn add_recording(
        &self,
        file_id: &str,
        name: &str,
        version: i64,
        summary: Option<&str>,
        transcript: Option<Value>,
    ) {
        let mut recordings = self.recordings.lock().unwrap();
        recordings.retain(|r| r["file_id"] != file_id);
        recordings.push(json!({
            "file_id": file_id, "name": name, "version_ms": version,
            "created_at_ms": 1_700_000_000_000i64, "duration_ms": 125_000,
        }));
        let mut contents = vec![
            // Audio and unsupported entries must be ignored.
            json!({"content_id": format!("{file_id}-audio"), "content_type": "AUDIO", "availability": "unsupported"}),
        ];
        let mut bodies = self.bodies.lock().unwrap();
        if let Some(summary) = summary {
            contents.push(json!({"content_id": format!("{file_id}-sum"), "content_type": "SUMMARY", "availability": "available", "processing_state": "completed"}));
            bodies.insert(format!("{file_id}-sum"), Value::String(summary.into()));
        }
        if let Some(transcript) = transcript {
            contents.push(json!({"content_id": null, "object_id": format!("{file_id}-tr"), "content_type": "TRANSCRIPT", "availability": "available", "processing_state": "completed"}));
            bodies.insert(format!("{file_id}-tr"), transcript);
        }
        self.details.lock().unwrap().insert(
            file_id.into(),
            json!({
                "metadata": {"file_id": file_id, "name": name, "start_at_ms": 1_700_000_000_000i64, "duration_ms": 125_000},
                "contents": contents,
            }),
        );
    }

    fn tool(&self, name: &str, args: &Value) -> Value {
        self.tools_called.lock().unwrap().push(name.to_string());
        let wrap = |payload: Value| json!({"content": [{"type": "text", "text": "<untrusted>"}], "structuredContent": payload});
        match name {
            "list_recordings" => {
                // Two pages of at most one item, to exercise the cursor.
                let all = self.recordings.lock().unwrap().clone();
                let offset: usize = args
                    .get("cursor")
                    .and_then(Value::as_str)
                    .map(|c| c[1..].parse().unwrap())
                    .unwrap_or(0);
                let page: Vec<Value> = all.iter().skip(offset).take(1).cloned().collect();
                let next = (offset + 1 < all.len()).then(|| format!("c{}", offset + 1));
                wrap(json!({"recordings": page, "next_cursor": next}))
            }
            "get_recording" => {
                let id = args["file_id"].as_str().unwrap();
                match self.details.lock().unwrap().get(id) {
                    Some(detail) => wrap(detail.clone()),
                    None => {
                        json!({"isError": true, "structuredContent": {"error": {"code": "NOT_FOUND"}}})
                    }
                }
            }
            "read_content" => {
                let id = args["content_id"].as_str().unwrap();
                let body = self.bodies.lock().unwrap().get(id).cloned().unwrap();
                let offset: usize = args
                    .get("cursor")
                    .and_then(Value::as_str)
                    .map(|c| c[1..].parse().unwrap())
                    .unwrap_or(0);
                match body {
                    Value::String(text) => {
                        let chars: Vec<char> = text.chars().collect();
                        let end = (offset + 7).min(chars.len());
                        let chunk: String = chars[offset..end].iter().collect();
                        let done = end == chars.len();
                        wrap(
                            json!({"text": chunk, "complete": done, "next_cursor": if done { Value::Null } else { json!(format!("p{end}")) }}),
                        )
                    }
                    Value::Array(items) => {
                        let end = (offset + 2).min(items.len());
                        let done = end == items.len();
                        wrap(
                            json!({"items": items[offset..end], "complete": done, "next_cursor": if done { Value::Null } else { json!(format!("p{end}")) }}),
                        )
                    }
                    _ => unreachable!(),
                }
            }
            other => panic!("the connector called a tool outside its read set: {other}"),
        }
    }
}

impl PlaudHttp for FakePlaud {
    fn send(&self, request: Request) -> super::error::PlaudResult<Response> {
        let url = request.url.as_str();
        match url {
            "https://mcp.plaud.ai/.well-known/oauth-protected-resource/mcp" => {
                return Ok(ok(
                    json!({"resource": MCP, "authorization_servers": [self.issuer.lock().unwrap().clone()]}),
                ))
            }
            "https://mcp.plaud.ai/.well-known/oauth-authorization-server" => {
                let mut metadata = json!({
                    "issuer": "https://mcp.plaud.ai/",
                    "authorization_endpoint": "https://mcp.plaud.ai/authorize",
                    "token_endpoint": "https://mcp.plaud.ai/token",
                    "registration_endpoint": "https://mcp.plaud.ai/register",
                    "code_challenge_methods_supported": ["S256"],
                });
                if let Some((key, value)) = self.override_endpoint.lock().unwrap().as_ref() {
                    metadata[key.as_str()] = json!(value);
                }
                return Ok(ok(metadata));
            }
            "https://mcp.plaud.ai/register" => return Ok(ok(json!({"client_id": "client-1"}))),
            "https://mcp.plaud.ai/token" => {
                let Body::Form(form) = request.body else {
                    panic!("token requests are forms")
                };
                self.token_requests.lock().unwrap().push(form);
                *self.valid_token.lock().unwrap() = "access-2".into();
                return Ok(ok(
                    json!({"access_token": "access-2", "refresh_token": "refresh-2", "expires_in": 3600}),
                ));
            }
            MCP => {}
            _ => return Ok(status(404)),
        }
        let auth = request
            .headers
            .iter()
            .find(|(k, _)| k == "Authorization")
            .map(|(_, v)| v.clone());
        if auth != Some(format!("Bearer {}", self.valid_token.lock().unwrap())) {
            return Ok(status(401));
        }
        let Body::Json(message) = request.body else {
            panic!("MCP requests are JSON")
        };
        let method = message["method"].as_str().unwrap();
        let Some(id) = message.get("id").cloned() else {
            return Ok(status(202));
        };
        let result = match method {
            "initialize" => {
                json!({"protocolVersion": "2025-06-18", "capabilities": {}, "serverInfo": {"name": "plaud"}})
            }
            "tools/call" => self.tool(
                message["params"]["name"].as_str().unwrap(),
                &message["params"]["arguments"],
            ),
            other => panic!("unexpected MCP method {other}"),
        };
        let envelope = json!({"jsonrpc": "2.0", "id": id, "result": result});
        let mut response = if self.sse {
            Response {
                status: 200,
                headers: vec![("content-type".into(), "text/event-stream".into())],
                body: format!("event: message\ndata: {envelope}\n\n").into_bytes(),
            }
        } else {
            ok(envelope)
        };
        if method == "initialize" {
            response
                .headers
                .push(("mcp-session-id".into(), "s-1".into()));
        }
        Ok(response)
    }
}

/// RecordStore sink driven from a blocking worker, as in production.
struct TestEnv {
    _dir: tempfile::TempDir,
    store: Arc<RecordStore>,
    state: Mutex<StateFile>,
}

impl TestEnv {
    fn new() -> Self {
        let dir = tempdir().unwrap();
        let store = Arc::new(RecordStore::new(dir.path().join("records"), None));
        let state = Mutex::new(StateFile::new(dir.path().join("plaud_connector.json")));
        Self {
            _dir: dir,
            store,
            state,
        }
    }

    fn connect(&self) {
        let file = self.state.lock().unwrap();
        let mut state = file.load().unwrap();
        state.region = Some(PlaudRegion::Ai);
        file.save(&state).unwrap();
    }

    async fn sync(
        &self,
        fake: &Arc<FakePlaud>,
        vault: &Arc<MemoryPlaudVault>,
    ) -> super::error::PlaudResult<super::sync::SyncReport> {
        let store = self.store.clone();
        let runtime = tokio::runtime::Handle::current();
        let fake = fake.clone();
        let vault = vault.clone();
        let state_path = self.state.lock().unwrap().path().to_path_buf();
        tokio::task::spawn_blocking(move || {
            let sink = StoreSink { store, runtime };
            let state = Mutex::new(StateFile::new(state_path));
            run_sync_blocking(
                fake.as_ref(),
                vault.as_ref(),
                &state,
                &sink,
                PlaudRegion::Ai,
                &LABELS_EN,
            )
        })
        .await
        .unwrap()
    }

    fn state(&self) -> ConnectorState {
        self.state.lock().unwrap().load().unwrap()
    }
}

fn credential(access: &str, expires_at_ms: u64) -> PlaudCredential {
    PlaudCredential {
        account_id: None,
        region: PlaudRegion::Ai,
        client_id: "client-1".into(),
        token_endpoint: "https://mcp.plaud.ai/token".into(),
        access_token: access.into(),
        refresh_token: Some("refresh-1".into()),
        expires_at_ms,
    }
}

fn vault_with(access: &str) -> Arc<MemoryPlaudVault> {
    let vault = Arc::new(MemoryPlaudVault::default());
    vault
        .save(&credential(access, super::now_ms() + 3_600_000))
        .unwrap();
    vault
}

// ------------------------------------------------------------------- OAuth

#[test]
fn issuer_normalization_is_strict() {
    assert_eq!(
        normalize_issuer("https://MCP.plaud.ai").as_deref(),
        Some("https://mcp.plaud.ai/")
    );
    assert_eq!(
        normalize_issuer("https://mcp.plaud.ai/"),
        normalize_issuer("https://mcp.plaud.ai")
    );
    assert_eq!(normalize_issuer("http://mcp.plaud.ai/"), None);
    assert_ne!(
        normalize_issuer("https://mcp.plaud.cn/"),
        normalize_issuer("https://mcp.plaud.ai/")
    );
}

#[test]
fn discovery_accepts_only_the_regions_issuer() {
    let fake = FakePlaud::new();
    let server = discover(fake.as_ref(), PlaudRegion::Ai).unwrap();
    assert_eq!(server.token_endpoint, "https://mcp.plaud.ai/token");

    *fake.issuer.lock().unwrap() = "https://evil.example/".into();
    let error = discover(fake.as_ref(), PlaudRegion::Ai).unwrap_err();
    assert_eq!(error.code, PlaudErrorCode::ProtocolError);
    // Cross-region: the international discovery can never name the CN issuer.
    *fake.issuer.lock().unwrap() = "https://mcp.plaud.cn/".into();
    assert!(discover(fake.as_ref(), PlaudRegion::Ai).is_err());
}

#[test]
fn authorization_requests_text_scopes_with_pkce_and_resource() {
    let fake = FakePlaud::new();
    let server = discover(fake.as_ref(), PlaudRegion::Ai).unwrap();
    let client = register_client(fake.as_ref(), &server, "http://127.0.0.1:5000").unwrap();
    assert_eq!(client, "client-1");
    let url = url::Url::parse(
        &authorization_url(
            &server,
            PlaudRegion::Ai,
            &client,
            "http://127.0.0.1:5000",
            "st",
            "ch",
        )
        .unwrap(),
    )
    .unwrap();
    let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(params["code_challenge_method"], "S256");
    assert_eq!(params["resource"], MCP);
    assert_eq!(params["scope"], READ_SCOPES.join(" "));
    for forbidden in ["file-audio", "files-write", "share-write"] {
        assert!(!params["scope"].contains(forbidden));
    }
}

// --------------------------------------------------------------------- MCP

#[test]
fn rpc_responses_parse_from_json_and_sse() {
    let json_body = ok(json!({"jsonrpc": "2.0", "id": 3, "result": {"x": 1}}));
    assert_eq!(parse_rpc_response(&json_body, 3).unwrap()["x"], 1);
    let sse = Response {
        status: 200,
        headers: vec![("Content-Type".into(), "text/event-stream; charset=utf-8".into())],
        body: b"event: message\r\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\"}\r\n\r\ndata: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"ok\":true}}\r\n\r\n".to_vec(),
    };
    assert_eq!(parse_rpc_response(&sse, 7).unwrap()["ok"], true);
    assert!(parse_rpc_response(&sse, 8).is_err());
}

#[test]
fn tool_error_codes_are_read_from_every_shape() {
    assert_eq!(
        tool_error_code(&json!({"structuredContent": {"error": {"code": "NOT_FOUND"}}})),
        "NOT_FOUND"
    );
    assert_eq!(
        tool_error_code(
            &json!({"content": [{"type": "text", "text": "{\"code\":\"CONTENT_CHANGED\"}"}]})
        ),
        "CONTENT_CHANGED"
    );
    assert_eq!(
        tool_error_code(&json!({"content": [{"type": "text", "text": "RATE_LIMITED: slow down"}]})),
        "RATE_LIMITED"
    );
    assert_eq!(
        tool_error_code(&json!({"content": [{"type": "text", "text": "oops"}]})),
        "UPSTREAM_ERROR"
    );
}

#[test]
fn only_read_tools_can_be_called() {
    let fake = FakePlaud::new();
    let mut session = McpSession::new(fake.as_ref(), MCP, "access-1");
    session.initialize().unwrap();
    for write in ["trash_nodes", "update_content", "create_share_link"] {
        // `call` takes `&'static str`; a write tool name is refused before
        // any request is made.
        assert!(session.call(write, json!({})).is_err());
    }
    assert!(fake.tools_called.lock().unwrap().is_empty());
}

// -------------------------------------------------------------------- sync

#[tokio::test(flavor = "multi_thread")]
async fn sync_imports_text_records_once_and_follows_plaud_updates() {
    let env = TestEnv::new();
    env.connect();
    let fake = FakePlaud::sse();
    fake.add_recording(
        "f1",
        "Weekly Sync",
        1,
        Some("Decided to ship on Friday."),
        Some(json!([
            {"speaker": "Speaker 1", "start_time": 0, "content": "Good morning."},
            {"speaker": "Speaker 2", "start_time": 65_000, "content": "Let's ship."},
            {"speaker": "Speaker 1", "start_time": 3_725_000, "content": "Agreed."},
        ])),
    );
    fake.add_recording("f2", "Interview", 1, Some("Strong candidate."), None);
    let vault = vault_with("access-1");

    let report = env.sync(&fake, &vault).await.unwrap();
    assert_eq!((report.imported, report.updated, report.failed), (2, 0, 0));

    let state = env.state();
    let item = &state.items[&item_key(PlaudRegion::Ai, "f1")];
    let record = env
        .store
        .get(item.record_id.as_ref().unwrap())
        .await
        .unwrap();
    assert_eq!(record.title, "Weekly Sync");
    assert_eq!(record.created_at, 1_700_000_000_000);
    assert!(record.tags.contains(&"Plaud".to_string()));
    let content = record.content.unwrap();
    assert!(content.contains("## Summary\n\nDecided to ship on Friday."));
    assert!(content.contains("**Speaker 2** 00:01:05\nLet's ship."));
    assert!(content.contains("**Speaker 1** 01:02:05\nAgreed."));
    assert!(content.contains("3 min"));

    // Audio was never requested, only read tools were called.
    let called = fake.tools_called.lock().unwrap().clone();
    assert!(called
        .iter()
        .all(|name| READ_TOOLS.contains(&name.as_str())));

    // Unchanged versions: nothing is read again.
    fake.tools_called.lock().unwrap().clear();
    let report = env.sync(&fake, &vault).await.unwrap();
    assert_eq!((report.imported, report.updated), (0, 0));
    assert!(!fake
        .tools_called
        .lock()
        .unwrap()
        .iter()
        .any(|n| n == "get_recording"));

    // Plaud regenerated the summary: the untouched Record follows.
    fake.add_recording("f2", "Interview", 2, Some("Strong candidate; hire."), None);
    let report = env.sync(&fake, &vault).await.unwrap();
    assert_eq!(report.updated, 1);
    let id = env.state().items[&item_key(PlaudRegion::Ai, "f2")]
        .record_id
        .clone()
        .unwrap();
    assert!(env
        .store
        .get(&id)
        .await
        .unwrap()
        .content
        .unwrap()
        .contains("hire."));
}

#[tokio::test(flavor = "multi_thread")]
async fn sync_never_overwrites_user_edits_or_restores_deleted_records() {
    let env = TestEnv::new();
    env.connect();
    let fake = FakePlaud::new();
    fake.add_recording("f1", "Edited", 1, Some("one"), None);
    fake.add_recording("f2", "Deleted", 1, Some("two"), None);
    let vault = vault_with("access-1");
    env.sync(&fake, &vault).await.unwrap();
    let items = env.state().items;
    let edited = items[&item_key(PlaudRegion::Ai, "f1")]
        .record_id
        .clone()
        .unwrap();
    let deleted = items[&item_key(PlaudRegion::Ai, "f2")]
        .record_id
        .clone()
        .unwrap();

    env.store
        .update_text(TextRecordUpdateInput {
            id: edited.clone(),
            content: Some("# Edited\n\nmy own notes".into()),
            images: None,
            converted_task_ids: None,
        })
        .await
        .unwrap();
    // A sync that read the old revision before the edit must lose at commit.
    let stale = items[&item_key(PlaudRegion::Ai, "f1")].record_revision;
    let input = TextRecordUpdateInput {
        id: edited.clone(),
        content: Some("stale sync".into()),
        images: None,
        converted_task_ids: None,
    };
    let result = env.store.update_text_if_revision(input, Some(stale)).await;
    assert_eq!(result.unwrap_err(), "record_revision_conflict");
    env.store.delete(&deleted).await.unwrap();

    fake.add_recording("f1", "Edited", 2, Some("one, regenerated"), None);
    fake.add_recording("f2", "Deleted", 2, Some("two, regenerated"), None);
    let report = env.sync(&fake, &vault).await.unwrap();
    assert_eq!((report.imported, report.updated), (0, 0));
    assert_eq!(
        env.store.get(&edited).await.unwrap().content.unwrap(),
        "# Edited\n\nmy own notes"
    );
    assert!(env.store.get(&deleted).await.is_none());
    assert!(env.state().items[&item_key(PlaudRegion::Ai, "f2")].dismissed);

    // Still dismissed on later syncs.
    fake.add_recording("f2", "Deleted", 3, Some("again"), None);
    let report = env.sync(&fake, &vault).await.unwrap();
    assert_eq!(report.imported, 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn recordings_without_text_are_not_imported_until_text_exists() {
    let env = TestEnv::new();
    env.connect();
    let fake = FakePlaud::new();
    fake.add_recording("f1", "Still processing", 1, None, None);
    let vault = vault_with("access-1");
    let report = env.sync(&fake, &vault).await.unwrap();
    assert_eq!(report.imported, 0);
    let item = env.state().items[&item_key(PlaudRegion::Ai, "f1")].clone();
    assert!(item.record_id.is_none() && item.empty_checked_at_ms.is_some());

    // The transcript appears with a new version: imported.
    fake.add_recording(
        "f1",
        "Still processing",
        2,
        None,
        Some(json!("Now there is text.")),
    );
    let report = env.sync(&fake, &vault).await.unwrap();
    assert_eq!(report.imported, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rejected_token_is_renewed_once_and_the_rotation_is_stored() {
    let env = TestEnv::new();
    env.connect();
    let fake = FakePlaud::new();
    // Plaud now only accepts a token the connector does not hold yet.
    *fake.valid_token.lock().unwrap() = "rotated-server-side".into();
    fake.add_recording("f1", "Meeting", 1, Some("text"), None);
    let vault = vault_with("access-1");
    // The fake's token endpoint issues access-2 and accepts it from then on.
    let report = env.sync(&fake, &vault).await.unwrap();
    assert_eq!(report.imported, 1);
    let stored = vault.load().unwrap().unwrap();
    assert_eq!(stored.access_token, "access-2");
    assert_eq!(stored.refresh_token.as_deref(), Some("refresh-2"));
    let form = fake.token_requests.lock().unwrap()[0].clone();
    assert!(form.contains(&("grant_type".into(), "refresh_token".into())));
    assert!(form.contains(&("resource".into(), MCP.into())));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_revoked_authorization_is_reported_as_auth_required() {
    let env = TestEnv::new();
    env.connect();
    let fake = FakePlaud::new();
    let vault = Arc::new(MemoryPlaudVault::default());
    let mut no_refresh = credential("stale", super::now_ms() + 3_600_000);
    no_refresh.refresh_token = None;
    vault.save(&no_refresh).unwrap();
    let error = env.sync(&fake, &vault).await.unwrap_err();
    assert_eq!(error.code, PlaudErrorCode::AuthRequired);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_empty_vault_is_not_connected() {
    let env = TestEnv::new();
    env.connect();
    let error = env
        .sync(&FakePlaud::new(), &Arc::new(MemoryPlaudVault::default()))
        .await
        .unwrap_err();
    assert_eq!(error.code, PlaudErrorCode::NotConnected);
}

// --------------------------------------------------------------- rendering

#[test]
fn transcript_segments_render_with_speaker_and_clock() {
    assert_eq!(
        render_item(&json!({"speaker": "Ann", "start_time": 3_661_000, "content": "Hi"})),
        "**Ann** 01:01:01\nHi"
    );
    assert_eq!(render_item(&json!({"text": "plain"})), "plain");
    assert_eq!(render_item(&json!("loose string")), "loose string");
    // Unknown shapes are kept rather than dropped.
    assert_eq!(render_item(&json!({"weird": 1})), "{\"weird\":1}");
}

#[test]
fn composed_records_fit_the_record_limit() {
    let huge = "字".repeat(MAX_RECORD_BYTES);
    let content = compose(
        "# Title\nsecond line",
        None,
        None,
        Some("s"),
        Some(&huge),
        &LABELS_EN,
    );
    assert!(content.len() <= MAX_RECORD_BYTES);
    assert!(content.starts_with("# Title\n\n#Plaud\n"));
    assert!(content.contains(LABELS_EN.truncated));
    let untitled = compose("", None, Some(1), None, Some("x"), &LABELS_EN);
    assert!(untitled.starts_with("# Plaud recording\n\n#Plaud · 1 min\n"));
}

#[test]
fn state_file_round_trips_and_rejects_corruption() {
    let dir = tempdir().unwrap();
    let file = StateFile::new(dir.path().join("plaud_connector.json"));
    assert_eq!(file.load().unwrap(), ConnectorState::default());
    let mut state = ConnectorState {
        region: Some(PlaudRegion::Cn),
        ..ConnectorState::default()
    };
    state
        .items
        .insert(item_key(PlaudRegion::Cn, "x"), Default::default());
    file.save(&state).unwrap();
    assert_eq!(file.load().unwrap(), state);
    std::fs::write(dir.path().join("plaud_connector.json"), b"{not json").unwrap();
    assert_eq!(file.load().unwrap_err().code, PlaudErrorCode::StateCorrupt);
    assert_eq!(std::fs::read(file.path()).unwrap(), b"{not json");
    std::fs::write(file.path(), br#"{"region":"ai"}"#).unwrap();
    assert_eq!(file.load().unwrap_err().code, PlaudErrorCode::StateCorrupt);
    let unreadable = StateFile::new(dir.path().to_path_buf());
    assert!(unreadable.load().is_err());
}

#[test]
fn endpoints_must_stay_on_the_region_origin() {
    let fake = FakePlaud::new();
    for key in ["authorization_endpoint", "registration_endpoint", "token_endpoint"] {
        for bad in ["https://evil.example/", "https://mcp.plaud.cn/token",
                    "https://mcp.plaud.ai:8443/t", "http://mcp.plaud.ai/t",
                    "https://user@mcp.plaud.ai/t"] {
            *fake.override_endpoint.lock().unwrap() = Some((key.into(), bad.into()));
            assert!(discover(fake.as_ref(), PlaudRegion::Ai).is_err());
        }
    }
    let mut saved = credential("old", 0);
    saved.token_endpoint = "https://evil.example/t".into();
    let error = super::oauth::refresh(fake.as_ref(), &saved, 0).unwrap_err();
    assert_eq!(error.code, PlaudErrorCode::ProtocolError);
}

#[test]
fn cn_requires_explicit_preview() {
    for value in [json!({}), json!({"enablePlaudCnPreview": false}),
                  json!({"enablePlaudCnPreview": "true"})] {
        assert!(!PlaudRegion::Cn.enabled(&value));
        assert!(PlaudRegion::Ai.enabled(&value));
    }
    assert!(PlaudRegion::Cn.enabled(&json!({"enablePlaudCnPreview": true})));
}

#[tokio::test]
async fn corrupt_state_stops_before_import() {
    let env = TestEnv::new();
    let path = env.state.lock().unwrap().path().to_path_buf();
    std::fs::write(&path, b"{").unwrap();
    let fake = FakePlaud::new();
    fake.add_recording("f1", "Deleted", 1, Some("one"), None);
    let error = env.sync(&fake, &vault_with("access-1")).await.unwrap_err();
    assert_eq!(error.code, PlaudErrorCode::StateCorrupt);
    assert!(fake.tools_called.lock().unwrap().is_empty());
    assert_eq!(std::fs::read(path).unwrap(), b"{");
}

#[test]
fn credentials_never_print() {
    let text = format!("{:?}", credential("secret-access", 0));
    assert!(!text.contains("secret"));
}

#[test]
fn sync_once_is_usable_without_the_app() {
    // Compile-time check that the pipeline only needs the sink trait.
    fn _assert(_: &dyn RecordSink) {}
    let _ = sync_once;
}
