//! IPC for previewing and explicitly accepting a candidate. Keep the coordinator
//! private and share the same runtime with the startup and install paths.
use crate::updater::{self, UpdaterSnapshot};
use tauri::AppHandle;

pub(crate) struct UpdateActions;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CheckMode {
    Auto,
    Manual,
}

impl From<Option<bool>> for CheckMode {
    fn from(auto: Option<bool>) -> Self {
        // Parameterless IPC calls from older renderers retain manual behavior.
        match auto {
            Some(true) => Self::Auto,
            Some(false) | None => Self::Manual,
        }
    }
}

#[tauri::command(rename = "updater_check_for_update")]
pub(crate) async fn check_for_update_with_mode(
    app: AppHandle,
    auto: Option<bool>,
) -> UpdaterSnapshot {
    match CheckMode::from(auto) {
        CheckMode::Auto => updater::updater_check_for_update(app).await,
        CheckMode::Manual => UpdateActions::check_manually(app).await,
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
