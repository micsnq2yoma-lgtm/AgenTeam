//! AgenTeam desktop auto-updater.
//!
//! Only the public stable feed is enabled. The coordinator restores verified
//! cache entries and checks for releases without downloading on discovery.
//! Download and restart require separate user actions. Native install checks
//! the release against the public feed and verifies the cached package again.

mod cache;
mod coordinator;
#[cfg(windows)]
pub use coordinator::selfcheck::run_updater_selfcheck;
mod pop;
mod state;
mod verify;
mod version;

pub use coordinator::{EligibilityResponse, InstallReadyResponse};
pub use state::{UpdaterErrorCode, UpdaterSnapshot};

use crate::logger;
use crate::sidecar::ManagedSidecar;
use serde::Serialize;
#[cfg(any(target_os = "windows", test))]
use std::time::{Duration, SystemTime};
#[cfg(target_os = "windows")]
use tauri::{Emitter, Manager};
use tauri::{AppHandle, State};

// Linux is distributed as deb; the AppImage updater cannot install it.
// `--qa-sandbox` disables real external auto-update traffic unless the test
// harness explicitly opts in with AGENTEAM_QA_ALLOW_REAL_UPDATES.
fn update_disabled_reason_for(
    is_debug_build: bool,
    platform: &str,
    qa_sandbox: bool,
    qa_allow_real_updates: bool,
) -> Option<&'static str> {
    if qa_sandbox && !qa_allow_real_updates {
        Some("UPDATER_DISABLED_IN_QA_SANDBOX")
    } else if platform == "linux" {
        Some("UPDATER_MANUAL_INSTALL_REQUIRED")
    } else if is_debug_build {
        Some("UPDATER_DISABLED_IN_DEVELOPMENT")
    } else {
        None
    }
}

#[cfg(test)]
fn update_disabled_reason(is_debug_build: bool, platform: &str) -> Option<&'static str> {
    update_disabled_reason_for(is_debug_build, platform, false, false)
}

fn qa_allow_real_updates_enabled() -> bool {
    std::env::var("AGENTEAM_QA_ALLOW_REAL_UPDATES")
        .map(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes"
            )
        })
        .unwrap_or(false)
}

pub(super) fn current_update_disabled_reason() -> Option<&'static str> {
    update_disabled_reason_for(
        cfg!(debug_assertions),
        std::env::consts::OS,
        crate::qa_sandbox::is_qa_sandbox(),
        qa_allow_real_updates_enabled(),
    )
}

#[cfg(any(target_os = "windows", test))]
const WINDOWS_UPDATER_TEMP_DIR_GRACE: Duration = Duration::from_secs(24 * 60 * 60);

#[cfg(any(target_os = "windows", test))]
#[derive(Debug, Default, PartialEq, Eq)]
struct UpdaterTempCleanupStats {
    matched: usize,
    removed: usize,
    skipped_fresh: usize,
    skipped_non_dir: usize,
    skipped_reparse_or_symlink: usize,
    failed: usize,
}

#[cfg(any(target_os = "windows", test))]
fn is_semver_like(version: &str) -> bool {
    fn is_numeric_identifier(part: &str) -> bool {
        !part.is_empty()
            && part.chars().all(|c| c.is_ascii_digit())
            && (part.len() == 1 || !part.starts_with('0'))
    }

    fn is_valid_identifier(part: &str, allow_numeric_leading_zero: bool) -> bool {
        if part.is_empty() || !part.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            return false;
        }
        allow_numeric_leading_zero
            || !part.chars().all(|c| c.is_ascii_digit())
            || is_numeric_identifier(part)
    }

    let (without_build, build) = match version.split_once('+') {
        Some((base, build)) => (base, Some(build)),
        None => (version, None),
    };
    if build.is_some_and(|build| {
        build.is_empty()
            || build
                .split('.')
                .any(|part| !is_valid_identifier(part, true))
    }) {
        return false;
    }

    let (core, prerelease) = match without_build.split_once('-') {
        Some((core, prerelease)) => (core, Some(prerelease)),
        None => (without_build, None),
    };
    if prerelease.is_some_and(|prerelease| {
        prerelease.is_empty()
            || prerelease
                .split('.')
                .any(|part| !is_valid_identifier(part, false))
    }) {
        return false;
    }

    let mut parts = core.split('.');
    let Some(major) = parts.next() else {
        return false;
    };
    let Some(minor) = parts.next() else {
        return false;
    };
    let Some(patch) = parts.next() else {
        return false;
    };
    if parts.next().is_some() {
        return false;
    }
    [major, minor, patch]
        .iter()
        .all(|part| is_numeric_identifier(part))
}

#[cfg(any(target_os = "windows", test))]
fn parse_windows_updater_temp_dir_version<'a>(name: &'a str, app_name: &str) -> Option<&'a str> {
    let rest = name.strip_prefix(app_name)?.strip_prefix('-')?;
    let (version, suffix) = rest.split_once("-updater-")?;
    if suffix.is_empty() || !is_semver_like(version) {
        return None;
    }
    Some(version)
}

#[cfg(any(target_os = "windows", test))]
fn metadata_is_reparse_or_symlink(metadata: &std::fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }

    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

#[cfg(any(target_os = "windows", test))]
fn cleanup_stale_windows_updater_temp_dirs_in(
    temp_root: &std::path::Path,
    app_name: &str,
    now: SystemTime,
    grace: Duration,
) -> Result<UpdaterTempCleanupStats, String> {
    let entries = std::fs::read_dir(temp_root)
        .map_err(|e| format!("Failed to read temp dir '{}': {}", temp_root.display(), e))?;
    let mut stats = UpdaterTempCleanupStats::default();

    for entry_result in entries {
        let entry = match entry_result {
            Ok(entry) => entry,
            Err(_) => {
                stats.failed += 1;
                continue;
            }
        };
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let Some(_version) = parse_windows_updater_temp_dir_version(name, app_name) else {
            continue;
        };
        stats.matched += 1;

        let path = entry.path();
        let metadata = match std::fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(_) => {
                stats.failed += 1;
                continue;
            }
        };
        if metadata_is_reparse_or_symlink(&metadata) {
            stats.skipped_reparse_or_symlink += 1;
            continue;
        }
        if !metadata.is_dir() {
            stats.skipped_non_dir += 1;
            continue;
        }

        let modified = metadata.modified().or_else(|_| metadata.created());
        let Ok(modified) = modified else {
            stats.failed += 1;
            continue;
        };
        let Ok(age) = now.duration_since(modified) else {
            stats.skipped_fresh += 1;
            continue;
        };
        if age < grace {
            stats.skipped_fresh += 1;
            continue;
        }

        match std::fs::remove_dir_all(&path) {
            Ok(()) => stats.removed += 1,
            Err(_) => stats.failed += 1,
        }
    }

    Ok(stats)
}

#[cfg(target_os = "windows")]
async fn cleanup_stale_windows_updater_temp_dirs(app: &AppHandle) {
    let app_name = app.package_info().name.clone();
    let temp_root = std::env::temp_dir();
    let temp_root_for_cleanup = temp_root.clone();
    let cleanup_result = tauri::async_runtime::spawn_blocking(move || {
        cleanup_stale_windows_updater_temp_dirs_in(
            &temp_root_for_cleanup,
            &app_name,
            SystemTime::now(),
            WINDOWS_UPDATER_TEMP_DIR_GRACE,
        )
    })
    .await;

    match cleanup_result {
        Ok(Ok(stats)) => {
            if stats.matched > 0 || stats.failed > 0 {
                logger::info(
                    app,
                    format!(
                        "[Updater] Windows temp GC scanned '{}': matched={}, removed={}, fresh={}, non_dir={}, reparse_or_symlink={}, failed={}",
                        temp_root.display(),
                        stats.matched,
                        stats.removed,
                        stats.skipped_fresh,
                        stats.skipped_non_dir,
                        stats.skipped_reparse_or_symlink,
                        stats.failed
                    ),
                );
            }
        }
        Ok(Err(e)) => {
            logger::error(app, format!("[Updater] Windows temp GC skipped: {}", e));
        }
        Err(e) => {
            logger::error(app, format!("[Updater] Windows temp GC task failed: {}", e));
        }
    }
}

/// Update information sent to the frontend (only when download is complete)
#[derive(Clone, Serialize)]
pub struct UpdateReadyInfo {
    pub version: String,
}

/// Download progress sent to the frontend during download
#[derive(Clone, Serialize)]
pub struct DownloadProgress {
    /// Bytes downloaded so far
    pub downloaded: u64,
    /// Total file size (None if server didn't provide Content-Length)
    pub total: Option<u64>,
    /// Progress percentage 0-100 (None if total is unknown)
    pub percent: Option<u32>,
}

/// Initialize updater runtime state once during Tauri setup.
pub(crate) fn initialize_runtime(app: &AppHandle) {
    coordinator::initialize_runtime(app);
}

/// Synchronous account change hook called by the Hub account manager before
/// renderer notifications. Never re-enters the Hub account manager.
pub(crate) fn on_hub_account_changed(status: &crate::hub_account::types::HubAccountStatus) {
    coordinator::on_hub_account_changed(status);
}

// ---------------------------------------------------------------------------
// ISS-023 commands
// ---------------------------------------------------------------------------

/// Current authoritative updater snapshot.
#[tauri::command]
pub fn updater_get_state(app: AppHandle) -> UpdaterSnapshot {
    coordinator::snapshot_now(&app)
}

/// Compatibility command. Desktop updates do not query Hub eligibility.
#[tauri::command]
pub async fn updater_check_eligibility(app: AppHandle) -> EligibilityResponse {
    coordinator::check_eligibility(&app).await
}

/// Compatibility command. Only stable is accepted.
#[tauri::command]
pub async fn updater_set_channel(
    app: AppHandle,
    channel: String,
) -> Result<UpdaterSnapshot, String> {
    coordinator::set_channel(&app, &channel).await
}

/// Run one check on the current effective channel.
#[tauri::command]
pub async fn updater_check_for_update(app: AppHandle) -> UpdaterSnapshot {
    coordinator::check_for_update(app).await
}

/// Install the verified Ready candidate through the platform handoff.
#[tauri::command]
pub async fn updater_install_ready(
    app: AppHandle,
    state: State<'_, ManagedSidecar>,
    im_state: State<'_, crate::im::ManagedImBots>,
    agent_state: State<'_, crate::im::ManagedAgents>,
    terminal_state: State<'_, std::sync::Arc<crate::terminal::TerminalManager>>,
    browser_state: State<'_, std::sync::Arc<crate::browser::BrowserManager>>,
) -> Result<InstallReadyResponse, String> {
    if let Some(reason) = current_update_disabled_reason() {
        return Err(reason.to_string());
    }
    match coordinator::prepare_install(&app).await {
        coordinator::InstallPrepOutcome::Started(mut prepared) => {
            perform_platform_install(
                &app,
                &mut prepared,
                state.inner(),
                im_state.inner(),
                agent_state.inner(),
                terminal_state.inner(),
                browser_state.inner(),
            )
            .await?;
            Ok(InstallReadyResponse { started: true })
        }
        coordinator::InstallPrepOutcome::Failed { message, .. } => Err(message),
    }
}

// ---------------------------------------------------------------------------
// Legacy stable-channel compatibility commands
// ---------------------------------------------------------------------------

/// Look up the installable version for Settings using the coordinator.
#[tauri::command]
pub async fn check_available_update_version(app: AppHandle) -> Result<Option<String>, String> {
    if let Some(reason) = current_update_disabled_reason() {
        return Err(reason.to_string());
    }
    coordinator::check_for_update(app.clone()).await;
    Ok(coordinator::pending_ready_version(&app))
}

/// Compatibility check. True only when a verified package is ready.
#[tauri::command]
pub async fn check_and_download_update(app: AppHandle) -> Result<bool, String> {
    logger::info(&app, "[Updater] Manual update check requested");
    if let Some(reason) = current_update_disabled_reason() {
        return Err(reason.to_string());
    }
    coordinator::check_for_update(app.clone()).await;
    Ok(coordinator::pending_ready_version(&app).is_some())
}

/// Command: Restart the application to apply the update.
///
/// `request_restart` reliably routes through `RunEvent::ExitRequested`, whose
/// app lifecycle owner closes IM agents, Sidecars, terminals, browsers, and the
/// process lock before Tauri relaunches.
#[tauri::command]
pub fn restart_app(app: AppHandle) {
    logger::info(&app, "[Updater] Restarting application to apply update...");
    app.request_restart();
}

/// Command: Check if a verified deferred update exists on disk.
#[tauri::command]
pub fn check_pending_update(app: AppHandle) -> Option<String> {
    if let Some(reason) = current_update_disabled_reason() {
        logger::info(
            &app,
            format!("[Updater] Pending update install disabled: {reason}"),
        );
        return None;
    }
    coordinator::pending_ready_version(&app)
}

/// Command: Install a previously verified update (Windows/macOS).
#[tauri::command]
pub async fn install_pending_update(
    app: AppHandle,
    state: State<'_, ManagedSidecar>,
    im_state: State<'_, crate::im::ManagedImBots>,
    agent_state: State<'_, crate::im::ManagedAgents>,
    terminal_state: State<'_, std::sync::Arc<crate::terminal::TerminalManager>>,
    browser_state: State<'_, std::sync::Arc<crate::browser::BrowserManager>>,
) -> Result<(), String> {
    if let Some(reason) = current_update_disabled_reason() {
        return Err(reason.to_string());
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = app;
        let _ = state;
        let _ = im_state;
        let _ = agent_state;
        let _ = terminal_state;
        let _ = browser_state;
        return Err("install_pending_update is unsupported on this platform".to_string());
    }

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        match coordinator::prepare_install(&app).await {
            coordinator::InstallPrepOutcome::Started(mut prepared) => {
                perform_platform_install(
                    &app,
                    &mut prepared,
                    state.inner(),
                    im_state.inner(),
                    agent_state.inner(),
                    terminal_state.inner(),
                    browser_state.inner(),
                )
                .await
            }
            coordinator::InstallPrepOutcome::Failed { message, .. } => Err(message),
        }
    }
}

/// Command: sanitized connectivity diagnostic on the current effective channel.
#[tauri::command]
pub async fn test_update_connectivity(app: AppHandle) -> Result<String, String> {
    coordinator::diagnose_connectivity(&app).await
}

// ---------------------------------------------------------------------------
// Startup background check
// ---------------------------------------------------------------------------

/// Check on startup without automatically downloading the candidate.
pub async fn check_update_on_startup(app: AppHandle) {
    if let Some(reason) = current_update_disabled_reason() {
        logger::info(
            &app,
            format!("[Updater] Automatic updates disabled: {reason}"),
        );
        return;
    }

    // Wait 60 seconds before checking — startup is heavy enough without an
    // updater HTTPS round-trip racing the user's first action.
    tokio::time::sleep(std::time::Duration::from_secs(60)).await;

    #[cfg(target_os = "windows")]
    cleanup_stale_windows_updater_temp_dirs(&app).await;

    logger::info(&app, "[Updater] Starting background update check...");
    let snapshot = coordinator::check_for_update(app.clone()).await;
    logger::info(
        &app,
        format!(
            "[Updater] Background update check finished phase={:?} error={} version={}",
            snapshot.phase,
            snapshot
                .error_code
                .map(UpdaterErrorCode::as_str)
                .unwrap_or("none"),
            snapshot.version.as_deref().unwrap_or("none"),
        ),
    );
}

// ---------------------------------------------------------------------------
// Platform install handoff
// ---------------------------------------------------------------------------

// Shutdown errors can include process lists, local paths and command arguments.
// Only log known codes, never an arbitrary prefix or a formatted error chain.
#[cfg(any(target_os = "windows", test))]
fn shutdown_failure_reason(error: &str) -> &'static str {
    match error.split(':').next().unwrap_or_default() {
        "UPDATE_SHUTDOWN_ALREADY_IN_PROGRESS" => "already_in_progress",
        "UPDATE_SHUTDOWN_GATE_POISONED" | "poisoned lock" => "gate_poisoned",
        "UPDATE_PROCESSES_STILL_RUNNING" => "processes_still_running",
        "UPDATE_FILES_STILL_LOCKED" => "files_still_locked",
        "UPDATE_LOCK_PROBE_UNAVAILABLE" => "lock_probe_unavailable",
        "knowledge ingestion shutdown" => "ingest_exit_unconfirmed",
        "document manager lock poisoned" => "document_lock_poisoned",
        "DOCUMENT_WORKER_EXIT_UNCONFIRMED" => "document_exit_unconfirmed",
        "stop_pending" => "stop_pending",
        "component_contract" => "component_contract",
        _ => "unclassified",
    }
}

#[cfg(any(target_os = "windows", target_os = "macos", test))]
fn installer_failure_reason(error: &tauri_plugin_updater::Error) -> String {
    use tauri_plugin_updater::Error;
    match error {
        Error::Io(io) => format!("io kind={:?} os_code={:?}", io.kind(), io.raw_os_error()),
        Error::InvalidUpdaterFormat => "invalid_format".into(),
        Error::FailedToDetermineExtractPath => "extract_path_unavailable".into(),
        Error::BinaryNotFoundInArchive => "binary_missing".into(),
        Error::TempDirNotFound => "temp_dir_missing".into(),
        Error::TempDirNotOnSameMountPoint => "temp_dir_wrong_volume".into(),
        Error::AuthenticationFailed => "authentication_failed".into(),
        Error::PackageInstallFailed => "package_install_failed".into(),
        _ => "unclassified".into(),
    }
}

#[cfg(any(target_os = "windows", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct WindowsInstallRollbackScope {
    im_stopped: bool,
    sidecars_stopped: bool,
}

#[cfg(any(target_os = "windows", test))]
#[allow(clippy::too_many_arguments)]
async fn run_windows_install_lifecycle<
    G,
    FPreflight,
    FBeginGuard,
    FStopIm,
    FutStopIm,
    FStopTerminals,
    FutStopTerminals,
    FStopBrowsers,
    FutStopBrowsers,
    FQuiesceCliproxy,
    FutQuiesceCliproxy,
    FShutdownSidecars,
    FInstall,
    FRecover,
    FutRecover,
>(
    preflight: FPreflight,
    begin_guard: FBeginGuard,
    stop_im: FStopIm,
    stop_terminals: FStopTerminals,
    stop_browsers: FStopBrowsers,
    quiesce_cliproxy: FQuiesceCliproxy,
    shutdown_sidecars: FShutdownSidecars,
    run_installer: FInstall,
    recover: FRecover,
) -> Result<(), String>
where
    FPreflight: FnOnce() -> Result<(), String>,
    FBeginGuard: FnOnce() -> Result<G, String>,
    FStopIm: FnOnce() -> FutStopIm,
    FutStopIm: std::future::Future<Output = ()>,
    FStopTerminals: FnOnce() -> FutStopTerminals,
    FutStopTerminals: std::future::Future<Output = Result<(), String>>,
    FStopBrowsers: FnOnce() -> FutStopBrowsers,
    FutStopBrowsers: std::future::Future<Output = ()>,
    FQuiesceCliproxy: FnOnce() -> FutQuiesceCliproxy,
    FutQuiesceCliproxy: std::future::Future<Output = Result<(), String>>,
    FShutdownSidecars: FnOnce() -> Result<(), String>,
    FInstall: FnOnce() -> Result<(), String>,
    FRecover: FnOnce(WindowsInstallRollbackScope) -> FutRecover,
    FutRecover: std::future::Future<Output = ()>,
{
    // Stage 0: Non-destructive preflight before acquiring the update shutdown
    // gate or stopping any owners (sidecar-global, session sidecars, IM bots).
    preflight()?;

    // Stage 1: Enter update-quiesce admission gate.
    let update_shutdown_guard = begin_guard()?;

    let mut scope = WindowsInstallRollbackScope {
        im_stopped: false,
        sidecars_stopped: false,
    };

    let stage_result: Result<(), String> = async {
        stop_im().await;
        scope.im_stopped = true;

        stop_terminals().await?;
        stop_browsers().await;
        quiesce_cliproxy().await?;

        // Mark sidecars/workers as stopped BEFORE entering shutdown_sidecars so
        // any mid-way failure (e.g. UPDATE_FILES_STILL_LOCKED after stop_all)
        // still triggers full global-sidecar + worker recovery.
        scope.sidecars_stopped = true;
        shutdown_sidecars()?;

        run_installer()?;
        Ok(())
    }
    .await;

    if let Err(error) = stage_result {
        // Step 1 of rollback: release UpdateShutdownGuard FIRST so lifecycle
        // birth admission returns to Open before restarting sidecar-global.
        drop(update_shutdown_guard);
        recover(scope).await;
        return Err(error);
    }

    Ok(())
}

#[cfg(target_os = "windows")]
async fn recover_runtime_after_aborted_update(
    app: &AppHandle,
    state: &ManagedSidecar,
    scope: WindowsInstallRollbackScope,
) {
    crate::ulog_warn!(
        "[updater] Recovering runtime after aborted update (im_stopped={} sidecars_stopped={})",
        scope.im_stopped,
        scope.sidecars_stopped
    );

    if scope.sidecars_stopped {
        if let Some(ingest) =
            app.try_state::<std::sync::Arc<crate::knowledge::ingest::KnowledgeIngestManager>>()
        {
            ingest.reopen();
        }
        if let Some(document_manager) = crate::document_processing::global() {
            document_manager.reopen();
        }

        if let Err(err) =
            crate::sidecar::restore_global_sidecar_desired(state, "aborted-update-recovery")
        {
            crate::ulog_warn!(
                "[updater] Failed to restore global sidecar intent after aborted update reason={}",
                shutdown_failure_reason(&err)
            );
        }

        let app_clone = app.clone();
        let state_clone = state.clone();
        match tauri::async_runtime::spawn_blocking(move || {
            crate::sidecar::start_global_sidecar(&app_clone, &state_clone)
        })
        .await
        {
            Ok(Ok(new_port)) => {
                crate::ulog_info!(
                    "[updater] Recovered global sidecar after aborted update on port {}",
                    new_port
                );
                let _ = app.emit(
                    "global-sidecar:restarted",
                    format!("http://127.0.0.1:{new_port}"),
                );
            }
            Ok(Err(err)) => {
                crate::ulog_warn!(
                    "[updater] Failed to restart global sidecar after aborted update (monitor will retry) reason={}",
                    shutdown_failure_reason(&err)
                );
            }
            Err(join_err) => {
                crate::ulog_warn!(
                    "[updater] Global sidecar recovery task panicked after aborted update: {}",
                    join_err
                );
            }
        }
    }

    if scope.im_stopped && !crate::qa_sandbox::is_qa_sandbox() {
        crate::ulog_info!("[updater] Scheduling IM and agent channel auto-start after aborted update");
        crate::im::schedule_auto_start(app.clone());
        crate::im::schedule_agent_auto_start(app.clone());
    }
}

#[allow(clippy::too_many_arguments)]
async fn perform_platform_install(
    app: &AppHandle,
    prepared: &mut coordinator::PreparedInstall,
    state: &ManagedSidecar,
    im_state: &crate::im::ManagedImBots,
    agent_state: &crate::im::ManagedAgents,
    terminal_state: &std::sync::Arc<crate::terminal::TerminalManager>,
    browser_state: &std::sync::Arc<crate::browser::BrowserManager>,
) -> Result<(), String> {
    prepared.ensure_still_installable()?;

    #[cfg(target_os = "macos")]
    {
        let _ = (state, im_state, agent_state, terminal_state, browser_state);
        logger::info(
            app,
            format!("[Updater] Installing macOS update v{}...", prepared.version),
        );
        match prepared.update.install(&prepared.bytes) {
            Ok(()) => {
                prepared.mark_completed();
                logger::info(app, "[Updater] macOS update installed; restarting now");
                app.request_restart();
                Ok(())
            }
            Err(error) => {
                crate::ulog_warn!(
                    "[updater] install failed stage=macos_install reason={}",
                    installer_failure_reason(&error)
                );
                prepared.fail_with(UpdaterErrorCode::ServerError);
                Err(format!("Installation failed: {}", error))
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        let install_version = prepared.version.clone();
        let result = run_windows_install_lifecycle(
            || {
                crate::sidecar::preflight_update_lock_probe_paths(app)
                    .map(|_| ())
                    .map_err(|error| {
                        crate::ulog_warn!(
                            "[updater] install failed stage=preflight_lock_probe reason={}",
                            shutdown_failure_reason(&error)
                        );
                        error
                    })
            },
            || {
                crate::sidecar::begin_update_shutdown().map_err(|error| {
                    crate::ulog_warn!(
                        "[updater] install failed stage=begin_update_shutdown reason={}",
                        shutdown_failure_reason(&error)
                    );
                    error
                })
            },
            || async {
                logger::info(app, "[Updater] Quiescing app owners before NSIS install...");
                crate::im::shutdown_all_channels_for_update(im_state, agent_state, state).await;
            },
            || async {
                let terminal_report = crate::terminal::close_all_terminals(terminal_state).await;
                if !terminal_report.residual.is_empty() {
                    crate::ulog_warn!(
                        "[updater] install failed stage=terminals reason=still_running count={}",
                        terminal_report.residual.len()
                    );
                    return Err(format!(
                        "UPDATE_TERMINALS_STILL_RUNNING: {}",
                        terminal_report.residual.join(" | ")
                    ));
                }
                Ok(())
            },
            || async {
                crate::browser::close_all_browsers(browser_state, app).await;
            },
            || async {
                crate::cliproxy::quiesce_for_update().await.map_err(|error| {
                    crate::ulog_warn!(
                        "[updater] install failed stage=cliproxy_quiesce reason={}",
                        shutdown_failure_reason(&error.code)
                    );
                    error.message
                })
            },
            || {
                crate::sidecar::shutdown_for_update_verified(app, state).map_err(|error| {
                    crate::ulog_warn!(
                        "[updater] install failed stage=sidecar_shutdown reason={}",
                        shutdown_failure_reason(&error)
                    );
                    error
                })
            },
            || {
                // A channel switch/logout may have happened while owners were quiescing.
                prepared.ensure_still_installable()?;
                logger::info(app, format!("[Updater] Installing v{}...", install_version));
                match prepared.update.install(&prepared.bytes) {
                    Ok(()) => {
                        // Unreachable on success (Windows installer exits the process).
                        prepared.mark_completed();
                        Ok(())
                    }
                    Err(error) => {
                        crate::ulog_warn!(
                            "[updater] install failed stage=nsis_install reason={}",
                            installer_failure_reason(&error)
                        );
                        Err(format!("Installation failed: {}", error))
                    }
                }
            },
            |scope| recover_runtime_after_aborted_update(app, state, scope),
        )
        .await;

        if let Err(error) = result {
            prepared.fail_with(UpdaterErrorCode::ServerError);
            return Err(error);
        }
        Ok(())
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = (app, state, im_state, agent_state, terminal_state, browser_state);
        Err("install_pending_update is unsupported on this platform".to_string())
    }
}

fn updater_setting<'a>(app: &'a AppHandle, name: &str) -> Result<&'a serde_json::Value, String> {
    app.config().plugins.0.get("updater").and_then(|config| config.get(name))
        .ok_or_else(|| format!("Missing updater setting {name}"))
}

/// Get the update target string for the current platform
/// Supports macOS (ARM/Intel) and Windows (x64/ARM)
fn get_update_target() -> &'static str {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        "darwin-aarch64"
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        "darwin-x86_64"
    }
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        "windows-x86_64"
    }
    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    {
        "windows-aarch64"
    }
    #[cfg(not(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "aarch64"),
    )))]
    {
        "unknown"
    }
}

/// Resolve an updater endpoint URL for raw HTTP connectivity diagnostics.
/// Static feeds (e.g. `releases/latest.json` on Windows, `releases/latest-macos.json`
/// on macOS) pass through unchanged; Tauri placeholder templates are expanded if present
/// so diagnostics never request a literal `{{arch}}` URL.
fn resolve_diagnostic_endpoint_url(raw_url: &str, target: &str, current_version: &str) -> String {
    let arch = target.rsplit_once('-').map_or(target, |(_, arch)| arch);
    raw_url
        .replace("{{target}}", target)
        .replace("{{arch}}", arch)
        .replace("{{current_version}}", current_version)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_quiesce_diagnostics_never_include_free_form_error_details() {
        assert_eq!(
            shutdown_failure_reason("UPDATE_FILES_STILL_LOCKED: /private/token=secret"),
            "files_still_locked"
        );
        assert_eq!(
            shutdown_failure_reason(
                "UPDATE_LOCK_PROBE_UNAVAILABLE: missing required path(s): tsx loader (C:\\secret\\path)"
            ),
            "lock_probe_unavailable"
        );
        assert_eq!(shutdown_failure_reason("secret: value"), "unclassified");
        let error = tauri_plugin_updater::Error::Io(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "/private/token=secret",
        ));
        assert_eq!(installer_failure_reason(&error), "io kind=PermissionDenied os_code=None");
    }

    #[test]
    fn updates_require_a_supported_release_package() {
        for is_debug in [false, true] {
            assert_eq!(
                update_disabled_reason(is_debug, "linux"),
                Some("UPDATER_MANUAL_INSTALL_REQUIRED")
            );
        }
        for platform in ["macos", "windows"] {
            assert_eq!(
                update_disabled_reason(true, platform),
                Some("UPDATER_DISABLED_IN_DEVELOPMENT")
            );
            assert_eq!(update_disabled_reason(false, platform), None);
        }
    }

    #[test]
    fn parses_windows_updater_temp_dir_names() {
        assert_eq!(
            parse_windows_updater_temp_dir_version("AgenTeam-0.2.27-updater-abcd", "AgenTeam"),
            Some("0.2.27")
        );
        assert_eq!(
            parse_windows_updater_temp_dir_version(
                "AgenTeam-1.2.3-beta.1+build.7-updater-random",
                "AgenTeam"
            ),
            Some("1.2.3-beta.1+build.7")
        );

        assert_eq!(
            parse_windows_updater_temp_dir_version("Other-0.2.27-updater-abcd", "AgenTeam"),
            None
        );
        assert_eq!(
            parse_windows_updater_temp_dir_version("AgenTeam-0.2-updater-abcd", "AgenTeam"),
            None
        );
        assert_eq!(
            parse_windows_updater_temp_dir_version("AgenTeam-01.2.3-updater-abcd", "AgenTeam"),
            None
        );
        assert_eq!(
            parse_windows_updater_temp_dir_version("AgenTeam-0.2.27-updater-", "AgenTeam"),
            None
        );
        assert_eq!(
            parse_windows_updater_temp_dir_version("AgenTeam-1.2.3--updater-abcd", "AgenTeam"),
            None
        );
        assert_eq!(
            parse_windows_updater_temp_dir_version("AgenTeam-1.2.3+-updater-abcd", "AgenTeam"),
            None
        );
        assert_eq!(
            parse_windows_updater_temp_dir_version("AgenTeam-1.2.3-01-updater-abcd", "AgenTeam"),
            None
        );
        assert_eq!(
            parse_windows_updater_temp_dir_version("AgenTeam-0.2.27", "AgenTeam"),
            None
        );
    }

    #[test]
    fn cleanup_removes_only_stale_owned_updater_dirs() {
        let root = tempfile::tempdir().unwrap();
        let owned_dir = root.path().join("AgenTeam-0.2.9-updater-old");
        let owned_file = root.path().join("AgenTeam-0.2.10-updater-file");
        let other_dir = root.path().join("Other-0.2.9-updater-old");
        std::fs::create_dir(&owned_dir).unwrap();
        std::fs::write(&owned_file, b"not a dir").unwrap();
        std::fs::create_dir(&other_dir).unwrap();

        let stats = cleanup_stale_windows_updater_temp_dirs_in(
            root.path(),
            "AgenTeam",
            SystemTime::now() + Duration::from_secs(25 * 60 * 60),
            WINDOWS_UPDATER_TEMP_DIR_GRACE,
        )
        .unwrap();

        assert_eq!(stats.matched, 2);
        assert_eq!(stats.removed, 1);
        assert_eq!(stats.skipped_non_dir, 1);
        assert!(!owned_dir.exists());
        assert!(owned_file.exists());
        assert!(other_dir.exists());
    }

    #[test]
    fn cleanup_keeps_fresh_owned_updater_dirs() {
        let root = tempfile::tempdir().unwrap();
        let fresh_dir = root.path().join("AgenTeam-0.2.9-updater-fresh");
        std::fs::create_dir(&fresh_dir).unwrap();

        let stats = cleanup_stale_windows_updater_temp_dirs_in(
            root.path(),
            "AgenTeam",
            SystemTime::now(),
            WINDOWS_UPDATER_TEMP_DIR_GRACE,
        )
        .unwrap();

        assert_eq!(stats.matched, 1);
        assert_eq!(stats.removed, 0);
        assert_eq!(stats.skipped_fresh, 1);
        assert!(fresh_dir.exists());
    }

    #[cfg(unix)]
    #[test]
    fn cleanup_skips_symlinked_updater_dirs() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("target");
        let link = root.path().join("AgenTeam-0.2.9-updater-link");
        std::fs::create_dir(&target).unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();

        let stats = cleanup_stale_windows_updater_temp_dirs_in(
            root.path(),
            "AgenTeam",
            SystemTime::now() + Duration::from_secs(25 * 60 * 60),
            WINDOWS_UPDATER_TEMP_DIR_GRACE,
        )
        .unwrap();

        assert_eq!(stats.matched, 1);
        assert_eq!(stats.removed, 0);
        assert_eq!(stats.skipped_reparse_or_symlink, 1);
        assert!(std::fs::symlink_metadata(&link).is_ok());
        assert!(target.exists());
    }

    #[test]
    fn resolves_static_and_templated_update_endpoints() {
        assert_eq!(
            resolve_diagnostic_endpoint_url(
                "https://download.agenteamhub.com/releases/latest.json",
                "windows-x86_64",
                "0.8.11",
            ),
            "https://download.agenteamhub.com/releases/latest.json"
        );
        assert_eq!(
            resolve_diagnostic_endpoint_url(
                "https://download.agenteamhub.com/releases/latest-macos.json",
                "darwin-aarch64",
                "0.8.11",
            ),
            "https://download.agenteamhub.com/releases/latest-macos.json"
        );
        assert_eq!(
            resolve_diagnostic_endpoint_url(
                "https://download.agenteamhub.com/releases/{{target}}/{{arch}}/{{current_version}}.json",
                "darwin-aarch64",
                "0.8.11",
            ),
            "https://download.agenteamhub.com/releases/darwin-aarch64/aarch64/0.8.11.json"
        );
    }

    #[test]
    fn platform_tauri_configs_preserve_windows_feed_and_isolate_macos_feed() {
        let base: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
        let macos: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.macos.conf.json"))
                .expect("valid tauri.macos.conf.json");

        // Windows base config stays untouched (identifier + releases/latest.json).
        assert_eq!(
            base["identifier"].as_str(),
            Some("io.github.micsnq2yoma-lgtm.agenteam")
        );
        assert_eq!(
            base["bundle"]["macOS"]["minimumSystemVersion"].as_str(),
            Some("13.5")
        );
        assert_eq!(
            base["plugins"]["updater"]["endpoints"][0].as_str(),
            Some("https://download.agenteamhub.com/releases/latest.json")
        );

        // macOS overlay overrides identifier & isolated static feed without template vars.
        assert_eq!(macos["identifier"].as_str(), Some("com.agenteam.desktop"));
        assert_eq!(
            macos["bundle"]["macOS"]["minimumSystemVersion"].as_str(),
            Some("13.5")
        );
        let macos_endpoint = macos["plugins"]["updater"]["endpoints"][0]
            .as_str()
            .expect("macOS updater endpoint");
        assert_eq!(
            macos_endpoint,
            "https://download.agenteamhub.com/releases/latest-macos.json"
        );
        assert!(!macos_endpoint.contains("{{"));
    }

    #[test]
    fn qa_sandbox_disables_updates_unless_explicitly_allowed() {
        assert_eq!(
            update_disabled_reason_for(false, "windows", true, false),
            Some("UPDATER_DISABLED_IN_QA_SANDBOX")
        );
        assert_eq!(
            update_disabled_reason_for(false, "macos", true, false),
            Some("UPDATER_DISABLED_IN_QA_SANDBOX")
        );
        assert_eq!(update_disabled_reason_for(false, "windows", true, true), None);
        assert_eq!(
            update_disabled_reason_for(true, "windows", true, true),
            Some("UPDATER_DISABLED_IN_DEVELOPMENT")
        );
        assert_eq!(
            update_disabled_reason_for(false, "linux", true, true),
            Some("UPDATER_MANUAL_INSTALL_REQUIRED")
        );
    }

    #[tokio::test]
    async fn windows_install_lifecycle_preflight_failure_aborts_without_stopping_anything() {
        let mut guard_acquired = false;
        let mut im_stopped = false;
        let mut sidecars_stopped = false;
        let mut recover_called = false;

        let err = run_windows_install_lifecycle(
            || Err("UPDATE_LOCK_PROBE_UNAVAILABLE: missing required path(s): sidecar bundle".into()),
            || {
                guard_acquired = true;
                Ok(())
            },
            || async {
                im_stopped = true;
            },
            || async { Ok(()) },
            || async {},
            || async { Ok(()) },
            || {
                sidecars_stopped = true;
                Ok(())
            },
            || Ok(()),
            |_scope| async {
                recover_called = true;
            },
        )
        .await
        .expect_err("preflight failure must abort install");

        assert!(err.starts_with("UPDATE_LOCK_PROBE_UNAVAILABLE:"));
        assert!(!guard_acquired, "preflight failure must not acquire shutdown guard");
        assert!(!im_stopped, "preflight failure must not stop IM channels");
        assert!(!sidecars_stopped, "preflight failure must not stop sidecars");
        assert!(!recover_called, "nothing was stopped so recovery is unnecessary");
    }

    #[test]
    fn windows_install_lifecycle_aborted_after_shutdown_drops_guard_before_recovering_global_and_im() {
        let _serial = crate::sidecar::shutdown::UPDATE_SHUTDOWN_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        futures::executor::block_on(async {
        // Case 1: failure during sidecar shutdown (e.g. UPDATE_FILES_STILL_LOCKED after stop_all)
        let manager = crate::sidecar::create_sidecar_state();
        let recovered_scope = std::sync::Arc::new(std::sync::Mutex::new(None));
        let recovered_scope_ref = std::sync::Arc::clone(&recovered_scope);
        let manager_for_shutdown = manager.clone();
        let manager_for_recover = manager.clone();

        let err = run_windows_install_lifecycle(
            || Ok(()),
            crate::sidecar::begin_update_shutdown,
            || async {},
            || async { Ok(()) },
            || async {},
            || async { Ok(()) },
            || {
                // Simulate stop_all clearing global desired intent while guard is held
                assert!(crate::sidecar::is_update_shutdown_in_progress());
                let _ = crate::sidecar::stop_all_sidecars(&manager_for_shutdown, "test-update");
                Err("UPDATE_FILES_STILL_LOCKED: node.exe".into())
            },
            || Ok(()),
            |scope| async move {
                // Rollback MUST run AFTER UpdateShutdownGuard is dropped!
                assert!(
                    !crate::sidecar::is_update_shutdown_in_progress(),
                    "UpdateShutdownGuard must be dropped before recovery starts"
                );
                crate::sidecar::restore_global_sidecar_desired(
                    &manager_for_recover,
                    "aborted-update-recovery",
                )
                .expect("global sidecar desired intent must be restorable during rollback");
                let permit = crate::sidecar::begin_lifecycle_spawn_permit()
                    .expect("lifecycle spawn admission must be open during rollback");
                drop(permit);
                *recovered_scope_ref.lock().expect("scope lock") = Some(scope);
            },
        )
        .await
        .expect_err("lock timeout must return Err");

        assert!(err.starts_with("UPDATE_FILES_STILL_LOCKED:"));
        assert_eq!(
            *recovered_scope.lock().expect("scope lock"),
            Some(WindowsInstallRollbackScope {
                im_stopped: true,
                sidecars_stopped: true,
            })
        );

        // Case 2: failure when launching NSIS installer after all owners stopped
        let nsis_scope = std::sync::Arc::new(std::sync::Mutex::new(None));
        let nsis_scope_ref = std::sync::Arc::clone(&nsis_scope);
        let err = run_windows_install_lifecycle(
            || Ok(()),
            crate::sidecar::begin_update_shutdown,
            || async {},
            || async { Ok(()) },
            || async {},
            || async { Ok(()) },
            || Ok(()),
            || Err("Installation failed: NSIS spawn error".into()),
            |scope| async move {
                assert!(!crate::sidecar::is_update_shutdown_in_progress());
                *nsis_scope_ref.lock().expect("nsis scope lock") = Some(scope);
            },
        )
        .await
        .expect_err("NSIS launch failure must return Err");

        assert!(err.contains("Installation failed"));
        assert_eq!(
            *nsis_scope.lock().expect("nsis scope lock"),
            Some(WindowsInstallRollbackScope {
                im_stopped: true,
                sidecars_stopped: true,
            })
        );

        // Case 3: failure at terminal close (IM already stopped, sidecars not yet stopped)
        let term_scope = std::sync::Arc::new(std::sync::Mutex::new(None));
        let term_scope_ref = std::sync::Arc::clone(&term_scope);
        let err = run_windows_install_lifecycle(
            || Ok(()),
            crate::sidecar::begin_update_shutdown,
            || async {},
            || async { Err("UPDATE_TERMINALS_STILL_RUNNING: pty-1".into()) },
            || async {},
            || async { Ok(()) },
            || Ok(()),
            || Ok(()),
            |scope| async move {
                assert!(!crate::sidecar::is_update_shutdown_in_progress());
                *term_scope_ref.lock().expect("term scope lock") = Some(scope);
            },
        )
        .await
        .expect_err("terminal close failure must return Err");

        assert!(err.starts_with("UPDATE_TERMINALS_STILL_RUNNING:"));
        assert_eq!(
            *term_scope.lock().expect("term scope lock"),
            Some(WindowsInstallRollbackScope {
                im_stopped: true,
                sidecars_stopped: false,
            })
        );
        });
    }

}
