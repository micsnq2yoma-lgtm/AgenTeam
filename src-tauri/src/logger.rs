// This module IS the unified logger — `ulog_*!` macros internally route
// through the unified emit path which delegates to `log::*` for env_logger /
// stdout compat. Calling `ulog_*!` from inside this file would recurse, so
// raw `log::*` is intentional here. clippy.toml bans `log::*` everywhere
// else; this file-level allow is the single legitimate exception.
#![allow(clippy::disallowed_macros)]

// Unified logger for Rust — Pattern 6 (Observability + Correlation IDs).
//
// Two usage modes (unchanged from v0.1.x — all existing call sites keep working):
//
// 1. With explicit AppHandle:
//      emit_log!(app, LogLevel::Info, "Message {}", arg);
//
// 2. Via global handle:
//      ulog_info!("[feishu] Connected");
//      ulog_warn!("[im] Timeout: {}", err);
//
// Pattern 6 additions (backward-compatible):
//   - Optional kv-pair syntax on `ulog_*!` macros:
//       ulog_info!("[claude-code] turn done", session_id = sid, turn_id = tid);
//     The kv pairs are read after a `;` separator. Existing call sites that
//     don't use the separator continue to work via the `format!` arm.
//   - `LogEntry` carries optional `session_id / tab_id / owner_id /
//     request_id / turn_id / runtime` fields. Populated either explicitly
//     (kv pairs above) or implicitly from `LogContext::current()`
//     (`tokio::task_local!` set by the HTTP handler before calling
//     downstream code — see `local_http.rs` request entry).
//   - Buffered async writer: one tokio task owns a `BufWriter<File>` and
//     drains a bounded `mpsc` channel (capacity 1024). Replaces the old
//     "open / append / close per line" pattern (Audit G P2 finding).
//     Drop counter on overflow, periodic warning every 60s, exit-time
//     synchronous flush so we don't lose lines on crash.

pub(crate) mod native;

use serde::Serialize;
use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Runtime};

/// Log level enum
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Info,
    Warn,
    Error,
    Debug,
}

impl LogLevel {
    fn as_str(&self) -> &'static str {
        match self {
            LogLevel::Info => "INFO ",
            LogLevel::Warn => "WARN ",
            LogLevel::Error => "ERROR",
            LogLevel::Debug => "DEBUG",
        }
    }
}

/// Log entry sent to frontend.
///
/// Pattern 6: `session_id / tab_id / owner_id / request_id / turn_id /
/// runtime` are optional correlation fields populated either by explicit
/// kv pairs on `ulog_*!` invocations or by `LogContext::current()`.
#[derive(Debug, Clone, Serialize, Default)]
pub struct LogEntry {
    pub source: &'static str,
    pub level: LogLevel,
    pub message: String,
    pub timestamp: String,
    #[serde(rename = "sessionId", skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(rename = "tabId", skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    #[serde(rename = "ownerId", skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
    #[serde(rename = "requestId", skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(rename = "turnId", skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
}

impl Default for LogLevel {
    fn default() -> Self {
        LogLevel::Info
    }
}

const RENDERER_BOOT_STAGES: &[&str] = &[
    "native-init-script",
    "theme-native-bootstrap-skipped",
    "theme-native-bootstrap-complete",
    "theme-native-bootstrap-failed",
    "renderer-uncaught-error",
    "renderer-unhandled-rejection",
    "renderer-react-error",
    "renderer-entry-evaluated",
    "theme-renderer-bootstrap-complete",
    "theme-renderer-bootstrap-failed",
    "react-root-created",
    "react-commit",
];

fn format_renderer_boot_event(
    stage: &str,
    window_label: &str,
    detail: Option<&str>,
) -> Result<(LogLevel, String), String> {
    if !RENDERER_BOOT_STAGES.contains(&stage) {
        return Err(format!("Unknown renderer boot stage: {stage}"));
    }
    if window_label.is_empty()
        || window_label.len() > 64
        || !window_label
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err("Invalid renderer window label".to_owned());
    }
    let detail = detail.map(|value| {
        value
            .chars()
            .take(2_000)
            .collect::<String>()
            .replace(['\r', '\n'], " ")
    });
    let level =
        if stage.contains("failed") || stage.contains("error") || stage.contains("rejection") {
            LogLevel::Error
        } else {
            LogLevel::Info
        };
    let message = match detail.filter(|value| !value.is_empty()) {
        Some(detail) => format!("[boot] stage={stage} window={window_label} detail={detail}"),
        None => format!("[boot] stage={stage} window={window_label}"),
    };
    Ok((level, message))
}

/// Pre-App renderer diagnostics ingress. It is deliberately stage-limited so
/// initialization scripts can persist boot evidence through the canonical
/// unified logger without exposing a second general-purpose logging surface.
#[tauri::command]
pub fn cmd_record_renderer_boot_event(
    stage: String,
    window_label: String,
    detail: Option<String>,
) -> Result<(), String> {
    let (level, message) = format_renderer_boot_event(&stage, &window_label, detail.as_deref())?;
    unified_log(level, message);
    Ok(())
}

// ── Pattern 6: tokio task_local correlation context ────────────────────
//
// Wrap an async unit-of-work with `LOG_CONTEXT.scope(LogContext { ... },
// async { ... }).await` and any nested `ulog_*!` call inside picks up
// those fields automatically. Used by the HTTP request handler in
// `local_http.rs` to propagate `X-AgenTeam-Request-Id /
// X-AgenTeam-Session-Id / X-AgenTeam-Tab-Id` from inbound headers.

#[derive(Debug, Clone, Default)]
pub struct LogContext {
    pub session_id: Option<String>,
    pub tab_id: Option<String>,
    pub owner_id: Option<String>,
    pub request_id: Option<String>,
    pub turn_id: Option<String>,
    pub runtime: Option<String>,
}

impl LogContext {
    /// Read the current context from the surrounding `task_local` scope,
    /// or `None` if called outside any `LOG_CONTEXT.scope(...)` frame.
    /// Falls back to a thread-local for non-async (sync) call sites.
    pub fn current() -> Option<LogContext> {
        // task_local access can fail with `AccessError` outside a scope —
        // that's not an error, it just means "no context". Prefer task_local
        // when in async; fall through to the sync TLS otherwise.
        let from_task = LOG_CONTEXT.try_with(|c| c.clone()).ok();
        if from_task.is_some() {
            return from_task;
        }
        SYNC_LOG_CONTEXT.with(|c| c.borrow().clone())
    }

    /// Apply this context's fields onto a `LogEntry`. Explicit kv pairs on
    /// the macro invocation win — this only fills fields that are still
    /// `None` after macro-level population.
    pub fn fill(&self, entry: &mut LogEntry) {
        if entry.session_id.is_none() {
            entry.session_id = self.session_id.clone();
        }
        if entry.tab_id.is_none() {
            entry.tab_id = self.tab_id.clone();
        }
        if entry.owner_id.is_none() {
            entry.owner_id = self.owner_id.clone();
        }
        if entry.request_id.is_none() {
            entry.request_id = self.request_id.clone();
        }
        if entry.turn_id.is_none() {
            entry.turn_id = self.turn_id.clone();
        }
        if entry.runtime.is_none() {
            entry.runtime = self.runtime.clone();
        }
    }
}

tokio::task_local! {
    pub static LOG_CONTEXT: LogContext;
}

thread_local! {
    /// Sync fallback for code paths that don't run on a tokio task (e.g. the
    /// few `std::thread::spawn` worker threads in cron/file-watcher init).
    /// Set via `with_sync_log_context`.
    static SYNC_LOG_CONTEXT: std::cell::RefCell<Option<LogContext>> =
        const { std::cell::RefCell::new(None) };
}

/// Run a synchronous closure with `ctx` set as the ambient log context.
/// Restores the previous value (typically `None`) on return — exception-safe.
pub fn with_sync_log_context<R>(ctx: LogContext, f: impl FnOnce() -> R) -> R {
    SYNC_LOG_CONTEXT.with(|c| {
        let prev = c.borrow().clone();
        *c.borrow_mut() = Some(ctx);
        let r = f();
        *c.borrow_mut() = prev;
        r
    })
}

/// Get logs directory path (~/.agenteam/logs/)
fn get_logs_dir() -> PathBuf {
    static LOGS_DIR: OnceLock<PathBuf> = OnceLock::new();
    LOGS_DIR
        .get_or_init(|| {
            crate::app_dirs::agenteam_data_dir()
                .unwrap_or_else(|| PathBuf::from(".agenteam"))
                .join("logs")
        })
        .clone()
}

/// Get today's unified log file path under a given logs directory.
fn log_file_path_in(logs_dir: &Path) -> PathBuf {
    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    logs_dir.join(format!("unified-{}.log", today))
}

// ── Buffered writer (Pattern 6 §6.3.3 + ISS-021 P0-6) ──────────────────
//
// One tokio task owns the `BufWriter<File>`; all `ulog_*!` calls send a
// pre-formatted `String` over a bounded mpsc channel. The writer task
// flushes on a 200ms tick. On queue saturation:
//   - `Warn` / `Error` NEVER drop silently; they fall back to synchronous write.
//   - `Info` / `Debug` increment the drop counter and emit a warning every 60s.
// On exit / restart / panic, `flush_and_switch_to_sync(timeout)` closes the
// async channel, waits up to `timeout` (default 500ms) for the background task
// to drain + `flush()` + `sync_data()`, and permanently switches subsequent
// writes to synchronous `write_all` + `sync_data` so tail exit logs never vanish.

const WRITER_CHANNEL_CAPACITY: usize = 1024;
const WRITER_FLUSH_INTERVAL_MS: u64 = 200;
/// Default drain timeout for [`flush_and_switch_to_sync`] on app exit / panic.
pub const EXIT_FLUSH_TIMEOUT: Duration = Duration::from_millis(500);
/// Bounded in-memory ring buffer of recent Rust log entries so the debug log
/// panel can backfill recent history on open while keeping `log:rust` IPC at
/// zero emissions whenever no panel is subscribed (subscriber gate count == 0).
const RUST_LOG_RING_CAPACITY: usize = 500;

struct WriterChannelState {
    sender: Option<tokio::sync::mpsc::Sender<String>>,
    drain_done: Option<Arc<(Mutex<bool>, Condvar)>>,
    sync_mode: bool,
}

struct BufferedLogSink {
    logs_dir: PathBuf,
    channel: Mutex<WriterChannelState>,
    sync_mode_fast: AtomicBool,
    sync_write_lock: Mutex<()>,
    dropped: Arc<AtomicU64>,
    last_drop_warn_ms: Arc<AtomicU64>,
}

impl BufferedLogSink {
    fn new(logs_dir: PathBuf) -> Self {
        Self {
            logs_dir,
            channel: Mutex::new(WriterChannelState {
                sender: None,
                drain_done: None,
                sync_mode: false,
            }),
            sync_mode_fast: AtomicBool::new(false),
            sync_write_lock: Mutex::new(()),
            dropped: Arc::new(AtomicU64::new(0)),
            last_drop_warn_ms: Arc::new(AtomicU64::new(0)),
        }
    }

    fn start_with_capacity(&self, capacity: usize) {
        let mut state = self
            .channel
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.sync_mode || state.sender.is_some() {
            return;
        }
        let (tx, rx) = tokio::sync::mpsc::channel::<String>(capacity);
        let drain_done = Arc::new((Mutex::new(false), Condvar::new()));
        state.sender = Some(tx);
        state.drain_done = Some(drain_done.clone());
        drop(state);

        let logs_dir = self.logs_dir.clone();
        Self::spawn_writer_task(
            logs_dir,
            rx,
            drain_done,
            Arc::clone(&self.dropped),
            Arc::clone(&self.last_drop_warn_ms),
        );
    }

    fn spawn_writer_task(
        logs_dir: PathBuf,
        mut rx: tokio::sync::mpsc::Receiver<String>,
        drain_done: Arc<(Mutex<bool>, Condvar)>,
        dropped_counter: Arc<AtomicU64>,
        last_drop_warn_ms: Arc<AtomicU64>,
    ) {
        tauri::async_runtime::spawn(async move {
            let mut current_path = log_file_path_in(&logs_dir);
            let mut writer: Option<BufWriter<std::fs::File>> = None;
            let mut interval =
                tokio::time::interval(Duration::from_millis(WRITER_FLUSH_INTERVAL_MS));

            loop {
                tokio::select! {
                    maybe_line = rx.recv() => {
                        let Some(line) = maybe_line else { break };
                        let path = log_file_path_in(&logs_dir);
                        if writer.is_none() || path != current_path {
                            if fs::create_dir_all(&logs_dir).is_err() {
                                native::failed();
                                continue;
                            }
                            current_path = path.clone();
                            writer = OpenOptions::new()
                                .create(true)
                                .append(true)
                                .open(&current_path)
                                .ok()
                                .map(BufWriter::new);
                            if writer.is_none() { native::failed(); }
                        }
                        if let Some(w) = writer.as_mut() {
                            if w.write_all(line.as_bytes()).is_err() {
                                native::failed();
                                writer = None;
                            }
                        }
                    }
                    _ = interval.tick() => {
                        if let Some(w) = writer.as_mut() {
                            if w.flush().is_err() {
                                native::failed();
                                writer = None;
                            }
                        }
                        let dropped = dropped_counter.swap(0, Ordering::Relaxed);
                        if dropped > 0 {
                            let now = now_ms();
                            let last = last_drop_warn_ms.load(Ordering::Relaxed);
                            if now.saturating_sub(last) >= 60_000 {
                                last_drop_warn_ms.store(now, Ordering::Relaxed);
                                log::warn!(
                                    "[unified-logger] dropped {} log entries (writer queue saturated)",
                                    dropped
                                );
                            } else {
                                dropped_counter.fetch_add(dropped, Ordering::Relaxed);
                            }
                        }
                    }
                }
            }

            // Channel closed (shutdown barrier): flush BufWriter AND fsync file
            // data to OS storage before signalling completion.
            if let Some(mut w) = writer {
                let _ = w.flush();
                let _ = w.get_ref().sync_data();
            }

            let (lock, cvar) = &*drain_done;
            let mut done = lock
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *done = true;
            cvar.notify_all();
        });
    }

    fn sync_append_line(&self, line: &str, durable: bool) {
        let _guard = self
            .sync_write_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = fs::create_dir_all(&self.logs_dir);
        let path = log_file_path_in(&self.logs_dir);
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&path) {
            let _ = f.write_all(line.as_bytes());
            if durable {
                let _ = f.flush();
                let _ = f.sync_data();
            }
        }
    }

    fn enqueue_or_sync_append(&self, level: LogLevel, line: String) {
        if !self.sync_mode_fast.load(Ordering::Acquire) {
            let state = self
                .channel
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if !state.sync_mode {
                if let Some(tx) = state.sender.as_ref() {
                    match tx.try_send(line) {
                        Ok(()) => return,
                        Err(tokio::sync::mpsc::error::TrySendError::Full(returned_line)) => {
                            drop(state);
                            // Warn / Error logs MUST NOT be silently dropped when
                            // the async queue is saturated; fall back to sync write.
                            if matches!(level, LogLevel::Warn | LogLevel::Error) {
                                self.sync_append_line(&returned_line, false);
                            } else {
                                self.dropped.fetch_add(1, Ordering::Relaxed);
                            }
                            return;
                        }
                        Err(tokio::sync::mpsc::error::TrySendError::Closed(returned_line)) => {
                            drop(state);
                            self.sync_append_line(&returned_line, true);
                            return;
                        }
                    }
                }
            }
            drop(state);
        }
        let durable = self.sync_mode_fast.load(Ordering::Acquire);
        self.sync_append_line(&line, durable);
    }

    /// Close the async channel, wait up to `timeout` for all queued entries to
    /// be flushed + `sync_data()`'d, and permanently switch this sink to
    /// synchronous durable writes. Safe to call from any thread (including
    /// `RunEvent::ExitRequested` and `std::panic::set_hook`) and idempotent.
    fn flush_and_switch_to_sync(&self, timeout: Duration) -> bool {
        self.sync_mode_fast.store(true, Ordering::Release);
        let (tx, drain_done) = {
            let mut state = self
                .channel
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.sync_mode = true;
            (state.sender.take(), state.drain_done.take())
        };
        // Dropping the sender closes the channel so the background writer
        // drains all queued entries, flushes, fsyncs, and signals `drain_done`.
        drop(tx);

        let Some(done_pair) = drain_done else {
            return true;
        };
        let (lock, cvar) = &*done_pair;
        let guard = lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (guard, _) = cvar
            .wait_timeout_while(guard, timeout, |done| !*done)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard
    }
}

static GLOBAL_SINK: OnceLock<BufferedLogSink> = OnceLock::new();

fn global_sink() -> &'static BufferedLogSink {
    GLOBAL_SINK.get_or_init(|| BufferedLogSink::new(get_logs_dir()))
}

/// Bounded recent-log ring plus its subscriber gate. Kept as one value so
/// unit tests can exercise the exact capacity/order/refcount semantics on an
/// isolated instance instead of racing the process-global ring against other
/// parallel tests that emit unified logs.
struct RustLogRing {
    entries: Mutex<VecDeque<LogEntry>>,
    subscribers: AtomicUsize,
}

impl RustLogRing {
    fn new() -> Self {
        Self {
            entries: Mutex::new(VecDeque::with_capacity(RUST_LOG_RING_CAPACITY)),
            subscribers: AtomicUsize::new(0),
        }
    }

    fn push(&self, entry: &LogEntry) {
        let mut ring = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if ring.len() >= RUST_LOG_RING_CAPACITY {
            ring.pop_front();
        }
        ring.push_back(entry.clone());
    }

    /// Snapshot the bounded in-memory ring buffer (oldest first).
    fn snapshot(&self) -> Vec<LogEntry> {
        let ring = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        ring.iter().cloned().collect()
    }

    /// Whether at least one renderer log panel is currently subscribed to `log:rust`.
    fn has_subscribers(&self) -> bool {
        self.subscribers.load(Ordering::Acquire) > 0
    }

    /// Register a renderer log subscriber and return the recent ring-buffer
    /// snapshot for immediate panel backfill.
    fn subscribe(&self) -> Vec<LogEntry> {
        self.subscribers.fetch_add(1, Ordering::AcqRel);
        self.snapshot()
    }

    /// Unregister a renderer log subscriber (saturating at 0 so mismatched calls
    /// can never underflow).
    fn unsubscribe(&self) {
        let _ = self
            .subscribers
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |count| {
                Some(count.saturating_sub(1))
            });
    }
}

static RUST_LOG_RING: OnceLock<RustLogRing> = OnceLock::new();

#[cfg(test)]
thread_local! {
    /// Per-test-thread ring override installed by [`IsolatedRustLogRing`].
    /// Parallel unit tests that emit unified logs keep writing to the
    /// process-global ring; only an explicitly isolated test thread reads and
    /// writes this private instance.
    static TEST_RUST_LOG_RING: std::cell::RefCell<Option<std::rc::Rc<RustLogRing>>> =
        const { std::cell::RefCell::new(None) };
}

/// Test-only RAII guard that routes this thread's logger ring reads/writes to
/// an isolated [`RustLogRing`] instance for the guard's lifetime.
#[cfg(test)]
struct IsolatedRustLogRing {
    previous: Option<std::rc::Rc<RustLogRing>>,
}

#[cfg(test)]
impl IsolatedRustLogRing {
    fn install() -> Self {
        let previous = TEST_RUST_LOG_RING
            .with(|slot| slot.borrow_mut().replace(std::rc::Rc::new(RustLogRing::new())));
        Self { previous }
    }
}

#[cfg(test)]
impl Drop for IsolatedRustLogRing {
    fn drop(&mut self) {
        TEST_RUST_LOG_RING.with(|slot| {
            *slot.borrow_mut() = self.previous.take();
        });
    }
}

fn rust_log_ring() -> &'static RustLogRing {
    RUST_LOG_RING.get_or_init(RustLogRing::new)
}

fn with_rust_log_ring<T>(f: impl FnOnce(&RustLogRing) -> T) -> T {
    #[cfg(test)]
    if let Some(ring) = TEST_RUST_LOG_RING.with(|slot| slot.borrow().clone()) {
        return f(&ring);
    }
    f(rust_log_ring())
}

fn push_recent_rust_log(entry: &LogEntry) {
    with_rust_log_ring(|ring| ring.push(entry));
}

/// Snapshot the bounded in-memory ring buffer of recent Rust logs (oldest first).
pub fn recent_rust_logs_snapshot() -> Vec<LogEntry> {
    with_rust_log_ring(RustLogRing::snapshot)
}

/// Whether at least one renderer log panel is currently subscribed to `log:rust`.
pub fn has_rust_log_subscribers() -> bool {
    with_rust_log_ring(RustLogRing::has_subscribers)
}

/// Register a renderer log subscriber and return the recent ring-buffer snapshot
/// for immediate panel backfill.
pub fn subscribe_rust_log_stream() -> Vec<LogEntry> {
    with_rust_log_ring(RustLogRing::subscribe)
}

/// Unregister a renderer log subscriber (saturating at 0 so mismatched calls
/// can never underflow).
pub fn unsubscribe_rust_log_stream() {
    with_rust_log_ring(RustLogRing::unsubscribe);
}

#[tauri::command]
pub fn cmd_subscribe_rust_logs() -> Vec<LogEntry> {
    subscribe_rust_log_stream()
}

#[tauri::command]
pub fn cmd_unsubscribe_rust_logs() {
    unsubscribe_rust_log_stream();
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Initialize the buffered writer task. Idempotent — safe to call multiple
/// times; only the first call actually spawns.
///
/// MUST use `tauri::async_runtime::spawn` — this is called from Tauri's
/// `.setup()` callback which runs on the main thread without a Tokio reactor.
/// `tokio::spawn` would panic and, because `.setup()` is invoked through an
/// ObjC callback on macOS, the panic cannot unwind across the FFI boundary
/// and aborts the process (`panic_cannot_unwind` in `did_finish_launching`).
/// (Same pattern as `search/mod.rs::start_background_indexing`.)
pub fn init_buffered_writer() {
    global_sink().start_with_capacity(WRITER_CHANNEL_CAPACITY);
}

/// Flush all queued unified log lines to disk (`flush` + `sync_data`) within
/// `timeout` (typically [`EXIT_FLUSH_TIMEOUT`] = 500ms) and permanently switch
/// the unified logger to synchronous durable writes.
///
/// Must be called from `RunEvent::ExitRequested`, restart chokepoints, and the
/// process panic hook so tail lifecycle logs (`exit_requested`, `Lock released`,
/// `cleanup_complete`) are never lost in the async channel on process exit.
pub fn flush_and_switch_to_sync(timeout: Duration) -> bool {
    if !should_persist_logs() {
        return true;
    }
    global_sink().flush_and_switch_to_sync(timeout)
}

/// Append a formatted line to the unified log file. Non-blocking: enqueues
/// to the writer task. When the queue is saturated, `Warn`/`Error` entries fall
/// back to synchronous write so critical diagnostics are never silently dropped,
/// while `Info`/`Debug` increment the drop counter. If called before
/// `init_buffered_writer()` or after `flush_and_switch_to_sync()`, writes
/// synchronously.
fn enqueue_or_sync_append(level: LogLevel, line: String) {
    global_sink().enqueue_or_sync_append(level, line);
}

fn format_line(entry: &LogEntry) -> String {
    // Compose correlation-tag suffix in a fixed order so log diffs stay stable.
    let mut tags: Vec<String> = Vec::new();
    if let Some(ref v) = entry.session_id {
        tags.push(format!("sid={}", v));
    }
    if let Some(ref v) = entry.turn_id {
        tags.push(format!("turn={}", v));
    }
    if let Some(ref v) = entry.request_id {
        tags.push(format!("req={}", v));
    }
    if let Some(ref v) = entry.tab_id {
        tags.push(format!("tab={}", v));
    }
    if let Some(ref v) = entry.runtime {
        tags.push(format!("rt={}", v));
    }
    if let Some(ref v) = entry.owner_id {
        tags.push(format!("owner={}", v));
    }
    let tag_suffix = if tags.is_empty() {
        String::new()
    } else {
        format!(" [{}]", tags.join(" "))
    };
    format!(
        "{} [RUST ] [{}]{} {}\n",
        entry.timestamp,
        entry.level.as_str(),
        tag_suffix,
        entry.message
    )
}

/// Append log entry to unified log file (via buffered writer).
const fn should_persist_logs() -> bool {
    // Rust unit tests share the developer's real HOME by default. Persisting
    // their synthetic failures into ~/.agenteam/logs makes production triage
    // indistinguishable from test activity. Test output still reaches the
    // normal Rust log capture; only the user-owned unified file sink is off.
    !cfg!(test)
}

fn persist_log(entry: &LogEntry) {
    if !should_persist_logs() {
        return;
    }
    enqueue_or_sync_append(entry.level, format_line(entry));
}

/// Create a log entry with current timestamp.
///
/// Pattern 6: also fills correlation fields from `LogContext::current()`
/// (task_local first, sync TLS fallback). Explicit kv pairs on the macro
/// invocation override these (the macros pre-populate the entry before
/// calling this function via `create_log_entry_with_ctx`).
pub fn create_log_entry(level: LogLevel, message: String) -> LogEntry {
    let mut entry = LogEntry {
        source: "rust",
        level,
        message,
        timestamp: chrono::Local::now()
            .format("%Y-%m-%d %H:%M:%S%.3f")
            .to_string(),
        ..Default::default()
    };
    if let Some(ctx) = LogContext::current() {
        ctx.fill(&mut entry);
    }
    entry
}

/// Create a log entry pre-populated with correlation fields, then merge any
/// remaining undef'd fields from `LogContext::current()`. This is the entry
/// point used by the kv-pair form of `ulog_*!`.
pub fn create_log_entry_with_correlation(
    level: LogLevel,
    message: String,
    session_id: Option<String>,
    tab_id: Option<String>,
    owner_id: Option<String>,
    request_id: Option<String>,
    turn_id: Option<String>,
    runtime: Option<String>,
) -> LogEntry {
    let mut entry = LogEntry {
        source: "rust",
        level,
        message,
        timestamp: chrono::Local::now()
            .format("%Y-%m-%d %H:%M:%S%.3f")
            .to_string(),
        session_id,
        tab_id,
        owner_id,
        request_id,
        turn_id,
        runtime,
    };
    if let Some(ctx) = LogContext::current() {
        ctx.fill(&mut entry);
    }
    entry
}

/// Send a log entry to the frontend and persist to file
pub fn emit_log<R: Runtime>(app: &AppHandle<R>, level: LogLevel, message: String) {
    let entry = create_log_entry(level, message.clone());

    // 1. Log to Rust's log system (stdout)
    match level {
        LogLevel::Info => log::info!("{}", message),
        LogLevel::Warn => log::warn!("{}", message),
        LogLevel::Error => log::error!("{}", message),
        LogLevel::Debug => log::debug!("{}", message),
    }

    // 2. Persist to unified log file (buffered)
    persist_log(&entry);

    // 3. Buffer in memory for panel backfill and only emit IPC when subscribed.
    push_recent_rust_log(&entry);
    if has_rust_log_subscribers() {
        if let Err(e) = app.emit("log:rust", &entry) {
            log::error!("Failed to emit log to frontend: {}", e);
        }
    }
}

/// Macro for convenient logging with format strings (requires AppHandle)
#[macro_export]
macro_rules! emit_log {
    ($app:expr, $level:expr, $($arg:tt)*) => {{
        $crate::logger::emit_log($app, $level, format!($($arg)*));
    }};
}

/// Convenience functions (require AppHandle)
pub fn info<R: Runtime>(app: &AppHandle<R>, message: impl Into<String>) {
    emit_log(app, LogLevel::Info, message.into());
}

pub fn warn<R: Runtime>(app: &AppHandle<R>, message: impl Into<String>) {
    emit_log(app, LogLevel::Warn, message.into());
}

pub fn error<R: Runtime>(app: &AppHandle<R>, message: impl Into<String>) {
    emit_log(app, LogLevel::Error, message.into());
}

pub fn debug<R: Runtime>(app: &AppHandle<R>, message: impl Into<String>) {
    emit_log(app, LogLevel::Debug, message.into());
}

// ── Global AppHandle for modules without direct access ──────────────

/// Global AppHandle stored at app startup.
/// Enables unified logging from any Rust module without threading AppHandle through every struct.
static GLOBAL_APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

/// Initialize the global AppHandle. Call once during app setup.
pub fn init_app_handle(app: AppHandle) {
    if GLOBAL_APP_HANDLE.set(app).is_err() {
        log::warn!("Global AppHandle already initialized");
    }
}

/// Retrieve the global AppHandle (returns None if not yet initialized).
pub fn get_app_handle() -> Option<&'static AppHandle> {
    GLOBAL_APP_HANDLE.get()
}

/// Log via the global AppHandle — writes to stdout, unified log file, and frontend.
/// Falls back to stdout-only if called before init_app_handle().
pub fn unified_log(level: LogLevel, message: String) {
    unified_log_entry(create_log_entry(level, message));
}

/// Lower-level entry: caller has already constructed the LogEntry (used by
/// the kv-pair form of `ulog_*!` macros so explicit correlation values on
/// the call site take precedence over `LogContext::current()`).
pub fn unified_log_entry(entry: LogEntry) {
    // 1. log crate (stdout)
    match entry.level {
        LogLevel::Info => log::info!("{}", entry.message),
        LogLevel::Warn => log::warn!("{}", entry.message),
        LogLevel::Error => log::error!("{}", entry.message),
        LogLevel::Debug => log::debug!("{}", entry.message),
    }
    // 2. persist (buffered)
    persist_log(&entry);
    // 3. ring buffer backfill + subscriber-gated frontend IPC emit
    push_recent_rust_log(&entry);
    if has_rust_log_subscribers() {
        if let Some(app) = GLOBAL_APP_HANDLE.get() {
            if let Err(e) = app.emit("log:rust", &entry) {
                log::error!("Failed to emit log to frontend: {}", e);
            }
        }
    }
}

/// Internal helper used by the kv-pair form of `ulog_*!`. Builds an entry
/// with explicit correlation fields and emits it.
#[doc(hidden)]
pub fn ulog_with_correlation(
    level: LogLevel,
    message: String,
    session_id: Option<String>,
    tab_id: Option<String>,
    owner_id: Option<String>,
    request_id: Option<String>,
    turn_id: Option<String>,
    runtime: Option<String>,
) {
    let entry = create_log_entry_with_correlation(
        level, message, session_id, tab_id, owner_id, request_id, turn_id, runtime,
    );
    unified_log_entry(entry);
}

/// Global unified log macros — no AppHandle needed.
///
/// Two forms supported (Pattern 6):
///   ulog_info!("[module] message {}", arg);                                  // legacy
///   ulog_info!("[module] turn done", session_id = sid, turn_id = tid);       // with kv
///
/// The legacy form continues to compile against all 932 existing call sites.
/// The kv form lets new code attach correlation values explicitly. Either
/// way, fields not set on the call site are filled from `LogContext::current()`.
#[macro_export]
macro_rules! ulog_info {
    // kv form: format string + args, separated by `;` from key=value pairs.
    ($fmt:expr, $($arg:expr),* ; $($key:ident = $val:expr),+ $(,)?) => {{
        $crate::__ulog_impl!($crate::logger::LogLevel::Info, format!($fmt, $($arg),*), $($key = $val),+);
    }};
    // kv form without format args: literal string + key=value pairs.
    ($fmt:expr ; $($key:ident = $val:expr),+ $(,)?) => {{
        $crate::__ulog_impl!($crate::logger::LogLevel::Info, ($fmt).to_string(), $($key = $val),+);
    }};
    // Legacy form: plain format!.
    ($($arg:tt)*) => {{
        $crate::logger::unified_log($crate::logger::LogLevel::Info, format!($($arg)*));
    }};
}

#[macro_export]
macro_rules! ulog_warn {
    ($fmt:expr, $($arg:expr),* ; $($key:ident = $val:expr),+ $(,)?) => {{
        $crate::__ulog_impl!($crate::logger::LogLevel::Warn, format!($fmt, $($arg),*), $($key = $val),+);
    }};
    ($fmt:expr ; $($key:ident = $val:expr),+ $(,)?) => {{
        $crate::__ulog_impl!($crate::logger::LogLevel::Warn, ($fmt).to_string(), $($key = $val),+);
    }};
    ($($arg:tt)*) => {{
        $crate::logger::unified_log($crate::logger::LogLevel::Warn, format!($($arg)*));
    }};
}

#[macro_export]
macro_rules! ulog_error {
    ($fmt:expr, $($arg:expr),* ; $($key:ident = $val:expr),+ $(,)?) => {{
        $crate::__ulog_impl!($crate::logger::LogLevel::Error, format!($fmt, $($arg),*), $($key = $val),+);
    }};
    ($fmt:expr ; $($key:ident = $val:expr),+ $(,)?) => {{
        $crate::__ulog_impl!($crate::logger::LogLevel::Error, ($fmt).to_string(), $($key = $val),+);
    }};
    ($($arg:tt)*) => {{
        $crate::logger::unified_log($crate::logger::LogLevel::Error, format!($($arg)*));
    }};
}

#[macro_export]
macro_rules! ulog_debug {
    ($fmt:expr, $($arg:expr),* ; $($key:ident = $val:expr),+ $(,)?) => {{
        $crate::__ulog_impl!($crate::logger::LogLevel::Debug, format!($fmt, $($arg),*), $($key = $val),+);
    }};
    ($fmt:expr ; $($key:ident = $val:expr),+ $(,)?) => {{
        $crate::__ulog_impl!($crate::logger::LogLevel::Debug, ($fmt).to_string(), $($key = $val),+);
    }};
    ($($arg:tt)*) => {{
        $crate::logger::unified_log($crate::logger::LogLevel::Debug, format!($($arg)*));
    }};
}

/// Internal helper macro: builds an `Option<String>` from each kv pair and
/// dispatches to `ulog_with_correlation`. Recognised keys are
/// `session_id`, `tab_id`, `owner_id`, `request_id`, `turn_id`, `runtime`.
/// Unrecognised keys cause a compile error (so a typo doesn't silently lose
/// the value).
#[doc(hidden)]
#[macro_export]
macro_rules! __ulog_impl {
    ($level:expr, $msg:expr, $($key:ident = $val:expr),+ $(,)?) => {{
        let mut __session_id: Option<String> = None;
        let mut __tab_id: Option<String> = None;
        let mut __owner_id: Option<String> = None;
        let mut __request_id: Option<String> = None;
        let mut __turn_id: Option<String> = None;
        let mut __runtime: Option<String> = None;
        $(
            $crate::__ulog_assign!($key, $val,
                __session_id, __tab_id, __owner_id, __request_id, __turn_id, __runtime);
        )+
        $crate::logger::ulog_with_correlation(
            $level,
            $msg,
            __session_id,
            __tab_id,
            __owner_id,
            __request_id,
            __turn_id,
            __runtime,
        );
    }};
}

/// Internal helper: dispatch a single kv pair to its target Option<String>.
/// Using a separate macro keeps the per-key match logic out of the main one.
#[doc(hidden)]
#[macro_export]
macro_rules! __ulog_assign {
    (session_id, $val:expr, $sid:ident, $tid:ident, $oid:ident, $rid:ident, $turn:ident, $rt:ident) => {
        $sid = Some(::std::string::ToString::to_string(&$val));
    };
    (tab_id, $val:expr, $sid:ident, $tid:ident, $oid:ident, $rid:ident, $turn:ident, $rt:ident) => {
        $tid = Some(::std::string::ToString::to_string(&$val));
    };
    (owner_id, $val:expr, $sid:ident, $tid:ident, $oid:ident, $rid:ident, $turn:ident, $rt:ident) => {
        $oid = Some(::std::string::ToString::to_string(&$val));
    };
    (request_id, $val:expr, $sid:ident, $tid:ident, $oid:ident, $rid:ident, $turn:ident, $rt:ident) => {
        $rid = Some(::std::string::ToString::to_string(&$val));
    };
    (turn_id, $val:expr, $sid:ident, $tid:ident, $oid:ident, $rid:ident, $turn:ident, $rt:ident) => {
        $turn = Some(::std::string::ToString::to_string(&$val));
    };
    (runtime, $val:expr, $sid:ident, $tid:ident, $oid:ident, $rid:ident, $turn:ident, $rt:ident) => {
        $rt = Some(::std::string::ToString::to_string(&$val));
    };
}

#[cfg(test)]
mod renderer_boot_tests {
    use super::{format_renderer_boot_event, should_persist_logs, LogLevel};

    #[test]
    fn unit_tests_never_persist_into_the_users_unified_log() {
        assert!(!should_persist_logs());
    }

    #[test]
    fn renderer_boot_ingress_is_stage_limited_and_single_line() {
        let (level, message) = format_renderer_boot_event(
            "renderer-uncaught-error",
            "main",
            Some("Error: boom\nstack line"),
        )
        .expect("known boot event");
        assert_eq!(level, LogLevel::Error);
        assert_eq!(
            message,
            "[boot] stage=renderer-uncaught-error window=main detail=Error: boom stack line"
        );
        assert!(format_renderer_boot_event("arbitrary-log", "main", None).is_err());
        assert!(format_renderer_boot_event("react-commit", "bad label", None).is_err());
        assert_eq!(
            format_renderer_boot_event("renderer-react-error", "main", Some("native rejection"))
                .unwrap()
                .0,
            LogLevel::Error
        );
    }

    #[test]
    fn rust_log_gate_buffers_while_unsubscribed_and_backfills_on_subscribe() {
        use super::{
            create_log_entry, has_rust_log_subscribers, push_recent_rust_log,
            subscribe_rust_log_stream, unsubscribe_rust_log_stream, IsolatedRustLogRing,
            RUST_LOG_RING_CAPACITY,
        };

        // Isolate this thread's ring: parallel unit tests also emit through
        // `emit_log` / `unified_log` / `ulog_*!` into the process-global ring,
        // which would otherwise pollute the exact backfill assertions below.
        let _isolation = IsolatedRustLogRing::install();
        assert!(!has_rust_log_subscribers());

        // Saturating unsubscribe at 0 must never underflow.
        unsubscribe_rust_log_stream();
        assert!(!has_rust_log_subscribers());

        // Push more than capacity while unsubscribed; ring keeps the latest entries.
        for i in 0..(RUST_LOG_RING_CAPACITY + 25) {
            let entry = create_log_entry(LogLevel::Info, format!("gate-test-entry-{i}"));
            push_recent_rust_log(&entry);
        }

        let backfill = subscribe_rust_log_stream();
        assert!(has_rust_log_subscribers());
        assert_eq!(backfill.len(), RUST_LOG_RING_CAPACITY);
        assert_eq!(backfill.first().unwrap().message, "gate-test-entry-25");
        assert_eq!(
            backfill.last().unwrap().message,
            format!("gate-test-entry-{}", RUST_LOG_RING_CAPACITY + 24)
        );

        // Second subscriber increments refcount; one unsubscribe keeps gate open.
        let _ = subscribe_rust_log_stream();
        unsubscribe_rust_log_stream();
        assert!(has_rust_log_subscribers());

        // Final unsubscribe closes gate back to zero.
        unsubscribe_rust_log_stream();
        assert!(!has_rust_log_subscribers());
    }

    #[test]
    fn parallel_global_log_emissions_do_not_alter_isolated_ring_backfill() {
        use super::{
            create_log_entry, push_recent_rust_log, subscribe_rust_log_stream, unified_log,
            IsolatedRustLogRing, RUST_LOG_RING_CAPACITY,
        };
        use std::sync::{Arc, Barrier};

        let _isolation = IsolatedRustLogRing::install();
        for i in 0..(RUST_LOG_RING_CAPACITY + 25) {
            let entry = create_log_entry(LogLevel::Info, format!("gate-test-entry-{i}"));
            push_recent_rust_log(&entry);
        }

        // Regression reproduction: another unit test emitting through the
        // production global path after this ring saturates used to push a
        // foreign entry into the shared ring, evicting `gate-test-entry-25`
        // and failing the backfill assertions below. The noise thread has no
        // isolation guard, so its `unified_log` writes to the global ring.
        let start = Arc::new(Barrier::new(2));
        let done = Arc::new(Barrier::new(2));
        let noise_start = Arc::clone(&start);
        let noise_done = Arc::clone(&done);
        let noise = std::thread::spawn(move || {
            noise_start.wait();
            unified_log(LogLevel::Info, "parallel-test-noise-entry".to_string());
            noise_done.wait();
        });
        start.wait();
        done.wait();
        noise.join().expect("noise thread joins");

        let backfill = subscribe_rust_log_stream();
        assert_eq!(backfill.len(), RUST_LOG_RING_CAPACITY);
        assert_eq!(backfill.first().unwrap().message, "gate-test-entry-25");
        assert_eq!(
            backfill.last().unwrap().message,
            format!("gate-test-entry-{}", RUST_LOG_RING_CAPACITY + 24)
        );
    }

    #[test]
    fn flush_and_switch_to_sync_drains_queued_and_persists_tail_logs_durably() {
        use super::{log_file_path_in, BufferedLogSink, EXIT_FLUSH_TIMEOUT};

        let dir = tempfile::tempdir().expect("tempdir");
        let sink = BufferedLogSink::new(dir.path().to_path_buf());
        sink.start_with_capacity(64);

        for i in 0..20 {
            sink.enqueue_or_sync_append(LogLevel::Info, format!("queued-line-{i}\n"));
        }

        // Flush barrier must drain all 20 queued async entries before returning.
        assert!(sink.flush_and_switch_to_sync(EXIT_FLUSH_TIMEOUT));

        // Subsequent tail exit logs must write synchronously without loss.
        sink.enqueue_or_sync_append(LogLevel::Info, "tail-lock-released\n".to_string());
        sink.enqueue_or_sync_append(LogLevel::Info, "tail-cleanup-complete\n".to_string());

        let log_path = log_file_path_in(dir.path());
        let body = std::fs::read_to_string(&log_path).expect("unified log file written");
        for i in 0..20 {
            assert!(
                body.contains(&format!("queued-line-{i}\n")),
                "missing queued line {i} after exit flush barrier"
            );
        }
        assert!(body.contains("tail-lock-released\n"));
        assert!(body.contains("tail-cleanup-complete\n"));

        // Calling flush_and_switch_to_sync again and start_with_capacity must be
        // safe no-ops and keep sync mode permanently active.
        assert!(sink.flush_and_switch_to_sync(EXIT_FLUSH_TIMEOUT));
        sink.start_with_capacity(64);
        sink.enqueue_or_sync_append(LogLevel::Info, "post-reinit-sync-line\n".to_string());
        let body2 = std::fs::read_to_string(&log_path).expect("log file readable");
        assert!(body2.contains("post-reinit-sync-line\n"));
    }

    #[test]
    fn warn_and_error_fall_back_to_sync_write_when_queue_is_saturated() {
        use super::{log_file_path_in, BufferedLogSink};
        use std::sync::atomic::Ordering;

        let dir = tempfile::tempdir().expect("tempdir");
        let sink = BufferedLogSink::new(dir.path().to_path_buf());

        // Attach a bounded channel of capacity 2 with an intentionally undrained
        // receiver so the queue immediately saturates.
        let (tx, _rx) = tokio::sync::mpsc::channel::<String>(2);
        {
            let mut state = sink.channel.lock().unwrap();
            state.sender = Some(tx);
        }

        // Fill capacity 2 with Info lines.
        sink.enqueue_or_sync_append(LogLevel::Info, "fill-1\n".to_string());
        sink.enqueue_or_sync_append(LogLevel::Info, "fill-2\n".to_string());
        assert_eq!(sink.dropped.load(Ordering::Relaxed), 0);

        // Next Info overflows and increments drop counter.
        sink.enqueue_or_sync_append(LogLevel::Info, "overflow-info\n".to_string());
        assert_eq!(sink.dropped.load(Ordering::Relaxed), 1);

        // Warn and Error MUST NOT be dropped; they must fall back to sync disk write.
        sink.enqueue_or_sync_append(LogLevel::Warn, "critical-warn-never-drop\n".to_string());
        sink.enqueue_or_sync_append(LogLevel::Error, "critical-error-never-drop\n".to_string());
        assert_eq!(sink.dropped.load(Ordering::Relaxed), 1);

        let log_path = log_file_path_in(dir.path());
        let body = std::fs::read_to_string(&log_path).expect("sync fallback wrote warn/error");
        assert!(body.contains("critical-warn-never-drop\n"));
        assert!(body.contains("critical-error-never-drop\n"));
        assert!(!body.contains("overflow-info\n"));
    }
}
