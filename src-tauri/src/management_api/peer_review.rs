//! ISS-041 Wave 3A: Internal Management API routes for `PeerReviewRun`
//! single-writer state machine and `host-run` result Sink.
//!
//! Mounted inside `internal_routes` in `management_api.rs`, so every request is
//! guarded by `require_internal_cli_request` (401 without valid internal host
//! token) and `egress_restricted_response`.

use axum::{
    extract::{DefaultBodyLimit, Path},
    http::StatusCode,
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};

use crate::peer_review::{
    broadcast_changed, global_store,
    store::PeerReviewStore,
    types::{
        AdvanceRunRequest, CancelPeerReviewRunRequest, CreatePeerReviewRunRequest,
        OutboxAckRequest, PeerReviewError, PeerReviewSinkRequest, SubmitDecisionRequest,
        UpdateSeatStateRequest,
    },
};

fn error_response(err: PeerReviewError) -> (StatusCode, Json<Value>) {
    let status = match err.code {
        "run_not_found" => StatusCode::NOT_FOUND,
        "revision_conflict"
        | "stale_fence"
        | "decision_already_consumed"
        | "decision_not_consumed"
        | "outbox_superseded" => StatusCode::CONFLICT,
        "storage_error" => StatusCode::INTERNAL_SERVER_ERROR,
        _ => StatusCode::BAD_REQUEST,
    };
    let mut body = json!({
        "ok": false,
        "code": err.code,
        "error": err.message,
    });
    if let Some(obj) = body.as_object_mut() {
        if let Some(rev) = err.current_revision {
            obj.insert("currentRevision".to_owned(), json!(rev));
        }
        if let Some(fence) = err.current_fence {
            obj.insert("currentFence".to_owned(), json!(fence));
        }
    }
    (status, Json(body))
}

fn create_run_impl(
    store: &PeerReviewStore,
    req: CreatePeerReviewRunRequest,
) -> (StatusCode, Json<Value>) {
    match store.create_or_get_run(req) {
        Ok(res) => {
            if res.created {
                broadcast_changed(&res.run);
            }
            (
                StatusCode::OK,
                Json(json!({
                    "ok": true,
                    "created": res.created,
                    "run": res.run,
                })),
            )
        }
        Err(err) => error_response(err),
    }
}

fn get_run_impl(store: &PeerReviewStore, run_id: &str) -> (StatusCode, Json<Value>) {
    match store.get_run(run_id) {
        Ok(run) => (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "run": run,
            })),
        ),
        Err(err) => error_response(err),
    }
}

fn list_session_runs_impl(
    store: &PeerReviewStore,
    caller_session_id: &str,
) -> (StatusCode, Json<Value>) {
    match store.list_session_runs(caller_session_id) {
        Ok(runs) => (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "runs": runs,
            })),
        ),
        Err(err) => error_response(err),
    }
}

fn update_seat_state_impl(
    store: &PeerReviewStore,
    run_id: &str,
    req: UpdateSeatStateRequest,
) -> (StatusCode, Json<Value>) {
    match store.update_seat_state(run_id, req) {
        Ok(run) => {
            broadcast_changed(&run);
            (
                StatusCode::OK,
                Json(json!({
                    "ok": true,
                    "run": run,
                })),
            )
        }
        Err(err) => error_response(err),
    }
}

fn advance_run_impl(
    store: &PeerReviewStore,
    run_id: &str,
    req: AdvanceRunRequest,
) -> (StatusCode, Json<Value>) {
    match store.advance_run(run_id, req) {
        Ok(run) => {
            broadcast_changed(&run);
            (
                StatusCode::OK,
                Json(json!({
                    "ok": true,
                    "run": run,
                })),
            )
        }
        Err(err) => error_response(err),
    }
}

fn ingest_sink_impl(
    store: &PeerReviewStore,
    run_id: &str,
    req: PeerReviewSinkRequest,
) -> (StatusCode, Json<Value>) {
    match store.ingest_sink(run_id, req) {
        Ok(res) => {
            if let Some(run) = &res.run {
                broadcast_changed(run);
            }
            let mut body = json!({
                "ok": true,
                "accepted": res.accepted,
                "currentFence": res.current_fence,
                "revision": res.revision,
            });
            if let Some(obj) = body.as_object_mut() {
                if let Some(reason) = res.reason {
                    obj.insert("reason".to_owned(), json!(reason));
                }
                if let Some(run) = res.run {
                    obj.insert("run".to_owned(), json!(run));
                }
            }
            (StatusCode::OK, Json(body))
        }
        Err(err) => error_response(err),
    }
}

fn cancel_run_impl(
    store: &PeerReviewStore,
    run_id: &str,
    req: CancelPeerReviewRunRequest,
) -> (StatusCode, Json<Value>) {
    match store.cancel_run(run_id, req.reason) {
        Ok(res) => {
            broadcast_changed(&res.run);
            (
                StatusCode::OK,
                Json(json!({
                    "ok": true,
                    "run": res.run,
                    "inFlightRunSessionIds": res.in_flight_run_session_ids,
                })),
            )
        }
        Err(err) => error_response(err),
    }
}

fn submit_decision_impl(
    store: &PeerReviewStore,
    run_id: &str,
    mut req: SubmitDecisionRequest,
) -> (StatusCode, Json<Value>) {
    if req.run_id.trim().is_empty() {
        req.run_id = run_id.to_owned();
    } else if req.run_id != run_id {
        return error_response(PeerReviewError::bad_request(
            "run_id_mismatch",
            "Path run_id does not match request body runId",
        ));
    }
    match store.submit_decision(req) {
        Ok(run) => {
            broadcast_changed(&run);
            (
                StatusCode::OK,
                Json(json!({
                    "ok": true,
                    "run": run,
                })),
            )
        }
        Err(err) => error_response(err),
    }
}

fn ack_outbox_impl(
    store: &PeerReviewStore,
    run_id: &str,
    req: OutboxAckRequest,
) -> (StatusCode, Json<Value>) {
    match store.ack_outbox(run_id, req) {
        Ok(run) => {
            broadcast_changed(&run);
            (
                StatusCode::OK,
                Json(json!({
                    "ok": true,
                    "run": run,
                })),
            )
        }
        Err(err) => error_response(err),
    }
}

pub(super) fn routes() -> Router {
    Router::new()
        .route(
            "/api/internal/peer-review/runs",
            post(create_run_handler).layer(DefaultBodyLimit::max(256 * 1024)),
        )
        .route(
            "/api/internal/peer-review/runs/{run_id}",
            get(get_run_handler),
        )
        .route(
            "/api/internal/peer-review/session-runs/{caller_session_id}",
            get(list_session_runs_handler),
        )
        .route(
            "/api/internal/peer-review/runs/{run_id}/seat-state",
            post(update_seat_state_handler).layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .route(
            "/api/internal/peer-review/runs/{run_id}/advance",
            post(advance_run_handler).layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .route(
            "/api/internal/peer-review/runs/{run_id}/sink",
            post(ingest_sink_handler).layer(DefaultBodyLimit::max(4 * 1024 * 1024)),
        )
        .route(
            "/api/internal/peer-review/runs/{run_id}/cancel",
            post(cancel_run_handler).layer(DefaultBodyLimit::max(16 * 1024)),
        )
        .route(
            "/api/internal/peer-review/runs/{run_id}/decide",
            post(submit_decision_handler).layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .route(
            "/api/internal/peer-review/runs/{run_id}/outbox-ack",
            post(ack_outbox_handler).layer(DefaultBodyLimit::max(16 * 1024)),
        )
}

async fn create_run_handler(Json(req): Json<CreatePeerReviewRunRequest>) -> impl IntoResponse {
    let store = match global_store() {
        Ok(s) => s,
        Err(err) => return error_response(err),
    };
    create_run_impl(store, req)
}

async fn get_run_handler(Path(run_id): Path<String>) -> impl IntoResponse {
    let store = match global_store() {
        Ok(s) => s,
        Err(err) => return error_response(err),
    };
    get_run_impl(store, &run_id)
}

async fn list_session_runs_handler(Path(caller_session_id): Path<String>) -> impl IntoResponse {
    let store = match global_store() {
        Ok(s) => s,
        Err(err) => return error_response(err),
    };
    list_session_runs_impl(store, &caller_session_id)
}

async fn update_seat_state_handler(
    Path(run_id): Path<String>,
    Json(req): Json<UpdateSeatStateRequest>,
) -> impl IntoResponse {
    let store = match global_store() {
        Ok(s) => s,
        Err(err) => return error_response(err),
    };
    update_seat_state_impl(store, &run_id, req)
}

async fn advance_run_handler(
    Path(run_id): Path<String>,
    Json(req): Json<AdvanceRunRequest>,
) -> impl IntoResponse {
    let store = match global_store() {
        Ok(s) => s,
        Err(err) => return error_response(err),
    };
    advance_run_impl(store, &run_id, req)
}

async fn ingest_sink_handler(
    Path(run_id): Path<String>,
    Json(req): Json<PeerReviewSinkRequest>,
) -> impl IntoResponse {
    let store = match global_store() {
        Ok(s) => s,
        Err(err) => return error_response(err),
    };
    ingest_sink_impl(store, &run_id, req)
}

async fn cancel_run_handler(
    Path(run_id): Path<String>,
    req: Option<Json<CancelPeerReviewRunRequest>>,
) -> impl IntoResponse {
    let store = match global_store() {
        Ok(s) => s,
        Err(err) => return error_response(err),
    };
    let body = req
        .map(|Json(v)| v)
        .unwrap_or(CancelPeerReviewRunRequest { reason: None });
    cancel_run_impl(store, &run_id, body)
}

async fn submit_decision_handler(
    Path(run_id): Path<String>,
    Json(req): Json<SubmitDecisionRequest>,
) -> impl IntoResponse {
    let store = match global_store() {
        Ok(s) => s,
        Err(err) => return error_response(err),
    };
    submit_decision_impl(store, &run_id, req)
}

async fn ack_outbox_handler(
    Path(run_id): Path<String>,
    Json(req): Json<OutboxAckRequest>,
) -> impl IntoResponse {
    let store = match global_store() {
        Ok(s) => s,
        Err(err) => return error_response(err),
    };
    ack_outbox_impl(store, &run_id, req)
}

#[cfg(test)]
pub(crate) async fn spawn_test_peer_review_router(
    store: std::sync::Arc<PeerReviewStore>,
) -> (u16, tauri::async_runtime::JoinHandle<()>) {
    use axum::{extract::State, middleware};
    use std::sync::Arc;

    async fn create_with_state(
        State(store): State<Arc<PeerReviewStore>>,
        Json(req): Json<CreatePeerReviewRunRequest>,
    ) -> impl IntoResponse {
        create_run_impl(&store, req)
    }

    async fn get_with_state(
        State(store): State<Arc<PeerReviewStore>>,
        Path(run_id): Path<String>,
    ) -> impl IntoResponse {
        get_run_impl(&store, &run_id)
    }

    async fn sink_with_state(
        State(store): State<Arc<PeerReviewStore>>,
        Path(run_id): Path<String>,
        Json(req): Json<PeerReviewSinkRequest>,
    ) -> impl IntoResponse {
        ingest_sink_impl(&store, &run_id, req)
    }

    async fn decide_with_state(
        State(store): State<Arc<PeerReviewStore>>,
        Path(run_id): Path<String>,
        Json(req): Json<SubmitDecisionRequest>,
    ) -> impl IntoResponse {
        submit_decision_impl(&store, &run_id, req)
    }

    let app = Router::new()
        .route(
            "/api/internal/peer-review/runs",
            post(create_with_state).layer(DefaultBodyLimit::max(256 * 1024)),
        )
        .route(
            "/api/internal/peer-review/runs/{run_id}",
            get(get_with_state),
        )
        .route(
            "/api/internal/peer-review/runs/{run_id}/sink",
            post(sink_with_state).layer(DefaultBodyLimit::max(4 * 1024 * 1024)),
        )
        .route(
            "/api/internal/peer-review/runs/{run_id}/decide",
            post(decide_with_state).layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .with_state(store)
        .layer(middleware::from_fn(super::require_internal_cli_request));

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind test peer_review management router");
    let port = listener
        .local_addr()
        .expect("test peer_review router addr")
        .port();
    let handle = tauri::async_runtime::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (port, handle)
}
