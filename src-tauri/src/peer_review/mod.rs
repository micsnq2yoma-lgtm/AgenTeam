//! ISS-041 Wave 3A: Host-authoritative multi-model peer-review module.
//!
//! Owns:
//! - Single-writer `PeerReviewStore` (`<data_dir>/peer-reviews/`)
//! - Deterministic host tallying (`tally.rs`)
//! - Desktop Tauri IPC commands (`cmd_peer_review_*`)

pub mod store;
pub mod tally;
pub mod types;

#[cfg(test)]
mod tests;

use std::sync::OnceLock;

use serde_json::json;
use tauri::Emitter;

use store::PeerReviewStore;
use types::{
    CancelPeerReviewRunResult, PeerReviewError, PeerReviewRun, SubmitDecisionRequest,
};

static STORE: OnceLock<Result<PeerReviewStore, String>> = OnceLock::new();

pub fn global_store() -> Result<&'static PeerReviewStore, PeerReviewError> {
    STORE
        .get_or_init(|| {
            let root =
                crate::app_dirs::agenteam_data_dir().ok_or("Missing app data directory")?;
            PeerReviewStore::open(&root)
        })
        .as_ref()
        .map_err(|e| PeerReviewError::storage(e.clone()))
}

pub fn broadcast_changed(run: &PeerReviewRun) {
    if let Some(app) = crate::logger::get_app_handle() {
        let _ = app.emit(
            "peer-review:changed",
            json!({
                "runId": run.run_id,
                "callerSessionId": run.caller_session_id,
                "phase": run.phase,
                "revision": run.revision,
                "fence": run.fence,
            }),
        );
    }
}

fn format_ipc_error(err: PeerReviewError) -> String {
    serde_json::to_string(&err).unwrap_or_else(|_| err.to_string())
}

#[tauri::command]
pub(crate) async fn cmd_peer_review_get_run(run_id: String) -> Result<PeerReviewRun, String> {
    let store = global_store().map_err(format_ipc_error)?;
    store.get_run(&run_id).map_err(format_ipc_error)
}

#[tauri::command]
pub(crate) async fn cmd_peer_review_list_session_runs(
    caller_session_id: String,
) -> Result<Vec<PeerReviewRun>, String> {
    let store = global_store().map_err(format_ipc_error)?;
    store
        .list_session_runs(&caller_session_id)
        .map_err(format_ipc_error)
}

#[tauri::command]
pub(crate) async fn cmd_peer_review_cancel_run(
    run_id: String,
    reason: Option<String>,
) -> Result<CancelPeerReviewRunResult, String> {
    let store = global_store().map_err(format_ipc_error)?;
    let result = store.cancel_run(&run_id, reason).map_err(format_ipc_error)?;
    broadcast_changed(&result.run);
    Ok(result)
}

#[tauri::command]
pub(crate) async fn cmd_peer_review_submit_decision(
    request: SubmitDecisionRequest,
) -> Result<PeerReviewRun, String> {
    let store = global_store().map_err(format_ipc_error)?;
    let run = store.submit_decision(request).map_err(format_ipc_error)?;
    broadcast_changed(&run);
    Ok(run)
}
