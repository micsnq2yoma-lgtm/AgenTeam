//! IPC for previewing and explicitly accepting a candidate. Keep the coordinator
//! private and share the same runtime with the startup and install paths.
use crate::updater::{self, UpdaterSnapshot};
use tauri::AppHandle;

pub(crate) struct UpdateActions;

#[tauri::command(rename = "updater_check_for_update")]
pub(crate) async fn check_for_update_with_mode(
    app: AppHandle,
    auto: Option<bool>,
) -> UpdaterSnapshot {
    if auto.unwrap_or(false) {
        updater::updater_check_for_update(app).await
    } else {
        UpdateActions::check_manually(app).await
    }
}

#[tauri::command]
pub(crate) async fn updater_download_available(app: AppHandle) -> UpdaterSnapshot {
    UpdateActions::download(app).await
}

#[tauri::command]
pub(crate) fn updater_skip_version(app: AppHandle, version: String) -> UpdaterSnapshot {
    UpdateActions::skip(&app, &version)
}

#[tauri::command]
pub(crate) async fn updater_clear_skipped_version(app: AppHandle) -> UpdaterSnapshot {
    UpdateActions::clear_skip(app).await
}

#[tauri::command]
pub(crate) fn updater_set_auto_check(app: AppHandle, enabled: bool) -> UpdaterSnapshot {
    UpdateActions::auto_check(&app, enabled)
}
