//! Centralized application data directory and PID lock file management.
//!
//! All code that needs `~/.agenteam/` SHOULD use [`agenteam_data_dir()`] instead of
//! hardcoding the path. This enables future dev/prod isolation (separate data dirs
//! for debug vs release builds) with a single change to this module.
//!
//! ## PID Lock File
//!
//! `~/.agenteam/app.lock` contains the PID of the running AgenTeam instance.
//! - Written by [`acquire_lock()`] during app startup (after single-instance check).
//! - Read by build scripts (`build_dev.sh`, `start_dev.sh`) to precisely kill the
//!   running instance before starting a new one.
//! - Removed by [`release_lock()`] on graceful exit.
//!
//! The **return value** of [`acquire_lock`] is also used by [`crate::sidecar::
//! cleanup_stale_sidecars`] to decide whether to scan for orphaned child
//! processes: on a truly fresh launch ([`LockAcquireResult::FreshLaunch`])
//! there cannot be any orphans, so the scan is skipped — this alone saves
//! 5–15 seconds on first launch under Windows Defender.

use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use crate::{ulog_error, ulog_info, ulog_warn};

const LAST_EXIT_FILE: &str = "last-exit.json";
const INSTANCE_LOCK_FILE: &str = "app.instance.lock";
const LIFECYCLE_BREADCRUMB_FILE: &str = "lifecycle-breadcrumb.jsonl";
const MAX_BREADCRUMB_BYTES: u64 = 256 * 1024;
const BREADCRUMB_KEEP_LINES: usize = 200;

static BOOT_ID: OnceLock<String> = OnceLock::new();
static INSTANCE_OS_LOCK: Mutex<Option<OsExclusiveLock>> = Mutex::new(None);
static BREADCRUMB_WRITE_LOCK: Mutex<()> = Mutex::new(());

/// Stable per-process UUID identifying this AgenTeam launch in lifecycle
/// breadcrumbs and crash triage.
pub fn boot_id() -> &'static str {
    BOOT_ID.get_or_init(|| uuid::Uuid::new_v4().to_string())
}

/// Structured lifecycle breadcrumb persisted synchronously with `sync_all()`
/// independently of the async unified logger so crashes, panics, and exits
/// never vanish without an on-disk trail (ISS-021 P0-6).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LifecycleBreadcrumb {
    pub boot_id: String,
    pub pid: u32,
    pub stage: String,
    pub cause: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wave_id: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lock_epoch: Option<u64>,
    pub timestamp: String,
}

/// Record a synchronous `fsync`-backed lifecycle breadcrumb into
/// `~/.agenteam/lifecycle-breadcrumb.jsonl`. Safe to call from startup,
/// `RunEvent::ExitRequested`, and `std::panic::set_hook`.
pub fn record_lifecycle_breadcrumb(
    stage: &str,
    cause: &str,
    wave_id: Option<u64>,
    lock_epoch: Option<u64>,
) {
    #[cfg(test)]
    {
        let _ = (stage, cause, wave_id, lock_epoch);
    }
    #[cfg(not(test))]
    {
        let Some(dir) = agenteam_data_dir() else {
            return;
        };
        if let Err(err) = record_lifecycle_breadcrumb_in(&dir, stage, cause, wave_id, lock_epoch) {
            ulog_warn!(
                "[app-lock] Failed to record lifecycle breadcrumb stage={}: {}",
                stage,
                err
            );
        }
    }
}

fn record_lifecycle_breadcrumb_in(
    dir: &Path,
    stage: &str,
    cause: &str,
    wave_id: Option<u64>,
    lock_epoch: Option<u64>,
) -> std::io::Result<LifecycleBreadcrumb> {
    fs::create_dir_all(dir)?;
    let entry = LifecycleBreadcrumb {
        boot_id: boot_id().to_string(),
        pid: std::process::id(),
        stage: stage.to_string(),
        cause: cause.to_string(),
        wave_id,
        lock_epoch,
        timestamp: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    let mut line = serde_json::to_string(&entry)
        .map_err(|e| std::io::Error::other(format!("serialize breadcrumb failed: {e}")))?;
    line.push('\n');

    let _guard = BREADCRUMB_WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let path = dir.join(LIFECYCLE_BREADCRUMB_FILE);

    // Compact oversized breadcrumb files while preserving the most recent lines.
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() >= MAX_BREADCRUMB_BYTES {
            if let Ok(existing) = fs::read_to_string(&path) {
                let lines: Vec<&str> = existing.lines().collect();
                let start = lines.len().saturating_sub(BREADCRUMB_KEEP_LINES);
                let mut trimmed = lines[start..].join("\n");
                if !trimmed.is_empty() {
                    trimmed.push('\n');
                }
                let mut f = OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(true)
                    .open(&path)?;
                f.write_all(trimmed.as_bytes())?;
                f.sync_all()?;
            }
        }
    }

    let mut file = OpenOptions::new().create(true).append(true).open(&path)?;
    file.write_all(line.as_bytes())?;
    file.sync_all()?;
    Ok(entry)
}

/// Process-lifetime OS-level exclusive lock handle (`LockFileEx` on Windows,
/// `flock(LOCK_EX | LOCK_NB)` on Unix). Automatically released by the OS kernel
/// on crash or `SIGKILL`/`TerminateProcess`.
struct OsExclusiveLock {
    file: File,
}

impl OsExclusiveLock {
    fn try_acquire(path: &Path) -> std::io::Result<Self> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(path)?;
        try_lock_file_exclusive(&file)?;
        Ok(Self { file })
    }
}

impl Drop for OsExclusiveLock {
    fn drop(&mut self) {
        unlock_file_exclusive(&self.file);
    }
}

#[cfg(windows)]
fn try_lock_file_exclusive(file: &File) -> std::io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{ERROR_LOCK_VIOLATION, HANDLE};
    use windows_sys::Win32::Storage::FileSystem::{
        LockFileEx, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY,
    };
    use windows_sys::Win32::System::IO::OVERLAPPED;

    let handle = file.as_raw_handle() as HANDLE;
    let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
    // SAFETY: `handle` is a valid open file handle owned by `file` and
    // `overlapped` is zero-initialized (offset 0) for the synchronous
    // non-blocking `LOCKFILE_FAIL_IMMEDIATELY` lock call.
    let ok = unsafe {
        LockFileEx(
            handle,
            LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
            0,
            1,
            0,
            &mut overlapped,
        )
    };
    if ok != 0 {
        return Ok(());
    }
    let err = std::io::Error::last_os_error();
    if err
        .raw_os_error()
        .map(|code| code as u32)
        .is_some_and(|code| code == ERROR_LOCK_VIOLATION)
    {
        Err(std::io::Error::new(
            std::io::ErrorKind::WouldBlock,
            "OS exclusive instance lock already held",
        ))
    } else {
        Err(err)
    }
}

#[cfg(windows)]
fn unlock_file_exclusive(file: &File) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::UnlockFileEx;
    use windows_sys::Win32::System::IO::OVERLAPPED;

    let handle = file.as_raw_handle() as HANDLE;
    let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
    // SAFETY: unlocks the 1-byte range acquired at offset 0 on `handle`.
    unsafe {
        UnlockFileEx(handle, 0, 1, 0, &mut overlapped);
    }
}

#[cfg(unix)]
fn try_lock_file_exclusive(file: &File) -> std::io::Result<()> {
    use std::os::unix::io::AsRawFd;

    // SAFETY: `file.as_raw_fd()` is a valid open descriptor owned by `file`.
    let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if rc == 0 {
        return Ok(());
    }
    let err = std::io::Error::last_os_error();
    if matches!(
        err.raw_os_error(),
        Some(code) if code == libc::EWOULDBLOCK || code == libc::EAGAIN
    ) {
        Err(std::io::Error::new(
            std::io::ErrorKind::WouldBlock,
            "OS exclusive instance lock already held",
        ))
    } else {
        Err(err)
    }
}

#[cfg(unix)]
fn unlock_file_exclusive(file: &File) {
    use std::os::unix::io::AsRawFd;
    // SAFETY: `file.as_raw_fd()` is a valid open descriptor owned by `file`.
    unsafe {
        libc::flock(file.as_raw_fd(), libc::LOCK_UN);
    }
}

#[cfg(not(any(windows, unix)))]
fn try_lock_file_exclusive(_file: &File) -> std::io::Result<()> {
    Ok(())
}

#[cfg(not(any(windows, unix)))]
fn unlock_file_exclusive(_file: &File) {}

/// Record that the app exited cleanly — i.e. the user deliberately quit
/// (Cmd+Q / Dock / tray "Exit"), as opposed to an update-restart or a crash.
///
/// Called from the single `RunEvent::ExitRequested` chokepoint. `is_restart`
/// MUST be `code == Some(tauri::RESTART_EXIT_CODE)` from that event: Tauri fires
/// ExitRequested with that exit code for BOTH update paths — the plugin-process
/// `relaunch()` (`request_restart`) AND `AppHandle::restart` — so gating on it
/// structurally covers every restart without a flag any call site could forget.
/// A deliberate quit carries `code: None` (Cmd+Q / Dock) or `Some(0)` (tray
/// `app.exit(0)`), neither of which equals `RESTART_EXIT_CODE`.
///
/// The renderer reads-and-clears the marker on boot (`consumeCleanExitMarker` in
/// `lastExitMarker.ts`): present ⇒ "user quit on purpose → boot fresh"; absent
/// (crash, or update-restart suppressed here) ⇒ "offer to restore last session"
/// via the title-bar pill (Issue #309).
///
/// Best-effort with `sync_all` so it survives the imminent process exit. A lost
/// write only costs a dismissable restore pill on the next launch — the safe
/// failure direction.
pub fn record_clean_exit(is_restart: bool) {
    let Some(dir) = agenteam_data_dir() else {
        return;
    };
    match write_clean_exit_marker(&dir, is_restart) {
        Ok(true) => ulog_info!("[app-lock] Clean-exit marker recorded"),
        Ok(false) => {} // update-restart: intentionally no marker
        Err(e) => ulog_warn!("[app-lock] Failed to record clean-exit marker: {}", e),
    }
}

/// Testable core of [`record_clean_exit`]. Writes `{ "clean": true }` to
/// `<dir>/last-exit.json` and returns `Ok(true)`, UNLESS `is_restart` is set
/// (update-restart) in which case it writes nothing and returns `Ok(false)` —
/// leaving the marker absent so the next boot offers to restore the session.
fn write_clean_exit_marker(dir: &std::path::Path, is_restart: bool) -> std::io::Result<bool> {
    let path = dir.join(LAST_EXIT_FILE);
    if is_restart {
        // Update-restart: write nothing AND clear any pre-existing marker, so a
        // stale `{"clean":true}` (e.g. one the renderer failed to delete on a
        // prior boot) can't survive to mask this update → the next boot must see
        // "absent" and offer restore. Ignore NotFound (the common case).
        match fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        return Ok(false);
    }
    let mut f = fs::File::create(&path)?;
    f.write_all(br#"{"clean":true}"#)?;
    f.sync_all()?;
    Ok(true)
}

/// Outcome of [`acquire_lock`] — encodes whether a prior AgenTeam instance
/// existed on this machine when we started.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockAcquireResult {
    /// No lock file present — truly first launch on this machine (or after
    /// full uninstall / manual data wipe). Caller can skip stale-process
    /// scans because there are no possible orphans.
    FreshLaunch,
    /// Lock file existed and pointed at a live AgenTeam process — we killed
    /// it before taking over. Orphan children are likely.
    ReplacedRunning,
    /// Lock file existed but pointed at a dead PID — previous instance
    /// crashed. Orphan children are highly likely.
    CrashRecovery,
}

impl LockAcquireResult {
    /// `true` if a prior AgenTeam instance may have left orphaned child
    /// processes. The startup cleanup pass should run.
    pub fn had_prior_instance(self) -> bool {
        !matches!(self, Self::FreshLaunch)
    }
}

/// Return the AgenTeam data directory (`~/.agenteam/` by default, or the
/// validated `--qa-sandbox` root when running in QA sandbox mode).
pub fn agenteam_data_dir() -> Option<PathBuf> {
    if let Some(sandbox) = crate::qa_sandbox::data_dir() {
        return Some(sandbox.to_path_buf());
    }
    dirs::home_dir().map(|h| h.join(".agenteam"))
}

/// Return the real OS user home directory (for user workspace trust boundaries
/// and external tool discovery like `~/.codex`). Never redirected by QA sandbox.
pub fn user_home_dir() -> Option<PathBuf> {
    dirs::home_dir()
}

/// Path to the PID lock file.
fn lock_file_path() -> Option<PathBuf> {
    agenteam_data_dir().map(|d| d.join("app.lock"))
}

/// Path to the OS-level exclusive instance lock file. Kept separate from
/// `app.lock` so Windows `LockFileEx` never blocks dev scripts or PID checks
/// from reading the numeric PID in `app.lock`.
fn instance_os_lock_path() -> Option<PathBuf> {
    agenteam_data_dir().map(|d| d.join(INSTANCE_LOCK_FILE))
}

/// Pure, testable classifier for an existing `app.lock` read result.
///
/// Security/correctness invariant (ISS-021 P0-6): ONLY `ErrorKind::NotFound`
/// maps to `FreshLaunch`. Any other I/O error (permission denied, sharing
/// violation, transient read failure) MUST map to `CrashRecovery` so startup
/// orphan-sidecar cleanup is never silently skipped.
fn classify_lock_file_read<F>(
    read_result: std::io::Result<String>,
    current_pid: u32,
    is_running: F,
) -> (LockAcquireResult, Option<u32>)
where
    F: FnOnce(u32) -> bool,
{
    match read_result {
        Ok(content) => match content.trim().parse::<u32>() {
            Ok(old_pid) => {
                if old_pid == current_pid {
                    (LockAcquireResult::CrashRecovery, None)
                } else if is_running(old_pid) {
                    (LockAcquireResult::ReplacedRunning, Some(old_pid))
                } else {
                    (LockAcquireResult::CrashRecovery, None)
                }
            }
            Err(_) => (LockAcquireResult::CrashRecovery, None),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            (LockAcquireResult::FreshLaunch, None)
        }
        Err(e) => {
            ulog_warn!(
                "[app-lock] Failed to read existing lock file (treating as crash recovery): {}",
                e
            );
            (LockAcquireResult::CrashRecovery, None)
        }
    }
}

/// Acquire the process-lifetime OS exclusive lock (`app.instance.lock`) plus
/// write the current process PID to `~/.agenteam/app.lock` and report whether
/// a prior instance's state was encountered.
///
/// If an existing lock file contains a PID of a still-running AgenTeam process,
/// that process is killed with SIGKILL/taskkill before the new PID is written.
///
/// Called once in `lib.rs` `setup()`, after the Tauri single-instance plugin has
/// already handled the normal "user double-clicked the app" scenario.
pub fn acquire_lock() -> LockAcquireResult {
    let Some(lock_path) = lock_file_path() else {
        // No home dir known — treat as fresh (best-effort). There's nothing
        // we could clean up anyway, so skipping the scan is safe.
        return LockAcquireResult::FreshLaunch;
    };

    // Ensure parent dir exists
    if let Some(parent) = lock_path.parent() {
        let _ = fs::create_dir_all(parent);
    }

    let current_pid = std::process::id();
    let qa_mode = crate::qa_sandbox::is_qa_sandbox();
    // Read existing lock — classify what we found.
    let (mut result, stale_running_pid) =
        classify_lock_file_read(fs::read_to_string(&lock_path), current_pid, is_running_app_process);

    if let Some(old_pid) = stale_running_pid {
        if qa_mode {
            // ISS-022 Q-01: In QA sandbox mode, NEVER kill any existing process.
            // If another instance holds this sandbox lock, abort the new process.
            ulog_error!(
                "[app-lock] QA sandbox already locked by PID {}; exiting new instance without killing",
                old_pid
            );
            std::process::exit(2);
        }
        ulog_warn!(
            "[app-lock] Killing stale AgenTeam instance (PID {}) before acquiring lock",
            old_pid
        );
        kill_pid(old_pid);
        // Give it a moment to die (SIGKILL is near-instant on modern kernels)
        std::thread::sleep(std::time::Duration::from_millis(300));
    }

    // Acquire process-lifetime OS exclusive lock (`LockFileEx` / `flock`).
    // Release any handle already held by this process first (re-entrant safety).
    if let Some(os_lock_path) = instance_os_lock_path() {
        let mut guard = INSTANCE_OS_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = None;
        let mut acquired = None;
        let mut saw_contention = false;
        for attempt in 0..5 {
            match OsExclusiveLock::try_acquire(&os_lock_path) {
                Ok(lock) => {
                    acquired = Some(lock);
                    break;
                }
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                    saw_contention = true;
                    if qa_mode {
                        break;
                    }
                    if attempt < 4 {
                        std::thread::sleep(std::time::Duration::from_millis(100));
                    }
                }
                Err(err) => {
                    if qa_mode {
                        ulog_error!(
                            "[app-lock] QA sandbox OS lock failed (PID {}): {}; exiting fail-closed",
                            current_pid,
                            err
                        );
                        std::process::exit(2);
                    }
                    ulog_warn!("[app-lock] Failed to acquire OS instance lock: {}", err);
                    break;
                }
            }
        }
        if saw_contention && result == LockAcquireResult::FreshLaunch {
            result = LockAcquireResult::CrashRecovery;
        }
        if acquired.is_none() && saw_contention {
            if qa_mode {
                ulog_error!(
                    "[app-lock] QA sandbox OS lock contended (PID {}); exiting new instance",
                    current_pid
                );
                std::process::exit(2);
            }
            ulog_warn!(
                "[app-lock] OS exclusive instance lock still contended after retries (PID {})",
                current_pid
            );
        }
        *guard = acquired;
    }

    // Write our PID
    if let Err(e) = fs::write(&lock_path, current_pid.to_string()) {
        ulog_error!("[app-lock] Failed to write lock file: {}", e);
    } else {
        ulog_info!(
            "[app-lock] Lock acquired (PID {}, prior={:?})",
            current_pid,
            result
        );
    }

    result
}

/// Remove the lock file and release the OS exclusive lock on graceful exit.
///
/// Only removes `app.lock` if the file still contains OUR PID (another instance
/// may have overwritten it if we're being replaced).
pub fn release_lock() {
    if let Some(lock_path) = lock_file_path() {
        let current_pid = std::process::id().to_string();
        match fs::read_to_string(&lock_path) {
            Ok(content) if content.trim() == current_pid => {
                let _ = fs::remove_file(&lock_path);
                ulog_info!("[app-lock] Lock released (PID {})", current_pid);
            }
            _ => {
                // Lock file doesn't exist or belongs to another instance — don't touch it
            }
        }
    }

    let mut guard = INSTANCE_OS_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *guard = None;
}

/// Check if a PID belongs to a running AgenTeam app process (not just any process).
/// Prevents SIGKILL-ing an unrelated process that recycled the stale PID.
///
/// Unified implementation via `sysinfo` — native API on both platforms, no
/// subprocess spawn (replacing the prior `ps -p …` on Unix and `tasklist`
/// on Windows which cost 100–500 ms each).
fn is_running_app_process(pid: u32) -> bool {
    // First check existence cheaply via `kill(pid, 0)` on Unix, or skip on
    // Windows where sysinfo already short-circuits on unknown PIDs.
    #[cfg(unix)]
    {
        // SAFETY: kill(pid, 0) checks process existence without sending a signal.
        // Valid for any positive PID; signal 0 is always safe.
        let alive = unsafe { libc::kill(pid as i32, 0) == 0 };
        if !alive {
            return false;
        }
    }

    crate::process_cleanup::is_app_pid(pid)
}

/// Kill a process with SIGKILL (Unix) or TerminateProcess (Windows).
#[cfg(unix)]
fn kill_pid(pid: u32) {
    // SAFETY: SIGKILL is a valid signal for any PID we own permission to kill.
    // Caller has already verified this PID is a AgenTeam process.
    unsafe {
        libc::kill(pid as i32, libc::SIGKILL);
    }
}

#[cfg(windows)]
fn kill_pid(pid: u32) {
    // /F = force, /T = kill process tree, /PID = target
    // Uses process_cmd::new() to set CREATE_NO_WINDOW (prevents console flash).
    let _ = crate::process_cmd::new("taskkill")
        .args(["/F", "/T", "/PID", &pid.to_string()])
        .output();
}

#[cfg(test)]
mod clean_exit_tests {
    use super::{write_clean_exit_marker, LAST_EXIT_FILE};

    // A deliberate quit (is_restart=false) writes the exact marker the renderer's
    // parseCleanMarker accepts — `{"clean":true}` — so the next boot suppresses
    // the restore pill (Issue #309).
    #[test]
    fn deliberate_quit_writes_clean_marker() {
        let dir = tempfile::tempdir().expect("tempdir");
        let wrote = write_clean_exit_marker(dir.path(), false).expect("write");
        assert!(wrote);
        let body = std::fs::read_to_string(dir.path().join(LAST_EXIT_FILE)).expect("read");
        assert_eq!(body, r#"{"clean":true}"#);
    }

    // An update-restart (is_restart=true) writes NOTHING, leaving the marker
    // absent so the next boot offers to restore (preserves the #232 intent).
    #[test]
    fn update_restart_writes_no_marker() {
        let dir = tempfile::tempdir().expect("tempdir");
        let wrote = write_clean_exit_marker(dir.path(), true).expect("noop");
        assert!(!wrote);
        assert!(!dir.path().join(LAST_EXIT_FILE).exists());
    }

    // An update-restart also CLEARS a pre-existing marker (e.g. one the renderer
    // failed to delete on a prior boot), so a stale `{"clean":true}` can't
    // survive to mask the update → next boot must offer restore.
    #[test]
    fn update_restart_clears_stale_marker() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join(LAST_EXIT_FILE), r#"{"clean":true}"#).expect("seed");
        let wrote = write_clean_exit_marker(dir.path(), true).expect("clear");
        assert!(!wrote);
        assert!(!dir.path().join(LAST_EXIT_FILE).exists());
    }

    #[test]
    fn classify_lock_file_read_only_treats_not_found_as_fresh_launch() {
        use super::{classify_lock_file_read, LockAcquireResult};

        let (res, pid) = classify_lock_file_read(
            Err(std::io::Error::new(std::io::ErrorKind::NotFound, "missing")),
            1234,
            |_| unreachable!(),
        );
        assert_eq!(res, LockAcquireResult::FreshLaunch);
        assert_eq!(pid, None);

        // Non-NotFound read errors MUST trigger CrashRecovery so orphan cleanup runs.
        for kind in [
            std::io::ErrorKind::PermissionDenied,
            std::io::ErrorKind::WouldBlock,
            std::io::ErrorKind::Other,
        ] {
            let (res, pid) = classify_lock_file_read(
                Err(std::io::Error::new(kind, "io error")),
                1234,
                |_| unreachable!(),
            );
            assert_eq!(res, LockAcquireResult::CrashRecovery, "kind={kind:?}");
            assert_eq!(pid, None);
        }

        // Corrupted lock content -> CrashRecovery.
        let (res, pid) =
            classify_lock_file_read(Ok("not-a-pid".to_string()), 1234, |_| unreachable!());
        assert_eq!(res, LockAcquireResult::CrashRecovery);
        assert_eq!(pid, None);

        // Live other PID -> ReplacedRunning with that PID.
        let (res, pid) = classify_lock_file_read(Ok("9999\n".to_string()), 1234, |p| p == 9999);
        assert_eq!(res, LockAcquireResult::ReplacedRunning);
        assert_eq!(pid, Some(9999));

        // Dead other PID -> CrashRecovery.
        let (res, pid) = classify_lock_file_read(Ok("9999".to_string()), 1234, |_| false);
        assert_eq!(res, LockAcquireResult::CrashRecovery);
        assert_eq!(pid, None);
    }

    #[test]
    fn os_exclusive_lock_enforces_mutual_exclusion_and_releases_on_drop() {
        use super::{OsExclusiveLock, INSTANCE_LOCK_FILE};

        let dir = tempfile::tempdir().expect("tempdir");
        let lock_path = dir.path().join(INSTANCE_LOCK_FILE);

        let guard1 = OsExclusiveLock::try_acquire(&lock_path).expect("first acquire");

        // Second independent handle while guard1 is alive must fail with WouldBlock.
        let err = OsExclusiveLock::try_acquire(&lock_path)
            .err()
            .expect("second acquire must contend");
        assert_eq!(err.kind(), std::io::ErrorKind::WouldBlock);

        // Dropping guard1 releases the OS lock immediately so re-acquire succeeds.
        drop(guard1);
        let guard2 = OsExclusiveLock::try_acquire(&lock_path).expect("re-acquire after drop");
        drop(guard2);
    }

    #[test]
    fn lifecycle_breadcrumb_persists_structured_fields_synchronously() {
        use super::{
            boot_id, record_lifecycle_breadcrumb_in, LifecycleBreadcrumb, LIFECYCLE_BREADCRUMB_FILE,
        };

        let dir = tempfile::tempdir().expect("tempdir");
        let e1 = record_lifecycle_breadcrumb_in(dir.path(), "boot", "FreshLaunch", Some(1), Some(0))
            .expect("write boot breadcrumb");
        let e2 = record_lifecycle_breadcrumb_in(
            dir.path(),
            "exit_requested",
            "app-exit",
            Some(42),
            Some(3),
        )
        .expect("write exit breadcrumb");

        assert_eq!(e1.boot_id, boot_id());
        assert_eq!(e2.boot_id, boot_id());
        assert_eq!(e1.pid, std::process::id());
        assert_eq!(e2.wave_id, Some(42));
        assert_eq!(e2.lock_epoch, Some(3));

        let raw = std::fs::read_to_string(dir.path().join(LIFECYCLE_BREADCRUMB_FILE))
            .expect("breadcrumb file readable");
        let parsed: Vec<LifecycleBreadcrumb> = raw
            .lines()
            .map(|line| serde_json::from_str(line).expect("valid json line"))
            .collect();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].stage, "boot");
        assert_eq!(parsed[0].cause, "FreshLaunch");
        assert_eq!(parsed[1].stage, "exit_requested");
        assert_eq!(parsed[1].cause, "app-exit");
        assert_eq!(parsed[1].wave_id, Some(42));
        assert_eq!(parsed[1].lock_epoch, Some(3));
        assert!(!parsed[1].timestamp.is_empty());
    }
}
