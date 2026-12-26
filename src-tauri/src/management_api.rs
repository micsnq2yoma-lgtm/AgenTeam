// Internal Management API for Bun Sidecar → Rust IPC
// Provides HTTP endpoints on localhost for cron task management
// Only accessible from 127.0.0.1 (Bun Sidecar processes)

use axum::{
    extract::Request,
    extract::{DefaultBodyLimit, Query},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{any, get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, OnceLock};
use tauri::{Emitter, Manager};
use tokio::net::TcpListener;

use crate::cron_task::{
    self, CronDelivery, CronSchedule, CronTask, CronTaskConfig, ProviderIntent, TaskProviderEnv,
};
use crate::im::adapter::{ImAdapter, ImStreamAdapter};
use crate::im::bridge;
use crate::im::types::MediaType;
use crate::im::{self, ManagedAgents, ManagedImBots};
use crate::session_goal::{
    self, GoalEndConditions, GoalMutationError, GoalStatus, GoalTurnFinalizationRequest,
    GoalTurnKind, SessionGoal, SessionGoalConfig,
};
use crate::task;
use crate::thought;
use crate::{ulog_debug, ulog_error, ulog_info, ulog_warn};

mod channel_messaging;
mod desktop_control;
mod knowledge;
mod literature;
mod mail;
pub(crate) mod matter;
pub(crate) mod peer_review;
mod task_notifications;
use channel_messaging::{channel_context_handler, send_channel_message_handler};

/// Global management API port (set once at startup)
static MANAGEMENT_PORT: OnceLock<u16> = OnceLock::new();

/// Global IM bots state (set once at startup for wake endpoint)
static IM_BOTS_STATE: OnceLock<ManagedImBots> = OnceLock::new();

/// Global Agent state (set once at startup)
static AGENT_STATE: OnceLock<ManagedAgents> = OnceLock::new();

/// Get the management API port (returns 0 if not started)
pub fn get_management_port() -> u16 {
    MANAGEMENT_PORT.get().copied().unwrap_or(0)
}

/// Set the IM bots state for the management API (called once at startup)
pub fn set_im_bots_state(bots: ManagedImBots) {
    let _ = IM_BOTS_STATE.set(bots);
}

/// Set the Agent state for the management API (called once at startup)
pub fn set_agent_state(agents: ManagedAgents) {
    let _ = AGENT_STATE.set(agents);
}

fn get_im_bots() -> Option<&'static ManagedImBots> {
    IM_BOTS_STATE.get()
}

fn get_agents() -> Option<&'static ManagedAgents> {
    AGENT_STATE.get()
}

/// Global Sidecar manager state (set once at startup)
static SIDECAR_STATE: OnceLock<crate::sidecar::ManagedSidecarManager> = OnceLock::new();

/// Set the SidecarManager state for the management API (called once at startup)
pub fn set_sidecar_state(state: crate::sidecar::ManagedSidecarManager) {
    let _ = SIDECAR_STATE.set(state);
}

pub(crate) fn get_sidecar_state() -> Option<&'static crate::sidecar::ManagedSidecarManager> {
    SIDECAR_STATE.get()
}

pub(crate) async fn egress_restricted_response() -> Option<Response> {
    if crate::egress_shell::restarting()
        || crate::egress_restriction::admit_async(
            crate::egress_restriction::ADMISSION_HOLD_TIMEOUT,
        )
        .await
        .is_err()
    {
        return Some(
            (
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({
                    "ok": false,
                    "code": "egress_restricted",
                    "error": "egress_restriction_locked",
                })),
            )
                .into_response(),
        );
    }
    None
}

async fn require_internal_cli_request(request: Request, next: Next) -> Response {
    if crate::external_cli::internal_request_is_valid(request.headers()) {
        if let Some(blocked) = egress_restricted_response().await {
            return blocked;
        }
        return next.run(request).await;
    }
    (
        StatusCode::UNAUTHORIZED,
        Json(serde_json::json!({
            "ok": false,
            "code": "internal_caller_required",
            "error": "Internal AgenTeam caller identity is required",
        })),
    )
        .into_response()
}

async fn require_egress_allowed(request: Request, next: Next) -> Response {
    if let Some(blocked) = egress_restricted_response().await {
        return blocked;
    }
    next.run(request).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct QueuedMessageReport {
    queue_id: String,
    #[serde(default)]
    runtime_queue: String,
    #[serde(default)]
    preview: String,
    #[serde(default)]
    payload: Option<serde_json::Value>,
}

fn queued_reports_to_snapshots(
    reports: &[QueuedMessageReport],
) -> Vec<crate::work_ledger::QueuedMessageSnapshot> {
    reports
        .iter()
        .map(|q| crate::work_ledger::QueuedMessageSnapshot {
            queue_id: q.queue_id.clone(),
            runtime_queue: q.runtime_queue.clone(),
            preview: q.preview.clone(),
            payload_json: q
                .payload
                .as_ref()
                .and_then(|value| serde_json::to_string(value).ok()),
        })
        .collect()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SessionActivityRequest {
    #[serde(default, rename = "monotonicVersion")]
    monotonic_version: Option<u64>,
    #[serde(default, rename = "busyReasons")]
    busy_reasons: Vec<crate::session_activity::BusyReason>,
    #[serde(default, rename = "matterGrant")]
    matter_grant: Option<String>,
    activity: crate::session_activity::ActivityReport,
    #[serde(default, rename = "turnOrigin")]
    turn_origin: Option<crate::session_activity::TurnOriginKind>,
    #[serde(default, rename = "turnId")]
    turn_id: Option<String>,
    #[serde(default, rename = "queuedMessages")]
    queued_messages: Option<Vec<QueuedMessageReport>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionQueuedWorkRequest {
    queued_messages: Vec<QueuedMessageReport>,
}

fn work_origin_from_turn_origin(
    turn_origin: Option<crate::session_activity::TurnOriginKind>,
) -> crate::work_ledger::WorkOrigin {
    match turn_origin {
        Some(crate::session_activity::TurnOriginKind::SessionInbox) => {
            crate::work_ledger::WorkOrigin::SessionInbox
        }
        Some(
            crate::session_activity::TurnOriginKind::ImPrivate
            | crate::session_activity::TurnOriginKind::ImGroup,
        ) => crate::work_ledger::WorkOrigin::Channel,
        Some(crate::session_activity::TurnOriginKind::Automation) => {
            crate::work_ledger::WorkOrigin::Automation
        }
        Some(crate::session_activity::TurnOriginKind::PeerReview) => {
            crate::work_ledger::WorkOrigin::PeerReview
        }
        _ => crate::work_ledger::WorkOrigin::Desktop,
    }
}

pub(crate) fn apply_activity_report_to_ledger(
    ledger: &crate::work_ledger::WorkLedger,
    session_id: &str,
    workspace: &str,
    boot_id: &str,
    sidecar_generation: Option<u64>,
    request: &SessionActivityRequest,
    now_ms: i64,
) {
        let desktop_id = format!("session:{session_id}");
        let queued_snapshot = request
            .queued_messages
            .as_deref()
            .map(queued_reports_to_snapshots);
        match request.activity {
            crate::session_activity::ActivityReport::Running => {
                let origin = work_origin_from_turn_origin(request.turn_origin);
                let _ = ledger.record_item(crate::work_ledger::WorkLedgerItem {
                    id: desktop_id.clone(),
                    origin,
                    item: crate::work_ledger::WorkItemKind::DesktopTurn {
                        session_id: session_id.to_string(),
                        workspace: workspace.to_string(),
                        turn_id: request.turn_id.clone(),
                        boot_id: Some(boot_id.to_string()),
                        sidecar_generation,
                    },
                    state: crate::work_ledger::WorkItemState::Running,
                    created_at_ms: now_ms,
                    updated_at_ms: now_ms,
                });
                if let Some(turn_id) = request.turn_id.as_deref() {
                    if matches!(request.turn_origin, Some(crate::session_activity::TurnOriginKind::SessionInbox)) {
                        let _ = ledger.bind_session_inbox_to_turn(
                            session_id,
                            turn_id,
                            Some(boot_id),
                            sidecar_generation,
                            now_ms,
                        );
                    }
                }
            }
            crate::session_activity::ActivityReport::WaitingForUser => {
                let origin = work_origin_from_turn_origin(request.turn_origin);
                let _ = ledger.record_item(crate::work_ledger::WorkLedgerItem {
                    id: desktop_id.clone(),
                    origin,
                    item: crate::work_ledger::WorkItemKind::DesktopTurn {
                        session_id: session_id.to_string(),
                        workspace: workspace.to_string(),
                        turn_id: request.turn_id.clone(),
                        boot_id: Some(boot_id.to_string()),
                        sidecar_generation,
                    },
                    state: crate::work_ledger::WorkItemState::WaitingForUser,
                    created_at_ms: now_ms,
                    updated_at_ms: now_ms,
                });
                if let Some(turn_id) = request.turn_id.as_deref() {
                    let _ = ledger.bind_session_inbox_to_turn(
                        session_id,
                        turn_id,
                        Some(boot_id),
                        sidecar_generation,
                        now_ms,
                    );
                    ledger.mark_bound_inbox_waiting_for_user(session_id, turn_id, now_ms);
                }
            }
            crate::session_activity::ActivityReport::Complete
            | crate::session_activity::ActivityReport::Stopped => {
                if let Some(turn_id) = request.turn_id.as_deref() {
                    let _ = ledger.mark_result_committed(
                        &desktop_id,
                        Some(turn_id.to_string()),
                        now_ms,
                    );
                }
                let _ = ledger.mark_settled(&desktop_id, now_ms);
                if let Some(turn_id) = request.turn_id.as_deref() {
                    let _ = ledger.settle_inbox_for_turn(session_id, turn_id, true, now_ms);
                }
            }
            crate::session_activity::ActivityReport::Error => {
                ledger.settle_session_error_turn(
                    session_id,
                    request.turn_id.as_deref(),
                    now_ms,
                );
            }
            crate::session_activity::ActivityReport::Idle => {
                ledger.settle_session_idle(session_id, boot_id, sidecar_generation, now_ms);
            }
        }
        if let Some(snapshot) = queued_snapshot.as_deref() {
            let _ = ledger.reconcile_queued_messages(session_id, workspace, snapshot, now_ms);
        }
    }

async fn session_activity_handler(
    headers: HeaderMap,
    Json(request): Json<SessionActivityRequest>,
) -> (StatusCode, Json<serde_json::Value>) {
    let token = headers
        .get("x-agenteam-session-activity-token")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| uuid::Uuid::parse_str(value).ok());
    let (Some(token), Some(manager)) = (token, get_sidecar_state()) else {
        return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"ok": false})));
    };
    let resolved = manager.lock().ok().and_then(|mut manager| {
        let session_id = manager.session_for_activity_token(&token)?;
        if let Some(version) = request.monotonic_version {
            let generation = manager.generation_for(&session_id)?;
            if !manager.session_activity.accept_snapshot(
                &session_id, generation, version, request.busy_reasons.clone(),
            ) {
                return None;
            }
        }
        // The terminal report clears the active binding. Capture its proof first.
        let receipt = request.turn_id.as_deref().filter(|_| matches!(request.activity,
            crate::session_activity::ActivityReport::Complete
            | crate::session_activity::ActivityReport::Stopped
            | crate::session_activity::ActivityReport::Error
        )).and_then(|turn| {
            matter::receipt_for_turn(&manager, &session_id, manager.generation_for(&session_id)?, turn)
        });
        if !manager.report_session_activity_with_context(
            &token,
            request.activity,
            request.turn_origin,
            request.turn_id.as_deref(),
        ) {
            return None;
        }
        if request.turn_origin == Some(crate::session_activity::TurnOriginKind::ImPrivate) {
            if let Some(turn) = request.turn_id.as_deref() {
                matter::bind_private(&session_id, turn, request.matter_grant.as_deref());
            }
        }
        let sidecar_generation = manager.generation_for(&session_id);
        let workspace = manager
            .session_owners_and_workspace(&session_id)
            .map(|(_, ws)| ws.to_string_lossy().into_owned())
            .unwrap_or_default();
        Some((session_id, workspace, sidecar_generation, receipt))
    });
    let Some((session_id, workspace, sidecar_generation, receipt)) = resolved else {
        return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"ok": false})));
    };

    if let Some(turn) = request.turn_id.as_deref() {
        use crate::session_activity::ActivityReport;
        if let Some(chain) = receipt {
            crate::matter::lifecycle::settle(&chain);
        }
        match request.activity {
            ActivityReport::WaitingForUser
            | ActivityReport::Complete
            | ActivityReport::Stopped
            | ActivityReport::Error => crate::matter::lifecycle::finish(
                &format!("file:{turn}"),
                &session_id,
                matches!(
                    request.activity,
                    ActivityReport::WaitingForUser
                        | ActivityReport::Error
                        | ActivityReport::Stopped
                ),
            ),
            _ => (),
        }
    }
    if matches!(
        request.activity,
        crate::session_activity::ActivityReport::Running
            | crate::session_activity::ActivityReport::WaitingForUser
    ) && request.turn_id.is_some()
    {
        if let Ok(Some(goal)) = crate::session_goal::get_session_goal_manager()
            .get_for_session(&session_id, Some(&workspace), false)
            .await
        {
            if goal
                .current_turn
                .as_ref()
                .is_some_and(|t| Some(&t.queue_id) == request.turn_id.as_ref())
            {
                matter::goal_started(&goal, matter::team_of);
                if matches!(
                    request.activity,
                    crate::session_activity::ActivityReport::WaitingForUser
                ) {
                    crate::matter::lifecycle::finish(
                        &format!("goal:{}", goal.id),
                        &session_id,
                        true,
                    );
                }
            }
        }
    }
    if let Some(ledger) = crate::work_ledger::global_work_ledger() {
        let now_ms = chrono::Utc::now().timestamp_millis();
        apply_activity_report_to_ledger(
            ledger,
            &session_id,
            &workspace,
            crate::external_cli::boot_id(),
            sidecar_generation,
            &request,
            now_ms,
        );
    }
    (StatusCode::OK, Json(serde_json::json!({"ok": true})))
}

/// Authoritative queued-message snapshot from a Node runtime queue. Written
/// and fsync'd to the durable ledger before the runtime confirms acceptance.
async fn session_queued_work_handler(
    headers: HeaderMap,
    Json(request): Json<SessionQueuedWorkRequest>,
) -> (StatusCode, Json<serde_json::Value>) {
    let (Some(session_id), Some(ledger)) =
        (usage_reporter_session(&headers), crate::work_ledger::global_work_ledger())
    else {
        return (StatusCode::SERVICE_UNAVAILABLE, Json(serde_json::json!({"ok": false})));
    };
    let workspace = get_sidecar_state()
        .and_then(|manager| manager.lock().ok())
        .and_then(|manager| manager.session_owners_and_workspace(&session_id))
        .map(|(_, ws)| ws.to_string_lossy().into_owned())
        .unwrap_or_default();
    let snapshot = queued_reports_to_snapshots(&request.queued_messages);
    let now_ms = chrono::Utc::now().timestamp_millis();
    match ledger.reconcile_queued_messages(&session_id, &workspace, &snapshot, now_ms) {
        Ok(changed) => (
            StatusCode::OK,
            Json(serde_json::json!({"ok": true, "changed": changed})),
        ),
        Err(error) => {
            crate::ulog_warn!("[work-ledger] queued snapshot write failed: {}", error);
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({"ok": false})),
            )
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionRuntimeProcessRequest {
    pid: u32,
    action: String,
}

/// Register/unregister a detached external CLI child process (`-cli_pgid`)
/// spawned by this SessionSidecar so ISS-021 1A egress retirement can SIGKILL
/// the independent process group on Unix/macOS without leaks.
async fn session_runtime_process_handler(
    headers: HeaderMap,
    Json(request): Json<SessionRuntimeProcessRequest>,
) -> (StatusCode, Json<serde_json::Value>) {
    let (Some(session_id), Some(manager)) = (usage_reporter_session(&headers), get_sidecar_state())
    else {
        return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"ok": false})));
    };
    let Ok(pgid) = i32::try_from(request.pid) else {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"ok": false})));
    };
    if let Ok(mut guard) = manager.lock() {
        match request.action.as_str() {
            "register" => {
                // Serialize with egress retirement under the manager lock:
                // if park already set BUSINESS_PARKED (or egress is not
                // verified allowed), refuse late registration so the Node
                // spawner fails closed and terminates the late child instead
                // of leaking it outside the parked generation.
                if crate::egress_shell::is_business_parked()
                    || !crate::egress_restriction::cmd_get_egress_restriction().is_allowed()
                {
                    return (
                        StatusCode::FORBIDDEN,
                        Json(serde_json::json!({
                            "ok": false,
                            "code": "egress_restricted",
                            "error": "egress_restriction_locked",
                        })),
                    );
                }
                guard.register_external_cli_pgid(&session_id, pgid);
            }
            "unregister" => guard.unregister_external_cli_pgid(&session_id, pgid),
            _ => {
                return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"ok": false})));
            }
        }
    }
    (StatusCode::OK, Json(serde_json::json!({"ok": true})))
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionNetworkInterruptedRequest {
    #[serde(default)]
    turn_id: Option<String>,
}

/// `network_resume` decides: Desktop turns are recorded in `work_ledger` for
/// unified host recovery; Channel conversations get a notification here.
async fn session_network_interrupted_handler(
    headers: HeaderMap,
    body: Option<Json<SessionNetworkInterruptedRequest>>,
) -> (StatusCode, Json<serde_json::Value>) {
    let (Some(session_id), Some(manager)) = (usage_reporter_session(&headers), get_sidecar_state())
    else {
        return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"ok": false})));
    };
    let turn_id = body.and_then(|Json(req)| req.turn_id);
    let kind = crate::network_resume::network_interrupted(
        crate::logger::get_app_handle(),
        manager,
        &session_id,
        turn_id,
    );
    (
        StatusCode::OK,
        Json(serde_json::json!({"ok": true, "kind": kind})),
    )
}

/// Resolve the reporting Session from its activity credential. The lookup
/// takes the SidecarManager lock briefly; no disk IO happens under it.
fn usage_reporter_session(headers: &HeaderMap) -> Option<String> {
    let token = headers
        .get("x-agenteam-session-activity-token")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| uuid::Uuid::parse_str(value).ok())?;
    get_sidecar_state()?
        .lock()
        .ok()?
        .session_for_activity_token(&token)
}

async fn dispatch_observation(headers: HeaderMap, Json(event): Json<crate::dispatch::Observation>) -> StatusCode {
    let Some(session) = usage_reporter_session(&headers) else {return StatusCode::FORBIDDEN};
    match crate::dispatch::observe(&session,event) {
        Ok(()) => StatusCode::OK,
        Err(_) => StatusCode::BAD_REQUEST,
    }
}

fn usage_report_response(
    result: Result<serde_json::Value, crate::usage_ledger::ReportError>,
) -> (StatusCode, Json<serde_json::Value>) {
    match result {
        Ok(body) => (StatusCode::OK, Json(body)),
        Err(crate::usage_ledger::ReportError::Invalid(error)) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"ok": false, "error": error})),
        ),
        Err(crate::usage_ledger::ReportError::Io(error)) => {
            ulog_warn!("[usage-ledger] write failed: {}", error);
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({"ok": false, "error": "usage store write failed"})),
            )
        }
    }
}

/// One successful turn's token usage (Session Sidecar → usage ledger).
async fn usage_turn_handler(
    headers: HeaderMap,
    Json(report): Json<crate::usage_ledger::TurnUsageReport>,
) -> (StatusCode, Json<serde_json::Value>) {
    let (Some(session_id), Some(ledger)) =
        (usage_reporter_session(&headers), crate::usage_ledger::global())
    else {
        return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"ok": false})));
    };
    let ledger = Arc::clone(ledger);
    let result = tauri::async_runtime::spawn_blocking(move || ledger.record_turn(&session_id, report))
        .await
        .unwrap_or_else(|error| Err(crate::usage_ledger::ReportError::Io(error.to_string())));
    usage_report_response(result.map(|written| serde_json::json!({"ok": true, "written": written})))
}

// A bridge about to release a model request must check the current native
// verdict. A successful check in an earlier generation may already be stale.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelEgressAdmissionQuery {
    /// Per-turn callers ask for evidence no older than this; the per-request
    /// bridge check omits it and accepts the current native verdict.
    max_age_ms: Option<u64>,
}

async fn model_egress_admission(Query(query): Query<ModelEgressAdmissionQuery>) -> Json<serde_json::Value> {
    let verdict = match query.max_age_ms {
        Some(ms) => {
            crate::egress_restriction::fresh_exit_ip(std::time::Duration::from_millis(ms.min(60_000))).await
        }
        None => {
            crate::egress_restriction::admit_async(
                crate::egress_restriction::ADMISSION_HOLD_TIMEOUT,
            )
            .await
        }
    };
    match verdict {
        Ok(Some(expected_ip)) => Json(serde_json::json!({"ok": true, "expectedIp": expected_ip})),
        _ => Json(serde_json::json!({"ok": false, "code": "egress_restricted"})),
    }
}

fn request_sidecar_generation(headers: &HeaderMap) -> Result<u64, Json<serde_json::Value>> {
    let generation = headers
        .get("x-agenteam-sidecar-generation")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0);
    generation.ok_or_else(|| {
        Json(serde_json::json!({
            "ok": false,
            "code": "invalid_request",
            "error": "A valid Sidecar generation is required",
        }))
    })
}

/// Start the internal management API server on a random port
/// Returns the port number for injection into Sidecar env vars
pub async fn start_management_api() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Failed to bind management API: {}", e))?;

    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to get management API address: {}", e))?
        .port();

    MANAGEMENT_PORT
        .set(port)
        .map_err(|_| "Management API already started".to_string())?;

    let app = build_management_router();

    tauri::async_runtime::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            ulog_error!("[management-api] Server error: {}", e);
        }
    });

    ulog_info!("[management-api] Started on http://127.0.0.1:{}", port);
    tauri::async_runtime::spawn(crate::dispatch::run());
    Ok(port)
}

fn build_management_router() -> Router {
    let internal_routes = Router::new()
        .route("/api/model-egress/admission", get(model_egress_admission))
        .route("/api/app/config-changed", post(app_config_changed_handler))
        .route(
            "/api/app/session-metadata-changed",
            post(app_session_metadata_changed_handler),
        )
        // Organization models (ISS-008): the Sidecar points the SDK here and
        // Rust injects the Hub bearer + Device PoP per request. The verbose
        // wildcard form matches the contract and leaves room for SDK endpoints
        // beyond `/v1/messages`; SSE is passed through without rebuffering, so
        // the body limit is 16 MB.
        .route(
            "/api/hub/llm/{org_slug}/{*path}",
            any(crate::hub_llm_proxy::proxy)
                .layer(DefaultBodyLimit::max(crate::hub_llm_proxy::MAX_BODY_BYTES)),
        )
        .route("/api/external-cli/admit", post(external_cli_admit_handler))
        .route("/api/session/text-page", post(session_text_page_handler))
        .route(
            "/api/subscription-quota/report",
            post(subscription_quota_report_handler),
        )
        .route(
            "/api/knowledge/validate-bindings",
            post(knowledge::validate_bindings),
        )
        .route("/api/knowledge/{action}", post(knowledge::handle))
        .route("/api/pool/observation", post(dispatch_observation))
        .route("/api/pool/status", post(matter::pool_status))
        .route("/api/dispatch/{action}", post(matter::schedule).layer(DefaultBodyLimit::max(256 * 1024)))
        .route("/api/matter/{action}", post(matter::handle).layer(DefaultBodyLimit::max(256 * 1024)))
        .route(
            "/api/internal/matter/hierarchy-query",
            post(matter::hierarchy_query).layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .route(
            "/api/internal/matter/hierarchy-sync",
            post(matter::hierarchy_sync).layer(DefaultBodyLimit::max(128 * 1024)),
        )
        .route(
            "/api/agent-network/discovery",
            post(agent_network_discovery_handler),
        )
        .route(
            "/api/agent-network/return",
            post(agent_network_return_handler)
                .layer(DefaultBodyLimit::max(
                    agenteam_agent_network_protocol::budget("objectBytes"),
                ))
                .layer(middleware::from_fn(agent_network_body_budget)),
        )
        .route(
            "/api/agent-network/diagnose",
            post(agent_network_diagnose_handler),
        )
        .route(
            "/api/agent-network/watches",
            post(agent_network_watches_handler),
        )
        .route(
            "/api/agent-network/invoke",
            post(agent_network_invoke_handler)
                .layer(DefaultBodyLimit::max(
                    agenteam_agent_network_protocol::budget("objectBytes"),
                ))
                .layer(middleware::from_fn(agent_network_body_budget)),
        )
        .route(
            "/api/runtime/sdk-child/admit",
            post(sdk_child_admit_handler),
        )
        .route(
            "/api/runtime/sdk-child/settle",
            post(sdk_child_settle_handler),
        )
        .route("/api/credentials/mcp/get", post(mcp_credentials_get_handler))
        .route("/api/credentials/mcp/put", post(mcp_credentials_put_handler))
        .route(
            "/api/credentials/mcp/delete",
            post(mcp_credentials_delete_handler),
        )
        .route(
            "/api/mcp/startup/acquire",
            post(mcp_startup_acquire_handler),
        )
        .route("/api/mcp/startup/cancel", post(mcp_startup_cancel_handler))
        .route("/api/mcp/startup/settle", post(mcp_startup_settle_handler))
        .route(
            "/api/browser/capability/acquire",
            post(browser_capability_acquire_handler),
        )
        .route(
            "/api/browser/capability/verify",
            post(browser_capability_verify_handler),
        )
        .route(
            "/api/browser/session/adopt",
            post(browser_session_adopt_handler),
        )
        .route(
            "/api/browser/resource/resolve",
            post(browser_resource_resolve_handler),
        )
        .route(
            "/api/browser/identity/read",
            post(browser_identity_read_handler),
        )
        .route(
            "/api/browser/identity/checkpoint",
            post(browser_identity_checkpoint_handler),
        )
        .route("/api/cron/create", post(create_cron_handler))
        .route("/api/cron/list", get(list_cron_handler))
        .route("/api/cron/update", post(update_cron_handler))
        .route("/api/cron/delete", post(delete_cron_handler))
        .route("/api/cron/run", post(run_cron_handler))
        .route("/api/cron/trigger", post(trigger_cron_handler))
        .route("/api/cron/runs", get(runs_cron_handler))
        .route("/api/cron/status", get(status_cron_handler))
        .route("/api/document/convert", post(document_convert_handler))
        .route("/api/document/status", get(document_status_handler))
        .route("/api/document/cancel", post(document_cancel_handler))
        .route("/api/document/list", get(document_list_handler))
        .route("/api/speech/transcribe", post(speech_transcribe_handler))
        .route("/api/speech/status", post(speech_status_handler))
        .route("/api/speech/cancel", post(speech_cancel_handler))
        .route("/api/speech/list", post(speech_list_handler))
        // Mail connector: exactly these five routes (mail::ROUTES); no route
        // manages accounts, reads credentials, sends, deletes or moves mail.
        .route(
            "/api/mail/accounts",
            post(mail::accounts).layer(DefaultBodyLimit::max(mail::BODY_LIMIT)),
        )
        .route(
            "/api/mail/search",
            post(mail::search).layer(DefaultBodyLimit::max(mail::BODY_LIMIT)),
        )
        .route(
            "/api/mail/read",
            post(mail::read).layer(DefaultBodyLimit::max(mail::BODY_LIMIT)),
        )
        .route(
            "/api/mail/attachment",
            post(mail::attachment).layer(DefaultBodyLimit::max(mail::BODY_LIMIT)),
        )
        .route(
            "/api/mail/draft-reply",
            post(mail::draft_reply).layer(DefaultBodyLimit::max(mail::BODY_LIMIT)),
        )
        .route("/api/goal/get", get(goal_get_handler))
        .route("/api/goal/create", post(goal_create_handler))
        .route("/api/goal/turn/claim", post(goal_turn_claim_handler))
        .route("/api/goal/turn/finalize", post(goal_turn_finalize_handler))
        .route("/api/goal/turn/abort", post(goal_turn_abort_handler))
        .route("/api/goal/turn/pause", post(goal_turn_pause_handler))
        .route("/api/goal/objective", post(goal_objective_handler))
        .route("/api/goal/update", post(goal_update_handler))
        .route(
            "/api/mcp/remove-references",
            post(remove_mcp_references_handler),
        )
        .route("/api/im/channels", get(list_im_channels_handler))
        .route("/api/im/bind-session", post(bind_channel_session_handler))
        .route("/api/im/wake", post(wake_bot_handler))
        .route("/api/im/send-media", post(send_media_handler))
        .route("/api/im/send-message", post(send_channel_message_handler))
        .route("/api/im/channel-context", post(channel_context_handler))
        .route("/api/im/mirror", post(mirror_to_channel_handler))
        .route("/api/im-bridge/message", post(handle_bridge_message))
        .route(
            "/api/im-bridge/inbound-media-pending",
            post(handle_bridge_inbound_media_pending),
        )
        .route(
            "/api/im-bridge/question-response",
            post(handle_bridge_question_response),
        )
        .route("/api/cron/stop", post(stop_cron_handler))
        .route("/api/plugin/list", get(list_plugins_handler))
        .route("/api/plugin/install", post(install_plugin_handler))
        .route("/api/plugin/uninstall", post(uninstall_plugin_handler))
        .route(
            "/api/agent/runtime-status",
            get(agent_runtime_status_handler),
        )
        .route(
            "/api/agent/reload-config",
            post(agent_reload_config_handler),
        )
        .route("/api/agent/stop-channel", post(agent_stop_channel_handler))
        .route(
            "/api/agent/stop-channels",
            post(agent_stop_channels_handler),
        )
        // Task Center (v0.1.69) — HTTP surface for the `agenteam task` CLI.
        .route("/api/task/list", get(task_list_handler))
        .route("/api/task/get", get(task_get_handler))
        .route("/api/task/notification/terminal", post(task_notifications::terminal))
        .route("/api/task/notification/authorize", post(task_notifications::authorize))
        .route("/api/task/notification/operate", post(task_notifications::operate))
        .route("/api/task/worktree", post(task_worktree_handler))
        .route("/api/task/create-direct", post(task_create_direct_handler))
        .route("/api/task/update", post(task_update_handler))
        .route("/api/task/update-status", post(task_update_status_handler))
        .route(
            "/api/task/turn/authorize",
            post(task_turn_authorize_handler),
        )
        .route("/api/task/turn/admitted", post(task_turn_admitted_handler))
        .route("/api/task/comments", get(task_comments_handler))
        .route("/api/task/runs", get(task_runs_handler))
        .route("/api/task/comment", post(task_comment_handler))
        .route(
            "/api/task/append-session",
            post(task_append_session_handler),
        )
        .route("/api/task/archive", post(task_archive_handler))
        .route("/api/task/delete", post(task_delete_handler))
        .route("/api/task/run", post(task_run_handler))
        .route("/api/task/run-now", post(task_run_now_handler))
        .route("/api/task/rerun", post(task_rerun_handler))
        .route(
            "/api/task/trigger/validate",
            post(task_trigger_validate_handler),
        )
        .route("/api/task/trigger/test", post(task_trigger_test_handler))
        .route("/api/task/check-now", post(task_check_now_handler))
        .route(
            "/api/task/reset-checkpoint",
            post(task_reset_checkpoint_handler),
        )
        .route("/api/task/read-doc", get(task_read_doc_handler))
        .route("/api/task/write-doc", post(task_write_doc_handler))
        .route("/api/thought/list", get(thought_list_handler))
        .route("/api/thought/create", post(thought_create_handler))
        .route("/api/record/list", get(record_list_handler))
        .route("/api/record/get", get(record_get_handler))
        .route("/api/record/delete", post(record_delete_handler))
        .route("/api/record/create", post(record_create_handler))
        // Host-owned Hub team-bundle proxy (ISS-020): signs AT-TB-POP-1 and
        // streams raw archives without exposing bearer tokens or device keys.
        .route("/api/hub/team-bundle", post(hub_team_bundle_handler))
        // Session Inbox cross-sidecar delivery (PRD 0.2.18)
        .route("/api/inbox/deliver", post(inbox_deliver_handler))
        .route(
            "/api/inbox/start-session",
            post(inbox_start_session_handler),
        )
        // Session Event watch registration (PRD 0.2.37)
        .route("/api/session/watch", post(session_watch_handler))
        .route("/api/session/activity", post(session_activity_handler))
        .route(
            "/api/session/queued-messages",
            post(session_queued_work_handler),
        )
        .route(
            "/api/session/runtime-process",
            post(session_runtime_process_handler),
        )
        .route("/api/session/sync-config", post(session_sync_config_handler))
        // A desktop turn ended with a network error: may the Sidecar wait for
        // the network and continue it? Identity from the activity credential.
        .route(
            "/api/session/network-interrupted",
            post(session_network_interrupted_handler),
        )
        // Usage ledger (usage_ledger.rs). Identity comes
        // from the Session activity credential, never from the payload.
        .route(
            "/api/usage/turn",
            post(usage_turn_handler).layer(DefaultBodyLimit::max(64 * 1024)),
        )
        // Secret-bearing internal route. Identity is validated against the
        // live Session:Sidecar generation; responses are never cacheable.
        .route("/api/grok/bearer", post(grok_bearer_handler))
        .route(
            "/api/cliproxy/binding/acquire",
            post(cliproxy_acquire_handler).layer(DefaultBodyLimit::max(4096)),
        )
        .route(
            "/api/cliproxy/binding/check",
            post(cliproxy_check_handler).layer(DefaultBodyLimit::max(4096)),
        )
        .route(
            "/api/cliproxy/binding/release",
            post(cliproxy_release_handler).layer(DefaultBodyLimit::max(4096)),
        )
        // ISS-038 Wave 1B-2: desktop control companion activity & single-authority
        // emergency stop routes (guarded by `require_internal_cli_request`).
        .route(
            "/api/desktop-control/activity",
            post(desktop_control::desktop_control_activity_handler)
                .layer(DefaultBodyLimit::max(4096)),
        )
        .route(
            "/api/desktop-control/emergency-stop",
            post(desktop_control::desktop_control_emergency_stop_handler)
                .layer(DefaultBodyLimit::max(1024)),
        )
        .route(
            "/api/desktop-control/resume",
            post(desktop_control::desktop_control_resume_handler)
                .layer(DefaultBodyLimit::max(1024)),
        )
        .route(
            "/api/desktop-control/status",
            get(desktop_control::desktop_control_status_handler),
        )
        // ISS-042 Wave 2: Literature v2.0 internal keychain bridge (Sidecar -> Rust only,
        // guarded by `require_internal_cli_request` + `egress_restricted_response`).
        .route(
            "/api/internal/literature/secrets",
            get(literature::literature_internal_secrets_handler),
        )
        .route(
            "/api/internal/literature/secrets/status",
            get(literature::literature_secrets_status_handler),
        )
        .route(
            "/api/internal/literature/secrets/migrate",
            post(literature::literature_secrets_migrate_handler)
                .layer(DefaultBodyLimit::max(1024)),
        )
        // ISS-041 Wave 3A: Host-authoritative PeerReviewRun state machine &
        // `host-run` result Sink (guarded by `require_internal_cli_request` +
        // `egress_restricted_response`).
        .merge(peer_review::routes())
        // Bridge messages carry base64-encoded media attachments (images/files).
        // Default axum 2MB limit is too small — raise to 50MB for this API.
        .layer(DefaultBodyLimit::max(50 * 1024 * 1024))
        .layer(middleware::from_fn(require_internal_cli_request));

    // Command Detector processes run with a cleared environment (`task_trigger`)
    // and never receive `AGENTEAM_INTERNAL_CLI_TOKEN`. Instead, eligible runs
    // receive a one-run, auto-revoked `x-agenteam-source-grant` token scoped to
    // connected read-only brief providers, validated in `brief_sources_fetch_handler`.
    let detector_grant_routes = Router::new()
        .route("/api/brief-sources/fetch", post(brief_sources_fetch_handler))
        .layer(DefaultBodyLimit::max(64 * 1024))
        .layer(middleware::from_fn(require_egress_allowed));

    internal_routes.merge(detector_grant_routes)
}

/// Host-owned proxy for `agenteam hub team-bundle` (ISS-020).
/// Guarded by `require_internal_cli_request`; never exposes tokens or device keys.
async fn hub_team_bundle_handler(
    Json(req): Json<crate::hub_account::team_bundles::TeamBundleProxyRequest>,
) -> (StatusCode, Json<serde_json::Value>) {
    let (status, body) = crate::hub_account::team_bundles::execute(req).await;
    (status, Json(body))
}

/// Fan a disk-backed AppConfig invalidation out to every renderer window.
/// The payload intentionally contains no config fields because config.json may
/// contain credentials; renderers re-read the authorities after this signal.
async fn app_config_changed_handler() -> Json<serde_json::Value> {
    let Some(app_handle) = crate::logger::get_app_handle() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "App handle is not initialized",
        }));
    };
    match app_handle.emit("app:config-changed", ()) {
        Ok(()) => Json(serde_json::json!({ "ok": true })),
        Err(error) => {
            ulog_warn!("[management] Failed to emit app:config-changed: {}", error);
            Json(serde_json::json!({
                "ok": false,
                "error": error.to_string(),
            }))
        }
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionMetadataChangedRequest {
    agent_dir: Option<String>,
    session_id: Option<String>,
    title: Option<String>,
}

/// Fan a Session metadata write out to every renderer window. Unlike the
/// per-Session `/api/session/sync-config` push, this needs no live Sidecar:
/// the desktop sidebar re-reads sessions.json and refreshes employee labels
/// from the same authoritative invalidation used by the filesystem watcher.
async fn app_session_metadata_changed_handler(
    Json(request): Json<SessionMetadataChangedRequest>,
) -> Json<serde_json::Value> {
    let Some(app_handle) = crate::logger::get_app_handle() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "App handle is not initialized",
        }));
    };
    let mut payload = serde_json::Map::new();
    if let Some(agent_dir) = request.agent_dir.filter(|dir| !dir.trim().is_empty()) {
        payload.insert(
            "agentDirs".to_string(),
            serde_json::json!([agent_dir.trim()]),
        );
    }
    if let Some(session_id) = request.session_id.filter(|id| !id.trim().is_empty()) {
        payload.insert(
            "sessionId".to_string(),
            serde_json::Value::String(session_id.trim().to_string()),
        );
    }
    if let Some(title) = request.title.filter(|title| !title.trim().is_empty()) {
        payload.insert(
            "title".to_string(),
            serde_json::Value::String(title.trim().to_string()),
        );
    }
    match app_handle.emit(
        crate::session_metadata::SESSION_METADATA_CHANGED_EVENT,
        serde_json::Value::Object(payload),
    ) {
        Ok(()) => Json(serde_json::json!({ "ok": true })),
        Err(error) => {
            ulog_warn!(
                "[management] Failed to emit session:metadata-changed: {}",
                error
            );
            Json(serde_json::json!({
                "ok": false,
                "error": error.to_string(),
            }))
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExternalCliAdmitRequest {
    sidecar_id: String,
    token: String,
}

async fn external_cli_admit_handler(
    headers: HeaderMap,
    Json(request): Json<ExternalCliAdmitRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    if let Err(error) = validate_current_sidecar_request(&headers, &request.sidecar_id) {
        return no_store_json(error);
    }
    match crate::external_cli::authorize_external_token(&request.token) {
        Ok(admission) => no_store_json(serde_json::json!({
            "ok": true,
            "allowed": admission.allowed,
            "code": admission.code,
        })),
        Err(_) => no_store_json(serde_json::json!({
            "ok": false,
            "allowed": false,
            "code": "external_cli_policy_unavailable",
        })),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionTextPageRequest {
    session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    limit: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    before: Option<String>,
    #[serde(default)]
    projection: SessionReadProjection,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum SessionReadProjection {
    #[default]
    Text,
    Activity,
}

const SESSION_OWNER_READ_ATTEMPTS: u8 = 2;

#[derive(serde::Deserialize)]
struct SubscriptionQuotaReport {
    readings: Vec<crate::subscription_quota::QuotaReading>,
}

/// Session Sidecars report the quota windows a vendor event just told them
/// about; the app-level store keeps the newest reading per window.
async fn subscription_quota_report_handler(
    Json(report): Json<SubscriptionQuotaReport>,
) -> Json<serde_json::Value> {
    crate::subscription_quota::record_and_publish(report.readings);
    Json(serde_json::json!({"ok": true}))
}

async fn session_text_page_handler(
    Json(request): Json<SessionTextPageRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    let Some(manager) = get_sidecar_state() else {
        return no_store_json(serde_json::json!({
            "ok": false,
            "code": "session_owner_unavailable",
            "error": "Sidecar manager is not initialized",
        }));
    };
    if matches!(request.projection, SessionReadProjection::Activity) {
        let state = manager.lock().unwrap();
        if state
            .get_session_sidecar(&request.session_id)
            .is_some_and(|sidecar| sidecar.state == crate::sidecar::SidecarState::Starting)
        {
            return no_store_json(serde_json::json!({"ok":false,"code":"session_owner_starting"}));
        }
    }
    for attempt in 1..=SESSION_OWNER_READ_ATTEMPTS {
        // Re-resolve the owner for each attempt. A failed request may have
        // raced a generation replacement; retrying the captured URL would
        // only pin the stale owner for longer.
        let dispatch = match manager
            .lock()
            .unwrap()
            .acquire_session_dispatch(&request.session_id)
        {
            Ok(dispatch) => dispatch,
            Err(error) => {
                return no_store_json(serde_json::json!({
                    "ok": false,
                    "code": "session_owner_unavailable",
                    "error": error,
                }));
            }
        };
        let Some(dispatch) = dispatch else {
            return no_store_json(serde_json::json!({ "ok": true, "active": false }));
        };
        let generation = dispatch.generation();
        let url = match dispatch.url_for_path("/api/internal/session/text-page") {
            Ok(url) => url,
            Err(error) => {
                return no_store_json(serde_json::json!({
                    "ok": false,
                    "code": "session_owner_unavailable",
                    "error": error,
                }));
            }
        };
        let response = crate::local_http::json_client(std::time::Duration::from_secs(8))
            .post(url)
            .header(
                crate::external_cli::INTERNAL_TOKEN_HEADER,
                crate::external_cli::internal_token(),
            )
            .json(&request)
            .send()
            .await;
        match response {
            Ok(response) => {
                let status = response.status();
                let content_type = response
                    .headers()
                    .get(axum::http::header::CONTENT_TYPE)
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or("missing")
                    .to_string();
                let content_length = response.content_length();
                let body = response.bytes().await;
                if !status.is_success() {
                    if let Ok(body) = &body {
                        if let Some((code, error)) = session_owner_business_error(body) {
                            ulog_warn!(
                                "[session-text] owner business error session={} generation={} attempt={} status={} code={}",
                                request.session_id,
                                generation,
                                attempt,
                                status.as_u16(),
                                code
                            );
                            return no_store_json(serde_json::json!({
                                "ok": false,
                                "code": code,
                                "error": error,
                            }));
                        }
                    }
                    let error = format!("Session owner returned HTTP {}", status.as_u16());
                    ulog_warn!(
                        "[session-text] owner response failed session={} generation={} attempt={} status={} content_type={} content_length={:?}",
                        request.session_id,
                        generation,
                        attempt,
                        status.as_u16(),
                        content_type,
                        content_length
                    );
                    if attempt == 1 {
                        continue;
                    }
                    return no_store_json(serde_json::json!({
                        "ok": false,
                        "code": "session_owner_invalid_response",
                        "error": error,
                    }));
                }
                match body.map_err(|error| error.to_string()).and_then(|body| {
                    serde_json::from_slice::<serde_json::Value>(&body)
                        .map_err(|error| error.to_string())
                }) {
                    Ok(result) => {
                        return no_store_json(serde_json::json!({
                            "ok": true,
                            "active": true,
                            "result": result,
                        }));
                    }
                    Err(error) => {
                        ulog_warn!(
                            "[session-text] owner body invalid session={} generation={} attempt={} status={} content_type={} content_length={:?}: {}",
                            request.session_id,
                            generation,
                            attempt,
                            status.as_u16(),
                            content_type,
                            content_length,
                            error
                        );
                        if attempt == 1 {
                            continue;
                        }
                        return no_store_json(serde_json::json!({
                            "ok": false,
                            "code": "session_owner_invalid_response",
                            "error": error.to_string(),
                        }));
                    }
                }
            }
            Err(error) => {
                ulog_warn!(
                    "[session-text] owner unavailable session={} attempt={}: {}",
                    request.session_id,
                    attempt,
                    error
                );
                if attempt == 1 {
                    continue;
                }
                return no_store_json(serde_json::json!({
                    "ok": false,
                    "code": "session_owner_unavailable",
                    "error": error.to_string(),
                }));
            }
        }
    }
    unreachable!("session text owner retry loop always returns")
}

fn session_owner_business_error(body: &[u8]) -> Option<(String, String)> {
    let value = serde_json::from_slice::<serde_json::Value>(body).ok()?;
    if value.get("success")?.as_bool()? {
        return None;
    }
    let code = value.get("code")?.as_str()?.to_string();
    if !code.to_ascii_uppercase().starts_with("SESSION_") {
        return None;
    }
    let error = value
        .get("error")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("Session owner rejected the read request")
        .to_string();
    Some((code, error))
}

// ===== MCP connector credential vault (connector catalog C2) =====
// Only callers holding a live Sidecar credential capability (delivered on the
// Sidecar's stdin, never via env) may touch secrets; the internal CLI token is
// inherited by Agent child processes and is deliberately NOT accepted here.

#[derive(Deserialize)]
struct McpCredentialRequest {
    key: String,
    #[serde(default)]
    secrets: Option<serde_json::Map<String, serde_json::Value>>,
}

fn mcp_credential_capability_ok(headers: &HeaderMap) -> bool {
    headers
        .get(crate::mcp_credentials::CAPABILITY_HEADER)
        .and_then(|value| value.to_str().ok())
        .is_some_and(crate::mcp_credentials::is_valid_capability)
}

fn mcp_credential_response(
    result: Result<serde_json::Value, &'static str>,
) -> (StatusCode, HeaderMap, Json<serde_json::Value>) {
    let (status, body) = match result {
        Ok(body) => (StatusCode::OK, body),
        Err(code) => (
            if code == "vault_unavailable" {
                StatusCode::SERVICE_UNAVAILABLE
            } else {
                StatusCode::BAD_REQUEST
            },
            serde_json::json!({"ok": false, "code": code}),
        ),
    };
    let (headers, json) = no_store_json(body);
    (status, headers, json)
}

fn mcp_credential_forbidden() -> (StatusCode, HeaderMap, Json<serde_json::Value>) {
    let (headers, json) = no_store_json(serde_json::json!({"ok": false, "code": "forbidden"}));
    (StatusCode::FORBIDDEN, headers, json)
}

async fn run_mcp_credential_op<F>(op: F) -> Result<serde_json::Value, &'static str>
where
    F: FnOnce() -> Result<serde_json::Value, &'static str> + Send + 'static,
{
    // Keychain calls may block on an OS prompt; keep them off the async workers.
    tokio::task::spawn_blocking(op)
        .await
        .unwrap_or(Err("vault_unavailable"))
}

/// Industry Brief credentialed-source proxy. Authorized only by a live
/// per-Detector-run grant (see `crate::brief_sources`), never by the CLI token.
async fn brief_sources_fetch_handler(
    headers: HeaderMap,
    Json(request): Json<crate::brief_sources::FetchRequest>,
) -> (StatusCode, HeaderMap, Json<serde_json::Value>) {
    let token = headers
        .get(crate::brief_sources::GRANT_HEADER)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let (status, body) = match crate::brief_sources::proxy_fetch(&token, request).await {
        Ok(body) => (StatusCode::OK, body),
        Err("forbidden") => (StatusCode::FORBIDDEN, serde_json::json!({"ok": false, "code": "forbidden"})),
        Err(code) => (StatusCode::OK, serde_json::json!({"ok": false, "code": code})),
    };
    let (headers, json) = no_store_json(body);
    (status, headers, json)
}

async fn mcp_credentials_get_handler(
    headers: HeaderMap,
    Json(request): Json<McpCredentialRequest>,
) -> (StatusCode, HeaderMap, Json<serde_json::Value>) {
    if !mcp_credential_capability_ok(&headers) {
        return mcp_credential_forbidden();
    }
    mcp_credential_response(
        run_mcp_credential_op(move || {
            crate::mcp_credentials::get(&request.key)
                .map(|secrets| serde_json::json!({"ok": true, "secrets": secrets}))
        })
        .await,
    )
}

async fn mcp_credentials_put_handler(
    headers: HeaderMap,
    Json(request): Json<McpCredentialRequest>,
) -> (StatusCode, HeaderMap, Json<serde_json::Value>) {
    if !mcp_credential_capability_ok(&headers) {
        return mcp_credential_forbidden();
    }
    let Some(secrets) = request.secrets else {
        return mcp_credential_response(Err("invalid_secret"));
    };
    mcp_credential_response(
        run_mcp_credential_op(move || {
            crate::mcp_credentials::put(&request.key, &secrets).map(|()| serde_json::json!({"ok": true}))
        })
        .await,
    )
}

async fn mcp_credentials_delete_handler(
    headers: HeaderMap,
    Json(request): Json<McpCredentialRequest>,
) -> (StatusCode, HeaderMap, Json<serde_json::Value>) {
    if !mcp_credential_capability_ok(&headers) {
        return mcp_credential_forbidden();
    }
    mcp_credential_response(
        run_mcp_credential_op(move || {
            crate::mcp_credentials::delete(&request.key).map(|()| serde_json::json!({"ok": true}))
        })
        .await,
    )
}

fn no_store_json(value: serde_json::Value) -> (HeaderMap, Json<serde_json::Value>) {
    let mut headers = HeaderMap::new();
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    (headers, Json(value))
}

pub(crate) fn validate_current_sidecar_request(
    headers: &HeaderMap,
    sidecar_id: &str,
) -> Result<(), serde_json::Value> {
    let generation = request_sidecar_generation(headers).map_err(|Json(value)| value)?;
    let Some(sidecars) = get_sidecar_state() else {
        return Err(serde_json::json!({
            "ok": false,
            "code": "management_unavailable",
            "error": "Sidecar manager is not initialized",
        }));
    };
    let is_current = sidecars
        .lock()
        .map(|manager| manager.is_live_process(sidecar_id, generation))
        .map_err(|error| {
            serde_json::json!({
                "ok": false,
                "code": "management_unavailable",
                "error": format!("Sidecar lock poisoned: {error}"),
            })
        })?;
    if !is_current {
        return Err(serde_json::json!({
            "ok": false,
            "code": "stale_sidecar",
            "error": "Sidecar identity is no longer current",
        }));
    }
    Ok(())
}

fn is_executable_identity(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn is_launch_error_code(value: &str) -> bool {
    matches!(value, "EPERM" | "EACCES" | "ENOEXEC")
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SdkChildAdmissionRequest {
    sidecar_id: String,
    executable_identity: String,
}

async fn sdk_child_admit_handler(
    headers: HeaderMap,
    Json(req): Json<SdkChildAdmissionRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    let sidecar_id = req.sidecar_id.trim();
    let executable_identity = req.executable_identity.trim();
    if sidecar_id.is_empty() || !is_executable_identity(executable_identity) {
        return no_store_json(serde_json::json!({
            "ok": false,
            "code": "invalid_request",
            "error": "sidecarId and a 64-character executableIdentity are required",
        }));
    }
    if let Err(value) = validate_current_sidecar_request(&headers, sidecar_id) {
        return no_store_json(value);
    }

    let admission = crate::runtime_launch_guard::admit_sdk_child(executable_identity);
    if !admission.admitted {
        ulog_warn!(
            "[runtime-launch-guard] SDK child admission denied identity={} retry_after_ms={}",
            &executable_identity[..8],
            admission.retry_after_ms,
        );
    }
    no_store_json(serde_json::json!({
        "ok": true,
        "admitted": admission.admitted,
        "errorCode": admission.error_code,
        "retryAfterMs": admission.retry_after_ms,
        "admissionEpoch": admission.admission_epoch,
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SdkChildSettlementRequest {
    sidecar_id: String,
    executable_identity: String,
    admission_epoch: u64,
    outcome: String,
    error_code: Option<String>,
}

async fn sdk_child_settle_handler(
    headers: HeaderMap,
    Json(req): Json<SdkChildSettlementRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    let sidecar_id = req.sidecar_id.trim();
    let executable_identity = req.executable_identity.trim();
    if sidecar_id.is_empty()
        || req.admission_epoch == 0
        || !is_executable_identity(executable_identity)
    {
        return no_store_json(serde_json::json!({
            "ok": false,
            "code": "invalid_request",
            "error": "sidecarId, admissionEpoch, and a 64-character executableIdentity are required",
        }));
    }
    if let Err(value) = validate_current_sidecar_request(&headers, sidecar_id) {
        return no_store_json(value);
    }

    let outcome = match req.outcome.as_str() {
        "ready" => crate::runtime_launch_guard::LaunchOutcome::Ready,
        "spawn_denied" => crate::runtime_launch_guard::LaunchOutcome::SpawnDenied,
        "released" => crate::runtime_launch_guard::LaunchOutcome::Released,
        _ => {
            return no_store_json(serde_json::json!({
                "ok": false,
                "code": "invalid_request",
                "error": "outcome must be ready, spawn_denied, or released",
            }));
        }
    };
    let error_code = req.error_code.as_deref();
    if outcome == crate::runtime_launch_guard::LaunchOutcome::SpawnDenied
        && !error_code.is_some_and(is_launch_error_code)
    {
        return no_store_json(serde_json::json!({
            "ok": false,
            "code": "invalid_request",
            "error": "spawn_denied requires EPERM, EACCES, or ENOEXEC",
        }));
    }

    crate::runtime_launch_guard::settle_sdk_child(
        executable_identity,
        req.admission_epoch,
        outcome,
        error_code,
    );
    if outcome == crate::runtime_launch_guard::LaunchOutcome::SpawnDenied {
        ulog_warn!(
            "[runtime-launch-guard] SDK child execution denied identity={} code={}",
            &executable_identity[..8],
            error_code.unwrap_or("unknown"),
        );
    }
    no_store_json(serde_json::json!({ "ok": true }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct McpStartupAcquireRequest {
    sidecar_id: String,
    request_id: String,
    executable_identity: String,
    runtime_generation: u64,
    config_generation: u64,
    priority: String,
}

fn valid_mcp_request_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn sidecar_is_live(sidecar_id: &str, generation: u64) -> bool {
    get_sidecar_state()
        .and_then(|sidecars| sidecars.lock().ok())
        .is_some_and(|manager| manager.is_live_process(sidecar_id, generation))
}

/// Charge network request bytes before JSON extraction and retain the lease
/// until the response body is consumed or dropped. This shares the connector's
/// App budget; small requests reserve their actual size, never the object limit.
async fn agent_network_body_budget(request: Request, next: Next) -> Response {
    use futures_util::StreamExt;
    use tauri::Manager;
    let failure = |code: &str| {
        no_store_json(serde_json::json!({"ok":false,"error":{"code":code}})).into_response()
    };
    let Some(app) = crate::logger::get_app_handle() else {
        return failure("CONNECTOR_UNAVAILABLE");
    };
    let Some(owner) = app.try_state::<crate::agent_network::actor::ManagedAgentNetwork>() else {
        return failure("CONNECTOR_UNAVAILABLE");
    };
    let memory = owner.memory_budget();
    let Ok(mut allocation) = memory.reserve(0) else {
        return failure("CONNECTOR_CAPACITY");
    };
    let (parts, body) = request.into_parts();
    let mut stream = body.into_data_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let Ok(chunk) = chunk else {
            return failure("PROTOCOL_INVALID");
        };
        let Some(size) = bytes.len().checked_add(chunk.len()) else {
            return failure("MESSAGE_TOO_LARGE");
        };
        if size > agenteam_agent_network_protocol::budget("objectBytes") {
            return failure("MESSAGE_TOO_LARGE");
        }
        if allocation.resize(size.saturating_mul(2)).is_err()
            || bytes.try_reserve_exact(chunk.len()).is_err()
        {
            return failure("CONNECTOR_CAPACITY");
        }
        bytes.extend_from_slice(&chunk);
    }
    let response = next
        .run(Request::from_parts(parts, axum::body::Body::from(bytes)))
        .await;
    let (parts, body) = response.into_parts();
    // Json has serialized the response at this point. Account its exact bound
    // while it is handed back to the authenticated local caller.
    if let Some(size) = axum::body::HttpBody::size_hint(&body).exact() {
        if allocation
            .resize((size as usize).saturating_mul(2))
            .is_err()
        {
            return failure("CONNECTOR_CAPACITY");
        }
    }
    let stream = futures_util::stream::unfold(
        (body.into_data_stream(), allocation),
        |(mut stream, allocation)| async move {
            stream
                .next()
                .await
                .map(|chunk| (chunk, (stream, allocation)))
        },
    );
    Response::from_parts(parts, axum::body::Body::from_stream(stream))
}

async fn agent_network_invoke_handler(
    headers: HeaderMap,
    Json(request): Json<crate::agent_network::source::InvokeRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    use tauri::Manager;
    let queued_at = std::time::Instant::now();
    let request_id = request.request.request_id.clone();
    let method = request.request.method();
    let generation = match request_sidecar_generation(&headers) {
        Ok(value) => value,
        Err(Json(value)) => return no_store_json(value),
    };
    let failure = |error: crate::agent_network::NetworkError| {
        no_store_json(serde_json::json!({"ok":false,"error":error}))
    };
    let Some(manager) = get_sidecar_state() else {
        return failure(crate::agent_network::NetworkError::new(
            "SOURCE_OWNER_UNAVAILABLE",
        ));
    };
    let Some(app) = crate::logger::get_app_handle() else {
        return failure(crate::agent_network::NetworkError::new(
            "CONNECTOR_UNAVAILABLE",
        ));
    };
    let Some(owner) = app.try_state::<crate::agent_network::actor::ManagedAgentNetwork>() else {
        return failure(crate::agent_network::NetworkError::new(
            "CONNECTOR_UNAVAILABLE",
        ));
    };
    match crate::agent_network::source::invoke(&owner, manager, generation, request, queued_at)
        .await
    {
        Ok(result) => no_store_json(
            serde_json::json!({"ok":true,"outcome":result.outcome,"identity":result.identity}),
        ),
        Err(error) => {
            ulog_warn!(
                "[agent-network] stage=source-invoke requestId={} method={} code={}",
                request_id,
                method,
                error.code
            );
            failure(error)
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NetworkDiscoveryRequest {
    sidecar_id: String,
    #[serde(default)]
    local_only: bool,
}
async fn agent_network_discovery_handler(
    headers: HeaderMap,
    Json(request): Json<NetworkDiscoveryRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    use tauri::Manager;
    let generation = match request_sidecar_generation(&headers) {
        Ok(generation) => generation,
        Err(Json(value)) => return no_store_json(value),
    };
    let failure = |code| no_store_json(serde_json::json!({"ok":false,"error":{"code":code}}));
    if !sidecar_is_live(&request.sidecar_id, generation) {
        return failure("SOURCE_GENERATION_CHANGED");
    }
    let Some(app) = crate::logger::get_app_handle() else {
        return failure("CONNECTOR_UNAVAILABLE");
    };
    let Some(owner) = app.try_state::<crate::agent_network::actor::ManagedAgentNetwork>() else {
        return failure("CONNECTOR_UNAVAILABLE");
    };
    let result = crate::agent_network::discovery::remote(&owner, request.local_only).await;
    if !sidecar_is_live(&request.sidecar_id, generation) {
        return failure("SOURCE_GENERATION_CHANGED");
    }
    match result {
        Ok(data) => no_store_json(serde_json::json!({"ok":true,"data":data})),
        Err(error) => no_store_json(serde_json::json!({"ok":false,"error":error})),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NetworkDiagnoseRequest {
    sidecar_id: String,
    network: Option<String>,
    cursor: Option<String>,
    limit: usize,
}
fn network_diagnostic_device(device: &serde_json::Value) -> serde_json::Value {
    serde_json::json!({
        "deviceId": device["deviceId"],
        "deviceName": device["name"],
        "platform": device["platform"],
        "appVersion": device["appVersion"],
        "connectionState": device["connectionState"],
    })
}

async fn agent_network_diagnose_handler(
    headers: HeaderMap,
    Json(request): Json<NetworkDiagnoseRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    use crate::agent_network::commands::MetadataRequest;
    use tauri::Manager;
    let generation = match request_sidecar_generation(&headers) {
        Ok(value) => value,
        Err(Json(value)) => return no_store_json(value),
    };
    let failure = |code| no_store_json(serde_json::json!({"ok":false,"error":{"code":code}}));
    if !sidecar_is_live(&request.sidecar_id, generation) {
        return failure("SOURCE_GENERATION_CHANGED");
    }
    if request.limit == 0 || request.limit > 100 {
        return failure("NETWORK_ARGUMENT_INVALID");
    }
    let Some(app) = crate::logger::get_app_handle() else {
        return failure("CONNECTOR_UNAVAILABLE");
    };
    let Some(owner) = app.try_state::<crate::agent_network::actor::ManagedAgentNetwork>() else {
        return failure("CONNECTOR_UNAVAILABLE");
    };
    use futures_util::{stream::FuturesUnordered, StreamExt};
    let mut views = owner.view().connections;
    if let Some(filter) = &request.network {
        views.retain(|v| {
            v.id == *filter || v.name == *filter || v.snapshot.network_id.as_deref() == Some(filter)
        });
        if views.len() != 1 {
            return failure("NETWORK_SCOPE_MISMATCH");
        }
    } else if request.cursor.is_some() {
        return failure("NETWORK_ARGUMENT_INVALID");
    }
    let mut reads = FuturesUnordered::new();
    for view in views {
        let connection = owner.connection(&view.id);
        let cursor = request.cursor.clone();
        let limit = request.limit;
        reads.push(async move{
            let data=match connection{
                Ok(connection)=>{
                    let (network,devices)=tokio::join!(connection.request(MetadataRequest::Network),connection.request(MetadataRequest::Devices{cursor,limit}));
                    match (network,devices){
                        (Ok(network),Ok(devices))=>{let items:Vec<_>=devices["items"].as_array().into_iter().flatten().map(network_diagnostic_device).collect();
                            serde_json::json!({"protocol":network["protocol"],"capabilities":network["capabilities"],"devices":items,"nextCursor":devices["nextCursor"],"complete":devices["complete"]})},
                        _=>serde_json::json!({"complete":false,"error":{"code":"NETWORK_DIAGNOSTIC_UNAVAILABLE"}}),
                    }
                },Err(error)=>serde_json::json!({"complete":false,"error":error}),
            };
            serde_json::json!({"connectionId":view.id,"networkName":view.name,"state":view.snapshot.state,"data":data})
        });
    }
    let mut networks = Vec::new();
    while let Some(value) = reads.next().await {
        networks.push(value);
    }
    if !sidecar_is_live(&request.sidecar_id, generation) {
        return failure("SOURCE_GENERATION_CHANGED");
    }
    no_store_json(
        serde_json::json!({"ok":true,"data":{"complete":networks.iter().all(|v|v["data"]["complete"]==true),"networks":networks}}),
    )
}

async fn agent_network_watches_handler(
    headers: HeaderMap,
    Json(request): Json<crate::agent_network::source::WatchesRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    use tauri::Manager;
    let generation = match request_sidecar_generation(&headers) {
        Ok(value) => value,
        Err(Json(value)) => return no_store_json(value),
    };
    let failure = |error: crate::agent_network::NetworkError| {
        no_store_json(serde_json::json!({"ok":false,"error":error}))
    };
    let Some(manager) = get_sidecar_state() else {
        return failure(crate::agent_network::NetworkError::new(
            "SOURCE_OWNER_UNAVAILABLE",
        ));
    };
    let Some(app) = crate::logger::get_app_handle() else {
        return failure(crate::agent_network::NetworkError::new(
            "CONNECTOR_UNAVAILABLE",
        ));
    };
    let Some(owner) = app.try_state::<crate::agent_network::actor::ManagedAgentNetwork>() else {
        return failure(crate::agent_network::NetworkError::new(
            "CONNECTOR_UNAVAILABLE",
        ));
    };
    match crate::agent_network::source::watches(&owner, manager, generation, request).await {
        Ok(result) => no_store_json(serde_json::json!({"ok":true,"result":result})),
        Err(error) => failure(error),
    }
}

async fn agent_network_return_handler(
    headers: HeaderMap,
    Json(request): Json<crate::agent_network::returns::CallbackRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    use tauri::Manager;
    let generation = match request_sidecar_generation(&headers) {
        Ok(value) => value,
        Err(Json(value)) => return no_store_json(value),
    };
    let failure = |error: crate::agent_network::NetworkError| {
        no_store_json(serde_json::json!({"ok":false,"error":error}))
    };
    let Some(manager) = get_sidecar_state() else {
        return failure(crate::agent_network::NetworkError::new(
            "SOURCE_OWNER_UNAVAILABLE",
        ));
    };
    let Some(app) = crate::logger::get_app_handle() else {
        return failure(crate::agent_network::NetworkError::new(
            "CONNECTOR_UNAVAILABLE",
        ));
    };
    let Some(owner) = app.try_state::<crate::agent_network::actor::ManagedAgentNetwork>() else {
        return failure(crate::agent_network::NetworkError::new(
            "CONNECTOR_UNAVAILABLE",
        ));
    };
    match crate::agent_network::source::return_event(&owner, manager, generation, request).await {
        Ok(settlement) => no_store_json(serde_json::json!({"ok":true,"settlement":settlement})),
        Err(error) => failure(error),
    }
}

async fn mcp_startup_acquire_handler(
    headers: HeaderMap,
    Json(req): Json<McpStartupAcquireRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    let sidecar_id = req.sidecar_id.trim();
    let request_id = req.request_id.trim();
    let executable_identity = req.executable_identity.trim();
    let source_generation = match request_sidecar_generation(&headers) {
        Ok(generation) => generation,
        Err(Json(value)) => return no_store_json(value),
    };
    if sidecar_id.is_empty()
        || !valid_mcp_request_id(request_id)
        || !is_executable_identity(executable_identity)
        || req.runtime_generation == 0
        || req.config_generation == 0
    {
        return no_store_json(serde_json::json!({
            "ok": false,
            "code": "invalid_request",
            "error": "A valid MCP startup identity and generations are required",
        }));
    }
    if let Err(value) = validate_current_sidecar_request(&headers, sidecar_id) {
        return no_store_json(value);
    }
    let priority = match req.priority.as_str() {
        "interactive" => crate::mcp_startup_admission::AdmissionPriority::Interactive,
        "background" => crate::mcp_startup_admission::AdmissionPriority::Background,
        _ => {
            return no_store_json(serde_json::json!({
                "ok": false,
                "code": "invalid_request",
                "error": "priority must be interactive or background",
            }));
        }
    };
    let request = crate::mcp_startup_admission::McpStartupRequest {
        request_id: request_id.to_string(),
        executable_identity: executable_identity.to_string(),
        sidecar_id: sidecar_id.to_string(),
        sidecar_generation: source_generation,
        runtime_generation: req.runtime_generation,
        config_generation: req.config_generation,
    };
    let admission =
        crate::mcp_startup_admission::request_mcp_startup(request, priority, sidecar_is_live);
    no_store_json(serde_json::json!({
        "ok": true,
        "admitted": admission.admitted,
        "leaseEpoch": admission.lease_epoch,
        "queuePosition": admission.queue_position,
        "retryAfterMs": admission.retry_after_ms,
        "errorCode": admission.error_code,
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct McpStartupSettleRequest {
    sidecar_id: String,
    request_id: String,
    executable_identity: String,
    runtime_generation: u64,
    config_generation: u64,
    lease_epoch: u64,
    outcome: String,
    error_code: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct McpStartupCancelRequest {
    sidecar_id: String,
    request_id: String,
    executable_identity: String,
    runtime_generation: u64,
    config_generation: u64,
}

async fn mcp_startup_cancel_handler(
    headers: HeaderMap,
    Json(req): Json<McpStartupCancelRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    let sidecar_id = req.sidecar_id.trim();
    let request_id = req.request_id.trim();
    let executable_identity = req.executable_identity.trim();
    let source_generation = match request_sidecar_generation(&headers) {
        Ok(generation) => generation,
        Err(Json(value)) => return no_store_json(value),
    };
    if sidecar_id.is_empty()
        || !valid_mcp_request_id(request_id)
        || !is_executable_identity(executable_identity)
        || req.runtime_generation == 0
        || req.config_generation == 0
    {
        return no_store_json(serde_json::json!({
            "ok": false,
            "code": "invalid_request",
            "error": "A valid MCP startup demand identity is required",
        }));
    }
    if let Err(value) = validate_current_sidecar_request(&headers, sidecar_id) {
        return no_store_json(value);
    }
    let request = crate::mcp_startup_admission::McpStartupRequest {
        request_id: request_id.to_string(),
        executable_identity: executable_identity.to_string(),
        sidecar_id: sidecar_id.to_string(),
        sidecar_generation: source_generation,
        runtime_generation: req.runtime_generation,
        config_generation: req.config_generation,
    };
    let cancelled = crate::mcp_startup_admission::cancel_mcp_startup(&request, sidecar_is_live);
    no_store_json(serde_json::json!({ "ok": true, "cancelled": cancelled }))
}

async fn mcp_startup_settle_handler(
    headers: HeaderMap,
    Json(req): Json<McpStartupSettleRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    let sidecar_id = req.sidecar_id.trim();
    let request_id = req.request_id.trim();
    let executable_identity = req.executable_identity.trim();
    let source_generation = match request_sidecar_generation(&headers) {
        Ok(generation) => generation,
        Err(Json(value)) => return no_store_json(value),
    };
    if sidecar_id.is_empty()
        || !valid_mcp_request_id(request_id)
        || !is_executable_identity(executable_identity)
        || req.runtime_generation == 0
        || req.config_generation == 0
        || req.lease_epoch == 0
    {
        return no_store_json(serde_json::json!({
            "ok": false,
            "code": "invalid_request",
            "error": "A valid MCP startup lease identity is required",
        }));
    }
    if let Err(value) = validate_current_sidecar_request(&headers, sidecar_id) {
        return no_store_json(value);
    }
    let error_code = req.error_code.as_deref();
    let outcome = match req.outcome.as_str() {
        "ready" => crate::runtime_launch_guard::LaunchOutcome::Ready,
        "spawn_denied" if error_code.is_some_and(is_launch_error_code) => {
            crate::runtime_launch_guard::LaunchOutcome::SpawnDenied
        }
        "released" | "failed" => crate::runtime_launch_guard::LaunchOutcome::Released,
        _ => {
            return no_store_json(serde_json::json!({
                "ok": false,
                "code": "invalid_request",
                "error": "outcome must be ready, failed, released, or deterministic spawn_denied",
            }));
        }
    };
    let request = crate::mcp_startup_admission::McpStartupRequest {
        request_id: request_id.to_string(),
        executable_identity: executable_identity.to_string(),
        sidecar_id: sidecar_id.to_string(),
        sidecar_generation: source_generation,
        runtime_generation: req.runtime_generation,
        config_generation: req.config_generation,
    };
    let settled = crate::mcp_startup_admission::settle_mcp_startup(
        &request,
        req.lease_epoch,
        outcome,
        error_code,
        sidecar_is_live,
    );
    no_store_json(serde_json::json!({ "ok": true, "settled": settled }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowserCapabilityAcquireRequest {
    sidecar_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowserSessionAdoptRequest {
    sidecar_id: String,
    product_session_id: String,
}

fn valid_browser_product_session_id(value: &str) -> bool {
    (1..=99).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        && !value.starts_with("pending-")
}

async fn browser_session_adopt_handler(
    headers: HeaderMap,
    Json(req): Json<BrowserSessionAdoptRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    let sidecar_id = req.sidecar_id.trim();
    let product_session_id = req.product_session_id.trim();
    if sidecar_id.is_empty() || !valid_browser_product_session_id(product_session_id) {
        return no_store_json(serde_json::json!({
            "ok": false,
            "code": "invalid_request",
            "error": "A canonical Product Session ID is required",
        }));
    }
    let source_generation = match request_sidecar_generation(&headers) {
        Ok(generation) => generation,
        Err(Json(value)) => return no_store_json(value),
    };
    if let Err(value) = validate_current_sidecar_request(&headers, sidecar_id) {
        return no_store_json(value);
    }
    let Some(sidecars) = get_sidecar_state() else {
        return no_store_json(serde_json::json!({
            "ok": false,
            "code": "management_unavailable",
            "error": "Sidecar manager is not initialized",
        }));
    };
    let current_session_id = sidecars.lock().ok().and_then(|manager| {
        manager.validate_browser_product_session_projection(
            sidecar_id,
            source_generation,
            product_session_id,
        )
    });
    let Some(current_session_id) = current_session_id else {
        return no_store_json(serde_json::json!({
            "ok": false,
            "code": "browser_source_invalid",
            "error": "The Browser execution identity is not owned by this Session Sidecar",
        }));
    };
    let adopted = crate::browser_runtime_authority::project_browser_product_session(
        sidecar_id,
        source_generation,
        &current_session_id,
        product_session_id,
    );
    no_store_json(serde_json::json!({ "ok": adopted, "adopted": adopted }))
}

async fn browser_capability_acquire_handler(
    headers: HeaderMap,
    Json(req): Json<BrowserCapabilityAcquireRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    let sidecar_id = req.sidecar_id.trim();
    if sidecar_id.is_empty() {
        return no_store_json(serde_json::json!({
            "ok": false,
            "code": "invalid_request",
            "error": "sidecarId is required",
        }));
    }
    let source_generation = match request_sidecar_generation(&headers) {
        Ok(generation) => generation,
        Err(Json(value)) => return no_store_json(value),
    };
    if let Err(value) = validate_current_sidecar_request(&headers, sidecar_id) {
        return no_store_json(value);
    }

    let Some(sidecars) = get_sidecar_state() else {
        return no_store_json(serde_json::json!({
            "ok": false,
            "code": "management_unavailable",
            "error": "Sidecar manager is not initialized",
        }));
    };
    let resolved = sidecars
        .lock()
        .map_err(|error| error.to_string())
        .ok()
        .and_then(|mut manager| {
            let source =
                manager.resolve_browser_capability_source(sidecar_id, source_generation)?;
            let host = manager.global_process_binding()?;
            Some((source, host))
        });
    let Some((source, host_binding)) = resolved else {
        return no_store_json(serde_json::json!({
            "ok": false,
            "code": "browser_source_invalid",
            "error": "The requesting Session Sidecar no longer owns a browser capability source",
        }));
    };
    let (host_port, host_generation) = host_binding;

    let token = crate::browser_runtime_authority::issue_browser_capability(
        crate::browser_runtime_authority::BrowserCapabilityBinding {
            product_session_id: source.product_session_id,
            workspace_path: source.workspace_path.to_string_lossy().into_owned(),
            source_sidecar_id: sidecar_id.to_string(),
            source_generation,
            host_generation,
        },
    );
    no_store_json(serde_json::json!({
        "ok": true,
        "url": format!("http://127.0.0.1:{host_port}/mcp/playwright"),
        "token": token,
        "hostGeneration": host_generation,
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowserCapabilityVerifyRequest {
    sidecar_id: String,
    token: String,
}

fn verify_global_browser_capability(
    headers: &HeaderMap,
    sidecar_id: &str,
    token: &str,
) -> Result<crate::browser_runtime_authority::BrowserCapabilityBinding, serde_json::Value> {
    if sidecar_id != crate::sidecar::GLOBAL_SIDECAR_ID || token.is_empty() {
        return Err(serde_json::json!({
            "ok": false,
            "code": "invalid_request",
            "error": "Current Global Sidecar identity and token are required",
        }));
    }
    let host_generation = request_sidecar_generation(headers).map_err(|Json(value)| value)?;
    validate_current_sidecar_request(headers, sidecar_id)?;
    let Some(sidecars) = get_sidecar_state() else {
        return Err(serde_json::json!({
            "ok": false,
            "code": "management_unavailable",
            "error": "Sidecar manager is not initialized",
        }));
    };
    crate::browser_runtime_authority::verify_browser_capability(
        token,
        host_generation,
        |source_sidecar_id, source_generation| {
            sidecars
                .lock()
                .ok()
                .and_then(|manager| {
                    manager.resolve_browser_capability_source(source_sidecar_id, source_generation)
                })
                .map(|source| {
                    (
                        source.product_session_id,
                        source.workspace_path.to_string_lossy().into_owned(),
                    )
                })
        },
    )
    .ok_or_else(|| {
        serde_json::json!({
            "ok": false,
            "code": "browser_capability_invalid",
            "error": "Browser capability is expired or no longer current",
        })
    })
}

async fn browser_capability_verify_handler(
    headers: HeaderMap,
    Json(req): Json<BrowserCapabilityVerifyRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    let sidecar_id = req.sidecar_id.trim();
    let token = req.token.trim();
    let binding = match verify_global_browser_capability(&headers, sidecar_id, token) {
        Ok(binding) => binding,
        Err(value) => return no_store_json(value),
    };

    no_store_json(serde_json::json!({
        "ok": true,
        "productSessionId": binding.product_session_id,
        "workspacePath": binding.workspace_path,
        "hostGeneration": binding.host_generation,
    }))
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowserIdentityReadRequest {
    sidecar_id: String,
}

fn validate_global_browser_owner(
    headers: &HeaderMap,
    sidecar_id: &str,
) -> Result<(), serde_json::Value> {
    if sidecar_id.trim() != crate::sidecar::GLOBAL_SIDECAR_ID {
        return Err(serde_json::json!({
            "ok": false,
            "code": "invalid_request",
            "error": "Current Global Sidecar identity is required",
        }));
    }
    validate_current_sidecar_request(headers, sidecar_id)
}

async fn browser_resource_resolve_handler(
    headers: HeaderMap,
    Json(req): Json<BrowserIdentityReadRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    if let Err(value) = validate_global_browser_owner(&headers, req.sidecar_id.trim()) {
        return no_store_json(value);
    }
    match crate::browser_resource::resolve_browser_resource() {
        Ok(resolution) => no_store_json(serde_json::json!({
            "ok": true,
            "executablePath": resolution.executable_path,
            "revision": resolution.revision,
        })),
        Err(status) => no_store_json(serde_json::json!({
            "ok": false,
            "code": status.error_code.clone().unwrap_or_else(|| {
                if status.state == "never_installed" {
                    "BROWSER_RESOURCE_NOT_INSTALLED".to_string()
                } else if status.state == "unsupported" {
                    "BROWSER_RESOURCE_UNSUPPORTED".to_string()
                } else {
                    "BROWSER_RESOURCE_NOT_READY".to_string()
                }
            }),
            "error": "Browser resources are not ready",
            "state": status.state,
            "retryAfterMs": 250,
        })),
    }
}

async fn browser_identity_read_handler(
    headers: HeaderMap,
    Json(req): Json<BrowserIdentityReadRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    if let Err(value) = validate_global_browser_owner(&headers, req.sidecar_id.trim()) {
        return no_store_json(value);
    }
    match crate::browser_identity_store::read_identity() {
        Ok(snapshot) => no_store_json(serde_json::json!({
            "ok": true,
            "revision": snapshot.revision,
            "state": snapshot.state,
            "recovery": snapshot.recovery,
        })),
        Err(error) => no_store_json(serde_json::json!({
            "ok": false,
            "code": "browser_identity_unavailable",
            "error": error,
        })),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowserIdentityCheckpointRequest {
    sidecar_id: String,
    product_session_id: String,
    base_revision: u64,
    base_state: serde_json::Value,
    observed_base_state: serde_json::Value,
    state: serde_json::Value,
}

async fn browser_identity_checkpoint_handler(
    headers: HeaderMap,
    Json(req): Json<BrowserIdentityCheckpointRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    if let Err(value) = validate_global_browser_owner(&headers, req.sidecar_id.trim()) {
        return no_store_json(value);
    }
    if req.product_session_id.trim().is_empty() {
        return no_store_json(serde_json::json!({
            "ok": false,
            "code": "invalid_request",
            "error": "productSessionId is required",
        }));
    }
    match crate::browser_identity_store::checkpoint_identity(
        req.base_revision,
        &req.base_state,
        &req.observed_base_state,
        &req.state,
    ) {
        Ok(checkpoint) => no_store_json(serde_json::json!({
            "ok": true,
            "revision": checkpoint.revision,
            "state": checkpoint.state,
            "conflictCount": checkpoint.conflict_count,
        })),
        Err(error) => no_store_json(serde_json::json!({
            "ok": false,
            "code": "browser_identity_checkpoint_failed",
            "error": error,
        })),
    }
}

fn cliproxy_identity(headers: &HeaderMap, sidecar_id: &str) -> Result<u64, serde_json::Value> {
    validate_current_sidecar_request(headers, sidecar_id)?;
    request_sidecar_generation(headers).map_err(|Json(value)| value)
}

async fn cliproxy_acquire_handler(
    headers: HeaderMap,
    Json(request): Json<crate::cliproxy::types::BindingRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    let generation = match cliproxy_identity(&headers, &request.sidecar_id) {
        Ok(generation) => generation,
        Err(error) => return no_store_json(error),
    };
    let sidecar_id = request.sidecar_id.clone();
    let operation_id = request.operation_id.clone();
    match crate::cliproxy::acquire_binding(request, generation).await {
        Ok(binding) => {
            // The process may die during component startup. Settle the exact
            // acquire before returning; a later same-ID Sidecar cannot adopt it.
            if let Err(error) = validate_current_sidecar_request(&headers, &sidecar_id) {
                let _ = crate::cliproxy::release_binding(
                    crate::cliproxy::types::LeaseRequest {
                        sidecar_id,
                        operation_id,
                        lease_id: Some(binding.lease_id),
                        terminal: None,
                    },
                    generation,
                )
                .await;
                return no_store_json(error);
            }
            no_store_json(serde_json::json!({ "ok": true, "binding": binding }))
        }
        Err(error) => no_store_json(
            serde_json::json!({ "ok": false, "code": error.code, "error": error.message }),
        ),
    }
}
async fn cliproxy_check_handler(
    headers: HeaderMap,
    Json(request): Json<crate::cliproxy::types::LeaseRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    let generation = match cliproxy_identity(&headers, &request.sidecar_id) {
        Ok(generation) => generation,
        Err(error) => return no_store_json(error),
    };
    cliproxy_result(crate::cliproxy::check_binding(request, generation).await)
}
async fn cliproxy_release_handler(
    headers: HeaderMap,
    Json(request): Json<crate::cliproxy::types::LeaseRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    let generation = match cliproxy_identity(&headers, &request.sidecar_id) {
        Ok(generation) => generation,
        Err(error) => return no_store_json(error),
    };
    cliproxy_result(crate::cliproxy::release_binding(request, generation).await)
}
fn cliproxy_result(
    result: Result<(), crate::cliproxy::types::Error>,
) -> (HeaderMap, Json<serde_json::Value>) {
    no_store_json(match result {
        Ok(()) => serde_json::json!({ "ok": true }),
        Err(error) => {
            serde_json::json!({ "ok": false, "code": error.code, "error": error.message })
        }
    })
}

async fn grok_bearer_handler(
    headers: HeaderMap,
    Json(req): Json<crate::grok_auth::types::ManagementBearerRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    let sidecar_id = req.sidecar_id.trim();
    if sidecar_id.is_empty() {
        return no_store_json(serde_json::json!({
            "ok": false,
            "code": "invalid_request",
            "error": "sidecarId is required",
        }));
    }
    if let Err(value) = validate_current_sidecar_request(&headers, sidecar_id) {
        return no_store_json(value);
    }

    let bearer_purpose = match req.purpose.as_deref().unwrap_or("execution") {
        "execution" => Ok(crate::grok_auth::types::ResolveBearerPurpose::Execution),
        "verification" => req
            .expected_lineage
            .as_ref()
            .filter(|lineage| !lineage.trim().is_empty())
            .map(
                |lineage| crate::grok_auth::types::ResolveBearerPurpose::Verification {
                    expected_lineage: lineage.clone(),
                },
            )
            .ok_or_else(|| {
                crate::grok_auth::types::GrokAuthError::new(
                    crate::grok_auth::types::GrokAuthErrorCode::InvalidResponse,
                    "expectedLineage is required for verification",
                )
            }),
        _ => Err(crate::grok_auth::types::GrokAuthError::new(
            crate::grok_auth::types::GrokAuthErrorCode::InvalidResponse,
            "Unsupported Grok bearer purpose",
        )),
    };

    let result = match req.reason.as_deref().unwrap_or("request") {
        "request" => match bearer_purpose.clone() {
            Ok(purpose) => crate::grok_auth::resolve_bearer_for_sidecar(
                crate::grok_auth::types::ResolveBearerReason::Request,
                None,
                purpose,
            )
            .await
            .map(Some),
            Err(error) => Err(error),
        },
        "auth_recovery" => match req.rejected_credential_version {
            Some(version) => match bearer_purpose {
                Ok(purpose) => crate::grok_auth::resolve_bearer_for_sidecar(
                    crate::grok_auth::types::ResolveBearerReason::AuthRecovery,
                    Some(version),
                    purpose,
                )
                .await
                .map(Some),
                Err(error) => Err(error),
            },
            None => Err(crate::grok_auth::types::GrokAuthError::new(
                crate::grok_auth::types::GrokAuthErrorCode::InvalidResponse,
                "rejectedCredentialVersion is required",
            )),
        },
        "reject" => match req.rejected_credential_version {
            Some(version) => crate::grok_auth::reject_credential_for_sidecar(version)
                .await
                .map(|()| None),
            None => Err(crate::grok_auth::types::GrokAuthError::new(
                crate::grok_auth::types::GrokAuthErrorCode::InvalidResponse,
                "rejectedCredentialVersion is required",
            )),
        },
        "report" => match (req.rejected_credential_version, req.http_status) {
            (Some(version), Some(status)) => {
                crate::grok_auth::record_upstream_outcome_for_sidecar(version, status)
                    .await
                    .map(|()| None)
            }
            _ => Err(crate::grok_auth::types::GrokAuthError::new(
                crate::grok_auth::types::GrokAuthErrorCode::InvalidResponse,
                "rejectedCredentialVersion and httpStatus are required",
            )),
        },
        _ => Err(crate::grok_auth::types::GrokAuthError::new(
            crate::grok_auth::types::GrokAuthErrorCode::InvalidResponse,
            "Unsupported Grok bearer resolution reason",
        )),
    };

    match result {
        Ok(Some(resolved)) => no_store_json(serde_json::json!({
            "ok": true,
            "accessToken": resolved.access_token,
            "credentialVersion": resolved.credential_version,
        })),
        Ok(None) => no_store_json(serde_json::json!({ "ok": true })),
        Err(error) => no_store_json(serde_json::json!({
            "ok": false,
            "error": error,
        })),
    }
}

// ===== Request / Response types =====

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateCronRequest {
    notification: Option<task::NotificationConfig>,
    notification_context: Option<task_notifications::SourceContext>,
    name: Option<String>,
    schedule: Option<CronSchedule>,
    message: String,
    session_target: Option<String>, // "new_session" | "single_session"
    source_bot_id: Option<String>,
    delivery: Option<CronDelivery>,
    workspace_path: String,
    model: Option<String>,
    permission_mode: Option<String>,
    provider_env: Option<TaskProviderEnv>,
    /// PRD 0.2.9 — Per-cron provider id. Preferred over `provider_env` for
    /// all new callers; sidecar live-resolves env on every tick. Mutually
    /// exclusive with `provider_env` (an explicit-snapshot legacy path that
    /// still works for tasks persisted in 0.2.8 and earlier).
    provider_id: Option<String>,
    /// PRD #119: explicit routing intent. Frontend / IM Bot / CLI callers
    /// that know what they want should set this to `Subscription` or
    /// `Explicit`. Absent → `FollowAgent` (legacy snapshot semantics).
    /// PRD 0.2.9 — when `provider_id` is set, intent is ignored.
    provider_intent: Option<ProviderIntent>,
    runtime: Option<String>,
    runtime_config: Option<serde_json::Value>,
    /// Fallback interval if no schedule provided
    interval_minutes: Option<u32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct CreateCronResponse {
    task_id: String,
    status: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListCronQuery {
    source_bot_id: Option<String>,
    workspace_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoveMcpReferencesRequest {
    server_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoveMcpReferencesResponse {
    ok: bool,
    task_updated: usize,
    cron_updated: usize,
}

// ListCronResponse removed — list_cron_handler now returns serde_json::Value
// with explicit { "ok": true, "tasks": [...] } for Admin API forwarding compatibility.

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CronTaskSummary {
    id: String,
    name: Option<String>,
    prompt: String,
    status: String,
    schedule: Option<CronSchedule>,
    interval_minutes: u32,
    execution_count: u32,
    last_executed_at: Option<String>,
    created_at: String,
    /// Computed next-fire time (Rust enriches at read; never persisted).
    /// PRD 0.2.5 R6 — exposed for `cron list` Next column.
    #[serde(skip_serializing_if = "Option::is_none")]
    next_execution_at: Option<String>,
    /// Last run success flag — denormalized from `cron_runs/<id>.jsonl`.
    /// PRD 0.2.5 R6.
    #[serde(skip_serializing_if = "Option::is_none")]
    last_run_ok: Option<bool>,
    /// Last run duration in milliseconds — same denormalization as above.
    /// PRD 0.2.5 R6.
    #[serde(skip_serializing_if = "Option::is_none")]
    last_run_duration_ms: Option<u64>,
    /// PRD 0.2.5 R9 — transient flag: a tick (scheduled or run-now) is
    /// firing this very instant. Distinct from `status`: a task can be
    /// `status: Running` (scheduler enabled, not currently firing) or
    /// `status: Running, currently_executing: true` (scheduler enabled
    /// AND a tick is in flight). Populated by the list handler from
    /// `executing_tasks`; not persisted. Default false.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    currently_executing: bool,
    /// Internal system-managed task marker. Ordinary UI lists use this to hide
    /// Evo maintenance tasks while keeping session history/audit rows intact.
    #[serde(skip_serializing_if = "Option::is_none")]
    managed_kind: Option<String>,
}

impl From<CronTask> for CronTaskSummary {
    fn from(t: CronTask) -> Self {
        // Status field carries the raw `TaskStatus` enum name
        // ("Running" / "Stopped") — matches enum, persistence, Tauri IPC,
        // and frontend. The persistent state and the transient
        // "currently executing" state are SEPARATE concepts; the latter
        // is surfaced via `currently_executing` populated by the list
        // handler (PRD 0.2.5 R9 — vocabulary clarification).
        Self {
            id: t.id,
            name: t.name,
            prompt: t.prompt,
            status: serde_json::to_value(&t.status)
                .ok()
                .and_then(|v| v.as_str().map(|s| s.to_string()))
                .unwrap_or_else(|| "unknown".to_string()),
            schedule: t.schedule,
            interval_minutes: t.interval_minutes,
            execution_count: t.execution_count,
            last_executed_at: t.last_executed_at.map(|dt| dt.to_rfc3339()),
            created_at: t.created_at.to_rfc3339(),
            next_execution_at: t.next_execution_at,
            last_run_ok: t.last_run_ok,
            last_run_duration_ms: t.last_run_duration_ms,
            // Default false — list_cron_handler post-processes to set true
            // for ids in the executing snapshot. Single-task projections
            // (e.g. /api/cron/run) don't need this.
            currently_executing: false,
            managed_kind: t.managed_kind,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateCronRequest {
    notification_context: Option<task_notifications::SourceContext>,
    task_id: String,
    patch: serde_json::Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskIdRequest {
    task_id: String,
    #[serde(default)]
    actor: Option<task::TransitionActor>,
    #[serde(default)]
    source: Option<task::TransitionSource>,
    #[serde(default)]
    caller_session_id: Option<String>,
    #[serde(default)]
    caller_execution_id: Option<String>,
    #[serde(default)]
    abort_current_turn: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ApiResponse {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

const MANAGED_CRON_TASK_ERROR: &str =
    "Managed scheduled jobs are internal and cannot be managed from ordinary CronTask surfaces";
const LEGACY_LOOP_READ_ONLY_ERROR: &str = "Legacy Loop records are read-only and are never resumed";

fn is_managed_cron_task(task: &CronTask) -> bool {
    task.managed_kind
        .as_deref()
        .is_some_and(crate::task::is_supported_managed_kind)
}

async fn get_ordinary_cron_task(
    manager: &cron_task::CronTaskManager,
    task_id: &str,
) -> Result<CronTask, String> {
    let task = manager
        .get_task(task_id)
        .await
        .ok_or_else(|| format!("Task not found: {}", task_id))?;
    if is_managed_cron_task(&task) {
        return Err(MANAGED_CRON_TASK_ERROR.to_string());
    }
    if matches!(&task.schedule, Some(CronSchedule::Loop)) {
        return Err(LEGACY_LOOP_READ_ONLY_ERROR.to_string());
    }
    Ok(task)
}

fn managed_api_response() -> ApiResponse {
    ApiResponse {
        ok: false,
        error: Some(MANAGED_CRON_TASK_ERROR.to_string()),
    }
}

fn managed_json_response() -> serde_json::Value {
    serde_json::json!({
        "ok": false,
        "error": MANAGED_CRON_TASK_ERROR,
    })
}

// ===== Handlers =====

async fn remove_mcp_references_handler(
    Json(req): Json<RemoveMcpReferencesRequest>,
) -> Json<serde_json::Value> {
    if req.server_id.trim().is_empty() {
        return Json(serde_json::json!({
            "ok": false,
            "error": "serverId is required",
        }));
    }

    let Some(task_store) = task::get_task_store() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "Task store is not initialized",
        }));
    };

    let task_updated = match task_store
        .remove_mcp_server_references(&req.server_id)
        .await
    {
        Ok(count) => count,
        Err(error) => {
            return Json(serde_json::json!({
                "ok": false,
                "error": format!("Task cleanup failed: {}", error),
            }));
        }
    };

    let cron_updated = 0;

    Json(
        serde_json::to_value(RemoveMcpReferencesResponse {
            ok: true,
            task_updated,
            cron_updated,
        })
        .unwrap_or_else(|_| {
            serde_json::json!({
                "ok": true,
                "taskUpdated": task_updated,
                "cronUpdated": cron_updated,
            })
        }),
    )
}

async fn create_cron_handler(headers: HeaderMap, Json(req): Json<CreateCronRequest>) -> Json<serde_json::Value> {
    let manager = cron_task::get_cron_task_manager();

    if matches!(&req.schedule, Some(CronSchedule::Loop)) {
        return Json(serde_json::json!({
            "ok": false,
            "error": "Loop scheduling is retired; create a Session Goal for persistent work",
        }));
    }
    let run_mode = match req.session_target.as_deref() {
        Some("single_session") => cron_task::RunMode::SingleSession,
        _ => cron_task::RunMode::NewSession,
    };

    let interval_minutes = match &req.schedule {
        Some(CronSchedule::Every { minutes, .. }) => *minutes,
        Some(CronSchedule::At { .. }) => 60, // placeholder, not used for one-shot
        Some(CronSchedule::Cron { .. }) => 60, // placeholder, calculated by cron expression
        Some(CronSchedule::Loop) => unreachable!("Loop was rejected above"),
        None => req.interval_minutes.unwrap_or(30),
    };

    let session_id = uuid::Uuid::new_v4().to_string();

    let config = CronTaskConfig {
        notification: req.notification.or_else(|| req.delivery.is_none().then(|| task::NotificationConfig { desktop_explicit: false, ..Default::default() })),
        workspace_path: req.workspace_path,
        session_id,
        prompt: req.message,
        interval_minutes: interval_minutes.max(5),
        end_conditions: Default::default(),
        run_mode,
        notify_enabled: true,
        tab_id: None,
        // PRD 0.2.5 R2/R3 — empty string is the sentinel for "user didn't pick →
        // resolve to runtime max at execute time". Pre-v0.2.5 this field
        // silently defaulted to "auto", which the cron resolver respects
        // literally as acceptEdits and breaks unattended runs.
        permission_mode: req.permission_mode.unwrap_or_default(),
        model: req.model,
        provider_env: req.provider_env,
        provider_id: req.provider_id,
        provider_intent: req.provider_intent.unwrap_or_default(),
        runtime: req.runtime,
        runtime_config: req.runtime_config,
        // Direct cron creation (legacy IM Bot path) doesn't carry a Task
        // parent — MCP override stays None (= follow workspace).
        mcp_enabled_servers: None,
        managed_kind: None,
        source_bot_id: req.source_bot_id,
        delivery: req.delivery,
        schedule: req.schedule,
        name: req.name,
    };

    let context = match task_notifications::creation_context(&headers, req.notification_context).await {
        Ok(context) => context,
        Err(error) => return Json(serde_json::json!({"ok":false,"error":error})),
    };
    match manager.create_task_with_notification_context(config, context).await {
        Ok(task) => {
            // Auto-start the task
            let task_id = task.id.clone();
            if let Err(error) = manager.start_task(&task_id).await {
                ulog_warn!(
                    "[management-api] Created task {} but failed to start: {}",
                    task_id,
                    error
                );
                return Json(serde_json::json!({
                    "ok": false,
                    "taskId": task_id,
                    "error": format!("Task was created but could not be scheduled: {error}"),
                }));
            }

            // Fetch enriched task to get computed nextExecutionAt
            let next_exec = manager
                .get_task(&task_id)
                .await
                .and_then(|t| t.next_execution_at);

            Json(serde_json::json!({
                "ok": true,
                "taskId": task.id,
                "status": "running",
                "nextExecutionAt": next_exec
            }))
        }
        Err(e) => Json(serde_json::json!({
            "ok": false,
            "error": e
        })),
    }
}

async fn list_cron_handler(Query(query): Query<ListCronQuery>) -> Json<serde_json::Value> {
    let manager = cron_task::get_cron_task_manager();

    let mut tasks = if let Some(bot_id) = &query.source_bot_id {
        manager.get_tasks_for_bot(bot_id).await
    } else if let Some(workspace) = &query.workspace_path {
        manager.get_tasks_for_workspace(workspace).await
    } else {
        manager.get_all_tasks().await
    };
    tasks.retain(|t| !is_managed_cron_task(t));

    // PRD 0.2.5 R9 — single snapshot of "currently executing" set, applied
    // to all summaries. Avoids N separate lock acquisitions; correct for
    // a moment-in-time read (the field is transient by design).
    let executing = manager.executing_snapshot().await;
    let summaries: Vec<CronTaskSummary> = tasks
        .into_iter()
        .map(|t| {
            let is_executing = executing.contains(&t.id);
            let mut summary = CronTaskSummary::from(t);
            summary.currently_executing = is_executing;
            summary
        })
        .collect();
    Json(serde_json::json!({ "ok": true, "tasks": summaries }))
}

async fn update_cron_handler(headers: HeaderMap, Json(req): Json<UpdateCronRequest>) -> Json<serde_json::Value> {
    let manager = cron_task::get_cron_task_manager();
    if let Err(e) = get_ordinary_cron_task(manager, &req.task_id).await {
        return Json(serde_json::json!({
            "ok": false,
            "error": e,
        }));
    }

    let mut patch = req.patch;
    let validation = async {
        let task = task::get_task_store().ok_or("Task store unavailable")?.get(&req.task_id).await.ok_or("Task not found")?;
        let mut input = cron_task::manager::task_update_from_cron_patch(&task, patch.clone())?;
        task_notifications::validate_update(&headers, req.notification_context, &mut input).await?;
        if let Some(notification) = input.notification { patch["notification"] = serde_json::to_value(notification).map_err(|error| error.to_string())?; }
        Ok::<_, String>(())
    }.await;
    if let Err(error) = validation { return Json(serde_json::json!({"ok":false,"error":error})); }
    match manager.update_task_fields(&req.task_id, patch).await {
        Ok(updated) => {
            // Issue #115 — return the enriched task so callers can echo
            // the post-update `nextExecutionAt` + tz. CLI uses this to
            // print "next fire: <local time>" right after `✓ update`,
            // which prevents the strict-after-now confusion users hit
            // when reading the bare UTC value in a later `cron list`.
            let summary = CronTaskSummary::from(updated);
            Json(serde_json::json!({
                "ok": true,
                "task": summary,
            }))
        }
        Err(e) => Json(serde_json::json!({
            "ok": false,
            "error": e,
        })),
    }
}

async fn delete_cron_handler(Json(req): Json<TaskIdRequest>) -> Json<ApiResponse> {
    let manager = cron_task::get_cron_task_manager();
    if let Err(e) = get_ordinary_cron_task(manager, &req.task_id).await {
        if e == MANAGED_CRON_TASK_ERROR {
            return Json(managed_api_response());
        }
        return Json(ApiResponse {
            ok: false,
            error: Some(e),
        });
    }

    // Stop first if running
    let _ = manager
        .stop_task(&req.task_id, Some("Deleted via management API".to_string()))
        .await;

    match manager.delete_task(&req.task_id).await {
        Ok(()) => Json(ApiResponse {
            ok: true,
            error: None,
        }),
        Err(e) => Json(ApiResponse {
            ok: false,
            error: Some(e),
        }),
    }
}

async fn run_cron_handler(Json(req): Json<TaskIdRequest>) -> Json<serde_json::Value> {
    let manager = cron_task::get_cron_task_manager();

    // Check task exists
    if let Err(e) = get_ordinary_cron_task(manager, &req.task_id).await {
        return Json(serde_json::json!({ "ok": false, "error": e }));
    }

    // The Task application owns the full state check. Calling it for every
    // status keeps Running idempotent while rejecting terminal Tasks instead
    // of letting the lossy Cron projection report a false successful start.
    let application = match crate::task_application::TaskApplication::from_globals() {
        Ok(application) => application,
        Err(error) => return task_application_error_response(error),
    };
    match application
        .start_scheduled_task_with_origin(
            &req.task_id,
            req.actor.unwrap_or(task::TransitionActor::User),
            req.source.or(Some(task::TransitionSource::Cli)),
        )
        .await
    {
        Ok(task) => Json(task_lifecycle_success_response(
            task::project_task(task).await,
            None,
        )),
        Err(error) => task_application_error_response(error),
    }
}

/// PRD 0.2.5 R4 — POST /api/cron/trigger
/// Fire one immediate execution of an existing cron task without modifying
/// its schedule or status. Fire-and-forget: returns as soon as the dispatch
/// kicks off (does NOT wait for the AI to finish).
async fn trigger_cron_handler(Json(req): Json<TaskIdRequest>) -> Json<serde_json::Value> {
    let manager = cron_task::get_cron_task_manager();
    if let Err(e) = get_ordinary_cron_task(manager, &req.task_id).await {
        return Json(serde_json::json!({
            "ok": false,
            "error": e,
        }));
    }
    match manager.trigger_now(&req.task_id).await {
        Ok(info) => Json(serde_json::json!({
            "ok": true,
            "taskId": info.task_id,
            "sessionId": info.session_id,
            "dispatchedAt": info.dispatched_at,
        })),
        Err(e) => {
            let is_conflict = e.contains("currently executing");
            // 409 semantics for "task busy"; 404/500 fall through to the
            // generic ApiResponse shape consumers already understand.
            if is_conflict {
                Json(serde_json::json!({
                    "ok": false,
                    "error": e,
                    "code": "task_busy",
                }))
            } else {
                Json(serde_json::json!({
                    "ok": false,
                    "error": e,
                }))
            }
        }
    }
}

// ===== Runs / Status / Wake handlers =====

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunsQuery {
    task_id: String,
    limit: Option<usize>,
}

async fn runs_cron_handler(Query(params): Query<RunsQuery>) -> Json<serde_json::Value> {
    let manager = cron_task::get_cron_task_manager();
    if let Err(e) = get_ordinary_cron_task(manager, &params.task_id).await {
        if e == MANAGED_CRON_TASK_ERROR {
            return Json(managed_json_response());
        }
        return Json(serde_json::json!({ "ok": false, "error": e }));
    }
    let limit = params.limit.unwrap_or(20);
    let runs = cron_task::read_cron_runs(&params.task_id, limit);
    Json(serde_json::json!({ "ok": true, "runs": runs }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StatusQuery {
    bot_id: Option<String>,
    workspace_path: Option<String>,
}

async fn status_cron_handler(Query(params): Query<StatusQuery>) -> Json<serde_json::Value> {
    let manager = cron_task::get_cron_task_manager();
    let mut tasks = if let Some(bot_id) = &params.bot_id {
        manager.get_tasks_for_bot(bot_id).await
    } else if let Some(workspace) = &params.workspace_path {
        manager.get_tasks_for_workspace(workspace).await
    } else {
        manager.get_all_tasks().await
    };
    tasks.retain(|task| !is_managed_cron_task(task));

    let total = tasks.len();
    let running = tasks
        .iter()
        .filter(|t| t.status == cron_task::TaskStatus::Running)
        .count();
    let last_executed = tasks.iter().filter_map(|t| t.last_executed_at).max();
    let next_execution = tasks
        .iter()
        .filter_map(|t| t.next_execution_at.clone())
        .min();

    Json(serde_json::json!({
        "ok": true,
        "totalTasks": total,
        "runningTasks": running,
        "lastExecutedAt": last_executed,
        "nextExecutionAt": next_execution,
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoalSessionQuery {
    session_id: String,
    workspace_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoalCreateRequest {
    session_id: String,
    workspace_path: String,
    objective: String,
    #[serde(default)]
    end_conditions: GoalEndConditions,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoalUpdateRequest {
    session_id: String,
    workspace_path: Option<String>,
    goal_id: String,
    status: String,
    reason: Option<String>,
    queue_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoalTurnClaimRequest {
    session_id: String,
    workspace_path: Option<String>,
    goal_id: String,
    queue_id: String,
    kind: String,
    expected_control_revision: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoalTurnFinalizeRequest {
    session_id: String,
    workspace_path: Option<String>,
    goal_id: String,
    queue_id: String,
    success: bool,
    error: Option<String>,
    output_text: Option<String>,
    #[serde(default)]
    duration_ms: u64,
    #[serde(default)]
    consumed_tokens: u64,
    #[serde(default)]
    channel_delivery_expected: bool,
    #[serde(default)]
    channel_delivery_mode: crate::im::types::ChannelDeliveryMode,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoalTurnIdentityRequest {
    session_id: String,
    workspace_path: Option<String>,
    goal_id: String,
    queue_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoalObjectiveRequest {
    session_id: String,
    workspace_path: Option<String>,
    goal_id: String,
    objective: String,
    expected_revision: u64,
}

fn goal_to_json(goal: &SessionGoal) -> serde_json::Value {
    serde_json::to_value(goal.view()).unwrap_or(serde_json::Value::Null)
}

fn goal_error_json(error: GoalMutationError, goal: Option<SessionGoal>) -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "ok": false,
        "code": error.code(),
        "error": error.to_string(),
        "goal": goal.as_ref().map(goal_to_json),
    }))
}

async fn goal_snapshot(
    manager: &session_goal::SessionGoalManager,
    goal_id: &str,
) -> Option<SessionGoal> {
    manager.get(goal_id).await.ok().flatten()
}

async fn validate_goal_identity(
    manager: &session_goal::SessionGoalManager,
    session_id: &str,
    workspace_path: Option<&str>,
    goal_id: &str,
) -> Result<SessionGoal, GoalMutationError> {
    let Some(goal) = manager.get(goal_id).await? else {
        return Err(GoalMutationError::goal_changed("Goal identity changed"));
    };
    let workspace_matches = match workspace_path {
        Some(workspace) => {
            let identity = crate::workspace_path::workspace_path_identity_for_access(workspace);
            !identity.is_empty()
                && identity == crate::workspace_path::workspace_path_identity_for_access(&goal.workspace_path)
        }
        None => true,
    };
    if goal.session_id != session_id || !workspace_matches {
        return Err(GoalMutationError::goal_changed("Goal identity changed"));
    }
    Ok(goal)
}

async fn goal_turn_claim_handler(
    headers: HeaderMap,
    Json(req): Json<GoalTurnClaimRequest>,
) -> Json<serde_json::Value> {
    let session_id = req.session_id.trim();
    let goal_id = req.goal_id.trim();
    let queue_id = req.queue_id.trim();
    if session_id.is_empty() || goal_id.is_empty() || queue_id.is_empty() {
        return Json(serde_json::json!({
            "ok": false,
            "code": "invalid_request",
            "error": "sessionId, goalId, and queueId are required",
        }));
    }
    let kind = match req.kind.as_str() {
        "user_query" => GoalTurnKind::UserQuery,
        "continuation" => GoalTurnKind::Continuation,
        _ => {
            return Json(serde_json::json!({
                "ok": false,
                "code": "invalid_request",
                "error": "kind must be user_query or continuation",
            }));
        }
    };
    let manager = session_goal::get_session_goal_manager();
    let goal = match find_current_goal(manager, session_id, req.workspace_path.as_deref()).await {
        Ok(Some(goal)) => goal,
        Ok(None) => {
            return goal_error_json(
                GoalMutationError::terminal("No active Goal in current session"),
                None,
            );
        }
        Err(error) => return goal_error_json(error, None),
    };
    if goal.id != goal_id {
        return goal_error_json(
            GoalMutationError::goal_changed("Goal identity changed before turn admission"),
            Some(goal),
        );
    }
    let sidecar_generation = match request_sidecar_generation(&headers) {
        Ok(generation) => generation,
        Err(response) => return response,
    };
    let Some(sidecars) = get_sidecar_state() else {
        return Json(serde_json::json!({
            "ok": false,
            "code": "management_unavailable",
            "error": "Sidecar manager is not initialized",
        }));
    };
    match manager
        .claim_turn_from_sidecar(
            goal_id,
            queue_id,
            kind,
            req.expected_control_revision,
            session_id,
            sidecar_generation,
            sidecars,
        )
        .await
    {
        Ok((goal, authority)) => {
            matter::goal_started(&goal, matter::team_of);
            Json(serde_json::json!({
                "ok": true,
                "goal": goal_to_json(&goal),
                "turn": {
                    "queueId": authority.queue_id,
                    "turnNumber": authority.turn_number,
                },
            }))
        }
        Err(error) => goal_error_json(error, goal_snapshot(manager, goal_id).await),
    }
}

async fn goal_turn_finalize_handler(
    headers: HeaderMap,
    Json(req): Json<GoalTurnFinalizeRequest>,
) -> Json<serde_json::Value> {
    let manager = session_goal::get_session_goal_manager();
    if let Err(error) = validate_goal_identity(
        manager,
        &req.session_id,
        req.workspace_path.as_deref(),
        &req.goal_id,
    )
    .await
    {
        return goal_error_json(error, goal_snapshot(manager, &req.goal_id).await);
    }
    let sidecar_generation = match request_sidecar_generation(&headers) {
        Ok(generation) => generation,
        Err(response) => return response,
    };
    let Some(sidecars) = get_sidecar_state() else {
        return Json(serde_json::json!({
            "ok": false,
            "code": "management_unavailable",
            "error": "Sidecar manager is not initialized",
        }));
    };
    match manager
        .finalize_turn_from_sidecar(
            &req.goal_id,
            &req.queue_id,
            GoalTurnFinalizationRequest {
                success: req.success,
                error: req.error,
                output_text: req.output_text,
                duration_ms: req.duration_ms,
                consumed_tokens: req.consumed_tokens,
                channel_delivery_expected: req.channel_delivery_expected,
                channel_delivery_mode: req.channel_delivery_mode,
            },
            sidecar_generation,
            sidecars,
        )
        .await
    {
        Ok(finalization) => Json(serde_json::json!({
            "ok": true,
            "goal": goal_to_json(&finalization.goal),
            "applied": finalization.applied,
        })),
        Err(error) => goal_error_json(error, goal_snapshot(manager, &req.goal_id).await),
    }
}

async fn goal_turn_abort_handler(
    Json(req): Json<GoalTurnIdentityRequest>,
) -> Json<serde_json::Value> {
    let manager = session_goal::get_session_goal_manager();
    if let Err(error) = validate_goal_identity(
        manager,
        &req.session_id,
        req.workspace_path.as_deref(),
        &req.goal_id,
    )
    .await
    {
        return goal_error_json(error, goal_snapshot(manager, &req.goal_id).await);
    }
    match manager.abort_turn(&req.goal_id, &req.queue_id).await {
        Ok(goal) => Json(serde_json::json!({ "ok": true, "goal": goal_to_json(&goal) })),
        Err(error) => goal_error_json(error, goal_snapshot(manager, &req.goal_id).await),
    }
}

async fn goal_turn_pause_handler(
    headers: HeaderMap,
    Json(req): Json<GoalTurnIdentityRequest>,
) -> Json<serde_json::Value> {
    let manager = session_goal::get_session_goal_manager();
    if let Err(error) = validate_goal_identity(
        manager,
        &req.session_id,
        req.workspace_path.as_deref(),
        &req.goal_id,
    )
    .await
    {
        return goal_error_json(error, goal_snapshot(manager, &req.goal_id).await);
    }
    let sidecar_generation = match request_sidecar_generation(&headers) {
        Ok(generation) => generation,
        Err(response) => return response,
    };
    let Some(sidecars) = get_sidecar_state() else {
        return Json(serde_json::json!({
            "ok": false,
            "code": "management_unavailable",
            "error": "Sidecar manager is not initialized",
        }));
    };
    match manager
        .pause_turn_from_sidecar(
            &req.goal_id,
            &req.queue_id,
            &req.session_id,
            sidecar_generation,
            sidecars,
        )
        .await
    {
        Ok(goal) => Json(serde_json::json!({ "ok": true, "goal": goal_to_json(&goal) })),
        Err(error) => goal_error_json(error, goal_snapshot(manager, &req.goal_id).await),
    }
}

async fn goal_objective_handler(Json(req): Json<GoalObjectiveRequest>) -> Json<serde_json::Value> {
    let session_id = req.session_id.trim();
    let goal_id = req.goal_id.trim();
    let objective = req.objective.trim();
    if session_id.is_empty() || goal_id.is_empty() || objective.is_empty() {
        return Json(serde_json::json!({
            "ok": false,
            "error": "sessionId, goalId, and objective are required",
        }));
    }
    let manager = session_goal::get_session_goal_manager();
    let goal = match find_current_goal(manager, session_id, req.workspace_path.as_deref()).await {
        Ok(Some(goal)) => goal,
        Ok(None) => {
            return Json(
                serde_json::json!({ "ok": false, "error": "No active Goal in current session" }),
            );
        }
        Err(error) => return goal_error_json(error, None),
    };
    if goal.id != goal_id {
        return goal_error_json(
            GoalMutationError::goal_changed("Goal identity changed before objective update"),
            Some(goal),
        );
    }
    match manager
        .update_objective_cas(&goal.id, objective.to_string(), Some(req.expected_revision))
        .await
    {
        Ok(goal) => Json(serde_json::json!({
            "ok": true,
            "goal": goal_to_json(&goal),
        })),
        Err(error) => goal_error_json(error, goal_snapshot(manager, &goal.id).await),
    }
}

async fn find_current_goal(
    manager: &session_goal::SessionGoalManager,
    session_id: &str,
    workspace_path: Option<&str>,
) -> Result<Option<SessionGoal>, GoalMutationError> {
    manager
        .get_for_session(session_id, workspace_path, false)
        .await
}

async fn goal_get_handler(Query(params): Query<GoalSessionQuery>) -> Json<serde_json::Value> {
    if params.session_id.trim().is_empty() {
        return Json(serde_json::json!({
            "ok": false,
            "error": "sessionId is required",
        }));
    }
    let manager = session_goal::get_session_goal_manager();
    let goal = match find_current_goal(
        manager,
        &params.session_id,
        params.workspace_path.as_deref(),
    )
    .await
    {
        Ok(goal) => goal,
        Err(error) => return goal_error_json(error, None),
    };
    Json(serde_json::json!({
        "ok": true,
        "goal": goal.as_ref().map(goal_to_json),
    }))
}

async fn goal_create_handler(Json(req): Json<GoalCreateRequest>) -> Json<serde_json::Value> {
    let session_id = req.session_id.trim();
    let workspace_path = req.workspace_path.trim();
    let objective = req.objective.trim();
    if session_id.is_empty() {
        return Json(serde_json::json!({ "ok": false, "error": "sessionId is required" }));
    }
    if workspace_path.is_empty() {
        return Json(serde_json::json!({ "ok": false, "error": "workspacePath is required" }));
    }
    if objective.is_empty() {
        return Json(serde_json::json!({ "ok": false, "error": "objective is required" }));
    }

    let manager = session_goal::get_session_goal_manager();

    let config = SessionGoalConfig {
        workspace_path: workspace_path.to_string(),
        session_id: session_id.to_string(),
        objective: objective.to_string(),
        end_conditions: req.end_conditions,
        notify_enabled: true,
        permission_mode: String::new(),
    };

    match manager.create_goal_and_run(config).await {
        Ok(task) => Json(serde_json::json!({
            "ok": true,
            "goal": goal_to_json(&task),
        })),
        Err(error) => {
            let current = find_current_goal(manager, session_id, Some(workspace_path))
                .await
                .ok()
                .flatten();
            goal_error_json(error, current)
        }
    }
}

async fn goal_update_handler(
    headers: HeaderMap,
    Json(req): Json<GoalUpdateRequest>,
) -> Json<serde_json::Value> {
    let session_id = req.session_id.trim();
    let goal_id = req.goal_id.trim();
    if session_id.is_empty() || goal_id.is_empty() {
        return Json(
            serde_json::json!({ "ok": false, "error": "sessionId and goalId are required" }),
        );
    }
    let status = match req.status.as_str() {
        "complete" => GoalStatus::Complete,
        "blocked" => GoalStatus::Blocked,
        other => {
            return Json(serde_json::json!({
                "ok": false,
                "error": format!("Unsupported Goal status '{}'. Use complete or blocked.", other),
            }));
        }
    };
    let manager = session_goal::get_session_goal_manager();
    let goal = match find_current_goal(manager, session_id, req.workspace_path.as_deref()).await {
        Ok(Some(goal)) => goal,
        Ok(None) => {
            return Json(serde_json::json!({
                "ok": false,
                "error": "No active Goal in current session",
            }));
        }
        Err(error) => return goal_error_json(error, None),
    };
    if goal.id != goal_id {
        return goal_error_json(
            GoalMutationError::goal_changed("Goal identity changed before terminal update"),
            Some(goal),
        );
    }
    let Some(queue_id) = req.queue_id.as_deref() else {
        return goal_error_json(
            GoalMutationError::stale_turn("Goal terminal update requires current turn authority"),
            Some(goal),
        );
    };
    let sidecar_generation = match request_sidecar_generation(&headers) {
        Ok(generation) => generation,
        Err(response) => return response,
    };
    let Some(sidecars) = get_sidecar_state() else {
        return Json(serde_json::json!({
            "ok": false,
            "code": "management_unavailable",
            "error": "Sidecar manager is not initialized",
        }));
    };
    match manager
        .transition_terminal_authorized_from_sidecar(
            &goal.id,
            status,
            req.reason,
            session_goal::GoalTerminalSidecarAuthority {
                queue_id,
                session_id,
                generation: sidecar_generation,
                sidecars,
            },
        )
        .await
    {
        Ok(outcome) => Json(serde_json::json!({
            "ok": true,
            "goal": goal_to_json(outcome.goal()),
        })),
        Err(error) => goal_error_json(error, goal_snapshot(manager, &goal.id).await),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WakeRequest {
    bot_id: String,
    text: Option<String>,
}

struct BotRefs {
    router: std::sync::Arc<tokio::sync::Mutex<im::router::SessionRouter>>,
    wake_tx: Option<tokio::sync::mpsc::Sender<im::types::HeartbeatWake>>,
    agent_id: Option<String>,
}

/// Look up a bot instance by ID — checks ManagedAgents first (primary path), then
/// falls back to ManagedImBots (legacy compatibility, usually empty after migration).
/// Returns refs with locks already dropped.
async fn find_bot_refs(bot_id: &str) -> Option<BotRefs> {
    // Check agent channels first (primary path after v0.1.41 migration)
    if let Some(agents) = get_agents() {
        let agents_guard = agents.lock().await;
        for (agent_id, agent) in agents_guard.iter() {
            if let Some(ch_inst) = agent.channels.get(bot_id) {
                return Some(BotRefs {
                    router: std::sync::Arc::clone(&ch_inst.bot_instance.router),
                    wake_tx: ch_inst.bot_instance.heartbeat_wake_tx.clone(),
                    agent_id: Some(agent_id.clone()),
                });
            }
        }
    }
    // Legacy fallback: ManagedImBots (for backward compatibility — usually empty)
    if let Some(bots) = get_im_bots() {
        let bots_guard = bots.lock().await;
        if let Some(instance) = bots_guard.get(bot_id) {
            return Some(BotRefs {
                router: std::sync::Arc::clone(&instance.router),
                wake_tx: instance.heartbeat_wake_tx.clone(),
                agent_id: None,
            });
        }
    }
    None
}

async fn post_manual_wake_text(
    router: &std::sync::Arc<tokio::sync::Mutex<im::router::SessionRouter>>,
    target_session_key: Option<&str>,
    text: &str,
) {
    let port = {
        let router_guard = router.lock().await;
        match target_session_key {
            Some(session_key) => router_guard.active_private_peer_session_port(session_key),
            None => router_guard.latest_active_private_peer_session_port(),
        }
    };

    if let Some(port) = port {
        let client = crate::local_http::builder().build().unwrap_or_default();
        let body = serde_json::json!({
            "event": "manual_wake",
            "content": text,
        });
        let _ = client
            .post(format!("http://127.0.0.1:{}/api/im/system-event", port))
            .json(&body)
            .send()
            .await;
    }
}

/// Look up a bot's adapter by ID — checks ManagedAgents first, then legacy ManagedImBots.
async fn find_bot_adapter(bot_id: &str) -> Option<std::sync::Arc<im::AnyAdapter>> {
    // Check agent channels first (primary path)
    if let Some(agents) = get_agents() {
        let agents_guard = agents.lock().await;
        for agent in agents_guard.values() {
            if let Some(ch_inst) = agent.channels.get(bot_id) {
                return Some(std::sync::Arc::clone(&ch_inst.bot_instance.adapter));
            }
        }
    }
    // Legacy fallback
    if let Some(bots) = get_im_bots() {
        let bots_guard = bots.lock().await;
        if let Some(instance) = bots_guard.get(bot_id) {
            return Some(std::sync::Arc::clone(&instance.adapter));
        }
    }
    None
}

/// Snapshot of channel metadata extracted under lock, resolved after lock is dropped.
struct ChannelSnapshot {
    bot_id: String,
    platform: Option<String>,
    plugin_id: Option<String>,
    name: String,
    agent_id: Option<String>,
    agent_name: Option<String>,
    default_session_id: Option<String>,
    health: Option<std::sync::Arc<im::health::HealthManager>>,
    router: Option<std::sync::Arc<tokio::sync::Mutex<im::router::SessionRouter>>>,
    health_path: Option<std::path::PathBuf>,
}

fn project_bound_sessions(sessions: &[im::types::ImActiveSession]) -> Vec<serde_json::Value> {
    sessions
        .iter()
        .map(|s| {
            serde_json::json!({
                "sessionKey": s.session_key,
                "sessionId": s.session_id,
                "chatType": s.source_type,
                "sourceType": s.source_type,
                "sourceId": s.source_id,
                "sourceDisplayName": s.source_display_name,
                "lastActive": s.last_active,
            })
        })
        .collect()
}

fn read_persisted_active_sessions(path: &std::path::Path) -> Vec<im::types::ImActiveSession> {
    let Ok(content) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str::<im::types::ImHealthState>(crate::utils::bom::strip_bom(&content))
        .map(|state| state.active_sessions)
        .unwrap_or_default()
}

/// Config identifies the installation; a running adapter identifies its protocol.
/// Native channels need no plugin registration to know their platform.
fn channel_discovery_identity(
    configured: &im::types::ImPlatform,
    installation_id: Option<&str>,
    registered: Option<&im::types::ImPlatform>,
) -> (Option<String>, Option<String>) {
    match configured {
        im::types::ImPlatform::OpenClaw(id) => (
            registered.map(ToString::to_string),
            Some(installation_id.unwrap_or(id).to_owned()),
        ),
        native => (Some(native.to_string()), None),
    }
}

/// GET /api/im/channels — List all configured IM channels for cron delivery target discovery.
/// Returns channel botId, platform, name, parent agent name, and runtime status.
/// Uses snapshot-then-await pattern to avoid holding ManagedAgents/ManagedImBots lock across awaits.
async fn list_im_channels_handler() -> Json<serde_json::Value> {
    let mut snapshots: Vec<ChannelSnapshot> = Vec::new();

    // Metadata reads must not run the startup reader's persistent migrations.
    let configured = crate::app_dirs::agenteam_data_dir()
        .and_then(|dir| {
            im::config_store::read_channel_discovery_configs(&dir.join("config.json"))
                .ok()
        })
        .unwrap_or_default();
    let default_session_by_channel: std::collections::HashMap<String, Option<String>> = configured
        .iter()
        .map(|ch| (ch.id.clone(), ch.default_session_id.clone()))
        .collect();

    // Snapshot from ManagedAgents (primary path after v0.1.41) — lock dropped before await
    if let Some(agents) = get_agents() {
        let agents_guard = agents.lock().await;
        for agent in agents_guard.values() {
            for (ch_id, ch_inst) in &agent.channels {
                let (platform, plugin_id) = channel_discovery_identity(
                    &ch_inst.bot_instance.config.platform,
                    ch_inst.bot_instance.config.openclaw_plugin_id.as_deref(),
                    ch_inst
                        .bot_instance
                        .adapter
                        .routing_platform()
                        .ok()
                        .as_ref(),
                );
                let name = ch_inst
                    .bot_instance
                    .config
                    .name
                    .clone()
                    .unwrap_or_else(|| ch_id.clone());
                snapshots.push(ChannelSnapshot {
                    bot_id: ch_id.clone(),
                    platform,
                    plugin_id,
                    name,
                    agent_id: Some(agent.agent_id.clone()),
                    agent_name: Some(agent.config.name.clone()),
                    default_session_id: default_session_by_channel
                        .get(ch_id)
                        .cloned()
                        .flatten(),
                    health: Some(std::sync::Arc::clone(&ch_inst.bot_instance.health)),
                    router: Some(std::sync::Arc::clone(&ch_inst.bot_instance.router)),
                    health_path: Some(im::health::agent_channel_health_path(
                        &agent.agent_id,
                        ch_id,
                    )),
                });
            }
        }
    } // agents_guard dropped here

    // Snapshot from legacy ManagedImBots — lock dropped before await
    if let Some(bots) = get_im_bots() {
        let bots_guard = bots.lock().await;
        for (bot_id, instance) in bots_guard.iter() {
            // Skip if already collected from agent channels
            if snapshots.iter().any(|s| s.bot_id == *bot_id) {
                continue;
            }
            let (platform, plugin_id) = channel_discovery_identity(
                &instance.config.platform,
                instance.config.openclaw_plugin_id.as_deref(),
                instance.adapter.routing_platform().ok().as_ref(),
            );
            let name = instance
                .config
                .name
                .clone()
                .unwrap_or_else(|| bot_id.clone());
            snapshots.push(ChannelSnapshot {
                bot_id: bot_id.clone(),
                platform,
                plugin_id,
                name,
                agent_id: None,
                agent_name: None,
                default_session_id: default_session_by_channel
                    .get(bot_id)
                    .cloned()
                    .flatten(),
                health: Some(std::sync::Arc::clone(&instance.health)),
                router: Some(std::sync::Arc::clone(&instance.router)),
                health_path: Some(im::health::bot_health_path(bot_id)),
            });
        }
    } // bots_guard dropped here

    for channel in configured {
        if snapshots
            .iter()
            .any(|snapshot| snapshot.bot_id == channel.id)
        {
            continue;
        }
        let (platform, plugin_id) = channel_discovery_identity(
            &channel.platform,
            channel.openclaw_plugin_id.as_deref(),
            None,
        );
        let health_path = channel
            .agent_id
            .as_deref()
            .map(|aid| im::health::agent_channel_health_path(aid, &channel.id))
            .or_else(|| Some(im::health::bot_health_path(&channel.id)));
        snapshots.push(ChannelSnapshot {
            name: channel.name.unwrap_or_else(|| channel.id.clone()),
            bot_id: channel.id,
            platform,
            plugin_id,
            agent_id: channel.agent_id,
            agent_name: channel.agent_name,
            default_session_id: channel.default_session_id,
            health: None,
            router: None,
            health_path,
        });
    }

    // Now resolve health states without holding any lock
    let mut channels = Vec::with_capacity(snapshots.len());
    for snap in snapshots {
        let status = match snap.health {
            Some(health) => health.get_state().await.status,
            None => im::types::ImStatus::Stopped,
        };
        let active_sessions = if let Some(router) = snap.router {
            router.lock().await.active_sessions()
        } else if let Some(path) = snap.health_path.as_deref() {
            read_persisted_active_sessions(path)
        } else {
            Vec::new()
        };
        let bound_sessions = project_bound_sessions(&active_sessions);
        channels.push(serde_json::json!({
            "botId": snap.bot_id,
            "channelId": snap.bot_id,
            "platform": snap.platform,
            "pluginId": snap.plugin_id,
            "name": snap.name,
            "agentId": snap.agent_id,
            "agentName": snap.agent_name,
            "status": status,
            "defaultSessionId": snap.default_session_id,
            "boundSessions": bound_sessions,
        }));
    }

    Json(serde_json::json!({ "ok": true, "channels": channels }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BindChannelSessionRequest {
    channel_id: String,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    session_key: Option<String>,
    #[serde(default)]
    set_default: bool,
    #[serde(default)]
    clear_default: bool,
}

/// POST /api/im/bind-session — Rebind an IM channel peer to an existing Session, or update its defaultSessionId.
async fn bind_channel_session_handler(
    Json(req): Json<BindChannelSessionRequest>,
) -> Json<serde_json::Value> {
    let channel_id = req.channel_id.trim();
    if channel_id.is_empty() {
        return Json(serde_json::json!({
            "ok": false,
            "error": "channelId is required",
        }));
    }
    let Some((agent_cfg, _channel_cfg)) = im::config_store::find_channel_owner_agent(channel_id)
    else {
        return Json(serde_json::json!({
            "ok": false,
            "code": "CHANNEL_NOT_FOUND",
            "error": format!("未找到渠道 '{channel_id}'"),
        }));
    };
    let agent_id = agent_cfg.id.clone();
    let workspace = std::path::PathBuf::from(&agent_cfg.resolved_workspace_path);

    if req.clear_default {
        if let Err(error) =
            im::config_store::set_channel_default_session_id(&agent_id, channel_id, None)
        {
            return Json(serde_json::json!({ "ok": false, "error": error }));
        }
        if let Some(app_handle) = crate::logger::get_app_handle() {
            let _ = app_handle.emit("app:config-changed", ());
            let _ = app_handle.emit(
                "agent:status-changed",
                serde_json::json!({ "agentId": agent_id, "channelId": channel_id, "event": "config_updated" }),
            );
        }
        return Json(serde_json::json!({
            "ok": true,
            "mode": "default",
            "agentId": agent_id,
            "channelId": channel_id,
            "defaultSessionId": serde_json::Value::Null,
        }));
    }

    let session_id = req
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let Some(target_session_id) = session_id else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "sessionId is required unless --clear-default is specified",
        }));
    };

    if let Err(error) =
        im::session_commands::validate_bindable_session_for_workspace(&workspace, target_session_id)
    {
        return Json(serde_json::json!({
            "ok": false,
            "code": "INVALID_TARGET_SESSION",
            "error": error,
        }));
    }

    let explicit_key = req
        .session_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if req.set_default && explicit_key.is_none() {
        if let Err(error) = im::config_store::set_channel_default_session_id(
            &agent_id,
            channel_id,
            Some(target_session_id),
        ) {
            return Json(serde_json::json!({ "ok": false, "error": error }));
        }
        if let Some(app_handle) = crate::logger::get_app_handle() {
            let _ = app_handle.emit("app:config-changed", ());
            let _ = app_handle.emit(
                "agent:status-changed",
                serde_json::json!({ "agentId": agent_id, "channelId": channel_id, "event": "config_updated" }),
            );
        }
        return Json(serde_json::json!({
            "ok": true,
            "mode": "default",
            "agentId": agent_id,
            "channelId": channel_id,
            "defaultSessionId": target_session_id,
        }));
    }

    let Some(agents) = get_agents() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "Agent state not available",
        }));
    };
    let Some(sidecar_manager) = get_sidecar_state() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "Sidecar state not available",
        }));
    };

    let resolved_session_key: String = if let Some(key) = explicit_key {
        key.to_string()
    } else {
        let live_router = {
            let agents_guard = agents.lock().await;
            agents_guard
                .get(&agent_id)
                .and_then(|a| a.channels.get(channel_id))
                .map(|ch| std::sync::Arc::clone(&ch.bot_instance.router))
        };
        let bound = if let Some(router) = live_router {
            router.lock().await.active_sessions()
        } else {
            read_persisted_active_sessions(&im::health::agent_channel_health_path(
                &agent_id, channel_id,
            ))
        };
        match bound.len() {
            0 => {
                if let Err(error) = im::config_store::set_channel_default_session_id(
                    &agent_id,
                    channel_id,
                    Some(target_session_id),
                ) {
                    return Json(serde_json::json!({ "ok": false, "error": error }));
                }
                if let Some(app_handle) = crate::logger::get_app_handle() {
                    let _ = app_handle.emit("app:config-changed", ());
                    let _ = app_handle.emit(
                        "agent:status-changed",
                        serde_json::json!({ "agentId": agent_id, "channelId": channel_id, "event": "config_updated" }),
                    );
                }
                return Json(serde_json::json!({
                    "ok": true,
                    "mode": "default",
                    "agentId": agent_id,
                    "channelId": channel_id,
                    "defaultSessionId": target_session_id,
                    "message": "该渠道尚未建立活跃绑定，已设置为默认绑定对话（下次私聊首条消息生效）。",
                }));
            }
            1 => bound[0].session_key.clone(),
            _ => {
                return Json(serde_json::json!({
                    "ok": false,
                    "code": "AMBIGUOUS_SESSION_KEY",
                    "error": "该渠道存在多条已绑定对话，请使用 --session-key 指定要切换的会话键。",
                    "boundSessions": project_bound_sessions(&bound),
                }));
            }
        }
    };

    if req.set_default {
        if let Err(error) = im::config_store::set_channel_default_session_id(
            &agent_id,
            channel_id,
            Some(target_session_id),
        ) {
            return Json(serde_json::json!({ "ok": false, "error": error }));
        }
        if let Some(app_handle) = crate::logger::get_app_handle() {
            let _ = app_handle.emit("app:config-changed", ());
        }
    }

    let app_handle = crate::logger::get_app_handle();
    match im::session_commands::rebind_channel_session(
        app_handle,
        agents,
        sidecar_manager,
        &agent_id,
        channel_id,
        &resolved_session_key,
        Some(target_session_id),
    )
    .await
    {
        Ok(result) => Json(serde_json::json!({
            "ok": true,
            "mode": "rebind",
            "agentId": result.agent_id,
            "channelId": result.channel_id,
            "sessionKey": result.session_key,
            "sessionId": result.session_id,
            "previousSessionId": result.previous_session_id,
            "changed": result.changed,
            "defaultSessionId": if req.set_default { Some(target_session_id) } else { None },
        })),
        Err(error) => Json(serde_json::json!({
            "ok": false,
            "error": error,
        })),
    }
}

async fn wake_bot_handler(Json(payload): Json<WakeRequest>) -> Json<serde_json::Value> {
    let refs = match find_bot_refs(&payload.bot_id).await {
        Some(refs) => refs,
        None => return Json(serde_json::json!({ "ok": false, "error": "Bot not found" })),
    };

    if let Some(agent_id) = refs.agent_id {
        let agents = match get_agents() {
            Some(agents) => agents,
            None => {
                return Json(serde_json::json!({
                    "ok": false,
                    "error": "Agent state not available"
                }))
            }
        };
        let route = match im::resolve_agent_heartbeat_route(agents, &agent_id).await {
            im::AgentHeartbeatRouteResolution::Target(route) => route,
            im::AgentHeartbeatRouteResolution::NoPrivateTarget => {
                return Json(serde_json::json!({
                    "ok": false,
                    "error": "No private heartbeat target for this Agent"
                }))
            }
            im::AgentHeartbeatRouteResolution::AgentMissing => {
                return Json(serde_json::json!({
                    "ok": false,
                    "error": "Agent not found"
                }))
            }
        };

        if let Some(ref text) = payload.text {
            post_manual_wake_text(&route.router, Some(&route.target.session_key), text).await;
        }

        if let Some(wake_tx) = route.wake_tx {
            let wake = im::types::HeartbeatWake::targeted(
                im::types::WakeReason::Manual,
                route.target.session_key,
            );
            match wake_tx.send(wake).await {
                Ok(_) => Json(serde_json::json!({ "ok": true })),
                Err(e) => Json(serde_json::json!({
                    "ok": false,
                    "error": format!("Wake failed: {}", e)
                })),
            }
        } else {
            Json(serde_json::json!({
                "ok": false,
                "error": "Heartbeat not configured for this Agent"
            }))
        }
    } else {
        if let Some(ref text) = payload.text {
            post_manual_wake_text(&refs.router, None, text).await;
        }

        if let Some(ref wake_tx) = refs.wake_tx {
            match wake_tx
                .send(im::types::HeartbeatWake::new(im::types::WakeReason::Manual))
                .await
            {
                Ok(_) => Json(serde_json::json!({ "ok": true })),
                Err(e) => Json(serde_json::json!({
                    "ok": false,
                    "error": format!("Wake failed: {}", e)
                })),
            }
        } else {
            Json(serde_json::json!({
                "ok": false,
                "error": "Heartbeat not configured for this bot"
            }))
        }
    }
}

// ===== Send Media handler =====

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct SendMediaRequest {
    bot_id: String,
    chat_id: String,
    platform: String,
    file_path: String,
    caption: Option<String>,
}

async fn send_media_handler(Json(req): Json<SendMediaRequest>) -> Json<serde_json::Value> {
    // Get adapter from the bot instance (checks legacy IM bots, then agent channels)
    let adapter: std::sync::Arc<im::AnyAdapter> = match find_bot_adapter(&req.bot_id).await {
        Some(a) => a,
        None => {
            return Json(serde_json::json!({
                "ok": false, "error": format!("Bot not found: {}", req.bot_id)
            }))
        }
    };

    // Read the file
    let path = std::path::Path::new(&req.file_path);
    let filename = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file")
        .to_string();
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");

    let data = match tokio::fs::read(&req.file_path).await {
        Ok(d) => d,
        Err(e) => {
            return Json(serde_json::json!({
                "ok": false, "error": format!("File not found or unreadable: {}", e)
            }))
        }
    };

    let data_len = data.len() as u64;
    let media_type = MediaType::from_extension(ext);

    match media_type {
        MediaType::Image => {
            let size_limit: u64 = 10 * 1024 * 1024;
            if data_len > size_limit {
                return Json(serde_json::json!({
                    "ok": false,
                    "error": format!("Image too large: {:.1} MB (max 10 MB)", data_len as f64 / (1024.0 * 1024.0))
                }));
            }
            ulog_info!(
                "[send-media] Sending image: {} ({} bytes) to {}",
                filename,
                data_len,
                req.chat_id
            );
            match adapter
                .send_photo(&req.chat_id, data, &filename, req.caption.as_deref())
                .await
            {
                Ok(_) => Json(serde_json::json!({
                    "ok": true, "fileName": filename, "fileSize": data_len
                })),
                Err(e) => Json(serde_json::json!({
                    "ok": false, "error": format!("Failed to send photo: {}", e)
                })),
            }
        }
        MediaType::File => {
            let size_limit: u64 = 50 * 1024 * 1024;
            if data_len > size_limit {
                return Json(serde_json::json!({
                    "ok": false,
                    "error": format!("File too large: {:.1} MB (max 50 MB)", data_len as f64 / (1024.0 * 1024.0))
                }));
            }
            let mime = match ext.to_lowercase().as_str() {
                "pdf" => "application/pdf",
                "doc" | "docx" => "application/msword",
                "xls" | "xlsx" => "application/vnd.ms-excel",
                "ppt" | "pptx" => "application/vnd.ms-powerpoint",
                "mp4" => "video/mp4",
                "mp3" => "audio/mpeg",
                "zip" => "application/zip",
                "csv" => "text/csv",
                "json" => "application/json",
                "xml" => "application/xml",
                "html" => "text/html",
                "txt" => "text/plain",
                _ => "application/octet-stream",
            };
            ulog_info!(
                "[send-media] Sending file: {} ({} bytes, {}) to {}",
                filename,
                data_len,
                mime,
                req.chat_id
            );
            match adapter
                .send_file(&req.chat_id, data, &filename, mime, req.caption.as_deref())
                .await
            {
                Ok(_) => Json(serde_json::json!({
                    "ok": true, "fileName": filename, "fileSize": data_len
                })),
                Err(e) => Json(serde_json::json!({
                    "ok": false, "error": format!("Failed to send file: {}", e)
                })),
            }
        }
        MediaType::NonMedia => Json(serde_json::json!({
            "ok": false,
            "error": format!("Unsupported file type: .{} — only images, documents, media, and archives can be sent", ext)
        })),
    }
}

// ===== Task lifecycle responses =====

fn task_lifecycle_success_response(
    projection: task::TaskProjection,
    attempt_ordinal: Option<u32>,
) -> serde_json::Value {
    let task_id = projection.task.id.clone();
    let status = projection.task.status.as_str();
    let next_execution_at = projection.next_execution_at;
    let mut response = serde_json::json!({
        "ok": true,
        "taskId": task_id,
        "status": status,
        "nextExecutionAt": next_execution_at,
        "task": projection,
    });
    if let Some(attempt_ordinal) = attempt_ordinal {
        response["attemptOrdinal"] = serde_json::json!(attempt_ordinal);
    }
    response
}

// ===== Cron Stop handler =====

async fn stop_cron_handler(Json(req): Json<TaskIdRequest>) -> Json<serde_json::Value> {
    let manager = cron_task::get_cron_task_manager();
    if let Err(e) = get_ordinary_cron_task(manager, &req.task_id).await {
        if e == MANAGED_CRON_TASK_ERROR {
            return Json(managed_json_response());
        }
        return Json(serde_json::json!({ "ok": false, "error": e }));
    }
    let stop_options = crate::task_scheduler::TaskStopOptions {
        caller_session_id: req.caller_session_id.clone(),
        caller_execution_id: req.caller_execution_id.clone(),
        abort_current_turn: req.abort_current_turn,
    };
    match manager
        .stop_task_with_options(
            &req.task_id,
            Some("Stopped via admin CLI".to_string()),
            req.actor.unwrap_or(task::TransitionActor::User),
            req.source.or(Some(task::TransitionSource::Cli)),
            &stop_options,
        )
        .await
    {
        Ok((_, stop_outcome)) => {
            let Some(store) = crate::task::get_task_store() else {
                return Json(serde_json::json!({
                    "ok": false,
                    "error": "task store not initialized",
                }));
            };
            let Some(task) = store.get(&req.task_id).await else {
                return Json(serde_json::json!({
                    "ok": false,
                    "error": format!("Task not found: {}", req.task_id),
                }));
            };
            let mut body = task_lifecycle_success_response(
                task::project_task(task).await,
                None,
            );
            body["scheduleStopped"] = serde_json::json!(stop_outcome.schedule_stopped);
            body["currentTurnPreserved"] = serde_json::json!(stop_outcome.current_turn_preserved);
            Json(body)
        }
        Err(e) => Json(serde_json::json!({ "ok": false, "error": e })),
    }
}

// ===== Plugin Management handlers =====

async fn list_plugins_handler() -> Json<serde_json::Value> {
    match bridge::list_openclaw_plugins().await {
        Ok(plugins) => Json(serde_json::json!({ "ok": true, "plugins": plugins })),
        Err(e) => Json(serde_json::json!({ "ok": false, "error": e })),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallPluginRequest {
    npm_spec: String,
}

async fn install_plugin_handler(Json(req): Json<InstallPluginRequest>) -> Json<serde_json::Value> {
    // install_openclaw_plugin requires AppHandle, but Management API doesn't have it.
    // Use the global app handle from logger module.
    let app_handle = match crate::logger::get_app_handle() {
        Some(h) => h,
        None => return Json(serde_json::json!({ "ok": false, "error": "App not initialized" })),
    };
    match bridge::install_openclaw_plugin(app_handle, &req.npm_spec).await {
        Ok(metadata) => Json(serde_json::json!({ "ok": true, "plugin": metadata })),
        Err(e) => Json(serde_json::json!({ "ok": false, "error": e })),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UninstallPluginRequest {
    plugin_id: String,
}

async fn uninstall_plugin_handler(
    Json(req): Json<UninstallPluginRequest>,
) -> Json<serde_json::Value> {
    match bridge::uninstall_openclaw_plugin(&req.plugin_id).await {
        Ok(()) => Json(serde_json::json!({ "ok": true })),
        Err(e) => Json(serde_json::json!({ "ok": false, "error": e })),
    }
}

// ===== Agent Runtime Status handler =====

fn live_channel_uptime_seconds(started_at: std::time::Instant) -> u64 {
    started_at.elapsed().as_secs()
}

async fn agent_runtime_status_handler() -> Json<serde_json::Value> {
    let agents = match get_agents() {
        Some(a) => a,
        None => return Json(serde_json::json!({ "ok": true, "agents": {} })),
    };

    let agents_guard = agents.lock().await;

    // Snapshot data under lock, then drop lock before awaiting health states
    struct AgentSnapshot {
        agent_id: String,
        agent_name: String,
        enabled: bool,
        channels: Vec<ChannelRuntimeSnapshot>,
    }
    struct ChannelRuntimeSnapshot {
        channel_id: String,
        platform_str: String,
        health: std::sync::Arc<im::health::HealthManager>,
        started_at: std::time::Instant,
    }

    let mut snapshots: Vec<AgentSnapshot> = Vec::new();
    for (agent_id, agent) in agents_guard.iter() {
        let mut ch_snapshots = Vec::new();
        for (ch_id, ch) in &agent.channels {
            let platform_str = serde_json::to_value(&ch.bot_instance.platform)
                .and_then(serde_json::from_value::<String>)
                .unwrap_or_else(|_| "unknown".to_string());
            ch_snapshots.push(ChannelRuntimeSnapshot {
                channel_id: ch_id.clone(),
                platform_str,
                health: std::sync::Arc::clone(&ch.bot_instance.health),
                started_at: ch.bot_instance.started_at(),
            });
        }
        snapshots.push(AgentSnapshot {
            agent_id: agent_id.clone(),
            agent_name: agent.config.name.clone(),
            enabled: agent.config.enabled,
            channels: ch_snapshots,
        });
    }
    drop(agents_guard);

    // Now resolve health states without holding the lock
    let mut result = serde_json::Map::new();
    for snap in snapshots {
        let mut channels = Vec::new();
        for ch in &snap.channels {
            let health_state = ch.health.get_state().await;
            let status_str = serde_json::to_value(&health_state.status)
                .and_then(serde_json::from_value::<String>)
                .unwrap_or_else(|_| "unknown".to_string());
            channels.push(serde_json::json!({
                "channelId": ch.channel_id,
                "channelType": ch.platform_str,
                "status": status_str,
                "uptimeSeconds": live_channel_uptime_seconds(ch.started_at),
                "lastMessageAt": health_state.last_message_at,
                "errorMessage": health_state.error_message,
                "activeSessions": health_state.active_sessions.len(),
                "restartCount": health_state.restart_count,
            }));
        }
        result.insert(
            snap.agent_id.clone(),
            serde_json::json!({
                "agentId": snap.agent_id,
                "agentName": snap.agent_name,
                "enabled": snap.enabled,
                "channels": channels,
            }),
        );
    }

    Json(serde_json::json!({ "ok": true, "agents": result }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentReloadConfigRequest {
    agent_id: String,
    patch: im::types::AgentConfigPatch,
}

async fn agent_reload_config_handler(
    Json(req): Json<AgentReloadConfigRequest>,
) -> Json<serde_json::Value> {
    let Some(agents) = get_agents() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "Agent state unavailable"
        }));
    };
    let Some(sidecar_manager) = get_sidecar_state() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "Sidecar manager unavailable"
        }));
    };
    let Some(app_handle) = crate::logger::get_app_handle() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "App not initialized"
        }));
    };

    let agent_id = req.agent_id;
    match im::reload_agent_config_from_disk(
        app_handle,
        agents,
        sidecar_manager,
        agent_id.clone(),
        req.patch,
    )
    .await
    {
        Ok(()) => Json(serde_json::json!({ "ok": true, "agentId": agent_id })),
        Err(error) => Json(serde_json::json!({
            "ok": false,
            "agentId": agent_id,
            "error": error
        })),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentStopChannelsRequest {
    agent_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentStopChannelRequest {
    agent_id: String,
    channel_id: String,
}

async fn agent_stop_channel_handler(
    Json(req): Json<AgentStopChannelRequest>,
) -> Json<serde_json::Value> {
    let Some(agents) = get_agents() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "Agent state unavailable"
        }));
    };
    let Some(sidecar_manager) = get_sidecar_state() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "Sidecar manager unavailable"
        }));
    };
    let Some(app_handle) = crate::logger::get_app_handle() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "App not initialized"
        }));
    };

    match im::stop_agent_channel_runtime(
        app_handle,
        agents,
        sidecar_manager,
        &req.agent_id,
        &req.channel_id,
    )
    .await
    {
        Ok(stopped) => Json(serde_json::json!({
            "ok": true,
            "agentId": req.agent_id,
            "channelId": req.channel_id,
            "stopped": stopped
        })),
        Err(error) => Json(serde_json::json!({
            "ok": false,
            "agentId": req.agent_id,
            "channelId": req.channel_id,
            "error": error
        })),
    }
}

async fn agent_stop_channels_handler(
    Json(req): Json<AgentStopChannelsRequest>,
) -> Json<serde_json::Value> {
    let Some(agents) = get_agents() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "Agent state unavailable"
        }));
    };
    let Some(sidecar_manager) = get_sidecar_state() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "Sidecar manager unavailable"
        }));
    };

    match im::stop_agent_channels_runtime(agents, sidecar_manager, &req.agent_id).await {
        Ok(stopped) => {
            ulog_info!(
                "[management] stopped {} channel(s) for agent {}",
                stopped,
                req.agent_id
            );
            Json(serde_json::json!({
                "ok": true,
                "agentId": req.agent_id,
                "stoppedChannels": stopped
            }))
        }
        Err(error) => Json(serde_json::json!({
            "ok": false,
            "agentId": req.agent_id,
            "error": error
        })),
    }
}

// ===== Bridge Message handler (OpenClaw Channel Plugin → Rust) =====

/// Media attachment from Plugin Bridge (base64-encoded).
/// Classified by the Bridge shim based on MIME type:
///   - "image" → ImAttachmentType::Image (Claude Vision API)
///   - "file"  → ImAttachmentType::File (save to workspace + @path reference)
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BridgeAttachment {
    file_name: String,
    mime_type: String,
    /// base64-encoded file content
    data: String,
    /// "image" | "file"
    attachment_type: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BridgeMessagePayload {
    #[serde(default)]
    source_metadata: im::types::ImSourceMetadata,
    bot_id: String,
    plugin_id: String,
    #[serde(default)]
    request_id: Option<String>,
    #[serde(default)]
    delivery_protocol: Option<crate::im::types::ImDeliveryProtocol>,
    sender_id: String,
    sender_name: Option<String>,
    #[serde(default)]
    account_id: Option<String>,
    text: String,
    chat_type: String, // "direct" | "group"
    chat_id: String,
    message_id: Option<String>,
    #[allow(dead_code)]
    group_id: Option<String>,
    is_mention: Option<bool>,
    /// Human-readable group name from plugin (e.g. GroupSubject in OpenClaw Feishu)
    #[serde(default)]
    group_name: Option<String>,
    /// Thread ID for threaded replies (MessageThreadId in OpenClaw)
    #[serde(default)]
    #[allow(dead_code)]
    thread_id: Option<String>,
    /// Quoted reply text content (ReplyToBody in OpenClaw)
    #[serde(default)]
    reply_to_body: Option<String>,
    /// Group-level custom system prompt from plugin config
    #[serde(default)]
    group_system_prompt: Option<String>,
    /// Media attachments from OpenClaw plugin (images, files, voice, video)
    #[serde(default)]
    attachments: Vec<BridgeAttachment>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BridgeQuestionResponse {
    bot_id: String,
    request_id: String,
    user_id: String,
    answers: Option<std::collections::HashMap<String, String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BridgeInboundMediaPendingPayload {
    bot_id: String,
    #[serde(default)]
    chat_id: Option<String>,
    #[serde(default)]
    sender_id: Option<String>,
    #[serde(default)]
    chat_type: Option<String>,
    #[serde(default)]
    ttl_ms: Option<u64>,
    #[serde(default)]
    count: Option<usize>,
}

async fn handle_bridge_inbound_media_pending(
    Json(payload): Json<BridgeInboundMediaPendingPayload>,
) -> (axum::http::StatusCode, Json<serde_json::Value>) {
    let Some(tx) = im::bridge::get_bridge_media_pending_sender(&payload.bot_id).await else {
        return (
            axum::http::StatusCode::NOT_FOUND,
            Json(serde_json::json!({"ok": false})),
        );
    };
    let source_type = match payload.chat_type.as_deref() {
        Some("group") => Some(im::types::ImSourceType::Group),
        Some("direct" | "private") => Some(im::types::ImSourceType::Private),
        _ => None,
    };
    let ttl = payload
        .ttl_ms
        .map(std::time::Duration::from_millis)
        .unwrap_or(im::inbound_coalesce::MEDIA_INFLIGHT_EXTEND_WINDOW);
    let count = payload
        .count
        .unwrap_or(1)
        .clamp(1, im::inbound_coalesce::MAX_COALESCE_ATTACHMENTS);
    let _ = tx.try_send(im::inbound_coalesce::InboundMediaPending {
        source_type,
        chat_id: payload.chat_id,
        sender_id: payload.sender_id,
        ttl,
        count,
    });
    (
        axum::http::StatusCode::OK,
        Json(serde_json::json!({"ok": true})),
    )
}

async fn handle_bridge_question_response(
    Json(payload): Json<BridgeQuestionResponse>,
) -> (axum::http::StatusCode, Json<serde_json::Value>) {
    let Some(tx) = im::bridge::get_bridge_question_sender(&payload.bot_id).await else {
        return (
            axum::http::StatusCode::NOT_FOUND,
            Json(serde_json::json!({"ok":false})),
        );
    };
    let ok = tx
        .send(im::QuestionCallback {
            request_id: payload.request_id,
            user_id: payload.user_id,
            answers: payload.answers,
            option_index: None,
        })
        .await
        .is_ok();
    (
        if ok {
            axum::http::StatusCode::OK
        } else {
            axum::http::StatusCode::SERVICE_UNAVAILABLE
        },
        Json(serde_json::json!({"ok":ok})),
    )
}

async fn handle_bridge_message(
    Json(payload): Json<BridgeMessagePayload>,
) -> (axum::http::StatusCode, Json<serde_json::Value>) {
    use crate::im::bridge;
    use crate::im::types::{ImAttachment, ImAttachmentType, ImMessage, ImPlatform, ImSourceType};

    // Validate plugin_id: reject empty, path separators, and colons.
    // Note: built-in platform names ("feishu" etc.) are allowed because OpenClaw plugins
    // may legitimately use them as channel IDs (e.g. official Feishu plugin = "feishu").
    // Bridge routing uses botId (UUID), not pluginId, so there's no collision.
    let plugin_id = payload.plugin_id.trim().to_string();
    if plugin_id.is_empty()
        || plugin_id.contains('/')
        || plugin_id.contains('\\')
        || plugin_id.contains(':')
    {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "ok": false,
                "error": format!("Invalid plugin_id: '{}'", plugin_id)
            })),
        );
    }

    let sender = match bridge::get_bridge_sender(&payload.bot_id).await {
        Some(tx) => tx,
        None => {
            return (
                axum::http::StatusCode::NOT_FOUND,
                Json(serde_json::json!({
                    "ok": false,
                    "error": format!("No bridge sender registered for bot_id={}", payload.bot_id)
                })),
            );
        }
    };

    let source_type = if payload.chat_type == "group" {
        ImSourceType::Group
    } else {
        ImSourceType::Private
    };
    // Default: private=true (directed at bot), group=false (only if explicitly flagged)
    let is_mention = payload
        .is_mention
        .unwrap_or(source_type == ImSourceType::Private);

    let request_id = payload
        .request_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    if payload.delivery_protocol.is_some() && request_id.is_none() {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "ok": false,
                "error": "deliveryProtocol requires requestId"
            })),
        );
    }

    // Decode base64 media attachments from Bridge
    let mut im_attachments: Vec<ImAttachment> = Vec::new();
    for att in &payload.attachments {
        use base64::Engine;
        match base64::engine::general_purpose::STANDARD.decode(&att.data) {
            Ok(data) => {
                let attachment_type = if att.attachment_type == "image" {
                    ImAttachmentType::Image
                } else {
                    ImAttachmentType::File
                };
                let mime_type = if matches!(attachment_type, ImAttachmentType::Image) {
                    crate::im::types::normalize_image_mime(&att.mime_type, &data)
                } else {
                    att.mime_type.clone()
                };
                crate::ulog_info!(
                    "[im-bridge] Decoded {} attachment: {} ({}, {} bytes)",
                    att.attachment_type,
                    att.file_name,
                    mime_type,
                    data.len()
                );
                im_attachments.push(ImAttachment {
                    file_name: att.file_name.clone(),
                    mime_type,
                    data,
                    attachment_type,
                });
            }
            Err(e) => {
                crate::ulog_error!(
                    "[im-bridge] Failed to decode base64 for {}: {}",
                    att.file_name,
                    e
                );
            }
        }
    }

    let msg = ImMessage {
        access_admission: None,
        source_metadata: payload.source_metadata,
        chat_id: payload.chat_id,
        message_id: payload
            .message_id
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        text: payload.text,
        sender_id: payload.sender_id,
        sender_name: payload.sender_name,
        account_id: payload.account_id,
        source_type,
        platform: ImPlatform::OpenClaw(plugin_id),
        timestamp: chrono::Utc::now(),
        attachments: im_attachments,
        media_group_id: None,
        is_mention,
        reply_to_bot: false,
        hint_group_name: payload.group_name,
        reply_to_body: payload.reply_to_body,
        group_system_prompt: payload.group_system_prompt,
        request_id: request_id.unwrap_or_default(),
        delivery_protocol: payload.delivery_protocol,
    };

    match sender.send(msg).await {
        Ok(_) => (
            axum::http::StatusCode::OK,
            Json(serde_json::json!({ "ok": true })),
        ),
        Err(e) => (
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({
                "ok": false,
                "error": format!("Failed to send message to processing loop: {}", e)
            })),
        ),
    }
}

// ========================================================================
// Task Center handlers (v0.1.69)
// ========================================================================
//
// These endpoints are called by the Bun Admin API (admin-api.ts), which in
// turn is called by the `agenteam task` CLI. The CLI is the entry point for
// `actor` / `source` audit classification (PRD §10.2.1 caller-inference table):
//
// - `AGENTEAM_SESSION_ID` set in the CLI process → `actor=agent, source=cli`
// - Otherwise (user terminal reading `~/.agenteam/sidecar.port`) →
//   `actor=user, source=cli`
//
// That classification happens in the CLI script itself (knows its own env)
// and is forwarded through the Sidecar. Rust still enforces legal actor/source
// combinations. This is provenance for the trusted local CLI, not a new
// authentication protocol.
// For UI transitions the Tauri command layer stamps `user/ui` authoritatively
// without ever reaching this path.

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskListQuery {
    workspace_id: Option<String>,
    status: Option<String>,
    tag: Option<String>,
    include_deleted: Option<bool>,
}

async fn task_list_handler(Query(q): Query<TaskListQuery>) -> Json<serde_json::Value> {
    let Some(store) = task::get_task_store() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "task store not initialized"
        }));
    };
    let filter = task::TaskListFilter {
        workspace_id: q.workspace_id,
        status: q.status.and_then(|s| parse_status_filter(&s)),
        tag: q.tag,
        include_deleted: q.include_deleted,
        include_managed: None,
    };
    let tasks = store.list(filter).await;
    let tasks = task::project_task_list(tasks).await;
    Json(serde_json::json!({ "ok": true, "tasks": tasks }))
}

fn parse_status_filter(raw: &str) -> Option<task::StatusFilter> {
    if raw.contains(',') {
        let list: Vec<task::TaskStatus> = raw
            .split(',')
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .filter_map(|s| serde_json::from_str(&format!("\"{}\"", s)).ok())
            .collect();
        if list.is_empty() {
            None
        } else {
            Some(task::StatusFilter::Many(list))
        }
    } else {
        serde_json::from_str::<task::TaskStatus>(&format!("\"{}\"", raw.trim()))
            .ok()
            .map(task::StatusFilter::One)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskGetQuery {
    id: String,
}

async fn task_get_handler(Query(q): Query<TaskGetQuery>) -> Json<serde_json::Value> {
    let Some(store) = task::get_task_store() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "task store not initialized"
        }));
    };
    if let Err(error) = store.ensure_legacy_verify_merged(&q.id).await {
        return Json(serde_json::json!({ "ok": false, "error": error }));
    }
    match store.get_ordinary(&q.id).await {
        Ok(t) => {
            // task.md is the single editable contract. Optional legacy paths
            // remain visible for diagnostics only; verify.md has already been
            // merged above before any CLI consumer can observe the Task.
            let docs = match task::build_task_docs(&t.id) {
                Ok(d) => d,
                Err(e) => {
                    return Json(serde_json::json!({
                        "ok": false,
                        "error": format!("failed to build docs paths: {}", e)
                    }));
                }
            };
            let execution = crate::task_scheduler::get_task_scheduler()
                .execution_projection(&t.id)
                .await;
            let trigger_state = if t.effective_trigger().is_command() {
                match store.read_trigger_state(&t.id).await {
                    Ok(state) => Some(state),
                    Err(error) => {
                        return Json(serde_json::json!({ "ok": false, "error": error }));
                    }
                }
            } else {
                None
            };
            let next_execution_at = crate::task_scheduler::next_execution_at(&t)
                .ok()
                .flatten()
                .map(|value| value.timestamp_millis());
            Json(serde_json::json!({
                "ok": true,
                "task": task::TaskWithDocs {
                    wake_activity: crate::task_scheduler::wake::snapshot(&t.id),
                    effective_audience: task::classify_task_audience(&t),
                    notification_destination: im::task_notification::describe_policy(t.notification.as_ref()),
                    task: t,
                    docs,
                    execution_state: execution.as_ref().map(|value| value.state),
                    execution_error: execution.and_then(|value| value.error),
                    trigger_state,
                    next_execution_at,
                }
            }))
        }
        Err(error) => Json(serde_json::json!({ "ok": false, "error": error })),
    }
}

fn task_application_error_response(
    error: crate::task_application::TaskApplicationError,
) -> Json<serde_json::Value> {
    Json(task_error_response_value(error.code(), error.to_string()))
}

fn task_error_response_value(
    fallback_code: crate::task_application::TaskApplicationErrorCode,
    error: String,
) -> serde_json::Value {
    if let Ok(payload) = serde_json::from_str::<serde_json::Value>(&error) {
        if let (Some(code), Some(message)) = (
            payload.get("code").and_then(serde_json::Value::as_str),
            payload.get("message").and_then(serde_json::Value::as_str),
        ) {
            return serde_json::json!({
                "ok": false,
                "code": code,
                "error": message,
            });
        }
    }
    serde_json::json!({
        "ok": false,
        "code": fallback_code,
        "error": error,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskCreateDirectApiRequest {
    #[serde(default)]
    notification_context: Option<task_notifications::SourceContext>,
    #[serde(flatten)]
    input: task::TaskCreateDirectInput,
    #[serde(default)]
    task_md_file: Option<String>,
    #[serde(default)]
    actor: Option<task::TransitionActor>,
    #[serde(default)]
    source: Option<task::TransitionSource>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TaskWorktreeRequest {
    op: String,
    repo_root: std::path::PathBuf,
    lease_id: Option<String>,
    #[serde(default)]
    force: bool,
}

async fn manage_worktree(
    req: TaskWorktreeRequest,
) -> Result<serde_json::Value, crate::task_worktree::Error> {
    use crate::task_worktree::{self, Error};
    use serde_json::json;

    if (req.force && req.op != "release")
        || (req.lease_id.is_some() && matches!(req.op.as_str(), "list" | "reconcile"))
    {
        return Err(Error::InvalidInput);
    }
    let root = req.repo_root;
    if !root.is_absolute()
        || root
            .components()
            .any(|p| p == std::path::Component::ParentDir)
    {
        return Err(Error::InvalidInput);
    }
    let join_error = |e: tokio::task::JoinError| Error::Storage(e.to_string());
    let prune = match req.op.as_str() {
        "list" => {
            return tokio::task::spawn_blocking(move || {
                task_worktree::list(&root).map(|leases| json!({"ok": true, "leases": leases}))
            })
            .await
            .map_err(join_error)?
        }
        "reconcile" => {
            return tokio::task::spawn_blocking(move || {
                task_worktree::reconcile(&root).map(|report| json!({"ok": true, "report": report}))
            })
            .await
            .map_err(join_error)?
        }
        "prune-stale" => true,
        "release" => false,
        _ => return Err(Error::InvalidInput),
    };
    let id = req.lease_id.ok_or(Error::InvalidInput)?;
    let repo = root.clone();
    let lease = tokio::task::spawn_blocking(move || task_worktree::list(&repo))
        .await
        .map_err(join_error)??
        .into_iter()
        .find(|lease| lease.lease_id == id)
        .ok_or(Error::UnknownLease)?;
    let _control = crate::task_scheduler::acquire_task_control(&lease.task_id).await;
    let store = task::get_task_store().ok_or(Error::TaskBusy)?;
    if crate::task_scheduler::get_task_scheduler()
        .is_executing(&lease.task_id)
        .await
        || store.get(&lease.task_id).await.is_some_and(|t| {
            matches!(
                t.status,
                task::TaskStatus::Running | task::TaskStatus::Verifying
            )
        })
    {
        return Err(Error::TaskBusy);
    }
    tokio::task::spawn_blocking(move || {
        if prune {
            task_worktree::prune_stale(&root, &lease)
        } else {
            task_worktree::release(&root, &lease, req.force)
        }
    })
    .await
    .map_err(join_error)??;
    Ok(json!({"ok": true, "leaseId": id}))
}

async fn task_worktree_handler(Json(req): Json<TaskWorktreeRequest>) -> Json<serde_json::Value> {
    Json(match manage_worktree(req).await {
        Ok(data) => data,
        Err(error) => serde_json::json!({
            "ok": false, "code": "task_worktree_error", "error": format!("{error:?}"), "reason": error
        }),
    })
}

async fn task_create_direct_handler(
    headers: HeaderMap,
    Json(mut req): Json<TaskCreateDirectApiRequest>,
) -> Json<serde_json::Value> {
    if let Some(candidate_path) = req.task_md_file.as_deref() {
        match task::read_owned_discussion_candidate(candidate_path) {
            Ok(Some(current_content)) => req.input.task_md_content = current_content,
            Ok(None) => {}
            Err(error) => {
                return Json(serde_json::json!({
                    "ok": false,
                    "code": "invalid_task_discussion_candidate",
                    "error": error,
                }));
            }
        }
    }
    let application = match crate::task_application::TaskApplication::from_globals() {
        Ok(application) => application,
        Err(error) => return task_application_error_response(error),
    };
    let context = match task_notifications::creation_context(&headers, req.notification_context).await {
        Ok(context) => context,
        Err(error) => return Json(serde_json::json!({"ok":false,"error":error})),
    };
    match application
        .create_direct_with_context(
            req.input,
            req.actor.unwrap_or(task::TransitionActor::User),
            req.source.or(Some(task::TransitionSource::Cli)),
            context,
        )
        .await
    {
        Ok(task) => Json(serde_json::json!({
            "ok": true,
            "task": task::project_task(task).await,
        })),
        Err(error) => task_application_error_response(error),
    }
}


#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskUpdateApiRequest {
    continuity: Option<task::ContinuityAction>,
    #[serde(flatten)]
    input: task::TaskUpdateInput,
    notification_context: Option<task_notifications::SourceContext>,
}
async fn task_update_handler(
    headers: HeaderMap,
    Json(raw): Json<serde_json::Value>,
) -> (StatusCode, Json<serde_json::Value>) {
    if !raw["continuity"].is_null() && raw.as_object().is_some_and(|object| {
        object.keys().any(|key| !matches!(key.as_str(), "id" | "continuity" | "notificationContext"))
    }) {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({
            "ok": false, "error": "continuity must be submitted separately from Task updates"
        })));
    }
    let Ok(request) = serde_json::from_value::<TaskUpdateApiRequest>(raw) else {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"ok":false,"error":"Invalid Task update"})));
    };
    (StatusCode::OK, apply_task_update(headers, request).await)
}

async fn apply_task_update(headers: HeaderMap, request: TaskUpdateApiRequest) -> Json<serde_json::Value> {
    let mut input = request.input;
    if let Some(action) = request.continuity {
        let Some(store) = task::get_task_store() else {
            return Json(serde_json::json!({"ok":false,"error":"Task store unavailable"}));
        };
        // The Sidecar adds notificationContext even to CLI evidence updates.
        // Resolve its generation to a live session, never trust a supplied actor.
        let principal = match request.notification_context {
            Some(context) => match channel_messaging::caller(&headers, &context.sidecar_id) {
                Ok(source) => task::EvidencePrincipal::Agent(source.product_session_id),
                Err(error) => return Json(serde_json::json!({"ok":false,"error":error})),
            },
            None => task::EvidencePrincipal::Api,
        };
        return match store.change_continuity(&input.id, action, principal).await {
            Ok(row) => Json(serde_json::json!({"ok":true,"task":task::project_task(row).await})),
            Err(error) => Json(serde_json::json!({"ok":false,"error":error})),
        };
    }
    if let Err(error) = task_notifications::validate_update(&headers, request.notification_context, &mut input).await { return Json(serde_json::json!({"ok":false,"error":error})); }

    let application = match crate::task_application::TaskApplication::from_globals() {
        Ok(application) => application,
        Err(error) => return task_application_error_response(error),
    };
    // Reuses `TaskStore::update`, which:
    //   * rejects updates on Running/Verifying tasks (state-machine guard),
    //   * applies mode-transition hygiene (clearing recurring fields when
    //     `executionMode` flips to Once etc.),
    //   * projects schedule/notification/override changes back to the linked
    //     CronTask via `update_task_fields`, so a CLI patch like
    //     `--intervalMinutes 180` actually re-arms the scheduler.
    match application.update_ordinary(input).await {
        Ok(task) => {
            let docs = match task::build_task_docs(&task.id) {
                Ok(d) => d,
                // Doc dir absence is non-fatal — surface the task without
                // docs paths so the caller still sees the update result.
                Err(_) => task::TaskDocs {
                    dir: String::new(),
                    task_md: String::new(),
                    verify_md: None,
                    progress_md: None,
                    alignment_md: None,
                },
            };
            let execution = crate::task_scheduler::get_task_scheduler()
                .execution_projection(&task.id)
                .await;
            let trigger_state = if task.effective_trigger().is_command() {
                match task::get_task_store()
                    .expect("TaskStore initialized for management API")
                    .read_trigger_state(&task.id)
                    .await
                {
                    Ok(state) => Some(state),
                    Err(error) => {
                        return Json(serde_json::json!({ "ok": false, "error": error }));
                    }
                }
            } else {
                None
            };
            let next_execution_at = crate::task_scheduler::next_execution_at(&task)
                .ok()
                .flatten()
                .map(|value| value.timestamp_millis());
            Json(serde_json::json!({
                "ok": true,
                "task": task::TaskWithDocs {
                    wake_activity: crate::task_scheduler::wake::snapshot(&task.id),
                    effective_audience: task::classify_task_audience(&task),
                    notification_destination: im::task_notification::describe_policy(task.notification.as_ref()),
                    task,
                    docs,
                    execution_state: execution.as_ref().map(|value| value.state),
                    execution_error: execution.and_then(|value| value.error),
                    trigger_state,
                    next_execution_at,
                },
            }))
        }
        Err(error) => task_application_error_response(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskTriggerValidateRequest {
    trigger: crate::task_trigger::TaskTrigger,
}

async fn task_trigger_validate_handler(
    Json(input): Json<TaskTriggerValidateRequest>,
) -> Json<serde_json::Value> {
    match crate::task_trigger::validate_task_trigger(&input.trigger) {
        Ok(()) => Json(serde_json::json!({ "ok": true, "trigger": input.trigger })),
        Err(error) => Json(serde_json::json!({ "ok": false, "error": error })),
    }
}

fn deserialize_present_nullable_map<'de, D>(
    deserializer: D,
) -> Result<Option<Option<serde_json::Map<String, serde_json::Value>>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<serde_json::Map<String, serde_json::Value>>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskTriggerTestRequest {
    #[serde(default)]
    task_id: Option<String>,
    #[serde(default)]
    trigger: Option<crate::task_trigger::TaskTrigger>,
    #[serde(default)]
    workspace_path: Option<String>,
    #[serde(default, deserialize_with = "deserialize_present_nullable_map")]
    checkpoint: Option<Option<serde_json::Map<String, serde_json::Value>>>,
}

async fn task_trigger_test_handler(
    Json(input): Json<TaskTriggerTestRequest>,
) -> Json<serde_json::Value> {
    let scheduler = crate::task_scheduler::get_task_scheduler();
    let result = match (input.task_id, input.trigger, input.workspace_path) {
        (Some(task_id), None, None) => scheduler.test_trigger(&task_id, input.checkpoint).await,
        (None, Some(trigger), Some(workspace_path)) => {
            scheduler
                .test_trigger_spec(
                    None,
                    trigger,
                    workspace_path,
                    input.checkpoint.flatten(),
                    0,
                    None,
                )
                .await
        }
        _ => {
            return Json(serde_json::json!({
                "ok": false,
                "error": "provide either taskId or trigger + workspacePath"
            }));
        }
    };
    match result {
        Ok(result) => Json(serde_json::json!({ "ok": true, "result": result })),
        Err(result) => Json(serde_json::json!({
            "ok": false,
            "error": result.error.message,
            "result": result,
        })),
    }
}

#[derive(Debug, Deserialize)]
struct TaskTriggerActionRequest {
    id: String,
}

async fn task_check_now_handler(
    Json(input): Json<TaskTriggerActionRequest>,
) -> Json<serde_json::Value> {
    match crate::task_scheduler::get_task_scheduler()
        .check_now(&input.id)
        .await
    {
        Ok(result)
            if result.outcome == Some(crate::task_trigger::TaskTriggerRuntimeOutcome::Error) =>
        {
            let message = result
                .state
                .last_error
                .as_ref()
                .map(|error| error.message.as_str())
                .unwrap_or("Detector check failed");
            Json(serde_json::json!({
                "ok": false,
                "code": "detector_check_failed",
                "error": message,
                "result": result,
            }))
        }
        Ok(result) => Json(serde_json::json!({ "ok": true, "result": result })),
        Err(error) => Json(serde_json::json!({ "ok": false, "error": error })),
    }
}

async fn task_reset_checkpoint_handler(
    Json(input): Json<TaskTriggerActionRequest>,
) -> Json<serde_json::Value> {
    match crate::task_scheduler::get_task_scheduler()
        .reset_checkpoint(&input.id)
        .await
    {
        Ok(state) => Json(serde_json::json!({ "ok": true, "state": state })),
        Err(error) => Json(serde_json::json!({ "ok": false, "error": error })),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskUpdateStatusApiRequest {
    id: String,
    status: task::TaskStatus,
    #[serde(default)]
    message: Option<String>,
    /// Caller-declared actor. CLI from AI subprocess → "agent"; user terminal → "user".
    actor: task::TransitionActor,
    /// Caller-declared source. Usually "cli" from this endpoint; scheduler /
    /// watchdog / crash paths don't use HTTP.
    #[serde(default)]
    source: Option<task::TransitionSource>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskTurnAuthorizeRequest {
    task_id: String,
    queue_id: String,
    session_id: String,
}

async fn task_turn_authorize_handler(
    headers: HeaderMap,
    Json(req): Json<TaskTurnAuthorizeRequest>,
) -> Json<serde_json::Value> {
    let task_id = req.task_id.trim();
    let queue_id = req.queue_id.trim();
    let session_id = req.session_id.trim();
    if task_id.is_empty() || queue_id.is_empty() || session_id.is_empty() {
        return Json(serde_json::json!({
            "ok": false,
            "code": "invalid_request",
            "error": "taskId, queueId, and sessionId are required",
        }));
    }
    let generation = match request_sidecar_generation(&headers) {
        Ok(generation) => generation,
        Err(response) => return response,
    };
    let Some(sidecars) = get_sidecar_state() else {
        return Json(serde_json::json!({
            "ok": false,
            "code": "management_unavailable",
            "error": "Sidecar manager is not initialized",
        }));
    };
    let generation_is_current = match sidecars.lock() {
        Ok(manager) => manager.is_live(session_id, generation),
        Err(error) => {
            return Json(serde_json::json!({
                "ok": false,
                "code": "management_unavailable",
                "error": format!("Sidecar lock poisoned: {error}"),
            }));
        }
    };
    if !generation_is_current {
        return Json(serde_json::json!({
            "ok": false,
            "code": "stale_sidecar",
            "error": "Task dispatch came from a stale Sidecar",
        }));
    }
    if !crate::task_scheduler::get_task_scheduler()
        .authorize_dispatch(task_id, queue_id)
        .await
    {
        return Json(serde_json::json!({
            "ok": false,
            "code": "task_dispatch_canceled",
            "error": "Task execution was canceled before dispatch",
        }));
    }
    if let Some(task) = match task::get_task_store() {
        Some(store) => store.get(task_id).await,
        None => None,
    }
    .filter(|task| task.managed_kind.as_deref() == Some(task::MANAGED_KIND_KNOWLEDGE_CURATOR))
    {
        let authorized = crate::task_scheduler::get_task_scheduler()
            .authorizes_exact_session(task_id, queue_id, session_id)
            .await;
        let knowledge = crate::logger::get_app_handle().and_then(|app| {
            app.try_state::<std::sync::Arc<crate::knowledge::store::KnowledgeStore>>()
                .map(|store| std::sync::Arc::clone(store.inner()))
        });
        if let (true, Some(store)) = (authorized, knowledge) {
            if let Ok(Ok(kb_id)) = tokio::task::spawn_blocking(move || {
                crate::knowledge::curator_task::validate_execution(&store, &task)
            })
            .await
            {
                return Json(serde_json::json!({ "ok": true, "curatorKnowledgeBaseId": kb_id }));
            }
        }
        return Json(serde_json::json!({
            "ok": false,
            "code": "task_dispatch_canceled",
            "error": "Curator Task no longer owns this library and Session",
        }));
    }
    Json(serde_json::json!({ "ok": true }))
}

async fn task_turn_admitted_handler(
    headers: HeaderMap,
    Json(req): Json<TaskTurnAuthorizeRequest>,
) -> Json<serde_json::Value> {
    let generation = match request_sidecar_generation(&headers) {
        Ok(generation) => generation,
        Err(response) => return response,
    };
    let Some(sidecars) = get_sidecar_state() else {
        return Json(
            serde_json::json!({ "ok": false, "error": "Sidecar manager is not initialized" }),
        );
    };
    let live = sidecars
        .lock()
        .map(|manager| manager.is_live(&req.session_id, generation))
        .unwrap_or(false);
    if !live {
        return Json(serde_json::json!({
            "ok": false,
            "code": "stale_sidecar",
            "error": "Task admission came from a stale Sidecar",
        }));
    }
    match crate::task_scheduler::get_task_scheduler()
        .confirm_turn_admitted(&req.task_id, &req.queue_id, &req.session_id)
        .await
    {
        Ok(true) => Json(serde_json::json!({ "ok": true })),
        Ok(false) => Json(serde_json::json!({
            "ok": false,
            "code": "stale_execution",
            "error": "Task admission no longer belongs to the active execution",
        })),
        Err(error) => Json(serde_json::json!({ "ok": false, "error": error })),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskCommentsQuery {
    id: String,
    before: Option<String>,
    limit: Option<usize>,
}

async fn task_runs_handler(Query(query): Query<RunsQuery>) -> Json<serde_json::Value> {
    let Some(store) = crate::task::get_task_store() else {
        return Json(serde_json::json!({ "ok": false, "error": "Task store is not initialized" }));
    };
    if let Err(error) = store.get_ordinary(&query.task_id).await {
        return Json(task_error_response_value(
            crate::task_application::TaskApplicationErrorCode::MutationFailed,
            error,
        ));
    }
    // Read authority is TaskStore, including retained deleted Task metadata.
    let runs = cron_task::read_cron_runs(&query.task_id, query.limit.unwrap_or(20));
    Json(serde_json::json!({ "ok": true, "runs": runs }))
}

async fn task_comments_handler(Query(query): Query<TaskCommentsQuery>) -> Json<serde_json::Value> {
    let Some(store) = crate::task::get_task_store() else {
        return Json(serde_json::json!({ "ok": false, "error": "task store not initialized" }));
    };
    match store
        .list_comments(
            &query.id,
            query.before.as_deref(),
            query.limit.unwrap_or(50),
        )
        .await
    {
        Ok(page) => Json(serde_json::json!({ "ok": true, "page": page })),
        Err(error) => Json(task_error_response_value(
            crate::task_application::TaskApplicationErrorCode::MutationFailed,
            error,
        )),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskAgentCommentRequest {
    id: String,
    body: String,
    session_id: String,
    reply_to_comment_id: Option<String>,
}

async fn task_comment_handler(
    headers: HeaderMap,
    Json(req): Json<TaskAgentCommentRequest>,
) -> Json<serde_json::Value> {
    let generation = match request_sidecar_generation(&headers) {
        Ok(generation) => generation,
        Err(response) => return response,
    };
    let Some(sidecars) = get_sidecar_state() else {
        return Json(serde_json::json!({
            "ok": false,
            "code": "management_unavailable",
            "error": "Sidecar manager is not initialized",
        }));
    };
    let live = sidecars
        .lock()
        .map(|manager| manager.is_live(&req.session_id, generation))
        .unwrap_or(false);
    if !live {
        return Json(serde_json::json!({
            "ok": false,
            "code": "stale_sidecar",
            "error": "Task comment came from a stale Sidecar",
        }));
    }
    let application = match crate::task_application::TaskApplication::from_globals() {
        Ok(application) => application,
        Err(error) => return task_application_error_response(error),
    };
    match application
        .append_agent_comment(
            &req.id,
            &req.session_id,
            &req.body,
            req.reply_to_comment_id.as_deref(),
        )
        .await
    {
        Ok(comment) => Json(serde_json::json!({ "ok": true, "comment": comment })),
        Err(error) => task_application_error_response(error),
    }
}

async fn task_update_status_handler(
    Json(req): Json<TaskUpdateStatusApiRequest>,
) -> Json<serde_json::Value> {
    let application = match crate::task_application::TaskApplication::from_globals() {
        Ok(application) => application,
        Err(error) => return task_application_error_response(error),
    };
    match application
        .update_status_ordinary(task::TaskUpdateStatusInput {
            id: req.id,
            status: req.status,
            message: req.message,
            actor: req.actor,
            source: req.source.or(Some(task::TransitionSource::Cli)),
        })
        .await
    {
        Ok(result) => {
            let mut response = serde_json::json!({
                "ok": true,
                "task": task::project_task(result.task).await,
            });
            if let Some(transition) = result.transition {
                response["transition"] =
                    serde_json::to_value(transition).unwrap_or(serde_json::Value::Null);
            }
            Json(response)
        }
        Err(error) => task_application_error_response(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskAppendSessionApiRequest {
    id: String,
    session_id: String,
}

async fn task_append_session_handler(
    Json(req): Json<TaskAppendSessionApiRequest>,
) -> Json<serde_json::Value> {
    let application = match crate::task_application::TaskApplication::from_globals() {
        Ok(application) => application,
        Err(error) => return task_application_error_response(error),
    };
    match application
        .append_session_ordinary(&req.id, &req.session_id)
        .await
    {
        Ok(task) => Json(serde_json::json!({ "ok": true, "task": task })),
        Err(error) => task_application_error_response(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskArchiveApiRequest {
    id: String,
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    actor: Option<task::TransitionActor>,
    #[serde(default)]
    source: Option<task::TransitionSource>,
}

async fn task_archive_handler(Json(req): Json<TaskArchiveApiRequest>) -> Json<serde_json::Value> {
    let application = match crate::task_application::TaskApplication::from_globals() {
        Ok(application) => application,
        Err(error) => return task_application_error_response(error),
    };
    match application
        .archive_ordinary_with_origin(
            &req.id,
            req.message,
            req.actor.unwrap_or(task::TransitionActor::User),
            req.source.or(Some(task::TransitionSource::Cli)),
        )
        .await
    {
        Ok(task) => Json(serde_json::json!({
            "ok": true,
            "task": task::project_task(task).await,
        })),
        Err(error) => task_application_error_response(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskDeleteApiRequest {
    id: String,
    #[serde(default)]
    actor: Option<task::TransitionActor>,
    #[serde(default)]
    source: Option<task::TransitionSource>,
}

async fn task_delete_handler(Json(req): Json<TaskDeleteApiRequest>) -> Json<serde_json::Value> {
    let application = match crate::task_application::TaskApplication::from_globals() {
        Ok(application) => application,
        Err(error) => return task_application_error_response(error),
    };
    match application
        .delete_ordinary_with_origin(
            &req.id,
            req.actor.unwrap_or(task::TransitionActor::User),
            req.source.or(Some(task::TransitionSource::Cli)),
        )
        .await
    {
        Ok(()) => Json(serde_json::json!({
            "ok": true,
            "taskId": req.id,
            "status": "deleted",
            "nextExecutionAt": serde_json::Value::Null,
            "task": {
                "id": req.id,
                "status": "deleted",
                "deleted": true,
                "nextExecutionAt": serde_json::Value::Null,
            },
        })),
        Err(error) => task_application_error_response(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThoughtListQuery {
    tag: Option<String>,
    query: Option<String>,
    limit: Option<usize>,
    /// `active` (default) / `archived` / `all`. CLI parity with v0.2.16
    /// archive feature so `agenteam thought list --archived` works.
    archived: Option<String>,
}

async fn thought_list_handler(Query(q): Query<ThoughtListQuery>) -> Json<serde_json::Value> {
    let Some(store) = crate::record::get_record_store() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "record store not initialized"
        }));
    };
    let archive_mode = match q.archived.as_deref() {
        Some("archived") => Some(thought::ThoughtArchiveFilter::Archived),
        Some("all") => Some(thought::ThoughtArchiveFilter::All),
        // Missing or "active" → default Active behavior; anything else
        // we ignore rather than 400 so a typo doesn't surface as a hard
        // CLI failure.
        _ => Some(thought::ThoughtArchiveFilter::Active),
    };
    let thoughts = store
        .list_full(
            thought::ThoughtListFilter {
                tag: q.tag,
                query: q.query,
                limit: q.limit,
                archived: archive_mode,
            }
            .into(),
        )
        .await
        .into_iter()
        .filter(|r| crate::privacy::OutboundMemoryGate::record(&r.id))
        .map(thought::Thought::try_from)
        .collect::<Result<Vec<_>, _>>();
    match thoughts {
        Ok(thoughts) => Json(crate::privacy::OutboundMemoryGate::json(serde_json::json!({ "ok": true, "thoughts": thoughts }))),
        Err(error) => Json(serde_json::json!({ "ok": false, "error": error })),
    }
}

async fn thought_create_handler(
    Json(input): Json<thought::ThoughtCreateInput>,
) -> Json<serde_json::Value> {
    let Some(store) = crate::record::get_record_store() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "record store not initialized"
        }));
    };
    match store
        .create_text(crate::record::TextRecordCreateInput {
            content: input.content,
            images: input.images,
        })
        .await
    {
        Ok(record) => {
            crate::record_analytics::emit_record_create(
                &record,
                crate::record_analytics::AnalyticsSource::CliAgent,
                crate::record_analytics::AnalyticsSurface::Unknown,
            );
            match thought::Thought::try_from(record) {
                Ok(thought) => Json(crate::privacy::OutboundMemoryGate::json(serde_json::json!({ "ok": true, "thought": thought }))),
                Err(error) => Json(serde_json::json!({ "ok": false, "error": error })),
            }
        }
        Err(e) => Json(serde_json::json!({ "ok": false, "error": e })),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordListQuery {
    kind: Option<String>,
    tag: Option<String>,
    query: Option<String>,
    limit: Option<usize>,
    archived: Option<String>,
}

async fn record_list_handler(Query(query): Query<RecordListQuery>) -> Json<serde_json::Value> {
    let Some(store) = crate::record::get_record_store() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "record store not initialized"
        }));
    };
    let kind = match query.kind.as_deref() {
        Some("text") => Some(crate::record::RecordKind::Text),
        Some("audio") => Some(crate::record::RecordKind::Audio),
        Some(_) => {
            return Json(serde_json::json!({
                "ok": false,
                "error": "record kind must be text or audio"
            }));
        }
        None => None,
    };
    let archived = match query.archived.as_deref() {
        Some("archived") => Some(crate::record::RecordArchiveFilter::Archived),
        Some("all") => Some(crate::record::RecordArchiveFilter::All),
        _ => Some(crate::record::RecordArchiveFilter::Active),
    };
    let records = store
        .list(crate::record::RecordListFilter {
            kind,
            tag: query.tag,
            query: query.query,
            limit: query.limit,
            archived,
        })
        .await;
    let records: Vec<_> = records.into_iter().filter(|r| crate::privacy::OutboundMemoryGate::record(&r.id)).collect();
    Json(crate::privacy::OutboundMemoryGate::json(serde_json::json!({ "ok": true, "records": records })))
}

#[derive(Deserialize)]
struct RecordIdInput {
    id: String,
}

async fn record_get_handler(Query(input): Query<RecordIdInput>) -> Json<serde_json::Value> {
    let Some(store) = crate::record::get_record_store() else {
        return Json(
            serde_json::json!({ "ok": false, "error": "Record store is not initialized" }),
        );
    };
    match store.get(&input.id).await.filter(|r| crate::privacy::OutboundMemoryGate::record(&r.id)) {
        Some(record) => Json(crate::privacy::OutboundMemoryGate::json(serde_json::json!({ "ok": true, "record": record }))),
        None => Json(
            serde_json::json!({ "ok": false, "code": "not_found", "error": "Record not found" }),
        ),
    }
}

async fn record_delete_handler(Json(input): Json<RecordIdInput>) -> Json<serde_json::Value> {
    let Some(store) = crate::record::get_record_store() else {
        return Json(
            serde_json::json!({ "ok": false, "error": "Record store is not initialized" }),
        );
    };
    let Some(record) = store.get(&input.id).await else {
        return Json(
            serde_json::json!({ "ok": false, "code": "not_found", "error": "Record not found" }),
        );
    };
    if let Some(speech) = crate::speech_recognition::global() {
        if let Err(error) = speech.cancel_record_processing(&input.id).await {
            return Json(serde_json::json!({ "ok": false, "error": error }));
        }
    }
    match store.delete(&input.id).await {
        Ok(()) => {
            crate::record_analytics::emit_record_use(
                &record,
                crate::record_analytics::RecordUseOperation::Delete,
                crate::record_analytics::AnalyticsSource::CliAgent,
                crate::record_analytics::AnalyticsSurface::Unknown,
            );
            Json(serde_json::json!({ "ok": true, "id": input.id }))
        }
        Err(error) => Json(serde_json::json!({ "ok": false, "error": error })),
    }
}

async fn record_create_handler(
    Json(input): Json<crate::record::TextRecordCreateInput>,
) -> Json<serde_json::Value> {
    let Some(store) = crate::record::get_record_store() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "record store not initialized"
        }));
    };
    match store.create_text(input).await {
        Ok(record) => {
            crate::record_analytics::emit_record_create(
                &record,
                crate::record_analytics::AnalyticsSource::CliAgent,
                crate::record_analytics::AnalyticsSurface::Unknown,
            );
            Json(crate::privacy::OutboundMemoryGate::json(serde_json::json!({ "ok": true, "record": record })))
        }
        Err(error) => Json(serde_json::json!({ "ok": false, "error": error })),
    }
}

// ========================================================================
// Task Center execution handlers (v0.1.69)
// ========================================================================

/// PRD §10.2.2 `POST /api/task/run` — trigger execution of an existing Task.
///
/// The Task row is the sole scheduling authority. Starting persists Running,
/// then arms the in-memory Task scheduler from that committed row.
async fn task_run_handler(Json(req): Json<TaskIdApiRequest>) -> Json<serde_json::Value> {
    let application = match crate::task_application::TaskApplication::from_globals() {
        Ok(application) => application,
        Err(error) => return task_application_error_response(error),
    };
    match application
        .run_ordinary_with_origin(
            &req.id,
            req.actor.unwrap_or(task::TransitionActor::User),
            req.source.or(Some(task::TransitionSource::Cli)),
        )
        .await
    {
        Ok(result) => {
            let mut response = task_lifecycle_success_response(
                task::project_task(result.task).await,
                result.attempt_ordinal,
            );
            response["changed"] = serde_json::json!(result.changed);
            Json(response)
        }
        Err(error) => task_application_error_response(error),
    }
}

/// Force one AI turn through the ordinary Task execution claim while leaving
/// schedule anchors and command Detector checkpoint state untouched.
async fn task_run_now_handler(Json(req): Json<TaskIdApiRequest>) -> Json<serde_json::Value> {
    let Some(store) = task::get_task_store() else {
        return Json(serde_json::json!({ "ok": false, "error": "task store not initialized" }));
    };
    if let Err(error) = store.get_ordinary(&req.id).await {
        return Json(serde_json::json!({ "ok": false, "error": error }));
    }
    match crate::task_scheduler::get_task_scheduler()
        .trigger_now(&req.id)
        .await
    {
        Ok(session_id) => Json(serde_json::json!({
            "ok": true,
            "taskId": req.id,
            "sessionId": session_id,
        })),
        Err(error) => Json(serde_json::json!({ "ok": false, "error": error })),
    }
}

/// PRD §10.2.2 `POST /api/task/rerun` — reset the status back to `todo` (via
/// a proper audited transition) then invoke the `run` flow. Used when a task
/// is stuck in `blocked` / `stopped` / `done` / `archived` and the user wants
/// to try again from scratch.
async fn task_rerun_handler(Json(req): Json<TaskIdApiRequest>) -> Json<serde_json::Value> {
    let application = match crate::task_application::TaskApplication::from_globals() {
        Ok(application) => application,
        Err(error) => return task_application_error_response(error),
    };
    match application
        .rerun_ordinary_with_origin(
            &req.id,
            req.actor.unwrap_or(task::TransitionActor::User),
            req.source.or(Some(task::TransitionSource::Cli)),
        )
        .await
    {
        Ok(result) => {
            let mut response = task_lifecycle_success_response(
                task::project_task(result.task).await,
                result.attempt_ordinal,
            );
            response["changed"] = serde_json::json!(result.changed);
            Json(response)
        }
        Err(error) => task_application_error_response(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskReadDocQuery {
    id: String,
    /// `task` | `verify` | `progress` — the md filename stem.
    doc: String,
}

/// `GET /api/task/read-doc?id=&doc=` — used by the `agenteam task show-doc`
/// CLI so Agents running in a workspace can read a Task's markdown without
/// hardcoding the filesystem path (task docs live in the user profile dir
/// after v0.1.69, not in the workspace).
async fn task_read_doc_handler(
    axum::extract::Query(q): axum::extract::Query<TaskReadDocQuery>,
) -> Json<serde_json::Value> {
    let Some(store) = task::get_task_store() else {
        return Json(serde_json::json!({ "ok": false, "error": "task store not initialized" }));
    };
    let ta = match store.get_ordinary(&q.id).await {
        Ok(task) => task,
        Err(error) => return Json(serde_json::json!({ "ok": false, "error": error })),
    };
    // Delegate to `task::task_doc_filename` so the Management API, Tauri
    // IPC, and any future doc-reading surface all share one whitelist —
    // preventing the v0.1.69 drift where Management accepted `alignment`
    // but Tauri IPC rejected it.
    let filename = match task::task_doc_filename(&q.doc) {
        Ok(f) => f,
        Err(e) => return Json(serde_json::json!({ "ok": false, "error": e })),
    };
    let dir = match task::task_docs_dir(&ta.id) {
        Ok(p) => p,
        Err(e) => return Json(serde_json::json!({ "ok": false, "error": e })),
    };
    let path = dir.join(filename);
    match std::fs::read_to_string(&path) {
        Ok(content) => Json(serde_json::json!({ "ok": true, "content": content })),
        // Missing file is not an error for the CLI — it means "no doc yet".
        // We still 200 and return empty content so scripting is idempotent.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Json(serde_json::json!({ "ok": true, "content": "" }))
        }
        Err(e) => Json(serde_json::json!({
            "ok": false,
            "error": format!("read {}: {}", filename, e),
        })),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskWriteDocRequest {
    id: String,
    /// Only `task` is writable; other documents are legacy read surfaces.
    doc: String,
    content: String,
}

/// `POST /api/task/write-doc` — write the canonical `task.md` for a Task.
/// Delegates to `TaskStore::write_doc`, which enforces the running/verifying
/// lock atomically with the file write (PRD §9.4). `progress.md` is
/// explicitly rejected here — only the runtime agent appends to it.
async fn task_write_doc_handler(Json(req): Json<TaskWriteDocRequest>) -> Json<serde_json::Value> {
    let Some(store) = task::get_task_store() else {
        return Json(serde_json::json!({ "ok": false, "error": "task store not initialized" }));
    };
    if req.doc != "task" {
        let filename = match task::task_doc_filename(&req.doc) {
            Ok(filename) => filename,
            Err(error) => return Json(serde_json::json!({ "ok": false, "error": error })),
        };
        return Json(serde_json::json!({
            "ok": false,
            "error": format!("{} is a read-only legacy document; edit task.md instead", filename),
        }));
    }
    if let Err(error) = store.get_ordinary(&req.id).await {
        return Json(serde_json::json!({ "ok": false, "error": error }));
    }
    match store.write_doc(&req.id, "task.md", &req.content).await {
        Ok(()) => Json(serde_json::json!({ "ok": true })),
        Err(e) => Json(serde_json::json!({ "ok": false, "error": e })),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskIdApiRequest {
    id: String,
    #[serde(default)]
    actor: Option<task::TransitionActor>,
    #[serde(default)]
    source: Option<task::TransitionSource>,
}

// ============================================================================
// IM Mirror — fan out desktop-driven session activity to a bound IM channel
// (PRD 0.2.14 Phase C).
//
// Sidecar calls this AFTER persisting a desktop user message and AFTER each
// AI text block completes. Rust looks up which IM channel currently binds
// `sessionId` (via `peer_sessions[*].session_id == sessionId`) and forwards
// the text (with `👤 桌面端用户消息` prefix for `role: user`, plain for
// `role: assistant`) plus any inline images.
//
// Tool calls / canUseTool / partial chunks are NOT mirrored (the Sidecar
// caller filters those out — see `agent-session.ts::mirrorIfChannelBound`).
// ============================================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MirrorRequest {
    session_id: String,
    #[serde(default)]
    message_id: Option<String>,
    #[serde(default)]
    channel_delivery_mode: im::types::ChannelDeliveryMode,
    /// "user" | "assistant"
    role: String,
    text: Option<String>,
    /// Optional inline images (base64 PNG/JPG). Sent after the text body.
    /// Each entry: { mimeType: "image/png" | "image/jpeg", dataBase64 }.
    images: Option<Vec<MirrorImage>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MirrorImage {
    mime_type: String,
    data_base64: String,
}

const DESKTOP_USER_PREFIX: &str = "[From: 桌面端用户消息]";
const MIRROR_IMAGE_MAX_BYTES: usize = 5 * 1024 * 1024;
const MIRROR_FAILURE_NOTIFY_COOLDOWN: std::time::Duration = std::time::Duration::from_secs(600);

static MIRROR_FAILURE_NOTIFIED_AT: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<(String, String), std::time::Instant>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

struct MirrorFailureNotice<'a> {
    channel_id: &'a str,
    session_id: &'a str,
    workspace_path: &'a std::path::Path,
    error_code: &'a str,
    error: &'a str,
    hint: Option<&'a str>,
}

fn should_emit_mirror_failure_notice(
    map: &mut std::collections::HashMap<(String, String), std::time::Instant>,
    channel_id: &str,
    session_id: &str,
    now: std::time::Instant,
    cooldown: std::time::Duration,
) -> bool {
    let key = (channel_id.to_string(), session_id.to_string());
    if let Some(last) = map.get(&key) {
        if now.saturating_duration_since(*last) < cooldown {
            return false;
        }
    }
    map.insert(key, now);
    true
}

fn clear_mirror_failure_cooldown(channel_id: &str, session_id: &str) {
    if let Ok(mut map) = MIRROR_FAILURE_NOTIFIED_AT.lock() {
        map.remove(&(channel_id.to_string(), session_id.to_string()));
    }
}

fn format_mirror_failure_toast(
    error_code: &str,
    error: &str,
    hint: Option<&str>,
) -> (&'static str, String) {
    if error_code == im::channel_send::ERROR_CODE_WEIXIN_CONTEXT_TOKEN_EXPIRED {
        return (
            "AgenTeam - 微信推送未送达",
            hint.unwrap_or("微信回复窗口已过期或达到单次回复上限，请在微信向机器人发送任意消息恢复同步。")
                .to_string(),
        );
    }
    let summary = if let Some(h) = hint {
        h.to_string()
    } else {
        let mut chars = error.chars();
        let truncated: String = chars.by_ref().take(120).collect();
        if chars.next().is_some() {
            format!("{}…", truncated)
        } else {
            truncated
        }
    };
    ("AgenTeam - IM 推送未送达", summary)
}

fn maybe_notify_mirror_failure(notice: MirrorFailureNotice<'_>) {
    let should_emit = match MIRROR_FAILURE_NOTIFIED_AT.lock() {
        Ok(mut map) => should_emit_mirror_failure_notice(
            &mut map,
            notice.channel_id,
            notice.session_id,
            std::time::Instant::now(),
            MIRROR_FAILURE_NOTIFY_COOLDOWN,
        ),
        Err(_) => false,
    };
    if !should_emit {
        return;
    }
    let Some(app_handle) = crate::logger::get_app_handle() else {
        return;
    };
    let (title, body) = format_mirror_failure_toast(notice.error_code, notice.error, notice.hint);
    let navigation = crate::notification::NotificationNavigation::for_session(
        None,
        notice.session_id.to_string(),
        notice.workspace_path.to_string_lossy().to_string(),
    );
    crate::notification::show_with_navigation_target(app_handle, title, &body, navigation);
}

/// Decide whether a desktop mirror attempt for a session whose bound IM channel
/// is currently disabled/offline should persist a `Failed` delivery receipt.
///
/// - Skips WeChat user-role mirrors (matching live mirror quota policy).
/// - Skips silent/empty replies (`<NO_REPLY>`, `NO_REPLY`, whitespace) when no
///   images are attached so silent replies never surface spurious failure badges.
fn mirror_body(role: &str, text: &str) -> String {
    if role == "assistant" {
        im::outbound_sanitize::channel_body(text)
    } else {
        text.to_owned()
    }
}

fn should_record_offline_channel_failure(
    is_weixin: bool,
    role: &str,
    body: &str,
    has_images: bool,
) -> bool {
    if should_skip_desktop_user_mirror(is_weixin, role) {
        return false;
    }
    if (!has_images && body.trim().is_empty())
        || should_skip_silent_assistant_mirror(role, body, has_images)
    {
        return false;
    }
    true
}

fn build_offline_channel_failure_record(
    session_id: &str,
    message_id: &str,
    binding: &im::session_delivery::PersistedSessionChannelBinding,
    role: &str,
    body: &str,
    has_images: bool,
) -> Option<im::delivery_receipts::DeliveryRecordInput> {
    let body = mirror_body(role, body);
    let body = body.as_str();
    let is_weixin = im::weixin_quota::is_weixin_platform_str(&binding.platform);
    if !should_record_offline_channel_failure(is_weixin, role, body, has_images) {
        return None;
    }
    let error = if !binding.enabled {
        "渠道已停用"
    } else {
        "渠道离线"
    };
    Some(im::delivery_receipts::DeliveryRecordInput {
        session_id: session_id.to_string(),
        message_id: message_id.to_string(),
        channel_id: binding.channel_id.clone(),
        platform: binding.platform.clone(),
        channel_name: binding
            .channel_name
            .clone()
            .or_else(|| im::delivery_receipts::resolve_channel_display_name(&binding.channel_id)),
        status: im::delivery_receipts::ImDeliveryStatus::Failed,
        error: Some(error.to_string()),
        retry_role: Some(role.to_string()),
        retry_text: if body.trim().is_empty() {
            None
        } else {
            Some(body.to_string())
        },
    })
}

async fn mirror_to_channel_handler(Json(req): Json<MirrorRequest>) -> Json<serde_json::Value> {
    if !req.channel_delivery_mode.allows_automatic() {
        return Json(serde_json::json!({ "mirrored": false, "reason": "tool_only" }));
    }
    let resolved = match im::session_delivery::find_channel_for_session(
        get_agents(),
        get_im_bots(),
        &req.session_id,
    )
    .await
    {
        Some(t) => t,
        None => {
            if let Some(binding) =
                im::session_delivery::find_persisted_channel_binding_for_session(&req.session_id)
            {
                let body = req.text.unwrap_or_default();
                let has_images = req
                    .images
                    .as_ref()
                    .is_some_and(|images| !images.is_empty());
                let receipt_message_id = req
                    .message_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .map(str::to_string);
                if let Some(ref msg_id) = receipt_message_id {
                    if let Some(record) = build_offline_channel_failure_record(
                        &req.session_id,
                        msg_id,
                        &binding,
                        &req.role,
                        &body,
                        has_images,
                    ) {
                        im::delivery_receipts::record_and_emit(record);
                    }
                }
                let reason = if !binding.enabled {
                    "channel_disabled"
                } else {
                    "channel_offline"
                };
                return Json(serde_json::json!({
                    "mirrored": false,
                    "reason": reason,
                    "channelId": binding.channel_id,
                    "platform": binding.platform,
                }));
            }
            // Session has no channel binding — silent no-op (this is the
            // common case for pure-desktop sessions; we don't want noisy logs).
            return Json(serde_json::json!({ "mirrored": false }));
        }
    };
    let adapter = std::sync::Arc::clone(&resolved.adapter);
    let chat_id = im::session_delivery::resolve_delivery_chat_id(&resolved);
    let channel_id = resolved.channel_id.clone();
    let platform_label = resolved
        .adapter
        .routing_platform()
        .map(|p| p.to_string())
        .unwrap_or_else(|_| "unknown".to_string());
    let is_weixin = im::weixin_quota::is_weixin_adapter(adapter.as_ref());

    // WeChat iLink enforces a ~10-message outbound cap per `context_token`.
    // Mirroring the user's own desktop prompts back to WeChat burns half the
    // budget without adding value — skip user-role mirroring (text + images)
    // for WeChat while keeping assistant replies, approvals, questions, and
    // async task reports. All other platforms keep mirroring desktop prompts.
    if should_skip_desktop_user_mirror(is_weixin, &req.role) {
        return Json(serde_json::json!({
            "mirrored": false,
            "skipped": true,
            "reason": "weixin_user_mirror_disabled",
            "channelId": channel_id,
            "platform": platform_label,
        }));
    }

    // ----- Body text (with prefix for user role) -----
    //
    // PRD 0.2.14 — visual parity with native IM AI replies:
    //   * assistant role → `push_text_preferring_stream`. Adapters whose
    //     channels have a streaming protocol (Bridge plugins with
    //     `streaming: true` like OpenClaw Lark CardKit, Dingtalk AI Card)
    //     deliver the mirror via `start_stream → finalize_stream`, landing
    //     on the SAME visual surface as a live AI reply (CardKit /
    //     interactive card on Feishu via Bridge, AI Card on Dingtalk).
    //     Adapters that don't support streaming fall through to
    //     `send_message` (post-type bubble on native Feishu, plain text on
    //     Telegram). This is the helper documented at adapter.rs:244-289
    //     specifically for "out-of-band pushes that should match live
    //     reply style."
    //   * user role → plain `send_message`. The user-mirror has a `[From: …]`
    //     prefix and is conceptually a "system note about an external user
    //     event" — landing as a plain bubble is the desired visual
    //     (confirmed by dogfood: the user said the user-mirror bubble was
    //     correct, only the assistant-mirror needed CardKit treatment).
    let body = mirror_body(&req.role, req.text.as_deref().unwrap_or_default());
    let has_images = req.images.as_ref().is_some_and(|imgs| !imgs.is_empty());
    if should_skip_silent_assistant_mirror(&req.role, &body, has_images) {
        return Json(serde_json::json!({
            "mirrored": false,
            "skipped": true,
            "reason": "silent_reply_suppressed",
            "channelId": channel_id,
            "platform": platform_label,
        }));
    }
    let body = if should_skip_silent_assistant_mirror(&req.role, &body, false) {
        String::new()
    } else {
        body
    };
    let receipt_message_id = req
        .message_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string);
    let receipt_channel_name = if receipt_message_id.is_some() {
        im::delivery_receipts::resolve_channel_display_name(&channel_id)
    } else {
        None
    };
    if let Some(ref msg_id) = receipt_message_id {
        im::delivery_receipts::record_and_emit(im::delivery_receipts::DeliveryRecordInput {
            session_id: req.session_id.clone(),
            message_id: msg_id.clone(),
            channel_id: channel_id.clone(),
            platform: platform_label.clone(),
            channel_name: receipt_channel_name.clone(),
            status: im::delivery_receipts::ImDeliveryStatus::Sending,
            error: None,
            retry_role: Some(req.role.clone()),
            retry_text: if body.trim().is_empty() {
                None
            } else {
                Some(body.clone())
            },
        });
    }
    let mut text_failed = false;
    let mut sent_text = false;
    let mut last_error: Option<String> = None;
    let mut error_code: Option<&'static str> = None;
    let mut error_hint: Option<&'static str> = None;
    if !body.is_empty() {
        let result = match req.role.as_str() {
            "user" => {
                let payload = format!("{}\n{}", DESKTOP_USER_PREFIX, body);
                adapter.send_message(&chat_id, &payload).await
            }
            _ => im::session_delivery::push_assistant_text(&resolved, &body).await,
        };
        match result {
            Ok(_) => sent_text = true,
            Err(e) => {
                let (code, hint) = im::channel_send::classify_delivery_failure(&e);
                ulog_warn!(
                    "[mirror] send_message failed channel={} platform={} session={} code={}: {}",
                    channel_id,
                    platform_label,
                    &req.session_id[..8.min(req.session_id.len())],
                    code,
                    e
                );
                text_failed = true;
                last_error = Some(e);
                error_code = Some(code);
                error_hint = hint;
            }
        }
    }

    // ----- Optional images (PNG/JPG only, 5MB cap each) -----
    //
    // Pre-decode size guard (review-by-codex M2): a 50MB base64 string
    // decodes to ~37.5MB binary which is rejected by `MIRROR_IMAGE_MAX_BYTES`
    // — but only AFTER we've already done the expensive `base64::decode`
    // allocation. Cap on the *encoded* length first so an attacker can't
    // amplify ~7x memory before being rejected.
    //
    // Formula: padded base64 inflates to `4 * ceil(bytes / 3)` chars.
    // MUST stay byte-for-byte equivalent to the Node-side
    // `MIRROR_IMAGE_MAX_BASE64_CHARS` in agent-session.ts:toMirrorImages
    // — otherwise the boundary 5 MiB image is accepted on one side and
    // rejected on the other (review-by-codex F4).
    const MIRROR_IMAGE_MAX_BASE64_LEN: usize = MIRROR_IMAGE_MAX_BYTES.div_ceil(3) * 4 + 64;

    let mut sent_images = 0usize;
    let mut skipped_images = 0usize;
    if let Some(images) = req.images {
        // Capture total before consuming — needed so the break-on-error
        // path below can attribute the remaining unprocessed images to
        // `skipped_images` (review-by-codex F5). Without this, an early
        // break leaves the response's `imagesSkipped` undercounting and
        // hides "we silently dropped half the upload" from observability.
        let total_images = images.len();
        if error_code == Some(im::channel_send::ERROR_CODE_WEIXIN_CONTEXT_TOKEN_EXPIRED)
            && total_images > 0
        {
            ulog_warn!(
                "[mirror] skipping {} image(s) channel={} session={} after weixin context_token failure",
                total_images,
                channel_id,
                &req.session_id[..8.min(req.session_id.len())]
            );
            skipped_images += total_images;
        } else {
            for (idx, img) in images.into_iter().enumerate() {
                // Whitelist MIME — the spec said PNG/JPG only.
                let (ext, ok_mime) = match img.mime_type.as_str() {
                    "image/png" => ("png", true),
                    "image/jpeg" | "image/jpg" => ("jpg", true),
                    _ => ("bin", false),
                };
                if !ok_mime {
                    skipped_images += 1;
                    continue;
                }
                // Cheap encoded-size check BEFORE the decode allocation.
                if img.data_base64.len() > MIRROR_IMAGE_MAX_BASE64_LEN {
                    ulog_debug!(
                        "[mirror] skip oversize image[{}] base64Len={}",
                        idx,
                        img.data_base64.len()
                    );
                    skipped_images += 1;
                    continue;
                }
                let bytes = match base64_decode(&img.data_base64) {
                    Some(b) => b,
                    None => {
                        skipped_images += 1;
                        continue;
                    }
                };
                if bytes.len() > MIRROR_IMAGE_MAX_BYTES {
                    skipped_images += 1;
                    continue;
                }
                let filename = format!("desktop-mirror-{}.{}", idx, ext);
                // Caption only on first image when paired with user text — keeps
                // the prefix visible alongside the visual.
                let caption = if req.role == "user" && !sent_text && idx == 0 {
                    Some(DESKTOP_USER_PREFIX.to_string())
                } else {
                    None
                };
                match adapter
                    .send_photo(&chat_id, bytes, &filename, caption.as_deref())
                    .await
                {
                    Ok(_) => {
                        sent_images += 1;
                        if is_weixin
                            && im::weixin_quota::record_outbound_success(
                                &channel_id,
                                &chat_id,
                                1,
                                false,
                            )
                        {
                            im::weixin_quota::emit_quota_status_changed(
                                &channel_id,
                                &chat_id,
                                true,
                            );
                        }
                    }
                    Err(e) => {
                        let remaining = total_images.saturating_sub(idx + 1);
                        let (code, hint) = im::channel_send::classify_delivery_failure(&e);
                        if is_weixin
                            && code == im::channel_send::ERROR_CODE_WEIXIN_CONTEXT_TOKEN_EXPIRED
                            && im::weixin_quota::record_context_token_exhausted(
                                &channel_id,
                                &chat_id,
                                None,
                            )
                        {
                            im::weixin_quota::emit_quota_status_changed(
                                &channel_id,
                                &chat_id,
                                true,
                            );
                        }
                        ulog_warn!(
                            "[mirror] send_photo[{}] failed channel={} platform={} code={}: {} — aborting, attributing {} remaining as skipped",
                            idx,
                            channel_id,
                            platform_label,
                            code,
                            e,
                            remaining,
                        );
                        skipped_images += 1 + remaining;
                        if last_error.is_none() {
                            last_error = Some(e);
                            error_code = Some(code);
                            error_hint = hint;
                        }
                        // Break-on-transport-error (review-by-codex M4):
                        // adapter.send_photo failures are dominated by transport-
                        // class problems (network drop, expired auth, rate limit).
                        // Continuing the loop hammers the same dead leg N more
                        // times; better to surface what we sent and let the caller
                        // (or user) retry. Format-class errors are already
                        // filtered upstream by MIME whitelist + size cap, so
                        // here the failure is almost always transport. Remaining
                        // images counted into `skipped_images` so the response's
                        // `imagesSkipped` field stays observability-accurate.
                        break;
                    }
                }
            }
        }
    }

    if let Some(ref msg_id) = receipt_message_id {
        let delivery_failed = text_failed || last_error.is_some();
        if delivery_failed {
            im::delivery_receipts::record_and_emit(im::delivery_receipts::DeliveryRecordInput {
                session_id: req.session_id.clone(),
                message_id: msg_id.clone(),
                channel_id: channel_id.clone(),
                platform: platform_label.clone(),
                channel_name: receipt_channel_name.clone(),
                status: im::delivery_receipts::ImDeliveryStatus::Failed,
                error: last_error.clone().or_else(|| Some("发送失败".to_string())),
                retry_role: Some(req.role.clone()),
                retry_text: if body.trim().is_empty() {
                    None
                } else {
                    Some(body.clone())
                },
            });
        } else if sent_text || sent_images > 0 {
            im::delivery_receipts::record_and_emit(im::delivery_receipts::DeliveryRecordInput {
                session_id: req.session_id.clone(),
                message_id: msg_id.clone(),
                channel_id: channel_id.clone(),
                platform: platform_label.clone(),
                channel_name: receipt_channel_name.clone(),
                status: im::delivery_receipts::ImDeliveryStatus::Sent,
                error: None,
                retry_role: Some(req.role.clone()),
                retry_text: if body.trim().is_empty() {
                    None
                } else {
                    Some(body.clone())
                },
            });
        }
    }

    if let Some(ref error) = last_error {
        maybe_notify_mirror_failure(MirrorFailureNotice {
            channel_id: &channel_id,
            session_id: &req.session_id,
            workspace_path: &resolved.workspace_path,
            error_code: error_code.unwrap_or(im::channel_send::ERROR_CODE_DELIVERY_FAILED),
            error,
            hint: error_hint,
        });
    } else if sent_text || sent_images > 0 {
        clear_mirror_failure_cooldown(&channel_id, &req.session_id);
    }

    Json(serde_json::json!({
        "mirrored": sent_text || sent_images > 0,
        "textSent": sent_text,
        "textFailed": text_failed,
        "imagesSent": sent_images,
        "imagesSkipped": skipped_images,
        "channelId": channel_id,
        "platform": platform_label,
        "error": last_error,
        "errorCode": error_code,
        "hint": error_hint,
    }))
}

/// Skip mirroring desktop-originated user prompts to WeChat so the ~10-message
/// `context_token` quota is preserved for assistant replies and notifications.
fn should_skip_desktop_user_mirror(is_weixin: bool, role: &str) -> bool {
    is_weixin && role == "user"
}

fn should_skip_silent_assistant_mirror(role: &str, text: &str, has_images: bool) -> bool {
    role == "assistant" && !has_images && mirror_body(role, text).trim().is_empty()
}

/// Standalone base64 decoder — keeps mirror handler dependency-free of any
/// crate not already pulled in by management_api.
fn base64_decode(s: &str) -> Option<Vec<u8>> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    STANDARD.decode(s.trim()).ok()
}

// ========================================================================
// Session Inbox handlers (PRD 0.2.18)
// ========================================================================

/// Request body for `POST /api/inbox/deliver`. Wraps a `PendingInboxMessage`
/// plus optional `resume_workspace_path` for dead-session resume.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InboxDeliverRequest {
    message: crate::inbox::PendingInboxMessage,
    /// Optional workspace path (absolute) — when provided AND target session
    /// has no live sidecar, the target sidecar will be spawned with
    /// `resumeSessionId=<target_session_id>`. Caller sidecar (Node) reads
    /// this from its own SessionStore before invoking the management API.
    #[serde(default)]
    resume_workspace_path: Option<String>,
    /// Optional caller Sidecar management ID. Verified against the live Sidecar
    /// manager + generation header to mint Rust-authoritative 1-hop delegation
    /// provenance (never trusted from payload alone).
    #[serde(default)]
    caller_sidecar_id: Option<String>,
}

/// Derive a Rust-authoritative 1-hop delegation provenance from the verified
/// live caller Sidecar process. Returns `None` for replies/events, external CLI
/// callers, 2+ hops (`caller.active_delegation.is_some()`), group IM,
/// automation/task/goal, or callers outside a team project.
pub(crate) fn mint_delegation_provenance_for_caller(
    message: &crate::inbox::PendingInboxMessage,
    caller: Option<&crate::sidecar::SessionProcessSource>,
    born_on_desktop: impl FnOnce(&str) -> bool,
    resolve_team_agent_id: impl FnOnce(&std::path::Path) -> Option<String>,
) -> Option<crate::session_activity::DelegationProvenance> {
    let decision = mint_checked(message, caller, born_on_desktop, resolve_team_agent_id);
    if message.kind == crate::inbox::InboxMessageKind::Request {
        let reason = decision.as_ref().err().copied().unwrap_or("delegation_dropped_on_delivery");
        let mut audit = mint_audit().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if audit.len() == 256 {
            audit.pop_front();
        }
        audit.push_back(MintAudit { message_id: message.message_id.clone(), reason });
    }
    decision.ok()
}

// Diagnostics only. An audit entry can never grant a capability.
struct MintAudit {
    message_id: String,
    reason: &'static str,
}

fn mint_audit() -> &'static std::sync::Mutex<std::collections::VecDeque<MintAudit>> {
    static AUDIT: OnceLock<std::sync::Mutex<std::collections::VecDeque<MintAudit>>> = OnceLock::new();
    AUDIT.get_or_init(Default::default)
}

fn missing_delegation_reason(turn: Option<&str>) -> &'static str {
    mint_audit().lock().unwrap_or_else(std::sync::PoisonError::into_inner)
        .iter().rev().find(|row| Some(row.message_id.as_str()) == turn)
        .map_or("delegation_not_minted_origin_unknown", |row| row.reason)
}

fn mint_checked(
    message: &crate::inbox::PendingInboxMessage,
    caller: Option<&crate::sidecar::SessionProcessSource>,
    born_on_desktop: impl FnOnce(&str) -> bool,
    resolve_team_agent_id: impl FnOnce(&std::path::Path) -> Option<String>,
) -> Result<crate::session_activity::DelegationProvenance, &'static str> {
    use crate::inbox::{InboxMessageKind, InboxSourceKind};
    use crate::session_activity::{DelegationProvenance, DelegationRootOrigin, TurnOriginKind};

    if message.kind != InboxMessageKind::Request
        || message.source_kind != InboxSourceKind::InternalSession
    {
        return Err("delegation_ineligible_message");
    }
    let caller = caller.ok_or("caller_sidecar_unresolved")?;
    // The claimed sender session must match the verified Sidecar process.
    if message.from_session_id.as_deref() != Some(caller.product_session_id.as_str()) {
        return Err("delegation_sender_mismatch");
    }
    // Strictly cap at 1 hop: a caller already running under delegation cannot re-delegate.
    if caller.active_delegation.is_some() {
        return Err("delegation_hop_limit");
    }
    let root_origin = match caller.active_turn_origin {
        Some(TurnOriginKind::Desktop) if caller.is_desktop_turn_attended() => {
            DelegationRootOrigin::Desktop
        }
        Some(TurnOriginKind::ImPrivate) => DelegationRootOrigin::ImPrivate,
        None if caller.attended_desktop && born_on_desktop(&caller.product_session_id) => {
            DelegationRootOrigin::Desktop
        }
        Some(TurnOriginKind::ImGroup) => return Err("group_chat_blocked"),
        Some(TurnOriginKind::Desktop) => return Err("desktop_unattended"),
        Some(TurnOriginKind::SessionInbox) => return Err("delegation_hop_limit"),
        Some(TurnOriginKind::Automation) => return Err("automation_cannot_delegate"),
        Some(TurnOriginKind::PeerReview) => return Err("peer_review_cannot_delegate"),
        _ => return Err("delegation_not_minted_origin_unknown"),
    };
    let origin_team_agent_id = resolve_team_agent_id(&caller.workspace_path)
        .ok_or("workspace_identity_unresolved")?;
    Ok(DelegationProvenance {
        matter_root: None,
        root_origin,
        origin_team_agent_id,
        hop: 1,
    })
}

/// `POST /api/inbox/deliver` — sidecar-callable entry point for session inbox.
///
/// Invoked by:
///   - Caller sidecar's admin handler (POST /api/session/inbox) for request delivery
///   - Target sidecar's turn-end hook for reply pushback
///
/// Body: `{ message: PendingInboxMessage, resume_workspace_path?: string, callerSidecarId?: string }`
async fn inbox_deliver_handler(
    headers: HeaderMap,
    Json(req): Json<InboxDeliverRequest>,
) -> Json<serde_json::Value> {
    // Channel identities are minted only by the Channel owner. The generic
    // Session messaging API cannot assert a Channel handoff on a caller's behalf.
    if req
        .message
        .session_event
        .as_ref()
        .is_some_and(|event| event.get("channelHandoff").is_some())
    {
        return Json(
            serde_json::json!({"ok":false,"error":"Channel handoffs must use agenteam im send-message"}),
        );
    }
    let Some(manager) = get_sidecar_state() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "sidecar manager not initialized"
        }));
    };

    let caller_source = req
        .caller_sidecar_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .and_then(|sidecar_id| {
            let generation = request_sidecar_generation(&headers).ok()?;
            manager
                .lock()
                .ok()?
                .resolve_session_process_source(sidecar_id, generation)
        });
    if let (Some(source), Ok(generation)) = (&caller_source, request_sidecar_generation(&headers)) {
        let goals = crate::session_goal::get_session_goal_manager();
        if !matter::bind_goal(goals, &req.message, source, generation, matter::team_of).await {
            return Json(serde_json::json!({"ok":false,"error":"Goal dependency unavailable"}));
        }
    }
    let mut delegation = mint_delegation_provenance_for_caller(
        &req.message,
        caller_source.as_ref(),
        crate::session_visibility::session_born_on_desktop,
        |ws| {
            crate::im::config_store::project_agent_for_workspace(ws)
                .ok()
                .flatten()
        },
    );

    let receipt = caller_source
        .as_ref()
        .and_then(|source| matter::active_receipt(manager, &headers, source));
    let candidate = matter::dispatch(
        &req.message,
        caller_source.as_ref(),
        delegation.as_mut(),
        receipt,
    )
    .map(|(plan, trace)| {
        (
            plan,
            trace,
            req.message.message_id.clone(),
            req.message.to_session_id.clone(),
            crate::matter::ownership::extract(&req.message.text),
        )
    });
    let delegation = delegation
        .map(crate::session_activity::InboxAuthority::Request)
        .or_else(|| matter::receipt_authority(&headers, &req.message, caller_source.as_ref()?));

    if let Some(authority) = &delegation {
        let failed = req.message.session_event.as_ref().is_some_and(|event|
            event["type"] == "watch.error" || event["status"] == "error" || event["ok"] == false);
        crate::dispatch::receipt(&req.message.to_session_id, authority, failed);
    }
    let resume_path = req
        .resume_workspace_path
        .as_ref()
        .map(std::path::PathBuf::from);

    let Some(app_handle) = crate::logger::get_app_handle() else {
        if let Some((_, trace, ..)) = &candidate {
            trace.undelivered();
        }
        return Json(serde_json::json!({
            "ok": false,
            "error": "global AppHandle not initialized — cannot deliver inbox message"
        }));
    };
    // Detach the full delivery lifecycle (including cold-start Sidecar boot)
    // from the inbound HTTP connection so a sender Sidecar exiting or being
    // reaped by BackgroundCompletion cannot cancel an already-accepted
    // `send.result` / `watch.completed` push mid-boot.
    let outcome = match tauri::async_runtime::spawn(async move {
        let outcome = crate::inbox::deliver::deliver_with_resume_and_delegation(
            app_handle,
            manager,
            req.message,
            resume_path,
            delegation,
        )
        .await;
        if let Some((plan, trace, id, target, keys)) = candidate {
            let delivered = matches!(&outcome,
                crate::inbox::deliver::DeliverOutcome::Delivered { message_id } if message_id == &id);
            matter::dispatched(plan, &trace, &id, &target, delivered, &keys);
        }
        outcome
    })
    .await
    {
        Ok(outcome) => outcome,
        Err(join_err) => crate::inbox::deliver::DeliverOutcome::DeliveryFailed {
            reason: format!("inbox delivery task failed: {join_err}"),
            ambiguous: false,
        },
    };

    Json(serde_json::json!({
        "ok": true,
        "outcome": outcome,
    }))
}

/// `POST /api/inbox/start-session` — mint a fresh Session identity and admit
/// its first Inbox request under the target Agent's own runtime/config.
async fn inbox_start_session_handler(
    headers: HeaderMap,
    Json(req): Json<crate::inbox::deliver::FreshSessionStartRequest>,
) -> Json<serde_json::Value> {
    let Some(manager) = get_sidecar_state() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "sidecar manager not initialized"
        }));
    };
    let Some(app_handle) = crate::logger::get_app_handle() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "global AppHandle not initialized — cannot start inbox Session"
        }));
    };
    let (mut trace, plan) = matter::fresh_session(&headers, &req);
    let keys = crate::matter::ownership::extract(&req.prompt);
    let outcome = match tauri::async_runtime::spawn(async move {
        crate::inbox::deliver::start_fresh_session(app_handle, manager, req).await
    })
    .await
    {
        Ok(outcome) => outcome,
        Err(join_err) => {
            return Json(serde_json::json!({
                "ok": false,
                "error": format!("inbox start-session task failed: {join_err}")
            }));
        }
    };
    trace.merge_key = format!("reply:{}", outcome.message_id);
    if outcome.status == "accepted" {
        match plan {
            Ok(plan) => matter::dispatched(plan, &trace, &outcome.message_id, &outcome.session_id, true, &keys),
            Err(reason) => trace.reject(reason),
        }
    } else {
        trace.undelivered();
    }
    Json(serde_json::json!({ "ok": true, "outcome": outcome }))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionSyncConfigRequest {
    session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reasoning_effort: Option<String>,
}

/// `POST /api/session/sync-config` — forward live title/model/reasoningEffort
/// updates to a running target Session Sidecar when one is active.
async fn session_sync_config_handler(
    Json(request): Json<SessionSyncConfigRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    let Some(manager) = get_sidecar_state() else {
        return no_store_json(serde_json::json!({
            "ok": true,
            "active": false,
            "synced": false,
        }));
    };
    let dispatch = match manager
        .lock()
        .unwrap()
        .acquire_session_dispatch(&request.session_id)
    {
        Ok(Some(dispatch)) => dispatch,
        Ok(None) | Err(_) => {
            return no_store_json(serde_json::json!({
                "ok": true,
                "active": false,
                "synced": false,
            }));
        }
    };
    let Ok(url) = dispatch.url_for_path("/api/internal/session/sync-config") else {
        return no_store_json(serde_json::json!({
            "ok": true,
            "active": false,
            "synced": false,
        }));
    };
    let response = crate::local_http::json_client(std::time::Duration::from_secs(10))
        .post(url)
        .header(
            crate::external_cli::INTERNAL_TOKEN_HEADER,
            crate::external_cli::internal_token(),
        )
        .json(&request)
        .send()
        .await;
    match response {
        Ok(resp) if resp.status().is_success() => {
            let synced = resp
                .json::<serde_json::Value>()
                .await
                .ok()
                .and_then(|value| value.get("synced").and_then(|v| v.as_bool()))
                .unwrap_or(true);
            no_store_json(serde_json::json!({
                "ok": true,
                "active": true,
                "synced": synced,
            }))
        }
        _ => no_store_json(serde_json::json!({
            "ok": true,
            "active": true,
            "synced": false,
        })),
    }
}

/// `POST /api/session/watch` — register a one-shot cross-session watch.
///
/// The caller passes watcher resume information. Rust validates target existence
/// against logical owners and persisted metadata, and observes live state through
/// SidecarManager; an unpublished live V2 Session is still a valid watch target.
async fn session_watch_handler(
    headers: HeaderMap,
    Json(req): Json<crate::inbox::watch::SessionWatchRequest>,
) -> Json<serde_json::Value> {
    let Some(manager) = get_sidecar_state() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "sidecar manager not initialized"
        }));
    };
    let Some(app_handle) = crate::logger::get_app_handle() else {
        return Json(serde_json::json!({
            "ok": false,
            "error": "global AppHandle not initialized — cannot register session watch"
        }));
    };

    let watcher = req.watcher_session_id.clone();
    let target = req.target_session_id.clone();
    let key = format!("watch:{}", req.watch_id);
    let goals = crate::session_goal::get_session_goal_manager();
    let caller = headers.get("x-agenteam-watch-sidecar").and_then(|v| v.to_str().ok())
        .and_then(|id| {
            let generation = request_sidecar_generation(&headers).ok()?;
            let source = manager.lock().ok()?.resolve_session_process_source(id, generation)?;
            (source.product_session_id == watcher).then_some((generation, source.active_turn_id?))
        });
    if let Some((generation, turn)) = &caller {
        if goals.bind_work(&watcher, *generation, turn, &key, &target).await.is_err() {
            return Json(serde_json::json!({"ok":false,"error":"Goal dependency unavailable"}));
        }
    }
    let result =
        crate::inbox::watch::register_session_watch(app_handle.clone(), manager.clone(), req).await;
    if caller.is_some() && (result.delivery != "registered" || result.coalesced) {
        let _ = goals.release_work(&watcher, &key, &target).await;
    }

    Json(serde_json::json!({
        "ok": true,
        "result": result,
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SpeechTranscribeRequest {
    sidecar_id: String,
    source_path: String,
    output_root: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SpeechJobRequest {
    sidecar_id: String,
    job_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SpeechListRequest {
    sidecar_id: String,
    limit: Option<usize>,
}

fn resolve_speech_caller(
    headers: &HeaderMap,
    sidecar_id: &str,
) -> Result<crate::sidecar::SessionProcessSource, serde_json::Value> {
    let sidecar_id = sidecar_id.trim();
    if sidecar_id.is_empty() {
        return Err(speech_error_value("SPEECH_SESSION_REQUIRED"));
    }
    let generation = request_sidecar_generation(headers).map_err(|Json(value)| value)?;
    let Some(sidecars) = get_sidecar_state() else {
        return Err(serde_json::json!({
            "ok": false,
            "code": "SPEECH_MANAGER_UNAVAILABLE",
            "error": "The Sidecar identity owner is unavailable.",
            "suggestion": "Restart AgenTeam and retry.",
        }));
    };
    sidecars
        .lock()
        .map_err(|_| speech_error_value("SPEECH_MANAGER_UNAVAILABLE"))?
        .resolve_session_process_source(sidecar_id, generation)
        .ok_or_else(|| speech_error_value("SPEECH_SESSION_REQUIRED"))
}

async fn speech_transcribe_handler(
    headers: HeaderMap,
    Json(request): Json<SpeechTranscribeRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    let caller = match resolve_speech_caller(&headers, &request.sidecar_id) {
        Ok(caller) => caller,
        Err(value) => return no_store_json(value),
    };
    if request.source_path.trim().is_empty() {
        return no_store_json(speech_error_value("SPEECH_SOURCE_PATH_INVALID"));
    }
    let Some(manager) = crate::speech_recognition::global() else {
        return no_store_json(speech_error_value("SPEECH_MANAGER_UNAVAILABLE"));
    };
    let manager = Arc::clone(manager);
    let session_id = caller.product_session_id;
    let workspace_path = caller.workspace_path;
    let source_path = request.source_path.trim().to_string();
    let output_root = request.output_root;
    let admission = tauri::async_runtime::spawn_blocking(move || {
        manager.submit_agent_attachment(
            &session_id,
            &workspace_path,
            &source_path,
            output_root.as_deref(),
        )
    })
    .await;
    match admission {
        Err(_) => no_store_json(speech_error_value("SPEECH_MANAGER_UNAVAILABLE")),
        Ok(Ok(job)) => no_store_json(serde_json::json!({ "ok": true, "job": job.into_session_view() })),
        Ok(Err(code)) => no_store_json(speech_error_value(code)),
    }
}

async fn speech_status_handler(
    headers: HeaderMap,
    Json(request): Json<SpeechJobRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    let caller = match resolve_speech_caller(&headers, &request.sidecar_id) {
        Ok(caller) => caller,
        Err(value) => return no_store_json(value),
    };
    let Some(manager) = crate::speech_recognition::global() else {
        return no_store_json(speech_error_value("SPEECH_MANAGER_UNAVAILABLE"));
    };
    match manager.get_agent_job(&caller.product_session_id, request.job_id.trim()) {
        Ok(job) => no_store_json(serde_json::json!({ "ok": true, "job": job.into_session_view() })),
        Err(code) => no_store_json(speech_error_value(code)),
    }
}

async fn speech_cancel_handler(
    headers: HeaderMap,
    Json(request): Json<SpeechJobRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    let caller = match resolve_speech_caller(&headers, &request.sidecar_id) {
        Ok(caller) => caller,
        Err(value) => return no_store_json(value),
    };
    let Some(manager) = crate::speech_recognition::global() else {
        return no_store_json(speech_error_value("SPEECH_MANAGER_UNAVAILABLE"));
    };
    match manager.cancel_agent_job(&caller.product_session_id, request.job_id.trim()) {
        Ok(job) => no_store_json(serde_json::json!({ "ok": true, "job": job.into_session_view() })),
        Err(code) => no_store_json(speech_error_value(code)),
    }
}

async fn speech_list_handler(
    headers: HeaderMap,
    Json(request): Json<SpeechListRequest>,
) -> (HeaderMap, Json<serde_json::Value>) {
    let caller = match resolve_speech_caller(&headers, &request.sidecar_id) {
        Ok(caller) => caller,
        Err(value) => return no_store_json(value),
    };
    let Some(manager) = crate::speech_recognition::global() else {
        return no_store_json(speech_error_value("SPEECH_MANAGER_UNAVAILABLE"));
    };
    match manager.list_agent_jobs(&caller.product_session_id, request.limit.unwrap_or(20)) {
        Ok(items) => no_store_json(serde_json::json!({
            "ok": true,
            "items": items.into_iter().map(|job| job.into_session_view()).collect::<Vec<_>>(),
            "retentionDays": crate::speech_recognition::SPEECH_HISTORY_RETENTION_DAYS,
        })),
        Err(code) => no_store_json(speech_error_value(code)),
    }
}

fn speech_error_value(code: &str) -> serde_json::Value {
    let (error, suggestion) = match code {
        "SPEECH_SESSION_REQUIRED" => (
            "Speech recognition requires an active AgenTeam Session with an authoritative Workspace.",
            "Run the command from the AgenTeam Session that should own the job.",
        ),
        "SPEECH_LOCAL_ENGINE_REMOVED" => (
            "Local transcription has been removed.",
            "Submit the saved audio again for cloud transcription.",
        ),
        "SPEECH_JOB_NOT_FOUND" => (
            "The speech job was not found for this Session.",
            "Run `agenteam speech list` in the Session that submitted the job.",
        ),
        "SPEECH_JOB_NOT_CANCELLABLE" => (
            "The speech job is already terminal and cannot be cancelled.",
            "Run `agenteam speech status <job-id>` to inspect its terminal result.",
        ),
        "SPEECH_CONSENT_REQUIRED" => (
            "Audio upload has not been confirmed.",
            "Confirm cloud transcription in the desktop app before submitting the attachment.",
        ),
        "SPEECH_LOGIN_REQUIRED" => (
            "Cloud transcription requires a team account.",
            "Sign in under Settings > Team account and retry.",
        ),
        "SPEECH_MEDIA_LIMIT_EXCEEDED" => (
            "The media source is empty or exceeds the 200 MiB upload limit.",
            "Choose a smaller supported local media file and retry.",
        ),
        "SPEECH_NO_AUDIO_TRACK" => (
            "The media file does not contain a readable audio track.",
            "Export the meeting with one supported audio track, then retry.",
        ),
        "SPEECH_ENCRYPTED_MEDIA" => (
            "Encrypted media cannot be transcribed.",
            "Export an unencrypted WAV, MP3, FLAC, Ogg Opus, audio-only M4A/MP4, or audio-only WebM file and retry.",
        ),
        "SPEECH_UNSUPPORTED_CODEC" => (
            "The probed media container and audio codec combination is not supported.",
            "Re-export the audio as WAV/PCM or another format listed by `agenteam speech transcribe --help`.",
        ),
        "SPEECH_CORRUPT_MEDIA" => (
            "The media container or selected audio stream is damaged.",
            "Verify playback, re-export the file, and retry the new local copy.",
        ),
        "SPEECH_DEADLINE_EXCEEDED" => (
            "The transcription job exceeded its deadline.",
            "Retry the transcription from the original recording.",
        ),
        "SPEECH_SOURCE_UNAVAILABLE" | "SPEECH_SOURCE_UNSAFE" | "SPEECH_SOURCE_PATH_INVALID" | "SPEECH_SOURCE_CHANGED" => (
            "The media source is missing, unsafe, outside the current Workspace, or changed during admission.",
            "Choose one stable regular file inside the current Workspace and retry.",
        ),
        "SPEECH_OUTPUT_PATH_UNSAFE" | "SPEECH_OUTPUT_COLLISION" => (
            "The transcript output directory is unsafe or already contains this job identity.",
            "Choose a stable directory inside the current Workspace and retry.",
        ),
        "SPEECH_LIST_LIMIT_INVALID" => (
            "Speech list limit must be from 1 through 100.",
            "Retry with `agenteam speech list --limit 20`.",
        ),
        "SPEECH_MANAGER_UNAVAILABLE" => (
            "The speech recognition manager is unavailable.",
            "Restart AgenTeam and retry.",
        ),
        _ => (
            "The speech recognition operation failed.",
            "Inspect the returned code, then run `agenteam speech --help` for recovery guidance.",
        ),
    };
    serde_json::json!({
        "ok": false,
        "code": code,
        "error": error,
        "suggestion": suggestion,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DocumentJobQuery {
    job_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DocumentListQuery {
    limit: Option<usize>,
}

async fn document_convert_handler(
    Json(request): Json<crate::document_processing::DocumentSubmitRequest>,
) -> Json<serde_json::Value> {
    let Some(manager) = crate::document_processing::global() else {
        return document_manager_unavailable();
    };
    match manager.submit(request) {
        Ok(job) => Json(serde_json::json!({ "ok": true, "job": job })),
        Err(error) => document_error(error),
    }
}

async fn document_status_handler(Query(query): Query<DocumentJobQuery>) -> Json<serde_json::Value> {
    let Some(manager) = crate::document_processing::global() else {
        return document_manager_unavailable();
    };
    match manager.get(&query.job_id) {
        Ok(job) => Json(serde_json::json!({ "ok": true, "job": job })),
        Err(error) => document_error(error),
    }
}

async fn document_cancel_handler(Json(query): Json<DocumentJobQuery>) -> Json<serde_json::Value> {
    let Some(manager) = crate::document_processing::global() else {
        return document_manager_unavailable();
    };
    match manager.cancel(&query.job_id) {
        Ok(job) => Json(serde_json::json!({ "ok": true, "job": job })),
        Err(error) => document_error(error),
    }
}

async fn document_list_handler(Query(query): Query<DocumentListQuery>) -> Json<serde_json::Value> {
    let Some(manager) = crate::document_processing::global() else {
        return document_manager_unavailable();
    };
    match manager.list(query.limit.unwrap_or(20)) {
        Ok(items) => Json(serde_json::json!({
            "ok": true,
            "items": items,
            "retentionDays": crate::document_processing::DOCUMENT_HISTORY_RETENTION_DAYS,
        })),
        Err(error) => document_error(error),
    }
}

fn document_error(
    error: crate::document_processing::DocumentServiceError,
) -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "ok": false,
        "code": error.code,
        "error": error.message,
        "suggestion": error.suggestion,
        "recoveryHint": error.recovery_hint,
    }))
}

fn document_manager_unavailable() -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "ok": false,
        "code": "DOCUMENT_MANAGER_UNAVAILABLE",
        "error": "The document manager is unavailable.",
        "suggestion": "Restart AgenTeam and retry.",
        "recoveryHint": {
            "message": "Restart AgenTeam and retry."
        }
    }))
}

#[cfg(test)]
mod channel_discovery_tests {
    use super::channel_discovery_identity;
    use crate::im::types::ImPlatform;

    #[test]
    fn plugin_installation_is_never_reported_as_its_registered_platform() {
        for (install, protocol) in [
            ("wecom-openclaw-plugin", "wecom"),
            ("openclaw-lark", "feishu"),
            ("openclaw-weixin", "weixin"),
            ("custom-package", "custom-protocol"),
        ] {
            let configured = ImPlatform::OpenClaw(install.into());
            let registered = ImPlatform::OpenClaw(protocol.into());
            assert_eq!(
                channel_discovery_identity(&configured, None, Some(&registered)),
                (Some(format!("openclaw:{protocol}")), Some(install.into()))
            );
            assert_eq!(
                channel_discovery_identity(&configured, None, None),
                (None, Some(install.into()))
            );
        }
        assert_eq!(
            channel_discovery_identity(
                &ImPlatform::OpenClaw("wecom".into()),
                Some("wecom-openclaw-plugin"),
                Some(&ImPlatform::OpenClaw("wecom".into())),
            ),
            (
                Some("openclaw:wecom".into()),
                Some("wecom-openclaw-plugin".into())
            )
        );
        for native in [
            ImPlatform::Telegram,
            ImPlatform::Feishu,
            ImPlatform::Dingtalk,
        ] {
            assert_eq!(
                channel_discovery_identity(&native, None, None),
                (Some(native.to_string()), None)
            );
        }
    }
}

#[cfg(test)]
mod session_activity_tests {
    use super::*;

    #[test]
    fn session_activity_payload_cannot_choose_identity() {
        for field in ["sessionId", "sidecarId", "generation"] {
            let mut request = serde_json::json!({"activity": "running"});
            request[field] = serde_json::json!("other");
            assert!(serde_json::from_value::<SessionActivityRequest>(request).is_err());
        }
    }

    #[tokio::test]
    async fn external_token_is_not_an_activity_credential() {
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer external-test-token"),
        );
        let (status, _) = session_activity_handler(
            headers,
            Json(SessionActivityRequest {
                monotonic_version: None,
                busy_reasons: Vec::new(),
                matter_grant: None,
                activity: crate::session_activity::ActivityReport::Running,
                turn_origin: Some(crate::session_activity::TurnOriginKind::Desktop),
                turn_id: None,
                queued_messages: None,
            }),
        ).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    #[test]
    fn session_activity_payload_accepts_optional_turn_origin() {
        let plain: SessionActivityRequest =
            serde_json::from_value(serde_json::json!({"activity": "idle"})).unwrap();
        assert_eq!(plain.turn_origin, None);

        let desktop: SessionActivityRequest = serde_json::from_value(
            serde_json::json!({"activity": "running", "turnOrigin": "desktop"}),
        )
        .unwrap();
        assert_eq!(
            desktop.turn_origin,
            Some(crate::session_activity::TurnOriginKind::Desktop)
        );

        let group: SessionActivityRequest = serde_json::from_value(
            serde_json::json!({"activity": "running", "turnOrigin": "im_group"}),
        )
        .unwrap();
        assert_eq!(
            group.turn_origin,
            Some(crate::session_activity::TurnOriginKind::ImGroup)
        );

        let queued: SessionActivityRequest = serde_json::from_value(serde_json::json!({
            "activity": "running",
            "turnOrigin": "desktop",
            "turnId": "turn-1",
            "queuedMessages": [{
                "queueId": "q-1",
                "runtimeQueue": "builtin",
                "preview": "hello",
                "payload": {"text": "hello"}
            }]
        }))
        .unwrap();
        assert_eq!(queued.turn_id.as_deref(), Some("turn-1"));
        let snaps = queued_reports_to_snapshots(queued.queued_messages.as_deref().unwrap());
        assert_eq!(snaps[0].payload_json.as_deref(), Some("{\"text\":\"hello\"}"));
    }

    #[test]
    fn production_activity_report_chain_binds_turn_and_v2_transcript_skips_model_rerun() {
        use sha2::{Digest, Sha256};
        let dir = tempfile::tempdir().unwrap();
        let ledger_dir = dir.path().join("ledger");
        let data_dir = dir.path().join("data");
        let v2_dir = data_dir.join("sessions-v2");
        std::fs::create_dir_all(&v2_dir).unwrap();
        let session_id = "sess-prod-chain";
        // Execution turn identity is the queue id; the user message id is a
        // distinct anchor. Production admission must report the queue id so
        // the ledger and V2 committed turns compare the same value.
        let turn_id = "q-exec-prod-1";
        let message_id = "u-prod-msg-1";
        let ledger = crate::work_ledger::WorkLedger::open(ledger_dir.clone()).unwrap();
        let running = SessionActivityRequest {
            monotonic_version: None,
            busy_reasons: Vec::new(),
            matter_grant: None,
            activity: crate::session_activity::ActivityReport::Running,
            turn_origin: Some(crate::session_activity::TurnOriginKind::Desktop),
            turn_id: Some(turn_id.to_string()),
            queued_messages: Some(vec![QueuedMessageReport {
                queue_id: "q-prod-1".to_string(),
                runtime_queue: "builtin".to_string(),
                preview: "queued follow-up".to_string(),
                payload: Some(serde_json::json!({"text": "queued follow-up"})),
            }]),
        };
        apply_activity_report_to_ledger(&ledger, session_id, "/ws/prod", "boot-1", Some(1), &running, 1_000);
        let active = ledger.get(&format!("session:{session_id}")).unwrap();
        assert_eq!(active.turn_id(), Some(turn_id));
        let queued_item = ledger.get("queue:sess-prod-chain:q-prod-1").unwrap();
        assert!(matches!(
            &queued_item.item,
            crate::work_ledger::WorkItemKind::QueuedMessage { queue_id, payload_json, .. }
                if queue_id == "q-prod-1"
                    && payload_json.as_deref() == Some("{\"text\":\"queued follow-up\"}")
        ));
        drop(ledger);

        // Run finishes and writes complete V2 transcript; hard crash before
        // terminal activity report reaches the ledger.
        let header = serde_json::json!({
            "kind": "session-transcript", "version": 2, "sessionId": session_id,
            "generation": "gen-1", "baseRevision": 0, "baseline": false
        });
        let batch = serde_json::json!({
            "id": "b-1", "mode": "delta", "fromRevision": 1, "revision": 2,
            "operations": [{"kind": "turn-update", "turn": {
                "id": turn_id, "rootUserMessageId": message_id,
                "startedAt": "2026-12-14T10:00:00Z", "status": "complete"
            }}]
        });
        let batch_body = serde_json::to_string(&batch).unwrap();
        let checksum = format!("{:x}", Sha256::digest(batch_body.as_bytes()));
        std::fs::write(
            v2_dir.join(format!("{session_id}.jsonl")),
            format!(
                "{}\n{{\"batch\":{},\"checksum\":\"{}\"}}\n",
                serde_json::to_string(&header).unwrap(),
                batch_body,
                checksum
            ),
        )
        .unwrap();

        let reopened = crate::work_ledger::WorkLedger::open(ledger_dir).unwrap();
        let item = reopened.get(&format!("session:{session_id}")).unwrap();
        let committed = crate::network_resume::committed_turn_ids_for_session(&data_dir, session_id);
        assert!(committed.contains(turn_id));
        assert!(!committed.contains(message_id));
        assert_eq!(
            crate::work_ledger::decide_resume_action(&item, &committed),
            crate::work_ledger::ResumeAction::DeliverOutboxOnly
        );
        let queued = reopened.get("queue:sess-prod-chain:q-prod-1").unwrap();
        assert_eq!(
            crate::work_ledger::decide_resume_action(&queued, &committed),
            crate::work_ledger::ResumeAction::ResumeQueuedMessage
        );
    }

    #[test]
    fn waiting_for_user_is_preserved_and_error_idle_settle_ledger() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = crate::work_ledger::WorkLedger::open(dir.path().join("ledger")).unwrap();
        let waiting = SessionActivityRequest {
            monotonic_version: None,
            busy_reasons: Vec::new(),
            matter_grant: None,
            activity: crate::session_activity::ActivityReport::WaitingForUser,
            turn_origin: Some(crate::session_activity::TurnOriginKind::Desktop),
            turn_id: Some("turn-wait".to_string()),
            queued_messages: None,
        };
        apply_activity_report_to_ledger(&ledger, "sess-wait", "/ws/w", "boot-1", Some(1), &waiting, 1_000);
        let item = ledger.get("session:sess-wait").unwrap();
        assert_eq!(
            item.state,
            crate::work_ledger::WorkItemState::WaitingForUser
        );
        assert_eq!(
            crate::work_ledger::decide_resume_action(&item, &serde_json::from_str::<std::collections::BTreeSet<String>>("[]").unwrap()),
            crate::work_ledger::ResumeAction::WaitForUser
        );

        let error = SessionActivityRequest {
            monotonic_version: None,
            busy_reasons: Vec::new(),
            matter_grant: None,
            activity: crate::session_activity::ActivityReport::Error,
            turn_origin: Some(crate::session_activity::TurnOriginKind::Desktop),
            turn_id: Some("turn-err".to_string()),
            queued_messages: None,
        };
        apply_activity_report_to_ledger(&ledger, "sess-err", "/ws/e", "boot-1", Some(1), &error, 2_000);
        assert!(ledger.get("session:sess-err").is_none());

        let running = SessionActivityRequest {
            monotonic_version: None,
            busy_reasons: Vec::new(),
            matter_grant: None,
            activity: crate::session_activity::ActivityReport::Running,
            turn_origin: Some(crate::session_activity::TurnOriginKind::Desktop),
            turn_id: Some("turn-idle".to_string()),
            queued_messages: None,
        };
        apply_activity_report_to_ledger(&ledger, "sess-idle", "/ws/i", "boot-1", Some(1), &running, 3_000);
        assert!(ledger.get("session:sess-idle").is_some());
        let idle = SessionActivityRequest {
            monotonic_version: None,
            busy_reasons: Vec::new(),
            matter_grant: None,
            activity: crate::session_activity::ActivityReport::Idle,
            turn_origin: Some(crate::session_activity::TurnOriginKind::Desktop),
            turn_id: None,
            queued_messages: None,
        };
        // A cold-start Idle from a new boot_id must NOT settle the interrupted turn.
        apply_activity_report_to_ledger(&ledger, "sess-idle", "/ws/i", "boot-2", Some(1), &idle, 3_500);
        assert!(ledger.get("session:sess-idle").is_some());
        // Same boot_id and sidecar_generation settles normally.
        apply_activity_report_to_ledger(&ledger, "sess-idle", "/ws/i", "boot-1", Some(1), &idle, 4_000);
        assert!(ledger.get("session:sess-idle").is_none());
        // WaitingForUser item survives unrelated Error/Idle cleanup.
        assert_eq!(
            ledger.get("session:sess-wait").unwrap().state,
            crate::work_ledger::WorkItemState::WaitingForUser
        );
    }

    #[test]
    fn usage_payloads_cannot_choose_session_identity() {
        let mut turn = serde_json::json!({
            "turnId": "t", "runtime": "builtin", "completedAtMs": 1,
            "source": "builtin-sdk-result", "models": [{"model": "m"}],
        });
        turn["sessionId"] = serde_json::json!("other");
        assert!(serde_json::from_value::<crate::usage_ledger::TurnUsageReport>(turn).is_err());
    }

    #[tokio::test]
    async fn usage_reports_require_a_session_activity_credential() {
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer external-test-token"),
        );
        let report: crate::usage_ledger::TurnUsageReport = serde_json::from_value(serde_json::json!({
            "turnId": "t", "runtime": "builtin", "completedAtMs": 1,
            "source": "builtin-sdk-result", "models": [{"model": "m", "inputTokens": 1}],
        }))
        .unwrap();
        let (status, _) = usage_turn_handler(headers, Json(report)).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn continuity_contract_api_does_not_accept_wake_or_spoofed_actor() {
        let request = serde_json::json!({
            "id": "task-1", "continuity": {
                "op": "bind", "platform": "github", "containerId": "org/repo",
                "threadId": "pr#42", "role": "owner"
            }
        });
        let parsed: TaskUpdateApiRequest = serde_json::from_value(request.clone()).unwrap();
        assert_eq!(parsed.input.id, "task-1");
        assert!(matches!(parsed.continuity, Some(task::ContinuityAction::Bind { .. })));
        let mut spoof = request;
        spoof["continuity"]["authorized"] = serde_json::json!(true);
        assert!(serde_json::from_value::<TaskUpdateApiRequest>(spoof).is_err());
        assert!(serde_json::from_value::<TaskUpdateApiRequest>(serde_json::json!({
            "id": "task-1", "continuity": { "op": "wake" }
        })).is_err());
    }

    /// The Agent-reachable mail surface is exactly mail::ROUTES: a sixth
    /// `/api/mail/` route (an account manager, a sender) fails here.
    #[test]
    fn the_router_registers_exactly_the_five_mail_routes() {
        let source = include_str!("management_api.rs");
        let compact: String = source.chars().filter(|c| !c.is_whitespace()).collect();
        let registered: Vec<&str> = compact
            .split(".route(\"")
            .skip(1)
            .filter_map(|chunk| chunk.split('"').next())
            .filter(|path| path.starts_with("/api/mail"))
            .collect();
        assert_eq!(registered, mail::ROUTES.to_vec());
    }
    use serde_json::Value;

    #[test]
    fn network_diagnose_preserves_device_connection_state_without_private_metadata() {
        for state in ["ready", "syncing", "offline"] {
            let device = serde_json::json!({
                "deviceId": "device-1", "name": "Windows", "platform": "windows",
                "appVersion": "0.4.25", "connectionState": state,
                "privateMetadata": { "credential": "not-for-diagnostics" },
            });
            assert_eq!(
                network_diagnostic_device(&device),
                serde_json::json!({
                    "deviceId": "device-1", "deviceName": "Windows", "platform": "windows",
                    "appVersion": "0.4.25", "connectionState": state,
                })
            );
        }
    }

    #[test]
    fn grok_bearer_addresses_the_calling_sidecar_process() {
        let request: crate::grok_auth::types::ManagementBearerRequest =
            serde_json::from_value(serde_json::json!({
                "sidecarId": crate::sidecar::GLOBAL_SIDECAR_ID,
                "reason": "request",
            }))
            .expect("sidecar process identity should deserialize");
        assert_eq!(request.sidecar_id, crate::sidecar::GLOBAL_SIDECAR_ID);
        assert!(
            serde_json::from_value::<crate::grok_auth::types::ManagementBearerRequest>(
                serde_json::json!({ "sessionId": "session-1", "reason": "request" })
            )
            .is_err()
        );
    }

    #[test]
    fn speech_requests_accept_process_identity_but_reject_caller_scope() {
        let request: SpeechTranscribeRequest = serde_json::from_value(serde_json::json!({
            "sidecarId": "session-birth",
            "sourcePath": "/workspace/meeting.m4a",
            "outputRoot": "/workspace/transcripts",
        }))
        .expect("process-bound speech request should deserialize");
        assert_eq!(request.sidecar_id, "session-birth");

        for forged in [
            serde_json::json!({
                "sidecarId": "session-birth",
                "sourcePath": "/workspace/meeting.m4a",
                "sessionId": "forged-session",
            }),
            serde_json::json!({
                "sidecarId": "session-birth",
                "sourcePath": "/workspace/meeting.m4a",
                "workspace": "/forged-workspace",
            }),
        ] {
            assert!(serde_json::from_value::<SpeechTranscribeRequest>(forged).is_err());
        }
    }

    #[test]
    fn grok_bearer_responses_are_never_cacheable() {
        let (headers, _) = no_store_json(serde_json::json!({ "ok": true }));
        assert_eq!(
            headers
                .get(CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("no-store")
        );
    }

    #[test]
    fn session_owner_read_is_bounded_and_preserves_business_errors() {
        assert_eq!(SESSION_OWNER_READ_ATTEMPTS, 2);
        assert_eq!(
            session_owner_business_error(
                br#"{"success":false,"code":"SESSION_CONTENT_UNREADABLE","error":"invalid blocks"}"#,
            ),
            Some((
                "SESSION_CONTENT_UNREADABLE".to_string(),
                "invalid blocks".to_string(),
            ))
        );
        assert_eq!(
            session_owner_business_error(
                br#"{"success":false,"code":"INTERNAL_CALLER_REQUIRED","error":"denied"}"#,
            ),
            None
        );
        assert_eq!(session_owner_business_error(b"not-json"), None);
    }

    #[test]
    fn goal_error_response_uses_structured_code() {
        let Json(response) = goal_error_json(
            GoalMutationError::stale_revision("expected 4, current 5"),
            None,
        );

        assert_eq!(
            response.get("code").and_then(Value::as_str),
            Some("stale_revision")
        );
        assert_eq!(
            response.get("error").and_then(Value::as_str),
            Some("stale_revision: expected 4, current 5")
        );
    }

    #[test]
    fn goal_create_request_defaults_and_deserializes_end_conditions() {
        let default_request: GoalCreateRequest = serde_json::from_value(serde_json::json!({
            "sessionId": "session-1",
            "workspacePath": "/tmp/workspace",
            "objective": "Ship it"
        }))
        .unwrap();
        assert_eq!(default_request.end_conditions, GoalEndConditions::default());

        let limited_request: GoalCreateRequest = serde_json::from_value(serde_json::json!({
            "sessionId": "session-1",
            "workspacePath": "/tmp/workspace",
            "objective": "Ship it",
            "endConditions": {
                "deadline": "2026-07-22T01:00:00.000Z",
                "maxExecutions": 5,
                "aiCanExit": false
            }
        }))
        .unwrap();
        assert_eq!(limited_request.end_conditions.max_executions, Some(5));
        assert!(!limited_request.end_conditions.ai_can_exit);
        assert_eq!(
            limited_request
                .end_conditions
                .deadline
                .expect("deadline")
                .to_rfc3339(),
            "2026-07-22T01:00:00+00:00"
        );
    }

    #[test]
    fn agent_reload_request_deserializes_presence_patch() {
        let request: AgentReloadConfigRequest = serde_json::from_value(serde_json::json!({
            "agentId": "agent-1",
            "patch": {
                "providerId": "codex-sub",
                "model": "gpt-5.6-sol",
                "permissionMode": "fullAgency",
                "providerEnvJson": null
            }
        }))
        .unwrap();

        assert_eq!(request.agent_id, "agent-1");
        assert_eq!(
            request.patch.provider_id,
            Some(Some("codex-sub".to_string()))
        );
        assert_eq!(request.patch.model.as_deref(), Some("gpt-5.6-sol"));
        assert_eq!(request.patch.permission_mode.as_deref(), Some("fullAgency"));
        assert_eq!(request.patch.provider_env_json, Some(None));
    }

    #[test]
    fn live_channel_uptime_comes_from_the_running_instance_start() {
        let started_at = std::time::Instant::now() - std::time::Duration::from_secs(3);
        assert!(live_channel_uptime_seconds(started_at) >= 3);
    }

    #[test]
    fn bridge_message_parses_request_scoped_openclaw_reply_protocol() {
        let payload: BridgeMessagePayload = serde_json::from_value(serde_json::json!({
            "botId": "bot-1",
            "pluginId": "openclaw-lark",
            "requestId": "request-1",
            "deliveryProtocol": "openclaw-reply",
            "senderId": "user-1",
            "accountId": "account-1",
            "text": "hello",
            "chatType": "direct",
            "chatId": "chat-1"
        }))
        .unwrap();

        assert_eq!(payload.request_id.as_deref(), Some("request-1"));
        assert_eq!(payload.account_id.as_deref(), Some("account-1"));
        assert_eq!(
            payload.delivery_protocol,
            Some(crate::im::types::ImDeliveryProtocol::OpenClawReply)
        );
    }




    #[test]
    fn task_lifecycle_response_uses_the_canonical_projection() {
        let task: crate::task::Task = serde_json::from_value(serde_json::json!({
            "id": "blocked-task",
            "name": "blocked task",
            "executor": "agent",
            "workspaceId": "workspace",
            "workspacePath": "/tmp/workspace",
            "executionMode": "recurring",
            "intervalMinutes": 60,
            "sessionIds": [],
            "status": "blocked",
            "tags": [],
            "createdAt": 1,
            "updatedAt": 1,
            "statusHistory": [],
            "dispatchOrigin": "direct"
        }))
        .unwrap();

        let response = task_lifecycle_success_response(
            crate::task::TaskProjection {
                wake_activity: None,
                effective_audience: crate::task::classify_task_audience(&task),
                notification_destination: serde_json::Value::Null,
                task,
                execution_state: None,
                execution_error: None,
                next_execution_at: Some(1_780_000_000_000),
            },
            Some(3),
        );

        assert_eq!(
            response.get("taskId").and_then(Value::as_str),
            Some("blocked-task")
        );
        assert_eq!(
            response.get("status").and_then(Value::as_str),
            Some("blocked")
        );
        assert_eq!(
            response.pointer("/task/status").and_then(Value::as_str),
            Some("blocked")
        );
        assert_eq!(
            response.get("nextExecutionAt").and_then(Value::as_i64),
            Some(1_780_000_000_000)
        );
        assert_eq!(
            response
                .pointer("/task/nextExecutionAt")
                .and_then(Value::as_i64),
            Some(1_780_000_000_000)
        );
        assert_eq!(
            response.get("attemptOrdinal").and_then(Value::as_u64),
            Some(3)
        );
    }

    #[test]
    fn task_error_response_decodes_the_existing_task_op_error() {
        let response = task_error_response_value(
            crate::task_application::TaskApplicationErrorCode::MutationFailed,
            r#"{"code":"archive_user_only","message":"archive is user-only"}"#.to_string(),
        );

        assert_eq!(
            response.get("code").and_then(Value::as_str),
            Some("archive_user_only")
        );
        assert_eq!(
            response.get("error").and_then(Value::as_str),
            Some("archive is user-only")
        );
    }

    #[test]
    fn task_error_response_preserves_the_application_error_code() {
        let response = task_error_response_value(
            crate::task_application::TaskApplicationErrorCode::InvalidState,
            "task is in state 'done'; use rerun".to_string(),
        );

        assert_eq!(
            response.get("code").and_then(Value::as_str),
            Some("invalid_state")
        );
        assert_eq!(
            response.get("error").and_then(Value::as_str),
            Some("task is in state 'done'; use rerun")
        );
    }

    #[test]
    fn direct_create_request_separates_cli_origin_from_domain_input() {
        let request: TaskCreateDirectApiRequest = serde_json::from_value(serde_json::json!({
            "name": "agent-created",
            "executor": "agent",
            "workspaceId": "workspace",
            "workspacePath": "/tmp/workspace",
            "taskMdContent": "Do the work",
            "taskMdFile": "/tmp/task-discussions/d/candidates/c/task.md",
            "executionMode": "once",
            "actor": "agent",
            "source": "cli"
        }))
        .unwrap();

        assert_eq!(request.input.workspace_id, "workspace");
        assert_eq!(
            request.task_md_file.as_deref(),
            Some("/tmp/task-discussions/d/candidates/c/task.md")
        );
        assert_eq!(request.actor, Some(task::TransitionActor::Agent));
        assert_eq!(request.source, Some(task::TransitionSource::Cli));
    }

    #[test]
    fn lifecycle_requests_preserve_cli_origin() {
        let lifecycle: TaskIdApiRequest = serde_json::from_value(serde_json::json!({
            "id": "task-1",
            "actor": "agent",
            "source": "cli"
        }))
        .unwrap();
        assert_eq!(lifecycle.actor, Some(task::TransitionActor::Agent));
        assert_eq!(lifecycle.source, Some(task::TransitionSource::Cli));
    }

    #[test]
    fn mirror_failure_notice_cooldown_dedups_and_resets() {
        let mut map = std::collections::HashMap::new();
        let t0 = std::time::Instant::now();
        let cooldown = std::time::Duration::from_secs(600);

        assert!(should_emit_mirror_failure_notice(
            &mut map, "ch-1", "sess-1", t0, cooldown
        ));
        assert!(!should_emit_mirror_failure_notice(
            &mut map,
            "ch-1",
            "sess-1",
            t0 + std::time::Duration::from_secs(30),
            cooldown,
        ));
        // Different session is independent
        assert!(should_emit_mirror_failure_notice(
            &mut map,
            "ch-1",
            "sess-2",
            t0 + std::time::Duration::from_secs(30),
            cooldown,
        ));
        // After cooldown window expires, notifies again
        assert!(should_emit_mirror_failure_notice(
            &mut map,
            "ch-1",
            "sess-1",
            t0 + std::time::Duration::from_secs(601),
            cooldown,
        ));
    }

    #[test]
    fn format_mirror_failure_toast_surfaces_weixin_recovery_hint() {
        let (title, body) = format_mirror_failure_toast(
            im::channel_send::ERROR_CODE_WEIXIN_CONTEXT_TOKEN_EXPIRED,
            "sendMessage ret=-2 errmsg=prepare failed",
            Some("请在微信发送任意消息恢复"),
        );
        assert_eq!(title, "AgenTeam - 微信推送未送达");
        assert_eq!(body, "请在微信发送任意消息恢复");

        let (title, body) = format_mirror_failure_toast(
            im::channel_send::ERROR_CODE_DELIVERY_FAILED,
            &"x".repeat(150),
            None,
        );
        assert_eq!(title, "AgenTeam - IM 推送未送达");
        assert_eq!(body.chars().count(), 121);
        assert!(body.ends_with('…'));
    }

    #[test]
    fn desktop_user_mirror_skipped_only_for_weixin_user_role() {
        assert!(should_skip_desktop_user_mirror(true, "user"));
        assert!(!should_skip_desktop_user_mirror(true, "assistant"));
        assert!(!should_skip_desktop_user_mirror(false, "user"));
        assert!(!should_skip_desktop_user_mirror(false, "assistant"));
    }

    async fn spawn_test_management_router() -> (u16, tauri::async_runtime::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = tauri::async_runtime::spawn(async move {
            let _ = axum::serve(listener, build_management_router()).await;
        });
        (port, handle)
    }

    #[tokio::test]
    async fn continuity_contract_http_and_cron_updates() {
        const CHILD: &str = "AGENTEAM_TEST_CRON_CONTINUITY_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let status = crate::process_cmd::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "management_api::tests::continuity_contract_http_and_cron_updates",
                    "--nocapture",
                ])
                .env(CHILD, "1")
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }
        task::ensure_test_docs_root();
        let dir = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(task::TaskStore::new(dir.path().into()));
        task::set_task_store(store.clone());
        let row = store
            .create_direct(
                serde_json::from_value(serde_json::json!({
                    "name":"tracked","workspaceId":"ws","workspacePath":dir.path(),
                    "taskMdContent":"check","executionMode":"once","executor":"agent"
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        let id = &row.id;
        store
            .bind_external_thread(
                id,
                task::ThreadKey::new("github", "org/repo", "issue#1").unwrap(),
                task::ThreadRole::Owner,
            )
            .await
            .unwrap();
        let (running, _) = store
            .update_status(task::TaskUpdateStatusInput {
                id: id.clone(),
                status: task::TaskStatus::Running,
                actor: task::TransitionActor::User,
                source: None,
                message: None,
            })
            .await
            .unwrap();
        let (port, server) = spawn_test_management_router().await;
        let client = crate::local_http::builder().build().unwrap();
        let post = |route: &str| {
            client
                .post(format!("http://127.0.0.1:{port}/api/{route}"))
                .header(
                    crate::external_cli::INTERNAL_TOKEN_HEADER,
                    crate::external_cli::internal_token(),
                )
        };
        let patch = serde_json::json!({"prompt":"changed"});
        let response = post("cron/update")
            .json(&serde_json::json!({"taskId":id,"patch":patch}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        let body: serde_json::Value = response.json().await.unwrap();
        assert!(
            body["error"].as_str().unwrap().contains("tracked"),
            "{body}"
        );
        let error = cron_task::get_cron_task_manager()
            .update_task_fields(id, patch)
            .await
            .unwrap_err();
        assert!(error.contains("tracked"));
        let response = post("task/update").json(&serde_json::json!({
            "id":id, "name":"changed", "continuity":{"op":"add","id":"proof","label":"check","kind":"verification","required":true}
        })).send().await.unwrap();
        assert_eq!(response.status().as_u16(), 400);
        assert_eq!(
            serde_json::to_value(store.get(id).await.unwrap()).unwrap(),
            serde_json::to_value(running).unwrap()
        );
        for action in [
            serde_json::json!({"op":"add","id":"verify","label":"check","kind":"verification","required":true}),
            serde_json::json!({"op":"waive","id":"verify","proof":"reviewed"}),
        ] {
            let body: serde_json::Value = post("task/update")
                .json(&serde_json::json!({"id":id,"continuity":action}))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(body["ok"], true, "{body}");
        }
        let saved = serde_json::to_value(store.get(id).await.unwrap()).unwrap();
        assert_eq!(saved["completionEvidence"][0]["verifiedBy"], "api");
        server.abort();
    }

    #[tokio::test]
    async fn brief_sources_fetch_accepts_detector_grant_without_internal_cli_token() {
        let (port, server) = spawn_test_management_router().await;
        let client = crate::local_http::builder().build().unwrap();
        let url = format!("http://127.0.0.1:{port}/api/brief-sources/fetch");

        // 1. Missing grant without internal token must reach handler and be rejected as 403 forbidden
        //    (not 401 internal_caller_required).
        let unauthed = client
            .post(&url)
            .json(&serde_json::json!({
                "provider": "dajiala",
                "endpoint": "keyword_search",
                "params": {},
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(unauthed.status().as_u16(), 403);
        let unauthed_body: serde_json::Value = unauthed.json().await.unwrap();
        assert_eq!(unauthed_body["code"], "forbidden");

        // 2. Valid one-run Detector grant without internal token passes router auth and reaches
        //    brief_sources::proxy_fetch (validated deterministically via endpoint whitelist check).
        let (grant, guard) = crate::brief_sources::issue_test_grant(
            port,
            vec!["dajiala".to_string(), "tikhub".to_string()],
            5_000,
        );
        let authed = client
            .post(&grant.endpoint)
            .header(crate::brief_sources::GRANT_HEADER, &grant.token)
            .json(&serde_json::json!({
                "provider": "dajiala",
                "endpoint": "nonexistent_whitelist_probe",
                "params": {},
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(authed.status().as_u16(), 200);
        let authed_body: serde_json::Value = authed.json().await.unwrap();
        assert_eq!(authed_body["ok"], false);
        assert_eq!(authed_body["code"], "unknown_endpoint");

        // 3. Once the Detector run ends (GrantGuard dropped), the same grant token is revoked.
        drop(guard);
        let revoked = client
            .post(&grant.endpoint)
            .header(crate::brief_sources::GRANT_HEADER, &grant.token)
            .json(&serde_json::json!({
                "provider": "dajiala",
                "endpoint": "nonexistent_whitelist_probe",
                "params": {},
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(revoked.status().as_u16(), 403);
        let revoked_body: serde_json::Value = revoked.json().await.unwrap();
        assert_eq!(revoked_body["code"], "forbidden");

        server.abort();
    }

    #[tokio::test]
    async fn internal_management_routes_reject_missing_forged_or_detector_grant_only_requests() {
        let (port, server) = spawn_test_management_router().await;
        let client = crate::local_http::builder().build().unwrap();
        let (grant, _guard) = crate::brief_sources::issue_test_grant(
            port,
            vec!["dajiala".to_string()],
            5_000,
        );

        // Missing internal token -> 401 internal_caller_required
        let no_token = client
            .get(format!("http://127.0.0.1:{port}/api/task/list"))
            .send()
            .await
            .unwrap();
        assert_eq!(no_token.status().as_u16(), 401);
        let no_token_body: serde_json::Value = no_token.json().await.unwrap();
        assert_eq!(no_token_body["code"], "internal_caller_required");

        // Forged internal token -> 401 internal_caller_required
        let forged = client
            .get(format!("http://127.0.0.1:{port}/api/task/list"))
            .header(crate::external_cli::INTERNAL_TOKEN_HEADER, "forged-token")
            .send()
            .await
            .unwrap();
        assert_eq!(forged.status().as_u16(), 401);
        let forged_body: serde_json::Value = forged.json().await.unwrap();
        assert_eq!(forged_body["code"], "internal_caller_required");

        // Detector sourceGrant must NOT unlock any internal management route (e.g. MCP credentials)
        let grant_escalation = client
            .post(format!("http://127.0.0.1:{port}/api/credentials/mcp/get"))
            .header(crate::brief_sources::GRANT_HEADER, &grant.token)
            .json(&serde_json::json!({ "key": "test" }))
            .send()
            .await
            .unwrap();
        assert_eq!(grant_escalation.status().as_u16(), 401);
        let grant_escalation_body: serde_json::Value = grant_escalation.json().await.unwrap();
        assert_eq!(grant_escalation_body["code"], "internal_caller_required");

        server.abort();
    }

    #[test]
    fn offline_channel_failure_record_covers_all_platforms_and_skips_silent_and_weixin_user() {
        let wx_disabled = im::session_delivery::PersistedSessionChannelBinding {
            channel_id: "ch-wx".to_string(),
            platform: "openclaw:openclaw-weixin".to_string(),
            channel_name: Some("微信".to_string()),
            source_type: im::types::ImSourceType::Private,
            enabled: false,
        };
        let fs_offline = im::session_delivery::PersistedSessionChannelBinding {
            channel_id: "ch-fs".to_string(),
            platform: "feishu".to_string(),
            channel_name: Some("飞书".to_string()),
            source_type: im::types::ImSourceType::Private,
            enabled: true,
        };
        let dt_disabled = im::session_delivery::PersistedSessionChannelBinding {
            channel_id: "ch-dt".to_string(),
            platform: "dingtalk".to_string(),
            channel_name: Some("钉钉".to_string()),
            source_type: im::types::ImSourceType::Private,
            enabled: false,
        };
        let tg_disabled = im::session_delivery::PersistedSessionChannelBinding {
            channel_id: "ch-tg".to_string(),
            platform: "telegram".to_string(),
            channel_name: Some("Telegram".to_string()),
            source_type: im::types::ImSourceType::Private,
            enabled: false,
        };

        let cases: Vec<(String, String)> =
            serde_json::from_str(include_str!("../../src/shared/assistantChannelCases.json"))
                .unwrap();
        for (input, expected) in cases {
            let record = build_offline_channel_failure_record(
                "s",
                "m",
                &wx_disabled,
                "assistant",
                &input,
                false,
            );
            if expected.is_empty() {
                assert!(record.is_none());
            } else {
                assert_eq!(
                    record.unwrap().retry_text.as_deref(),
                    Some(expected.as_str())
                );
            }
        }

        // Substantive assistant replies record retryable Failed receipts on all platforms.
        let wx_rec = build_offline_channel_failure_record(
            "sess-1",
            "msg-1",
            &wx_disabled,
            "assistant",
            "任务已完成",
            false,
        )
        .expect("disabled WeChat channel must emit Failed receipt");
        assert_eq!(wx_rec.status, im::delivery_receipts::ImDeliveryStatus::Failed);
        assert_eq!(wx_rec.error.as_deref(), Some("渠道已停用"));
        assert_eq!(wx_rec.retry_text.as_deref(), Some("任务已完成"));
        assert_eq!(wx_rec.retry_role.as_deref(), Some("assistant"));

        let fs_rec = build_offline_channel_failure_record(
            "sess-2",
            "msg-2",
            &fs_offline,
            "assistant",
            "飞书汇报",
            false,
        )
        .expect("offline Feishu channel must emit Failed receipt");
        assert_eq!(fs_rec.error.as_deref(), Some("渠道离线"));

        for binding in [&dt_disabled, &tg_disabled] {
            let rec = build_offline_channel_failure_record(
                "sess-x",
                "msg-x",
                binding,
                "assistant",
                "正文",
                false,
            )
            .expect("disabled channel must emit Failed receipt");
            assert_eq!(rec.error.as_deref(), Some("渠道已停用"));
            assert_eq!(rec.retry_text.as_deref(), Some("正文"));
        }

        // Silent / empty replies must NOT record Failed receipts (coordinated with PR #246).
        for silent in ["", "   ", "<NO_REPLY>", "NO_REPLY", "  <NO_REPLY>  "] {
            assert!(
                build_offline_channel_failure_record(
                    "sess-1",
                    "msg-silent",
                    &wx_disabled,
                    "assistant",
                    silent,
                    false,
                )
                .is_none(),
                "silent reply {:?} must not emit Failed receipt",
                silent
            );
        }

        // WeChat keeps skipping user-role desktop mirror, while non-WeChat keeps recording it.
        assert!(build_offline_channel_failure_record(
            "sess-1",
            "msg-u",
            &wx_disabled,
            "user",
            "桌面提问",
            false,
        )
        .is_none());
        assert!(build_offline_channel_failure_record(
            "sess-2",
            "msg-u",
            &fs_offline,
            "user",
            "桌面提问",
            false,
        )
        .is_some());
    }

    #[test]
    fn protocol_leak_offline() {
        let cases: Vec<(String, String)> =
            serde_json::from_str(include_str!("../../src/shared/assistantChannelCases.json"))
                .unwrap();
        for (input, expected) in cases {
            assert_eq!(
                should_record_offline_channel_failure(true, "assistant", &input, false),
                !expected.is_empty()
            );
        }
    }

    #[test]
    fn silent_assistant_mirror_is_skipped_before_receipt_or_send() {
        assert!(should_skip_silent_assistant_mirror(
            "assistant",
            "<NO_REPLY>",
            false
        ));
        assert!(should_skip_silent_assistant_mirror(
            "assistant",
            "  NO_REPLY\n",
            false
        ));
        assert!(!should_skip_silent_assistant_mirror(
            "assistant",
            "<NO_REPLY>",
            true
        ));
        assert!(!should_skip_silent_assistant_mirror(
            "user",
            "<NO_REPLY>",
            false
        ));
        assert!(!should_skip_silent_assistant_mirror(
            "assistant",
            "不要显示 <NO_REPLY>",
            false
        ));
    }

}
