use std::path::Path;

use super::*;

#[cfg(test)]
pub(crate) static UPDATE_SHUTDOWN_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

static UPDATE_SHUTDOWN_IN_PROGRESS: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
static LIFECYCLE_QUIESCE: std::sync::LazyLock<Arc<LifecycleQuiesce>> =
    std::sync::LazyLock::new(|| Arc::new(LifecycleQuiesce::default()));

#[derive(Default)]
struct LifecycleQuiesce {
    state: std::sync::Mutex<LifecycleQuiesceState>,
    idle: std::sync::Condvar,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum CreationAdmission {
    #[default]
    Open,
    BusinessParked {
        generation: u64,
    },
    UpdateShutdown,
    AppExit,
}

#[derive(Default)]
struct LifecycleQuiesceState {
    admission: CreationAdmission,
    active_creations: usize,
}

pub struct UpdateShutdownGuard {
    gate: Arc<LifecycleQuiesce>,
    active: bool,
}

pub struct LifecycleSpawnPermit {
    gate: Arc<LifecycleQuiesce>,
    active: bool,
}

impl Drop for UpdateShutdownGuard {
    fn drop(&mut self) {
        if self.active {
            if let Ok(mut state) = self.gate.state.lock() {
                // App exit is terminal. An update guard that happens to drop
                // after ExitRequested must not reopen process/resource birth.
                if state.admission == CreationAdmission::UpdateShutdown {
                    state.admission = CreationAdmission::Open;
                    UPDATE_SHUTDOWN_IN_PROGRESS.store(false, std::sync::atomic::Ordering::SeqCst);
                    self.gate.idle.notify_all();
                    ulog_info!("[sidecar] Update shutdown gate released");
                }
            }
        }
    }
}

impl Drop for LifecycleSpawnPermit {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        if let Ok(mut state) = self.gate.state.lock() {
            state.active_creations = state.active_creations.saturating_sub(1);
            if state.active_creations == 0 {
                self.gate.idle.notify_all();
            }
        }
    }
}

impl LifecycleQuiesce {
    fn begin_spawn(self: &Arc<Self>) -> Result<LifecycleSpawnPermit, String> {
        let mut state = self.state.lock().map_err(|error| error.to_string())?;
        match state.admission {
            CreationAdmission::Open => {}
            CreationAdmission::BusinessParked { .. } => {
                return Err("egress_restriction_locked".to_string());
            }
            CreationAdmission::UpdateShutdown | CreationAdmission::AppExit => {
                return Err("UPDATE_SHUTDOWN_IN_PROGRESS".to_string());
            }
        }
        state.active_creations += 1;
        Ok(LifecycleSpawnPermit {
            gate: Arc::clone(self),
            active: true,
        })
    }

    fn park_business(&self, generation: u64) -> Result<(), String> {
        let mut state = self.state.lock().map_err(|error| error.to_string())?;
        // Never downgrade a terminal AppExit or an active UpdateShutdown.
        match state.admission {
            CreationAdmission::AppExit | CreationAdmission::UpdateShutdown => return Ok(()),
            CreationAdmission::Open | CreationAdmission::BusinessParked { .. } => {
                state.admission = CreationAdmission::BusinessParked { generation };
            }
        }
        Ok(())
    }

    fn unpark_business(&self, generation: u64) {
        if let Ok(mut state) = self.state.lock() {
            if let CreationAdmission::BusinessParked {
                generation: parked_gen,
            } = state.admission
            {
                if generation >= parked_gen {
                    state.admission = CreationAdmission::Open;
                    self.idle.notify_all();
                }
            }
        }
    }

    fn begin_update(self: &Arc<Self>) -> Result<UpdateShutdownGuard, String> {
        let mut state = self.state.lock().map_err(|error| error.to_string())?;
        if state.admission != CreationAdmission::Open {
            return Err("UPDATE_SHUTDOWN_ALREADY_IN_PROGRESS".to_string());
        }
        state.admission = CreationAdmission::UpdateShutdown;
        UPDATE_SHUTDOWN_IN_PROGRESS.store(true, std::sync::atomic::Ordering::SeqCst);
        while state.active_creations > 0 {
            ulog_info!(
                "[sidecar] Waiting for {} owner creation(s) before update shutdown",
                state.active_creations
            );
            state = match self.idle.wait(state) {
                Ok(state) => state,
                Err(error) => {
                    let mut state = error.into_inner();
                    state.admission = CreationAdmission::Open;
                    UPDATE_SHUTDOWN_IN_PROGRESS.store(false, std::sync::atomic::Ordering::SeqCst);
                    self.idle.notify_all();
                    return Err("UPDATE_SHUTDOWN_GATE_POISONED".to_string());
                }
            };
        }
        ulog_info!("[sidecar] Update shutdown gate acquired");
        Ok(UpdateShutdownGuard {
            gate: Arc::clone(self),
            active: true,
        })
    }

    fn begin_app_exit(&self) -> Result<(), String> {
        let mut state = self.state.lock().map_err(|error| error.to_string())?;
        state.admission = CreationAdmission::AppExit;
        UPDATE_SHUTDOWN_IN_PROGRESS.store(true, std::sync::atomic::Ordering::SeqCst);
        while state.active_creations > 0 {
            ulog_info!(
                "[sidecar] Waiting for {} owner creation(s) before app exit",
                state.active_creations
            );
            state = self
                .idle
                .wait(state)
                .map_err(|_| "APP_EXIT_CREATION_GATE_POISONED".to_string())?;
        }
        ulog_info!("[sidecar] App-exit creation gate acquired");
        Ok(())
    }
}

pub fn begin_lifecycle_spawn_permit() -> Result<LifecycleSpawnPermit, String> {
    if crate::egress_shell::is_verifying() {
        return Err("egress_restriction_verifying".into());
    }
    if crate::egress_shell::restarting() {
        return Err("egress_restriction_locked".into());
    }
    crate::egress_restriction::ensure_allowed()?;
    LIFECYCLE_QUIESCE.begin_spawn()
}

/// Reversible egress parking gate: revokes new process/session creation for
/// `generation` without touching permanent `AppExit` or `UpdateShutdown`.
pub fn park_business_creation(generation: u64) -> Result<(), String> {
    LIFECYCLE_QUIESCE.park_business(generation)
}

/// Reopen creation admission when egress recovers for the matching generation.
/// No-op if the app has already entered terminal `AppExit`.
pub fn unpark_business_creation(generation: u64) {
    LIFECYCLE_QUIESCE.unpark_business(generation);
}

pub fn begin_update_shutdown() -> Result<UpdateShutdownGuard, String> {
    LIFECYCLE_QUIESCE.begin_update()
}

/// Permanently close process/resource birth for this app instance and wait
/// until every already-admitted creation has either registered its owner or
/// dropped the newly created resource. Unlike update quiesce, this gate never
/// reopens because Tauri's exit path terminates the Rust process.
pub fn begin_app_exit_shutdown() -> Result<(), String> {
    LIFECYCLE_QUIESCE.begin_app_exit()
}

pub fn is_update_shutdown_in_progress() -> bool {
    UPDATE_SHUTDOWN_IN_PROGRESS.load(std::sync::atomic::Ordering::SeqCst)
}

/// Stop all Sidecar instances through their exact birth-time process-tree authority.
///
/// `reason` is required because this is an application-wide destructive
/// boundary. Callers must make the owning lifecycle explicit in diagnostics.
pub fn stop_all_sidecars(manager: &ManagedSidecarManager, reason: &str) -> Result<(), String> {
    ulog_info!(
        "[sidecar] stop_all action=begin reason={} scope=application",
        reason
    );

    // Close ordinary request admission first, but keep exact generations in
    // manager authority while the Global Host checkpoints Browser identity.
    let preparation = manager
        .lock()
        .map_err(|error| {
            let error = error.to_string();
            ulog_error!(
                "[sidecar] stop_all action=error reason={} scope=application error={}",
                reason,
                error
            );
            error
        })?
        .prepare_stop_all();
    preparation.wait();
    checkpoint_global_owned_resources(&preparation.globals);

    // Only after the callback has settled do we revoke generation authority
    // and drop the retained process trees (the Windows hard-containment path).
    let retirement = manager
        .lock()
        .map_err(|error| error.to_string())?
        .stop_all();
    retirement.finish();

    ulog_info!(
        "[sidecar] stop_all action=complete reason={} scope=application",
        reason
    );

    Ok(())
}

fn checkpoint_global_owned_resources(targets: &[GlobalShutdownTarget]) {
    for target in targets {
        let client = match crate::local_http::blocking_builder()
            .timeout(Duration::from_millis(5_500))
            .build()
        {
            Ok(client) => client,
            Err(error) => {
                ulog_warn!(
                    "[sidecar-global] action=graceful-shutdown status=client-error generation={} error={}",
                    target.generation,
                    error
                );
                continue;
            }
        };
        let url = format!(
            "http://127.0.0.1:{}/api/process/graceful-shutdown",
            target.port
        );
        match client
            .post(url)
            .header(
                "x-agenteam-sidecar-generation",
                target.generation.to_string(),
            )
            .send()
        {
            Ok(response) if response.status().is_success() => {
                ulog_info!(
                    "[sidecar-global] action=graceful-shutdown status=complete generation={}",
                    target.generation
                );
            }
            Ok(response) => {
                ulog_warn!(
                    "[sidecar-global] action=graceful-shutdown status=rejected generation={} http_status={}",
                    target.generation,
                    response.status()
                );
            }
            Err(error) => {
                ulog_warn!(
                    "[sidecar-global] action=graceful-shutdown status=unavailable generation={} error={}",
                    target.generation,
                    error
                );
            }
        }
    }
}

/// Shutdown for update — block until all child processes are fully terminated.
/// Unlike stop_all_sidecars (which is non-blocking), this function waits for
/// all bun/SDK/MCP processes to exit, preventing NSIS installer file-lock errors on Windows.
pub fn shutdown_for_update_verified<R: Runtime>(
    app_handle: &AppHandle<R>,
    manager: &ManagedSidecarManager,
) -> Result<(), String> {
    if crate::qa_sandbox::is_qa_sandbox() {
        return Err("In-app updates are disabled in QA sandbox mode".to_string());
    }
    // Preflight required lock-probe targets before stopping any owners so a
    // packaging mismatch fails fast without tearing down sidecar-global or workers.
    let probe_paths = preflight_update_lock_probe_paths(app_handle)?;
    // The document Worker is an App-owned native child and may hold bundled
    // PDFium/ONNX Runtime files open. Settle it at the same verified update
    // boundary before an installer replaces those resources.
    if let Some(ingest) = app_handle.try_state::<Arc<crate::knowledge::ingest::KnowledgeIngestManager>>() {
        ingest.shutdown().map_err(|code| format!("knowledge ingestion shutdown: {code:?}"))?;
    }
    if let Some(document_manager) = crate::document_processing::global() {
        document_manager.shutdown()?;
    }
    let protected_roots = update_protected_roots(app_handle);
    shutdown_for_update_inner(manager, &protected_roots)?;
    wait_for_update_file_locks_for_paths(&probe_paths)?;
    Ok(())
}

/// Re-establish standing demand for the canonical Global Sidecar after an
/// aborted update rollback. Callers MUST drop `UpdateShutdownGuard` first so
/// lifecycle admission is no longer in `UpdateShutdown` (and not `AppExit`).
/// Intentionally does not gate on transient egress verification windows:
/// actual process spawns in `start_global_sidecar` still enforce egress.
pub fn restore_global_sidecar_desired(
    manager: &ManagedSidecarManager,
    source: &str,
) -> Result<(), String> {
    {
        let gate = LIFECYCLE_QUIESCE
            .state
            .lock()
            .map_err(|_| "UPDATE_SHUTDOWN_GATE_POISONED".to_string())?;
        match gate.admission {
            CreationAdmission::UpdateShutdown => {
                return Err(
                    "UPDATE_SHUTDOWN_ALREADY_IN_PROGRESS: drop UpdateShutdownGuard before restoring global sidecar"
                        .to_string(),
                );
            }
            CreationAdmission::AppExit => {
                return Err("App exit shutdown is in progress".to_string());
            }
            CreationAdmission::Open | CreationAdmission::BusinessParked { .. } => {}
        }
    }
    let mut guard = manager
        .lock()
        .map_err(|_| "sidecar manager lock poisoned".to_string())?;
    guard.request_global_sidecar_running(source);
    Ok(())
}

fn shutdown_for_update_inner(
    manager: &ManagedSidecarManager,
    protected_roots: &[PathBuf],
) -> Result<(), String> {
    if crate::qa_sandbox::is_qa_sandbox() {
        return Err("Update residual process sweep is disabled in QA sandbox mode".to_string());
    }
    ulog_info!("[sidecar] Shutdown for update: stopping all processes...");

    // 1. Stop all Sidecar instances via their retained process-group / Job authority.
    stop_all_sidecars(manager, "update")?;

    // 2. Preserve the updater's existing residual-recovery pass. This is a
    //    verified update boundary, not the normal live-owner shutdown path.
    cleanup_update_residual_processes();

    // 3. Wait for all related processes to truly exit. Uses the same
    //    sysinfo-backed process scan as startup cleanup — no PowerShell
    //    subprocesses, no cmd-line-escaping edge cases, consistent
    //    behavior across Windows and Unix.
    let max_wait = Duration::from_secs(20);
    let start = std::time::Instant::now();
    let mut sleep_ms = 100u64;
    let mut residual_pids: Vec<u32> = Vec::new();
    loop {
        // Update path MUST verify our own sidecars (SIDECAR_MARKER) too —
        // NSIS can't overwrite `bun.exe` while it's in use, so we need
        // confirmation that the installation's processes are gone. This
        // check includes the sidecar marker.
        let matches = crate::process_cleanup::find_matching_processes_with_roots(
            UPDATE_CLEANUP_PATTERNS,
            protected_roots,
        );
        let residual_matches = crate::process_cleanup::find_live_processes_by_pid(&residual_pids);
        residual_pids = residual_matches.iter().map(|m| m.pid).collect();
        if matches.is_empty() && residual_matches.is_empty() {
            ulog_info!(
                "[sidecar] All processes terminated in {:?}",
                start.elapsed()
            );
            break;
        }

        if start.elapsed() > max_wait {
            ulog_warn!("[sidecar] Update shutdown timeout, force killing remaining...");
            let report = crate::process_cleanup::kill_stale_processes_with_roots(
                UPDATE_CLEANUP_PATTERNS,
                protected_roots,
            );
            ulog_info!(
                "[sidecar] Force-kill final pass: killed {}, residual {} ({:?})",
                report.killed,
                report.residual,
                report.elapsed
            );
            if report.residual > 0 {
                residual_pids.extend(report.residual_pids.iter().copied());
                residual_pids.sort_unstable();
                residual_pids.dedup();
            }
            let remaining = crate::process_cleanup::find_matching_processes_with_roots(
                UPDATE_CLEANUP_PATTERNS,
                protected_roots,
            );
            let residual_remaining =
                crate::process_cleanup::find_live_processes_by_pid(&residual_pids);
            if remaining.is_empty() && residual_remaining.is_empty() {
                break;
            }
            let mut all_remaining = remaining;
            all_remaining.extend(residual_remaining);
            return Err(format!(
                "UPDATE_PROCESSES_STILL_RUNNING: {}",
                describe_process_matches(&all_remaining)
            ));
        }

        let mut blocking = matches;
        blocking.extend(residual_matches);
        ulog_warn!(
            "[sidecar] Waiting for {} update-blocking process(es): {}",
            blocking.len(),
            describe_process_matches(&blocking)
        );
        let report = crate::process_cleanup::kill_stale_processes_with_roots(
            UPDATE_CLEANUP_PATTERNS,
            protected_roots,
        );
        if report.residual > 0 {
            residual_pids.extend(report.residual_pids.iter().copied());
            residual_pids.sort_unstable();
            residual_pids.dedup();
        }
        if report.total_targets() > 0 {
            ulog_info!(
                "[sidecar] Update shutdown kill pass: killed {} (roots={}, descendants={}, residual={}) in {:?}",
                report.killed,
                report.matched_roots,
                report.descendants,
                report.residual,
                report.elapsed
            );
        }
        thread::sleep(Duration::from_millis(sleep_ms));
        sleep_ms = std::cmp::min(sleep_ms.saturating_mul(2), 1_000);
    }

    ulog_info!("[sidecar] Shutdown for update complete");
    Ok(())
}

/// Clean up SDK and MCP residual processes only for verified update shutdown.
///
/// SDK-spawned node/bun processes from a previous containment implementation
/// may survive until the updater boundary (especially through Windows
/// `cmd.exe` / `npx.cmd` wrappers). This updater-only cleanup walks descendants
/// by PPID via sysinfo and kills them all — orphans included — in one pass.
///
/// Normal app exit and debug stop MUST NOT call this function: those paths own
/// only the live [`ChildTree`] values retained by Sidecar/Bridge owners and may
/// not infer process ownership from argv.
fn cleanup_update_residual_processes() {
    let report = crate::process_cleanup::kill_stale_processes(CHILD_CLEANUP_PATTERNS);
    if report.total_targets() == 0 {
        ulog_info!(
            "[sidecar] Update residual cleanup: nothing to kill ({:?})",
            report.elapsed
        );
    } else {
        ulog_info!(
            "[sidecar] Update residual cleanup: killed {} (roots={}, descendants={}, residual={}) in {:?}",
            report.killed,
            report.matched_roots,
            report.descendants,
            report.residual,
            report.elapsed
        );
    }
}

fn update_protected_roots<R: Runtime>(app_handle: &AppHandle<R>) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(resource_dir) = app_handle.path().resource_dir() {
        roots.push(normalize_external_path(resource_dir));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            roots.push(normalize_external_path(dir.to_path_buf()));
        }
    }
    roots.sort();
    roots.dedup();
    roots
}

fn describe_process_matches(matches: &[crate::process_cleanup::ProcessMatch]) -> String {
    matches
        .iter()
        .take(8)
        .map(|m| {
            let exe = m.exe.as_deref().unwrap_or("<unknown-exe>");
            format!(
                "pid={} name={} reason={} exe={}",
                m.pid, m.name, m.reason, exe
            )
        })
        .collect::<Vec<_>>()
        .join(" | ")
}

#[cfg(test)]
mod lifecycle_quiesce_tests {
    use super::*;

    #[test]
    fn app_exit_closes_admission_and_waits_for_inflight_creation() {
        let gate = Arc::new(LifecycleQuiesce::default());
        let permit = gate.begin_spawn().expect("admit creation");
        let exit_gate = Arc::clone(&gate);
        let completed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let completed_after_wait = Arc::clone(&completed);
        let waiter = std::thread::spawn(move || {
            exit_gate.begin_app_exit().expect("app exit gate");
            completed_after_wait.store(true, std::sync::atomic::Ordering::SeqCst);
        });

        let deadline = std::time::Instant::now() + Duration::from_secs(1);
        while gate.state.lock().expect("gate state").admission != CreationAdmission::AppExit {
            assert!(
                std::time::Instant::now() < deadline,
                "exit did not close admission"
            );
            std::thread::yield_now();
        }
        assert!(gate.begin_spawn().is_err());
        assert!(!completed.load(std::sync::atomic::Ordering::SeqCst));

        drop(permit);
        waiter.join().expect("join app exit waiter");
        assert!(completed.load(std::sync::atomic::Ordering::SeqCst));
        assert!(
            gate.begin_spawn().is_err(),
            "app-exit admission is terminal"
        );
    }

    #[test]
    fn app_exit_cannot_be_reopened_by_a_late_update_guard_drop() {
        let gate = Arc::new(LifecycleQuiesce::default());
        let update = gate.begin_update().expect("update gate");
        gate.begin_app_exit().expect("upgrade to app exit");
        drop(update);
        assert!(gate.begin_spawn().is_err());
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct UpdateLockProbeSpec {
    pub(crate) label: &'static str,
    pub(crate) bundle_resource_key: &'static str,
    pub(crate) relative_parts: &'static [&'static str],
    pub(crate) required: bool,
}

pub(crate) const UPDATE_LOCK_PROBE_SPECS: &[UpdateLockProbeSpec] = &[
    UpdateLockProbeSpec {
        label: "bundled node",
        bundle_resource_key: "nodejs",
        relative_parts: &["nodejs", "node.exe"],
        required: true,
    },
    UpdateLockProbeSpec {
        label: "claude sdk",
        bundle_resource_key: "claude-agent-sdk",
        relative_parts: &["claude-agent-sdk", "claude.exe"],
        required: true,
    },
    UpdateLockProbeSpec {
        label: "sidecar bundle",
        bundle_resource_key: "server-dist.js",
        relative_parts: &["server-dist.js"],
        required: true,
    },
    UpdateLockProbeSpec {
        label: "plugin bridge bundle",
        bundle_resource_key: "plugin-bridge-dist.mjs",
        relative_parts: &["plugin-bridge-dist.mjs"],
        required: true,
    },
];

pub(crate) fn resolve_update_lock_probe_paths_in_dir(
    resource_dir: &Path,
) -> Result<Vec<PathBuf>, String> {
    let mut paths = Vec::new();
    let mut missing_required = Vec::new();
    for spec in UPDATE_LOCK_PROBE_SPECS {
        let mut path = resource_dir.to_path_buf();
        for part in spec.relative_parts {
            path.push(part);
        }
        if path.exists() {
            paths.push(path);
        } else if spec.required {
            missing_required.push(format!("{} ({})", spec.label, path.display()));
        }
    }

    if !missing_required.is_empty() {
        return Err(format!(
            "UPDATE_LOCK_PROBE_UNAVAILABLE: missing required path(s): {}",
            missing_required.join(" | ")
        ));
    }
    Ok(paths)
}

/// Non-destructive preflight verifying that all required update lock-probe
/// files exist under the bundled resource directory before shutting down any
/// owners. Non-Windows platforms return an empty list.
pub fn preflight_update_lock_probe_paths<R: Runtime>(
    app_handle: &AppHandle<R>,
) -> Result<Vec<PathBuf>, String> {
    #[cfg(target_os = "windows")]
    {
        update_lock_probe_paths(app_handle)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app_handle;
        Ok(Vec::new())
    }
}

#[cfg(target_os = "windows")]
fn wait_for_update_file_locks_for_paths(paths: &[PathBuf]) -> Result<(), String> {
    if paths.is_empty() {
        return Err("UPDATE_LOCK_PROBE_UNAVAILABLE: no probe paths resolved".to_string());
    }

    let max_wait = Duration::from_secs(20);
    let start = std::time::Instant::now();
    let mut sleep_ms = 100u64;
    loop {
        let locked = probe_locked_paths(paths);
        if locked.is_empty() {
            ulog_info!(
                "[sidecar] Update file-lock probe passed for {} path(s) in {:?}",
                paths.len(),
                start.elapsed()
            );
            return Ok(());
        }
        if start.elapsed() > max_wait {
            return Err(format!(
                "UPDATE_FILES_STILL_LOCKED: {}",
                locked
                    .iter()
                    .map(|(path, err)| format!("{} ({})", path.display(), err))
                    .collect::<Vec<_>>()
                    .join(" | ")
            ));
        }
        ulog_warn!(
            "[sidecar] Waiting for {} update file lock(s): {}",
            locked.len(),
            locked
                .iter()
                .map(|(path, err)| format!("{} ({})", path.display(), err))
                .collect::<Vec<_>>()
                .join(" | ")
        );
        thread::sleep(Duration::from_millis(sleep_ms));
        sleep_ms = std::cmp::min(sleep_ms.saturating_mul(2), 1_000);
    }
}

#[cfg(not(target_os = "windows"))]
fn wait_for_update_file_locks_for_paths(_paths: &[PathBuf]) -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "windows")]
fn update_lock_probe_paths<R: Runtime>(app_handle: &AppHandle<R>) -> Result<Vec<PathBuf>, String> {
    let resource_dir = app_handle.path().resource_dir().map_err(|err| {
        format!(
            "UPDATE_LOCK_PROBE_UNAVAILABLE: failed to resolve resource_dir: {}",
            err
        )
    })?;
    let resource_dir = normalize_external_path(resource_dir);
    resolve_update_lock_probe_paths_in_dir(&resource_dir)
}

#[cfg(target_os = "windows")]
fn probe_locked_paths(paths: &[PathBuf]) -> Vec<(PathBuf, String)> {
    use std::os::windows::fs::OpenOptionsExt;

    paths
        .iter()
        .filter_map(|path| {
            let write_probe = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(path);
            match write_probe {
                Ok(_) => None,
                Err(err) if is_windows_file_lock_error(&err) => {
                    Some((path.clone(), err.to_string()))
                }
                Err(err) if err.raw_os_error() == Some(5) => {
                    let read_probe = std::fs::OpenOptions::new()
                        .read(true)
                        .share_mode(0)
                        .open(path);
                    match read_probe {
                        Ok(_) => {
                            ulog_warn!(
                                "[sidecar] Update file-lock probe ignored write-access denial for {}: {}",
                                path.display(),
                                err
                            );
                            None
                        }
                        Err(read_err) if is_windows_file_lock_error(&read_err) => {
                            Some((path.clone(), read_err.to_string()))
                        }
                        Err(read_err) => {
                            ulog_warn!(
                                "[sidecar] Update file-lock probe ignored non-lock read probe error for {}: {}",
                                path.display(),
                                read_err
                            );
                            None
                        }
                    }
                }
                Err(err) => {
                    ulog_warn!(
                        "[sidecar] Update file-lock probe ignored non-lock error for {}: {}",
                        path.display(),
                        err
                    );
                    None
                }
            }
        })
        .collect()
}

#[cfg(target_os = "windows")]
fn is_windows_file_lock_error(err: &std::io::Error) -> bool {
    matches!(
        err.raw_os_error(),
        // ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION, ERROR_USER_MAPPED_FILE.
        Some(32 | 33 | 1224)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    struct ExternalMatchingProcess {
        child: std::process::Child,
    }

    impl ExternalMatchingProcess {
        fn spawn() -> Self {
            #[cfg(unix)]
            let mut command = {
                use std::os::unix::process::CommandExt;
                let mut command = crate::process_cmd::new("sh");
                command.args(["-c", "sleep 60; : # independent @playwright/mcp process"]);
                command.process_group(0);
                command
            };

            #[cfg(target_os = "windows")]
            let mut command = {
                let mut command = crate::process_cmd::new("powershell");
                command.args([
                    "-NoProfile",
                    "-Command",
                    "Start-Sleep -Seconds 60 # independent @playwright/mcp process",
                ]);
                command
            };

            command
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let child = command.spawn().expect("spawn independent matching process");
            Self { child }
        }

        fn is_alive(&mut self) -> bool {
            matches!(self.child.try_wait(), Ok(None))
        }
    }

    impl Drop for ExternalMatchingProcess {
        fn drop(&mut self) {
            #[cfg(unix)]
            unsafe {
                libc::kill(-(self.child.id() as i32), libc::SIGKILL);
            }
            #[cfg(target_os = "windows")]
            {
                let _ = self.child.kill();
            }
            let _ = self.child.wait();
        }
    }

    #[test]
    fn normal_shutdown_leaves_unowned_matching_process_alive() {
        let mut external = ExternalMatchingProcess::spawn();
        assert!(
            external.is_alive(),
            "test setup must start an external process"
        );

        let manager = create_sidecar_state();
        stop_all_sidecars(&manager, "test-normal-shutdown").expect("normal shutdown");

        assert!(
            external.is_alive(),
            "normal shutdown must never infer ownership from a matching argv substring"
        );
    }

    #[test]
    fn update_lock_probe_passes_on_v094_resource_layout_without_tsx_and_fails_when_required_missing() {
        let dir = tempfile::tempdir().expect("temp resource dir");
        let root = dir.path();
        std::fs::create_dir_all(root.join("nodejs")).expect("create nodejs dir");
        std::fs::create_dir_all(root.join("claude-agent-sdk")).expect("create sdk dir");
        std::fs::write(root.join("nodejs").join("node.exe"), b"node").expect("write node");
        std::fs::write(root.join("claude-agent-sdk").join("claude.exe"), b"claude")
            .expect("write claude");
        std::fs::write(root.join("server-dist.js"), b"server").expect("write server");
        std::fs::write(root.join("plugin-bridge-dist.mjs"), b"bridge").expect("write bridge");

        let paths = resolve_update_lock_probe_paths_in_dir(root)
            .expect("v0.9.4+ resource layout without tsx-runtime must pass lock probe");
        assert_eq!(paths.len(), 4);

        std::fs::remove_file(root.join("server-dist.js")).expect("remove server-dist.js");
        let err = resolve_update_lock_probe_paths_in_dir(root)
            .expect_err("missing required server-dist.js must fail lock probe");
        assert!(err.starts_with("UPDATE_LOCK_PROBE_UNAVAILABLE: missing required path(s):"));
        assert!(err.contains("sidecar bundle"));
    }

    #[test]
    fn update_lock_probe_specs_match_tauri_bundle_resources_contract() {
        let raw = include_str!("../../tauri.conf.json");
        let parsed: serde_json::Value =
            serde_json::from_str(raw).expect("tauri.conf.json must be valid JSON");
        let resources = parsed
            .pointer("/bundle/resources")
            .and_then(|v| v.as_object())
            .expect("tauri.conf.json must contain bundle.resources object");

        let bundled_targets: HashSet<&str> = resources
            .values()
            .filter_map(|v| v.as_str())
            .collect();

        assert!(
            !bundled_targets.contains("tsx-runtime"),
            "removed tsx-runtime must not reappear in bundle.resources unexpectedly"
        );
        for spec in UPDATE_LOCK_PROBE_SPECS.iter().filter(|s| s.required) {
            assert!(
                bundled_targets.contains(spec.bundle_resource_key),
                "required update lock probe '{}' (resource key '{}') is missing from tauri.conf.json bundle.resources",
                spec.label,
                spec.bundle_resource_key
            );
            assert_ne!(
                spec.bundle_resource_key, "tsx-runtime",
                "tsx-runtime was removed in v0.9.3 and must not be required"
            );
        }
    }

    #[test]
    fn preflight_failure_leaves_global_sidecar_desired_and_untouched() {
        let dir = tempfile::tempdir().expect("temp empty dir");
        let manager = create_sidecar_state();
        manager
            .lock()
            .expect("manager lock")
            .request_global_sidecar_running("test-setup");
        assert!(manager.lock().expect("manager lock").global_sidecar_is_desired());

        let result = (|| -> Result<(), String> {
            let _paths = resolve_update_lock_probe_paths_in_dir(dir.path())?;
            stop_all_sidecars(&manager, "update")?;
            Ok(())
        })();

        assert!(result.is_err(), "empty resource dir must fail preflight");
        assert!(
            manager.lock().expect("manager lock").global_sidecar_is_desired(),
            "preflight failure must never stop or clear global_sidecar_intent"
        );
    }

    #[test]
    fn restore_global_sidecar_desired_requires_update_guard_dropped_first() {
        let _serial = UPDATE_SHUTDOWN_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let manager = create_sidecar_state();
        let guard = begin_update_shutdown().expect("acquire update shutdown guard");
        assert!(is_update_shutdown_in_progress());

        manager
            .lock()
            .expect("manager lock")
            .request_global_sidecar_stopped("stop-all");
        assert!(!manager.lock().expect("manager lock").global_sidecar_is_desired());

        // While UpdateShutdownGuard is still held, lifecycle spawn admission is closed.
        assert!(
            restore_global_sidecar_desired(&manager, "aborted-update-recovery").is_err(),
            "restore must fail while UpdateShutdownGuard is still held"
        );
        assert!(!manager.lock().expect("manager lock").global_sidecar_is_desired());

        // Step 1 of rollback: drop UpdateShutdownGuard first.
        drop(guard);
        assert!(!is_update_shutdown_in_progress());

        // Step 2 of rollback: restore standing global desire succeeds and permits spawns.
        restore_global_sidecar_desired(&manager, "aborted-update-recovery")
            .expect("restore must succeed once UpdateShutdownGuard is dropped");
        assert!(manager.lock().expect("manager lock").global_sidecar_is_desired());
        let permit = begin_lifecycle_spawn_permit().expect("spawn permit must be open again");
        drop(permit);
    }
}
