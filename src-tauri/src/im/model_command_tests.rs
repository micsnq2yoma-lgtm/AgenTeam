//! Exercise the same command expressions as the inbound loop. Only the IM
//! reply sink and Sidecar endpoints are replaced by local fixtures.
use crate::im::{
    config_store, health::HealthManager, model_commands, router::SessionRouter,
    state::{AgentChannelLink, InteractionMenus, PeerLocks}, team_commands, types::ImSourceType,
};
use serde_json::json;
use std::{cell::Cell, path::Path, sync::{Arc, Mutex as SyncMutex}};
use tokio::sync::{Mutex, RwLock};

struct Input { source_type: ImSourceType }
type Replies = SyncMutex<Vec<String>>;
async fn send_immediate_reply(out: &Replies, _: &Input, text: &str) -> Result<(), ()> {
    out.lock().unwrap().push(text.to_owned());
    Ok(())
}
async fn complete_immediate_without_reply(_: &Replies, _: &Input) {}

fn roster(root: &Path, conflict: bool, reverse: bool) {
    let mut rows = vec![
        json!({"id":"a","name":"A","teamAgentId":"team","activeSessionId":"shared","createdAt":"a","updatedAt":"a"}),
        json!({"id":"b","name":"B","teamAgentId":"team","activeSessionId":if conflict {"shared"} else {"solo"},"createdAt":"b","updatedAt":"b"}),
    ];
    if reverse { rows.reverse(); }
    std::fs::write(root.join("employees.json"), json!({"version":1,"employees":rows}).to_string()).unwrap();
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Case { Conflict, Unique, Missing, Group, DefaultOnly, DefaultProbe, DuringQuery, DuringRouter, DuringNumber, DuringMiss, DuringCache, Unbound, Indexed(Indexed) }

async fn exercise(root: &Path, case: Case, reverse: bool, default: bool, input: &str, cached: bool) {
    let conflict = matches!(case, Case::Conflict | Case::DefaultOnly | Case::DefaultProbe | Case::Group);
    roster(root, conflict, reverse);
    let bound = match case {
        Case::Missing => Some("absent"),
        Case::DefaultOnly | Case::DefaultProbe | Case::Unbound => None,
        _ => Some("a"),
    };
    let fallback = match case {
        Case::DefaultOnly | Case::DefaultProbe => Some("shared"),
        Case::Unbound => default.then_some("shared"),
        _ => default.then_some("legacy"),
    };
    let config = json!({"agentChannelIndependenceMigrationV1":true,"agents":[{
        "id":"team","name":"team","enabled":true,
        "channels":[{"id":"ch","enabled":true,"type":"telegram","boundEmployeeId":bound,"defaultSessionId":fallback}]
    }]});
    std::fs::write(root.join("config.json"), config.to_string()).unwrap();
    std::fs::write(root.join("projects.json"), json!([{
        "id":"project", "agentId":"team", "path":root
    }]).to_string()).unwrap();
    let loaded = config_store::read_agent_configs_from_disk();
    let channel = loaded.iter().find(|a| a.id == "team").unwrap().channels
        .iter().find(|c| c.id == "ch").unwrap();
    assert_eq!(channel.bound_employee_id.as_deref(), bound);
    assert_eq!(channel.default_session_id.as_deref(), fallback);
    let before = std::fs::read(root.join("employees.json")).unwrap();
    let initial = config_store::checked_channel_default("team", "ch");
    if conflict && bound == Some("a") {
        assert_eq!(initial.unwrap_err(), "SESSION_OWNERSHIP_AMBIGUOUS");
    } else if !matches!(case, Case::DefaultOnly | Case::DefaultProbe) {
        assert_eq!(initial.unwrap().as_deref(), if matches!(case, Case::Missing | Case::Unbound) { fallback } else { Some("shared") });
    }
    let calls = Arc::new(SyncMutex::new(Vec::new()));
    let capture = calls.clone();
    let dir = root.to_owned();
    let service = axum::Router::new().fallback(move |req: axum::extract::Request| {
        let capture = capture.clone();
        let dir = dir.clone();
        async move {
            let verb = req.method().to_string();
            capture.lock().unwrap().push(format!("{verb} {}", req.uri().path()));
            if case == Case::DuringQuery { roster(&dir, true, reverse); }
            if verb == "GET" {
                (axum::http::StatusCode::OK, axum::Json(json!({"options":[{"name":"Fixture","selection":{"model":"fixture"}}]})))
            } else {
                // Stop at the actual plan request. Never start a runtime.
                (axum::http::StatusCode::CONFLICT, axum::Json(json!({"error":"fixture-stop"})))
            }
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tauri::async_runtime::spawn(async move { axum::serve(listener, service).await.unwrap() });
    let msg = Input { source_type: if case == Case::Group { ImSourceType::Group } else { ImSourceType::Private } };
    let session_key = if case == Case::Group { "im:telegram:group:g" } else { "im:telegram:private:p" }.to_owned();
    let adapter_for_reply = Arc::new(Replies::default());
    let agent_link_for_loop = RwLock::new(Some(AgentChannelLink {
        agent_id: "team".into(), channel_id: "ch".into(),
        last_active_channel: Default::default(), last_active_private_target: Default::default(),
    }));
    let router_clone = Arc::new(Mutex::new(SessionRouter::new(root.to_owned())));
    let health_clone = Arc::new(HealthManager::new(root.join("health.json")));
    let manager_clone = Arc::new(SyncMutex::new(crate::sidecar::SidecarManager::new()));
    let peer_locks_for_loop = PeerLocks::default();
    let interaction_menus_for_loop = Mutex::new(InteractionMenus::default());
    let app = tauri::test::mock_app();
    let app_clone = app.handle().clone();
    if cached {
        interaction_menus_for_loop.lock().await.model_menus.insert(session_key.clone(), model_commands::ModelMenu {
            session_id: None, snapshot_at: None, observation: None,
            options: vec![json!({"selection":{"model":"fixture"}})],
        });
    }
    let dispatch = async {
        for text in [input.to_owned()] {
            let command = model_commands::management_command(&text);
            include!("management_group_gate.inc.rs");
            include!("model_command.inc.rs");
        }
    };
    let reads = model_commands::MODEL_OPTION_READS.scope(Cell::new(0), async {
        let dispatch = model_commands::MODEL_TEST_PORT.scope(port, dispatch);
        tokio::pin!(dispatch);
        if matches!(case, Case::DuringRouter | Case::DuringNumber | Case::DuringMiss) {
            let guard = router_clone.lock().await;
            tokio::select! {
                biased;
                _ = &mut dispatch => panic!("expected the command to wait for its router"),
                _ = tokio::task::yield_now() => roster(root, true, reverse),
            }
            drop(guard);
        }
        if case == Case::DuringCache {
            let guard = interaction_menus_for_loop.lock().await;
            tokio::select! {
                biased;
                _ = &mut dispatch => panic!("expected the command to wait for the menu"),
                _ = tokio::task::yield_now() => roster(root, true, reverse),
            }
            drop(guard);
        }
        if matches!(case, Case::Conflict | Case::Group | Case::DefaultOnly) {
            // Any peer/cache lookup would block behind these guards.
            let _router = router_clone.lock().await;
            let _cache = interaction_menus_for_loop.lock().await;
            tokio::time::timeout(std::time::Duration::from_secs(1), dispatch).await.expect("unexpected peer or cache lookup");
        } else {
            dispatch.await;
        }
        model_commands::MODEL_OPTION_READS.with(Cell::get)
    }).await;
    server.abort();
    let has_menu = interaction_menus_for_loop.lock().await.model_menus.contains_key(&session_key);
    let replies = adapter_for_reply.lock().unwrap();
    let http = calls.lock().unwrap();
    eprintln!("matrix {case:?} reverse={reverse} default={default} text={input} cached={cached} reads={reads} retained={has_menu} calls={http:?} replies={replies:?}");
    if !matches!(case, Case::DuringQuery | Case::DuringRouter | Case::DuringNumber | Case::DuringMiss | Case::DuringCache) {
        assert_eq!(std::fs::read(root.join("employees.json")).unwrap(), before);
    }
    match case {
        Case::Unique | Case::Missing | Case::Unbound if input == "/model" => {
            assert_eq!(*http, ["GET /api/im/model-options"]);
            assert!(has_menu && replies[0].contains("Fixture"));
        }
        Case::Unique | Case::Missing | Case::Unbound if cached => {
            assert_eq!(reads, 1);
            assert_eq!(*http, ["POST /api/im/model-options"]);
            assert!(!has_menu && replies[0].contains("fixture-stop"));
        }
        Case::Unique | Case::Missing | Case::Unbound => {
            assert!(http.is_empty() && replies[0].contains("请先发送"));
        }
        _ => {
            if case == Case::DuringQuery {
                assert_eq!(*http, ["GET /api/im/model-options"]);
            } else {
                assert!(http.is_empty(), "{http:?}");
            }
            assert_eq!(reads, 0, "option lookup after ambiguity");
            assert_eq!(has_menu, cached, "unexpected menu mutation");
            if case == Case::Group { assert!(replies.is_empty()); }
            else { assert_eq!(*replies, ["SESSION_OWNERSHIP_AMBIGUOUS"]); }
        }
    }
}

fn isolated(name: &str, case: Case) {
    const MARKER: &str = "AT_MODEL_TEST_CHILD";
    if std::env::var_os(MARKER).is_none() {
        let temp = tempfile::tempdir().unwrap();
        let mut child = crate::process_cmd::new(std::env::current_exe().unwrap());
        let output = child.arg(name).arg("--nocapture").env("HOME", temp.path())
            .env(MARKER, temp.path()).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
        return;
    }
    let home = std::path::PathBuf::from(std::env::var_os(MARKER).unwrap());
    assert!(home.starts_with(std::env::temp_dir()));
    let root = home.join(".agenteam");
    assert_eq!(crate::app_dirs::agenteam_data_dir().as_ref(), Some(&root));
    std::fs::create_dir(&root).unwrap();
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let mut failures = Vec::new();
    for reverse in [false, true] {
        for default in [false, true] {
            if let Case::Indexed(scenario) = case {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    runtime.block_on(async {
                        tokio::time::timeout(std::time::Duration::from_secs(15), indexed_peer(&root, scenario, reverse, default))
                            .await.expect("indexed peer command timed out");
                    });
                }));
                if result.is_err() {
                    failures.push(format!("{scenario:?} reverse={reverse} default={default}"));
                }
                continue;
            }
            for (text, cached) in [("/model", false), ("/model 1", false), ("/model 1", true)] {
                if matches!(case, Case::DuringQuery | Case::DuringRouter) && text != "/model" { continue; }
                if case == Case::DuringCache && text == "/model" { continue; }
                if case == Case::DuringNumber && !cached { continue; }
                if case == Case::DuringMiss && (cached || text == "/model") { continue; }
                if matches!(case, Case::DefaultOnly | Case::DefaultProbe) && !default { continue; }
                // Preserve each assertion, but collect all matrix failures before failing the child.
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    runtime.block_on(exercise(&root, case, reverse, default, text, cached));
                }));
                if result.is_err() {
                    failures.push(format!("{case:?} reverse={reverse} default={default} text={text} cached={cached}"));
                }
            }
        }
    }
    assert!(failures.is_empty(), "matrix failures: {failures:?}");
}

macro_rules! command_case {
    ($name:ident, $case:ident) => {
        #[test]
        fn $name() { isolated(stringify!($name), Case::$case); }
    };
}
command_case!(round_model_bound_conflict, Conflict);
command_case!(round_model_unique_owner, Unique);
command_case!(round_model_missing_owner, Missing);
command_case!(round_model_group_silent, Group);
command_case!(round_model_unbound_unique_or_missing_default, Unbound);
command_case!(round_model_conflict_while_waiting_for_menu, DuringCache);
command_case!(round_model_shared_default_only, DefaultOnly);
command_case!(round_model_conflict_during_query, DuringQuery);
command_case!(round_model_conflict_during_router_wait, DuringRouter);
command_case!(round_model_conflict_before_cached_number, DuringNumber);
command_case!(round_model_conflict_before_uncached_number, DuringMiss);
command_case!(round_model_shared_default_observe_effects, DefaultProbe);

#[derive(Clone, Copy, Debug, PartialEq)]
enum Indexed {
    Success, PeerMenu, PeerNumber, DefaultConflict, StaleMenu, StaleConflict,
    CacheWait, FenceWait, MenuWait, InsertWait, AfterPost,
}

fn indexed_roster(root: &Path, reverse: bool, duplicate: Option<&str>) {
    let mut rows = Vec::new();
    for (id, sid) in [("p", "peer"), ("d", "default"), ("c", "cached"), ("x", duplicate.unwrap_or("other"))] {
        rows.push(json!({"id":id,"name":id,"teamAgentId":"team","activeSessionId":sid,
            "createdAt":"a","updatedAt":"a"}));
    }
    if reverse { rows.reverse(); }
    std::fs::write(root.join("employees.json"), json!({"version":1,"employees":rows}).to_string()).unwrap();
}

async fn indexed_peer(root: &Path, case: Indexed, reverse: bool, default: bool) {
    use axum::{http::StatusCode, Json};
    use Indexed::*;
    let duplicate = match case {
        PeerMenu | PeerNumber => Some("peer"),
        DefaultConflict => Some("default"),
        StaleConflict => Some("cached"),
        _ => None,
    };
    indexed_roster(root, reverse, duplicate);
    let fallback = default.then_some("default");
    std::fs::write(root.join("config.json"), json!({
        "agentChannelIndependenceMigrationV1":true,
        "agents":[{"id":"team","name":"team","enabled":true,
            "channels":[{"id":"ch","type":"telegram","enabled":true,"defaultSessionId":fallback}]}]
    }).to_string()).unwrap();
    std::fs::write(root.join("projects.json"), json!([{"id":"project","agentId":"team","path":root}]).to_string()).unwrap();
    let agents = config_store::read_agent_configs_from_disk();
    assert_eq!(agents[0].channels[0].default_session_id.as_deref(), fallback);
    assert!(agents[0].channels[0].bound_employee_id.is_none());

    let calls = Arc::new(SyncMutex::new(Vec::<String>::new()));
    let applied = Arc::new(SyncMutex::new(Vec::<serde_json::Value>::new()));
    let paths = calls.clone();
    let changes = applied.clone();
    let dir = root.to_owned();
    let service = axum::Router::new().fallback(move |req: axum::extract::Request| {
        let paths = paths.clone();
        let changes = changes.clone();
        let dir = dir.clone();
        async move {
            let route = format!("{} {}", req.method(), req.uri().path());
            paths.lock().unwrap().push(route.clone());
            let ok = StatusCode::OK;
            match route.as_str() {
                "GET /sessions/peer" => (ok, Json(json!({"session":{"configSnapshotAt":"snap"}}))),
                "GET /api/im/model-options" => {
                    assert_eq!(req.uri().query(), Some("agentId=team&sessionId=peer"));
                    (ok, Json(json!({"sessionId":"peer","configSnapshotAt":"snap","snapshotObservation":"obs",
                        "options":[{"name":"Fixture","selection":{"model":"fixture"}}]})))
                }
                "POST /api/im/model-selection" => {
                    let bytes = axum::body::to_bytes(req.into_body(), 8192).await.unwrap();
                    let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                    assert_eq!(body, json!({"agentId":"team","sessionId":"peer","selection":{"model":"fixture"},
                        "configSnapshotAt":"snap","snapshotObservation":"obs","allowNewSession":false}));
                    changes.lock().unwrap().push(body);
                    // Receipt and synthetic application precede this change in ownership.
                    if case == AfterPost { indexed_roster(&dir, reverse, Some("peer")); }
                    (ok, Json(json!({"success":true,"agentDefault":"unchanged","sessionConfig":"saved"})))
                }
                _ => (StatusCode::CONFLICT, Json(json!({"error":"unexpected fixture route"}))),
            }
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tauri::async_runtime::spawn(async move { axum::serve(listener, service).await.unwrap() });
    let session_key = "agent:team:telegram:private:p".to_owned();
    let msg = Input { source_type: ImSourceType::Private };
    let adapter_for_reply = Arc::new(Replies::default());
    let agent_link_for_loop = RwLock::new(Some(AgentChannelLink {
        agent_id: "team".into(), channel_id: "ch".into(),
        last_active_channel: Default::default(), last_active_private_target: Default::default(),
    }));
    let mut router = SessionRouter::new_for_agent(root.to_owned(), "team".into()).with_channel_id("ch".into());
    let _binding = router.stage_materialized_session_binding(&session_key, "peer");
    let mut peer = router.peer_session_snapshot(&session_key).unwrap();
    assert!(peer.metadata_indexed && !peer.metadata_birth_pending);
    peer.sidecar_port = port;
    router.upsert_peer_session(peer);
    let router_clone = Arc::new(Mutex::new(router));
    let health_clone = Arc::new(HealthManager::new(root.join("health.json")));
    let manager_clone = Arc::new(SyncMutex::new(crate::sidecar::SidecarManager::new()));
    let peer_locks_for_loop = PeerLocks::default();
    let interaction_menus_for_loop = Mutex::new(InteractionMenus::default());
    let app = tauri::test::mock_app();
    let app_clone = app.handle().clone();
    let cache_id = if matches!(case, StaleMenu | StaleConflict) { "cached" } else { "peer" };
    if !matches!(case, Success | PeerMenu | MenuWait | InsertWait) {
        interaction_menus_for_loop.lock().await.model_menus.insert(session_key.clone(), model_commands::ModelMenu {
            session_id: Some(cache_id.to_string()), snapshot_at: Some("snap".into()), observation: Some("obs".into()),
            options: vec![json!({"name":"Fixture","selection":{"model":"fixture"}})],
        });
    }
    let commands: &[&str] = match case {
        Success => &["/model", "/model 1"],
        PeerMenu | MenuWait | InsertWait => &["/model"],
        _ => &["/model 1"],
    };
    let dispatch = async {
        for input in commands {
            let text = (*input).to_owned();
            let command = model_commands::management_command(&text);
            include!("management_group_gate.inc.rs");
            include!("model_command.inc.rs");
        }
    };
    let reads = model_commands::MODEL_OPTION_READS.scope(Cell::new(0), async {
        let dispatch = model_commands::MODEL_TEST_PORT.scope(port, dispatch);
        tokio::pin!(dispatch);
        if matches!(case, CacheWait | InsertWait | FenceWait | MenuWait) {
            let fence = Arc::new(Mutex::new(()));
            peer_locks_for_loop.lock().await.insert(session_key.clone(), fence.clone());
            let _peer = if matches!(case, MenuWait | FenceWait) { Some(fence.lock().await) } else { None };
            let _cache = if matches!(case, CacheWait | InsertWait) { Some(interaction_menus_for_loop.lock().await) } else { None };
            tokio::select! {
                biased;
                _ = &mut dispatch => panic!("command bypassed the held lock"),
                _ = async {
                    if case == InsertWait {
                        while adapter_for_reply.lock().unwrap().is_empty() { tokio::task::yield_now().await; }
                    } else { tokio::task::yield_now().await; }
                } => {}
            }
            assert_eq!(model_commands::MODEL_OPTION_READS.with(Cell::get), usize::from(case == FenceWait));
            assert_eq!(calls.lock().unwrap().len(), if case == InsertWait { 2 } else { 0 });
            assert!(applied.lock().unwrap().is_empty());
            indexed_roster(root, reverse, Some("peer"));
        }
        dispatch.await;
        model_commands::MODEL_OPTION_READS.with(Cell::get)
    }).await;
    server.abort();
    let menus = interaction_menus_for_loop.lock().await;
    let retained = menus.model_menus.get(&session_key);
    let replies = adapter_for_reply.lock().unwrap();
    let http = calls.lock().unwrap();
    let mutations = applied.lock().unwrap().len();
    let conflict = "SESSION_OWNERSHIP_AMBIGUOUS";
    let snapshot = "GET /sessions/peer";
    let menu = "GET /api/im/model-options";
    let selection = "POST /api/im/model-selection";
    eprintln!("indexed {case:?} reverse={reverse} default={default} reads={reads} retained={} HTTP={http:?} applied={mutations} replies={replies:?}", retained.is_some());
    match case {
        Success | DefaultConflict if case == Success || !default => {
            if case == Success {
                assert_eq!(*http, [snapshot, menu, selection]);
                assert_eq!(replies.len(), 2);
                assert!(replies[0].contains("Fixture"));
            } else {
                assert_eq!(*http, [selection]);
            }
            assert_eq!(replies.last().unwrap(), "当前会话模型已更新：Fixture");
            assert_eq!((reads, mutations), (1, 1));
            assert!(retained.is_none());
        }
        StaleMenu => {
            assert!(http.is_empty() && retained.is_none());
            assert_eq!((reads, mutations), (1, 0));
            assert!(replies[0].contains("会话已变化"));
        }
        InsertWait => {
            assert_eq!(*http, [snapshot, menu]);
            assert_eq!((reads, mutations), (0, 0));
            assert!(retained.is_none());
            assert_eq!(replies.len(), 2);
            assert!(replies[0].contains("Fixture"));
            assert_eq!(replies[1], conflict);
        }
        AfterPost => {
            assert_eq!(*http, [selection]);
            assert_eq!((reads, mutations), (1, 1));
            assert_eq!(*replies, [conflict]);
            assert_eq!(retained.unwrap().session_id.as_deref(), Some("peer"));
        }
        _ => {
            assert!(http.is_empty());
            assert_eq!(mutations, 0);
            assert_eq!(*replies, [conflict]);
            if matches!(case, PeerMenu | MenuWait) { assert!(retained.is_none()); }
            else { assert_eq!(retained.unwrap().session_id.as_deref(), Some(cache_id)); }
            assert_eq!(reads, usize::from(case == FenceWait), "only pre-conflict reads are allowed");
        }
    }
}

macro_rules! indexed_case {
    ($name:ident, $case:ident) => {
        #[test]
        fn $name() { isolated(stringify!($name), Case::Indexed(Indexed::$case)); }
    };
}
indexed_case!(indexed_model_success, Success);
indexed_case!(indexed_model_peer_menu_conflict, PeerMenu);
indexed_case!(indexed_model_peer_number_conflict, PeerNumber);
indexed_case!(indexed_model_other_default_conflict, DefaultConflict);
indexed_case!(indexed_model_stale_cache, StaleMenu);
indexed_case!(indexed_model_ambiguous_cache, StaleConflict);
indexed_case!(indexed_model_wait_before_snapshot, MenuWait);
indexed_case!(indexed_model_wait_before_cache_read, CacheWait);
indexed_case!(indexed_model_wait_before_selection, FenceWait);
indexed_case!(indexed_model_wait_before_cache_write, InsertWait);
indexed_case!(indexed_model_conflict_after_selection, AfterPost);
