//! Internal Management API endpoints for ISS-038 desktop control companion
//! activity reporting, status queries, and emergency stop.
//!
//! Mounted inside `internal_routes` in `management_api.rs`, so every request is
//! strictly guarded by `require_internal_cli_request` (401 without valid
//! internal host token) and `egress_restricted_response`.

use axum::{http::StatusCode, response::IntoResponse, Json};

use crate::companion_overlay::{CompanionOverlayMode, CompanionStopSource};
use crate::desktop_control_runtime::{
    self, DesktopControlActivityRequest, DesktopControlActivityResponse, DesktopControlPhase,
};

pub(super) async fn desktop_control_activity_handler(
    Json(req): Json<DesktopControlActivityRequest>,
) -> impl IntoResponse {
    let app = crate::logger::get_app_handle();
    let res = match tokio::task::spawn_blocking(move || {
        desktop_control_runtime::global_coordinator().report_activity(app, req)
    })
    .await
    {
        Ok(res) => res,
        Err(err) => {
            crate::ulog_warn!(
                "[management_api/desktop_control] report_activity blocking task failed: {err}"
            );
            DesktopControlActivityResponse {
                ok: false,
                allowed: false,
                emergency_stopped: true,
                generation: 0,
                mode: CompanionOverlayMode::Paused,
                phase: DesktopControlPhase::EmergencyStopped,
                overlay_active: false,
            }
        }
    };
    (StatusCode::OK, Json(res))
}

pub(super) async fn desktop_control_emergency_stop_handler() -> impl IntoResponse {
    let app = crate::logger::get_app_handle();
    let status = desktop_control_runtime::global_coordinator()
        .emergency_stop(app, CompanionStopSource::HostMainUi);
    (StatusCode::OK, Json(status))
}

pub(super) async fn desktop_control_resume_handler() -> impl IntoResponse {
    let app = crate::logger::get_app_handle();
    let status = desktop_control_runtime::global_coordinator().resume_after_stop(app);
    (StatusCode::OK, Json(status))
}

pub(super) async fn desktop_control_status_handler() -> impl IntoResponse {
    let status = desktop_control_runtime::global_coordinator().status();
    (StatusCode::OK, Json(status))
}
