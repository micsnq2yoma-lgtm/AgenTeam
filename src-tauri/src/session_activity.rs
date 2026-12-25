use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, OnceLock, PoisonError};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

const PERSIST_SCHEMA_VERSION: u32 = 1;
const MAX_PERSISTED_RESULTS: usize = 200;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ActivityReport {
    Running,
    WaitingForUser,
    Complete,
    Stopped,
    Error,
    Idle,
}

/// Authoritative trigger origin of the currently executing turn, reported
/// exclusively by the host Sidecar over the activity-token channel.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TurnOriginKind {
    Desktop,
    ImPrivate,
    ImGroup,
    Automation,
    SessionInbox,
    PeerReview,
    Unknown,
}

/// Root origin of a Rust-minted 1-hop same-team delegation grant.
/// Only `Desktop` and `ImPrivate` turns can ever mint a delegation grant.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DelegationRootOrigin {
    Desktop,
    ImPrivate,
}

/// Server-authoritative delegation provenance attached to a target Session
/// Sidecar for one active inbox turn. Minted exclusively by Rust during
/// `inbox::deliver` after verifying caller Sidecar identity, root origin,
/// hop count (`0 -> 1`), and authoritative team membership. Cleared on turn
/// end, error, stop, idle, or non-inbox turn start so it can never leak.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DelegationProvenance {
    pub(crate) matter_root: Option<(String, String)>,
    pub(crate) root_origin: DelegationRootOrigin,
    pub(crate) origin_team_agent_id: String,
    pub(crate) hop: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SessionActivity {
    Running,
    WaitingForUser,
    Completed,
    Error,
}

impl SessionActivity {
    pub(crate) fn is_result(self) -> bool {
        matches!(self, Self::Completed | Self::Error)
    }
}

impl ActivityReport {
    fn projection(self) -> Option<SessionActivity> {
        match self {
            Self::Running => Some(SessionActivity::Running),
            Self::WaitingForUser => Some(SessionActivity::WaitingForUser),
            Self::Complete => Some(SessionActivity::Completed),
            Self::Error => Some(SessionActivity::Error),
            Self::Stopped | Self::Idle => None,
        }
    }
}

#[derive(Clone, Copy)]
struct ActivityEntry {
    generation: u64,
    activity: SessionActivity,
    updated_at_ms: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct PersistedResultEntry {
    activity: SessionActivity,
    updated_at_ms: u64,
}

#[derive(Debug, Serialize, Deserialize)]
struct PersistedResultsFile {
    version: u32,
    entries: HashMap<String, PersistedResultEntry>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ActivityChanged<'a> {
    session_id: &'a str,
    activity: Option<SessionActivity>,
}

#[derive(Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InteractiveBlock {
    pub session_id: String,
    pub generation: u64,
    pub turn_id: String,
    pub request_id: String,
    pub kind: String,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum BusyReason {
    Runtime,
    Background,
    Queue,
}

struct RuntimeSnapshot {
    generation: u64,
    version: u64,
    reasons: Vec<BusyReason>,
}

#[derive(Default)]
struct RegistryState {
    snapshots: HashMap<String, RuntimeSnapshot>,
    entries: HashMap<String, ActivityEntry>,
    blocks: Vec<InteractiveBlock>,
    persist_version: u64,
}

struct PersistQueueState {
    pending: Option<(u64, HashMap<String, PersistedResultEntry>)>,
    writing: bool,
    last_written_version: u64,
    stopped: bool,
}

struct PersistWorker {
    state: Arc<(Mutex<PersistQueueState>, Condvar)>,
}

impl PersistWorker {
    fn start(path: PathBuf) -> Self {
        let state = Arc::new((
            Mutex::new(PersistQueueState {
                pending: None,
                writing: false,
                last_written_version: 0,
                stopped: false,
            }),
            Condvar::new(),
        ));
        let worker_state = Arc::clone(&state);
        let spawn_result = thread::Builder::new()
            .name("session-activity-persist".to_string())
            .spawn(move || {
                let (lock, cvar) = &*worker_state;
                loop {
                    let (version, entries) = {
                        let mut guard = lock.lock().unwrap_or_else(PoisonError::into_inner);
                        while guard.pending.is_none() && !guard.stopped {
                            guard = cvar.wait(guard).unwrap_or_else(PoisonError::into_inner);
                        }
                        if guard.stopped && guard.pending.is_none() {
                            return;
                        }
                        let Some((version, entries)) = guard.pending.take() else {
                            continue;
                        };
                        if version <= guard.last_written_version {
                            cvar.notify_all();
                            continue;
                        }
                        guard.writing = true;
                        (version, entries)
                    };

                    write_results_file(&path, &entries);

                    let mut guard = lock.lock().unwrap_or_else(PoisonError::into_inner);
                    guard.writing = false;
                    if version > guard.last_written_version {
                        guard.last_written_version = version;
                    }
                    cvar.notify_all();
                }
            });
        if let Err(error) = spawn_result {
            crate::ulog_warn!(
                "[session-activity] Failed to spawn persistence thread: {}",
                error
            );
        }
        Self { state }
    }

    fn enqueue(&self, version: u64, entries: HashMap<String, PersistedResultEntry>) {
        let (lock, cvar) = &*self.state;
        let mut guard = lock.lock().unwrap_or_else(PoisonError::into_inner);
        if guard.stopped || version <= guard.last_written_version {
            return;
        }
        if guard
            .pending
            .as_ref()
            .is_some_and(|(queued_version, _)| *queued_version >= version)
        {
            return;
        }
        guard.pending = Some((version, entries));
        cvar.notify_one();
    }

    #[cfg(test)]
    fn flush(&self) {
        let (lock, cvar) = &*self.state;
        let mut guard = lock.lock().unwrap_or_else(PoisonError::into_inner);
        while guard.pending.is_some() || guard.writing {
            guard = cvar.wait(guard).unwrap_or_else(PoisonError::into_inner);
        }
    }
}

impl Drop for PersistWorker {
    fn drop(&mut self) {
        let (lock, cvar) = &*self.state;
        let mut guard = lock.lock().unwrap_or_else(PoisonError::into_inner);
        guard.stopped = true;
        cvar.notify_all();
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn prune_result_entries(entries: &mut HashMap<String, PersistedResultEntry>, max_entries: usize) {
    if entries.len() <= max_entries {
        return;
    }
    let mut ordered: Vec<(String, u64)> = entries
        .iter()
        .map(|(id, entry)| (id.clone(), entry.updated_at_ms))
        .collect();
    // Evict oldest entries first; break ties deterministically by session id.
    ordered.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
    let remove_count = entries.len().saturating_sub(max_entries);
    for (id, _) in ordered.into_iter().take(remove_count) {
        entries.remove(&id);
    }
}

fn collect_persisted_snapshot(
    entries: &HashMap<String, ActivityEntry>,
    max_entries: usize,
) -> HashMap<String, PersistedResultEntry> {
    let mut persisted: HashMap<String, PersistedResultEntry> = entries
        .iter()
        .filter(|(id, entry)| entry.activity.is_result() && !id.starts_with("pending-"))
        .map(|(id, entry)| {
            (
                id.clone(),
                PersistedResultEntry {
                    activity: entry.activity,
                    updated_at_ms: entry.updated_at_ms,
                },
            )
        })
        .collect();
    prune_result_entries(&mut persisted, max_entries);
    persisted
}

fn write_results_file(path: &Path, entries: &HashMap<String, PersistedResultEntry>) {
    let payload = PersistedResultsFile {
        version: PERSIST_SCHEMA_VERSION,
        entries: entries.clone(),
    };
    match serde_json::to_string(&payload) {
        Ok(json) => {
            if let Err(error) = crate::task::write_atomic_text(path, &json) {
                crate::ulog_warn!(
                    "[session-activity] Failed to persist results to {}: {}",
                    path.display(),
                    error
                );
            }
        }
        Err(error) => {
            crate::ulog_warn!(
                "[session-activity] Failed to serialize persisted results: {}",
                error
            );
        }
    }
}

fn read_results_file(path: &Path) -> HashMap<String, PersistedResultEntry> {
    let content = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return HashMap::new(),
        Err(error) => {
            crate::ulog_warn!(
                "[session-activity] Failed to read persisted results from {}: {}",
                path.display(),
                error
            );
            return HashMap::new();
        }
    };
    let parsed: PersistedResultsFile = match serde_json::from_str(&content) {
        Ok(parsed) => parsed,
        Err(error) => {
            crate::ulog_warn!(
                "[session-activity] Ignoring corrupt persisted results in {}: {}",
                path.display(),
                error
            );
            return HashMap::new();
        }
    };
    if parsed.version != PERSIST_SCHEMA_VERSION {
        crate::ulog_warn!(
            "[session-activity] Ignoring unsupported persisted results schema version {} in {}",
            parsed.version,
            path.display()
        );
        return HashMap::new();
    }
    let mut filtered: HashMap<String, PersistedResultEntry> = parsed
        .entries
        .into_iter()
        .filter(|(id, entry)| entry.activity.is_result() && !id.starts_with("pending-"))
        .collect();
    prune_result_entries(&mut filtered, MAX_PERSISTED_RESULTS);
    filtered
}

/// Process-lifetime projection with crash-durable persistence for unacknowledged
/// terminal result states (`Completed` and `Error`). Live states (`Running` and
/// `WaitingForUser`) are memory-only and cleared on restart or Sidecar retirement.
/// All disk IO runs off the caller's lock on a dedicated latest-wins writer thread.
#[derive(Default)]
pub(crate) struct SessionActivityRegistry {
    state: Mutex<RegistryState>,
    app: OnceLock<AppHandle>,
    persist_worker: OnceLock<PersistWorker>,
}

impl SessionActivityRegistry {
    pub(crate) fn accept_snapshot(
        &self,
        session_id: &str,
        generation: u64,
        version: u64,
        reasons: Vec<BusyReason>,
    ) -> bool {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.snapshots.get(session_id).is_some_and(|old| {
            (old.generation, old.version) >= (generation, version)
        }) {
            return false;
        }
        let idle = reasons.is_empty();
        state.snapshots.insert(session_id.to_owned(), RuntimeSnapshot {
            generation, version, reasons,
        });
        if idle { crate::session_goal::signal_change(Some(session_id)); }
        true
    }

    pub(crate) fn continuation_busy(&self, session_id: &str, generation: u64) -> bool {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
            .snapshots.get(session_id)
            .is_some_and(|s| s.generation == generation && !s.reasons.is_empty())
    }

    pub(crate) fn set_app_handle(&self, app: AppHandle) {
        let _ = self.app.set(app);
    }

    /// Load persisted result entries (`Completed` / `Error`) from disk and enable
    /// background persistence for subsequent mutations. Must be called outside
    /// any SidecarManager lock and before the first frontend snapshot.
    /// Existing in-memory entries (e.g. from an early Sidecar report) are never
    /// overwritten by disk entries.
    pub(crate) fn load_from_disk(&self, path: PathBuf) {
        let loaded = read_results_file(&path);
        let _ = self.persist_worker.set(PersistWorker::start(path));
        if loaded.is_empty() {
            return;
        }
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        for (id, entry) in loaded {
            state.entries.entry(id).or_insert(ActivityEntry {
                generation: 0,
                activity: entry.activity,
                updated_at_ms: entry.updated_at_ms,
            });
        }
    }

    fn emit(&self, session_id: &str, activity: Option<SessionActivity>) {
        if let Some(app) = self.app.get() {
            if let Err(error) = app.emit(
                "session:activity-changed",
                ActivityChanged {
                    session_id,
                    activity,
                },
            ) {
                crate::ulog_warn!("[session-activity] Failed to emit state change: {}", error);
            }
        }
    }

    fn enqueue_persist(&self, pending: Option<(u64, HashMap<String, PersistedResultEntry>)>) {
        if let (Some((version, snapshot)), Some(worker)) = (pending, self.persist_worker.get()) {
            worker.enqueue(version, snapshot);
        }
    }

    fn next_persist_snapshot(
        state: &mut RegistryState,
    ) -> (u64, HashMap<String, PersistedResultEntry>) {
        state.persist_version = state.persist_version.saturating_add(1);
        let snapshot = collect_persisted_snapshot(&state.entries, MAX_PERSISTED_RESULTS);
        (state.persist_version, snapshot)
    }

    pub(crate) fn record(&self, session_id: &str, generation: u64, report: ActivityReport) {
        let pending_persist = {
            let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            let previous = state.entries.get(session_id).copied();
            if previous.is_some_and(|entry| {
                entry.generation > generation
                    || (entry.activity.is_result() && report == ActivityReport::Idle)
            }) {
                return;
            }
            state.blocks.retain(|b| {
                b.session_id != session_id
                    || (b.generation == generation && report == ActivityReport::WaitingForUser)
            });
            let next = report.projection();
            match next {
                Some(activity) => {
                    state.entries.insert(
                        session_id.to_owned(),
                        ActivityEntry {
                            generation,
                            activity,
                            updated_at_ms: now_ms(),
                        },
                    );
                }
                None => {
                    state.entries.remove(session_id);
                }
            }
            let prev_activity = previous.map(|entry| entry.activity);
            // Emit in mutation order while holding the same lock as snapshot.
            if prev_activity != next {
                self.emit(session_id, next);
            }
            let prev_is_result = prev_activity.is_some_and(SessionActivity::is_result);
            let next_is_result = next.is_some_and(SessionActivity::is_result);
            if prev_is_result || next_is_result {
                Some(Self::next_persist_snapshot(&mut state))
            } else {
                None
            }
        };
        crate::sidecar::background::notify_session_activity(session_id);
        self.enqueue_persist(pending_persist);
    }

    pub(crate) fn retire(&self, session_id: &str, generation: u64) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.snapshots.get(session_id).is_some_and(|s| s.generation == generation) {
            state.snapshots.remove(session_id);
            crate::session_goal::signal_change(Some(session_id));
        }
        if state
            .entries
            .get(session_id)
            .is_some_and(|entry| entry.generation == generation && !entry.activity.is_result())
        {
            state.blocks.retain(|b| b.session_id != session_id);
            state.entries.remove(session_id);
            self.emit(session_id, None);
        }
    }

    pub(crate) fn rekey(&self, from: &str, to: &str, generation: u64) {
        let pending_persist = {
            let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if state.snapshots.get(from).is_some_and(|s| s.generation == generation) {
                state.snapshots.remove(from);
                crate::session_goal::signal_change(Some(from));
            }
            let Some(entry) = state.entries.get(from).copied() else {
                return;
            };
            if entry.generation != generation {
                return;
            }
            if entry.activity.is_result() && !from.starts_with("pending-") {
                return;
            }
            for b in &mut state.blocks {
                if b.session_id == from && b.generation == generation {
                    b.session_id = to.to_owned();
                }
            }
            state.entries.remove(from);
            self.emit(from, None);
            let previous = state.entries.insert(to.to_owned(), entry);
            if previous.map(|prev| prev.activity) != Some(entry.activity) {
                self.emit(to, Some(entry.activity));
            }
            if entry.activity.is_result() || previous.is_some_and(|prev| prev.activity.is_result())
            {
                Some(Self::next_persist_snapshot(&mut state))
            } else {
                None
            }
        };
        self.enqueue_persist(pending_persist);
    }

    pub(crate) fn acknowledge(&self, session_id: &str) {
        let pending_persist = {
            let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if state
                .entries
                .get(session_id)
                .is_some_and(|entry| entry.activity.is_result())
            {
                state.entries.remove(session_id);
                self.emit(session_id, None);
                Some(Self::next_persist_snapshot(&mut state))
            } else {
                None
            }
        };
        self.enqueue_persist(pending_persist);
    }

    /// Remove any tracked state (including persisted result states) when a
    /// session is deleted.
    pub(crate) fn remove(&self, session_id: &str) {
        let pending_persist = {
            let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(removed) = state.entries.remove(session_id) {
                self.emit(session_id, None);
                if removed.activity.is_result() {
                    Some(Self::next_persist_snapshot(&mut state))
                } else {
                    None
                }
            } else {
                None
            }
        };
        self.enqueue_persist(pending_persist);
    }

    pub(crate) fn interactive(&self) -> Vec<InteractiveBlock> {
        let state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        state
            .blocks
            .iter()
            .filter(|b| {
                state.entries.get(&b.session_id).is_some_and(|e| {
                    e.generation == b.generation && e.activity == SessionActivity::WaitingForUser
                })
            })
            .cloned()
            .collect()
    }

    pub(crate) fn set_interactive(&self, block: InteractiveBlock, open: bool) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        state.blocks.retain(|b| b != &block);
        if open
            && state.entries.get(&block.session_id).is_some_and(|e| {
                e.generation == block.generation && e.activity == SessionActivity::WaitingForUser
            })
        {
            state.blocks.push(block);
        }
        drop(state);
        if let Some(app) = self.app.get() {
            let _ = app.emit("matter:interactive", ());
        }
    }

    pub(crate) fn snapshot(&self) -> HashMap<String, SessionActivity> {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .entries
            .iter()
            .map(|(id, entry)| (id.clone(), entry.activity))
            .collect()
    }

    /// True while the session is actively running a turn or waiting on a user
    /// interaction (permission / question / plan approval).
    pub(crate) fn is_live_busy(&self, session_id: &str) -> bool {
        let state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        state.entries.get(session_id).is_some_and(|entry| {
            matches!(
                entry.activity,
                SessionActivity::Running | SessionActivity::WaitingForUser
            )
        })
    }

    #[cfg(test)]
    pub(crate) fn flush_persistence(&self) {
        if let Some(worker) = self.persist_worker.get() {
            worker.flush();
        }
    }
}

#[tauri::command]
pub(crate) fn cmd_session_activity_snapshot(
    registry: State<'_, Arc<SessionActivityRegistry>>,
) -> HashMap<String, SessionActivity> {
    registry.snapshot()
}

#[tauri::command]
pub(crate) fn cmd_acknowledge_session_result(
    registry: State<'_, Arc<SessionActivityRegistry>>,
    session_id: String,
) {
    registry.acknowledge(&session_id);
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn snapshot_rejects_late_idle_and_retired_generation() {
        let registry = SessionActivityRegistry::default();
        assert!(registry.accept_snapshot("s", 7, 3, vec![BusyReason::Background]));
        assert!(!registry.accept_snapshot("s", 7, 2, vec![]));
        assert!(registry.continuation_busy("s", 7));
        assert!(registry.accept_snapshot("s", 8, 1, vec![]));
        registry.retire("s", 7);
        assert!(!registry.accept_snapshot("s", 7, 4, vec![BusyReason::Queue]));
        assert!(!registry.continuation_busy("s", 8));
    }

    #[test]
    fn interactive_requests_are_ephemeral_and_generation_scoped() {
        let registry = SessionActivityRegistry::default();
        let block = InteractiveBlock {
            session_id: "s".into(),
            generation: 1,
            turn_id: "t".into(),
            request_id: "r".into(),
            kind: "permission".into(),
        };
        registry.record("s", 1, ActivityReport::WaitingForUser);
        registry.set_interactive(block.clone(), true);
        registry.set_interactive(block.clone(), true);
        registry.set_interactive(
            InteractiveBlock {
                kind: "ask-user-question".into(),
                ..block.clone()
            },
            true,
        );
        assert_eq!(registry.interactive().len(), 2);
        registry.set_interactive(block.clone(), false);
        assert_eq!(registry.interactive().len(), 1);
        registry.record("s", 2, ActivityReport::WaitingForUser);
        registry.set_interactive(block, true);
        assert!(registry.interactive().is_empty());
    }

    #[test]
    fn projects_run_wait_resume_and_terminal_states() {
        let registry = SessionActivityRegistry::default();
        let id = "session";
        for (report, expected) in [
            (ActivityReport::Running, Some(SessionActivity::Running)),
            (
                ActivityReport::WaitingForUser,
                Some(SessionActivity::WaitingForUser),
            ),
            (ActivityReport::Running, Some(SessionActivity::Running)),
            (ActivityReport::Complete, Some(SessionActivity::Completed)),
            (ActivityReport::Idle, Some(SessionActivity::Completed)),
            (ActivityReport::Running, Some(SessionActivity::Running)),
            (ActivityReport::Error, Some(SessionActivity::Error)),
            (ActivityReport::Idle, Some(SessionActivity::Error)),
            (ActivityReport::Running, Some(SessionActivity::Running)),
            (ActivityReport::Stopped, None),
        ] {
            registry.record(id, 1, report);
            assert_eq!(registry.snapshot().get(id).copied(), expected);
        }
    }

    #[test]
    fn retirement_clears_live_state_without_clearing_results() {
        let registry = SessionActivityRegistry::default();
        registry.record("session", 2, ActivityReport::WaitingForUser);
        registry.record("session", 1, ActivityReport::Error);
        registry.retire("session", 1);
        assert_eq!(
            registry.snapshot().get("session"),
            Some(&SessionActivity::WaitingForUser)
        );
        registry.retire("session", 2);
        assert!(registry.snapshot().is_empty());

        registry.record("session", 3, ActivityReport::Complete);
        registry.retire("session", 3);
        assert_eq!(
            registry.snapshot().get("session"),
            Some(&SessionActivity::Completed)
        );
        registry.acknowledge("session");
        assert!(registry.snapshot().is_empty());

        registry.record("session", 4, ActivityReport::Error);
        registry.retire("session", 4);
        assert_eq!(
            registry.snapshot().get("session"),
            Some(&SessionActivity::Error)
        );
        registry.acknowledge("session");
        assert!(registry.snapshot().is_empty());
    }

    #[test]
    fn pending_rekey_keeps_waiting_and_result_status_on_materialized_session() {
        let registry = SessionActivityRegistry::default();
        registry.record("pending-session", 1, ActivityReport::WaitingForUser);
        registry.rekey("pending-session", "session", 1);
        assert_eq!(
            registry.snapshot(),
            HashMap::from([("session".to_owned(), SessionActivity::WaitingForUser)])
        );

        registry.record("pending-done", 2, ActivityReport::Complete);
        registry.rekey("pending-done", "session-done", 2);
        assert_eq!(
            registry.snapshot().get("session-done"),
            Some(&SessionActivity::Completed)
        );
    }

    #[test]
    fn persists_only_results_across_restart_and_allows_new_generation_override() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("session_activity_results.json");

        let registry = SessionActivityRegistry::default();
        registry.load_from_disk(path.clone());
        registry.record("s-run", 1, ActivityReport::Running);
        registry.record("s-wait", 1, ActivityReport::WaitingForUser);
        registry.record("s-done", 5, ActivityReport::Complete);
        registry.record("s-err", 7, ActivityReport::Error);
        registry.flush_persistence();

        // Simulate app restart with a fresh registry instance.
        let restarted = SessionActivityRegistry::default();
        restarted.load_from_disk(path.clone());
        assert_eq!(
            restarted.snapshot(),
            HashMap::from([
                ("s-done".to_owned(), SessionActivity::Completed),
                ("s-err".to_owned(), SessionActivity::Error),
            ])
        );

        // Loaded entries have generation 0, so a fresh generation 1 Running overrides them.
        restarted.record("s-done", 1, ActivityReport::Running);
        assert_eq!(
            restarted.snapshot().get("s-done"),
            Some(&SessionActivity::Running)
        );
        restarted.flush_persistence();

        // After another restart, s-done (now Running) is not persisted; s-err remains.
        let third = SessionActivityRegistry::default();
        third.load_from_disk(path);
        assert_eq!(
            third.snapshot(),
            HashMap::from([("s-err".to_owned(), SessionActivity::Error)])
        );
    }

    #[test]
    fn rapid_mutations_persist_final_state_and_ack_or_remove_clears_file() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("session_activity_results.json");

        let registry = SessionActivityRegistry::default();
        registry.load_from_disk(path.clone());
        // B1: rapid consecutive transitions (completed -> acknowledge -> error) must persist final state.
        registry.record("s-rapid", 1, ActivityReport::Complete);
        registry.acknowledge("s-rapid");
        registry.record("s-rapid", 1, ActivityReport::Error);
        registry.record("s-del", 1, ActivityReport::Complete);
        registry.flush_persistence();

        let reloaded = SessionActivityRegistry::default();
        reloaded.load_from_disk(path.clone());
        assert_eq!(
            reloaded.snapshot(),
            HashMap::from([
                ("s-rapid".to_owned(), SessionActivity::Error),
                ("s-del".to_owned(), SessionActivity::Completed),
            ])
        );

        // Acknowledge s-rapid and delete s-del -> file becomes empty.
        reloaded.acknowledge("s-rapid");
        reloaded.remove("s-del");
        reloaded.flush_persistence();

        let final_registry = SessionActivityRegistry::default();
        final_registry.load_from_disk(path);
        assert!(final_registry.snapshot().is_empty());
    }

    #[test]
    fn load_from_disk_never_overwrites_earlier_in_memory_entries_and_handles_corrupt_file() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("session_activity_results.json");

        // Write a persisted Completed entry for s-race.
        let seed = SessionActivityRegistry::default();
        seed.load_from_disk(path.clone());
        seed.record("s-race", 1, ActivityReport::Complete);
        seed.record("s-disk-only", 1, ActivityReport::Error);
        seed.flush_persistence();

        // B2: if a live Running report arrives before load_from_disk, load must not overwrite it.
        let restarted = SessionActivityRegistry::default();
        restarted.record("s-race", 1, ActivityReport::Running);
        restarted.load_from_disk(path.clone());
        assert_eq!(
            restarted.snapshot(),
            HashMap::from([
                ("s-race".to_owned(), SessionActivity::Running),
                ("s-disk-only".to_owned(), SessionActivity::Error),
            ])
        );

        // Corrupt JSON file starts cleanly with empty state.
        let corrupt_path = dir.path().join("corrupt.json");
        fs::write(&corrupt_path, "{ not valid json").expect("write corrupt");
        let clean = SessionActivityRegistry::default();
        clean.load_from_disk(corrupt_path);
        assert!(clean.snapshot().is_empty());
    }

    #[test]
    fn prunes_persisted_results_to_cap_evicting_oldest_first() {
        let mut entries = HashMap::new();
        for i in 0..(MAX_PERSISTED_RESULTS + 5) {
            entries.insert(
                format!("session-{i:04}"),
                PersistedResultEntry {
                    activity: SessionActivity::Completed,
                    updated_at_ms: 1_000 + i as u64,
                },
            );
        }
        prune_result_entries(&mut entries, MAX_PERSISTED_RESULTS);
        assert_eq!(entries.len(), MAX_PERSISTED_RESULTS);
        for i in 0..5 {
            assert!(!entries.contains_key(&format!("session-{i:04}")));
        }
        assert!(entries.contains_key(&format!("session-{:04}", MAX_PERSISTED_RESULTS + 4)));
    }

    #[test]
    fn ignores_pending_session_ids_when_persisting_or_loading_results() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("session_activity_results.json");

        let registry = SessionActivityRegistry::default();
        registry.load_from_disk(path.clone());
        registry.record("pending-tab-transient", 1, ActivityReport::Complete);
        registry.record("session-real", 1, ActivityReport::Complete);
        registry.flush_persistence();

        let reloaded = SessionActivityRegistry::default();
        reloaded.load_from_disk(path.clone());
        assert_eq!(
            reloaded.snapshot(),
            HashMap::from([("session-real".to_owned(), SessionActivity::Completed)])
        );

        // Legacy persisted files containing pending-* entries are sanitized on load.
        fs::write(
            &path,
            r#"{"version":1,"entries":{"pending-tab-legacy":{"activity":"completed","updated_at_ms":100},"session-kept":{"activity":"error","updated_at_ms":200}}}"#,
        )
        .expect("write legacy results");
        let sanitized = SessionActivityRegistry::default();
        sanitized.load_from_disk(path);
        assert_eq!(
            sanitized.snapshot(),
            HashMap::from([("session-kept".to_owned(), SessionActivity::Error)])
        );
    }
}

/// Process-local only. Receipt authority is never exposed as a delegation.
#[derive(Clone, Debug)]
pub(crate) enum InboxAuthority {
    Request(DelegationProvenance),
    /// `child` answered `requests`, the message ids this session sent earlier.
    Receipt {
        team: String,
        child: String,
        requests: Vec<String>,
    },
}
impl From<DelegationProvenance> for InboxAuthority {
    fn from(grant: DelegationProvenance) -> Self {
        Self::Request(grant)
    }
}
