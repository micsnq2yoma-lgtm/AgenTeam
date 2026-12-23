use super::types::PendingActivityBinding;
use super::*;

const RECOVERY_FAST_RETRY_LIMIT: u32 = 5;
const RECOVERY_FAST_RETRY_DELAY: Duration = Duration::from_secs(15);
const RECOVERY_SLOW_RETRY_INITIAL_DELAY: Duration = Duration::from_secs(60);
const RECOVERY_SLOW_RETRY_MAX_DELAY: Duration = Duration::from_secs(5 * 60);

const DEFAULT_SIDECAR_LINGER_SECS: u64 = 240;
const DEFAULT_SIDECAR_LINGER_MAX: usize = 4;
const SIDECAR_LINGER_SECS_ENV: &str = "AGENTEAM_SIDECAR_LINGER_SECS";
const SIDECAR_LINGER_MAX_ENV: &str = "AGENTEAM_SIDECAR_LINGER_MAX";

fn configured_sidecar_linger_ttl() -> Duration {
    let secs = std::env::var(SIDECAR_LINGER_SECS_ENV)
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .unwrap_or(DEFAULT_SIDECAR_LINGER_SECS);
    Duration::from_secs(secs)
}

fn configured_sidecar_linger_capacity() -> usize {
    std::env::var(SIDECAR_LINGER_MAX_ENV)
        .ok()
        .and_then(|value| value.trim().parse::<usize>().ok())
        .unwrap_or(DEFAULT_SIDECAR_LINGER_MAX)
}

pub(super) struct LingeringSessionSidecar {
    pub(super) sidecar: SessionSidecar,
    pub(super) generation: u64,
    pub(super) entered_at: std::time::Instant,
    pub(super) expires_at: std::time::Instant,
}

#[derive(Debug, Clone)]
enum GlobalStartPhase {
    Idle,
    Starting {
        attempt_id: u64,
    },
    Ready {
        attempt_id: u64,
        port: u16,
        generation: u64,
    },
    Failed {
        attempt_id: u64,
        error: String,
    },
}

/// Lock-free (outside `SidecarManager` mutex) single-flight coordinator for
/// concurrent Global Sidecar startup requests. When a second caller arrives
/// while a candidate is already starting, it waits for the in-flight readiness
/// result instead of failing with `already starting`.
pub(crate) struct GlobalStartSingleFlight {
    state: Mutex<(u64, GlobalStartPhase)>,
    cv: Condvar,
}

pub(crate) struct GlobalStartAttemptGuard {
    single_flight: Arc<GlobalStartSingleFlight>,
    attempt_id: u64,
    settled: bool,
}

impl GlobalStartSingleFlight {
    pub(crate) fn new() -> Self {
        Self {
            state: Mutex::new((0, GlobalStartPhase::Idle)),
            cv: Condvar::new(),
        }
    }

    pub(crate) fn begin_attempt(self: &Arc<Self>) -> GlobalStartAttemptGuard {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.0 = guard.0.saturating_add(1);
        let attempt_id = guard.0;
        guard.1 = GlobalStartPhase::Starting { attempt_id };
        drop(guard);
        GlobalStartAttemptGuard {
            single_flight: Arc::clone(self),
            attempt_id,
            settled: false,
        }
    }

    pub(crate) fn wait_for_ready(&self, timeout: Duration) -> Result<(u16, u64), String> {
        let deadline = std::time::Instant::now() + timeout;
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        loop {
            match &guard.1 {
                GlobalStartPhase::Ready {
                    port, generation, ..
                } => return Ok((*port, *generation)),
                GlobalStartPhase::Failed { error, .. } => return Err(error.clone()),
                GlobalStartPhase::Idle => {
                    return Err("Global Sidecar startup is not in progress".to_string());
                }
                GlobalStartPhase::Starting { .. } => {
                    let now = std::time::Instant::now();
                    if now >= deadline {
                        return Err("Timed out waiting for Global Sidecar readiness".to_string());
                    }
                    let remaining = deadline.saturating_duration_since(now);
                    let (next_guard, wait_res) = self
                        .cv
                        .wait_timeout(guard, remaining)
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    guard = next_guard;
                    if wait_res.timed_out() && matches!(guard.1, GlobalStartPhase::Starting { .. })
                    {
                        return Err("Timed out waiting for Global Sidecar readiness".to_string());
                    }
                }
            }
        }
    }

    fn settle_ready(&self, attempt_id: u64, port: u16, generation: u64) {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if matches!(guard.1, GlobalStartPhase::Starting { attempt_id: cur } if cur == attempt_id) {
            guard.1 = GlobalStartPhase::Ready {
                attempt_id,
                port,
                generation,
            };
            self.cv.notify_all();
        }
    }

    fn settle_failed(&self, attempt_id: u64, error: String) {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if matches!(guard.1, GlobalStartPhase::Starting { attempt_id: cur } if cur == attempt_id) {
            guard.1 = GlobalStartPhase::Failed { attempt_id, error };
            self.cv.notify_all();
        }
    }
}

impl GlobalStartAttemptGuard {
    pub(crate) fn finish_ready(mut self, port: u16, generation: u64) {
        self.settled = true;
        self.single_flight
            .settle_ready(self.attempt_id, port, generation);
    }

    pub(crate) fn finish_failed(mut self, error: String) {
        self.settled = true;
        self.single_flight.settle_failed(self.attempt_id, error);
    }
}

impl Drop for GlobalStartAttemptGuard {
    fn drop(&mut self) {
        if !self.settled {
            self.single_flight.settle_failed(
                self.attempt_id,
                "Global Sidecar startup canceled".to_string(),
            );
        }
    }
}

pub(crate) fn format_stop_all_summary(
    active: usize,
    recovering: usize,
    lingering: usize,
    global: usize,
) -> String {
    format!(
        "Stopping all instances (active: {}, recovering: {}, lingering: {}, global: {})",
        active, recovering, lingering, global
    )
}

pub(super) enum LingeringClaimOutcome {
    Claimed {
        port: u16,
        generation: u64,
        runtime: String,
        runtime_source: Option<String>,
    },
    Rejected(SessionSidecar),
    Miss,
}

/// Manager-owned recovery authority for one logical Session.
///
/// The retained Sidecar remains the sole owner-token source while candidate
/// processes come and go. `epoch` identifies the logical recovery job;
/// `candidate_generation` identifies only the current process attempt and may
/// change many times without settling that job.
pub(super) struct RecoveringSessionSidecar {
    sidecar: SessionSidecar,
    pub(super) epoch: u64,
    pub(super) dead_generation: u64,
    pub(super) candidate_generation: Option<u64>,
    pub(super) failed_attempts: u32,
    pub(super) next_retry_at: std::time::Instant,
}

impl std::ops::Deref for RecoveringSessionSidecar {
    type Target = SessionSidecar;

    fn deref(&self) -> &Self::Target {
        &self.sidecar
    }
}

impl std::ops::DerefMut for RecoveringSessionSidecar {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.sidecar
    }
}

#[derive(Debug, Clone)]
pub(super) struct RecoveryRestartIdentity {
    pub(super) epoch: u64,
    pub(super) dead_generation: u64,
    pub(super) attempt: u32,
    pub(super) prior_candidate_generation: Option<u64>,
    pub(super) owner: SidecarOwner,
    pub(super) workspace_path: PathBuf,
    pub(super) runtime: Option<String>,
    pub(super) runtime_source: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct RecoveryFailure {
    pub(super) epoch: u64,
    pub(super) dead_generation: u64,
    pub(super) candidate_generation: Option<u64>,
    pub(super) failed_attempts: u32,
    pub(super) retry_after: Duration,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct ReadySidecarCommit {
    pub(super) port: u16,
    pub(super) generation: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct BackgroundPollBinding {
    pub(super) port: u16,
    pub(super) generation: u64,
}

/// Exact process identity selected for one renderer SSE transport attempt.
/// The logical Session ID comes from manager ownership resolution rather than
/// the caller's potentially stale hint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FrontendSidecarBinding {
    management_id: String,
    port: u16,
    generation: u64,
}

/// Server-authoritative identity for one exact live Session Sidecar process.
/// The requesting process may prove its immutable birth identity, but it may
/// not choose a different logical Session or filesystem root.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SessionProcessSource {
    pub(crate) product_session_id: String,
    pub(crate) workspace_path: PathBuf,
    /// Some Tab or Companion holds the Sidecar (others may hold it too).
    #[cfg(test)]
    pub(crate) interactive: bool,
    /// Only desktop surfaces hold the Sidecar: see [`owners_are_attended_desktop`].
    pub(crate) attended_desktop: bool,
    /// Only a transient `BackgroundCompletion` (with optional desktop surfaces)
    /// and ZERO unattended (`Task`/`Goal`/`Agent`) owners hold the Sidecar:
    /// see [`owners_are_background_desktop_completion`].
    pub(crate) background_desktop_completion: bool,
    /// Authoritative origin of the currently executing turn, reported by the
    /// host Sidecar over the activity-token channel (`None` when idle or unreported).
    pub(crate) active_turn_origin: Option<crate::session_activity::TurnOriginKind>,
    /// Server-authoritative 1-hop same-team delegation provenance attached by
    /// Rust during inbox delivery (`None` unless this turn is an admitted 1-hop delegation).
    pub(crate) active_delegation: Option<crate::session_activity::DelegationProvenance>,
    /// True only when this live Sidecar is executing the Builtin runtime
    /// (capable of enforcing strict unattended tool-surface narrowing).
    pub(crate) is_builtin_runtime: bool,
    /// Authoritative scheduled Task ID owning the currently executing
    /// `Automation` turn (`None` unless exactly one `SidecarOwner::Task` and no
    /// `SidecarOwner::Goal` holds this Sidecar during an `Automation` turn).
    pub(crate) active_task_id: Option<String>,
    /// Execution turn ID reported over the activity-token channel (`None` when idle).
    pub(crate) active_turn_id: Option<String>,
}

impl SessionProcessSource {
    /// True when an authoritative `TurnOriginKind::Desktop` turn is attended by
    /// desktop-only owners OR is finishing as a headless
    /// desktop `BackgroundCompletion` with zero unattended (`Task`/`Goal`/`Agent`)
    /// owners sharing the process.
    pub(crate) fn is_desktop_turn_attended(&self) -> bool {
        self.attended_desktop || self.background_desktop_completion
    }
}

/// True when a Sidecar is held by a transient `BackgroundCompletion` owner
/// (optionally alongside desktop surfaces) and zero unattended (`Task`, `Goal`,
/// or `Agent`) owners. Used alongside authoritative `TurnOriginKind::Desktop`
/// so an in-flight desktop turn that detached its Tab to finish headlessly can
/// still complete mail reads and 1-hop same-team delegations without weakening
/// isolation against shared Task/Goal/Agent processes.
pub(crate) fn owners_are_background_desktop_completion<'a>(
    owners: impl IntoIterator<Item = &'a SidecarOwner>,
) -> bool {
    let mut has_bg = false;
    for owner in owners {
        match owner {
            SidecarOwner::BackgroundCompletion(_) => has_bg = true,
            SidecarOwner::Tab(_) | SidecarOwner::Companion(_) => {}
            SidecarOwner::Task(_) | SidecarOwner::Goal(_) | SidecarOwner::Agent(_) => return false,
        }
    }
    has_bg
}

/// True when every owner of a Sidecar is a desktop surface the user is looking
/// at (a Tab or the Companion), plus the transient completion owner that only
/// lets such a turn finish. Any IM/Agent, Task or Goal owner makes the process
/// shared with unattended work, so capabilities that read private data (mail)
/// refuse it even when a Tab also holds it. Commands run by a subagent inside
/// an attended Session share its process and cannot be told apart here.
pub(crate) fn owners_are_attended_desktop<'a>(
    owners: impl IntoIterator<Item = &'a SidecarOwner>,
) -> bool {
    let mut has_surface = false;
    for owner in owners {
        match owner {
            SidecarOwner::Tab(_) | SidecarOwner::Companion(_) => has_surface = true,
            SidecarOwner::BackgroundCompletion(_) => {}
            SidecarOwner::Task(_) | SidecarOwner::Goal(_) | SidecarOwner::Agent(_) => return false,
        }
    }
    has_surface
}

impl FrontendSidecarBinding {
    pub(crate) fn base_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    #[cfg(test)]
    pub(crate) fn detached_test_value() -> Self {
        Self {
            management_id: "detached-test-session".to_string(),
            port: 1,
            generation: 1,
        }
    }
}

/// An admitted control request for one exact process generation. Holding this
/// value keeps replacement from terminating that process until the response
/// body has been consumed.
pub(crate) struct SidecarHttpDispatch {
    base_url: String,
    generation: u64,
    _lease: DispatchLease,
}

impl SidecarHttpDispatch {
    pub(crate) fn generation(&self) -> u64 {
        self.generation
    }

    pub(crate) fn url_for_path(&self, path: &str) -> Result<String, String> {
        if !path.starts_with('/') || path.starts_with("//") {
            return Err(format!(
                "Sidecar request path must start with one '/': {path}"
            ));
        }
        Ok(format!("{}{}", self.base_url, path))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum BackgroundPollTarget {
    Current(BackgroundPollBinding),
    Recovering,
    Gone,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum BackgroundOwnerAttach {
    Attached(BackgroundPollBinding),
    Recovering,
    AlreadyOwned,
    Stale,
}

pub(super) enum BackgroundOwnerRelease {
    Released {
        sidecar_stopped: bool,
        completion_claim: Option<SessionCompletionClaim>,
        drain: Option<SessionGenerationDrain>,
    },
    Stale,
    Gone,
}

#[must_use = "a last-owner drain must be completed outside SidecarManager"]
pub(crate) struct SessionOwnerRelease {
    pub(super) removed: bool,
    pub(super) stopped: bool,
    pub(super) drain: Option<SessionGenerationDrain>,
}

/// Result of attempting to hibernate an idle background Tab's Session Sidecar.
pub(crate) enum IdleTabHibernateAttempt {
    /// Tab was the sole live owner and the Session was idle; admission is now
    /// closed and the caller must drain and retire outside the manager mutex.
    Hibernate(SessionOwnerRelease),
    /// No live or recovering Sidecar exists for the Session (idempotent).
    AlreadyStopped,
    /// Refused because a safety invariant was not met.
    Refused(&'static str),
}

impl SessionOwnerRelease {
    #[cfg(test)]
    pub(crate) fn summary(&self) -> (bool, bool) {
        (self.removed, self.stopped)
    }
}

/// Process-local standing demand for the canonical Global Sidecar.
///
/// This is deliberately independent from `instances`: a failed process
/// candidate may disappear while the application still requires the Global
/// service to be restored.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(super) enum GlobalSidecarIntent {
    #[default]
    Stopped,
    DesiredRunning,
}

/// Atomic manager snapshot consumed by the single Global health monitor.
/// `DesiredMissing` is recoverable work, not an idle/never-started state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum GlobalMonitorSnapshot {
    Stopped,
    DesiredMissing,
    BirthPending {
        port: u16,
        generation: u64,
    },
    Present {
        port: u16,
        generation: u64,
        process_alive: bool,
        created_at: std::time::Instant,
    },
}

/// Multi-instance Sidecar Manager
/// Manages multiple Sidecar processes with Session singleton support
///
/// Architecture (v0.1.11 - Session-Centric):
/// - Sessions own Sidecars (1:1 relationship between Session and Sidecar)
/// - Multiple owners (Tabs, Tasks, Goals, Agents, background completion) can
///   share a Session's Sidecar
/// - Sidecar only stops when all owners release
///
/// Legacy support (v0.1.10):
/// - instances: per-Tab Sidecar instances (for backward compatibility)
pub struct SidecarManager {
    pub(crate) session_activity: Arc<crate::session_activity::SessionActivityRegistry>,
    // ===== New Session-Centric Storage (v0.1.11) =====
    /// Session ID -> SessionSidecar (primary storage for Session-centric model)
    pub(super) sidecars: HashMap<String, SessionSidecar>,
    /// Dead process objects retained while the health monitor starts their
    /// replacement. Keeping the object manager-owned lets ordinary release
    /// calls mutate the same owner set during the restart wait.
    pub(super) recovering_sidecars: HashMap<String, RecoveringSessionSidecar>,
    /// Bounded same-identity warm pool for healthy Session Sidecars whose last
    /// owner just released. Entries may ONLY be claimed back by the exact same
    /// `session_id` + `workspace_path` + compatible runtime before `expires_at`.
    pub(super) lingering_sidecars: HashMap<String, LingeringSessionSidecar>,
    linger_ttl: Duration,
    linger_capacity: usize,

    // ===== Legacy Storage (kept for backward compatibility) =====
    /// Tab ID -> Sidecar Instance (legacy, used for Global Sidecar)
    pub(super) instances: HashMap<String, SidecarInstance>,
    /// Standing lifecycle demand for the canonical Global Sidecar. Candidate
    /// insertion/removal must not mutate this authority.
    global_sidecar_intent: GlobalSidecarIntent,
    /// Shared single-flight readiness coordinator for concurrent Global starts.
    global_start_single_flight: Arc<GlobalStartSingleFlight>,
    /// Port counter for allocation (starts from BASE_PORT)
    pub(super) port_counter: Arc<AtomicU16>,
    /// Session ID -> generation counter. The generation is the unique instance
    /// ID of the *current* sidecar bound to that session_id, drawn from the
    /// process-global `instance_counter` below. Used both for lock-gap HTTP
    /// health-check race detection AND for IM event-consumer cancellation
    /// matching (consumer entries store the generation they were spawned
    /// against; broadcast stop events carry the generation; matching is
    /// reuse-safe because the global counter never produces the same value
    /// twice).
    pub(super) sidecar_generations: HashMap<String, u64>,
    /// Process-global monotonic counter for sidecar instance IDs. Every
    /// `insert_sidecar` draws a fresh value via `fetch_add`. Crucially, this
    /// is **never** reset — even when `sidecar_generations.clear()` runs in
    /// `stop_all` or `clear_generation` removes one entry, the counter
    /// keeps climbing. Without this, a session_id reused after idle release
    /// (IM idle collector preserves session_id by design) would get
    /// generation=1 again and a stale stop event for the previous instance
    /// would falsely match. With this, IDs are unique for the lifetime of
    /// the process and reuse is impossible.
    pub(super) instance_counter: AtomicU64,
    /// Process-global monotonic identifier for logical recovery jobs. Unlike a
    /// process generation, an epoch survives reserve/spawn/readiness failures.
    pub(super) recovery_counter: AtomicU64,
    /// Broadcast sender — emits `(session_id, generation)` whenever a
    /// SessionSidecar is removed (last owner released, runtime drift kill,
    /// explicit stop, app shutdown). The generation is critical: a remove +
    /// recreate under the same `session_id` (e.g. IM idle collector preserves
    /// session_id, next message rebuilds sidecar) bumps generation, so a
    /// stale stop event from the previous instance no longer matches the
    /// fresh consumer entry. Used by IM ImEventConsumer registry to cancel
    /// its long-poll loop in lockstep with sidecar lifecycle, instead of
    /// letting orphan consumers hammer a dead port until the 60s idle
    /// collector or app shutdown notices.
    /// Channel capacity 64 — one event per sidecar removal; multi-IM setups
    /// have at most a few simultaneous removals during shutdown bursts; on
    /// `Lagged` subscribers do a full reconciliation sweep against
    /// `live_sidecar_set()`.
    pub(super) stop_events: tokio::sync::broadcast::Sender<(String, u64)>,
    /// Broadcast sender — fires `(session_id, generation)` only when a removal
    /// is *terminal* (no owners remained at the moment of removal). This is the
    /// signal the renderer needs: distinguishes "voluntary release / shutdown /
    /// terminal failure" (Tab binding now dangling, must be cleared) from
    /// "crash with owners still attached" (health monitor will auto-restart on
    /// the next 15-s cycle, Tab binding stays valid).
    ///
    /// Why a *second* channel and not a flag on `stop_events`: existing IM
    /// consumers want every stop regardless of recoverability, and changing
    /// the payload shape would ripple through the lock-gap reconciliation
    /// code. A dedicated channel keeps both concerns orthogonal.
    /// Capacity 64 mirrors `stop_events` — same burst envelope, same lag
    /// recovery story (subscribers reconcile against `live_sidecar_set()`).
    pub(super) terminal_events: tokio::sync::broadcast::Sender<(String, u64)>,
    /// Detached external CLI process group IDs (`-cli_pgid` on POSIX) reported
    /// by active SessionSidecars, each paired with the process start identity
    /// captured at registration so egress retirement never kills a recycled PID.
    pub(super) external_cli_pgids:
        HashMap<String, std::collections::BTreeMap<i32, Option<String>>>,
}

impl SidecarManager {
    pub fn new() -> Self {
        // Drop the initial receiver immediately — subscribers grab their own via
        // `subscribe_stop_events()`. broadcast::Sender keeps working even with
        // zero receivers (send returns Err which we discard at call sites).
        let (stop_events, _drop_initial_rx) = tokio::sync::broadcast::channel(64);
        let (terminal_events, _drop_terminal_rx) = tokio::sync::broadcast::channel(64);
        Self {
            session_activity: Arc::new(crate::session_activity::SessionActivityRegistry::default()),
            sidecars: HashMap::new(),
            recovering_sidecars: HashMap::new(),
            lingering_sidecars: HashMap::new(),
            linger_ttl: configured_sidecar_linger_ttl(),
            linger_capacity: configured_sidecar_linger_capacity(),
            instances: HashMap::new(),
            global_sidecar_intent: GlobalSidecarIntent::Stopped,
            global_start_single_flight: Arc::new(GlobalStartSingleFlight::new()),
            port_counter: Arc::new(AtomicU16::new(effective_base_port())),
            sidecar_generations: HashMap::new(),
            // Start at 1 so callers using `0` as an "unknown / not present"
            // placeholder (see IM `sidecar_generation_initial.unwrap_or(0)`)
            // never collide with a real allocated generation.
            instance_counter: AtomicU64::new(1),
            recovery_counter: AtomicU64::new(1),
            stop_events,
            terminal_events,
            external_cli_pgids: HashMap::new(),
        }
    }

    /// Record a detached external CLI child process group ID for `session_id`
    /// so egress retirement can SIGKILL `-pgid` directly on Unix/macOS.
    pub(crate) fn register_external_cli_pgid(&mut self, session_id: &str, pgid: i32) {
        if pgid <= 0 {
            return;
        }
        let identity = crate::process_cmd::detached_process_identity(pgid);
        self.external_cli_pgids
            .entry(session_id.to_string())
            .or_default()
            .insert(pgid, identity);
    }

    /// Remove a previously registered detached external CLI process group ID.
    pub(crate) fn unregister_external_cli_pgid(&mut self, session_id: &str, pgid: i32) {
        if let Some(set) = self.external_cli_pgids.get_mut(session_id) {
            set.remove(&pgid);
            if set.is_empty() {
                self.external_cli_pgids.remove(session_id);
            }
        }
    }

    /// Subscribe to sidecar-stop events. The returned receiver yields
    /// `(session_id, generation)` of each removed SessionSidecar so the
    /// subscriber can clean up any per-session state it owns (e.g. IM
    /// ImEventConsumer registry). Generation distinguishes a fresh sidecar
    /// from a previous one bound to the same session_id.
    pub fn subscribe_stop_events(&self) -> tokio::sync::broadcast::Receiver<(String, u64)> {
        self.stop_events.subscribe()
    }

    /// Subscribe to *terminal* sidecar removal events — emitted only when the
    /// removed sidecar had no remaining owners (so the health monitor will not
    /// attempt auto-restart and any frontend Tab binding to this session is
    /// definitively dangling). Used by the lib.rs forwarder to drive the
    /// `session:sidecar-terminal` Tauri event so the renderer can reset stale
    /// Tab.sessionId bindings.
    pub fn subscribe_terminal_events(&self) -> tokio::sync::broadcast::Receiver<(String, u64)> {
        self.terminal_events.subscribe()
    }

    /// Update the observed active runtime and source of a live SessionSidecar
    /// in place without disturbing its port, generation, dispatch gate, or owners.
    /// Returns `true` when the Sidecar exists and its observed runtime changed.
    #[allow(dead_code)]
    pub(crate) fn update_session_active_runtime(
        &mut self,
        session_id: &str,
        runtime: Option<&str>,
        runtime_source: Option<&str>,
    ) -> bool {
        self.sidecars
            .get_mut(session_id)
            .is_some_and(|sidecar| sidecar.update_active_runtime(runtime, runtime_source))
    }

    /// Snapshot of currently-live `(session_id, generation)` pairs. Subscribers
    /// use this to recover from broadcast `Lagged` (skipped events) by
    /// reconciling: any consumer entry whose `(session_id, generation)` is
    /// *not* in this set was either stopped during the lag window or was
    /// never installed against a live sidecar — either way, cancel it.
    pub fn live_sidecar_set(&self) -> HashSet<(String, u64)> {
        self.sidecars
            .keys()
            .map(|sid| {
                let gen = self.sidecar_generations.get(sid).copied().unwrap_or(0);
                (sid.clone(), gen)
            })
            .collect()
    }

    /// Public read of the generation (= unique instance ID) for a session,
    /// or `None` if no sidecar is currently bound to that session_id.
    /// Returning `Option` (not 0) makes "never existed" explicit at call sites.
    pub fn generation_for(&self, session_id: &str) -> Option<u64> {
        if self.sidecars.contains_key(session_id) {
            self.sidecar_generations.get(session_id).copied()
        } else {
            None
        }
    }

    /// True if a sidecar with this `(session_id, generation)` is currently
    /// in `sidecars` AND its recorded generation matches. Stronger predicate
    /// than `generation_for` alone: catches the case where the manager has a
    /// stale generation entry but the sidecar HashMap entry is gone.
    /// Used by IM `ensure_im_consumer` final-check.
    pub fn is_live(&self, session_id: &str, generation: u64) -> bool {
        self.sidecars.contains_key(session_id)
            && self.sidecar_generations.get(session_id).copied() == Some(generation)
    }

    /// Validate the process identity injected into either a Session Sidecar or
    /// the canonical Global Sidecar. Both process types consume the management
    /// API, while only Session Sidecars live in `sidecars`.
    pub fn is_live_process(&self, sidecar_id: &str, generation: u64) -> bool {
        let session_process_is_live = self.sidecars.iter().any(|(session_id, sidecar)| {
            sidecar.management_id == sidecar_id
                && self.sidecar_generations.get(session_id).copied() == Some(generation)
        });
        let global_process_is_live = self
            .instances
            .get(sidecar_id)
            .is_some_and(|instance| instance.generation == generation);

        session_process_is_live || global_process_is_live
    }

    pub(crate) fn matter_session_source(
        &self,
        session: &str,
        generation: u64,
    ) -> Option<SessionProcessSource> {
        let id = &self.sidecars.get(session)?.management_id;
        self.resolve_session_process_source(id, generation)
            .filter(|s| s.product_session_id == session)
    }

    /// Resolve the logical Session and workspace owned by one exact live
    /// Session Sidecar process generation. This follows pending -> real Session
    /// rekeys because `management_id` is immutable while `session_id` is the
    /// manager-owned current identity.
    pub(crate) fn resolve_session_process_source(
        &self,
        management_id: &str,
        generation: u64,
    ) -> Option<SessionProcessSource> {
        self.sidecars
            .iter()
            .find(|(session_id, sidecar)| {
                sidecar.management_id == management_id
                    && self.sidecar_generations.get(*session_id).copied() == Some(generation)
            })
            .map(|(_, sidecar)| SessionProcessSource {
                product_session_id: sidecar.session_id.clone(),
                workspace_path: std::fs::canonicalize(&sidecar.workspace_path)
                    .unwrap_or_else(|_| sidecar.workspace_path.clone()),
                #[cfg(test)]
                interactive: sidecar.owners.iter().any(|owner| {
                    matches!(owner, SidecarOwner::Tab(_) | SidecarOwner::Companion(_))
                }),
                attended_desktop: owners_are_attended_desktop(&sidecar.owners),
                background_desktop_completion: owners_are_background_desktop_completion(
                    &sidecar.owners,
                ),
                active_turn_origin: sidecar.activity_binding.active_turn_origin,
                active_delegation: if sidecar.activity_binding.active_turn_origin
                    == Some(crate::session_activity::TurnOriginKind::SessionInbox)
                {
                    sidecar
                        .activity_binding
                        .active_turn_id
                        .as_deref()
                        .and_then(|turn_id| {
                            match sidecar.activity_binding.pending_delegations.get(turn_id)? {
                                crate::session_activity::InboxAuthority::Request(grant) => Some(grant),
                                crate::session_activity::InboxAuthority::Receipt { .. } => None,
                            }
                        })
                        .cloned()
                } else {
                    None
                },
                is_builtin_runtime: sidecar
                    .runtime
                    .as_deref()
                    .is_none_or(|rt| rt.is_empty() || rt == "builtin"),
                active_task_id: if sidecar.activity_binding.active_turn_origin
                    == Some(crate::session_activity::TurnOriginKind::Automation)
                    && !sidecar
                        .owners
                        .iter()
                        .any(|owner| matches!(owner, SidecarOwner::Goal(_)))
                {
                    let mut task_owners = sidecar.owners.iter().filter_map(|owner| match owner {
                        SidecarOwner::Task(id) => Some(id.clone()),
                        _ => None,
                    });
                    let first = task_owners.next();
                    if task_owners.next().is_some() {
                        None
                    } else {
                        first
                    }
                } else {
                    None
                },
                active_turn_id: sidecar.activity_binding.active_turn_id.clone(),
            })
    }

    pub(crate) fn active_receipt_team(&self, session: &str, generation: u64) -> Option<&str> {
        match self.active_receipt(session, generation, None)? {
            crate::session_activity::InboxAuthority::Receipt { team, .. } => Some(team),
            crate::session_activity::InboxAuthority::Request(_) => None,
        }
    }

    /// The authority the running receipt turn was delivered with.
    pub(crate) fn active_receipt(
        &self,
        session: &str,
        generation: u64,
        expected_turn: Option<&str>,
    ) -> Option<&crate::session_activity::InboxAuthority> {
        if !self.is_live(session, generation) { return None; }
        let binding = &self.sidecars.get(session)?.activity_binding;
        if binding.active_turn_origin != Some(crate::session_activity::TurnOriginKind::SessionInbox) {
            return None;
        }
        let turn = binding.active_turn_id.as_deref()?;
        if expected_turn.is_some_and(|id| id != turn) { return None; }
        binding.pending_delegations.get(turn)
    }

    /// Bind Rust-authoritative delegation provenance to one exact inbox
    /// message / turn ID on a live Session Sidecar generation. Never activates
    /// on any other currently-running turn.
    pub(crate) fn register_session_delegation(
        &mut self,
        session_id: &str,
        generation: u64,
        turn_id: String,
        delegation: impl Into<crate::session_activity::InboxAuthority>,
    ) -> bool {
        const MAX_PENDING_DELEGATIONS: usize = 64;
        if turn_id.trim().is_empty() || !self.is_live(session_id, generation) {
            return false;
        }
        let Some(sidecar) = self.sidecars.get_mut(session_id) else {
            return false;
        };
        let map = &mut sidecar.activity_binding.pending_delegations;
        if !map.contains_key(&turn_id) && map.len() >= MAX_PENDING_DELEGATIONS {
            return false;
        }
        map.insert(turn_id, delegation.into());
        true
    }

    /// Remove delegation provenance bound to one exact inbox message / turn ID.
    pub(crate) fn remove_session_delegation(
        &mut self,
        session_id: &str,
        generation: u64,
        turn_id: &str,
    ) -> bool {
        if !self.is_live(session_id, generation) {
            return false;
        }
        let Some(sidecar) = self.sidecars.get_mut(session_id) else {
            return false;
        };
        sidecar
            .activity_binding
            .pending_delegations
            .remove(turn_id)
            .is_some()
    }

    /// The token is minted at spawn for this process only. Resolve both the
    /// current Product Session and generation from the manager under one lock.
    #[cfg(test)]
    pub(crate) fn report_session_activity(
        &mut self,
        token: &uuid::Uuid,
        report: crate::session_activity::ActivityReport,
    ) -> bool {
        self.report_session_activity_with_origin(token, report, None)
    }

    /// Record a host-reported Session activity transition along with the
    /// authoritative origin of the currently executing turn.
    #[cfg(test)]
    pub(crate) fn report_session_activity_with_origin(
        &mut self,
        token: &uuid::Uuid,
        report: crate::session_activity::ActivityReport,
        turn_origin: Option<crate::session_activity::TurnOriginKind>,
    ) -> bool {
        self.report_session_activity_with_context(token, report, turn_origin, None)
    }

    /// Record a host-reported Session activity transition along with the
    /// authoritative origin and execution turn ID of the currently executing turn.
    pub(crate) fn report_session_activity_with_context(
        &mut self,
        token: &uuid::Uuid,
        report: crate::session_activity::ActivityReport,
        turn_origin: Option<crate::session_activity::TurnOriginKind>,
        turn_id: Option<&str>,
    ) -> bool {
        use crate::session_activity::ActivityReport;
        let is_active_turn =
            matches!(report, ActivityReport::Running | ActivityReport::WaitingForUser);
        let normalized_turn_id = turn_id.map(str::trim).filter(|id| !id.is_empty());
        let matches = |other: &uuid::Uuid| {
            crate::external_cli::constant_time_eq(other.as_bytes(), token.as_bytes())
        };
        for (id, sidecar) in &mut self.sidecars {
            if !sidecar.dispatch_gate.is_accepting() {
                continue;
            }
            let binding = &mut sidecar.activity_binding;
            if matches(&binding.token) {
                if let Some(&generation) = self.sidecar_generations.get(id) {
                    if is_active_turn {
                        if let Some(new_id) = normalized_turn_id {
                            if let Some(old_id) = binding.active_turn_id.as_deref() {
                                if old_id != new_id {
                                    let old_owned = old_id.to_owned();
                                    binding.pending_delegations.remove(&old_owned);
                                }
                            }
                            binding.active_turn_id = Some(new_id.to_owned());
                        }
                        if let Some(origin) = turn_origin {
                            binding.active_turn_origin = Some(origin);
                            if origin != crate::session_activity::TurnOriginKind::SessionInbox {
                                if let Some(active_id) = binding.active_turn_id.as_deref() {
                                    let active_owned = active_id.to_owned();
                                    binding.pending_delegations.remove(&active_owned);
                                }
                            }
                        }
                    } else {
                        if let Some(ended_id) = normalized_turn_id {
                            binding.pending_delegations.remove(ended_id);
                        }
                        if let Some(active_id) = binding.active_turn_id.take() {
                            binding.pending_delegations.remove(&active_id);
                        }
                        binding.active_turn_origin = None;
                    }
                    self.session_activity.record(id, generation, report);
                    return true;
                }
                return false;
            }
            if let Some(next) = binding.replacement.as_mut().filter(|next| matches(&next.token)) {
                // Node can observe target activity after its mutation succeeds
                // while Rust is still committing the product/channel binding.
                if is_active_turn {
                    if let Some(new_id) = normalized_turn_id {
                        if let Some(old_id) = next.active_turn_id.as_deref() {
                            if old_id != new_id {
                                let old_owned = old_id.to_owned();
                                next.pending_delegations.remove(&old_owned);
                            }
                        }
                        next.active_turn_id = Some(new_id.to_owned());
                    }
                    if let Some(origin) = turn_origin {
                        next.active_turn_origin = Some(origin);
                        if origin != crate::session_activity::TurnOriginKind::SessionInbox {
                            if let Some(active_id) = next.active_turn_id.as_deref() {
                                let active_owned = active_id.to_owned();
                                next.pending_delegations.remove(&active_owned);
                            }
                        }
                    }
                } else {
                    if let Some(ended_id) = normalized_turn_id {
                        next.pending_delegations.remove(ended_id);
                    }
                    if let Some(active_id) = next.active_turn_id.take() {
                        next.pending_delegations.remove(&active_id);
                    }
                    next.active_turn_origin = None;
                }
                if !matches!(
                    next.report,
                    Some(
                        ActivityReport::Error
                            | ActivityReport::Complete
                    )
                ) || report != ActivityReport::Idle
                {
                    next.report = Some(report);
                }
                return true;
            }
        }
        false
    }

    /// Resolve the Product Session a Session activity credential currently
    /// speaks for: the bound Session for the current token, or the rebind
    /// target for a pending replacement token. Used by reporters (usage
    /// ledger) that must not let a payload choose its Session identity.
    pub(crate) fn session_for_activity_token(&self, token: &uuid::Uuid) -> Option<String> {
        let matches = |other: &uuid::Uuid| {
            crate::external_cli::constant_time_eq(other.as_bytes(), token.as_bytes())
        };
        for (id, sidecar) in &self.sidecars {
            if !sidecar.dispatch_gate.is_accepting() {
                continue;
            }
            let binding = &sidecar.activity_binding;
            if matches(&binding.token) {
                return self.sidecar_generations.contains_key(id).then(|| id.clone());
            }
            if let Some(next) = binding.replacement.as_ref().filter(|next| matches(&next.token)) {
                return Some(next.target.clone());
            }
        }
        None
    }

    pub(super) fn reserve_activity_rebind(
        &mut self,
        source: &str,
        target: &str,
        generation: u64,
    ) -> Option<(uuid::Uuid, uuid::Uuid)> {
        if source == target || !self.is_live(source, generation) {
            return None;
        }
        let binding = &mut self.sidecars.get_mut(source)?.activity_binding;
        if binding.replacement.is_some() {
            return None;
        }
        let token = uuid::Uuid::new_v4();
        binding.replacement = Some(PendingActivityBinding {
            target: target.to_owned(),
            token,
            report: None,
            active_turn_origin: None,
            active_turn_id: None,
            pending_delegations: HashMap::new(),
        });
        Some((binding.token, token))
    }

    pub(super) fn cancel_activity_rebind(
        &mut self,
        source: &str,
        generation: u64,
        token: uuid::Uuid,
    ) {
        if !self.is_live(source, generation) {
            return;
        }
        if let Some(sidecar) = self.sidecars.get_mut(source) {
            let _ = sidecar
                .activity_binding
                .replacement
                .take_if(|pending| pending.token == token);
        }
    }

    pub(super) fn commit_desktop_runtime_rebind(
        &mut self,
        source: &str,
        target: &str,
        tab_id: &str,
        channel_key: Option<&str>,
        generation: u64,
    ) -> bool {
        let admissible = match channel_key {
            Some(key) => self.surface_session_migration_is_admissible(source, tab_id, key),
            None => self.desktop_session_migration_is_admissible(source, tab_id),
        };
        if !admissible || !self.is_live(source, generation) {
            return false;
        }
        let pending = self.sidecars.get_mut(source).and_then(|sidecar| {
            sidecar.activity_binding.replacement.take_if(|binding| binding.target == target)
        });
        let Some(pending) = pending else {
            return false;
        };
        self.upgrade_session_id_unchecked(source, target, Some(pending))
    }

    pub(crate) fn resolve_browser_capability_source(
        &self,
        management_id: &str,
        generation: u64,
    ) -> Option<SessionProcessSource> {
        self.resolve_session_process_source(management_id, generation)
    }

    /// Validate a future Runtime identity for Browser capability projection.
    /// This deliberately does not rekey the Sidecar: only the renderer-owned
    /// materialization transaction may commit pending -> real Session state.
    pub(crate) fn validate_browser_product_session_projection(
        &self,
        management_id: &str,
        generation: u64,
        product_session_id: &str,
    ) -> Option<String> {
        let current = self.sidecars.iter().find_map(|(session_id, sidecar)| {
            (sidecar.management_id == management_id
                && self.sidecar_generations.get(session_id).copied() == Some(generation))
            .then(|| session_id.clone())
        })?;
        if current == product_session_id {
            return Some(current);
        }
        if !current.starts_with("pending-")
            || self.sidecars.contains_key(product_session_id)
            || self.recovering_sidecars.contains_key(product_session_id)
        {
            return None;
        }
        Some(current)
    }

    /// Resolve the current ready Global Sidecar execution Host. Browser MCP
    /// capabilities bind to this exact `(port, generation)` pair so a crash,
    /// restart, or port reuse invalidates every credential from the retired
    /// Host before it can create a BrowserContext.
    pub fn global_process_binding(&mut self) -> Option<(u16, u64)> {
        let instance = self.instances.get_mut(GLOBAL_SIDECAR_ID)?;
        if !instance.healthy || !instance.is_process_alive() {
            return None;
        }
        Some((instance.port, instance.generation))
    }

    /// Allocate the next instance ID and stash it as this session's current
    /// generation. The ID comes from the process-global atomic counter, so
    /// it is unique for the whole process lifetime — repeated sidecars under
    /// the same session_id (e.g. IM idle release + rebuild) get distinct
    /// generations, which is what makes IM event-consumer reuse race-free.
    pub(super) fn next_generation(&mut self, session_id: &str) -> u64 {
        let id = self.next_instance_generation();
        self.sidecar_generations.insert(session_id.to_string(), id);
        if let Some(recovery) = self.recovering_sidecars.get_mut(session_id) {
            recovery.candidate_generation = Some(id);
            ulog_info!(
                "[sidecar-recovery] action=reserve session={} epoch={} dead_generation={} candidate_generation={} attempt={}",
                session_id,
                recovery.epoch,
                recovery.dead_generation,
                id,
                recovery.failed_attempts.saturating_add(1)
            );
        }
        id
    }

    /// Allocate a process-lifetime identity without creating a Session map
    /// entry. Global instances carry this identity directly on their canonical
    /// `SidecarInstance`, avoiding a synchronized second authority.
    pub(super) fn next_instance_generation(&self) -> u64 {
        self.instance_counter.fetch_add(1, Ordering::SeqCst)
    }

    /// Get the current generation counter for a session (0 if never created
    /// or has been cleared). 0 is never a real generation (counter starts at 1).
    pub(super) fn current_generation(&self, session_id: &str) -> u64 {
        self.sidecar_generations
            .get(session_id)
            .copied()
            .unwrap_or(0)
    }

    fn next_recovery_epoch(&self) -> u64 {
        self.recovery_counter.fetch_add(1, Ordering::SeqCst)
    }

    fn recovery_retry_delay(failed_attempts: u32) -> Duration {
        if failed_attempts < RECOVERY_FAST_RETRY_LIMIT {
            return RECOVERY_FAST_RETRY_DELAY;
        }

        let slow_step = failed_attempts.saturating_sub(RECOVERY_FAST_RETRY_LIMIT);
        let multiplier = 1_u32.checked_shl(slow_step.min(3)).unwrap_or(u32::MAX);
        RECOVERY_SLOW_RETRY_INITIAL_DELAY
            .saturating_mul(multiplier)
            .min(RECOVERY_SLOW_RETRY_MAX_DELAY)
    }

    /// Clone the process-wide allocator handle. Socket probing belongs outside
    /// the manager critical section; this handle contains no lifecycle state.
    pub(crate) fn port_allocator(&self) -> Arc<AtomicU16> {
        Arc::clone(&self.port_counter)
    }

    /// Check if a Tab has a running instance
    #[allow(dead_code)]
    pub fn has_instance(&self, tab_id: &str) -> bool {
        self.instances.contains_key(tab_id)
    }

    /// Get instance status for a Tab
    pub fn get_instance(&self, tab_id: &str) -> Option<&SidecarInstance> {
        self.instances.get(tab_id)
    }

    /// Get mutable instance reference
    pub fn get_instance_mut(&mut self, tab_id: &str) -> Option<&mut SidecarInstance> {
        self.instances.get_mut(tab_id)
    }

    /// Insert a new instance
    pub fn insert_instance(&mut self, tab_id: String, instance: SidecarInstance) {
        self.instances.insert(tab_id, instance);
    }

    /// Express application demand for the canonical Global Sidecar. Callers
    /// must acquire lifecycle birth admission before invoking this method.
    pub(super) fn request_global_sidecar_running(&mut self, source: &str) {
        let previous = self.global_sidecar_intent;
        self.global_sidecar_intent = GlobalSidecarIntent::DesiredRunning;
        ulog_info!(
            "[sidecar-global] action=intent-running source={} previous={:?}",
            source,
            previous
        );
    }

    /// End standing Global demand at an explicit lifecycle stop boundary.
    pub(super) fn request_global_sidecar_stopped(&mut self, reason: &str) {
        let previous = self.global_sidecar_intent;
        self.global_sidecar_intent = GlobalSidecarIntent::Stopped;
        ulog_info!(
            "[sidecar-global] action=intent-stopped reason={} previous={:?}",
            reason,
            previous
        );
    }

    pub(super) fn global_sidecar_is_desired(&self) -> bool {
        self.global_sidecar_intent == GlobalSidecarIntent::DesiredRunning
    }

    /// Read standing demand and the current process candidate under one
    /// manager lock, so the monitor never infers intent from `Option` alone.
    pub(super) fn global_monitor_snapshot(&mut self) -> GlobalMonitorSnapshot {
        if !self.global_sidecar_is_desired() {
            return GlobalMonitorSnapshot::Stopped;
        }

        match self.instances.get_mut(GLOBAL_SIDECAR_ID) {
            Some(instance) if instance.is_birth_pending() => GlobalMonitorSnapshot::BirthPending {
                port: instance.port,
                generation: instance.generation,
            },
            Some(instance) => GlobalMonitorSnapshot::Present {
                port: instance.port,
                generation: instance.generation,
                process_alive: instance.is_process_alive(),
                created_at: instance.created_at,
            },
            None => GlobalMonitorSnapshot::DesiredMissing,
        }
    }

    /// Close request admission while leaving the exact legacy/Global process
    /// entry manager-owned. The returned drain is waited outside the manager
    /// lock; retaining the entry prevents a concurrent start from creating a
    /// second authoritative generation in that interval.
    pub(super) fn prepare_instance_retirement(&mut self, tab_id: &str) -> Option<DispatchDrain> {
        self.instances
            .get(tab_id)
            .map(|instance| DispatchGate::close(&instance.dispatch_gate))
    }

    /// Reserve replacement of one exact legacy/Global generation without a
    /// second lifecycle owner. The old entry remains in `instances` and the
    /// handoff's private gate lease orders concurrent stop/start operations.
    pub(super) fn prepare_instance_replacement(
        &mut self,
        tab_id: &str,
    ) -> Option<DispatchReplacement> {
        self.instances
            .get(tab_id)
            .and_then(|instance| DispatchReplacement::begin(&instance.dispatch_gate))
    }

    pub(super) fn instance_matches_replacement(
        &self,
        tab_id: &str,
        replacement: &DispatchReplacement,
    ) -> bool {
        self.instances
            .get(tab_id)
            .is_some_and(|instance| replacement.matches(&instance.dispatch_gate))
    }

    /// Move the old process tree to the replacement worker after its dispatch
    /// gate drained. The canonical entry remains in `instances` until publish.
    pub(super) fn take_instance_process_for_replacement(
        &mut self,
        tab_id: &str,
        replacement: &DispatchReplacement,
    ) -> Option<ChildTree> {
        self.instances
            .get_mut(tab_id)
            .filter(|instance| replacement.matches(&instance.dispatch_gate))
            .and_then(|instance| instance.process.take())
    }

    /// Fill the exact canonical birth reservation. The process was spawned
    /// outside the manager; stale or stop-fenced completions retain ownership
    /// of the unpublished child and must terminate it themselves.
    pub(super) fn finish_instance_birth(
        &mut self,
        tab_id: &str,
        generation: u64,
        gate: &Arc<DispatchGate>,
        process: ChildTree,
    ) -> Result<(), ChildTree> {
        let Some(instance) = self.instances.get_mut(tab_id) else {
            return Err(process);
        };
        if instance.generation != generation
            || !Arc::ptr_eq(&instance.dispatch_gate, gate)
            || !instance.dispatch_gate.is_accepting()
            || instance.process.is_some()
        {
            return Err(process);
        }
        instance.process = Some(process);
        instance.created_at = std::time::Instant::now();
        Ok(())
    }

    /// Remove a failed birth only while it is still accepting. If stop already
    /// closed the gate, stop owns final removal after the creator drops its
    /// private lease.
    pub(super) fn abandon_instance_birth(
        &mut self,
        tab_id: &str,
        generation: u64,
        gate: &Arc<DispatchGate>,
    ) -> Option<SidecarInstance> {
        let can_remove = self.instances.get(tab_id).is_some_and(|instance| {
            instance.generation == generation
                && Arc::ptr_eq(&instance.dispatch_gate, gate)
                && instance.dispatch_gate.is_accepting()
                && instance.process.is_none()
        });
        can_remove.then(|| self.remove_instance(tab_id)).flatten()
    }

    pub(super) fn mark_instance_unhealthy_if_current(
        &mut self,
        tab_id: &str,
        port: u16,
        generation: u64,
    ) -> bool {
        let Some(instance) = self.instances.get_mut(tab_id) else {
            return false;
        };
        if instance.port != port || instance.generation != generation {
            return false;
        }
        instance.healthy = false;
        true
    }

    pub(super) fn instance_identity_is_current(
        &self,
        tab_id: &str,
        port: u16,
        generation: u64,
    ) -> bool {
        self.instances
            .get(tab_id)
            .is_some_and(|instance| instance.port == port && instance.generation == generation)
    }

    /// Atomically publish a replacement only if its old generation still owns
    /// the canonical manager slot. Generation bookkeeping is reserved by the
    /// caller under this same manager before process creation.
    pub(super) fn finish_instance_replacement(
        &mut self,
        tab_id: &str,
        replacement: &DispatchReplacement,
        candidate: SidecarInstance,
    ) -> Result<SidecarInstance, SidecarInstance> {
        if !self.instance_matches_replacement(tab_id, replacement) {
            return Err(candidate);
        }
        let retired = self
            .instances
            .insert(tab_id.to_string(), candidate)
            .expect("replacement target remains present while manager is locked");
        Ok(retired)
    }

    pub(super) fn abandon_instance_replacement(
        &mut self,
        tab_id: &str,
        replacement: &DispatchReplacement,
    ) -> Option<SidecarInstance> {
        if !self.instance_matches_replacement(tab_id, replacement) {
            return None;
        }
        self.remove_instance(tab_id)
    }

    /// Detach only the process whose gate was closed by `prepare`. A stale
    /// waiter cannot remove a replacement installed under the same manager
    /// key.
    #[cfg(test)]
    pub(super) fn finish_instance_retirement(
        &mut self,
        tab_id: &str,
        drain: &DispatchDrain,
    ) -> Option<SidecarInstance> {
        let matches = self
            .instances
            .get(tab_id)
            .is_some_and(|instance| drain.matches(&instance.dispatch_gate));
        if !matches {
            return None;
        }
        self.remove_instance(tab_id)
    }

    /// Remove and return an instance (will be dropped, killing the process)
    pub fn remove_instance(&mut self, tab_id: &str) -> Option<SidecarInstance> {
        let removed = self.instances.remove(tab_id);
        if let Some(instance) = &removed {
            DispatchGate::close(&instance.dispatch_gate);
            self.sidecar_generations.remove(tab_id);
            tauri::async_runtime::spawn(crate::cliproxy::reconcile_sidecar_deaths());
        }
        removed
    }

    /// Get all Tab IDs
    #[allow(dead_code)]
    pub fn tab_ids(&self) -> Vec<String> {
        self.instances.keys().cloned().collect()
    }

    /// Iterate over all instances (tab_id, instance)
    /// Reserved for future use (e.g., debugging, admin UI)
    #[allow(dead_code)]
    pub fn iter_instances(&self) -> impl Iterator<Item = (&String, &SidecarInstance)> {
        self.instances.iter()
    }

    /// Get all unique ports of running Sidecars (session-centric + legacy global).
    /// Used for broadcasting config changes (e.g. proxy hot-reload) to all Sidecars.
    pub fn get_all_active_ports(&mut self) -> Vec<u16> {
        let mut ports = Vec::new();
        // Session-centric sidecars (Tab/Task/Goal/Agent/BackgroundCompletion)
        for sc in self.sidecars.values_mut() {
            if !sc.is_dead() {
                ports.push(sc.port);
            }
        }
        for lingering in self.lingering_sidecars.values_mut() {
            if !lingering.sidecar.is_dead() {
                ports.push(lingering.sidecar.port);
            }
        }
        // Legacy instances (Global Sidecar)
        for inst in self.instances.values_mut() {
            if inst.is_running() {
                ports.push(inst.port);
            }
        }
        ports.sort();
        ports.dedup();
        ports
    }

    /// Stop all instances (session sidecars and global sidecar)
    pub(crate) fn prepare_stop_all(&mut self) -> SidecarShutdownPreparation {
        let mut drains = Vec::with_capacity(
            self.sidecars.len() + self.recovering_sidecars.len() + self.instances.len(),
        );
        drains.extend(
            self.sidecars
                .values()
                .map(|sidecar| DispatchGate::close(&sidecar.dispatch_gate)),
        );
        drains.extend(
            self.recovering_sidecars
                .values()
                .map(|recovery| DispatchGate::close(&recovery.dispatch_gate)),
        );
        drains.extend(
            self.instances
                .values()
                .map(|instance| DispatchGate::close(&instance.dispatch_gate)),
        );
        let globals = self
            .instances
            .values()
            .filter(|instance| instance.is_global && instance.healthy && instance.process.is_some())
            .map(|instance| GlobalShutdownTarget {
                port: instance.port,
                generation: instance.generation,
            })
            .collect();
        SidecarShutdownPreparation { drains, globals }
    }

    pub(crate) fn global_start_single_flight(&self) -> Arc<GlobalStartSingleFlight> {
        Arc::clone(&self.global_start_single_flight)
    }

    /// ISS-021 1A: Surgically retire only the specified active unisolated
    /// session sidecars on egress park/lock without touching Global Sidecar,
    /// idle/waiting sessions, or lingering sessions — and without waiting for
    /// the 5500ms global graceful-shutdown checkpoint.
    pub(crate) fn retire_active_sessions_for_egress(
        &mut self,
        session_ids: &[String],
        reason: &str,
    ) -> SidecarRetirement {
        let mut retired = Vec::new();
        let mut external_cli_pgids = Vec::new();
        for sid in session_ids {
            if let Some(pgids) = self.external_cli_pgids.remove(sid) {
                for (pgid, identity) in pgids {
                    if crate::process_cmd::detached_process_identity_matches(
                        pgid,
                        identity.as_deref(),
                    ) {
                        external_cli_pgids.push(pgid);
                    } else {
                        ulog_warn!(
                            "[sidecar] Skipping stale detached external CLI pgid {} for session {} during egress retirement",
                            pgid,
                            sid
                        );
                    }
                }
            }
            let generation = self.sidecar_generations.get(sid).copied().unwrap_or(0);
            let mut removed = false;
            if let Some(sidecar) = self.sidecars.remove(sid) {
                DispatchGate::close(&sidecar.dispatch_gate);
                self.session_activity.retire(sid, generation);
                retired.push(sidecar);
                removed = true;
            }
            if let Some(recovery) = self.recovering_sidecars.remove(sid) {
                DispatchGate::close(&recovery.dispatch_gate);
                retired.push(recovery.sidecar);
                removed = true;
            }
            if removed {
                self.sidecar_generations.remove(sid);
                let _ = self.stop_events.send((sid.clone(), generation));
                let _ = self.terminal_events.send((sid.clone(), generation));
                ulog_info!(
                    "[sidecar] Retired active session {} for egress ({})",
                    sid,
                    reason
                );
            }
        }
        if !retired.is_empty() && tokio::runtime::Handle::try_current().is_ok() {
            tauri::async_runtime::spawn(crate::cliproxy::reconcile_sidecar_deaths());
        }
        SidecarRetirement {
            sessions: retired,
            globals: Vec::new(),
            external_cli_pgids,
        }
    }

    /// Stop all instances (session sidecars and global sidecar)
    pub(crate) fn stop_all(&mut self) -> SidecarRetirement {
        ulog_info!(
            "[sidecar] {}",
            format_stop_all_summary(
                self.sidecars.len(),
                self.recovering_sidecars.len(),
                self.lingering_sidecars.len(),
                self.instances.len(),
            )
        );
        // Broadcast stop for each live sidecar before clearing — covers callers
        // that invoke stop_all while IM bots are still running (e.g. exposed
        // `cmd_stop_all_sidecars` Tauri command). The app-exit path normally
        // signals IM shutdown_rx first, but we don't rely on caller ordering.
        let session_ids: HashSet<String> = self
            .sidecars
            .keys()
            .chain(self.recovering_sidecars.keys())
            .cloned()
            .collect();
        let to_broadcast: Vec<(String, u64)> = session_ids
            .into_iter()
            .map(|sid| {
                (
                    sid.clone(),
                    self.sidecar_generations.get(&sid).copied().unwrap_or(0),
                )
            })
            .collect();
        for ev in &to_broadcast {
            let _ = self.stop_events.send(ev.clone());
            // stop_all is unconditionally terminal — exposed via
            // `cmd_stop_all_sidecars` (debug/admin) and the app-exit path.
            // Either way no auto-restart will fire, so the renderer's tab
            // bindings should be cleared. (App-exit usually beats the
            // renderer's listener teardown to nothing, but `cmd_stop_all`
            // mid-session is a real path and the listener is alive there.)
            let _ = self.terminal_events.send(ev.clone());
        }
        self.request_global_sidecar_stopped("stop-all");
        for sidecar in self.sidecars.values() {
            DispatchGate::close(&sidecar.dispatch_gate);
        }
        for recovery in self.recovering_sidecars.values() {
            DispatchGate::close(&recovery.dispatch_gate);
        }
        for instance in self.instances.values() {
            DispatchGate::close(&instance.dispatch_gate);
        }
        for id in self.sidecars.keys() {
            self.session_activity.retire(id, self.current_generation(id));
        }
        let mut sessions = std::mem::take(&mut self.sidecars)
            .into_values()
            .collect::<Vec<_>>();
        sessions.extend(
            std::mem::take(&mut self.recovering_sidecars)
                .into_values()
                .map(|recovery| recovery.sidecar),
        );
        sessions.extend(
            std::mem::take(&mut self.lingering_sidecars)
                .into_values()
                .map(|lingering| lingering.sidecar),
        );
        let globals = std::mem::take(&mut self.instances)
            .into_values()
            .collect::<Vec<_>>();
        self.sidecar_generations.clear();
        tauri::async_runtime::spawn(crate::cliproxy::reconcile_sidecar_deaths());
        let external_cli_pgids: Vec<i32> = self
            .external_cli_pgids
            .drain()
            .flat_map(|(_, pgids)| pgids)
            .filter_map(|(pgid, identity)| {
                crate::process_cmd::detached_process_identity_matches(pgid, identity.as_deref())
                    .then_some(pgid)
            })
            .collect();
        SidecarRetirement {
            sessions,
            globals,
            external_cli_pgids,
        }
    }

    /// Verify that an already-ensured Tab owns the current Session generation
    /// and retire the temporary BackgroundCompletion handoff owner.
    pub fn reconcile_session_tab_activation(&mut self, session_id: &str, tab_id: &str) -> bool {
        let tab_owner = SidecarOwner::Tab(tab_id.to_string());
        let owned = self
            .sidecars
            .get(session_id)
            .is_some_and(|sidecar| sidecar.is_reusable() && sidecar.owners.contains(&tab_owner));
        if !owned {
            return false;
        }

        let background_owner = SidecarOwner::BackgroundCompletion(session_id.to_string());
        let release = self.remove_session_owner(session_id, &background_owner);
        debug_assert!(release.drain.is_none());
        true
    }

    // ============= Session-Centric Sidecar API (v0.1.11) =============

    /// Get the port for a Session's Sidecar only after it is ready to serve requests.
    ///
    /// Renderer HTTP/SSE callers treat this port as directly usable. Returning a
    /// `Starting` sidecar here exposes a port before Node has finished binding
    /// and `/health/ready`, which can strand restored tabs in a failed load.
    pub fn get_session_port(&mut self, session_id: &str) -> Option<u16> {
        self.sidecars.get_mut(session_id).and_then(|s| {
            if s.is_ready_for_requests() {
                Some(s.port)
            } else {
                None
            }
        })
    }

    /// Resolve one exact live Session owner for a bounded internal HTTP call.
    /// The dispatch lease prevents replacement while the response is read.
    pub(crate) fn acquire_session_dispatch(
        &mut self,
        session_id: &str,
    ) -> Result<Option<SidecarHttpDispatch>, String> {
        let Some(port) = self.get_session_port(session_id) else {
            return Ok(None);
        };
        let generation = self
            .sidecar_generations
            .get(session_id)
            .copied()
            .ok_or_else(|| "Resolved Session Sidecar has no generation".to_string())?;
        let sidecar = self
            .sidecars
            .get_mut(session_id)
            .ok_or_else(|| "Resolved Session Sidecar is no longer current".to_string())?;
        let lease = DispatchGate::try_acquire(&sidecar.dispatch_gate)
            .ok_or_else(|| "Resolved Session Sidecar generation is draining".to_string())?;
        Ok(Some(SidecarHttpDispatch {
            base_url: format!("http://127.0.0.1:{port}"),
            generation,
            _lease: lease,
        }))
    }

    /// Resolve the current ready Sidecar process for a renderer-owned
    /// long-lived subscription. The Session hint gives an exact match during normal
    /// operation; the stable owner is the fallback after pending -> real key
    /// migration. Both reads stay inside the SidecarManager authority so SSE
    /// retry never caches or reconstructs a second owner -> port map.
    pub(crate) fn resolve_session_sidecar_for_frontend_owner(
        &mut self,
        session_id_hint: &str,
        owner: &SidecarOwner,
    ) -> Result<FrontendSidecarBinding, String> {
        let hinted_generation = self.generation_for(session_id_hint);
        if let Some(sidecar) = self.sidecars.get_mut(session_id_hint) {
            if !sidecar.owners.contains(owner) {
                return Err(format!(
                    "session hint {} is not owned by {:?}",
                    session_id_hint, owner
                ));
            }
            return if sidecar.is_ready_for_requests() {
                hinted_generation
                    .map(|generation| FrontendSidecarBinding {
                        management_id: sidecar.management_id.clone(),
                        port: sidecar.port,
                        generation,
                    })
                    .ok_or_else(|| format!("session hint {} has no generation", session_id_hint))
            } else {
                Err(format!(
                    "session hint {} sidecar is not ready",
                    session_id_hint
                ))
            };
        }

        if let Some(sidecar) = self.recovering_sidecars.get(session_id_hint) {
            if !sidecar.owners.contains(owner) {
                return Err(format!(
                    "recovering session hint {} is not owned by {:?}",
                    session_id_hint, owner
                ));
            }
            return Err(format!(
                "session hint {} sidecar is recovering",
                session_id_hint
            ));
        }

        let generations = &self.sidecar_generations;
        let mut matches: Vec<(String, Option<FrontendSidecarBinding>)> = Vec::new();
        for (session_id, sidecar) in &mut self.sidecars {
            if sidecar.owners.contains(owner) {
                let ready_process = if sidecar.is_ready_for_requests() {
                    generations
                        .get(session_id)
                        .copied()
                        .map(|generation| FrontendSidecarBinding {
                            management_id: sidecar.management_id.clone(),
                            port: sidecar.port,
                            generation,
                        })
                } else {
                    None
                };
                matches.push((session_id.clone(), ready_process));
            }
        }
        for (session_id, sidecar) in &self.recovering_sidecars {
            if sidecar.owners.contains(owner) {
                matches.push((session_id.clone(), None));
            }
        }

        match matches.as_slice() {
            [(_session_id, Some(binding))] => Ok(binding.clone()),
            [(session_id, None)] => Err(format!(
                "owner {:?} sidecar {} is not ready",
                owner, session_id
            )),
            [] => Err(format!(
                "no session sidecar found for hint {} and owner {:?}",
                session_id_hint, owner
            )),
            _ => {
                let mut session_ids = matches
                    .into_iter()
                    .map(|(session_id, _)| session_id)
                    .collect::<Vec<_>>();
                session_ids.sort();
                Err(format!(
                    "owner {:?} ambiguously matches sessions {}",
                    owner,
                    session_ids.join(",")
                ))
            }
        }
    }

    /// Consume one completion identity only while the exact renderer-selected
    /// process generation remains authoritative.
    pub(crate) fn claim_frontend_session_completion(
        &mut self,
        expected: &FrontendSidecarBinding,
        completion_session_id: &str,
        turn_id: &str,
    ) -> Option<SessionCompletionClaim> {
        let generations = &self.sidecar_generations;
        let (session_id, sidecar) = self.sidecars.iter_mut().find(|(session_id, sidecar)| {
            sidecar.management_id == expected.management_id
                && sidecar.port == expected.port
                && generations.get(*session_id).copied() == Some(expected.generation)
        })?;
        if session_id.as_str() != completion_session_id
            || !sidecar
                .completion_claims
                .insert((completion_session_id.to_string(), turn_id.to_string()))
        {
            return None;
        }
        Some(SessionCompletionClaim::new())
    }

    pub(crate) fn acquire_frontend_session_dispatch(
        &mut self,
        session_id_hint: &str,
        owner: &SidecarOwner,
    ) -> Result<SidecarHttpDispatch, String> {
        let binding = self.resolve_session_sidecar_for_frontend_owner(session_id_hint, owner)?;
        let generations = &self.sidecar_generations;
        let sidecar = self
            .sidecars
            .iter_mut()
            .find(|(session_id, sidecar)| {
                sidecar.management_id == binding.management_id
                    && sidecar.port == binding.port
                    && generations.get(*session_id).copied() == Some(binding.generation)
            })
            .map(|(_, sidecar)| sidecar)
            .ok_or_else(|| {
                "Resolved Session Sidecar generation is no longer current".to_string()
            })?;
        let lease = DispatchGate::try_acquire(&sidecar.dispatch_gate)
            .ok_or_else(|| "Resolved Session Sidecar generation is draining".to_string())?;
        Ok(SidecarHttpDispatch {
            base_url: binding.base_url(),
            generation: binding.generation,
            _lease: lease,
        })
    }

    pub(crate) fn acquire_global_dispatch(&mut self) -> Result<SidecarHttpDispatch, String> {
        let instance = self
            .instances
            .get_mut(GLOBAL_SIDECAR_ID)
            .ok_or_else(|| "Global Sidecar is not running".to_string())?;
        if !instance.is_running() {
            return Err("Global Sidecar is not ready".to_string());
        }
        let lease = DispatchGate::try_acquire(&instance.dispatch_gate)
            .ok_or_else(|| "Global Sidecar generation is draining".to_string())?;
        Ok(SidecarHttpDispatch {
            base_url: format!("http://127.0.0.1:{}", instance.port),
            generation: instance.generation,
            _lease: lease,
        })
    }

    /// App-owned resources address the exact process holding their execution
    /// lease, including one-shots hosted by the Global Sidecar.
    pub(crate) fn acquire_process_dispatch(
        &mut self,
        management_id: &str,
        generation: u64,
    ) -> Result<SidecarHttpDispatch, String> {
        if management_id == GLOBAL_SIDECAR_ID {
            if !self.is_live_process(management_id, generation) {
                return Err("Sidecar generation is no longer current".to_owned());
            }
            return self.acquire_global_dispatch();
        }
        let generations = &self.sidecar_generations;
        let sidecar = self
            .sidecars
            .iter_mut()
            .find(|(id, sidecar)| {
                sidecar.management_id == management_id
                    && generations.get(*id).copied() == Some(generation)
            })
            .map(|(_, sidecar)| sidecar)
            .ok_or_else(|| "Sidecar generation is no longer current".to_owned())?;
        let lease = DispatchGate::try_acquire(&sidecar.dispatch_gate)
            .ok_or_else(|| "Sidecar generation is draining".to_owned())?;
        Ok(SidecarHttpDispatch {
            base_url: format!("http://127.0.0.1:{}", sidecar.port),
            generation,
            _lease: lease,
        })
    }

    fn claim_session_completion_if_current(
        &mut self,
        session_id: &str,
        port: u16,
        generation: u64,
        completion_session_id: &str,
        turn_id: &str,
    ) -> Option<SessionCompletionClaim> {
        if session_id != completion_session_id
            || self.generation_for(session_id) != Some(generation)
        {
            return None;
        }
        let sidecar = self.sidecars.get_mut(session_id)?;
        if sidecar.port != port
            || !sidecar
                .completion_claims
                .insert((completion_session_id.to_string(), turn_id.to_string()))
        {
            return None;
        }
        Some(SessionCompletionClaim::new())
    }

    #[cfg(test)]
    pub(crate) fn insert_test_ready_frontend_sidecar(
        &mut self,
        session_id: &str,
        port: u16,
        owner: SidecarOwner,
    ) {
        #[cfg(windows)]
        let mut process = {
            let mut command = crate::process_cmd::new("powershell");
            command.args(["-NoProfile", "-Command", "Start-Sleep -Seconds 60"]);
            command
        };
        #[cfg(not(windows))]
        let mut process = {
            let mut command = crate::process_cmd::new("sleep");
            command.arg("60");
            command
        };
        process
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());

        let process =
            crate::process_cmd::spawn_tree(&mut process).expect("spawn test sidecar process tree");

        self.insert_sidecar(
            session_id,
            SessionSidecar {
                process,
                port,
                session_id: session_id.to_string(),
                management_id: session_id.to_string(),
                activity_binding: Default::default(),
                workspace_path: PathBuf::from("/tmp/sse-supervisor-test"),
                state: SidecarState::Healthy,
                owners: std::iter::once(owner).collect(),
                completion_claims: HashSet::new(),
                dispatch_gate: DispatchGate::new(),
                created_at: std::time::Instant::now(),
                runtime: None,
                runtime_source: None,
            },
        );
    }

    #[cfg(test)]
    pub(crate) fn test_activity_token(&self, id: &str) -> uuid::Uuid {
        self.sidecars[id].activity_binding.token
    }

    #[cfg(test)]
    pub(crate) fn set_test_sidecar_port(&mut self, session_id: &str, port: u16) {
        self.sidecars
            .get_mut(session_id)
            .expect("test sidecar")
            .port = port;
    }

    /// Check if a Session has an active Sidecar (Starting or Healthy)
    pub fn has_session_sidecar(&mut self, session_id: &str) -> bool {
        if let Some(sidecar) = self.sidecars.get_mut(session_id) {
            !sidecar.is_dead()
        } else {
            false
        }
    }

    /// Get SessionSidecar reference by session ID
    /// Reserved for future use (e.g., debugging, introspection)
    #[allow(dead_code)]
    pub fn get_session_sidecar(&self, session_id: &str) -> Option<&SessionSidecar> {
        self.sidecars.get(session_id)
    }

    /// Get mutable SessionSidecar reference by session ID
    /// Reserved for future use (e.g., advanced owner management)
    #[allow(dead_code)]
    pub fn get_session_sidecar_mut(&mut self, session_id: &str) -> Option<&mut SessionSidecar> {
        self.sidecars.get_mut(session_id)
    }

    /// Get session IDs that have a BackgroundCompletion owner
    /// Used by Task Center to show [后台] tags on sessions
    pub fn get_background_session_ids(&self) -> Vec<String> {
        self.sidecars
            .keys()
            .chain(self.recovering_sidecars.keys())
            .filter(|sid| {
                self.session_owners(sid)
                    .any(|owner| matches!(owner, SidecarOwner::BackgroundCompletion(_)))
            })
            .cloned()
            .collect::<HashSet<_>>()
            .into_iter()
            .collect()
    }

    /// Insert a sidecar and auto-increment its generation counter.
    /// This ensures every creation is tracked for lock-gap race detection.
    #[cfg(test)]
    pub(crate) fn insert_sidecar(&mut self, session_id: &str, sidecar: SessionSidecar) {
        self.next_generation(session_id);
        self.sidecars.insert(session_id.to_string(), sidecar);
    }

    /// Insert a Sidecar after its generation was reserved before spawn so the
    /// child process can carry the same identity in Management API requests.
    pub(super) fn insert_sidecar_at_generation(
        &mut self,
        session_id: &str,
        generation: u64,
        sidecar: SessionSidecar,
    ) {
        debug_assert_eq!(self.current_generation(session_id), generation);
        self.sidecars.insert(session_id.to_string(), sidecar);
    }

    /// Remove a sidecar. Does NOT clear the generation counter — it must remain
    /// queryable across lock gaps (e.g. during HTTP health check windows).
    /// Broadcasts `(session_id, generation)` on `stop_events` when the entry
    /// actually existed, so subscribers (IM event-consumer registry) can
    /// cancel resources tied to *this specific* sidecar instance — a stale
    /// event from a previous instance won't match a freshly-recreated one.
    pub(super) fn remove_sidecar(&mut self, session_id: &str) -> Option<SessionSidecar> {
        let gen = self.current_generation(session_id);
        let removed = self.sidecars.remove(session_id);
        if let Some(ref sidecar) = removed {
            crate::inbox::retirement::retire(session_id, gen, "sidecar_unreachable");
            self.session_activity.retire(session_id, gen);
            DispatchGate::close(&sidecar.dispatch_gate);
            tauri::async_runtime::spawn(crate::cliproxy::reconcile_sidecar_deaths());
            let event_policy = sidecar_removal_event_policy(&sidecar.owners);
            let retained_recovery_has_owners = self
                .recovering_sidecars
                .get(session_id)
                .is_some_and(|recovery| !recovery.owners.is_empty());
            // send() returns Err only when there are no subscribers — fine, we
            // don't require anyone listening for sidecar removal to be valid.
            if event_policy.emit_stop {
                let _ = self.stop_events.send((session_id.to_string(), gen));
            }

            // Terminal = no owners remain across both the candidate and the
            // retained recovery authority. A candidate can have an empty local
            // set after its selected owner releases while another retained
            // owner still keeps the logical Session recoverable.
            // Crash-with-owners stays silent here: the bound Tab keeps its
            // sessionId, and the existing `session-sidecar:restarted` Tauri
            // event drives transparent reconnection in TabProvider.
            if event_policy.emit_terminal && !retained_recovery_has_owners {
                let _ = self.terminal_events.send((session_id.to_string(), gen));
            }
        }
        removed
    }

    /// Move a displaced process into manager-owned recovery state so every
    /// existing owner remains authoritative while its replacement starts.
    /// Owner releases update both active and recovering entries, so the final
    /// transfer cannot resurrect an owner that left during readiness waits.
    pub(super) fn prepare_session_sidecar_replacement(
        &mut self,
        session_id: &str,
    ) -> Option<SessionGenerationDrain> {
        let displaced = self.sidecars.get(session_id)?;
        let active = DispatchGate::close(&displaced.dispatch_gate);
        Some(SessionGenerationDrain {
            session_id: session_id.to_string(),
            active: Some(active),
            recovering: None,
        })
    }

    pub(super) fn finish_session_sidecar_replacement(
        &mut self,
        drain: &SessionGenerationDrain,
    ) -> bool {
        let session_id = &drain.session_id;
        let Some(expected_gate) = drain.active.as_ref() else {
            return false;
        };
        let is_current = self
            .sidecars
            .get(session_id)
            .is_some_and(|sidecar| expected_gate.matches(&sidecar.dispatch_gate));
        if !is_current {
            return false;
        }
        let dead_generation = self.current_generation(session_id);
        let Some(mut displaced) = self.remove_sidecar(session_id) else {
            return false;
        };
        if let Some(recovering) = self.recovering_sidecars.get_mut(session_id) {
            recovering
                .owners
                .extend(std::mem::take(&mut displaced.owners));
        } else {
            let epoch = self.next_recovery_epoch();
            ulog_info!(
                "[sidecar-recovery] action=begin session={} epoch={} dead_generation={} candidate_generation=none attempt=0 next_retry_ms=0",
                session_id,
                epoch,
                dead_generation
            );
            self.recovering_sidecars.insert(
                session_id.to_string(),
                RecoveringSessionSidecar {
                    sidecar: displaced,
                    epoch,
                    dead_generation,
                    candidate_generation: None,
                    failed_attempts: 0,
                    next_retry_at: std::time::Instant::now(),
                },
            );
        }
        true
    }

    #[cfg(test)]
    pub(crate) fn begin_session_sidecar_replacement(&mut self, session_id: &str) {
        if let Some(drain) = self.prepare_session_sidecar_replacement(session_id) {
            drain.wait();
            self.finish_session_sidecar_replacement(&drain);
        }
    }

    /// Atomically commit a ready candidate. If another independently ensured
    /// candidate already became authoritative, return that current process as
    /// the equivalent winner instead of reviving the caller's stale result.
    pub(super) fn commit_ready_session_sidecar(
        &mut self,
        session_id: &str,
    ) -> Option<ReadySidecarCommit> {
        let current_generation = self.current_generation(session_id);
        let replacement = self.sidecars.get(session_id)?;
        if !matches!(replacement.state, SidecarState::Healthy) {
            return None;
        }

        if let Some(recovery) = self.recovering_sidecars.get(session_id) {
            if recovery.candidate_generation != Some(current_generation) {
                return None;
            }
        }

        let retained = self.recovering_sidecars.remove(session_id);
        let replacement = self.sidecars.get_mut(session_id)?;
        if let Some(mut retained) = retained {
            replacement
                .owners
                .extend(std::mem::take(&mut retained.owners));
            ulog_info!(
                "[sidecar-recovery] action=commit session={} epoch={} dead_generation={} candidate_generation={} attempt={} port={}",
                session_id,
                retained.epoch,
                retained.dead_generation,
                current_generation,
                retained.failed_attempts.saturating_add(1),
                replacement.port
            );
        }
        Some(ReadySidecarCommit {
            port: replacement.port,
            generation: current_generation,
        })
    }

    /// Discover due recovery work from both active and already-recovering
    /// entries. The monitor owns no queue; skipping this method during update
    /// quiesce therefore pauses dispatch without dropping logical work.
    pub(super) fn due_session_recoveries(&mut self, now: std::time::Instant) -> Vec<String> {
        let mut session_ids = self
            .sidecars
            .iter_mut()
            .filter_map(|(session_id, sidecar)| {
                (sidecar.is_dead() && !sidecar.owners.is_empty()).then(|| session_id.clone())
            })
            .collect::<Vec<_>>();
        session_ids.extend(
            self.recovering_sidecars
                .iter()
                .filter(|(_, recovery)| {
                    !recovery.owners.is_empty() && recovery.next_retry_at <= now
                })
                .map(|(session_id, _)| session_id.clone()),
        );
        session_ids.sort();
        session_ids.dedup();
        session_ids
    }

    pub(super) fn recovery_restart_identity(
        &self,
        session_id: &str,
        now: std::time::Instant,
    ) -> Option<RecoveryRestartIdentity> {
        let recovery = self.recovering_sidecars.get(session_id)?;
        if recovery.owners.is_empty() || recovery.next_retry_at > now {
            return None;
        }
        let owner = recovery.owners.iter().next()?.clone();
        Some(RecoveryRestartIdentity {
            epoch: recovery.epoch,
            dead_generation: recovery.dead_generation,
            attempt: recovery.failed_attempts.saturating_add(1),
            prior_candidate_generation: recovery.candidate_generation,
            owner,
            workspace_path: recovery.workspace_path.clone(),
            runtime: recovery.runtime.clone(),
            runtime_source: recovery.runtime_source.clone(),
        })
    }

    pub(super) fn has_session_recovery(&self, session_id: &str) -> bool {
        self.recovering_sidecars.contains_key(session_id)
    }

    pub(super) fn recovery_attempt_is_authorized(
        &self,
        session_id: &str,
        expected_epoch: u64,
        owner: &SidecarOwner,
    ) -> bool {
        if let Some(recovery) = self.recovering_sidecars.get(session_id) {
            return recovery.epoch == expected_epoch && recovery.owners.contains(owner);
        }

        // An independent ensure may already have committed the same logical
        // recovery. Reusing that winner is valid only when it retained the
        // exact owner selected by this dispatch.
        self.sidecars
            .get(session_id)
            .is_some_and(|sidecar| sidecar.owners.contains(owner))
    }

    /// Record an unsuccessful ensure against the recovery epoch that still
    /// owns the Session. Candidate generation is diagnostic identity only and
    /// is deliberately not used as the recovery work key.
    pub(super) fn record_session_recovery_failure(
        &mut self,
        session_id: &str,
        expected_epoch: Option<u64>,
        now: std::time::Instant,
    ) -> Option<RecoveryFailure> {
        let recovery = self.recovering_sidecars.get_mut(session_id)?;
        if expected_epoch.is_some_and(|epoch| epoch != recovery.epoch) {
            return None;
        }
        recovery.failed_attempts = recovery.failed_attempts.saturating_add(1);
        let retry_after = Self::recovery_retry_delay(recovery.failed_attempts);
        recovery.next_retry_at = now + retry_after;
        Some(RecoveryFailure {
            epoch: recovery.epoch,
            dead_generation: recovery.dead_generation,
            candidate_generation: recovery.candidate_generation,
            failed_attempts: recovery.failed_attempts,
            retry_after,
        })
    }

    /// Clear the generation counter for a session.
    /// Call only when the session is permanently done (last owner released).
    pub(super) fn clear_generation(&mut self, session_id: &str) {
        self.sidecar_generations.remove(session_id);
    }

    /// Add an owner to a Session's Sidecar
    /// Returns true if owner was added, false if session doesn't exist
    pub fn add_session_owner(&mut self, session_id: &str, owner: SidecarOwner) -> bool {
        let mut found = false;
        if let Some(sidecar) = self
            .sidecars
            .get_mut(session_id)
            .filter(|sidecar| sidecar.dispatch_gate.is_accepting())
        {
            ulog_info!(
                "[sidecar] Adding owner {:?} to session {} (port {})",
                owner,
                session_id,
                sidecar.port
            );
            sidecar.add_owner(owner.clone());
            found = true;
        }
        if let Some(sidecar) = self
            .recovering_sidecars
            .get_mut(session_id)
            .filter(|sidecar| !sidecar.owners.is_empty() || sidecar.dispatch_gate.is_accepting())
        {
            sidecar.add_owner(owner);
            found = true;
        }
        found
    }

    /// Admit a request owner only to the exact accepting producer generation.
    /// Logical owner attachment during recovery is insufficient for a request
    /// that is about to POST to an already captured process port.
    pub(crate) fn add_session_owner_to_generation(
        &mut self,
        session_id: &str,
        generation: u64,
        owner: SidecarOwner,
    ) -> bool {
        if self.generation_for(session_id) != Some(generation)
            || !self
                .sidecars
                .get(session_id)
                .is_some_and(|sidecar| sidecar.dispatch_gate.is_accepting())
        {
            return false;
        }
        self.add_session_owner(session_id, owner)
    }

    pub(super) fn reusable_session_binding(
        &mut self,
        session_id: &str,
    ) -> Option<BackgroundPollBinding> {
        let generation = self.generation_for(session_id)?;
        let sidecar = self.sidecars.get_mut(session_id)?;
        if sidecar.is_dead() || !sidecar.is_reusable() {
            return None;
        }
        Some(BackgroundPollBinding {
            port: sidecar.port,
            generation,
        })
    }

    /// Attach BackgroundCompletion only if the exact process observed before
    /// the lock-free activity probe is still authoritative.
    pub(super) fn attach_background_owner_if_current(
        &mut self,
        session_id: &str,
        owner: SidecarOwner,
        expected: BackgroundPollBinding,
    ) -> BackgroundOwnerAttach {
        if self.generation_for(session_id) != Some(expected.generation) {
            return BackgroundOwnerAttach::Stale;
        }
        let Some(sidecar) = self.sidecars.get_mut(session_id) else {
            return BackgroundOwnerAttach::Stale;
        };
        if sidecar.port != expected.port || sidecar.is_dead() || !sidecar.is_reusable() {
            return BackgroundOwnerAttach::Stale;
        }
        if sidecar.owners.contains(&owner) {
            return BackgroundOwnerAttach::AlreadyOwned;
        }

        sidecar.add_owner(owner.clone());
        if let Some(recovering) = self.recovering_sidecars.get_mut(session_id) {
            recovering.add_owner(owner);
        }
        BackgroundOwnerAttach::Attached(expected)
    }

    /// Attach a BackgroundCompletion owner to the logical Session after a
    /// lock-free activity probe raced with replacement. The manager lock is
    /// the authority boundary: attach to the current reusable process, or
    /// retain the owner on the in-flight recovery epoch until it commits.
    pub(super) fn attach_background_owner_to_logical_session(
        &mut self,
        session_id: &str,
        owner: SidecarOwner,
    ) -> Option<BackgroundOwnerAttach> {
        if self.session_has_exact_owner(session_id, &owner) {
            return Some(BackgroundOwnerAttach::AlreadyOwned);
        }

        if let Some(binding) = self.reusable_session_binding(session_id) {
            return Some(self.attach_background_owner_if_current(session_id, owner, binding));
        }

        // The activity probe can observe busy immediately before the current
        // process exits. Retain the owner on that still-authoritative dead
        // entry; the health monitor will move it through the same drain-before-
        // replacement boundary. Doing the transition here would have to wait
        // while this method's manager lock is held.
        if !self.recovering_sidecars.contains_key(session_id) {
            if let Some(sidecar) = self.sidecars.get_mut(session_id) {
                if sidecar.is_dead() {
                    sidecar.add_owner(owner);
                    return Some(BackgroundOwnerAttach::Recovering);
                }
            }
        }

        let recovering = self
            .recovering_sidecars
            .get_mut(session_id)
            .filter(|recovery| {
                !recovery.owners.is_empty() || recovery.dispatch_gate.is_accepting()
            })?;
        recovering.add_owner(owner);
        Some(BackgroundOwnerAttach::Recovering)
    }

    /// Resolve a logical BackgroundCompletion owner to the current process.
    /// A retained owner with no committed active process is an explicit wait
    /// state, not a missing Session.
    pub(super) fn background_poll_target(
        &mut self,
        session_id: &str,
        owner: &SidecarOwner,
    ) -> BackgroundPollTarget {
        if self
            .recovering_sidecars
            .get(session_id)
            .is_some_and(|recovery| recovery.owners.contains(owner))
        {
            // Even if a candidate is present in `sidecars`, it is not the
            // Session authority until readiness commit transfers retained
            // owners and settles the recovery epoch.
            return BackgroundPollTarget::Recovering;
        }
        let generation = self.generation_for(session_id);
        if let Some(sidecar) = self.sidecars.get_mut(session_id) {
            if sidecar.owners.contains(owner) {
                if sidecar.is_dead() {
                    return BackgroundPollTarget::Recovering;
                }
                if let Some(generation) = generation {
                    return BackgroundPollTarget::Current(BackgroundPollBinding {
                        port: sidecar.port,
                        generation,
                    });
                }
            }
        }
        BackgroundPollTarget::Gone
    }

    pub(super) fn background_binding_is_current(
        &mut self,
        session_id: &str,
        owner: &SidecarOwner,
        expected: BackgroundPollBinding,
    ) -> bool {
        if self.generation_for(session_id) != Some(expected.generation) {
            return false;
        }
        self.sidecars.get_mut(session_id).is_some_and(|sidecar| {
            sidecar.port == expected.port && sidecar.owners.contains(owner) && !sidecar.is_dead()
        })
    }

    /// Release only when the response-authorizing process is still current.
    /// This closes the response/replacement lock gap without holding the
    /// manager mutex across HTTP.
    pub(super) fn release_background_owner_if_current(
        &mut self,
        session_id: &str,
        owner: &SidecarOwner,
        expected: BackgroundPollBinding,
        completion_identity: Option<(&str, &str)>,
    ) -> BackgroundOwnerRelease {
        if !self.background_binding_is_current(session_id, owner, expected) {
            return if self.session_has_exact_owner(session_id, owner) {
                BackgroundOwnerRelease::Stale
            } else {
                BackgroundOwnerRelease::Gone
            };
        }
        let completion_claim = completion_identity.and_then(|(completion_session_id, turn_id)| {
            self.claim_session_completion_if_current(
                session_id,
                expected.port,
                expected.generation,
                completion_session_id,
                turn_id,
            )
        });
        let release = self.remove_session_owner(session_id, owner);
        BackgroundOwnerRelease::Released {
            sidecar_stopped: release.stopped,
            completion_claim,
            drain: release.drain,
        }
    }

    /// Atomically attach an owner to an already-healthy Session Sidecar and
    /// return its port. Callers hold the Session lifecycle fence while using
    /// this to prevent deletion between lookup and owner attachment.
    pub fn attach_owner_to_healthy_session(
        &mut self,
        session_id: &str,
        owner: SidecarOwner,
    ) -> Option<u16> {
        let sidecar = self.sidecars.get_mut(session_id)?;
        if !sidecar.is_reusable() {
            return None;
        }
        let port = sidecar.port;
        sidecar.add_owner(owner);
        Some(port)
    }

    /// Remove an owner from a Session's Sidecar. The final owner closes request
    /// admission while the exact process entries remain manager-authoritative;
    /// the caller must wait the returned drain outside this mutex and then call
    /// `finish_unowned_session_retirement`.
    pub(crate) fn remove_session_owner(
        &mut self,
        session_id: &str,
        owner: &SidecarOwner,
    ) -> SessionOwnerRelease {
        let mut removed = false;
        if let Some(sidecar) = self.sidecars.get_mut(session_id) {
            ulog_info!(
                "[sidecar] Removing owner {:?} from session {} (port {})",
                owner,
                session_id,
                sidecar.port
            );
            removed |= sidecar.remove_owner(owner).0;
        }
        if let Some(sidecar) = self.recovering_sidecars.get_mut(session_id) {
            removed |= sidecar.remove_owner(owner).0;
        }

        if !removed {
            return SessionOwnerRelease {
                removed: false,
                stopped: false,
                drain: None,
            };
        }

        if !self.session_has_owners(session_id) {
            ulog_info!(
                "[sidecar] Last owner removed from session {}, stopping Sidecar",
                session_id
            );
            SessionOwnerRelease {
                removed: true,
                stopped: true,
                drain: self.prepare_unowned_session_retirement(session_id),
            }
        } else {
            SessionOwnerRelease {
                removed: true,
                stopped: false,
                drain: None,
            }
        }
    }

    /// Atomically detach one exact owner token from every current Session key.
    ///
    /// Companion session rotation intentionally attaches the new Session
    /// before releasing the old one, so an owner can temporarily exist in
    /// multiple entries. Snapshotting ids and releasing later would race a
    /// rekey; collecting every release under this manager lock gives feature
    /// teardown one authoritative linearization point.
    #[cfg(any(test, target_os = "macos", target_os = "windows"))]
    pub(crate) fn remove_owner_from_all_sessions(
        &mut self,
        owner: &SidecarOwner,
    ) -> Vec<(String, SessionOwnerRelease)> {
        let session_ids = self
            .sidecars
            .keys()
            .chain(self.recovering_sidecars.keys())
            .filter(|session_id| self.session_has_exact_owner(session_id, owner))
            .cloned()
            .collect::<std::collections::HashSet<_>>();

        session_ids
            .into_iter()
            .map(|session_id| {
                let release = self.remove_session_owner(&session_id, owner);
                (session_id, release)
            })
            .collect()
    }

    pub(super) fn prepare_unowned_session_retirement(
        &mut self,
        session_id: &str,
    ) -> Option<SessionGenerationDrain> {
        if self.session_has_owners(session_id) {
            return None;
        }
        let active = self
            .sidecars
            .get(session_id)
            .map(|sidecar| DispatchGate::close(&sidecar.dispatch_gate));
        let recovering = self
            .recovering_sidecars
            .get(session_id)
            .map(|sidecar| DispatchGate::close(&sidecar.dispatch_gate));
        (active.is_some() || recovering.is_some()).then(|| SessionGenerationDrain {
            session_id: session_id.to_string(),
            active,
            recovering,
        })
    }

    /// Remove only the exact closed process entries named by the completed
    /// drain. A stale completion cannot affect a replacement generation.
    pub(super) fn finish_unowned_session_retirement(
        &mut self,
        drain: &SessionGenerationDrain,
    ) -> Vec<SessionSidecar> {
        self.finish_unowned_session_retirement_with_linger(drain, false, std::time::Instant::now())
    }

    /// Complete an unowned session retirement, optionally parking a healthy
    /// non-pending Session Sidecar in the bounded same-identity linger pool so
    /// immediate re-entry (e.g. BackgroundCompletion → Tab, inbox bursts) avoids
    /// a cold Node boot. Any evicted or non-lingerable sidecars are returned for
    /// lock-free retirement and drop.
    pub(super) fn finish_unowned_session_retirement_with_linger(
        &mut self,
        drain: &SessionGenerationDrain,
        allow_linger: bool,
        now: std::time::Instant,
    ) -> Vec<SessionSidecar> {
        let session_id = &drain.session_id;
        if self.session_has_owners(session_id) {
            return Vec::new();
        }

        let mut retired = Vec::new();
        let active_matches = match (&drain.active, self.sidecars.get(session_id)) {
            (Some(expected), Some(sidecar)) => expected.matches(&sidecar.dispatch_gate),
            (None, None) => true,
            _ => false,
        };
        if active_matches {
            let can_linger = allow_linger
                && !crate::inbox::retirement::has_pending(session_id, self.current_generation(session_id))
                && self.linger_ttl > Duration::ZERO
                && self.linger_capacity > 0
                && !session_id.starts_with("pending-")
                && !self.recovering_sidecars.contains_key(session_id)
                && self.sidecars.get_mut(session_id).is_some_and(|sidecar| {
                    matches!(sidecar.state, SidecarState::Healthy)
                        && !sidecar.is_dead()
                        && sidecar.owners.is_empty()
                });
            let generation = self.current_generation(session_id);
            if let Some(mut sidecar) = self.remove_sidecar(session_id) {
                if can_linger {
                    let port = sidecar.port;
                    let runtime = normalize_runtime_name(sidecar.runtime.as_deref()).to_string();
                    sidecar.dispatch_gate = DispatchGate::new();
                    if let Some(replaced) = self.lingering_sidecars.insert(
                        session_id.to_string(),
                        LingeringSessionSidecar {
                            sidecar,
                            generation,
                            entered_at: now,
                            expires_at: now + self.linger_ttl,
                        },
                    ) {
                        retired.push(replaced.sidecar);
                    }
                    while self.lingering_sidecars.len() > self.linger_capacity {
                        let oldest_key = self
                            .lingering_sidecars
                            .iter()
                            .min_by_key(|(_, entry)| entry.entered_at)
                            .map(|(key, _)| key.clone());
                        let Some(oldest_key) = oldest_key else {
                            break;
                        };
                        if let Some(evicted) = self.lingering_sidecars.remove(&oldest_key) {
                            ulog_info!(
                                "[sidecar] Evicting LRU lingering Sidecar for session {} (port {}, cap={})",
                                oldest_key,
                                evicted.sidecar.port,
                                self.linger_capacity
                            );
                            emit_perf_trace(
                                PerfTrace::new(PerfTraceName::SidecarBoot, "linger_evicted")
                                    .session_id(Some(&oldest_key))
                                    .status("ok")
                                    .detail("port", evicted.sidecar.port)
                                    .detail("reason", "capacity"),
                            );
                            retired.push(evicted.sidecar);
                        }
                    }
                    ulog_info!(
                        "[sidecar] Parked healthy Sidecar for session {} in linger pool (port={}, ttl={}s, count={}/{})",
                        session_id,
                        port,
                        self.linger_ttl.as_secs(),
                        self.lingering_sidecars.len(),
                        self.linger_capacity
                    );
                    emit_perf_trace(
                        PerfTrace::new(PerfTraceName::SidecarBoot, "linger_parked")
                            .session_id(Some(session_id))
                            .runtime(Some(&runtime))
                            .status("ok")
                            .detail("port", port)
                            .detail("ttlSecs", self.linger_ttl.as_secs())
                            .detail("lingerCount", self.lingering_sidecars.len()),
                    );
                } else {
                    retired.push(sidecar);
                }
            }
        }

        let recovery_matches = match (&drain.recovering, self.recovering_sidecars.get(session_id)) {
            (Some(expected), Some(recovery)) => expected.matches(&recovery.dispatch_gate),
            (None, None) => true,
            _ => false,
        };
        if recovery_matches {
            if let Some(recovery) = self.recovering_sidecars.remove(session_id) {
                ulog_info!(
                    "[sidecar-recovery] action=cancel session={} epoch={} dead_generation={} candidate_generation={:?} attempt={} reason=owners-zero",
                    session_id,
                    recovery.epoch,
                    recovery.dead_generation,
                    recovery.candidate_generation,
                    recovery.failed_attempts.saturating_add(1)
                );
                retired.push(recovery.sidecar);
            }
        }

        if !self.sidecars.contains_key(session_id)
            && !self.recovering_sidecars.contains_key(session_id)
        {
            self.clear_generation(session_id);
        }
        retired
    }

    /// Claim a lingering Sidecar back into active `sidecars` ONLY when the exact
    /// same `session_id`, `workspace_path`, and compatible runtime identity match
    /// and its linger TTL has not expired. Cross-session reuse is impossible.
    pub(super) fn try_claim_lingering_sidecar(
        &mut self,
        session_id: &str,
        workspace_path: &std::path::Path,
        expected_runtime_identity: &RuntimeIdentity,
        now: std::time::Instant,
    ) -> LingeringClaimOutcome {
        let Some(mut entry) = self.lingering_sidecars.remove(session_id) else {
            return LingeringClaimOutcome::Miss;
        };
        let valid = entry.expires_at > now
            && matches!(entry.sidecar.state, SidecarState::Healthy)
            && !entry.sidecar.is_dead()
            && entry.sidecar.workspace_path == workspace_path
            && validate_sidecar_runtime_invariant(
                session_id,
                expected_runtime_identity,
                entry.sidecar.runtime.as_deref(),
                entry.sidecar.runtime_source.as_deref(),
                "reuse-linger",
            )
            .is_ok();
        if !valid {
            return LingeringClaimOutcome::Rejected(entry.sidecar);
        }

        entry.sidecar.update_active_runtime(
            expected_runtime_identity.runtime_for_env(),
            expected_runtime_identity.runtime_source_for_env(),
        );
        entry.sidecar.dispatch_gate = DispatchGate::new();
        let port = entry.sidecar.port;
        let generation = entry.generation;
        let runtime = normalize_runtime_name(entry.sidecar.runtime.as_deref()).to_string();
        let runtime_source = entry.sidecar.runtime_source.clone();
        self.sidecar_generations
            .insert(session_id.to_string(), generation);
        self.sidecars.insert(session_id.to_string(), entry.sidecar);
        LingeringClaimOutcome::Claimed {
            port,
            generation,
            runtime,
            runtime_source,
        }
    }

    pub(super) fn evict_lingering_sidecar(&mut self, session_id: &str) -> Option<SessionSidecar> {
        self.lingering_sidecars
            .remove(session_id)
            .map(|entry| entry.sidecar)
    }

    pub(super) fn take_expired_lingering_sidecars(
        &mut self,
        now: std::time::Instant,
    ) -> Vec<SessionSidecar> {
        let expired_keys: Vec<String> = self
            .lingering_sidecars
            .iter_mut()
            .filter_map(|(session_id, entry)| {
                (entry.expires_at <= now || entry.sidecar.is_dead()).then(|| session_id.clone())
            })
            .collect();
        let mut retired = Vec::with_capacity(expired_keys.len());
        for key in expired_keys {
            if let Some(entry) = self.lingering_sidecars.remove(&key) {
                emit_perf_trace(
                    PerfTrace::new(PerfTraceName::SidecarBoot, "linger_evicted")
                        .session_id(Some(&key))
                        .status("ok")
                        .detail("port", entry.sidecar.port)
                        .detail("reason", "expired"),
                );
                retired.push(entry.sidecar);
            }
        }
        retired
    }

    pub(super) fn take_all_lingering_sidecars(&mut self) -> Vec<SessionSidecar> {
        std::mem::take(&mut self.lingering_sidecars)
            .into_values()
            .map(|entry| entry.sidecar)
            .collect()
    }

    #[cfg(test)]
    pub(crate) fn set_linger_policy_for_test(&mut self, ttl: Duration, capacity: usize) {
        self.linger_ttl = ttl;
        self.linger_capacity = capacity;
    }

    #[cfg(test)]
    pub(crate) fn linger_count(&self) -> usize {
        self.lingering_sidecars.len()
    }

    pub(crate) fn release_tab_session(
        &mut self,
        session_id: &str,
        tab_id: &str,
        _has_persisted_scheduler_owner: bool,
    ) -> SessionOwnerRelease {
        self.remove_session_owner(session_id, &SidecarOwner::Tab(tab_id.to_string()))
    }

    /// Atomically verify all safety invariants for idle background Tab
    /// hibernation (ISS-016 B2) and, when safe, detach the sole Tab owner and
    /// prepare immediate retirement of the Session Sidecar (and its external
    /// CLI children).
    ///
    /// Refuses hibernation whenever:
    /// - the Sidecar is recovering, still starting, dead, or already draining;
    /// - the requesting Tab is not a current owner;
    /// - any other owner (`Tab`, `Companion`, `Task`, `Goal`,
    ///   `BackgroundCompletion`, `Agent`) also holds the Sidecar;
    /// - `session_activity` reports an active turn (`Running` / `WaitingForUser`).
    pub(crate) fn prepare_idle_tab_hibernation(
        &mut self,
        session_id: &str,
        tab_id: &str,
    ) -> IdleTabHibernateAttempt {
        if self.recovering_sidecars.contains_key(session_id) {
            return IdleTabHibernateAttempt::Refused("recovering");
        }
        let tab_owner = SidecarOwner::Tab(tab_id.to_string());
        let refusal = match self.sidecars.get(session_id) {
            None => return IdleTabHibernateAttempt::AlreadyStopped,
            Some(sidecar) => {
                if sidecar.state != SidecarState::Healthy {
                    Some("not-healthy")
                } else if !sidecar.dispatch_gate.is_accepting() {
                    Some("draining")
                } else if !sidecar.owners.contains(&tab_owner) {
                    Some("tab-not-owner")
                } else if sidecar.owners.len() > 1 {
                    Some("other-active-owner")
                } else if self.session_activity.is_live_busy(session_id) {
                    Some("session-busy")
                } else {
                    None
                }
            }
        };
        if let Some(reason) = refusal {
            return IdleTabHibernateAttempt::Refused(reason);
        }

        if let Some(sidecar) = self.sidecars.get_mut(session_id) {
            sidecar.remove_owner(&tab_owner);
        }
        let drain = self.prepare_unowned_session_retirement(session_id);
        IdleTabHibernateAttempt::Hibernate(SessionOwnerRelease {
            removed: true,
            stopped: true,
            drain,
        })
    }

    /// Low-level Session identity rekey. Callers must first prove the complete
    /// participating owner set through one of the scoped upgrade methods below.
    fn upgrade_session_id_unchecked(
        &mut self,
        old_session_id: &str,
        new_session_id: &str,
        replacement: Option<PendingActivityBinding>,
    ) -> bool {
        ulog_info!(
            "[sidecar] Upgrading session ID: {} -> {}",
            old_session_id,
            new_session_id
        );

        if old_session_id == new_session_id {
            return self.sidecars.contains_key(new_session_id)
                || self.recovering_sidecars.contains_key(new_session_id);
        }

        let old_exists = self.sidecars.contains_key(old_session_id)
            || self.recovering_sidecars.contains_key(old_session_id);
        let new_exists = self.sidecars.contains_key(new_session_id)
            || self.recovering_sidecars.contains_key(new_session_id);
        match (old_exists, new_exists) {
            (false, true) => {
                ulog_debug!(
                    "[sidecar] Session ID upgrade already applied: {} -> {}",
                    old_session_id,
                    new_session_id
                );
                return true;
            }
            (true, true) => {
                ulog_error!(
                    "[sidecar] Refusing session ID upgrade because both identities exist: {} -> {}",
                    old_session_id,
                    new_session_id
                );
                return false;
            }
            (false, false) => return false,
            (true, false) => {}
        }

        let mut upgraded = false;

        // 1. Upgrade the mutable logical Session binding in sidecars HashMap.
        // `management_id` remains the immutable process-birth identity sent in
        // AGENTEAM_SIDECAR_ID, so management requests from this live process
        // remain valid across the rekey.
        // NOTE: Direct HashMap access (not insert_sidecar/remove_sidecar) because this is
        // a key rename, not a creation. Generation is migrated separately in step 2.
        if let Some(mut sidecar) = self.sidecars.remove(old_session_id) {
            // Update the session_id field in the sidecar itself
            sidecar.session_id = new_session_id.to_string();
            if let Some(ref binding) = replacement {
                sidecar.activity_binding.token = binding.token;
                sidecar.activity_binding.active_turn_origin = binding.active_turn_origin;
                sidecar.activity_binding.active_turn_id = binding.active_turn_id.clone();
                sidecar.activity_binding.pending_delegations = binding.pending_delegations.clone();
            }
            self.sidecars.insert(new_session_id.to_string(), sidecar);
            ulog_info!(
                "[sidecar] Upgraded sidecars HashMap: {} -> {}",
                old_session_id,
                new_session_id
            );
            upgraded = true;
        }

        // 2. Migrate generation counter
        if let Some(gen) = self.sidecar_generations.remove(old_session_id) {
            if let Some(binding) = replacement {
                self.session_activity.retire(old_session_id, gen);
                if let Some(report) = binding.report {
                    self.session_activity.record(new_session_id, gen, report);
                }
            } else {
                self.session_activity.rekey(old_session_id, new_session_id, gen);
            }
            self.sidecar_generations
                .insert(new_session_id.to_string(), gen);
        }

        // Note: deliberately NOT broadcasting a stop event for
        // (old_session_id, generation) here, even though the manager's key
        // has rotated. An earlier iteration did broadcast and Codex r4
        // caught the race: Message B may have already reused the OLD
        // ImConsumerHandle and registered an in-flight ReplySlot before the
        // upgrade (Message A's terminal triggered it); cancelling the old
        // entry mid-flight strands B's slot in a router whose consumer was
        // just terminated.
        //
        // The correctness invariant is upheld instead via
        // `ensure_im_consumer`'s reuse-path `is_live` check: the next message
        // (post-upgrade) sees `is_live(old_sid, gen) == false`, falls through
        // to cancel + respawn against new_session_id. In-flight slots on the
        // old entry continue draining naturally — the underlying sidecar
        // process is alive, SSE keeps flowing, terminal events still reach
        // the old router. After all slots terminate, the next ensure_im_consumer
        // call replaces the entry. No leak, no premature cancellation.

        // 3. Rekey retained recovery authority when this lower-level helper is
        // used outside the renderer's stricter healthy-source adoption path.
        if let Some(mut recovering) = self.recovering_sidecars.remove(old_session_id) {
            recovering.session_id = new_session_id.to_string();
            self.recovering_sidecars
                .insert(new_session_id.to_string(), recovering);
            ulog_info!(
                "[sidecar] Upgraded recovering sidecar identity: {} -> {}",
                old_session_id,
                new_session_id
            );
            upgraded = true;
        }

        if !upgraded {
            ulog_debug!(
                "[sidecar] No entries found for session {} to upgrade",
                old_session_id
            );
        }

        upgraded
    }

    /// Renderer adoption is idempotent only when the exact Tab owns the source
    /// identity or the already-migrated target identity.
    #[cfg(test)]
    pub fn upgrade_session_id_for_tab(
        &mut self,
        old_session_id: &str,
        new_session_id: &str,
        tab_id: &str,
    ) -> bool {
        let owner = SidecarOwner::Tab(tab_id.to_string());
        self.upgrade_session_id_for_desktop_owner(old_session_id, new_session_id, &owner)
    }

    pub(crate) fn desktop_session_migration_is_admissible(
        &self,
        session_id: &str,
        tab_id: &str,
    ) -> bool {
        self.active_session_has_exact_owners(session_id, &[SidecarOwner::Tab(tab_id.to_string())])
    }

    pub fn upgrade_session_id_for_desktop_owner(
        &mut self,
        old_session_id: &str,
        new_session_id: &str,
        owner: &SidecarOwner,
    ) -> bool {
        if !matches!(owner, SidecarOwner::Tab(_) | SidecarOwner::Companion(_)) {
            return false;
        }
        let expected = [owner.clone()];
        let old_recovering = self.recovering_sidecars.contains_key(old_session_id);
        let old_exists = self.sidecars.contains_key(old_session_id) || old_recovering;
        let new_exists = self.sidecars.contains_key(new_session_id)
            || self.recovering_sidecars.contains_key(new_session_id);

        if old_session_id == new_session_id {
            return new_exists && self.active_session_has_exact_owners(new_session_id, &expected);
        }
        if !old_exists && new_exists {
            return self.active_session_has_exact_owners(new_session_id, &expected);
        }
        if old_recovering {
            return false;
        }
        if new_exists || !self.active_session_has_exact_owners(old_session_id, &expected) {
            return false;
        }
        self.upgrade_session_id_unchecked(old_session_id, new_session_id, None)
    }

    pub fn session_id_upgrade_is_already_applied_for_tab(
        &self,
        old_session_id: &str,
        new_session_id: &str,
        tab_id: &str,
    ) -> bool {
        self.session_id_upgrade_is_already_applied_for_desktop_owner(
            old_session_id,
            new_session_id,
            &SidecarOwner::Tab(tab_id.to_string()),
        )
    }

    pub fn session_id_upgrade_is_already_applied_for_desktop_owner(
        &self,
        old_session_id: &str,
        new_session_id: &str,
        owner: &SidecarOwner,
    ) -> bool {
        if !matches!(owner, SidecarOwner::Tab(_) | SidecarOwner::Companion(_)) {
            return false;
        }
        let old_exists = self.sidecars.contains_key(old_session_id)
            || self.recovering_sidecars.contains_key(old_session_id);
        let new_exists = self.sidecars.contains_key(new_session_id)
            || self.recovering_sidecars.contains_key(new_session_id);
        !old_exists
            && new_exists
            && self.active_session_has_exact_owners(new_session_id, std::slice::from_ref(owner))
    }

    /// Move the current Tab and, when attached, its Channel execution lease.
    /// A durable peer binding survives restart/idle release without an Agent
    /// owner. Any other owner must stay on the source identity.
    pub(crate) fn surface_session_migration_is_admissible(
        &self,
        session_id: &str,
        tab_id: &str,
        session_key: &str,
    ) -> bool {
        self.active_session_has_exact_owners(session_id, &[SidecarOwner::Tab(tab_id.to_string())])
            || self.active_session_has_exact_owners(
                session_id,
                &[
                    SidecarOwner::Tab(tab_id.to_string()),
                    SidecarOwner::Agent(session_key.to_string()),
                ],
            )
    }

    #[cfg(test)]
    pub(crate) fn upgrade_session_id_for_surface_migration(
        &mut self,
        old_session_id: &str,
        new_session_id: &str,
        tab_id: &str,
        session_key: &str,
    ) -> bool {
        let old_exists = self.sidecars.contains_key(old_session_id)
            || self.recovering_sidecars.contains_key(old_session_id);
        let new_exists = self.sidecars.contains_key(new_session_id)
            || self.recovering_sidecars.contains_key(new_session_id);

        if old_session_id == new_session_id {
            return new_exists
                && self.surface_session_migration_is_admissible(
                    new_session_id,
                    tab_id,
                    session_key,
                );
        }
        if !old_exists && new_exists {
            return self.surface_session_migration_is_admissible(
                new_session_id,
                tab_id,
                session_key,
            );
        }
        if new_exists
            || !self.surface_session_migration_is_admissible(old_session_id, tab_id, session_key)
        {
            return false;
        }
        self.upgrade_session_id_unchecked(old_session_id, new_session_id, None)
    }

    /// Check if a session's Sidecar has an owner whose work remains bound to
    /// this session identity after a desktop Tab detaches.
    pub fn session_has_persistent_owners(&self, session_id: &str) -> bool {
        self.session_deletion_blocker(session_id, None).is_some()
    }

    /// During preflight ignore Tabs. At commit only the named Tabs may release.
    pub fn session_deletion_blocker(
        &self,
        session_id: &str,
        releasable_tabs: Option<&std::collections::HashSet<String>>,
    ) -> Option<&'static str> {
        self.session_owners(session_id)
            .find_map(|owner| match owner {
                SidecarOwner::Tab(id) => releasable_tabs
                    .filter(|ids| !ids.contains(id))
                    .map(|_| "tab"),
                SidecarOwner::Task(_) => Some("task"),
                SidecarOwner::Goal(_) => Some("goal"),
                SidecarOwner::BackgroundCompletion(_) => Some("active"),
                SidecarOwner::Companion(_) => Some("companion"),
                SidecarOwner::Agent(_) => Some("channel"),
            })
    }

    /// Snapshot the Session identities protected by non-Tab Sidecar owners.
    /// Renderer deletion affordances use this as a projection only; the
    /// in-lock `session_has_owners` check remains the mutation authority.
    pub fn persistent_owner_session_ids(&self) -> Vec<String> {
        let mut session_ids = self
            .sidecars
            .keys()
            .chain(self.recovering_sidecars.keys())
            .filter(|session_id| self.session_has_persistent_owners(session_id))
            .cloned()
            .collect::<Vec<_>>();
        session_ids.sort();
        session_ids.dedup();
        session_ids
    }

    /// Snapshot all currently tracked (active or recovering) session IDs,
    /// excluding the global sidecar. Used by startup stale-transcript
    /// reconciliation so active/recovering sessions are never touched.
    pub fn all_tracked_session_ids(&self) -> Vec<String> {
        let mut session_ids = self
            .sidecars
            .keys()
            .chain(self.recovering_sidecars.keys())
            .filter(|session_id| session_id.as_str() != GLOBAL_SIDECAR_ID)
            .cloned()
            .collect::<Vec<_>>();
        session_ids.sort();
        session_ids.dedup();
        session_ids
    }

    /// Snapshot active, recovering, AND lingering session IDs (excluding the
    /// global sidecar). Used as the exclusion set for `POST /sessions/reconcile-stale`
    /// so the Global Sidecar never mutates a transcript owned by a live lingering
    /// SessionSidecar (ISS-021 Redline 5: exclusion/accounting only, never
    /// re-injected as `<NETWORK_RESUME>`).
    pub fn all_tracked_and_lingering_ids(&self) -> Vec<String> {
        let mut session_ids = self
            .sidecars
            .keys()
            .chain(self.recovering_sidecars.keys())
            .chain(self.lingering_sidecars.keys())
            .filter(|session_id| session_id.as_str() != GLOBAL_SIDECAR_ID)
            .cloned()
            .collect::<Vec<_>>();
        session_ids.sort();
        session_ids.dedup();
        session_ids
    }

    /// Check if a session's Sidecar currently has a frontend surface owner.
    ///
    /// IM uses this as a runtime-only config hold signal: while a desktop Tab or
    /// floating companion is attached, subsequent IM turns must keep using the
    /// live Sidecar config instead of following Agent defaults changed elsewhere.
    pub fn session_has_frontend_owner(&self, session_id: &str) -> bool {
        self.session_owners(session_id)
            .any(|owner| matches!(owner, SidecarOwner::Tab(_) | SidecarOwner::Companion(_)))
    }

    /// Ownership is independent of process liveness: a dead Sidecar entry with
    /// owners is restartable and still protects the session transcript.
    pub fn session_has_owners(&self, session_id: &str) -> bool {
        self.session_owners(session_id).next().is_some()
    }

    /// A prepared Inbox lease keeps a process alive, but cannot by itself
    /// authorize an unpublished Session after every original owner is gone.
    pub(crate) fn session_has_owners_other_than(
        &self,
        session_id: &str,
        excluded: Option<&SidecarOwner>,
    ) -> bool {
        self.session_owners(session_id)
            .any(|owner| Some(owner) != excluded)
    }

    /// Main-window replacement needs the exact old Tab tokens, including a
    /// process currently being recovered. Other surface owners stay untouched.
    pub(crate) fn tab_owner_bindings(&self) -> Vec<(String, String)> {
        self.sidecars
            .keys()
            .chain(self.recovering_sidecars.keys())
            .flat_map(|session_id| {
                self.session_owners(session_id)
                    .filter_map(move |owner| match owner {
                        SidecarOwner::Tab(tab_id) => Some((session_id.clone(), tab_id.clone())),
                        _ => None,
                    })
            })
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect()
    }

    fn session_owners<'a>(&'a self, session_id: &'a str) -> impl Iterator<Item = &'a SidecarOwner> {
        self.sidecars
            .get(session_id)
            .into_iter()
            .flat_map(|sidecar| sidecar.owners.iter())
            .chain(
                self.recovering_sidecars
                    .get(session_id)
                    .into_iter()
                    .flat_map(|sidecar| sidecar.owners.iter()),
            )
    }

    /// Runtime identifier (`None` for builtin Claude Agent SDK, `Some(...)` for
    /// external CLIs such as `claude-code`, `codex`, `antigravity`) of a
    /// Session's live or recovering Sidecar.
    pub(crate) fn session_runtime(&self, session_id: &str) -> Option<Option<String>> {
        let sidecar = self
            .sidecars
            .get(session_id)
            .or_else(|| self.recovering_sidecars.get(session_id).map(|r| &**r))?;
        Some(sidecar.runtime.clone())
    }

    /// Owners and workspace of a Session's live or recovering Sidecar, for
    /// `network_resume` to classify work interrupted by the network.
    pub(crate) fn session_owners_and_workspace(
        &self,
        session_id: &str,
    ) -> Option<(Vec<SidecarOwner>, std::path::PathBuf)> {
        let sidecar = self
            .sidecars
            .get(session_id)
            .or_else(|| self.recovering_sidecars.get(session_id).map(|r| &**r))?;
        Some((
            self.session_owners(session_id).cloned().collect(),
            sidecar.workspace_path.clone(),
        ))
    }

    pub(crate) fn session_has_exact_owner(&self, session_id: &str, owner: &SidecarOwner) -> bool {
        self.session_owners(session_id)
            .any(|candidate| candidate == owner)
    }

    fn active_session_has_exact_owners(&self, session_id: &str, expected: &[SidecarOwner]) -> bool {
        if self.recovering_sidecars.contains_key(session_id) {
            return false;
        }
        let Some(sidecar) = self.sidecars.get(session_id) else {
            return false;
        };
        let expected = expected
            .iter()
            .cloned()
            .collect::<std::collections::HashSet<_>>();
        sidecar.owners == expected
    }
}

impl Default for SidecarManager {
    fn default() -> Self {
        Self::new()
    }
}

/// Ensure all processes are killed when manager is dropped
impl Drop for SidecarManager {
    fn drop(&mut self) {
        self.stop_all().finish();
    }
}

/// Thread-safe managed state wrapper
pub type ManagedSidecarManager = Arc<Mutex<SidecarManager>>;

/// Create a new managed sidecar manager
pub fn create_sidecar_manager() -> ManagedSidecarManager {
    Arc::new(Mutex::new(SidecarManager::new()))
}

// ============= Legacy compatibility types =============
// These are kept for backward compatibility during migration
//
// TODO(PRD 0.1.0): Remove legacy API after confirming all frontend code
// uses the new multi-instance API (startTabSidecar, stopTabSidecar, etc.)
//
// Legacy functions to remove:
// - start_sidecar, stop_sidecar, get_sidecar_status
// - restart_sidecar, ensure_sidecar_running, check_process_alive
// - cmd_start_sidecar, cmd_stop_sidecar, cmd_get_sidecar_status
// - cmd_get_server_url, cmd_restart_sidecar, cmd_ensure_sidecar_running
// - cmd_check_sidecar_alive

/// Legacy sidecar status (still used by existing commands)
#[derive(Debug, Clone, serde::Serialize)]
pub struct SidecarStatus {
    pub running: bool,
    pub port: u16,
    pub agent_dir: String,
}

/// Legacy managed sidecar type alias
pub type ManagedSidecar = ManagedSidecarManager;

/// Legacy function: create_sidecar_state -> create_sidecar_manager
pub fn create_sidecar_state() -> ManagedSidecar {
    create_sidecar_manager()
}

#[cfg(test)]
mod completion_claim_tests {
    use super::*;

    #[test]
    fn exact_owner_sweep_covers_temporary_multi_session_handover() {
        let mut manager = SidecarManager::new();
        let companion = SidecarOwner::Companion("floating-ball".to_string());
        manager.insert_test_ready_frontend_sidecar(
            "session-a",
            32001,
            SidecarOwner::Tab("tab-a".to_string()),
        );
        manager.insert_test_ready_frontend_sidecar(
            "session-b",
            32002,
            SidecarOwner::Tab("tab-b".to_string()),
        );
        assert!(manager.add_session_owner("session-a", companion.clone()));
        assert!(manager.add_session_owner("session-b", companion.clone()));

        let releases = manager.remove_owner_from_all_sessions(&companion);

        assert_eq!(releases.len(), 2);
        assert!(releases
            .iter()
            .all(|(_, release)| release.summary() == (true, false)));
        assert!(!manager.session_has_exact_owner("session-a", &companion));
        assert!(!manager.session_has_exact_owner("session-b", &companion));
        assert!(
            manager.session_has_exact_owner("session-a", &SidecarOwner::Tab("tab-a".to_string()))
        );
    }

    #[test]
    fn frontend_and_background_paths_consume_one_generation_claim() {
        let mut manager = SidecarManager::new();
        let frontend_owner = SidecarOwner::Tab("tab-a".to_string());
        let background_owner = SidecarOwner::BackgroundCompletion("session-a".to_string());
        manager.insert_test_ready_frontend_sidecar("session-a", 32001, frontend_owner.clone());
        assert!(manager.add_session_owner("session-a", background_owner.clone()));

        let frontend_binding = manager
            .resolve_session_sidecar_for_frontend_owner("session-a", &frontend_owner)
            .expect("frontend binding");
        let background_binding = manager
            .reusable_session_binding("session-a")
            .expect("background binding");

        assert!(manager
            .claim_frontend_session_completion(&frontend_binding, "session-a", "turn-1")
            .is_some());
        assert!(matches!(
            manager.release_background_owner_if_current(
                "session-a",
                &background_owner,
                background_binding,
                Some(("session-a", "turn-1")),
            ),
            BackgroundOwnerRelease::Released {
                sidecar_stopped: false,
                completion_claim: None,
                drain: None,
            }
        ));
        assert_eq!(
            manager
                .sidecars
                .get("session-a")
                .expect("live generation")
                .completion_claims,
            HashSet::from([("session-a".to_string(), "turn-1".to_string())])
        );
    }

    #[test]
    fn replacement_rejects_a_late_old_generation_claim() {
        let mut manager = SidecarManager::new();
        let owner = SidecarOwner::Tab("tab-a".to_string());
        manager.insert_test_ready_frontend_sidecar("session-a", 32001, owner.clone());
        let old_binding = manager
            .resolve_session_sidecar_for_frontend_owner("session-a", &owner)
            .expect("old binding");
        assert!(manager
            .claim_frontend_session_completion(&old_binding, "session-a", "turn-1")
            .is_some());

        manager.begin_session_sidecar_replacement("session-a");
        assert_eq!(
            manager
                .recovering_sidecars
                .get("session-a")
                .expect("retained old generation")
                .completion_claims
                .len(),
            1
        );
        manager.insert_test_ready_frontend_sidecar("session-a", 32002, owner.clone());
        manager
            .commit_ready_session_sidecar("session-a")
            .expect("replacement commit");

        assert!(manager
            .claim_frontend_session_completion(&old_binding, "session-a", "late-old-turn")
            .is_none());
        let new_binding = manager
            .resolve_session_sidecar_for_frontend_owner("session-a", &owner)
            .expect("new binding");
        assert!(manager
            .claim_frontend_session_completion(&new_binding, "session-a", "turn-1")
            .is_some());
    }

    #[test]
    fn pending_to_real_rekey_preserves_the_same_process_claim_authority() {
        let mut manager = SidecarManager::new();
        let owner = SidecarOwner::Tab("tab-a".to_string());
        manager.insert_test_ready_frontend_sidecar("pending-tab-a", 32001, owner.clone());
        let binding = manager
            .resolve_session_sidecar_for_frontend_owner("pending-tab-a", &owner)
            .expect("pending binding");

        assert!(manager.upgrade_session_id_for_tab("pending-tab-a", "session-real", "tab-a"));
        assert!(manager
            .claim_frontend_session_completion(&binding, "pending-tab-a", "turn-1")
            .is_none());
        assert!(manager
            .claim_frontend_session_completion(&binding, "session-real", "turn-1")
            .is_some());
    }

    #[test]
    fn session_process_source_is_manager_owned_and_follows_rekey() {
        let mut manager = SidecarManager::new();
        manager.insert_test_ready_frontend_sidecar(
            "pending-tab-a",
            32001,
            SidecarOwner::Tab("tab-a".to_string()),
        );
        let generation = manager
            .generation_for("pending-tab-a")
            .expect("current generation");
        let management_id = manager
            .sidecars
            .get("pending-tab-a")
            .expect("sidecar")
            .management_id
            .clone();

        assert_eq!(
            manager
                .resolve_session_process_source(&management_id, generation)
                .expect("pending binding")
                .product_session_id,
            "pending-tab-a",
        );
        assert!(manager.upgrade_session_id_for_tab("pending-tab-a", "session-real", "tab-a",));
        assert_eq!(
            manager
                .resolve_session_process_source(&management_id, generation)
                .expect("rekeyed binding")
                .product_session_id,
            "session-real",
        );
        assert!(manager
            .resolve_session_process_source(&management_id, generation + 1)
            .is_none());
        assert!(manager
            .resolve_session_process_source("another-process", generation)
            .is_none());
        // The knowledge API uses this same resolution for every read/write.
        manager.sidecar_generations.insert("session-real".into(), generation + 1);
        assert!(manager.resolve_session_process_source(&management_id, generation).is_none());
        assert_eq!(
            manager.resolve_session_process_source(&management_id, generation + 1)
                .expect("replacement generation").product_session_id,
            "session-real",
        );
    }

    #[test]
    fn session_activity_caller_is_bound_to_one_live_sidecar_generation() {
        use crate::session_activity::{ActivityReport, SessionActivity};

        let mut manager = SidecarManager::new();
        let owner = SidecarOwner::Tab("tab-a".to_owned());
        manager.insert_test_ready_frontend_sidecar("pending-tab-a", 32001, owner.clone());
        manager.insert_test_ready_frontend_sidecar(
            "other-session",
            32002,
            SidecarOwner::Tab("tab-b".to_owned()),
        );
        let old_token = manager.sidecars["pending-tab-a"].activity_binding.token;
        assert!(!manager.report_session_activity(&uuid::Uuid::new_v4(), ActivityReport::Running));
        assert!(manager.report_session_activity(&old_token, ActivityReport::WaitingForUser));
        assert_eq!(
            manager.session_activity.snapshot(),
            HashMap::from([("pending-tab-a".to_owned(), SessionActivity::WaitingForUser)]),
        );

        assert!(manager.upgrade_session_id_for_tab("pending-tab-a", "session-real", "tab-a"));
        assert_eq!(
            manager.session_activity.snapshot(),
            HashMap::from([("session-real".to_owned(), SessionActivity::WaitingForUser)]),
        );
        drop(manager.remove_sidecar("session-real"));
        assert!(manager.session_activity.snapshot().is_empty());

        manager.insert_test_ready_frontend_sidecar("session-real", 32003, owner);
        let current_token = manager.sidecars["session-real"].activity_binding.token;
        assert!(manager.report_session_activity(&current_token, ActivityReport::Running));
        assert!(!manager.report_session_activity(&old_token, ActivityReport::Error));
        assert_eq!(
            manager.session_activity.snapshot(),
            HashMap::from([("session-real".to_owned(), SessionActivity::Running)]),
        );
    }

    #[test]
    fn session_activity_rebind_rejects_reports_sampled_on_the_previous_conversation() {
        use crate::session_activity::{ActivityReport, SessionActivity};

        let mut manager = SidecarManager::new();
        let owner = SidecarOwner::Tab("tab-a".to_owned());
        manager.insert_test_ready_frontend_sidecar("previous", 32001, owner);
        let generation = manager.generation_for("previous").unwrap();
        let (old_token, new_token) = manager
            .reserve_activity_rebind("previous", "next", generation)
            .unwrap();

        assert!(manager.report_session_activity(&old_token, ActivityReport::Running));
        assert!(manager.report_session_activity(&new_token, ActivityReport::WaitingForUser));
        assert_eq!(
            manager.session_activity.snapshot(),
            HashMap::from([("previous".to_owned(), SessionActivity::Running)]),
        );

        assert!(manager.commit_desktop_runtime_rebind("previous", "next", "tab-a", None, generation));
        assert_eq!(manager.generation_for("next"), Some(generation));
        assert!(!manager.report_session_activity(&old_token, ActivityReport::Error));
        assert_eq!(
            manager.session_activity.snapshot(),
            HashMap::from([("next".to_owned(), SessionActivity::WaitingForUser)]),
        );
        assert!(manager.report_session_activity(&new_token, ActivityReport::Running));
        assert_eq!(
            manager.session_activity.snapshot(),
            HashMap::from([("next".to_owned(), SessionActivity::Running)]),
        );
    }

    #[test]
    fn session_activity_tracks_and_clears_active_turn_origin() {
        use crate::session_activity::{ActivityReport, TurnOriginKind};

        let mut manager = SidecarManager::new();
        manager.insert_test_ready_frontend_sidecar(
            "shared-main",
            32010,
            SidecarOwner::Tab("tab-a".to_owned()),
        );
        manager
            .sidecars
            .get_mut("shared-main")
            .unwrap()
            .owners
            .insert(SidecarOwner::Agent("agent-main".to_owned()));
        let generation = manager.generation_for("shared-main").unwrap();
        let management_id = manager.sidecars["shared-main"].management_id.clone();
        let token = manager.sidecars["shared-main"].activity_binding.token;

        // Initially idle -> no active turn origin.
        let initial = manager
            .resolve_session_process_source(&management_id, generation)
            .unwrap();
        assert!(initial.interactive);
        assert!(!initial.attended_desktop);
        assert_eq!(initial.active_turn_origin, None);

        // Desktop turn starts -> Desktop origin recorded.
        assert!(manager.report_session_activity_with_origin(
            &token,
            ActivityReport::Running,
            Some(TurnOriginKind::Desktop),
        ));
        assert_eq!(
            manager
                .resolve_session_process_source(&management_id, generation)
                .unwrap()
                .active_turn_origin,
            Some(TurnOriginKind::Desktop)
        );

        // Turn completes -> origin cleared (fail-closed).
        assert!(manager.report_session_activity_with_origin(
            &token,
            ActivityReport::Complete,
            None,
        ));
        assert_eq!(
            manager
                .resolve_session_process_source(&management_id, generation)
                .unwrap()
                .active_turn_origin,
            None
        );

        // IM group turn starts -> ImGroup origin recorded.
        assert!(manager.report_session_activity_with_origin(
            &token,
            ActivityReport::Running,
            Some(TurnOriginKind::ImGroup),
        ));
        assert_eq!(
            manager
                .resolve_session_process_source(&management_id, generation)
                .unwrap()
                .active_turn_origin,
            Some(TurnOriginKind::ImGroup)
        );
    }

    #[test]
    fn receipt_proof_follows_only_its_own_live_turn() {
        use crate::session_activity::{ActivityReport, InboxAuthority, TurnOriginKind};
        let mut manager = SidecarManager::new();
        manager.insert_test_ready_frontend_sidecar("parent", 32011, SidecarOwner::Tab("tab".into()));
        let generation = manager.generation_for("parent").unwrap();
        let token = manager.sidecars["parent"].activity_binding.token;
        let proof = InboxAuthority::Receipt {
            team: "team".into(),
            child: "child".into(),
            requests: vec!["request-1".into()],
        };
        assert!(manager.register_session_delegation("parent", generation, "receipt".into(), proof));
        assert!(manager.report_session_activity_with_context(&token, ActivityReport::Running,
            Some(TurnOriginKind::SessionInbox), Some("request")));
        assert_eq!(manager.active_receipt_team("parent", generation), None);
        assert!(manager.report_session_activity_with_context(&token, ActivityReport::Running,
            Some(TurnOriginKind::SessionInbox), Some("receipt")));
        assert_eq!(manager.active_receipt_team("parent", generation), Some("team"));
        assert!(manager.active_receipt("parent", generation, Some("other")).is_none());
        assert!(matches!(manager.active_receipt("parent", generation, Some("receipt")),
            Some(InboxAuthority::Receipt { child, requests, .. })
            if child == "child" && requests.as_slice() == ["request-1"]));
        assert_eq!(manager.active_receipt_team("parent", generation + 1), None);
        assert!(manager.report_session_activity_with_context(&token, ActivityReport::Complete, None, Some("receipt")));
        assert_eq!(manager.active_receipt_team("parent", generation), None);
    }

    #[test]
    fn active_delegation_binds_to_turn_id_without_cross_turn_bleed_or_premature_clear() {
        use crate::session_activity::{
            ActivityReport, DelegationProvenance, DelegationRootOrigin, TurnOriginKind,
        };

        let mut manager = SidecarManager::new();
        manager.insert_test_ready_frontend_sidecar(
            "mail-helper",
            32011,
            SidecarOwner::Tab("tab-a".to_owned()),
        );
        let generation = manager.generation_for("mail-helper").unwrap();
        let management_id = manager.sidecars["mail-helper"].management_id.clone();
        let token = manager.sidecars["mail-helper"].activity_binding.token;
        let delegation = DelegationProvenance {
            matter_root: None,
            root_origin: DelegationRootOrigin::Desktop,
            origin_team_agent_id: "team-butler".into(),
            hop: 1,
        };

        // 1. Target is already executing an UNTRUSTED SessionInbox turn (`msg-untrusted`).
        assert!(manager.report_session_activity_with_context(
            &token,
            ActivityReport::Running,
            Some(TurnOriginKind::SessionInbox),
            Some("msg-untrusted"),
        ));
        // A legitimate same-team delegation (`msg-delegated`) arrives and queues while busy.
        assert!(manager.register_session_delegation(
            "mail-helper",
            generation,
            "msg-delegated".into(),
            delegation.clone(),
        ));
        // The currently running untrusted turn MUST NOT inherit `msg-delegated`'s grant.
        assert_eq!(
            manager
                .resolve_session_process_source(&management_id, generation)
                .unwrap()
                .active_delegation,
            None,
            "untrusted in-flight SessionInbox turn must not borrow a queued delegation"
        );

        // Old untrusted turn finishes and goes idle -> queued `msg-delegated` grant survives!
        assert!(manager.report_session_activity_with_context(
            &token,
            ActivityReport::Complete,
            None,
            Some("msg-untrusted"),
        ));
        assert!(manager.report_session_activity_with_context(
            &token,
            ActivityReport::Idle,
            None,
            None,
        ));

        // 2. Now `msg-delegated` actually starts -> grant activates ONLY for `msg-delegated`.
        assert!(manager.report_session_activity_with_context(
            &token,
            ActivityReport::Running,
            Some(TurnOriginKind::SessionInbox),
            Some("msg-delegated"),
        ));
        assert_eq!(
            manager
                .resolve_session_process_source(&management_id, generation)
                .unwrap()
                .active_delegation,
            Some(delegation.clone())
        );

        // `msg-delegated` completes -> grant is consumed and cleared, never leaks to next turn.
        assert!(manager.report_session_activity_with_context(
            &token,
            ActivityReport::Complete,
            None,
            Some("msg-delegated"),
        ));
        assert!(manager.report_session_activity_with_context(
            &token,
            ActivityReport::Running,
            Some(TurnOriginKind::SessionInbox),
            Some("msg-delegated"),
        ));
        assert_eq!(
            manager
                .resolve_session_process_source(&management_id, generation)
                .unwrap()
                .active_delegation,
            None,
            "completed delegation must be consumed and not reusable"
        );

        // 3. Target busy with a non-inbox turn (Desktop) when `msg-queued-2` arrives and queues.
        assert!(manager.report_session_activity_with_context(
            &token,
            ActivityReport::Running,
            Some(TurnOriginKind::Desktop),
            Some("turn-desktop"),
        ));
        assert!(manager.register_session_delegation(
            "mail-helper",
            generation,
            "msg-queued-2".into(),
            delegation.clone(),
        ));
        assert_eq!(
            manager
                .resolve_session_process_source(&management_id, generation)
                .unwrap()
                .active_delegation,
            None
        );
        // Desktop turn ends with Error -> does NOT clear queued `msg-queued-2`.
        assert!(manager.report_session_activity_with_context(
            &token,
            ActivityReport::Error,
            None,
            Some("turn-desktop"),
        ));
        // Queued `msg-queued-2` starts -> receives its delegation grant.
        assert!(manager.report_session_activity_with_context(
            &token,
            ActivityReport::Running,
            Some(TurnOriginKind::SessionInbox),
            Some("msg-queued-2"),
        ));
        assert_eq!(
            manager
                .resolve_session_process_source(&management_id, generation)
                .unwrap()
                .active_delegation,
            Some(delegation)
        );
    }

    #[test]
    fn refused_session_activity_rebind_preserves_the_current_proof() {
        use crate::session_activity::{ActivityReport, SessionActivity};

        let mut manager = SidecarManager::new();
        manager.insert_test_ready_frontend_sidecar(
            "previous",
            32001,
            SidecarOwner::Tab("tab-a".to_owned()),
        );
        let generation = manager.generation_for("previous").unwrap();
        let (old_token, unused_token) = manager
            .reserve_activity_rebind("previous", "next", generation)
            .unwrap();
        assert!(manager.report_session_activity(&unused_token, ActivityReport::Error));
        manager.cancel_activity_rebind("previous", generation, unused_token);

        assert!(!manager.report_session_activity(&unused_token, ActivityReport::Error));
        assert!(manager.report_session_activity(&old_token, ActivityReport::WaitingForUser));
        assert_eq!(
            manager.session_activity.snapshot(),
            HashMap::from([("previous".to_owned(), SessionActivity::WaitingForUser)]),
        );
        assert!(!manager.commit_desktop_runtime_rebind("previous", "next", "tab-a", None, generation));
    }

    #[test]
    fn browser_projection_validates_exact_pending_process_without_rekeying_it() {
        let mut manager = SidecarManager::new();
        manager.insert_test_ready_frontend_sidecar(
            "pending-tab-a",
            32001,
            SidecarOwner::Tab("tab-a".to_string()),
        );
        let generation = manager.generation_for("pending-tab-a").unwrap();
        let management_id = manager
            .sidecars
            .get("pending-tab-a")
            .unwrap()
            .management_id
            .clone();

        assert!(manager
            .validate_browser_product_session_projection(
                "another-process",
                generation,
                "session-real",
            )
            .is_none());
        assert_eq!(
            manager.validate_browser_product_session_projection(
                &management_id,
                generation,
                "session-real",
            ),
            Some("pending-tab-a".to_string()),
        );
        assert!(manager.sidecars.contains_key("pending-tab-a"));
        assert!(!manager.sidecars.contains_key("session-real"));
    }

    #[test]
    fn tab_upgrade_rejects_an_unlisted_owner() {
        let mut manager = SidecarManager::new();
        manager.insert_test_ready_frontend_sidecar(
            "pending-tab-a",
            32001,
            SidecarOwner::Tab("tab-a".to_string()),
        );
        assert!(manager.add_session_owner(
            "pending-tab-a",
            SidecarOwner::Agent("agent:a:feishu:private:user".to_string())
        ));

        assert!(!manager.upgrade_session_id_for_tab("pending-tab-a", "session-real", "tab-a"));
        assert!(manager.sidecars.contains_key("pending-tab-a"));
        assert!(!manager.sidecars.contains_key("session-real"));
    }

    #[test]
    fn surface_upgrade_accepts_dormant_channel_binding_without_agent_lease() {
        for released_after_idle in [false, true] {
            let mut manager = SidecarManager::new();
            let key = "agent:a:openclaw:wecom:group:chat";
            let tab = SidecarOwner::Tab("tab-a".to_string());
            manager.insert_test_ready_frontend_sidecar("session-a", 32001, tab.clone());
            if released_after_idle {
                let agent = SidecarOwner::Agent(key.to_string());
                assert!(manager.add_session_owner("session-a", agent.clone()));
                let released = manager.remove_session_owner("session-a", &agent);
                assert!(released.removed);
                assert!(!released.stopped);
            }
            assert!(manager.surface_session_migration_is_admissible("session-a", "tab-a", key));
            assert!(manager.upgrade_session_id_for_surface_migration(
                "session-a",
                "session-b",
                "tab-a",
                key
            ));
            assert!(
                manager.active_session_has_exact_owners("session-b", std::slice::from_ref(&tab))
            );
            assert!(manager.upgrade_session_id_for_surface_migration(
                "session-b",
                "session-a",
                "tab-a",
                key
            ));
            assert!(manager.active_session_has_exact_owners("session-a", &[tab]));
        }
    }

    #[test]
    fn surface_upgrade_preserves_unrelated_owner_identities() {
        for extra in [
            SidecarOwner::Tab("other-tab".to_string()),
            SidecarOwner::Agent("other-peer".to_string()),
            SidecarOwner::Goal("goal".to_string()),
            SidecarOwner::Task("task".to_string()),
            SidecarOwner::Companion("companion".to_string()),
            SidecarOwner::BackgroundCompletion("turn".to_string()),
        ] {
            let mut manager = SidecarManager::new();
            manager.insert_test_ready_frontend_sidecar(
                "session-a",
                32001,
                SidecarOwner::Tab("tab-a".to_string()),
            );
            manager.add_session_owner("session-a", extra.clone());
            assert!(!manager.upgrade_session_id_for_surface_migration(
                "session-a",
                "session-b",
                "tab-a",
                "peer"
            ));
            assert!(manager.session_has_exact_owner("session-a", &extra));
            assert!(!manager.sidecars.contains_key("session-b"));
        }
    }

    #[test]
    fn surface_upgrade_rejects_recovering_source_without_changing_identity() {
        let mut manager = SidecarManager::new();
        manager.insert_test_ready_frontend_sidecar(
            "session-a",
            32001,
            SidecarOwner::Tab("tab-a".to_string()),
        );
        manager.begin_session_sidecar_replacement("session-a");
        assert!(!manager.upgrade_session_id_for_surface_migration(
            "session-a",
            "session-b",
            "tab-a",
            "peer",
        ));
        assert!(manager.recovering_sidecars.contains_key("session-a"));
        assert!(!manager.sidecars.contains_key("session-b"));
    }

    #[test]
    fn surface_upgrade_requires_exact_tab_and_agent_owners() {
        let mut manager = SidecarManager::new();
        let session_key = "agent:a:feishu:private:user";
        manager.insert_test_ready_frontend_sidecar(
            "session-a",
            32001,
            SidecarOwner::Tab("tab-a".to_string()),
        );
        assert!(
            manager.add_session_owner("session-a", SidecarOwner::Agent(session_key.to_string()))
        );

        assert!(manager.surface_session_migration_is_admissible("session-a", "tab-a", session_key));
        assert!(manager.upgrade_session_id_for_surface_migration(
            "session-a",
            "session-b",
            "tab-a",
            session_key
        ));
        assert!(!manager.sidecars.contains_key("session-a"));
        assert!(manager.sidecars.contains_key("session-b"));
    }

    #[test]
    fn binding_rotation_detaches_only_its_agent_from_a_shared_sidecar() {
        let mut manager = SidecarManager::new();
        let session_key = "agent:a:feishu:private:user";
        manager.insert_test_ready_frontend_sidecar(
            "session-a",
            32001,
            SidecarOwner::Agent(session_key.to_string()),
        );
        assert!(manager.add_session_owner("session-a", SidecarOwner::Tab("tab-a".to_string())));

        let release = manager
            .remove_session_owner("session-a", &SidecarOwner::Agent(session_key.to_string()));
        assert!(release.removed);
        assert!(!release.stopped);
        assert!(
            manager.session_has_exact_owner("session-a", &SidecarOwner::Tab("tab-a".to_string()))
        );
    }

    #[test]
    fn reclaimed_generations_leave_no_manager_owned_claims() {
        let mut manager = SidecarManager::new();
        let owner = SidecarOwner::Tab("tab-a".to_string());

        for index in 0..12 {
            let port = 32000 + index;
            manager.insert_test_ready_frontend_sidecar("session-a", port, owner.clone());
            let binding = manager
                .resolve_session_sidecar_for_frontend_owner("session-a", &owner)
                .expect("current binding");
            assert!(manager
                .claim_frontend_session_completion(&binding, "session-a", &format!("turn-{index}"),)
                .is_some());
            assert_eq!(
                manager
                    .sidecars
                    .values()
                    .map(|sidecar| sidecar.completion_claims.len())
                    .sum::<usize>(),
                1
            );

            drop(manager.remove_sidecar("session-a"));
            manager.clear_generation("session-a");
            assert!(manager.sidecars.is_empty());
            assert!(manager.recovering_sidecars.is_empty());
        }
    }

    #[test]
    fn only_desktop_surfaces_make_a_sidecar_attended() {
        use std::collections::HashSet;
        let set = |owners: &[SidecarOwner]| owners.iter().cloned().collect::<HashSet<_>>();
        let tab = SidecarOwner::Tab("t".into());
        let companion = SidecarOwner::Companion("c".into());
        let done = SidecarOwner::BackgroundCompletion("s".into());
        assert!(owners_are_attended_desktop(&set(std::slice::from_ref(&tab))));
        assert!(owners_are_attended_desktop(&set(std::slice::from_ref(&companion))));
        assert!(owners_are_attended_desktop(&set(&[
            tab.clone(),
            done.clone()
        ])));
        for shared in [
            SidecarOwner::Task("task".into()),
            SidecarOwner::Goal("goal".into()),
            SidecarOwner::Agent("agent:a:feishu:dm:1".into()),
        ] {
            assert!(!owners_are_attended_desktop(&set(&[shared.clone()])));
            assert!(
                !owners_are_attended_desktop(&set(&[tab.clone(), shared])),
                "a Tab also holding the process does not make unattended work attended"
            );
        }
        assert!(!owners_are_attended_desktop(&set(&[done])));
        assert!(!owners_are_attended_desktop(&set(&[])));
    }

    #[test]
    fn background_desktop_completion_allows_headless_desktop_finish_and_rejects_unattended_owners() {
        use std::collections::HashSet;
        let set = |owners: &[SidecarOwner]| owners.iter().cloned().collect::<HashSet<_>>();
        let tab = SidecarOwner::Tab("t".into());
        let companion = SidecarOwner::Companion("c".into());
        let done = SidecarOwner::BackgroundCompletion("s-desktop".into());

        assert!(owners_are_background_desktop_completion(&set(
            std::slice::from_ref(&done)
        )));
        assert!(owners_are_background_desktop_completion(&set(&[
            tab.clone(),
            done.clone()
        ])));
        assert!(owners_are_background_desktop_completion(&set(&[
            companion,
            done.clone()
        ])));
        assert!(!owners_are_background_desktop_completion(&set(&[tab])));
        assert!(!owners_are_background_desktop_completion(&set(&[])));

        for unattended in [
            SidecarOwner::Task("task-1".into()),
            SidecarOwner::Goal("goal-1".into()),
            SidecarOwner::Agent("agent:a:feishu:dm:1".into()),
        ] {
            assert!(
                !owners_are_background_desktop_completion(&set(&[
                    done.clone(),
                    unattended.clone()
                ])),
                "shared process with {unattended:?} must not qualify as background desktop completion"
            );
            assert!(!owners_are_background_desktop_completion(&set(&[
                unattended
            ])));
        }

        // End-to-end via SidecarManager::resolve_session_process_source
        let mut manager = SidecarManager::new();
        manager.insert_test_ready_frontend_sidecar("s-bg", 32109, done.clone());
        let sidecar = manager.sidecars.get("s-bg").unwrap();
        let mgmt_id = sidecar.management_id.clone();
        let generation = *manager.sidecar_generations.get("s-bg").unwrap();

        let source = manager
            .resolve_session_process_source(&mgmt_id, generation)
            .expect("background completion sidecar must resolve");
        assert!(!source.interactive);
        assert!(!source.attended_desktop);
        assert!(source.background_desktop_completion);
        assert!(source.is_desktop_turn_attended());

        // Adding any unattended owner immediately revokes background_desktop_completion.
        manager
            .sidecars
            .get_mut("s-bg")
            .unwrap()
            .owners
            .insert(SidecarOwner::Task("task-1".into()));
        let shared_source = manager
            .resolve_session_process_source(&mgmt_id, generation)
            .expect("shared sidecar must resolve");
        assert!(!shared_source.interactive);
        assert!(!shared_source.background_desktop_completion);
        assert!(!shared_source.is_desktop_turn_attended());

        drop(manager.remove_sidecar("s-bg"));
    }

    #[test]
    fn linger_pool_reclaims_exact_same_identity_and_rejects_cross_session_or_mismatched_workspace() {
        let mut manager = SidecarManager::new();
        manager.set_linger_policy_for_test(Duration::from_secs(240), 2);
        let owner = SidecarOwner::BackgroundCompletion("session-a".to_string());
        manager.insert_test_ready_frontend_sidecar("session-a", 32101, owner.clone());
        let orig_gen = manager.generation_for("session-a").expect("generation");
        let now = std::time::Instant::now();

        let release = manager.remove_session_owner("session-a", &owner);
        assert!(release.removed && release.stopped);
        let drain = release.drain.expect("last owner drain");
        drain.wait();
        let retired = manager.finish_unowned_session_retirement_with_linger(&drain, true, now);
        assert!(retired.is_empty());
        assert!(!manager.sidecars.contains_key("session-a"));
        assert!(!manager.is_live("session-a", orig_gen));
        assert_eq!(manager.linger_count(), 1);

        // Cross-session lookup must miss and preserve session-a in the linger pool.
        let builtin = RuntimeIdentity::new(None, None);
        assert!(matches!(
            manager.try_claim_lingering_sidecar(
                "session-other",
                std::path::Path::new("/tmp/sse-supervisor-test"),
                &builtin,
                now + Duration::from_secs(1),
            ),
            LingeringClaimOutcome::Miss
        ));
        assert_eq!(manager.linger_count(), 1);

        // Same session + same workspace + compatible runtime reclaims exact process & generation.
        match manager.try_claim_lingering_sidecar(
            "session-a",
            std::path::Path::new("/tmp/sse-supervisor-test"),
            &builtin,
            now + Duration::from_secs(5),
        ) {
            LingeringClaimOutcome::Claimed {
                port, generation, ..
            } => {
                assert_eq!(port, 32101);
                assert_eq!(generation, orig_gen);
            }
            _ => panic!("expected same-identity linger claim"),
        }
        assert_eq!(manager.linger_count(), 0);
        assert!(manager.is_live("session-a", orig_gen));
        manager.stop_all().finish();
    }

    #[test]
    fn linger_pool_evicts_lru_over_capacity_and_expires_after_ttl() {
        let mut manager = SidecarManager::new();
        manager.set_linger_policy_for_test(Duration::from_secs(180), 2);
        let base = std::time::Instant::now();

        for (idx, sid) in ["s1", "s2", "s3"].iter().enumerate() {
            let owner = SidecarOwner::Task(format!("task-{idx}"));
            manager.insert_test_ready_frontend_sidecar(sid, 32200 + idx as u16, owner.clone());
            let release = manager.remove_session_owner(sid, &owner);
            let drain = release.drain.expect("drain");
            drain.wait();
            let retired = manager.finish_unowned_session_retirement_with_linger(
                &drain,
                true,
                base + Duration::from_secs(idx as u64 * 10),
            );
            if idx < 2 {
                assert!(retired.is_empty());
            } else {
                // Capacity is 2, so s1 (oldest entered_at) is evicted immediately.
                assert_eq!(retired.len(), 1);
                assert_eq!(retired[0].session_id, "s1");
                drop(retired);
            }
        }
        assert_eq!(manager.linger_count(), 2);

        // At base + 195s: s2 (entered at +10s, expires +190s) expires; s3 (expires +200s) stays.
        let expired = manager.take_expired_lingering_sidecars(base + Duration::from_secs(195));
        assert_eq!(expired.len(), 1);
        assert_eq!(expired[0].session_id, "s2");
        drop(expired);
        assert_eq!(manager.linger_count(), 1);

        // Pending sessions must never enter linger.
        let pending_owner = SidecarOwner::Tab("tab-p".to_string());
        manager.insert_test_ready_frontend_sidecar("pending-tab-1", 32299, pending_owner.clone());
        let release = manager.remove_session_owner("pending-tab-1", &pending_owner);
        let drain = release.drain.expect("drain");
        drain.wait();
        let retired =
            manager.finish_unowned_session_retirement_with_linger(&drain, true, base);
        assert_eq!(retired.len(), 1);
        drop(retired);
        assert_eq!(manager.linger_count(), 1);

        manager.stop_all().finish();
        assert_eq!(manager.linger_count(), 0);
    }

    #[test]
    fn idle_tab_hibernation_succeeds_only_when_sole_tab_owner_and_idle() {
        let mut manager = SidecarManager::new();
        let tab_owner = SidecarOwner::Tab("tab-idle".to_string());
        manager.insert_test_ready_frontend_sidecar("session-idle", 33100, tab_owner);

        match manager.prepare_idle_tab_hibernation("session-idle", "tab-idle") {
            IdleTabHibernateAttempt::Hibernate(release) => {
                assert!(release.removed);
                assert!(release.stopped);
                let drain = release.drain.expect("retirement drain");
                drain.wait();
                let retired = manager.finish_unowned_session_retirement(&drain);
                assert_eq!(retired.len(), 1);
                drop(retired);
            }
            IdleTabHibernateAttempt::AlreadyStopped => panic!("expected Hibernate, got AlreadyStopped"),
            IdleTabHibernateAttempt::Refused(reason) => panic!("expected Hibernate, got Refused({reason})"),
        }

        assert!(matches!(
            manager.prepare_idle_tab_hibernation("session-idle", "tab-idle"),
            IdleTabHibernateAttempt::AlreadyStopped
        ));
    }

    #[test]
    fn idle_tab_hibernation_refuses_when_other_owner_or_busy_activity_present() {
        use crate::session_activity::ActivityReport;

        for extra_owner in [
            SidecarOwner::Tab("tab-other".to_string()),
            SidecarOwner::Companion("comp-1".to_string()),
            SidecarOwner::Task("task-1".to_string()),
            SidecarOwner::Goal("goal-1".to_string()),
            SidecarOwner::BackgroundCompletion("session-shared".to_string()),
            SidecarOwner::Agent("agent:a:weixin:dm:1".to_string()),
        ] {
            let mut manager = SidecarManager::new();
            let tab_owner = SidecarOwner::Tab("tab-bg".to_string());
            manager.insert_test_ready_frontend_sidecar("session-shared", 33110, tab_owner);
            assert!(manager.add_session_owner("session-shared", extra_owner.clone()));

            assert!(
                matches!(
                    manager.prepare_idle_tab_hibernation("session-shared", "tab-bg"),
                    IdleTabHibernateAttempt::Refused("other-active-owner")
                ),
                "expected refusal when extra owner {extra_owner:?} is present"
            );
            drop(manager.remove_sidecar("session-shared"));
        }

        for busy_report in [ActivityReport::Running, ActivityReport::WaitingForUser] {
            let mut manager = SidecarManager::new();
            let tab_owner = SidecarOwner::Tab("tab-busy".to_string());
            manager.insert_test_ready_frontend_sidecar("session-busy", 33120, tab_owner);
            let generation = manager.generation_for("session-busy").expect("generation");
            manager
                .session_activity
                .record("session-busy", generation, busy_report);

            assert!(
                matches!(
                    manager.prepare_idle_tab_hibernation("session-busy", "tab-busy"),
                    IdleTabHibernateAttempt::Refused("session-busy")
                ),
                "expected refusal for live activity {busy_report:?}"
            );
            drop(manager.remove_sidecar("session-busy"));
        }

        let mut manager = SidecarManager::new();
        let tab_owner = SidecarOwner::Tab("tab-a".to_string());
        manager.insert_test_ready_frontend_sidecar("session-wrong-tab", 33130, tab_owner);
        assert!(matches!(
            manager.prepare_idle_tab_hibernation("session-wrong-tab", "tab-b"),
            IdleTabHibernateAttempt::Refused("tab-not-owner")
        ));
        drop(manager.remove_sidecar("session-wrong-tab"));
    }

    #[test]
    fn all_tracked_and_lingering_ids_includes_lingering_pool() {
        let mut manager = SidecarManager::new();
        manager.insert_test_ready_frontend_sidecar(
            "session-active",
            33201,
            SidecarOwner::Tab("tab-1".to_string()),
        );
        manager.insert_test_ready_frontend_sidecar(
            "session-linger",
            33202,
            SidecarOwner::Tab("tab-2".to_string()),
        );
        let release = manager
            .remove_session_owner("session-linger", &SidecarOwner::Tab("tab-2".to_string()));
        let drain = release.drain.expect("drain");
        drain.wait();
        let retired = manager.finish_unowned_session_retirement_with_linger(
            &drain,
            true,
            std::time::Instant::now(),
        );
        assert!(retired.is_empty());
        assert!(manager.lingering_sidecars.contains_key("session-linger"));

        let tracked_only = manager.all_tracked_session_ids();
        assert_eq!(tracked_only, vec!["session-active".to_string()]);

        let tracked_and_lingering = manager.all_tracked_and_lingering_ids();
        assert_eq!(
            tracked_and_lingering,
            vec!["session-active".to_string(), "session-linger".to_string()]
        );

        let _ = manager.stop_all();
    }

    #[test]
    fn format_stop_all_summary_reports_all_four_buckets() {
        assert_eq!(
            format_stop_all_summary(2, 1, 3, 1),
            "Stopping all instances (active: 2, recovering: 1, lingering: 3, global: 1)"
        );
    }

    #[test]
    fn global_start_single_flight_shares_readiness_across_concurrent_waiters() {
        let sf = Arc::new(GlobalStartSingleFlight::new());
        let attempt = sf.begin_attempt();

        let waiter1 = {
            let sf = Arc::clone(&sf);
            std::thread::spawn(move || sf.wait_for_ready(Duration::from_secs(5)))
        };
        let waiter2 = {
            let sf = Arc::clone(&sf);
            std::thread::spawn(move || sf.wait_for_ready(Duration::from_secs(5)))
        };

        std::thread::sleep(Duration::from_millis(20));
        attempt.finish_ready(31415, 42);

        assert_eq!(waiter1.join().expect("waiter1 join"), Ok((31415, 42)));
        assert_eq!(waiter2.join().expect("waiter2 join"), Ok((31415, 42)));
    }
}

/// Legacy SidecarConfig with required agent_dir
#[derive(Debug, Clone)]
pub struct LegacySidecarConfig {
    #[allow(dead_code)]
    pub port: u16,
    pub agent_dir: PathBuf,
    #[allow(dead_code)]
    pub initial_prompt: Option<String>,
}
