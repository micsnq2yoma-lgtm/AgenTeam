//! AgenTeam desktop auto-updater.
//!
//! ISS-023 coordinator owns all update state, channel selection, egress-gated
//! Hub/feed requests, cache validation and snapshots. Contract:
//! specs/tech_docs/iss023-desktop-beta-channel.md.
//!
//! Flow:
//! 1. App starts → coordinator restores verified cache → wait 60s → check via
//!    the effective channel (public stable feed or Hub-gated beta).
//! 2. Candidate downloads and verifies in the background; state is broadcast
//!    on `updater:state-changed` (and legacy events only for stable).
//! 3. User explicitly restarts/installs → stable re-checks public latest.json;
//!    beta performs fresh online authorize-install before platform install.
//! 4. Windows/macOS deferred install stays behind explicit user action.

mod cache;
mod coordinator;
mod pop;
mod state;
mod verify;
mod version;

pub use coordinator::{EligibilityResponse, InstallReadyResponse};
pub use state::{UpdaterErrorCode, UpdaterPhase, UpdaterSnapshot};

use crate::logger;
use crate::sidecar::ManagedSidecar;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
#[cfg(any(target_os = "windows", test))]
use std::time::{Duration, SystemTime};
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

/// Query Hub beta eligibility; never throws UI errors for offline/signed-out.
#[tauri::command]
pub async fn updater_check_eligibility(app: AppHandle) -> EligibilityResponse {
    coordinator::check_eligibility(&app).await
}

/// Select stable/beta. Beta requires verified login + eligibility.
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
    let snapshot = coordinator::check_for_update(app).await;
    Ok(
        if matches!(snapshot.phase, UpdaterPhase::Ready) && snapshot.error_code.is_none() {
            snapshot.version
        } else {
            None
        },
    )
}

/// Manual check and silent download; returns true when a package is Ready.
#[tauri::command]
pub async fn check_and_download_update(app: AppHandle) -> Result<bool, String> {
    logger::info(&app, "[Updater] Manual update check requested");
    if let Some(reason) = current_update_disabled_reason() {
        return Err(reason.to_string());
    }
    let snapshot = coordinator::check_for_update(app).await;
    Ok(matches!(snapshot.phase, UpdaterPhase::Ready) && snapshot.error_code.is_none())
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

/// Check for updates on startup and download silently when available.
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
                prepared.fail_with(UpdaterErrorCode::ServerError);
                Err(format!("Installation failed: {}", error))
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        // Committed to installing: enter update-quiesce and shut down every
        // owner before NSIS overwrites Node.js / SDK / bridge resources.
        let _update_shutdown_guard = match crate::sidecar::begin_update_shutdown() {
            Ok(guard) => guard,
            Err(error) => {
                prepared.fail_with(UpdaterErrorCode::ServerError);
                return Err(error);
            }
        };
        logger::info(app, "[Updater] Quiescing app owners before NSIS install...");
        crate::im::shutdown_all_channels_for_update(im_state, agent_state, state).await;
        let terminal_report = crate::terminal::close_all_terminals(terminal_state).await;
        if !terminal_report.residual.is_empty() {
            prepared.fail_with(UpdaterErrorCode::ServerError);
            return Err(format!(
                "UPDATE_TERMINALS_STILL_RUNNING: {}",
                terminal_report.residual.join(" | ")
            ));
        }
        crate::browser::close_all_browsers(browser_state, app).await;
        if let Err(error) = crate::cliproxy::quiesce_for_update().await {
            prepared.fail_with(UpdaterErrorCode::ServerError);
            return Err(error.message);
        }
        if let Err(error) = crate::sidecar::shutdown_for_update_verified(app, state) {
            prepared.fail_with(UpdaterErrorCode::ServerError);
            return Err(error);
        }
        // A channel switch/logout may have happened while owners were quiescing.
        prepared.ensure_still_installable()?;

        logger::info(
            app,
            format!("[Updater] Installing v{}...", prepared.version),
        );
        match prepared.update.install(&prepared.bytes) {
            Ok(()) => {
                // Unreachable on success (Windows installer exits the process).
                prepared.mark_completed();
                Ok(())
            }
            Err(error) => {
                prepared.fail_with(UpdaterErrorCode::ServerError);
                Err(format!("Installation failed: {}", error))
            }
        }
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = (app, state, im_state, agent_state, terminal_state, browser_state);
        Err("install_pending_update is unsupported on this platform".to_string())
    }
}

struct SelfCheckOverrides {
    endpoints: serde_json::Value,
    pubkey: serde_json::Value,
}

static SELFCHECK_OVERRIDES: OnceLock<SelfCheckOverrides> = OnceLock::new();

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct UpdaterSelfCheckArgs {
    pub(crate) manifest_url: String,
    pub(crate) pubkey: String,
    pub(crate) expected_version: String,
    pub(crate) result_file: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdaterSelfCheckReport {
    pub(crate) ok: bool,
    pub(crate) release_build: bool,
    pub(crate) running_version: String,
    pub(crate) target: String,
    pub(crate) prepared_version: Option<String>,
    pub(crate) prepared_bytes: usize,
    pub(crate) signature_verified: bool,
    pub(crate) plugin_update_constructed: bool,
    pub(crate) error: Option<String>,
}

impl UpdaterSelfCheckReport {
    pub(crate) fn failed(running_version: String, error: String) -> Self {
        Self {
            ok: false,
            release_build: !cfg!(debug_assertions),
            running_version,
            target: get_update_target().to_string(),
            prepared_version: None,
            prepared_bytes: 0,
            signature_verified: false,
            plugin_update_constructed: false,
            error: Some(error),
        }
    }
}

fn is_loopback_selfcheck_url(raw: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(raw) else {
        return false;
    };
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return false;
    }
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    matches!(
        url.host_str(),
        Some("127.0.0.1" | "localhost" | "::1" | "[::1]")
    )
}

fn parse_selfcheck_args_with_sandbox(
    args: &[String],
    sandbox_active: bool,
) -> Result<Option<UpdaterSelfCheckArgs>, String> {
    if !args.iter().any(|arg| arg == "--agenteam-updater-selfcheck") {
        return Ok(None);
    }
    if !sandbox_active {
        return Err("--agenteam-updater-selfcheck requires --qa-sandbox <abs-dir>".to_string());
    }
    let mut manifest_url: Option<String> = None;
    let mut pubkey: Option<String> = None;
    let mut expected_version: Option<String> = None;
    let mut result_file: Option<PathBuf> = None;

    let mut idx = 0usize;
    while idx < args.len() {
        let arg = args[idx].as_str();
        if arg == "--manifest-url" {
            let val = args
                .get(idx + 1)
                .ok_or_else(|| "--manifest-url requires a value".to_string())?;
            manifest_url = Some(val.trim().to_string());
            idx += 2;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--manifest-url=") {
            manifest_url = Some(val.trim().to_string());
            idx += 1;
            continue;
        }
        if arg == "--pubkey" {
            let val = args
                .get(idx + 1)
                .ok_or_else(|| "--pubkey requires a value".to_string())?;
            pubkey = Some(val.trim().to_string());
            idx += 2;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--pubkey=") {
            pubkey = Some(val.trim().to_string());
            idx += 1;
            continue;
        }
        if arg == "--expected-version" {
            let val = args
                .get(idx + 1)
                .ok_or_else(|| "--expected-version requires a value".to_string())?;
            expected_version = Some(val.trim().to_string());
            idx += 2;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--expected-version=") {
            expected_version = Some(val.trim().to_string());
            idx += 1;
            continue;
        }
        if arg == "--result-file" {
            let val = args
                .get(idx + 1)
                .ok_or_else(|| "--result-file requires a path".to_string())?;
            if val.trim().is_empty() {
                return Err("--result-file path must not be empty".to_string());
            }
            result_file = Some(PathBuf::from(val));
            idx += 2;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--result-file=") {
            if val.trim().is_empty() {
                return Err("--result-file path must not be empty".to_string());
            }
            result_file = Some(PathBuf::from(val));
            idx += 1;
            continue;
        }
        idx += 1;
    }

    let manifest_url =
        manifest_url.ok_or_else(|| "--manifest-url is required for updater self-check".to_string())?;
    if !is_loopback_selfcheck_url(&manifest_url) {
        return Err("--manifest-url must be a loopback http(s) URL without credentials/fragment".to_string());
    }
    let pubkey = pubkey
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "--pubkey is required for updater self-check".to_string())?;
    let expected_version = expected_version
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "--expected-version is required for updater self-check".to_string())?;

    Ok(Some(UpdaterSelfCheckArgs {
        manifest_url,
        pubkey,
        expected_version,
        result_file,
    }))
}

pub(crate) fn parse_selfcheck_args(args: &[String]) -> Result<Option<UpdaterSelfCheckArgs>, String> {
    parse_selfcheck_args_with_sandbox(args, crate::qa_sandbox::is_qa_sandbox())
}

fn install_selfcheck_overrides(manifest_url: &str, pubkey: &str) -> Result<(), String> {
    if !crate::qa_sandbox::is_qa_sandbox() {
        return Err("updater self-check overrides require --qa-sandbox".to_string());
    }
    if !is_loopback_selfcheck_url(manifest_url) {
        return Err("updater self-check manifest_url must be loopback".to_string());
    }
    if pubkey.trim().is_empty() {
        return Err("updater self-check pubkey must not be empty".to_string());
    }
    let overrides = SelfCheckOverrides {
        endpoints: serde_json::json!([manifest_url]),
        pubkey: serde_json::Value::String(pubkey.to_string()),
    };
    let _ = SELFCHECK_OVERRIDES.set(overrides);
    Ok(())
}

pub(crate) fn write_selfcheck_report(path: Option<&Path>, report: &UpdaterSelfCheckReport) {
    let serialized = serde_json::to_string_pretty(report)
        .unwrap_or_else(|e| format!("{{\"ok\":false,\"error\":\"serialize failed: {e}\"}}"));
    if let Some(target_path) = path {
        if let Some(parent) = target_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(target_path, format!("{serialized}\n"));
    }
    println!("{serialized}");
}

/// Exercises the real production updater check + signature verification +
/// `prepare_install` (`tauri_plugin_updater::Update` construction via ephemeral
/// loopback HTTPS) inside `--qa-sandbox`, stopping strictly before platform
/// installer execution so there are zero host side effects.
pub(crate) async fn run_release_updater_selfcheck(
    app: AppHandle,
    cfg: UpdaterSelfCheckArgs,
) -> UpdaterSelfCheckReport {
    let running_version = app.package_info().version.to_string();
    if !crate::qa_sandbox::is_qa_sandbox() {
        return UpdaterSelfCheckReport::failed(
            running_version,
            "UPDATER_SELFCHECK_REQUIRES_QA_SANDBOX".to_string(),
        );
    }
    if let Some(reason) = current_update_disabled_reason() {
        return UpdaterSelfCheckReport::failed(
            running_version,
            format!("UPDATER_DISABLED: {reason}"),
        );
    }
    if let Err(err) = install_selfcheck_overrides(&cfg.manifest_url, &cfg.pubkey) {
        return UpdaterSelfCheckReport::failed(running_version, err);
    }

    coordinator::initialize_runtime(&app);
    let check_snapshot = coordinator::check_for_update(app.clone()).await;
    if check_snapshot.phase != UpdaterPhase::Ready {
        return UpdaterSelfCheckReport::failed(
            running_version,
            format!(
                "check_for_update did not reach Ready: phase={:?}, error_code={:?}, version={:?}",
                check_snapshot.phase, check_snapshot.error_code, check_snapshot.version
            ),
        );
    }
    if check_snapshot.version.as_deref() != Some(cfg.expected_version.as_str()) {
        return UpdaterSelfCheckReport::failed(
            running_version,
            format!(
                "check_for_update version mismatch: expected {}, got {:?}",
                cfg.expected_version, check_snapshot.version
            ),
        );
    }

    match coordinator::prepare_install(&app).await {
        coordinator::InstallPrepOutcome::Started(mut prepared) => {
            let version_ok = prepared.version == cfg.expected_version
                && prepared.update.version == cfg.expected_version;
            let sig_ok = !prepared.update.signature.trim().is_empty();
            let bytes_len = prepared.bytes.len();
            // Mark completed without calling `perform_platform_install` or
            // `prepared.update.install(...)` so zero installer side effects occur.
            prepared.mark_completed();
            if !version_ok || !sig_ok || bytes_len == 0 {
                return UpdaterSelfCheckReport::failed(
                    running_version,
                    format!(
                        "prepare_install returned invalid Update object: version={}, plugin_version={}, sig_non_empty={}, bytes={}",
                        prepared.version, prepared.update.version, sig_ok, bytes_len
                    ),
                );
            }
            UpdaterSelfCheckReport {
                ok: true,
                release_build: !cfg!(debug_assertions),
                running_version,
                target: get_update_target().to_string(),
                prepared_version: Some(prepared.version.clone()),
                prepared_bytes: bytes_len,
                signature_verified: true,
                plugin_update_constructed: true,
                error: None,
            }
        }
        coordinator::InstallPrepOutcome::Failed { snapshot, message } => {
            UpdaterSelfCheckReport::failed(
                running_version,
                format!(
                    "prepare_install failed: {message} (phase={:?}, error_code={:?})",
                    snapshot.phase, snapshot.error_code
                ),
            )
        }
    }
}

fn updater_setting<'a>(app: &'a AppHandle, name: &str) -> Result<&'a serde_json::Value, String> {
    if crate::qa_sandbox::is_qa_sandbox() {
        if let Some(overrides) = SELFCHECK_OVERRIDES.get() {
            match name {
                "endpoints" => return Ok(&overrides.endpoints),
                "pubkey" => return Ok(&overrides.pubkey),
                _ => {}
            }
        }
    }
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config.get(name))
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

    #[test]
    fn selfcheck_args_require_qa_sandbox_and_loopback_manifest_url() {
        let base_args: Vec<String> = vec![
            "--agenteam-updater-selfcheck",
            "--manifest-url",
            "http://127.0.0.1:41234/latest.json",
            "--pubkey",
            "dW50cnVzdGVkIGNvbW1lbnQ6IHRlc3QK",
            "--expected-version",
            "99.99.99",
            "--result-file",
            "result.json",
        ]
        .into_iter()
        .map(String::from)
        .collect();

        // Without --qa-sandbox, self-check must fail closed.
        assert!(parse_selfcheck_args_with_sandbox(&base_args, false).is_err());

        // With --qa-sandbox, valid loopback args succeed.
        let parsed = parse_selfcheck_args_with_sandbox(&base_args, true)
            .expect("valid selfcheck args")
            .expect("some args");
        assert_eq!(parsed.manifest_url, "http://127.0.0.1:41234/latest.json");
        assert_eq!(parsed.expected_version, "99.99.99");
        assert_eq!(parsed.result_file, Some(PathBuf::from("result.json")));

        // External host, userinfo, and fragment URLs must be rejected.
        assert!(!is_loopback_selfcheck_url("https://download.agenteamhub.com/releases/latest.json"));
        assert!(!is_loopback_selfcheck_url("http://user:pass@127.0.0.1:8080/latest.json"));
        assert!(!is_loopback_selfcheck_url("http://127.0.0.1:8080/latest.json#frag"));
        assert!(is_loopback_selfcheck_url("http://127.0.0.1:8080/latest.json"));
        assert!(is_loopback_selfcheck_url("https://localhost:8443/latest.json"));
    }

}
