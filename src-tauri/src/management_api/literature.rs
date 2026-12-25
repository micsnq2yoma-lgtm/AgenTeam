//! Internal Management API endpoints for ISS-042 Literature v2.0 host secret
//! bridge (Sidecar -> Rust IPC only).
//!
//! Mounted inside `internal_routes` in `management_api.rs`, so every request is
//! strictly guarded by `require_internal_cli_request` (401 without valid
//! internal host token) and `egress_restricted_response`.

use axum::{http::StatusCode, response::IntoResponse, Json};

use crate::literature_host::keychain;

pub(super) async fn literature_internal_secrets_handler() -> impl IntoResponse {
    let data = tokio::task::spawn_blocking(keychain::read_internal_secrets_for_sidecar)
        .await
        .unwrap_or_default();
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "ok": true,
            "secrets": data.secrets,
        })),
    )
}

pub(super) async fn literature_secrets_status_handler() -> impl IntoResponse {
    let status = tokio::task::spawn_blocking(keychain::read_secrets_status)
        .await
        .ok();
    match status {
        Some(s) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "ok": true,
                "keychainAvailable": s.keychain_available,
                "secrets": s.secrets,
            })),
        ),
        None => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({
                "ok": false,
                "error": "failed to query literature secrets status",
            })),
        ),
    }
}

pub(super) async fn literature_secrets_migrate_handler() -> impl IntoResponse {
    let report = tokio::task::spawn_blocking(keychain::migrate_plaintext_secrets)
        .await
        .ok();
    match report {
        Some(r) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "ok": true,
                "report": r,
            })),
        ),
        None => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({
                "ok": false,
                "error": "failed to migrate literature secrets",
            })),
        ),
    }
}
