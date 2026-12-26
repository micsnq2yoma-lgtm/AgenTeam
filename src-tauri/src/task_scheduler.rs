use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, TimeZone, Utc};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::RwLock;

use crate::cron_task::CronRunRecord;
use crate::task::task_protects_session_identity;
use crate::task::{
    task_protected_session_ids, EgressReplayClaimOutcome, EgressReplayClaimState, Task,
    TaskExecutionMode, TaskExecutionSettlement, TaskExecutionTerminalTransition,
    TaskExecutionTrigger, TaskListFilter, TaskStatus, TaskUpdateStatusInput, TransitionActor,
    TransitionSource,
};
use crate::task_trigger::{
    DetectorCancellation, DetectorInvocationCause, DetectorRunRequest, PendingTaskActivation,
    TaskActivationPayload, TriggerCommitDisposition,
};
use crate::{ulog_error, ulog_info, ulog_warn};

pub struct TaskSchedulerController {
    handles: Arc<RwLock<HashMap<String, tauri::async_runtime::JoinHandle<()>>>>,
    wakeups: Arc<RwLock<HashMap<String, Arc<tokio::sync::Notify>>>>,
    executions: ActiveExecutions,
    app_handle: Arc<RwLock<Option<AppHandle>>>,
    shutting_down: Arc<AtomicBool>,
    /// Reversible egress-parking latch (ISS-021 P0-1). Unlike permanent
    /// `shutting_down`, this is cleared by `resume_after_egress_unpark()`.
    egress_parked: Arc<AtomicBool>,
    // A stopped worker no longer owns an execution row. Retain its exact queue
    // while a failed durable interruption is retried before restricted park.
    interrupted_by_egress: tokio::sync::Mutex<HashMap<String, (String, Option<i64>)>>,
    /// Two-phase `(task_id, firing_id)` replay state for egress replay. A
    /// firing stays `Claimed` while dispatch is in flight and becomes
    /// `Completed` only after dispatch succeeds; a restart drops unfinished
    /// `Claimed` state so the firing can be retried instead of lost.
    replayed_egress_firings:
        tokio::sync::Mutex<HashMap<(String, String), EgressReplayClaimState>>,
    /// Optional store override used by tests and cancellation paths; production
    /// resolves the process-global TaskStore.
    task_store_override: Option<Arc<crate::task::TaskStore>>,
}

/// Outcome of parking interrupted tasks for egress restriction.
/// Settled items are ALWAYS returned even when a sibling task fails, preventing
/// mixed-success loss of already-settled tasks (ISS-021 P0-4).
#[derive(Debug, Clone, Default)]
pub struct EgressParkOutcome {
    pub settled: Vec<(String, EgressReplay)>,
    pub failures: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskTriggerCheckNowResult {
    pub outcome: Option<crate::task_trigger::TaskTriggerRuntimeOutcome>,
    pub state: crate::task_trigger::TaskTriggerRuntimeState,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct TaskStopOptions {
    pub caller_session_id: Option<String>,
    pub caller_execution_id: Option<String>,
    pub abort_current_turn: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct TaskStopOutcome {
    pub schedule_stopped: bool,
    pub current_turn_preserved: bool,
}

#[derive(Debug)]
struct ActiveTaskExecution {
    scheduled_at: Option<i64>,
    notification_policy: Option<crate::task::NotificationConfig>,
    queue_id: String,
    canceled: bool,
    /// ISS-045 Wave 1: set when the active turn stopped its own Task schedule
    /// (verified caller session + exact execution queue_id match). Keeps the
    /// active execution lease alive until the turn finishes naturally so
    /// execution_count and run history settle cleanly without self-killing.
    disarm_only: bool,
    session_id: Option<String>,
    pending_session_birth: Option<PendingSessionBirth>,
    state: TaskExecutionState,
    error: Option<String>,
    detector: Option<DetectorExecutionLifecycle>,
}

impl ActiveTaskExecution {
    fn is_running_session(&self, session_id: &str) -> bool {
        !self.canceled
            && self.state == TaskExecutionState::Running
            && self.session_id.as_deref() == Some(session_id)
    }
}

#[derive(Debug, Clone)]
struct DetectorExecutionLifecycle {
    cancellation: DetectorCancellation,
    done: Arc<AtomicBool>,
    notify: Arc<tokio::sync::Notify>,
}

impl DetectorExecutionLifecycle {
    fn new() -> Self {
        Self {
            cancellation: DetectorCancellation::new(),
            done: Arc::new(AtomicBool::new(false)),
            notify: Arc::new(tokio::sync::Notify::new()),
        }
    }

    fn finish(&self) {
        self.done.store(true, Ordering::SeqCst);
        // `notify_one` stores a permit when no waiter is registered. This
        // closes the done-check/notified-registration race in wait_finished;
        // there is only one lifecycle waiter per exact execution claim.
        self.notify.notify_one();
    }

    async fn wait_finished(&self) -> bool {
        loop {
            if self.done.load(Ordering::SeqCst) {
                return true;
            }
            if tokio::time::timeout(Duration::from_secs(8), self.notify.notified())
                .await
                .is_err()
            {
                return self.done.load(Ordering::SeqCst);
            }
        }
    }
}

/// Cancels a test-only Detector when the HTTP/Tauri request future disappears.
/// The detached worker still owns process settlement and exact-claim cleanup;
/// this guard only connects caller lifetime to the worker's cancellation token.
struct DetectorRequestCancellationGuard {
    cancellation: DetectorCancellation,
    armed: bool,
}

impl DetectorRequestCancellationGuard {
    fn new(cancellation: DetectorCancellation) -> Self {
        Self {
            cancellation,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for DetectorRequestCancellationGuard {
    fn drop(&mut self) {
        if self.armed {
            self.cancellation.cancel();
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskExecutionState {
    Checking,
    Running,
    Stopping,
    StopFailed,
}

impl TaskExecutionState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Checking => "checking",
            Self::Running => "running",
            Self::Stopping => "stopping",
            Self::StopFailed => "stop_failed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskExecutionProjection {
    pub state: TaskExecutionState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

struct ReservedExecutionSession {
    session_id: String,
    initialize_session: bool,
    // Hold birth authority until exact Runtime admission or metadata publication
    // lets another owner adopt this identity; never wait for a healthy disk.
    birth_lifecycle: Arc<crate::sidecar::SessionLifecycleGuard>,
}

struct PendingSessionBirth {
    session_id: String,
    _lifecycle: Arc<crate::sidecar::SessionLifecycleGuard>,
}

impl std::fmt::Debug for PendingSessionBirth {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("PendingSessionBirth")
            .field("session_id", &self.session_id)
            .finish_non_exhaustive()
    }
}

type ActiveExecutions = Arc<RwLock<HashMap<String, ActiveTaskExecution>>>;

pub(crate) type TaskControlGuard = crate::keyed_lifecycle::KeyedLifecycleGuard;

static TASK_CONTROL_LIFECYCLES: std::sync::OnceLock<
    crate::keyed_lifecycle::KeyedLifecycleRegistry,
> = std::sync::OnceLock::new();

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StartupPendingRecoveryPlan {
    Scheduler,
    ManualOneShot,
    None,
}

fn pending_execution_trigger(
    pending: &PendingTaskActivation,
) -> Result<TaskExecutionTrigger, String> {
    match pending.invocation_cause {
        DetectorInvocationCause::Scheduled => Ok(TaskExecutionTrigger::Scheduled),
        DetectorInvocationCause::CheckNow => Ok(TaskExecutionTrigger::Manual),
        DetectorInvocationCause::Test => {
            Err("test Detector invocation cannot own a pending Activation Event".to_string())
        }
    }
}

fn startup_pending_recovery_plan(
    task: &Task,
    pending: &PendingTaskActivation,
) -> StartupPendingRecoveryPlan {
    if task.deleted || task.continuity.revoked {
        return StartupPendingRecoveryPlan::None;
    }
    if task.status == TaskStatus::Running {
        return StartupPendingRecoveryPlan::Scheduler;
    }
    if pending.invocation_cause == DetectorInvocationCause::CheckNow
        && matches!(task.status, TaskStatus::Stopped | TaskStatus::Blocked)
    {
        return StartupPendingRecoveryPlan::ManualOneShot;
    }
    StartupPendingRecoveryPlan::None
}

fn detector_test_checkpoint_snapshot(
    state: &crate::task_trigger::TaskTriggerRuntimeState,
    checkpoint_override: Option<Option<serde_json::Map<String, serde_json::Value>>>,
) -> (
    u64,
    Option<serde_json::Map<String, serde_json::Value>>,
    Option<i64>,
) {
    match checkpoint_override {
        Some(checkpoint) => (0, checkpoint, None),
        None => (
            state.checkpoint_revision,
            state.checkpoint.clone(),
            state.checkpoint_updated_at,
        ),
    }
}

async fn ensure_run_now_outbox_clear(
    store: &crate::task::TaskStore,
    task: &Task,
) -> Result<(), String> {
    if task.effective_trigger().is_command()
        && store
            .read_trigger_state(&task.id)
            .await?
            .pending_activation
            .is_some()
    {
        return Err(
            "run-now is unavailable while an Activation Event is pending; wait for it to settle or stop the Task"
                .to_string(),
        );
    }
    Ok(())
}

pub(crate) async fn acquire_task_control(task_id: &str) -> TaskControlGuard {
    TASK_CONTROL_LIFECYCLES
        .get_or_init(crate::keyed_lifecycle::KeyedLifecycleRegistry::new)
        .acquire(&[task_id])
        .await
}

pub(crate) async fn try_acquire_task_control(task_id: &str) -> Option<TaskControlGuard> {
    TASK_CONTROL_LIFECYCLES
        .get_or_init(crate::keyed_lifecycle::KeyedLifecycleRegistry::new)
        .try_acquire(task_id)
        .await
}

impl TaskSchedulerController {
    fn new() -> Self {
        Self {
            handles: Arc::new(RwLock::new(HashMap::new())),
            wakeups: Arc::new(RwLock::new(HashMap::new())),
            executions: Arc::new(RwLock::new(HashMap::new())),
            app_handle: Arc::new(RwLock::new(None)),
            shutting_down: Arc::new(AtomicBool::new(false)),
            egress_parked: Arc::new(AtomicBool::new(false)),
            interrupted_by_egress: tokio::sync::Mutex::new(HashMap::new()),
            replayed_egress_firings: tokio::sync::Mutex::new(HashMap::new()),
            task_store_override: None,
        }
    }

    fn task_store(&self) -> Option<Arc<crate::task::TaskStore>> {
        self.task_store_override
            .clone()
            .or_else(|| crate::task::get_task_store().cloned())
    }

    pub async fn initialize(&self, handle: AppHandle) {
        *self.app_handle.write().await = Some(handle.clone());
        crate::task::notification_worker::start(handle.clone());
        let Some(store) = crate::task::get_task_store() else {
            ulog_error!("[task-scheduler] TaskStore is not initialized");
            return;
        };
        if let Some(knowledge) = handle.try_state::<Arc<crate::knowledge::store::KnowledgeStore>>()
        {
            crate::knowledge::curator_task::recover(knowledge.inner(), store).await;
        }
        let tasks = store
            .list(TaskListFilter {
                include_managed: Some(true),
                ..Default::default()
            })
            .await;

        for task in tasks {
            if task.managed_kind.as_deref() == Some(crate::task::MANAGED_KIND_KNOWLEDGE_CURATOR) {
                continue;
            }
            // Task outcome and Trigger outbox are two crash-durable files. A
            // matching receipt proves this event already entered a terminal
            // Runtime turn and its Task accounting committed; only the outbox
            // cleanup was interrupted. Reconcile it before arming any timer so
            // startup cannot re-admit the same event.
            let mut pending_activation = None;
            if task.effective_trigger().is_command() {
                match store.read_trigger_state(&task.id).await {
                    Ok(state) => {
                        if let Some(pending) = state.pending_activation.as_ref() {
                            if task.last_activation_event_id.as_deref()
                                == Some(pending.event.id.as_str())
                            {
                                if let Err(error) = store
                                    .settle_pending_activation(&task.id, &pending.event.id)
                                    .await
                                {
                                    ulog_error!(
                                        "[task-scheduler] failed to reconcile activation receipt task={}: {}",
                                        task.id,
                                        error
                                    );
                                    if task.status == TaskStatus::Running {
                                        let _ = block_task(
                                            store,
                                            &task,
                                            format!(
                                                "Activation Event recovery failed; retry required: {error}"
                                            ),
                                        )
                                        .await;
                                    }
                                    continue;
                                }
                            } else {
                                pending_activation = Some(pending.clone());
                            }
                        }
                    }
                    Err(error) => {
                        ulog_error!(
                            "[task-scheduler] failed to read trigger recovery state task={}: {}",
                            task.id,
                            error
                        );
                        if task.status == TaskStatus::Running {
                            let _ = block_task(
                                store,
                                &task,
                                format!("Trigger recovery state is unreadable: {error}"),
                            )
                            .await;
                        }
                        continue;
                    }
                }
            }
            if let Some(pending) = pending_activation {
                match startup_pending_recovery_plan(&task, &pending) {
                    StartupPendingRecoveryPlan::ManualOneShot => {
                        let task = task.clone();
                        let executions = Arc::clone(&self.executions);
                        let app_handle = Arc::clone(&self.app_handle);
                        let shutting_down = Arc::clone(&self.shutting_down);
                        tauri::async_runtime::spawn(async move {
                            if let Err(error) = dispatch_pending_activation(
                                &task,
                                pending,
                                &executions,
                                &app_handle,
                                shutting_down.as_ref(),
                                TaskExecutionTrigger::Manual,
                            )
                            .await
                            {
                                // Keep the durable outbox entry intact. A later
                                // restart or an explicit Stop can recover/cancel
                                // this one-shot without arming a timer or changing
                                // the stopped/blocked Task status.
                                ulog_error!(
                                    "[task-scheduler] check-now activation recovery failed task={}: {}",
                                    task.id,
                                    error
                                );
                            }
                        });
                        continue;
                    }
                    StartupPendingRecoveryPlan::Scheduler | StartupPendingRecoveryPlan::None => {}
                }
            }
            if task.status != TaskStatus::Running {
                continue;
            }
            if task.execution_mode == TaskExecutionMode::Loop {
                let _ = store
                    .update_status(TaskUpdateStatusInput {
                        id: task.id,
                        status: TaskStatus::Stopped,
                        message: Some("Legacy Loop tasks are retired".to_string()),
                        actor: TransitionActor::System,
                        source: Some(TransitionSource::Migration),
                    })
                    .await;
                continue;
            }
            if let Err(error) = self.start(&task.id).await {
                ulog_error!(
                    "[task-scheduler] failed to restore task {}: {}",
                    task.id,
                    error
                );
                let _ = block_task(
                    store,
                    &task,
                    format!("Task scheduler recovery failed: {error}"),
                )
                .await;
            }
        }
        let _ = handle.emit("task:scheduler-ready", serde_json::json!({}));
    }

    pub async fn start(&self, task_id: &str) -> Result<(), String> {
        let control = acquire_task_control(task_id).await;
        self.start_with_control_held(task_id, &control).await
    }

    pub(crate) async fn start_with_control_held(
        &self,
        task_id: &str,
        control: &TaskControlGuard,
    ) -> Result<(), String> {
        if self.shutting_down.load(Ordering::SeqCst) || self.egress_parked.load(Ordering::SeqCst) {
            return Err("Task scheduler is shutting down".to_string());
        }
        let store = crate::task::get_task_store()
            .ok_or_else(|| "task store not initialized".to_string())?;
        let task = store
            .get(task_id)
            .await
            .ok_or_else(|| format!("task not found: {task_id}"))?;
        if task.deleted || task.status != TaskStatus::Running {
            return Err(format!("task {task_id} is not running"));
        }
        validate_task_schedule(&task)?;

        let mut handles = self.handles.write().await;
        let execution = self.execution_projection(task_id).await;
        if execution.as_ref().is_some_and(|execution| {
            matches!(
                execution.state,
                TaskExecutionState::Stopping | TaskExecutionState::StopFailed
            )
        }) {
            let state = execution.expect("checked above").state;
            return Err(format!(
                "task {task_id} has an unresolved {} execution",
                state.as_str()
            ));
        }

        if let Some(existing) = handles.get(task_id) {
            if !existing.inner().is_finished() {
                return Ok(());
            }
            handles.remove(task_id);
        }
        if let Some(execution) = execution {
            return Err(format!(
                "task {task_id} has an unresolved {} execution",
                execution.state.as_str()
            ));
        }

        // Refresh system-owned instructions before any recovered timer can run.
        // Failure follows the existing start/recovery error path; never dispatch
        // a stale memory prompt after a failed upgrade.
        crate::memory_evolution::reconcile_prompt_before_start(store, &task, control).await?;

        let task_id_owned = task_id.to_string();
        let executions = Arc::clone(&self.executions);
        let app_handle = Arc::clone(&self.app_handle);
        let shutting_down = Arc::clone(&self.shutting_down);
        let wakeup = Arc::new(tokio::sync::Notify::new());
        self.wakeups
            .write()
            .await
            .insert(task_id.to_string(), Arc::clone(&wakeup));
        let handle = tauri::async_runtime::spawn(async move {
            run_scheduler_loop(
                task_id_owned.clone(),
                executions,
                app_handle,
                shutting_down,
                wakeup,
            )
            .await;
            ulog_info!("[task-scheduler] loop exited task={}", task_id_owned);
        });
        handles.insert(task_id.to_string(), handle);
        drop(handles);
        emit_cron_ui_event(
            &self.app_handle,
            "cron:scheduler-started",
            serde_json::json!({
                "taskId": task.id,
                "intervalMinutes": task.interval_minutes.unwrap_or(0),
                "executionCount": task.execution_count,
            }),
        )
        .await;
        ulog_info!("[task-scheduler] armed task={}", task_id);
        Ok(())
    }

    pub async fn stop(&self, task_id: &str) -> Result<(), String> {
        let control = acquire_task_control(task_id).await;
        self.stop_with_control_held(task_id, &control).await?;
        if let Some(store) = crate::task::get_task_store() {
            if store
                .get(task_id)
                .await
                .is_some_and(|task| task.effective_trigger().is_command())
            {
                store.cancel_pending_activation(task_id).await?;
            }
        }
        Ok(())
    }

    /// App-exit owner: close scheduler admission, cancel every exact active
    /// Detector/turn, and wait for process-tree settlement without canceling
    /// durable pending Activation Events needed after restart.
    pub async fn shutdown_all(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let task_ids: Vec<String> = self.executions.read().await.keys().cloned().collect();
        for task_id in task_ids {
            let control = acquire_task_control(&task_id).await;
            if let Err(error) = self.stop_with_control_held(&task_id, &control).await {
                ulog_error!(
                    "[task-scheduler] shutdown failed task={}: {}",
                    task_id,
                    error
                );
            }
        }
        self.abort_timers().await;
    }

    /// Capture every interrupted identity before one slow stop can delay its
    /// peers. Uses reversible `egress_parked` instead of permanent
    /// `shutting_down` so the scheduler resumes cleanly when egress recovers.
    pub async fn capture_egress_interruptions(&self) {
        let mut interrupted = self.interrupted_by_egress.lock().await;
        let mut executions = self.executions.write().await;
        self.egress_parked.store(true, Ordering::SeqCst);
        for (id, claim) in executions.iter_mut() {
            interrupted
                .entry(id.clone())
                .or_insert_with(|| (claim.queue_id.clone(), claim.scheduled_at));
            claim.canceled = true;
            claim.state = TaskExecutionState::Stopping;
            if let Some(detector) = claim.detector.as_ref() {
                detector.cancellation.cancel();
            }
        }
    }

    /// Reversibly park interrupted tasks for egress restriction without setting
    /// permanent `shutting_down = true`. Always returns every settled item even
    /// when another task fails (eliminating mixed-success drop).
    pub async fn park_for_egress_restriction(&self) -> EgressParkOutcome {
        self.capture_egress_interruptions().await;
        let mut interrupted = self.interrupted_by_egress.lock().await;
        let ids: Vec<_> = interrupted.keys().cloned().collect();
        let mut outcome = EgressParkOutcome::default();
        for id in ids {
            let control = acquire_task_control(&id).await;
            let Some((queue_id, scheduled_at)) = interrupted.get(&id).cloned() else {
                continue;
            };
            if let Err(error) = self.stop_with_control_held(&id, &control).await {
                outcome.failures.push(error);
                continue;
            }
            if let Some(store) = self.task_store() {
                match settle_interrupted_firing(store.as_ref(), &id, &queue_id, scheduled_at, &control).await
                {
                    Ok(Some(how)) => {
                        if let Some(ledger) = crate::work_ledger::global_work_ledger() {
                            let now_ms = chrono::Utc::now().timestamp_millis();
                            let _ = ledger.record_item(crate::work_ledger::WorkLedgerItem {
                                id: format!("task:{}:{}", id, how.firing_id()),
                                origin: crate::work_ledger::WorkOrigin::Automation,
                                item: crate::work_ledger::WorkItemKind::TaskFiring {
                                    task_id: id.clone(),
                                    firing_id: how.firing_id().to_string(),
                                    replay_mode: how.clone(),
                                },
                                state: crate::work_ledger::WorkItemState::Queued,
                                created_at_ms: now_ms,
                                updated_at_ms: now_ms,
                            });
                        }
                        outcome.settled.push((id.clone(), how));
                    }
                    Ok(None) => {}
                    Err(error) => {
                        outcome.failures.push(error);
                        continue;
                    }
                }
            }
            interrupted.remove(&id);
        }
        self.abort_timers().await;
        outcome
    }

    /// Re-open the scheduler after egress recovery and re-arm active timers.
    pub async fn resume_after_egress_unpark(&self) {
        if self.shutting_down.load(Ordering::SeqCst) {
            return;
        }
        self.egress_parked.store(false, Ordering::SeqCst);
        let Some(store) = self.task_store() else {
            return;
        };
        let tasks = store
            .list(TaskListFilter {
                include_managed: Some(true),
                ..Default::default()
            })
            .await;
        for task in tasks {
            if task.status == TaskStatus::Running
                && task.managed_kind.as_deref() != Some(crate::task::MANAGED_KIND_KNOWLEDGE_CURATOR)
            {
                if let Err(error) = self.start(&task.id).await {
                    ulog_warn!(
                        "[task-scheduler] failed to re-arm task {} after egress unpark: {}",
                        task.id,
                        error
                    );
                }
            }
        }
    }

    /// Strictly idempotent claim for replaying an egress-interrupted firing.
    /// Persists the `claimed` phase to the TaskStore before returning so a
    /// crash after dispatch cannot replay the same firing twice on restart.
    pub async fn claim_egress_replay_once(
        &self,
        task_id: &str,
        firing_id: &str,
    ) -> Result<bool, String> {
        Ok(matches!(
            self.claim_egress_replay_outcome(task_id, firing_id).await?,
            EgressReplayClaimOutcome::Claimed
        ))
    }

    async fn claim_egress_replay_outcome(
        &self,
        task_id: &str,
        firing_id: &str,
    ) -> Result<EgressReplayClaimOutcome, String> {
        if firing_id.is_empty() {
            return Ok(EgressReplayClaimOutcome::Claimed);
        }
        let mut replayed = self.replayed_egress_firings.lock().await;
        let key = (task_id.to_string(), firing_id.to_string());
        if let Some(state) = replayed.get(&key) {
            return Ok(match state {
                EgressReplayClaimState::Claimed => EgressReplayClaimOutcome::AlreadyClaimed,
                EgressReplayClaimState::Completed => EgressReplayClaimOutcome::AlreadyCompleted,
            });
        }
        if let Some(store) = self.task_store() {
            match store.claim_egress_replay_once(task_id, firing_id) {
                Ok(EgressReplayClaimOutcome::Claimed) => {}
                Ok(EgressReplayClaimOutcome::AlreadyClaimed) => {
                    replayed.insert(key, EgressReplayClaimState::Claimed);
                    return Ok(EgressReplayClaimOutcome::AlreadyClaimed);
                }
                Ok(EgressReplayClaimOutcome::AlreadyCompleted) => {
                    replayed.insert(key, EgressReplayClaimState::Completed);
                    return Ok(EgressReplayClaimOutcome::AlreadyCompleted);
                }
                Err(error) => return Err(error),
            }
        }
        replayed.insert(key, EgressReplayClaimState::Claimed);
        Ok(EgressReplayClaimOutcome::Claimed)
    }

    /// Persist the `completed` phase after dispatch returned `Ok(())`.
    async fn complete_egress_replay_claim(
        &self,
        task_id: &str,
        firing_id: &str,
    ) -> Result<(), String> {
        if firing_id.is_empty() {
            return Ok(());
        }
        let mut replayed = self.replayed_egress_firings.lock().await;
        if let Some(store) = self.task_store() {
            store.complete_egress_replay_claim(task_id, firing_id)?;
        }
        replayed.insert(
            (task_id.to_string(), firing_id.to_string()),
            EgressReplayClaimState::Completed,
        );
        Ok(())
    }

    /// Release a claimed replay key when dispatch failed so a later retry can run.
    async fn release_egress_replay_claim(&self, task_id: &str, firing_id: &str) {
        if firing_id.is_empty() {
            return;
        }
        let mut replayed = self.replayed_egress_firings.lock().await;
        replayed.remove(&(task_id.to_string(), firing_id.to_string()));
        if let Some(store) = self.task_store() {
            if let Err(error) = store.release_egress_replay_claim(task_id, firing_id) {
                ulog_warn!(
                    "[task-scheduler] failed to release persisted egress replay claim task={} firing_id={}: {}",
                    task_id,
                    firing_id,
                    error
                );
            }
        }
    }

    /// Idempotently replay one egress-interrupted firing keyed by `(task_id, firing_id)`.
    pub async fn replay_egress_firing(
        &self,
        task_id: &str,
        replay: &EgressReplay,
    ) -> Result<EgressReplayOutcome, String> {
        let firing_id = replay.firing_id();
        let claim = self
            .claim_egress_replay_outcome(task_id, firing_id)
            .await
            .map_err(|error| {
                format!("failed to persist egress replay claim for task {task_id}: {error}")
            })?;
        match claim {
            EgressReplayClaimOutcome::AlreadyCompleted => {
                ulog_info!(
                    "[task-scheduler] Skipping already-completed egress replay for task={} firing_id={}",
                    task_id,
                    firing_id
                );
                return Ok(EgressReplayOutcome::AlreadyCompleted);
            }
            EgressReplayClaimOutcome::AlreadyClaimed => {
                ulog_info!(
                    "[task-scheduler] Egress replay already in progress for task={} firing_id={}",
                    task_id,
                    firing_id
                );
                return Ok(EgressReplayOutcome::InProgress);
            }
            EgressReplayClaimOutcome::Claimed => {}
        }
        let result = match replay {
            EgressReplay::RunNow { .. } => self.trigger_now(task_id).await.map(|_| ()),
            EgressReplay::Rerun { .. } => match self.task_store() {
                Some(store) => crate::task_application::TaskApplication::new(store.as_ref(), None)
                    .rerun_ordinary(task_id)
                    .await
                    .map(|_| ())
                    .map_err(|error| error.to_string()),
                None => Err("task store not initialized".to_string()),
            },
        };
        match result {
            Ok(()) => {
                if let Err(error) = self.complete_egress_replay_claim(task_id, firing_id).await {
                    self.release_egress_replay_claim(task_id, firing_id).await;
                    return Err(format!(
                        "failed to persist completed egress replay claim for task {task_id}: {error}"
                    ));
                }
                Ok(EgressReplayOutcome::Executed)
            }
            Err(error) => {
                self.release_egress_replay_claim(task_id, firing_id).await;
                if is_permanent_egress_replay_error(&error) {
                    ulog_info!(
                        "[task-scheduler] Egress replay for task={} firing_id={} is permanently unreplayable ({}); settling",
                        task_id,
                        firing_id,
                        error
                    );
                    return Ok(EgressReplayOutcome::PermanentlyUnreplayable);
                }
                Err(error)
            }
        }
    }

    /// Legacy compatibility wrapper around `park_for_egress_restriction`.
    pub async fn shutdown_for_egress_restriction(
        &self,
    ) -> Result<Vec<(String, EgressReplay)>, String> {
        let outcome = self.park_for_egress_restriction().await;
        if outcome.failures.is_empty() {
            Ok(outcome.settled)
        } else {
            Err(outcome.failures.join("; "))
        }
    }

    async fn abort_timers(&self) {
        let mut handles = self.handles.write().await;
        for (_, handle) in handles.drain() {
            handle.abort();
        }
        self.wakeups.write().await.clear();
    }

    pub(crate) async fn stop_with_control_held(
        &self,
        task_id: &str,
        control: &TaskControlGuard,
    ) -> Result<(), String> {
        self.stop_with_control_held_and_options(task_id, control, &TaskStopOptions::default())
            .await
            .map(|_| ())
    }

    pub(crate) async fn stop_with_control_held_and_options(
        &self,
        task_id: &str,
        _control: &TaskControlGuard,
        options: &TaskStopOptions,
    ) -> Result<TaskStopOutcome, String> {
        // ISS-045 Wave 1: Self-Stop Disarm-Only.
        // Only when BOTH authenticated callerSessionId AND exact active
        // execution queue_id match (and abort_current_turn is false) do we
        // preserve the in-flight turn & its execution lease while disarming
        // future ticks immediately.
        let self_stop_disarm = if !options.abort_current_turn {
            match (
                options.caller_session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
                options.caller_execution_id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            ) {
                (Some(caller_session), Some(caller_exec)) => {
                    let mut executions = self.executions.write().await;
                    if let Some(execution) = executions.get_mut(task_id) {
                        if !execution.canceled
                            && execution.state == TaskExecutionState::Running
                            && execution.detector.is_none()
                            && execution.session_id.as_deref() == Some(caller_session)
                            && execution.queue_id == caller_exec
                        {
                            execution.disarm_only = true;
                            true
                        } else {
                            false
                        }
                    } else {
                        false
                    }
                }
                _ => false,
            }
        } else {
            false
        };

        if self_stop_disarm {
            let scheduler_handle = self.handles.write().await.remove(task_id);
            if let Some(wakeup) = self.wakeups.write().await.remove(task_id) {
                wakeup.notify_waiters();
            }
            if let Some(handle) = scheduler_handle {
                handle.abort();
            }
            let app_handle = self.app_handle.read().await.clone();
            if let Some(handle) = app_handle {
                let _ = handle.emit(
                    "cron:task-stopped",
                    serde_json::json!({
                        "taskId": task_id,
                        "scheduleStopped": true,
                        "currentTurnPreserved": true,
                    }),
                );
            }
            ulog_info!(
                "[task-scheduler] self-stop disarm-only task={} (schedule stopped, current turn & lease preserved)",
                task_id
            );
            return Ok(TaskStopOutcome {
                schedule_stopped: true,
                current_turn_preserved: true,
            });
        }

        let active = {
            let mut executions = self.executions.write().await;
            executions.get_mut(task_id).map(|execution| {
                execution.canceled = true;
                execution.disarm_only = false;
                execution.state = TaskExecutionState::Stopping;
                execution.error = None;
                if let Some(detector) = execution.detector.as_ref() {
                    detector.cancellation.cancel();
                }
                (
                    execution.queue_id.clone(),
                    execution.session_id.clone(),
                    execution.detector.clone(),
                )
            })
        };
        if active.is_some() {
            self.emit_execution_state(task_id).await;
        }
        let scheduler_handle = self.handles.write().await.remove(task_id);
        if let Some(wakeup) = self.wakeups.write().await.remove(task_id) {
            wakeup.notify_waiters();
        }
        // The timer loop must stop immediately. Its claimed execution is a
        // detached worker and is stopped below by exact queue identity.
        if let Some(handle) = scheduler_handle {
            handle.abort();
        }
        let task = match self.task_store() {
            Some(store) => store.get(task_id).await,
            None => None,
        };
        let app_handle = self.app_handle.read().await.clone();
        let detector_stopped = match active
            .as_ref()
            .and_then(|(_, _, detector)| detector.as_ref())
        {
            Some(detector) => detector.wait_finished().await,
            None => true,
        };
        let stop_result = if !detector_stopped {
            Err("Detector process tree did not confirm termination within 8 seconds".to_string())
        } else {
            match (&active, app_handle.as_ref(), task.as_ref()) {
                (Some((queue_id, active_session, _)), Some(handle), Some(task)) => {
                    let stopped = crate::task_execution::stop_task_turn(
                        handle,
                        task,
                        active_session.as_deref(),
                        queue_id,
                    )
                    .await;
                    if stopped.is_ok() {
                        crate::task_execution::release_task_sessions(
                            handle,
                            task,
                            active_session.as_deref(),
                        )
                        .await;
                    }
                    stopped
                }
                // Detector invocations have no Session turn to stop once the
                // Detector process itself has confirmed termination, regardless
                // of whether a TaskStore row or App handle is attached.
                (Some((_, _, Some(_))), _, _) => Ok(()),
                (Some(_), None, _) => Err("Task scheduler app handle is unavailable".to_string()),
                (Some(_), _, None) => Err(format!("task not found while stopping: {task_id}")),
                (None, Some(handle), Some(task)) => {
                    crate::task_execution::release_task_sessions(handle, task, None).await;
                    Ok(())
                }
                (None, _, _) => Ok(()),
            }
        };

        if let Err(error) = stop_result {
            let message = format!(
                "Task schedule is stopped, but the current turn could not be confirmed stopped: {error}"
            );
            let mut executions = self.executions.write().await;
            if let Some((queue_id, _, _)) = active.as_ref() {
                if let Some(execution) = executions
                    .get_mut(task_id)
                    .filter(|execution| execution.queue_id == *queue_id)
                {
                    execution.state = TaskExecutionState::StopFailed;
                    execution.error = Some(message.clone());
                }
            }
            drop(executions);
            self.emit_execution_state(task_id).await;
            ulog_error!("[task-scheduler] task={} {}", task_id, message);
            return Err(message);
        }

        if let Some((queue_id, _, _)) = active {
            release_execution(&self.executions, task_id, &queue_id).await;
            self.emit_execution_state(task_id).await;
        }
        if let Some(handle) = app_handle {
            let _ = handle.emit(
                "cron:task-stopped",
                serde_json::json!({ "taskId": task_id }),
            );
        }
        Ok(TaskStopOutcome {
            schedule_stopped: true,
            current_turn_preserved: false,
        })
    }

    pub async fn trigger_now(&self, task_id: &str) -> Result<String, String> {
        let store = crate::task::get_task_store()
            .ok_or_else(|| "task store not initialized".to_string())?;
        self.trigger_now_with_store(task_id, store).await
    }

    async fn trigger_now_with_store(
        &self,
        task_id: &str,
        store: &crate::task::TaskStore,
    ) -> Result<String, String> {
        let control = try_acquire_task_control(task_id).await.ok_or_else(|| {
            format!(
                "task {task_id} is stopping or changing scheduler state; retry after it settles"
            )
        })?;
        let task = store
            .get(task_id)
            .await
            .ok_or_else(|| format!("task not found: {task_id}"))?;
        if task.continuity.revoked {
            return Err(format!("task {task_id} is permanently revoked"));
        }
        if task.deleted {
            return Err(format!("task {task_id} is deleted"));
        }
        if !matches!(task.status, TaskStatus::Running | TaskStatus::Stopped) {
            return Err(format!(
                "task {task_id} is {}; run-now only supports running or stopped tasks",
                task.status.as_str()
            ));
        }
        ensure_run_now_outbox_clear(store, &task).await?;
        if self.app_handle.read().await.is_none() {
            return Err("task scheduler app handle is unavailable".to_string());
        }
        crate::memory_evolution::reconcile_prompt_before_start(store, &task, &control).await?;
        let queue_id =
            claim_execution_if_open(&self.executions, &self.shutting_down, task_id, None).await?;
        let reserved_session = match reserve_claimed_execution_session(
            &self.executions,
            store,
            &task,
            &queue_id,
            session_sidecars(&self.app_handle).await.as_ref(),
        )
        .await
        {
            Ok(Some(reserved_session)) => reserved_session,
            Ok(None) => {
                release_execution(&self.executions, task_id, &queue_id).await;
                return Err(format!("task {task_id} does not execute in a Session"));
            }
            Err(error) => {
                release_execution(&self.executions, task_id, &queue_id).await;
                return Err(error);
            }
        };
        self.emit_execution_state(task_id).await;

        let executions = Arc::clone(&self.executions);
        let app_handle = Arc::clone(&self.app_handle);
        let task_id = task.id;
        let session_id = reserved_session.session_id.clone();
        drop(control);
        tauri::async_runtime::spawn(async move {
            let claim = ExecutionClaimGuard::new(
                Arc::clone(&executions),
                Arc::clone(&app_handle),
                task_id.clone(),
                queue_id.clone(),
            );
            if let Err(error) = run_one_claimed(
                &task_id,
                &queue_id,
                &executions,
                &app_handle,
                TaskExecutionTrigger::Manual,
                Some(reserved_session),
                None,
            )
            .await
            {
                ulog_error!(
                    "[task-scheduler] immediate run failed task={}: {}",
                    task_id,
                    error
                );
            }
            claim.settle().await;
        });
        Ok(session_id)
    }

    /// Run a real command Detector check and commit its state. Activate enters
    /// the ordinary Task/SessionEngine path; unlike run-now this never bypasses
    /// the Detector and never moves the recurring timer anchor.
    pub async fn check_now(&self, task_id: &str) -> Result<TaskTriggerCheckNowResult, String> {
        let control = try_acquire_task_control(task_id).await.ok_or_else(|| {
            format!(
                "task {task_id} is stopping or changing scheduler state; retry after it settles"
            )
        })?;
        let store = crate::task::get_task_store()
            .ok_or_else(|| "task store not initialized".to_string())?;
        let task = store
            .get(task_id)
            .await
            .ok_or_else(|| format!("task not found: {task_id}"))?;
        if task.continuity.revoked {
            return Err(format!("task {task_id} is permanently revoked"));
        }
        if task.deleted {
            return Err(format!("task {task_id} is deleted"));
        }
        if !task.effective_trigger().is_command() {
            return Err(
                "check-now requires a command Detector; use run-now for always".to_string(),
            );
        }
        if !matches!(
            task.status,
            TaskStatus::Running | TaskStatus::Stopped | TaskStatus::Blocked
        ) {
            return Err(format!(
                "task {task_id} is {}; check-now supports running, stopped, or blocked tasks",
                task.status.as_str()
            ));
        }
        if task.status == TaskStatus::Running && end_condition_reached(&task) {
            let (committed, _) = store
                .update_status_with_task_control_held(
                    TaskUpdateStatusInput {
                        id: task.id.clone(),
                        status: TaskStatus::Done,
                        message: Some("Task end condition reached before check-now".to_string()),
                        actor: TransitionActor::System,
                        source: Some(TransitionSource::EndCondition),
                    },
                    &control,
                )
                .await?;
            if committed.status == TaskStatus::Blocked {
                return Err(format!("task {task_id} is waiting for completion evidence"));
            }
            return Err(format!(
                "task {task_id} has reached its end condition and was completed"
            ));
        }
        let current_state = store.read_trigger_state(task_id).await?;
        if current_state.pending_activation.is_some() {
            return Err(
                "check-now requires a fresh Detector invocation; settle or stop the pending Activation Event first"
                    .to_string(),
            );
        }
        let schedule_wakeup = self.wakeups.read().await.get(task_id).cloned();
        let (queue_id, detector) =
            claim_detector_invocation(&self.executions, &self.shutting_down, task_id, None).await?;

        let task_id_owned = task_id.to_string();
        let queue_id_owned = queue_id.clone();
        let store_for_worker = Arc::clone(store);
        let executions = Arc::clone(&self.executions);
        let app_handle = Arc::clone(&self.app_handle);
        let worker_wakeup = schedule_wakeup.clone();
        let worker = tauri::async_runtime::spawn(async move {
            let claim = ExecutionClaimGuard::new(
                Arc::clone(&executions),
                Arc::clone(&app_handle),
                task_id_owned.clone(),
                queue_id_owned.clone(),
            );
            emit_execution_state_event(&executions, &app_handle, &task_id_owned).await;
            let result = run_command_check_claimed(
                &task_id_owned,
                &queue_id_owned,
                &store_for_worker,
                &executions,
                &app_handle,
                CommandCheckInvocation {
                    cause: DetectorInvocationCause::CheckNow,
                    scheduled_at: None,
                    detector_lifecycle: detector,
                    detach_activation: true,
                    schedule_wakeup,
                    #[cfg(test)]
                    detector_result_override: None,
                },
            )
            .await;
            if result
                .as_ref()
                .is_ok_and(|result| result.activation_detached)
            {
                claim.transfer();
            } else {
                claim.settle().await;
                if let Some(wakeup) = worker_wakeup {
                    wakeup.notify_one();
                }
            }
            result
        });
        drop(control);
        worker
            .await
            .map_err(|error| format!("check-now worker failed: {error}"))??;
        let state = store.read_trigger_state(task_id).await?;
        Ok(TaskTriggerCheckNowResult {
            outcome: state.last_outcome,
            state,
        })
    }

    /// Execute a Task's command Detector with a read-only checkpoint snapshot.
    /// No Task/Trigger state, counter, Activation Event, Session, or AI turn is
    /// committed by this path.
    pub async fn test_trigger(
        &self,
        task_id: &str,
        checkpoint_override: Option<Option<serde_json::Map<String, serde_json::Value>>>,
    ) -> crate::task_trigger::DetectorRunResult {
        let control = match try_acquire_task_control(task_id).await {
            Some(control) => control,
            None => {
                return Err(crate::task_trigger::DetectorRunFailure::from_message(
                    "detector_busy",
                    format!("task {task_id} is busy"),
                ));
            }
        };
        let Some(store) = crate::task::get_task_store() else {
            return Err(crate::task_trigger::DetectorRunFailure::from_message(
                "task_store_unavailable",
                "task store not initialized",
            ));
        };
        let Some(task) = store.get(task_id).await else {
            return Err(crate::task_trigger::DetectorRunFailure::from_message(
                "task_not_found",
                format!("task not found: {task_id}"),
            ));
        };
        if task.deleted || task.continuity.revoked {
            return Err(crate::task_trigger::DetectorRunFailure::from_message(
                "task_deleted",
                format!("task {task_id} is deleted"),
            ));
        }
        if !task.effective_trigger().is_command() {
            return Err(crate::task_trigger::DetectorRunFailure::from_message(
                "detector_not_command",
                "test requires a command Detector",
            ));
        }
        let state = match store.read_trigger_state(task_id).await {
            Ok(state) => state,
            Err(error) => {
                return Err(crate::task_trigger::DetectorRunFailure::from_message(
                    "trigger_state_read_failed",
                    error,
                ));
            }
        };
        let Some(handle) = self.app_handle.read().await.clone() else {
            return Err(crate::task_trigger::DetectorRunFailure::from_message(
                "scheduler_unavailable",
                "task scheduler app handle is unavailable",
            ));
        };
        let (checkpoint_revision, checkpoint, checkpoint_updated_at) =
            detector_test_checkpoint_snapshot(&state, checkpoint_override);
        let request = DetectorRunRequest {
            task_id: task.id.clone(),
            workspace_path: task.workspace_path.clone(),
            trigger: task.effective_trigger(),
            cause: DetectorInvocationCause::Test,
            scheduled_at: None,
            checkpoint,
            checkpoint_revision,
            checkpoint_updated_at,
            source_grant: crate::brief_sources::detector_eligible(&task.tags),
        };
        let (queue_id, detector) =
            match claim_detector_invocation(&self.executions, &self.shutting_down, task_id, None).await {
                Ok(value) => value,
                Err(error) => {
                    return Err(crate::task_trigger::DetectorRunFailure::from_message(
                        "detector_busy",
                        error,
                    ));
                }
            };
        let mut request_guard =
            DetectorRequestCancellationGuard::new(detector.cancellation.clone());
        let worker = tauri::async_runtime::spawn(run_test_detector_claimed(
            task_id.to_string(),
            queue_id,
            Arc::clone(&self.executions),
            Arc::clone(&self.app_handle),
            handle,
            request,
            detector,
        ));
        drop(control);
        match worker.await {
            Ok(result) => {
                request_guard.disarm();
                result
            }
            Err(error) => Err(crate::task_trigger::DetectorRunFailure::from_message(
                "detector_worker_failed",
                format!("Detector test worker failed: {error}"),
            )),
        }
    }

    pub async fn test_trigger_spec(
        &self,
        owner_task_id: Option<String>,
        trigger: crate::task_trigger::TaskTrigger,
        workspace_path: String,
        checkpoint: Option<serde_json::Map<String, serde_json::Value>>,
        checkpoint_revision: u64,
        checkpoint_updated_at: Option<i64>,
    ) -> crate::task_trigger::DetectorRunResult {
        if let Err(error) = crate::task_trigger::validate_task_trigger(&trigger) {
            return Err(crate::task_trigger::DetectorRunFailure::from_message(
                "detector_spec_invalid",
                error,
            ));
        }
        if !trigger.is_command() {
            return Err(crate::task_trigger::DetectorRunFailure::from_message(
                "detector_not_command",
                "test requires a command Detector",
            ));
        }
        let task_control = if let Some(task_id) = owner_task_id.as_deref() {
            let Some(control) = try_acquire_task_control(task_id).await else {
                return Err(crate::task_trigger::DetectorRunFailure::from_message(
                    "detector_busy",
                    format!("task {task_id} is busy"),
                ));
            };
            let Some(store) = crate::task::get_task_store() else {
                return Err(crate::task_trigger::DetectorRunFailure::from_message(
                    "task_store_unavailable",
                    "task store not initialized",
                ));
            };
            let Some(task) = store.get(task_id).await else {
                return Err(crate::task_trigger::DetectorRunFailure::from_message(
                    "task_not_found",
                    format!("task not found: {task_id}"),
                ));
            };
            if task.deleted || task.continuity.revoked {
                return Err(crate::task_trigger::DetectorRunFailure::from_message(
                    "task_deleted",
                    format!("task {task_id} is deleted"),
                ));
            }
            Some(control)
        } else {
            None
        };
        let Some(handle) = self.app_handle.read().await.clone() else {
            return Err(crate::task_trigger::DetectorRunFailure::from_message(
                "scheduler_unavailable",
                "task scheduler app handle is unavailable",
            ));
        };
        let owner_id =
            owner_task_id.unwrap_or_else(|| format!("detector-spec-test:{}", uuid::Uuid::new_v4()));
        let (queue_id, detector) =
            match claim_detector_invocation(&self.executions, &self.shutting_down, &owner_id, None).await
            {
                Ok(claim) => claim,
                Err(error) => {
                    return Err(crate::task_trigger::DetectorRunFailure::from_message(
                        "detector_unavailable",
                        error,
                    ));
                }
            };
        let mut request_guard =
            DetectorRequestCancellationGuard::new(detector.cancellation.clone());
        let worker = tauri::async_runtime::spawn(run_test_detector_claimed(
            owner_id.clone(),
            queue_id,
            Arc::clone(&self.executions),
            Arc::clone(&self.app_handle),
            handle,
            DetectorRunRequest {
                task_id: owner_id,
                workspace_path,
                trigger,
                cause: DetectorInvocationCause::Test,
                scheduled_at: None,
                checkpoint,
                checkpoint_revision,
                checkpoint_updated_at,
                source_grant: false,
            },
            detector,
        ));
        drop(task_control);
        match worker.await {
            Ok(result) => {
                request_guard.disarm();
                result
            }
            Err(error) => Err(crate::task_trigger::DetectorRunFailure::from_message(
                "detector_worker_failed",
                format!("Detector spec test worker failed: {error}"),
            )),
        }
    }

    pub async fn reset_checkpoint(
        &self,
        task_id: &str,
    ) -> Result<crate::task_trigger::TaskTriggerRuntimeState, String> {
        let _control = try_acquire_task_control(task_id).await.ok_or_else(|| {
            format!("task {task_id} is stopping or changing Trigger state; retry after it settles")
        })?;
        if self.execution_projection(task_id).await.is_some() {
            return Err(format!(
                "task {task_id} has an unresolved execution; stop it before resetting checkpoint"
            ));
        }
        let store = crate::task::get_task_store()
            .ok_or_else(|| "task store not initialized".to_string())?;
        let task = store
            .get(task_id)
            .await
            .ok_or_else(|| format!("task not found: {task_id}"))?;
        if task.deleted {
            return Err(format!("task {task_id} is deleted"));
        }
        if !task.effective_trigger().is_command() {
            return Err("reset-checkpoint requires a command Detector".to_string());
        }
        let state = store.read_trigger_state(task_id).await?;
        if state.pending_activation.is_some() {
            return Err(
                "pending Activation Event must settle or be stopped before reset".to_string(),
            );
        }
        store.reset_trigger_checkpoint(task_id).await
    }

    pub async fn is_executing(&self, task_id: &str) -> bool {
        self.executions.read().await.contains_key(task_id)
    }

    pub async fn executing_snapshot(&self) -> HashSet<String> {
        self.executions.read().await.keys().cloned().collect()
    }

    pub async fn execution_projection(&self, task_id: &str) -> Option<TaskExecutionProjection> {
        self.executions
            .read()
            .await
            .get(task_id)
            .map(|execution| TaskExecutionProjection {
                state: execution.state,
                error: execution.error.clone(),
            })
    }

    pub(crate) async fn running_session_queue(
        &self,
        task_id: &str,
        session_id: &str,
    ) -> Option<String> {
        let runs = self.executions.read().await;
        let run = runs.get(task_id)?;
        run.is_running_session(session_id)
            .then(|| run.queue_id.clone())
    }

    pub(crate) fn pin_running_session(
        &self,
        task_id: &str,
        queue_id: &str,
        session_id: &str,
    ) -> Result<Option<impl Sized>, tokio::sync::TryLockError> {
        let guard = Arc::clone(&self.executions).try_read_owned()?;
        let matches = guard
            .get(task_id)
            .is_some_and(|run| run.queue_id == queue_id && run.is_running_session(session_id));
        Ok(matches.then_some(guard))
    }

    pub async fn execution_projections_snapshot(&self) -> HashMap<String, TaskExecutionProjection> {
        self.executions
            .read()
            .await
            .iter()
            .map(|(task_id, execution)| {
                (
                    task_id.clone(),
                    TaskExecutionProjection {
                        state: execution.state,
                        error: execution.error.clone(),
                    },
                )
            })
            .collect()
    }

    #[cfg(test)]
    pub(crate) async fn claim_execution_for_test(&self, task_id: &str) -> Result<String, String> {
        claim_execution(&self.executions, task_id).await
    }

    #[cfg(test)]
    pub(crate) async fn release_execution_for_test(&self, task_id: &str, queue_id: &str) {
        release_execution(&self.executions, task_id, queue_id).await;
    }

    pub async fn authorize_dispatch(&self, task_id: &str, queue_id: &str) -> bool {
        execution_is_authorized(&self.executions, task_id, queue_id).await
    }

    pub(crate) async fn authorizes_exact_session(
        &self,
        task_id: &str,
        queue_id: &str,
        session_id: &str,
    ) -> bool {
        self.executions
            .read()
            .await
            .get(task_id)
            .is_some_and(|execution| {
                execution.queue_id == queue_id
                    && !execution.canceled
                    && execution.session_id.as_deref() == Some(session_id)
            })
    }

    /// Commit an ordinary Task↔Session relation only after the exact Runtime
    /// queue accepted its first Task turn, then flush comments that were
    /// waiting for the first usable execution Session.
    pub async fn confirm_turn_admitted(
        &self,
        task_id: &str,
        queue_id: &str,
        session_id: &str,
    ) -> Result<bool, String> {
        let _control = acquire_task_control(task_id).await;
        if !self
            .authorizes_exact_session(task_id, queue_id, session_id)
            .await
        {
            return Ok(false);
        }
        let store = crate::task::get_task_store()
            .ok_or_else(|| "task store not initialized".to_string())?;
        wake::confirm(task_id, queue_id);
        // The exact Runtime admission confirms in-memory SessionStore birth.
        // Release before TaskStore/Inbox acquire this same lifecycle. Active
        // execution ownership continues to protect the Session from deletion.
        clear_pending_session_birth(&self.executions, task_id, queue_id, session_id).await;
        let (_, claimed_comments) = store
            .append_session_and_claim_pending_comments(task_id, session_id)
            .await?;
        if let Some(handle) = self.app_handle.read().await.clone() {
            if let Some(manager) = handle.try_state::<crate::sidecar::ManagedSidecarManager>() {
                crate::task_application::TaskApplication::new(store.as_ref(), None)
                    .deliver_claimed_comments(
                        &handle,
                        manager.inner(),
                        task_id,
                        session_id,
                        claimed_comments,
                    )
                    .await
                    .map_err(|error| error.to_string())?;
            }
        }
        Ok(true)
    }

    /// Publish the concrete Session currently used by a local managed Task
    /// batch. Exact queue authority gates the write, so a stop that wins first
    /// prevents later Session dispatch; once published, `/task/stop` can target
    /// the active SessionEngine turn.
    pub(crate) async fn notification_policy_for_execution(&self, task_id: &str, queue_id: &str, session: &str) -> Result<crate::task::NotificationConfig, String> {
        let active = self.executions.read().await;
        let execution = active.get(task_id).filter(|e| !e.canceled && e.queue_id == queue_id && e.session_id.as_deref() == Some(session)).ok_or("Task notification source execution is stale")?;
        execution.notification_policy.clone().ok_or_else(|| "Task notification execution snapshot unavailable".into())
    }

    pub(crate) async fn bind_execution_session(
        &self,
        task_id: &str,
        queue_id: &str,
        session_id: &str,
    ) -> bool {
        let mut active = self.executions.write().await;
        let Some(execution) = active.get_mut(task_id) else {
            return false;
        };
        if execution.queue_id != queue_id || execution.canceled {
            return false;
        }
        execution.session_id = Some(session_id.to_string());
        true
    }

    #[cfg(test)]
    async fn cancel_execution(&self, task_id: &str) {
        if let Some(execution) = self.executions.write().await.get_mut(task_id) {
            execution.canceled = true;
            execution.state = TaskExecutionState::Stopping;
        }
    }

    async fn emit_execution_state(&self, task_id: &str) {
        emit_execution_state_event(&self.executions, &self.app_handle, task_id).await;
    }

    #[cfg(test)]
    async fn wake_task_schedule(&self, task_id: &str) {
        if let Some(wakeup) = self.wakeups.read().await.get(task_id).cloned() {
            wakeup.notify_one();
        }
    }
}

#[cfg(test)]
async fn claim_execution(executions: &ActiveExecutions, task_id: &str) -> Result<String, String> {
    let mut active = executions.write().await;
    if active.contains_key(task_id) {
        return Err(format!("task {task_id} is already executing"));
    }
    let queue_id = uuid::Uuid::new_v4().to_string();
    active.insert(
        task_id.to_string(),
        ActiveTaskExecution {
            scheduled_at: None,
            notification_policy: None,
            queue_id: queue_id.clone(),
            canceled: false,
            disarm_only: false,
            session_id: None,
            pending_session_birth: None,
            state: TaskExecutionState::Running,
            error: None,
            detector: None,
        },
    );
    Ok(queue_id)
}

async fn claim_execution_if_open(
    executions: &ActiveExecutions,
    shutting_down: &AtomicBool,
    task_id: &str,
    scheduled_at: Option<i64>,
) -> Result<String, String> {
    let mut active = executions.write().await;
    if shutting_down.load(Ordering::SeqCst) {
        return Err("Task scheduler is shutting down".to_string());
    }
    if active.contains_key(task_id) {
        return Err(format!("task {task_id} is already executing"));
    }
    let queue_id = uuid::Uuid::new_v4().to_string();
    active.insert(
        task_id.to_string(),
        ActiveTaskExecution {
            scheduled_at,
            notification_policy: None,
            queue_id: queue_id.clone(),
            canceled: false,
            disarm_only: false,
            session_id: None,
            pending_session_birth: None,
            state: TaskExecutionState::Running,
            error: None,
            detector: None,
        },
    );
    if scheduled_at.is_some() {
        if let Some(ledger) = crate::work_ledger::global_work_ledger() {
            let now_ms = chrono::Utc::now().timestamp_millis();
            let _ = ledger.record_item(crate::work_ledger::WorkLedgerItem {
                id: format!("task:{task_id}:{queue_id}"),
                origin: crate::work_ledger::WorkOrigin::Automation,
                item: crate::work_ledger::WorkItemKind::TaskFiring {
                    task_id: task_id.to_string(),
                    firing_id: queue_id.clone(),
                    replay_mode: EgressReplay::RunNow {
                        firing_id: queue_id.clone(),
                    },
                },
                state: crate::work_ledger::WorkItemState::Dispatched,
                created_at_ms: now_ms,
                updated_at_ms: now_ms,
            });
        }
    }
    Ok(queue_id)
}

async fn claim_detector_invocation(
    executions: &ActiveExecutions,
    shutting_down: &AtomicBool,
    task_id: &str,
    scheduled_at: Option<i64>,
) -> Result<(String, DetectorExecutionLifecycle), String> {
    let mut active = executions.write().await;
    if shutting_down.load(Ordering::SeqCst) {
        return Err("Task scheduler is shutting down".to_string());
    }
    if active.contains_key(task_id) {
        return Err(format!("task {task_id} is already executing"));
    }
    let queue_id = uuid::Uuid::new_v4().to_string();
    let detector = DetectorExecutionLifecycle::new();
    active.insert(
        task_id.to_string(),
        ActiveTaskExecution {
            scheduled_at,
            notification_policy: None,
            queue_id: queue_id.clone(),
            canceled: false,
            disarm_only: false,
            session_id: None,
            pending_session_birth: None,
            state: TaskExecutionState::Checking,
            error: None,
            detector: Some(detector.clone()),
        },
    );
    Ok((queue_id, detector))
}

async fn claim_pending_activation(
    executions: &ActiveExecutions,
    shutting_down: &AtomicBool,
    task_id: &str,
    persisted_queue_id: Option<&str>,
    scheduled_at: Option<i64>,
) -> Result<PendingActivationClaim, String> {
    let mut active = executions.write().await;
    if shutting_down.load(Ordering::SeqCst) {
        return Err("Task scheduler is shutting down".to_string());
    }
    if let Some(existing) = active.get(task_id) {
        if persisted_queue_id == Some(existing.queue_id.as_str()) {
            return Ok(PendingActivationClaim::AlreadyOwned(
                existing.queue_id.clone(),
            ));
        }
        return Err(format!("task {task_id} is already executing"));
    }
    let queue_id = persisted_queue_id
        .map(str::to_string)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    active.insert(
        task_id.to_string(),
        ActiveTaskExecution {
            scheduled_at,
            notification_policy: None,
            queue_id: queue_id.clone(),
            canceled: false,
            disarm_only: false,
            session_id: None,
            pending_session_birth: None,
            state: TaskExecutionState::Running,
            error: None,
            detector: None,
        },
    );
    Ok(PendingActivationClaim::Claimed(queue_id))
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PendingActivationClaim {
    Claimed(String),
    /// The durable outbox queue is the exact same generation already owned by
    /// a detached check-now worker. Recovery must wait, never redispatch or
    /// treat this ordinary in-flight state as corruption.
    AlreadyOwned(String),
}

async fn wait_for_exact_execution_settlement(
    executions: &ActiveExecutions,
    shutting_down: &AtomicBool,
    task_id: &str,
    queue_id: &str,
) -> bool {
    loop {
        if shutting_down.load(Ordering::SeqCst) {
            return false;
        }
        let still_owned = executions
            .read()
            .await
            .get(task_id)
            .is_some_and(|execution| execution.queue_id == queue_id);
        if !still_owned {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn promote_detector_to_execution(
    executions: &ActiveExecutions,
    task_id: &str,
    queue_id: &str,
) -> Result<(), String> {
    let mut active = executions.write().await;
    let execution = active
        .get_mut(task_id)
        .filter(|execution| execution.queue_id == queue_id && !execution.canceled)
        .ok_or_else(|| "Detector invocation was canceled before activation dispatch".to_string())?;
    execution.detector = None;
    execution.state = TaskExecutionState::Running;
    Ok(())
}

async fn execution_is_authorized(
    executions: &ActiveExecutions,
    task_id: &str,
    queue_id: &str,
) -> bool {
    executions
        .read()
        .await
        .get(task_id)
        .is_some_and(|active| active.queue_id == queue_id && !active.canceled)
}

async fn session_sidecars(
    app_handle: &RwLock<Option<AppHandle>>,
) -> Option<crate::sidecar::ManagedSidecarManager> {
    app_handle
        .read()
        .await
        .as_ref()?
        .try_state::<crate::sidecar::ManagedSidecarManager>()
        .map(|manager| manager.inner().clone())
}

async fn reserve_claimed_execution_session(
    executions: &ActiveExecutions,
    store: &crate::task::TaskStore,
    task: &Task,
    queue_id: &str,
    manager: Option<&crate::sidecar::ManagedSidecarManager>,
) -> Result<Option<ReservedExecutionSession>, String> {
    if !crate::task_execution::uses_session_engine(task) {
        return Ok(None);
    }
    let selected_session_id = wake::freeze(
        crate::wake_policy::WakeTarget::FixedSession, &task.workspace_id, &task.workspace_path,
        &crate::task_execution::select_execution_session(task), 0, None,
    ).ok_or("Missing task execution session")?;
    // Deletion takes this same guard before checking durable/transient owners.
    // Hold it from the moment the execution publishes its Session identity,
    // through the durable Task binding and any required Session metadata
    // birth. `execute_task_with_reservation` releases it at that exact point.
    let selected_lifecycle =
        crate::sidecar::acquire_session_lifecycle(&[&selected_session_id]).await;
    let selected_materialized = if let Some(manager) = manager {
        crate::sidecar::session_lifecycle::session_exists_for_continuation(
            manager,
            &selected_session_id,
        )
    } else {
        session_metadata_exists(&selected_session_id).await
    };
    let selected_was_bound = crate::task::task_bound_session_ids(task)
        .iter()
        .any(|session_id| session_id == &selected_session_id);

    let (session_id, lifecycle, initialize_session) =
        if selected_was_bound && !selected_materialized {
            // A persisted binding whose SessionStore row was deleted is
            // historical identity, not permission to resurrect that UUID.
            // Rebind to a fresh identity while both old and new lifecycles are
            // fenced. The fresh UUID cannot already be visible to another
            // owner, so nested acquisition cannot invert an existing lock
            // order.
            let replacement_session_id = uuid::Uuid::new_v4().to_string();
            let replacement_lifecycle =
                crate::sidecar::acquire_session_lifecycle(&[&replacement_session_id]).await;
            store
                .rebind_missing_single_session_with_lifecycle_held(
                    &task.id,
                    &selected_session_id,
                    &replacement_session_id,
                )
                .await?
                .ok_or_else(|| {
                    "Task Session binding changed while reserving its replacement".to_string()
                })?;
            drop(selected_lifecycle);
            (replacement_session_id, replacement_lifecycle, true)
        } else {
            // An explicitly preselected Session is already a user-confirmed
            // relation. A freshly minted ordinary execution Session remains
            // transient until Runtime dispatch acceptance.
            if !selected_was_bound
                && task.preselected_session_id.as_deref() == Some(selected_session_id.as_str())
            {
                store
                    .append_session_with_lifecycle_held(&task.id, &selected_session_id)
                    .await?;
            }
            (
                selected_session_id,
                selected_lifecycle,
                !selected_materialized,
            )
        };
    let birth_lifecycle = Arc::new(lifecycle);
    {
        let mut active = executions.write().await;
        let Some(execution) = active.get_mut(&task.id) else {
            return Err("Task execution was canceled before Session dispatch".to_string());
        };
        if execution.queue_id != queue_id || execution.canceled {
            return Err("Task execution was canceled before Session dispatch".to_string());
        }
        execution.session_id = Some(session_id.clone());
        if initialize_session {
            // The exact execution generation, not its worker future, owns the
            // fail-closed metadata-birth authority. Worker abort/panic may
            // mark this generation StopFailed but cannot release the lease.
            execution.pending_session_birth = Some(PendingSessionBirth {
                session_id: session_id.clone(),
                _lifecycle: Arc::clone(&birth_lifecycle),
            });
        }
    }
    if initialize_session {
        observe_reserved_session_birth(
            Arc::clone(executions),
            task.id.clone(),
            queue_id.to_string(),
            session_id.clone(),
        );
    }
    Ok(Some(ReservedExecutionSession {
        session_id,
        initialize_session,
        birth_lifecycle,
    }))
}

async fn session_metadata_exists(session_id: &str) -> bool {
    let session_id = session_id.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        crate::sidecar::runtime_identity::resolve_session_runtime_identity_full(&session_id)
            .is_some()
    })
    .await
    .unwrap_or(false)
}

async fn clear_pending_session_birth(
    executions: &ActiveExecutions,
    task_id: &str,
    queue_id: &str,
    session_id: &str,
) -> bool {
    let mut active = executions.write().await;
    let Some(execution) = active
        .get_mut(task_id)
        .filter(|execution| execution.queue_id == queue_id)
    else {
        return false;
    };
    if execution
        .pending_session_birth
        .as_ref()
        .is_some_and(|pending| pending.session_id == session_id)
    {
        execution.pending_session_birth = None;
        true
    } else {
        false
    }
}

fn observe_reserved_session_birth(
    executions: ActiveExecutions,
    task_id: String,
    queue_id: String,
    session_id: String,
) {
    tauri::async_runtime::spawn(async move {
        let mut polls = 0_u32;
        loop {
            if session_metadata_exists(&session_id).await {
                clear_pending_session_birth(&executions, &task_id, &queue_id, &session_id).await;
                return;
            }
            let exact_generation_still_owns_birth = executions
                .read()
                .await
                .get(&task_id)
                .filter(|execution| execution.queue_id == queue_id)
                .and_then(|execution| execution.pending_session_birth.as_ref())
                .is_some_and(|pending| pending.session_id == session_id);
            if !exact_generation_still_owns_birth {
                return;
            }
            polls = polls.saturating_add(1);
            let delay_ms = if polls <= 50 { 20 } else { 250 };
            tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
        }
    });
}

async fn execute_task_with_reservation(
    handle: &AppHandle,
    task: &Task,
    queue_id: &str,
    executions: &ActiveExecutions,
    reservation: Option<ReservedExecutionSession>,
    activation: Option<TaskActivationPayload>,
) -> Result<crate::task_execution::TaskExecutionOutcome, crate::task_execution::TaskExecutionFailure>
{
    let Some(reservation) = reservation else {
        return crate::task_execution::execute_managed_task(handle, task, queue_id).await;
    };
    let ReservedExecutionSession {
        session_id,
        initialize_session,
        birth_lifecycle,
    } = reservation;
    let result = crate::task_execution::execute_task(
        handle,
        task,
        queue_id,
        session_id.clone(),
        initialize_session,
        birth_lifecycle,
        activation,
    )
    .await;
    if !result
        .as_ref()
        .is_ok_and(|outcome| outcome.termination_unconfirmed)
    {
        // Confirmed failure can retry as a new creator. Successful turns have
        // already materialized; clearing here is an idempotent fast path for
        // the observer. Ambiguous transport remains owned by the exact active
        // execution until metadata birth or confirmed stop removes it.
        clear_pending_session_birth(executions, &task.id, queue_id, &session_id).await;
    }
    result
}

/// Cleanup uses the reservation's existing identity decision, not the health of
/// the product index or the acceptance of only the most recent request.
fn should_retain_task_owner_after_attempt(
    task: &Task,
    session_id: Option<&str>,
    termination_unconfirmed: bool,
    turn_dispatched: bool,
    session_was_continuation: bool,
) -> bool {
    if termination_unconfirmed {
        return true;
    }
    let session_materialized = session_id.is_some_and(|value| {
        session_was_continuation
            || turn_dispatched
            || crate::sidecar::runtime_identity::resolve_session_runtime_identity_full(value)
                .is_some()
    });
    crate::task_execution::retain_owner_between_runs(task, session_materialized)
}

async fn release_task_owner_after_attempt(
    handle: &AppHandle,
    task: &Task,
    session_id: Option<&str>,
    termination_unconfirmed: bool,
    turn_dispatched: bool,
    session_was_continuation: bool,
) {
    if !should_retain_task_owner_after_attempt(
        task,
        session_id,
        termination_unconfirmed,
        turn_dispatched,
        session_was_continuation,
    ) {
        crate::task_execution::release_task_sessions(handle, task, session_id).await;
    }
}

async fn release_execution(executions: &ActiveExecutions, task_id: &str, queue_id: &str) {
    let mut active = executions.write().await;
    if let Some(execution) = active.get(task_id) {
        if execution.queue_id == queue_id {
            wake::release(task_id, queue_id);
            let was_canceled = execution.canceled;
            active.remove(task_id);
            drop(active);
            if let Some(store) = crate::task::get_task_store() {
                if let Some(task) = store.get(task_id).await {
                    store.release_terminal_worktree(&task);
                }
            }
            if !was_canceled {
                if let Some(ledger) = crate::work_ledger::global_work_ledger() {
                    let now_ms = chrono::Utc::now().timestamp_millis();
                    let _ = ledger.mark_settled(&format!("task:{task_id}:{queue_id}"), now_ms);
                }
            }
        }
    }
}

async fn retain_unconfirmed_execution(
    executions: &ActiveExecutions,
    task_id: &str,
    queue_id: &str,
    error: String,
) {
    let mut active = executions.write().await;
    if let Some(execution) = active
        .get_mut(task_id)
        .filter(|execution| execution.queue_id == queue_id)
    {
        execution.canceled = true;
        execution.state = TaskExecutionState::StopFailed;
        execution.error = Some(error);
    }
}

fn execution_authorizes_terminal_settlement(
    execution: &ActiveTaskExecution,
    queue_id: &str,
    termination_unconfirmed: bool,
) -> bool {
    execution.queue_id == queue_id
        && (!execution.canceled
            || (termination_unconfirmed && execution.state == TaskExecutionState::StopFailed))
}

fn activation_turn_was_admitted(
    activation: Option<&PendingTaskActivation>,
    outcome: Option<&crate::task_execution::TaskExecutionOutcome>,
) -> bool {
    activation.is_some() && outcome.is_some_and(|value| value.turn_dispatched)
}

async fn emit_execution_state_event(
    executions: &ActiveExecutions,
    app_handle: &RwLock<Option<AppHandle>>,
    task_id: &str,
) {
    let projection =
        executions
            .read()
            .await
            .get(task_id)
            .map(|execution| TaskExecutionProjection {
                state: execution.state,
                error: execution.error.clone(),
            });
    if let Some(handle) = app_handle.read().await.as_ref() {
        let _ = handle.emit(
            "cron:execution-state-changed",
            serde_json::json!({
                "taskId": task_id,
                "state": projection.as_ref().map(|value| value.state),
                "error": projection.and_then(|value| value.error),
            }),
        );
    }
}

struct ExecutionClaimGuard {
    executions: ActiveExecutions,
    app_handle: Arc<RwLock<Option<AppHandle>>>,
    task_id: String,
    queue_id: String,
    settled: bool,
}

impl ExecutionClaimGuard {
    fn new(
        executions: ActiveExecutions,
        app_handle: Arc<RwLock<Option<AppHandle>>>,
        task_id: String,
        queue_id: String,
    ) -> Self {
        Self {
            executions,
            app_handle,
            task_id,
            queue_id,
            settled: false,
        }
    }

    async fn settle(mut self) {
        let mut active = self.executions.write().await;
        let keep_for_stop_confirmation = active
            .get(&self.task_id)
            .filter(|execution| execution.queue_id == self.queue_id)
            .is_some_and(|execution| {
                matches!(
                    execution.state,
                    TaskExecutionState::Stopping | TaskExecutionState::StopFailed
                )
            });
        if !keep_for_stop_confirmation
            && active
                .get(&self.task_id)
                .is_some_and(|execution| execution.queue_id == self.queue_id)
        {
            active.remove(&self.task_id);
        }
        drop(active);
        if !keep_for_stop_confirmation {
            if let Some(store) = crate::task::get_task_store() {
                if let Some(task) = store.get(&self.task_id).await {
                    store.release_terminal_worktree(&task);
                }
            }
        }
        emit_execution_state_event(&self.executions, &self.app_handle, &self.task_id).await;
        self.settled = true;
    }

    /// Transfer exact-generation settlement to another guard created before
    /// this one leaves scope (used when check-now admits an AI turn but returns
    /// to the caller without waiting for Runtime terminal).
    fn transfer(mut self) {
        self.settled = true;
    }
}

impl Drop for ExecutionClaimGuard {
    fn drop(&mut self) {
        if self.settled {
            return;
        }
        let executions = Arc::clone(&self.executions);
        let app_handle = Arc::clone(&self.app_handle);
        let task_id = self.task_id.clone();
        let queue_id = self.queue_id.clone();
        tauri::async_runtime::spawn(async move {
            let mut active = executions.write().await;
            if let Some(execution) = active
                .get_mut(&task_id)
                .filter(|execution| execution.queue_id == queue_id)
            {
                execution.canceled = true;
                execution.state = TaskExecutionState::StopFailed;
                execution.error = Some(
                    "Task execution worker ended before lifecycle settlement; stop it before rerunning"
                        .to_string(),
                );
            }
            drop(active);
            emit_execution_state_event(&executions, &app_handle, &task_id).await;
        });
    }
}

async fn run_test_detector_claimed<R: tauri::Runtime>(
    owner_id: String,
    queue_id: String,
    executions: ActiveExecutions,
    app_handle: Arc<RwLock<Option<AppHandle>>>,
    handle: AppHandle<R>,
    request: DetectorRunRequest,
    detector: DetectorExecutionLifecycle,
) -> crate::task_trigger::DetectorRunResult {
    let claim = ExecutionClaimGuard::new(
        Arc::clone(&executions),
        Arc::clone(&app_handle),
        owner_id.clone(),
        queue_id,
    );
    emit_execution_state_event(&executions, &app_handle, &owner_id).await;
    let result =
        crate::task_trigger::run_command_detector(&handle, request, detector.cancellation.clone())
            .await;
    detector.finish();
    claim.settle().await;
    result
}

// One occurrence, including all of its wake retries.
#[derive(Default)]
struct WakeRound {
    last_park: Option<&'static str>,
}

impl WakeRound {
    async fn reload(task: &Task, store: &crate::task::TaskStore, shutdown: &AtomicBool) -> Option<Task> {
        if shutdown.load(Ordering::SeqCst) {
            return None;
        }
        store.get(&task.id).await.filter(|current| {
            !current.deleted && current.status == TaskStatus::Running
                && !shutdown.load(Ordering::SeqCst)
        })
    }

    fn check(&mut self, task: &Task, cooldown: Option<i64>, busy: bool, blocked: bool,
        detector: bool, started: Instant) -> crate::wake_policy::Decision {
        wake::timer(task, cooldown, None, busy && !detector, blocked && !detector,
            started, &mut self.last_park)
    }
}

async fn session_occupation(task: &Task, app_handle: &RwLock<Option<AppHandle>>) -> (bool, bool) {
    let Some(id) = crate::task_execution::reused_session(task) else {
        return (false, false);
    };
    let handle = app_handle.read().await;
    let Some(activity) = handle.as_ref().and_then(|app| {
        app.try_state::<Arc<crate::session_activity::SessionActivityRegistry>>()
    }) else {
        return (false, false);
    };
    (activity.is_live_busy(id), activity.interactive().iter().any(|block| block.session_id == id))
}

async fn release_denied_reservation(
    handle: Option<&AppHandle>,
    task: &Task,
    executions: &ActiveExecutions,
    queue_id: &str,
    reserved: &mut Option<ReservedExecutionSession>,
) {
    let Some(reservation) = reserved.take() else { return };
    let session_id = reservation.session_id;
    drop(reservation.birth_lifecycle);
    clear_pending_session_birth(executions, &task.id, queue_id, &session_id).await;
    if let Some(handle) = handle {
        release_task_owner_after_attempt(
            handle, task, Some(&session_id), false, false, !reservation.initialize_session,
        ).await;
    }
}

// Both futures are lazy. Starting and relinquishing the reservation are exclusive.
async fn admit_attempt(
    task: &Task, queue_id: &str, trigger: TaskExecutionTrigger, started: Instant,
    start: impl std::future::Future<Output=()>,
    release: impl std::future::Future<Output=()>,
) -> Result<wake::Permit, RunDisposition> {
    match wake::Permit::reserve(task, queue_id, trigger, started) {
        Ok(permit) => {
            start.await;
            Ok(permit)
        }
        Err(_) => {
            release.await;
            Err(RunDisposition::Continue)
        }
    }
}

async fn run_scheduler_loop(
    task_id: String,
    executions: ActiveExecutions,
    app_handle: Arc<RwLock<Option<AppHandle>>>,
    shutting_down: Arc<AtomicBool>,
    wakeup: Arc<tokio::sync::Notify>,
) {
    'schedule: loop {
        if shutting_down.load(Ordering::SeqCst) {
            return;
        }
        let Some(store) = crate::task::get_task_store() else {
            return;
        };
        let Some(task) = store.get(&task_id).await else {
            return;
        };
        if task.deleted || task.status != TaskStatus::Running {
            return;
        }
        if task.continuity.external_follow_up.is_none() && task.effective_trigger().is_command() {
            match store.read_trigger_state(&task.id).await {
                Ok(state) => {
                    if let Some(pending) = state.pending_activation {
                        let execution_trigger = match pending_execution_trigger(&pending) {
                            Ok(trigger) => trigger,
                            Err(error) => {
                                let transition = block_task(
                                    store,
                                    &task,
                                    format!("Trigger recovery state is invalid: {error}"),
                                )
                                .await;
                                if retry_running_scheduler_after_transition_failure(
                                    store, &task_id, &wakeup, transition,
                                )
                                .await
                                {
                                    continue;
                                }
                                return;
                            }
                        };
                        match dispatch_pending_activation(
                            &task,
                            pending,
                            &executions,
                            &app_handle,
                            &shutting_down,
                            execution_trigger,
                        )
                        .await
                        {
                            Ok(RunDisposition::Continue) => continue,
                            Ok(RunDisposition::Stop) => return,
                            Err(error) => {
                                let transition = block_task(
                                    store,
                                    &task,
                                    format!("Pending Activation Event recovery failed: {error}"),
                                )
                                .await;
                                if retry_running_scheduler_after_transition_failure(
                                    store, &task_id, &wakeup, transition,
                                )
                                .await
                                {
                                    continue;
                                }
                                return;
                            }
                        }
                    }
                }
                Err(error) => {
                    let transition = block_task(
                        store,
                        &task,
                        format!("Trigger state recovery failed: {error}"),
                    )
                    .await;
                    if retry_running_scheduler_after_transition_failure(
                        store, &task_id, &wakeup, transition,
                    )
                    .await
                    {
                        continue;
                    }
                    return;
                }
            }
        }
        if task.continuity.external_follow_up.is_none() && end_condition_reached(&task) {
            let transition = finish_task(
                store,
                &task,
                "Task end condition reached",
                TransitionSource::EndCondition,
            )
            .await;
            if retry_running_scheduler_after_transition_failure(
                store, &task_id, &wakeup, transition,
            )
            .await
            {
                continue;
            }
            return;
        }
        let target = match next_execution_at(&task) {
            Ok(Some(target)) => target,
            Ok(None) => return,
            Err(error) => {
                let transition = block_task(store, &task, error).await;
                if retry_running_scheduler_after_transition_failure(
                    store, &task_id, &wakeup, transition,
                )
                .await
                {
                    continue;
                }
                return;
            }
        };
        let started = Instant::now();
        if !sleep_until_wallclock_or_wakeup(target, &wakeup).await {
            continue;
        }
        let mut round = WakeRound::default();
        loop {
            let Some(current) = WakeRound::reload(&task, store, &shutting_down).await else {
                return;
            };
            let command = current.continuity.external_follow_up.is_none()
                && current.effective_trigger().is_command();
            let cooldown = if command {
                store.read_trigger_state(&current.id).await.ok().and_then(|state| state.backoff_until)
            } else { None };
            let (busy, blocked) = if command { (false, false) } else {
                session_occupation(&current, &app_handle).await
            };
            // A detector never needs a free target session. The task's own
            // execution claim still serializes overlapping checks.
            let occupied = executions.read().await.contains_key(&task_id);
            match round.check(&current, cooldown, busy || occupied, blocked, command && !occupied, started) {
                crate::wake_policy::Decision::Defer { until_ms } => {
                    if let Some(until) = Utc.timestamp_millis_opt(until_ms as i64).single() {
                        if !sleep_until_wallclock_or_wakeup(until, &wakeup).await {
                            continue 'schedule;
                        }
                        continue;
                    }
                    ulog_error!("[task-wake] invalid defer deadline task={} untilMs={}", task_id, until_ms);
                    return;
                }
                crate::wake_policy::Decision::Park { .. } => {
                    tokio::select! {
                        _ = wakeup.notified() => continue 'schedule,
                        _ = tokio::time::sleep(Duration::from_secs(5)) => {},
                    }
                    continue;
                }
                _ => break,
            }
        }

        let result = run_one(
            &task_id,
            &executions,
            &app_handle,
            &shutting_down,
            target.timestamp_millis(),
        )
        .await;
        match result {
            Ok(RunDisposition::Continue) => {}
            Ok(RunDisposition::Stop) => return,
            Err(error) => {
                ulog_error!("[task-scheduler] task={} run failed: {}", task_id, error);
                let transition = if let Some(current) = store
                    .get(&task_id)
                    .await
                    .filter(|current| current.status == TaskStatus::Running)
                {
                    block_task(
                        store,
                        &current,
                        format!("Task scheduler execution failed: {error}"),
                    )
                    .await
                } else {
                    Ok(())
                };
                if retry_running_scheduler_after_transition_failure(
                    store, &task_id, &wakeup, transition,
                )
                .await
                {
                    continue;
                }
                return;
            }
        }
    }
}

/// Keep this timer generation alive when a terminal status write failed and
/// the authoritative Task row is therefore still Running.
async fn retry_running_scheduler_after_transition_failure(
    store: &crate::task::TaskStore,
    task_id: &str,
    wakeup: &tokio::sync::Notify,
    transition: Result<(), String>,
) -> bool {
    let Err(error) = transition else {
        return false;
    };
    ulog_error!(
        "[task-scheduler] task={} terminal transition failed: {}",
        task_id,
        error
    );
    if !store
        .get(task_id)
        .await
        .is_some_and(|task| task.status == TaskStatus::Running)
    {
        return false;
    }
    tokio::select! {
        _ = tokio::time::sleep(Duration::from_secs(5)) => {}
        _ = wakeup.notified() => {}
    }
    true
}

enum RunDisposition {
    Continue,
    Stop,
}

struct CommandCheckResult {
    disposition: RunDisposition,
    /// The Detector claim was promoted and its exact queue ownership moved to
    /// a background AI-turn worker. The caller must not settle that claim.
    activation_detached: bool,
}

struct CommandCheckInvocation {
    cause: DetectorInvocationCause,
    scheduled_at: Option<i64>,
    detector_lifecycle: DetectorExecutionLifecycle,
    detach_activation: bool,
    /// The currently armed timer generation, when check-now is invoked for a
    /// running Task. Detached activation and every pre-detach exit both wake
    /// this exact scheduler without depending on the request future.
    schedule_wakeup: Option<Arc<tokio::sync::Notify>>,
    #[cfg(test)]
    detector_result_override: Option<crate::task_trigger::DetectorRunResult>,
}

impl CommandCheckResult {
    fn settled(disposition: RunDisposition) -> Self {
        Self {
            disposition,
            activation_detached: false,
        }
    }
}

async fn run_one(
    task_id: &str,
    executions: &ActiveExecutions,
    app_handle: &Arc<RwLock<Option<AppHandle>>>,
    shutting_down: &AtomicBool,
    scheduled_at: i64,
) -> Result<RunDisposition, String> {
    let control = acquire_task_control(task_id).await;
    let Some(store) = crate::task::get_task_store() else {
        return Err("task store not initialized".to_string());
    };
    let Some(task) = store.get(task_id).await else {
        return Ok(RunDisposition::Stop);
    };
    if task.deleted || task.status != TaskStatus::Running {
        return Ok(RunDisposition::Stop);
    }
    if task.continuity.external_follow_up.is_none() && task.effective_trigger().is_command() {
        let state = store.read_trigger_state(task_id).await?;
        if state
            .backoff_until
            .is_some_and(|backoff_until| backoff_until > Utc::now().timestamp_millis())
        {
            return Ok(RunDisposition::Continue);
        }
        if let Some(pending) = state.pending_activation {
            let execution_trigger = pending_execution_trigger(&pending)?;
            drop(control);
            return dispatch_pending_activation(
                &task,
                pending,
                executions,
                app_handle,
                shutting_down,
                execution_trigger,
            )
            .await;
        }
    }

    if task.continuity.external_follow_up.is_none() && task.effective_trigger().is_command() {
        let (queue_id, detector) =
            match claim_detector_invocation(executions, shutting_down, task_id, Some(scheduled_at)).await {
                Ok(claim) => claim,
                Err(_) => {
                    ulog_warn!("[task-scheduler] detector overlap skipped task={}", task_id);
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    return Ok(RunDisposition::Continue);
                }
            };
        emit_execution_state_event(executions, app_handle, task_id).await;
        drop(control);

        let task_id_owned = task_id.to_string();
        let queue_id_owned = queue_id.clone();
        let store_for_worker = Arc::clone(store);
        let executions = Arc::clone(executions);
        let app_handle = Arc::clone(app_handle);
        let worker = tauri::async_runtime::spawn(async move {
            let claim = ExecutionClaimGuard::new(
                Arc::clone(&executions),
                Arc::clone(&app_handle),
                task_id_owned.clone(),
                queue_id_owned.clone(),
            );
            let result = run_command_check_claimed(
                &task_id_owned,
                &queue_id_owned,
                &store_for_worker,
                &executions,
                &app_handle,
                CommandCheckInvocation {
                    cause: DetectorInvocationCause::Scheduled,
                    scheduled_at: Some(scheduled_at),
                    detector_lifecycle: detector,
                    detach_activation: false,
                    schedule_wakeup: None,
                    #[cfg(test)]
                    detector_result_override: None,
                },
            )
            .await;
            claim.settle().await;
            result.map(|result| result.disposition)
        });
        return worker
            .await
            .map_err(|error| format!("Detector worker failed: {error}"))?;
    }

    let queue_id = match claim_execution_if_open(executions, shutting_down, task_id, Some(scheduled_at)).await {
        Ok(queue_id) => queue_id,
        Err(_) => {
            ulog_warn!("[task-scheduler] overlap skipped task={}", task_id);
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            return Ok(RunDisposition::Continue);
        }
    };
    let reserved_session = match reserve_claimed_execution_session(
        executions,
        store,
        &task,
        &queue_id,
        session_sidecars(app_handle).await.as_ref(),
    )
    .await
    {
        Ok(reservation) => reservation,
        Err(error) => {
            release_execution(executions, task_id, &queue_id).await;
            return Err(error);
        }
    };
    emit_execution_state_event(executions, app_handle, task_id).await;
    drop(control);

    let task_id_owned = task_id.to_string();
    let queue_id_owned = queue_id.clone();
    let executions = Arc::clone(executions);
    let app_handle = Arc::clone(app_handle);
    let worker = tauri::async_runtime::spawn(async move {
        let claim = ExecutionClaimGuard::new(
            Arc::clone(&executions),
            Arc::clone(&app_handle),
            task_id_owned.clone(),
            queue_id_owned.clone(),
        );
        let result = run_one_claimed(
            &task_id_owned,
            &queue_id_owned,
            &executions,
            &app_handle,
            TaskExecutionTrigger::Scheduled,
            reserved_session,
            None,
        )
        .await;
        claim.settle().await;
        result
    });
    worker
        .await
        .map_err(|error| format!("task execution worker failed: {error}"))?
}

async fn run_command_check_claimed(
    task_id: &str,
    queue_id: &str,
    store: &crate::task::TaskStore,
    executions: &ActiveExecutions,
    app_handle: &Arc<RwLock<Option<AppHandle>>>,
    invocation: CommandCheckInvocation,
) -> Result<CommandCheckResult, String> {
    let CommandCheckInvocation {
        cause,
        scheduled_at,
        detector_lifecycle,
        detach_activation,
        schedule_wakeup,
        #[cfg(test)]
        detector_result_override,
    } = invocation;
    let Some(task) = store.get(task_id).await else {
        detector_lifecycle.finish();
        return Ok(CommandCheckResult::settled(RunDisposition::Stop));
    };
    let state = match store.read_trigger_state(task_id).await {
        Ok(state) => state,
        Err(error) => {
            detector_lifecycle.finish();
            return Err(error);
        }
    };
    #[cfg(test)]
    let run = if let Some(result) = detector_result_override {
        result
    } else {
        let handle = match app_handle.read().await.clone() {
            Some(handle) => handle,
            None => {
                detector_lifecycle.finish();
                return Err("task scheduler app handle is unavailable".to_string());
            }
        };
        crate::task_trigger::run_command_detector(
            &handle,
            DetectorRunRequest {
                task_id: task.id.clone(),
                workspace_path: task.workspace_path.clone(),
                trigger: task.effective_trigger(),
                cause,
                scheduled_at,
                checkpoint: state.checkpoint,
                checkpoint_revision: state.checkpoint_revision,
                checkpoint_updated_at: state.checkpoint_updated_at,
                source_grant: crate::brief_sources::detector_eligible(&task.tags),
            },
            detector_lifecycle.cancellation.clone(),
        )
        .await
    };
    #[cfg(not(test))]
    let run = {
        let handle = match app_handle.read().await.clone() {
            Some(handle) => handle,
            None => {
                detector_lifecycle.finish();
                return Err("task scheduler app handle is unavailable".to_string());
            }
        };
        crate::task_trigger::run_command_detector(
            &handle,
            DetectorRunRequest {
                task_id: task.id.clone(),
                workspace_path: task.workspace_path.clone(),
                trigger: task.effective_trigger(),
                cause,
                scheduled_at,
                checkpoint: state.checkpoint,
                checkpoint_revision: state.checkpoint_revision,
                checkpoint_updated_at: state.checkpoint_updated_at,
                source_grant: crate::brief_sources::detector_eligible(&task.tags),
            },
            detector_lifecycle.cancellation.clone(),
        )
        .await
    };
    // Stop/Delete wait for actual subprocess-tree shutdown, not for the later
    // TaskStore commit. Exact queue authorization fences that commit.
    detector_lifecycle.finish();

    let task_control = acquire_task_control(task_id).await;
    if !execution_is_authorized(executions, task_id, queue_id).await {
        return Ok(CommandCheckResult::settled(RunDisposition::Stop));
    }
    let Some(task) = store.get(task_id).await else {
        return Ok(CommandCheckResult::settled(RunDisposition::Stop));
    };
    if task.deleted
        || task.continuity.revoked
        || (cause == DetectorInvocationCause::Scheduled && task.status != TaskStatus::Running)
    {
        return Ok(CommandCheckResult::settled(RunDisposition::Stop));
    }

    match run {
        Ok(success) => {
            let committed = match store.commit_detector_success(&task, &success, cause).await {
                Ok(committed) => committed,
                Err(error) => {
                    if cause == DetectorInvocationCause::Scheduled {
                        let _ = block_task_with_control_held(
                            store,
                            &task,
                            format!("Detector state commit failed: {error}"),
                            &task_control,
                        )
                        .await;
                    }
                    return Err(error);
                }
            };
            emit_cron_ui_event(
                app_handle,
                "task:trigger-checked",
                serde_json::json!({
                    "taskId": task_id,
                    "outcome": committed.state.last_outcome,
                    "checkCount": committed.state.check_count,
                }),
            )
            .await;
            match committed.disposition {
                TriggerCommitDisposition::Quiet | TriggerCommitDisposition::Deduplicated => {
                    let mut updated = task.clone();
                    if cause == DetectorInvocationCause::Scheduled {
                        updated = match store
                            .record_scheduled_check_if_status(task_id, task.status)
                            .await?
                        {
                            Some(updated) => updated,
                            None => {
                                return Ok(CommandCheckResult::settled(RunDisposition::Stop));
                            }
                        };
                    }
                    if cause == DetectorInvocationCause::Scheduled
                        && detector_scheduled_terminal_status(
                            updated.execution_mode,
                            DetectorScheduledOutcome::QuietOrDeduplicated,
                        ) == Some(TaskStatus::Done)
                    {
                        finish_task_with_control_held(
                            store,
                            &updated,
                            "Task check completed without activation",
                            TransitionSource::EndCondition,
                            &task_control,
                        )
                        .await?;
                        return Ok(CommandCheckResult::settled(RunDisposition::Stop));
                    }
                    Ok(CommandCheckResult::settled(RunDisposition::Continue))
                }
                TriggerCommitDisposition::Activate => {
                    let pending = committed.pending_activation.ok_or_else(|| {
                        "activate commit did not return pending Activation Event".to_string()
                    })?;
                    if cause == DetectorInvocationCause::Scheduled
                        && session_occupation(&task, app_handle).await != (false, false)
                    {
                        // Checkpoint and activation are already durable. Let the scheduler
                        // wait on that exact event without holding task control or a queue.
                        return Ok(CommandCheckResult::settled(RunDisposition::Continue));
                    }
                    store
                        .bind_pending_activation_queue(task_id, &pending.event.id, queue_id)
                        .await?;
                    promote_detector_to_execution(executions, task_id, queue_id).await?;
                    let reserved_session = match reserve_claimed_execution_session(
                        executions,
                        store,
                        &task,
                        queue_id,
                        session_sidecars(app_handle).await.as_ref(),
                    )
                    .await
                    {
                        Ok(reservation) => reservation,
                        Err(error) => {
                            if cause == DetectorInvocationCause::Scheduled {
                                let _ = block_task_with_control_held(
                                    store,
                                    &task,
                                    format!("Activation dispatch reservation failed: {error}"),
                                    &task_control,
                                )
                                .await;
                            }
                            return Err(error);
                        }
                    };
                    emit_execution_state_event(executions, app_handle, task_id).await;
                    drop(task_control);
                    let execution_trigger = if cause == DetectorInvocationCause::Scheduled {
                        TaskExecutionTrigger::Scheduled
                    } else {
                        TaskExecutionTrigger::Manual
                    };
                    if detach_activation {
                        let task_id_owned = task_id.to_string();
                        let queue_id_owned = queue_id.to_string();
                        let executions = Arc::clone(executions);
                        let app_handle = Arc::clone(app_handle);
                        // Establish the replacement owner before transferring the
                        // caller's claim. If the spawned future is cancelled before
                        // its first poll, Drop still surfaces the unsettled execution.
                        let claim = ExecutionClaimGuard::new(
                            Arc::clone(&executions),
                            Arc::clone(&app_handle),
                            task_id_owned.clone(),
                            queue_id_owned.clone(),
                        );
                        tauri::async_runtime::spawn(async move {
                            let result = run_one_claimed(
                                &task_id_owned,
                                &queue_id_owned,
                                &executions,
                                &app_handle,
                                execution_trigger,
                                reserved_session,
                                Some(pending),
                            )
                            .await;
                            if let Err(error) = result.as_ref() {
                                ulog_error!(
                                    "[task-scheduler] check-now activation failed task={}: {}",
                                    task_id_owned,
                                    error
                                );
                            }
                            claim.settle().await;
                            // The ordinary timer loop may be asleep at a
                            // distant target. Every detached activation result
                            // invalidates that sleep generation: terminal
                            // outcomes must retire it before rerun, successful
                            // recurring outcomes must recalculate the next
                            // target, and errors may leave a durable pending
                            // event for the loop to recover.
                            if let Some(wakeup) = schedule_wakeup {
                                wakeup.notify_one();
                            }
                        });
                        Ok(CommandCheckResult {
                            disposition: RunDisposition::Continue,
                            activation_detached: true,
                        })
                    } else {
                        run_one_claimed(
                            task_id,
                            queue_id,
                            executions,
                            app_handle,
                            execution_trigger,
                            reserved_session,
                            Some(pending),
                        )
                        .await
                        .map(CommandCheckResult::settled)
                    }
                }
            }
        }
        Err(failure) => {
            let state = match store
                .commit_detector_failure(task_id, (*failure.error).clone())
                .await
            {
                Ok(state) => state,
                Err(error) => {
                    if cause == DetectorInvocationCause::Scheduled {
                        let _ = block_task_with_control_held(
                            store,
                            &task,
                            format!("Detector failure state commit failed: {error}"),
                            &task_control,
                        )
                        .await;
                    }
                    return Err(error);
                }
            };
            let mut updated = task.clone();
            if cause == DetectorInvocationCause::Scheduled {
                updated = match store
                    .record_scheduled_check_if_status(task_id, task.status)
                    .await?
                {
                    Some(updated) => updated,
                    None => return Ok(CommandCheckResult::settled(RunDisposition::Stop)),
                };
            }
            emit_cron_ui_event(
                app_handle,
                "task:trigger-error",
                serde_json::json!({
                    "taskId": task_id,
                    "error": &failure.error,
                    "consecutiveFailures": state.consecutive_failures,
                    "backoffUntil": state.backoff_until,
                }),
            )
            .await;
            let terminal_failure = cause == DetectorInvocationCause::Scheduled
                && detector_scheduled_terminal_status(
                    updated.execution_mode,
                    DetectorScheduledOutcome::Failure {
                        consecutive_failures: state.consecutive_failures,
                    },
                ) == Some(TaskStatus::Blocked);
            if terminal_failure {
                block_task_with_control_held(
                    store,
                    &updated,
                    failure.error.message.clone(),
                    &task_control,
                )
                .await?;
                Ok(CommandCheckResult::settled(RunDisposition::Stop))
            } else {
                Ok(CommandCheckResult::settled(RunDisposition::Continue))
            }
        }
    }
}

async fn dispatch_pending_activation(
    task: &Task,
    pending: PendingTaskActivation,
    executions: &ActiveExecutions,
    app_handle: &Arc<RwLock<Option<AppHandle>>>,
    shutting_down: &AtomicBool,
    execution_trigger: TaskExecutionTrigger,
) -> Result<RunDisposition, String> {
    let Some(store) = crate::task::get_task_store() else {
        return Err("task store not initialized".to_string());
    };
    let mut round = WakeRound::default();
    let started = Instant::now();
    loop {
        if execution_trigger != TaskExecutionTrigger::Scheduled || pending.queue_id.is_some() {
            break;
        }
        let Some(current) = WakeRound::reload(task, store, shutting_down).await else {
            return Ok(RunDisposition::Stop);
        };
        if current.continuity.revoked
            || current.last_activation_event_id.as_deref() == Some(pending.event.id.as_str())
        {
            break;
        }
        let state = store.read_trigger_state(&task.id).await?;
        if !state.pending_activation.is_some_and(|p| p.event.id == pending.event.id && p.queue_id.is_none()) {
            break;
        }
        let (busy, blocked) = session_occupation(&current, app_handle).await;
        if !matches!(round.check(&current, None, busy, blocked, false, started),
            crate::wake_policy::Decision::Park { .. }) {
            break;
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
    let control = acquire_task_control(&task.id).await;
    let Some(current_task) = store.get(&task.id).await else {
        return Ok(RunDisposition::Stop);
    };
    if current_task.deleted
        || current_task.continuity.revoked
        || (execution_trigger == TaskExecutionTrigger::Scheduled
            && current_task.status != TaskStatus::Running)
    {
        return Ok(RunDisposition::Stop);
    }
    let current_state = store.read_trigger_state(&task.id).await?;
    let Some(current_pending) = current_state
        .pending_activation
        .filter(|value| value.event.id == pending.event.id)
    else {
        return Ok(RunDisposition::Continue);
    };
    if current_task.last_activation_event_id.as_deref() == Some(current_pending.event.id.as_str()) {
        store
            .settle_pending_activation(&task.id, &current_pending.event.id)
            .await?;
        return Ok(if current_task.status == TaskStatus::Running {
            RunDisposition::Continue
        } else {
            RunDisposition::Stop
        });
    }
    if current_task.lease_policy.is_some()
        && current_task.effective_trigger().is_command()
        && crate::matter::waits::try_resolve_disk_wait_from_watcher(&current_task, app_handle)
            .await
            .unwrap_or(false)
    {
        store
            .settle_pending_activation(&task.id, &current_pending.event.id)
            .await?;
        return Ok(if current_task.status == TaskStatus::Running {
            RunDisposition::Continue
        } else {
            RunDisposition::Stop
        });
    }
    let queue_id = match claim_pending_activation(
        executions,
        shutting_down,
        &task.id,
        current_pending.queue_id.as_deref(),
        (execution_trigger == TaskExecutionTrigger::Scheduled).then_some(current_pending.detected_at),
    )
    .await?
    {
        PendingActivationClaim::Claimed(queue_id) => queue_id,
        PendingActivationClaim::AlreadyOwned(queue_id) => {
            drop(control);
            return Ok(
                if wait_for_exact_execution_settlement(
                    executions,
                    shutting_down,
                    &task.id,
                    &queue_id,
                )
                .await
                {
                    RunDisposition::Continue
                } else {
                    RunDisposition::Stop
                },
            );
        }
    };
    let pending = match store
        .bind_pending_activation_queue(&task.id, &current_pending.event.id, &queue_id)
        .await
    {
        Ok(pending) => pending,
        Err(error) => {
            release_execution(executions, &task.id, &queue_id).await;
            return Err(error);
        }
    };
    let reserved = match reserve_claimed_execution_session(
        executions,
        store,
        &current_task,
        &queue_id,
        session_sidecars(app_handle).await.as_ref(),
    )
    .await
    {
        Ok(reserved) => reserved,
        Err(error) => {
            release_execution(executions, &task.id, &queue_id).await;
            return Err(error);
        }
    };
    emit_execution_state_event(executions, app_handle, &task.id).await;
    drop(control);

    let task_id = task.id.clone();
    let queue_id_owned = queue_id.clone();
    let executions = Arc::clone(executions);
    let app_handle = Arc::clone(app_handle);
    let worker = tauri::async_runtime::spawn(async move {
        let claim = ExecutionClaimGuard::new(
            Arc::clone(&executions),
            Arc::clone(&app_handle),
            task_id.clone(),
            queue_id_owned.clone(),
        );
        let result = run_one_claimed(
            &task_id,
            &queue_id_owned,
            &executions,
            &app_handle,
            execution_trigger,
            reserved,
            Some(pending),
        )
        .await;
        claim.settle().await;
        result
    });
    worker
        .await
        .map_err(|error| format!("pending Activation Event worker failed: {error}"))?
}

async fn run_one_claimed(
    task_id: &str,
    queue_id: &str,
    executions: &ActiveExecutions,
    app_handle: &RwLock<Option<AppHandle>>,
    trigger: TaskExecutionTrigger,
    reserved_session: Option<ReservedExecutionSession>,
    activation: Option<PendingTaskActivation>,
) -> Result<RunDisposition, String> {
    if !execution_is_authorized(executions, task_id, queue_id).await {
        return Ok(RunDisposition::Stop);
    }
    let Some(store) = crate::task::get_task_store() else {
        return Err("task store not initialized".to_string());
    };
    let Some(task) = store.get(task_id).await else {
        return Ok(RunDisposition::Stop);
    };
    if task.deleted
        || task.continuity.revoked
        || (trigger == TaskExecutionTrigger::Scheduled && task.status != TaskStatus::Running)
    {
        return Ok(RunDisposition::Stop);
    }
    {
        let mut active = executions.write().await;
        let execution = active.get_mut(task_id).filter(|e| e.queue_id == queue_id && !e.canceled).ok_or("Task execution was replaced")?;
        execution.notification_policy = Some(task.notification.clone().map(crate::task::notification::migrate_legacy).unwrap_or_default());
    }
    let started = Instant::now();
    let handle = app_handle
        .read()
        .await
        .clone()
        .ok_or_else(|| "task scheduler app handle is unavailable".to_string());
    let mut reserved_session = reserved_session;
    let session_was_continuation = reserved_session
        .as_ref()
        .is_some_and(|reservation| !reservation.initialize_session);
    let start = emit_cron_ui_event(
        app_handle,
        "cron:execution-starting",
        serde_json::json!({
            "taskId": task_id,
            "executionNumber": task.execution_count.saturating_add(1),
            "trigger": if trigger == TaskExecutionTrigger::Manual { "manual" } else { "scheduled" },
        }),
    );
    let release = release_denied_reservation(
        handle.as_ref().ok(), &task, executions, queue_id, &mut reserved_session,
    );
    let permit = match admit_attempt(&task, queue_id, trigger, started, start, release).await {
        Ok(permit) => permit,
        Err(disposition) => return Ok(disposition),
    };
    let execution = match handle.as_ref() {
        Ok(handle) => {
            execute_task_with_reservation(
                handle,
                &task,
                queue_id,
                executions,
                reserved_session,
                activation.as_ref().map(TaskActivationPayload::from),
            )
            .await
        }
        Err(error) => Err(crate::task_execution::TaskExecutionFailure {
            message: error.clone(),
            retryable: false,
        }),
    };

    match &execution {
        Ok(result) if result.turn_dispatched => permit.settle(queue_id, true),
        Ok(result) if result.termination_unconfirmed => {} // frozen until exact reconciliation
        _ => permit.settle(queue_id, false),
    }
    let (record, outcome, preflight_failure_retryable) = match execution {
        Ok(outcome) => (
            CronRunRecord {
                ts: Utc::now().timestamp_millis(),
                ok: outcome.success,
                duration_ms: outcome.duration_ms,
                content: outcome.output_text.clone(),
                error: outcome.error.clone(),
            },
            Some(outcome),
            None,
        ),
        Err(failure) => (
            CronRunRecord {
                ts: Utc::now().timestamp_millis(),
                ok: false,
                duration_ms: started.elapsed().as_millis() as u64,
                content: None,
                error: Some(failure.message),
            },
            None,
            Some(failure.retryable),
        ),
    };

    // Terminal transport response is the idempotent compensation path when
    // Node's immediate admitted callback was lost after Runtime acceptance.
    if let Some(outcome) = outcome.as_ref().filter(|outcome| outcome.turn_dispatched) {
        if let Some(session_id) = outcome.session_id.as_deref() {
            if let Err(error) = get_task_scheduler()
                .confirm_turn_admitted(task_id, queue_id, session_id)
                .await
            {
                ulog_warn!(
                    "[task-comment] terminal admission compensation failed task={} queue={} session={}: {}",
                    task_id,
                    queue_id,
                    session_id,
                    error
                );
            }
        }
    }

    let termination_unconfirmed = outcome
        .as_ref()
        .is_some_and(|outcome| outcome.termination_unconfirmed);
    if let Some(outcome) = outcome
        .as_ref()
        .filter(|outcome| outcome.termination_unconfirmed)
    {
        retain_unconfirmed_execution(
            executions,
            task_id,
            queue_id,
            outcome.error.clone().unwrap_or_else(|| {
                "Task turn termination was not confirmed; retry stop before rerunning".to_string()
            }),
        )
        .await;
        emit_execution_state_event(executions, app_handle, task_id).await;
    }
    // The outcome commit and every externally visible consequence share the
    // same per-Task control epoch as Stop/Rerun. If control won first, the
    // exact queue check below rejects this worker. If this worker won first,
    // Stop/Rerun waits until history, notifications, and any terminal status
    // transition all belong to this generation before creating the next one.
    let task_control = acquire_task_control(task_id).await;
    let active = executions.read().await;
    let authorized = active.get(task_id).is_some_and(|execution| {
        execution_authorizes_terminal_settlement(execution, queue_id, termination_unconfirmed)
    });
    let disarm_only = active
        .get(task_id)
        .is_some_and(|execution| execution.queue_id == queue_id && execution.disarm_only);
    let active_session_id = active
        .get(task_id)
        .and_then(|execution| execution.session_id.clone());
    if !authorized {
        return Ok(RunDisposition::Stop);
    }
    // Runtime admission, not Detector activation, consumes the durable
    // Activation Event. A pre-admission failure still settles the Task attempt
    // through the shared retry policy, but leaves the outbox entry available
    // for the next scheduled recovery.
    let activation_admitted = activation_turn_was_admitted(activation.as_ref(), outcome.as_ref());
    let terminal = apply_disarm_only_settlement_terminal(
        disarm_only,
        execution_terminal_transition(
            &task,
            trigger,
            activation.as_ref().map(|value| value.invocation_cause),
            &record,
            outcome.as_ref(),
            preflight_failure_retryable,
        ),
    );
    let expected_status = if disarm_only {
        TaskStatus::Stopped
    } else {
        task.status
    };
    let (error_code, aborted_mid_turn) = classify_task_execution_failure(
        record.ok,
        record.error.as_deref(),
        termination_unconfirmed,
        outcome.as_ref().is_some_and(|value| value.turn_dispatched),
    );
    let execution_commit = store
        .settle_execution_if_status(
            task_id,
            activation
                .as_ref()
                .filter(|_| activation_admitted)
                .map(|value| value.event.id.as_str()),
            trigger,
            expected_status,
            TaskExecutionSettlement {
                result: outcome.as_ref().and_then(|o| o.output_text.clone()).unwrap_or_default(),
                success: record.ok,
                duration_ms: record.duration_ms,
                session_id: outcome.as_ref().and_then(|value| value.session_id.clone()),
                error: record.error.clone(),
                error_code,
                aborted_mid_turn,
            },
            terminal,
        )
        .await;
    let updated = match execution_commit {
        Ok(Some(updated)) => updated,
        Ok(None) => return Ok(RunDisposition::Stop),
        Err(error) => {
            drop(active);
            if trigger == TaskExecutionTrigger::Scheduled {
                let _ = block_task_with_control_held(
                    store,
                    &task,
                    format!("Task execution commit failed; scheduler stopped: {error}"),
                    &task_control,
                )
                .await;
            }
            if let (Ok(handle), Some(current)) = (handle.as_ref(), store.get(task_id).await) {
                release_task_owner_after_attempt(
                    handle,
                    &current,
                    outcome
                        .as_ref()
                        .and_then(|value| value.session_id.as_deref())
                        .or(active_session_id.as_deref()),
                    outcome
                        .as_ref()
                        .is_some_and(|value| value.termination_unconfirmed),
                    outcome.as_ref().is_some_and(|value| value.turn_dispatched),
                    session_was_continuation,
                )
                .await;
            }
            return Err(format!("task execution commit failed: {error}"));
        }
    };
    drop(active);
    if let Some(activation) = activation.as_ref().filter(|_| activation_admitted) {
        if let Err(error) = store
            .settle_pending_activation(task_id, &activation.event.id)
            .await
        {
            // The Task row already carries the durable event receipt and
            // authoritative outcome. Startup/next check can retry clearing
            // the trigger outbox; this projection failure cannot rewrite the
            // completed Task turn.
            ulog_warn!(
                "[task-scheduler] Activation Event outbox settlement deferred task={} event={}: {}",
                task_id,
                activation.event.id,
                error
            );
        }
    }
    if let Err(error) = crate::cron_task::record_cron_run(task_id, &record).await {
        ulog_warn!(
            "[task-scheduler] run history write failed task={}: {}",
            task_id,
            error
        );
    }

    emit_cron_ui_event(
        app_handle,
        "cron:execution-complete",
        serde_json::json!({
            "taskId": task_id,
            "success": record.ok,
            "executionCount": updated.execution_count,
        }),
    )
    .await;
    if let Some(error) = record.error.as_deref() {
        emit_cron_ui_event(
            app_handle,
            "cron:execution-error",
            serde_json::json!({ "taskId": task_id, "error": error }),
        )
        .await;
    }


    // Task settlement is now authoritative. Session/Browser retirement is a
    // post-commit lifecycle effect and cannot rewrite the outcome above.
    if let Ok(handle) = handle.as_ref() {
        let session_id = outcome
            .as_ref()
            .and_then(|value| value.session_id.as_deref())
            .or(active_session_id.as_deref());
        let termination_unconfirmed = outcome
            .as_ref()
            .is_some_and(|value| value.termination_unconfirmed);
        release_task_owner_after_attempt(
            handle,
            &updated,
            session_id,
            termination_unconfirmed,
            outcome.as_ref().is_some_and(|value| value.turn_dispatched),
            session_was_continuation,
        )
        .await;
    }

    if updated.status == TaskStatus::Running {
        Ok(RunDisposition::Continue)
    } else {
        Ok(RunDisposition::Stop)
    }
}

async fn emit_cron_ui_event(
    app_handle: &RwLock<Option<AppHandle>>,
    event: &str,
    payload: serde_json::Value,
) {
    if let Some(handle) = app_handle.read().await.as_ref() {
        let _ = handle.emit(event, payload);
    }
}

async fn finish_task(
    store: &crate::task::TaskStore,
    task: &Task,
    message: &str,
    source: TransitionSource,
) -> Result<(), String> {
    store
        .update_status(TaskUpdateStatusInput {
            id: task.id.clone(),
            status: TaskStatus::Done,
            message: Some(message.to_string()),
            actor: TransitionActor::System,
            source: Some(source),
        })
        .await
        .map(|_| ())
}

async fn finish_task_with_control_held(
    store: &crate::task::TaskStore,
    task: &Task,
    message: &str,
    source: TransitionSource,
    task_control: &TaskControlGuard,
) -> Result<(), String> {
    store
        .update_status_with_task_control_held(
            TaskUpdateStatusInput {
                id: task.id.clone(),
                status: TaskStatus::Done,
                message: Some(message.to_string()),
                actor: TransitionActor::System,
                source: Some(source),
            },
            task_control,
        )
        .await
        .map(|_| ())
}

async fn block_task(
    store: &crate::task::TaskStore,
    task: &Task,
    message: String,
) -> Result<(), String> {
    store
        .update_status(TaskUpdateStatusInput {
            id: task.id.clone(),
            status: TaskStatus::Blocked,
            message: Some(message),
            actor: TransitionActor::System,
            source: Some(TransitionSource::Scheduler),
        })
        .await
        .map(|_| ())
}

async fn block_task_with_control_held(
    store: &crate::task::TaskStore,
    task: &Task,
    message: String,
    task_control: &TaskControlGuard,
) -> Result<(), String> {
    store
        .update_status_with_task_control_held(
            TaskUpdateStatusInput {
                id: task.id.clone(),
                status: TaskStatus::Blocked,
                message: Some(message),
                actor: TransitionActor::System,
                source: Some(TransitionSource::Scheduler),
            },
            task_control,
        )
        .await
        .map(|_| ())
}

/// How `network_resume` replays a firing a restricted-mode lock interrupted.
/// Carries the real scheduler `firing_id` (`queue_id`) for strict idempotency
/// across replays (ISS-021 P0-4).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum EgressReplay {
    /// Recurring: run once now; the next regular slot stays on plan.
    RunNow { firing_id: String },
    /// Once: re-dispatch from Blocked (a restart blocks a fired one-shot).
    Rerun { firing_id: String },
}

impl EgressReplay {
    pub fn firing_id(&self) -> &str {
        match self {
            Self::RunNow { firing_id } | Self::Rerun { firing_id } => firing_id.as_str(),
        }
    }
}

/// Classify task replay errors that can never succeed on future retries
/// (deleted/revoked/missing/terminal/non-session tasks) so recovery settles
/// the stale ledger entry instead of head-of-line blocking for 24h.
pub(crate) fn is_permanent_egress_replay_error(error: &str) -> bool {
    error.starts_with("task not found:")
        || error.contains("is permanently revoked")
        || error.contains("is deleted")
        || error.contains("does not execute in a Session")
        || error.contains("is done; run-now only supports")
        || error.contains("is archived; run-now only supports")
        || error.contains("is blocked; run-now only supports")
        || error.contains("rerun only valid from blocked/stopped/done/archived")
}

/// Outcome of `replay_egress_firing`. `Executed`, `AlreadyCompleted`, and
/// `PermanentlyUnreplayable` may settle the work ledger item; `InProgress`
/// means another claim still owns dispatch and must be retried later.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EgressReplayOutcome {
    Executed,
    AlreadyCompleted,
    InProgress,
    PermanentlyUnreplayable,
}

impl<'de> serde::Deserialize<'de> for EgressReplay {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(serde::Deserialize)]
        #[serde(untagged)]
        enum EgressReplayWire {
            Legacy(String),
            Tagged {
                mode: String,
                #[serde(default)]
                firing_id: String,
            },
        }
        match EgressReplayWire::deserialize(deserializer)? {
            EgressReplayWire::Legacy(mode) => match mode.as_str() {
                "run_now" => Ok(Self::RunNow {
                    firing_id: String::new(),
                }),
                "rerun" => Ok(Self::Rerun {
                    firing_id: String::new(),
                }),
                other => Err(serde::de::Error::unknown_variant(
                    other,
                    &["run_now", "rerun"],
                )),
            },
            EgressReplayWire::Tagged { mode, firing_id } => match mode.as_str() {
                "run_now" => Ok(Self::RunNow { firing_id }),
                "rerun" => Ok(Self::Rerun { firing_id }),
                other => Err(serde::de::Error::unknown_variant(
                    other,
                    &["run_now", "rerun"],
                )),
            },
        }
    }
}

/// Settle a firing a restricted-mode lock interrupted, so it runs again once
/// the network recovers:
/// - Scheduled stays Running with its dispatch time unchanged; the restarted
///   scheduler finds it due and fires it again by itself.
/// - Once is blocked (TaskStore would block it at restart anyway) and is
///   re-dispatched by `network_resume`.
/// - Recurring records the check and is run once by `network_resume`.
///
/// A command Detector's activation event is consumed and never replayed: the
/// Detector decides again on its next check.
async fn settle_interrupted_firing(
    store: &crate::task::TaskStore,
    id: &str,
    queue_id: &str,
    scheduled_at: Option<i64>,
    control: &TaskControlGuard,
) -> Result<Option<EgressReplay>, String> {
    let Some(task) = store.get(id).await else {
        return Ok(None);
    };
    let command = task.effective_trigger().is_command();
    if command {
        if let Some(event) = store
            .read_trigger_state(id)
            .await?
            .pending_activation
            .filter(|pending| pending.queue_id.as_deref() == Some(queue_id))
        {
            store.settle_pending_activation(id, &event.event.id).await?;
        }
    }
    let Some(at) = scheduled_at.filter(|_| task.status == TaskStatus::Running) else {
        // A manual run-now is observational; the user starts it again.
        return Ok(None);
    };
    match task.execution_mode {
        TaskExecutionMode::Recurring => {
            store
                .record_scheduled_check_at_if_status(id, TaskStatus::Running, at)
                .await?;
            Ok((!command).then(|| EgressReplay::RunNow {
                firing_id: queue_id.to_string(),
            }))
        }
        TaskExecutionMode::Once => {
            block_task_with_control_held(
                store,
                &task,
                "网络限制中断了本次执行，网络恢复后自动重新运行".to_string(),
                control,
            )
            .await?;
            Ok((!command).then(|| EgressReplay::Rerun {
                firing_id: queue_id.to_string(),
            }))
        }
        TaskExecutionMode::Scheduled | TaskExecutionMode::Loop => Ok(None),
    }
}

fn end_condition_reached(task: &Task) -> bool {
    let Some(conditions) = task.end_conditions.as_ref() else {
        return false;
    };
    conditions
        .deadline
        .is_some_and(|deadline| Utc::now().timestamp_millis() >= deadline)
        || conditions
            .max_executions
            .is_some_and(|max| task.execution_count >= max)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DetectorScheduledOutcome {
    QuietOrDeduplicated,
    Failure { consecutive_failures: u32 },
}

const RECURRING_FAILURE_BLOCK_THRESHOLD: u32 = 5;

/// Decide only the Task-level effect of a scheduled Detector result that did
/// not activate AI. Activate enters the durable AI execution path, whose
/// terminal transition is decided separately below.
fn detector_scheduled_terminal_status(
    mode: TaskExecutionMode,
    outcome: DetectorScheduledOutcome,
) -> Option<TaskStatus> {
    match outcome {
        DetectorScheduledOutcome::QuietOrDeduplicated
            if matches!(mode, TaskExecutionMode::Once | TaskExecutionMode::Scheduled) =>
        {
            Some(TaskStatus::Done)
        }
        DetectorScheduledOutcome::Failure { .. }
            if matches!(mode, TaskExecutionMode::Once | TaskExecutionMode::Scheduled) =>
        {
            Some(TaskStatus::Blocked)
        }
        DetectorScheduledOutcome::Failure {
            consecutive_failures,
        } if mode == TaskExecutionMode::Recurring
            && consecutive_failures >= RECURRING_FAILURE_BLOCK_THRESHOLD =>
        {
            Some(TaskStatus::Blocked)
        }
        DetectorScheduledOutcome::QuietOrDeduplicated
        | DetectorScheduledOutcome::Failure { .. } => None,
    }
}

fn execution_terminal_transition(
    task: &Task,
    trigger: TaskExecutionTrigger,
    invocation_cause: Option<DetectorInvocationCause>,
    record: &CronRunRecord,
    outcome: Option<&crate::task_execution::TaskExecutionOutcome>,
    preflight_failure_retryable: Option<bool>,
) -> Option<TaskExecutionTerminalTransition> {
    // Run-now remains observational. Check-now is different: when its
    // Activation Event belongs to a Running Task it is a real AI execution and
    // must honor maxExecutions/AI-exit/provider terminal semantics. For a
    // Stopped or Blocked Task, check-now remains a one-shot diagnostic and must
    // preserve the user's status choice.
    if trigger == TaskExecutionTrigger::Manual
        && (invocation_cause != Some(DetectorInvocationCause::CheckNow)
            || task.status != TaskStatus::Running)
    {
        return None;
    }
    let failure_retryable = outcome
        .map(|value| value.failure_retryable)
        .or(preflight_failure_retryable)
        .unwrap_or(true);
    let termination_unconfirmed = outcome.is_some_and(|value| value.termination_unconfirmed);
    if !record.ok
        && (termination_unconfirmed
            || task.continuity.external_follow_up.is_some()
            || !failure_retryable
            || matches!(
                task.execution_mode,
                TaskExecutionMode::Once | TaskExecutionMode::Scheduled
            )
            || task.consecutive_execution_failures.saturating_add(1)
                >= RECURRING_FAILURE_BLOCK_THRESHOLD)
    {
        return Some(TaskExecutionTerminalTransition {
            status: TaskStatus::Blocked,
            message: record
                .error
                .clone()
                .unwrap_or_else(|| "Task execution failed".to_string()),
            source: TransitionSource::Scheduler,
        });
    }
    if !record.ok {
        return None;
    }
    if let Some(reason) = outcome.and_then(|value| value.ai_exit_reason.as_ref()) {
        return Some(TaskExecutionTerminalTransition {
            status: TaskStatus::Done,
            message: reason.clone(),
            source: TransitionSource::EndCondition,
        });
    }
    let mut after_execution = task.clone();
    after_execution.execution_count = after_execution.execution_count.saturating_add(1);
    if matches!(
        task.execution_mode,
        TaskExecutionMode::Once | TaskExecutionMode::Scheduled
    ) || task.continuity.external_follow_up.is_some() || end_condition_reached(&after_execution)
    {
        return Some(TaskExecutionTerminalTransition {
            status: TaskStatus::Done,
            message: "Task execution completed".to_string(),
            source: TransitionSource::EndCondition,
        });
    }
    None
}

pub fn validate_task_schedule(task: &Task) -> Result<(), String> {
    match task.execution_mode {
        TaskExecutionMode::Once => Ok(()),
        TaskExecutionMode::Scheduled if task.dispatch_at.is_none() => {
            Err("Scheduled task requires dispatchAt".to_string())
        }
        TaskExecutionMode::Scheduled => Ok(()),
        TaskExecutionMode::Recurring => {
            if let Some(expression) = task.cron_expression.as_deref() {
                crate::cron_task::validate_cron_expression(
                    expression,
                    task.cron_timezone.as_deref(),
                )?;
            }
            Ok(())
        }
        TaskExecutionMode::Loop => Err("Legacy Loop tasks are retired".to_string()),
    }
}

pub fn next_execution_at(task: &Task) -> Result<Option<DateTime<Utc>>, String> {
    if task.deleted || task.status != TaskStatus::Running {
        return Ok(None);
    }
    validate_task_schedule(task)?;
    let now = Utc::now();
    // A freshly authorized human follow-up is its own single activation.
    if task.continuity.external_follow_up.is_some() {
        return Ok(Some(now));
    }
    let clamp = |candidate: DateTime<Utc>, seconds: i64| {
        let minimum = now + chrono::Duration::seconds(seconds);
        if candidate > minimum {
            candidate
        } else {
            minimum
        }
    };

    match task.execution_mode {
        TaskExecutionMode::Once => Ok(Some(now + chrono::Duration::seconds(2))),
        TaskExecutionMode::Scheduled => Ok(task
            .dispatch_at
            .and_then(|timestamp| Utc.timestamp_millis_opt(timestamp).single())
            .map(|target| clamp(target, 2))),
        TaskExecutionMode::Recurring => {
            if let Some(expression) = task
                .cron_expression
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                return crate::cron_task::validation::next_cron_fire_time(
                    expression,
                    task.cron_timezone.as_deref(),
                )
                .map(Some);
            }

            let interval_secs = task.interval_minutes.unwrap_or(60).max(5) as i64 * 60;
            let catch_up = task.recurring_window.as_ref();
            if task.last_scheduled_at.is_none() {
                if let Some(start_at) = task.start_at.as_deref() {
                    let target = DateTime::parse_from_rfc3339(start_at)
                        .map_err(|error| format!("invalid startAt: {error}"))?
                        .with_timezone(&Utc);
                    return Ok(Some(
                        crate::cron_task::schedule::resolve_missed_interval_target(
                            target,
                            interval_secs,
                            now,
                            catch_up,
                            2,
                        ),
                    ));
                }
                return Ok(Some(now + chrono::Duration::seconds(2)));
            }
            let base = task
                .last_scheduled_at
                .and_then(|timestamp| Utc.timestamp_millis_opt(timestamp).single())
                .unwrap_or(now);
            Ok(Some(
                crate::cron_task::schedule::resolve_missed_interval_target(
                    base + chrono::Duration::seconds(interval_secs),
                    interval_secs,
                    now,
                    catch_up,
                    5,
                ),
            ))
        }
        TaskExecutionMode::Loop => Ok(None),
    }
}

/// Return `false` when a manual state change invalidated the previously
/// calculated target (for example check-now cleared a stale backoff).
async fn sleep_until_wallclock_or_wakeup(
    target: DateTime<Utc>,
    wakeup: &tokio::sync::Notify,
) -> bool {
    loop {
        let now = Utc::now();
        if now >= target {
            return true;
        }
        let seconds = (target - now).num_seconds().clamp(1, 30) as u64;
        tokio::select! {
            _ = tokio::time::sleep(std::time::Duration::from_secs(seconds)) => {}
            _ = wakeup.notified() => return false,
        }
    }
}

static TASK_SCHEDULER: std::sync::OnceLock<TaskSchedulerController> = std::sync::OnceLock::new();

pub fn get_task_scheduler() -> &'static TaskSchedulerController {
    TASK_SCHEDULER.get_or_init(TaskSchedulerController::new)
}

/// Exact Task-side projection of the identities rejected by Session deletion.
/// Includes transient executions plus every durable Task shape recognized by
/// `task_protected_session_ids`, including managed and legacy Tasks.
pub async fn persistent_task_session_ids() -> Vec<String> {
    let mut session_ids = get_task_scheduler()
        .executions
        .read()
        .await
        .values()
        .filter_map(|execution| execution.session_id.clone())
        .collect::<std::collections::HashSet<_>>();
    let Some(store) = crate::task::get_task_store() else {
        let mut session_ids = session_ids.into_iter().collect::<Vec<_>>();
        session_ids.sort();
        return session_ids;
    };
    for task in store
        .list(TaskListFilter {
            include_managed: Some(true),
            ..Default::default()
        })
        .await
    {
        session_ids.extend(task_protected_session_ids(&task));
    }
    let mut session_ids = session_ids.into_iter().collect::<Vec<_>>();
    session_ids.sort();
    session_ids
}

pub async fn has_persistent_task_for_session(session_id: &str) -> bool {
    if active_execution_protects_session(&get_task_scheduler().executions, session_id).await {
        return true;
    }
    let Some(store) = crate::task::get_task_store() else {
        return false;
    };
    store
        .list(TaskListFilter {
            include_managed: Some(true),
            ..Default::default()
        })
        .await
        .iter()
        .any(|task| task_protects_session_identity(task, session_id))
}

async fn active_execution_protects_session(
    executions: &ActiveExecutions,
    session_id: &str,
) -> bool {
    executions
        .read()
        .await
        .values()
        .any(|execution| execution.session_id.as_deref() == Some(session_id))
}

fn apply_disarm_only_settlement_terminal(
    disarm_only: bool,
    terminal: Option<TaskExecutionTerminalTransition>,
) -> Option<TaskExecutionTerminalTransition> {
    if disarm_only {
        None
    } else {
        terminal
    }
}

fn classify_task_execution_failure(
    ok: bool,
    error: Option<&str>,
    termination_unconfirmed: bool,
    turn_dispatched: bool,
) -> (Option<String>, Option<bool>) {
    if ok {
        return (None, None);
    }
    let lowered = error.unwrap_or("").to_ascii_lowercase();
    let error_code = if lowered.contains("watchdog") || lowered.contains("30 minutes") {
        "watchdog_timeout"
    } else if lowered.contains("execution stopped") || lowered.contains("503") {
        "execution_stopped"
    } else if termination_unconfirmed {
        "termination_unconfirmed"
    } else {
        "execution_failed"
    };
    let aborted_mid_turn = (termination_unconfirmed || turn_dispatched).then_some(true);
    (Some(error_code.to_string()), aborted_mid_turn)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store_with_task(task: &Task) -> (tempfile::TempDir, crate::task::TaskStore) {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::write(
            data_dir.join("tasks.jsonl"),
            format!("{}\n", serde_json::to_string(task).unwrap()),
        )
        .unwrap();
        let store = crate::task::TaskStore::new(data_dir);
        (dir, store)
    }

    #[tokio::test]
    async fn knowledge_writes_require_the_exact_running_curator_unless_bound_sessions_are_enabled() {
        use crate::knowledge::{
            store::{
                AgentWriteAccess, KnowledgeBase, KnowledgeBasePatch, KnowledgeStore, MetadataKey,
                MetadataPatch, SourceFacts, SourceKind, SourceStatus,
            },
            types::KnowledgeErrorCode::{KbAccessDenied, KbStoreUnavailable},
        };

        let data = tempfile::tempdir().unwrap();
        let knowledge = KnowledgeStore::new(data.path().into());
        let kb = knowledge.create(KnowledgeBasePatch {
            name: Some("Orchard".into()),
            ..Default::default()
        }).unwrap();
        let source = knowledge.create_source(&kb.id, SourceFacts {
            kind: SourceKind::Note, current_path: None, content_hash: None,
            file_fingerprint: None, status: SourceStatus::Ready,
        }).unwrap();
        let mut task = matrix_task(TaskExecutionMode::Recurring);
        task.managed_kind = Some(crate::task::MANAGED_KIND_KNOWLEDGE_CURATOR.into());
        task.curator_knowledge_base_id = Some(kb.id.clone());
        let (_data, tasks) = store_with_task(&task);
        let task_id = tasks.knowledge_curator_task(&kb.id).await.unwrap();
        assert!(tasks.knowledge_curator_task("kb_000000000000").await.is_none());

        let scheduler = TaskSchedulerController::new();
        let queue = claim_execution_if_open(
            &scheduler.executions, &scheduler.shutting_down, &task_id, None,
        ).await.unwrap();
        assert!(scheduler.bind_execution_session(&task_id, &queue, "curation-session").await);
        scheduler.executions.write().await.get_mut(&task_id).unwrap().state = TaskExecutionState::Running;
        assert_eq!(
            scheduler.running_session_queue(&task_id, "curation-session").await.as_deref(),
            Some(queue.as_str())
        );
        assert!(scheduler.running_session_queue(&task_id, "ordinary-session").await.is_none());
        assert!(scheduler
            .pin_running_session(&task_id, "replaced-queue", "curation-session")
            .unwrap()
            .is_none());
        let curator = |_: &KnowledgeBase| {
            let binding = tasks
                .pin_knowledge_curator(&kb.id, &task_id, &task.workspace_id)
                .map_err(|_| KbStoreUnavailable)?
                .ok_or(KbAccessDenied)?;
            let execution = scheduler
                .pin_running_session(&task_id, &queue, "curation-session")
                .map_err(|_| KbStoreUnavailable)?
                .ok_or(KbAccessDenied)?;
            Ok(((binding, execution), true))
        };
        let ordinary = |settings: &KnowledgeBase| {
            if settings.agent_write_access == AgentWriteAccess::BoundSessions {
                Ok(((), false))
            } else {
                Err(KbAccessDenied)
            }
        };
        let patch = || MetadataPatch::from([(MetadataKey::Summary, serde_json::json!("orchard"))]);
        assert_eq!(
            knowledge.set_agent_metadata(&kb.id, &source.id, patch(), ordinary),
            Err(KbAccessDenied),
        );
        assert!(knowledge.set_agent_metadata(&kb.id, &source.id, patch(), curator).is_ok());
        {
            let _scheduler_write = scheduler.executions.write().await;
            assert_eq!(
                knowledge.set_agent_metadata(&kb.id, &source.id, patch(), curator),
                Err(KbStoreUnavailable),
            );
        }
        scheduler.cancel_execution(&task_id).await;
        assert_eq!(
            knowledge.set_agent_metadata(&kb.id, &source.id, patch(), curator),
            Err(KbAccessDenied),
        );

        knowledge.update(&kb.id, KnowledgeBasePatch {
            agent_write_access: Some(AgentWriteAccess::BoundSessions),
            ..Default::default()
        }).unwrap();
        assert!(knowledge.set_agent_metadata(&kb.id, &source.id, patch(), ordinary).is_ok());
    }

    #[tokio::test]
    async fn egress_shutdown_keeps_the_interrupted_firing_for_replay() {
        use EgressReplay::{Rerun, RunNow};
        for (mode, scheduled_at, replay, status) in [
            (
                TaskExecutionMode::Scheduled,
                Some(50),
                None,
                TaskStatus::Running,
            ),
            (
                TaskExecutionMode::Scheduled,
                None,
                None,
                TaskStatus::Running,
            ),
            (
                TaskExecutionMode::Once,
                Some(50),
                Some(Rerun {
                    firing_id: "interrupted".to_string(),
                }),
                TaskStatus::Blocked,
            ),
            (
                TaskExecutionMode::Recurring,
                Some(50),
                Some(RunNow {
                    firing_id: "interrupted".to_string(),
                }),
                TaskStatus::Running,
            ),
            // A manual run-now is not replayed.
            (
                TaskExecutionMode::Recurring,
                None,
                None,
                TaskStatus::Running,
            ),
        ] {
            let mut task = matrix_task(mode);
            task.last_scheduled_at = Some(10);
            if mode == TaskExecutionMode::Scheduled {
                task.dispatch_at = Some(50);
            }
            let (dir, store) = store_with_task(&task);
            let control = acquire_task_control(&task.id).await;
            if store.get(&task.id).await.unwrap().status != TaskStatus::Running {
                // Loading blocks a Running one-shot (restart rule); this lock
                // happened while it ran, after the App had started.
                for status in [TaskStatus::Todo, TaskStatus::Running] {
                    store
                        .update_status_with_task_control_held(
                            TaskUpdateStatusInput {
                                id: task.id.clone(),
                                status,
                                message: None,
                                actor: TransitionActor::System,
                                source: Some(TransitionSource::Scheduler),
                            },
                            &control,
                        )
                        .await
                        .unwrap();
                }
            }
            let replayed =
                settle_interrupted_firing(&store, &task.id, "interrupted", scheduled_at, &control)
                    .await
                    .unwrap();
            assert_eq!(replayed, replay, "{mode:?}");
            let reopened = crate::task::TaskStore::new(dir.path().join("data"));
            let persisted = reopened.get(&task.id).await.unwrap();
            assert_eq!(persisted.status, status, "{mode:?}");
            if status == TaskStatus::Running {
                // The restarted scheduler keeps (Scheduled: re-fires) the plan.
                assert!(next_execution_at(&persisted).unwrap().is_some());
            }
            assert_eq!(persisted.execution_count, 0);
            let anchor = if mode == TaskExecutionMode::Recurring {
                scheduled_at.unwrap_or(10)
            } else {
                10
            };
            assert_eq!(persisted.last_scheduled_at, Some(anchor));
        }
    }

    #[tokio::test]
    async fn egress_capture_retains_exact_queue_after_sidecar_teardown() {
        let scheduler = TaskSchedulerController::new();
        let queue = claim_execution_if_open(&scheduler.executions, &scheduler.shutting_down, "scheduled", Some(123)).await.unwrap();
        scheduler.capture_egress_interruptions().await;
        release_execution(&scheduler.executions, "scheduled", &queue).await;
        scheduler.capture_egress_interruptions().await;
        assert_eq!(scheduler.interrupted_by_egress.lock().await.get("scheduled"), Some(&(queue, Some(123))));
        assert!(claim_execution_if_open(&scheduler.executions, &scheduler.egress_parked, "fresh", None).await.is_err());
        assert!(!scheduler.shutting_down.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn egress_park_mixed_success_retains_settled_and_firing_id_is_idempotent() {
        // 1. EgressReplay carries real firing_id and deserializes both tagged and legacy forms.
        let tagged = EgressReplay::RunNow {
            firing_id: "firing-abc-123".to_string(),
        };
        let encoded = serde_json::to_string(&tagged).unwrap();
        let decoded: EgressReplay = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, tagged);
        assert_eq!(decoded.firing_id(), "firing-abc-123");
        let legacy: EgressReplay = serde_json::from_str("\"rerun\"").unwrap();
        assert_eq!(
            legacy,
            EgressReplay::Rerun {
                firing_id: String::new()
            }
        );

        // 2. Strict (task_id, firing_id) replay idempotency: same firing_id never runs twice.
        let scheduler = TaskSchedulerController::new();
        assert!(scheduler.claim_egress_replay_once("task-a", "firing-1").await.unwrap());
        assert!(
            !scheduler.claim_egress_replay_once("task-a", "firing-1").await.unwrap(),
            "duplicate replay of same (task_id, firing_id) must be deduplicated"
        );
        assert!(
            scheduler.claim_egress_replay_once("task-a", "firing-2").await.unwrap(),
            "a distinct firing_id for the same task must be allowed"
        );
        scheduler.release_egress_replay_claim("task-a", "firing-2").await;
        assert!(
            scheduler.claim_egress_replay_once("task-a", "firing-2").await.unwrap(),
            "released failed replay claim must be retryable"
        );

        // 3. Mixed-success outcome preserves Task A even when sibling Task B fails.
        let mut task_a = matrix_task(TaskExecutionMode::Recurring);
        task_a.last_scheduled_at = Some(10);
        let (_dir, store) = store_with_task(&task_a);
        let control_a = acquire_task_control(&task_a.id).await;
        let settled_a =
            settle_interrupted_firing(&store, &task_a.id, "real-firing-a", Some(50), &control_a)
                .await
                .unwrap()
                .expect("Task A should settle with RunNow carrying real firing_id");
        assert_eq!(
            settled_a,
            EgressReplay::RunNow {
                firing_id: "real-firing-a".to_string()
            }
        );
        let mut outcome = EgressParkOutcome::default();
        outcome.settled.push((task_a.id.clone(), settled_a));
        outcome.failures.push("task-b stop failed".to_string());
        assert_eq!(outcome.settled.len(), 1);
        assert_eq!(outcome.settled[0].1.firing_id(), "real-firing-a");
        assert_eq!(outcome.failures.len(), 1);
    }

    #[test]
    fn egress_replay_claim_is_durable_across_store_restart_and_releasable() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let store = crate::task::TaskStore::new(data_dir.clone());
        assert_eq!(
            store.claim_egress_replay_once("task-crash", "firing-crash").unwrap(),
            EgressReplayClaimOutcome::Claimed
        );
        assert_eq!(
            store.claim_egress_replay_once("task-crash", "firing-crash").unwrap(),
            EgressReplayClaimOutcome::AlreadyClaimed
        );

        // Unfinished `claimed` state is treated as interrupted, not complete:
        // a fresh TaskStore after a crash-before-dispatch must allow retry.
        let reopened = crate::task::TaskStore::new(data_dir.clone());
        assert_eq!(
            reopened.claim_egress_replay_once("task-crash", "firing-crash").unwrap(),
            EgressReplayClaimOutcome::Claimed
        );
        reopened.complete_egress_replay_claim("task-crash", "firing-crash").unwrap();
        let after_complete = crate::task::TaskStore::new(data_dir.clone());
        assert_eq!(
            after_complete.claim_egress_replay_once("task-crash", "firing-crash").unwrap(),
            EgressReplayClaimOutcome::AlreadyCompleted
        );
        // Distinct firing remains claimable and releasable after failed dispatch.
        assert_eq!(
            after_complete.claim_egress_replay_once("task-crash", "firing-next").unwrap(),
            EgressReplayClaimOutcome::Claimed
        );
        after_complete.release_egress_replay_claim("task-crash", "firing-next").unwrap();
        let after_release = crate::task::TaskStore::new(data_dir);
        assert_eq!(
            after_release.claim_egress_replay_once("task-crash", "firing-next").unwrap(),
            EgressReplayClaimOutcome::Claimed
        );
    }

    #[tokio::test]
    async fn egress_replay_claim_persisted_before_dispatch_restart_still_executes() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let store = Arc::new(crate::task::TaskStore::new(data_dir.clone()));
        let mut scheduler = TaskSchedulerController::new();
        scheduler.task_store_override = Some(store.clone());

        // The `claimed` phase is persisted before any dispatch starts.
        assert!(scheduler
            .claim_egress_replay_once("task-crash", "firing-crash")
            .await
            .unwrap());
        assert!(!scheduler
            .claim_egress_replay_once("task-crash", "firing-crash")
            .await
            .unwrap());
        let raw = std::fs::read_to_string(data_dir.join("egress-replay-claims.json")).unwrap();
        assert!(raw.contains("claimed"), "claim must be durably persisted before dispatch: {raw}");

        // Simulated crash before dispatch: the restarted scheduler must allow
        // the same firing to execute rather than permanently skipping it.
        drop(scheduler);
        let reopened = Arc::new(crate::task::TaskStore::new(data_dir.clone()));
        let mut restarted = TaskSchedulerController::new();
        restarted.task_store_override = Some(reopened);
        assert!(restarted
            .claim_egress_replay_once("task-crash", "firing-crash")
            .await
            .unwrap());

        // Only after dispatch succeeds does `completed` become durable.
        restarted
            .complete_egress_replay_claim("task-crash", "firing-crash")
            .await
            .unwrap();
        let final_store = Arc::new(crate::task::TaskStore::new(data_dir));
        let mut after_complete = TaskSchedulerController::new();
        after_complete.task_store_override = Some(final_store);
        assert!(!after_complete
            .claim_egress_replay_once("task-crash", "firing-crash")
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn egress_park_real_scheduler_preserves_mixed_success_with_detector_and_session() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let suffix = uuid::Uuid::new_v4().to_string();
        let mut task_a = matrix_task(TaskExecutionMode::Recurring);
        task_a.id = format!("task-park-a-{suffix}");
        task_a.last_scheduled_at = Some(10);
        let mut task_b = matrix_task(TaskExecutionMode::Recurring);
        task_b.id = format!("task-park-b-{suffix}");
        task_b.last_scheduled_at = Some(20);
        std::fs::write(
            data_dir.join("tasks.jsonl"),
            format!(
                "{}\n{}\n",
                serde_json::to_string(&task_a).unwrap(),
                serde_json::to_string(&task_b).unwrap()
            ),
        )
        .unwrap();
        let store = Arc::new(crate::task::TaskStore::new(data_dir.clone()));
        let mut scheduler = TaskSchedulerController::new();
        scheduler.task_store_override = Some(store);

        // Task A is a Detector invocation that can stop cleanly and settle.
        let (queue_a, detector_a) = claim_detector_invocation(
            &scheduler.executions,
            &scheduler.shutting_down,
            &task_a.id,
            Some(50),
        )
        .await
        .unwrap();
        detector_a.finish();
        // Task B is a real Session turn with no App handle: its stop fails.
        let _queue_b = claim_execution_if_open(
            &scheduler.executions,
            &scheduler.shutting_down,
            &task_b.id,
            Some(60),
        )
        .await
        .unwrap();
        scheduler
            .executions
            .write()
            .await
            .get_mut(&task_b.id)
            .unwrap()
            .session_id = Some("session-b".to_string());

        let outcome = scheduler.park_for_egress_restriction().await;
        assert_eq!(
            outcome.settled,
            vec![(
                task_a.id.clone(),
                EgressReplay::RunNow {
                    firing_id: queue_a.clone()
                }
            )],
            "Task A must settle with its real queue firing_id even when Task B fails"
        );
        assert_eq!(outcome.failures.len(), 1);
        assert!(
            outcome.failures[0].contains("app handle is unavailable"),
            "unexpected failure: {:?}",
            outcome.failures
        );
        let interrupted = scheduler.interrupted_by_egress.lock().await;
        assert!(interrupted.contains_key(&task_b.id));
        assert!(!interrupted.contains_key(&task_a.id));
        drop(interrupted);

        // Replay claim persisted before/independent of memory must survive
        // restart; an unfinished claim (crash before dispatch) is retryable,
        // while a durably completed claim suppresses re-execution.
        assert!(scheduler
            .claim_egress_replay_once(&task_a.id, &queue_a)
            .await
            .unwrap());
        assert!(!scheduler
            .claim_egress_replay_once(&task_a.id, &queue_a)
            .await
            .unwrap());
        let reopened_store = Arc::new(crate::task::TaskStore::new(data_dir.clone()));
        let mut restarted = TaskSchedulerController::new();
        restarted.task_store_override = Some(reopened_store);
        assert!(restarted
            .claim_egress_replay_once(&task_a.id, &queue_a)
            .await
            .unwrap());
        restarted
            .complete_egress_replay_claim(&task_a.id, &queue_a)
            .await
            .unwrap();
        let completed_store = Arc::new(crate::task::TaskStore::new(data_dir));
        let mut after_complete = TaskSchedulerController::new();
        after_complete.task_store_override = Some(completed_store);
        assert!(!after_complete
            .claim_egress_replay_once(&task_a.id, &queue_a)
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn knowledge_curator_turn_authorization_requires_the_reserved_session_and_queue() {
        let scheduler = TaskSchedulerController::new();
        let task_id = "curator-fixture";
        let session_id = "reserved-session";
        let queue_id = claim_execution(&scheduler.executions, task_id)
            .await
            .unwrap();
        assert!(
            !scheduler
                .authorizes_exact_session(task_id, &queue_id, session_id)
                .await
        );
        scheduler
            .executions
            .write()
            .await
            .get_mut(task_id)
            .unwrap()
            .session_id = Some(session_id.into());
        assert!(
            scheduler
                .authorizes_exact_session(task_id, &queue_id, session_id)
                .await
        );
        assert!(
            !scheduler
                .authorizes_exact_session(task_id, &queue_id, "other-session")
                .await
        );
        assert!(
            !scheduler
                .authorizes_exact_session(task_id, "other-queue", session_id)
                .await
        );
        scheduler
            .executions
            .write()
            .await
            .get_mut(task_id)
            .unwrap()
            .canceled = true;
        assert!(
            !scheduler
                .authorizes_exact_session(task_id, &queue_id, session_id)
                .await
        );
    }

    #[tokio::test]
    async fn admitted_single_session_continues_and_accepts_comments_without_product_publication() {
        let mut task = matrix_task(TaskExecutionMode::Recurring);
        task.id = format!("unpublished-task-{}", uuid::Uuid::new_v4());
        task.run_mode = Some(crate::task::TaskRunMode::SingleSession);
        let session_id = format!("unpublished-session-{}", uuid::Uuid::new_v4());
        task.session_ids = vec![session_id.clone()];
        let (_dir, store) = store_with_task(&task);
        let manager = Arc::new(std::sync::Mutex::new(crate::sidecar::SidecarManager::new()));
        manager.lock().unwrap().insert_test_ready_frontend_sidecar(
            &session_id,
            1234,
            crate::sidecar::SidecarOwner::Task(task.id.clone()),
        );
        assert!(!session_metadata_exists(&session_id).await);
        let executions: ActiveExecutions = Arc::new(RwLock::new(HashMap::new()));
        let queue_id = claim_execution(&executions, &task.id).await.unwrap();
        let reservation = reserve_claimed_execution_session(
            &executions,
            &store,
            &task,
            &queue_id,
            Some(&manager),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(reservation.session_id, session_id);
        assert!(
            !reservation.initialize_session,
            "accepted identity must not be born twice"
        );
        drop(reservation);
        let comment = store
            .create_user_comment_with_session_probe(&task.id, "Continue here", None, |sid| {
                crate::sidecar::session_lifecycle::session_exists_for_continuation(&manager, sid)
            })
            .await
            .unwrap();
        assert_eq!(
            comment.conversation_session_id.as_deref(),
            Some(session_id.as_str())
        );
        assert_eq!(
            store.get(&task.id).await.unwrap().session_ids,
            vec![session_id]
        );
        release_execution(&executions, &task.id, &queue_id).await;
    }

    #[tokio::test]
    async fn rejected_continuation_preserves_previously_admitted_unpublished_session() {
        let mut task = matrix_task(TaskExecutionMode::Recurring);
        task.id = format!("unpublished-retry-{}", uuid::Uuid::new_v4());
        task.run_mode = Some(crate::task::TaskRunMode::SingleSession);
        let (_dir, store) = store_with_task(&task);
        let manager = Arc::new(std::sync::Mutex::new(crate::sidecar::SidecarManager::new()));
        let executions: ActiveExecutions = Arc::new(RwLock::new(HashMap::new()));
        let first_queue = claim_execution(&executions, &task.id).await.unwrap();
        let first = reserve_claimed_execution_session(
            &executions,
            &store,
            &task,
            &first_queue,
            Some(&manager),
        )
        .await
        .unwrap()
        .unwrap();
        let session_id = first.session_id.clone();
        assert!(first.initialize_session);
        assert!(
            !should_retain_task_owner_after_attempt(
                &task,
                Some(&session_id),
                false,
                false,
                !first.initialize_session,
            ),
            "a genuinely unadmitted birth still releases its owner"
        );
        manager.lock().unwrap().insert_test_ready_frontend_sidecar(
            &session_id,
            1234,
            crate::sidecar::SidecarOwner::Task(task.id.clone()),
        );
        drop(first);
        assert!(
            clear_pending_session_birth(&executions, &task.id, &first_queue, &session_id).await
        );
        // The exact admission path persists the relation independently of the product index.
        store
            .append_session_and_claim_pending_comments(&task.id, &session_id)
            .await
            .unwrap();
        assert!(should_retain_task_owner_after_attempt(
            &task,
            Some(&session_id),
            false,
            true,
            false,
        ));
        release_execution(&executions, &task.id, &first_queue).await;

        task = store.get(&task.id).await.unwrap();
        for _ in 0..2 {
            let queue_id = claim_execution(&executions, &task.id).await.unwrap();
            let continuation = reserve_claimed_execution_session(
                &executions,
                &store,
                &task,
                &queue_id,
                Some(&manager),
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(continuation.session_id, session_id);
            assert!(!continuation.initialize_session);
            assert!(!session_metadata_exists(&session_id).await);
            assert!(
                should_retain_task_owner_after_attempt(
                    &task,
                    Some(&session_id),
                    false,
                    false,
                    !continuation.initialize_session,
                ),
                "a rejected later attempt cannot retire an established Session"
            );
            drop(continuation);
            release_execution(&executions, &task.id, &queue_id).await;
        }
        task.status = TaskStatus::Stopped;
        assert!(
            !should_retain_task_owner_after_attempt(&task, Some(&session_id), false, false, true,),
            "terminal Task lifecycle still retires its owner"
        );
    }

    #[tokio::test]
    async fn terminal_status_write_failures_remain_retryable() {
        let mut task = matrix_task(TaskExecutionMode::Recurring);
        task.id = format!("task-transition-retry-{}", uuid::Uuid::new_v4());
        let (dir, store) = store_with_task(&task);
        let data_dir = dir.path().join("data");
        std::fs::remove_dir_all(&data_dir).unwrap();
        std::fs::write(&data_dir, "not-a-directory").unwrap();
        let control = acquire_task_control(&task.id).await;

        assert!(finish_task_with_control_held(
            &store,
            &task,
            "done",
            TransitionSource::EndCondition,
            &control,
        )
        .await
        .is_err());
        assert_eq!(
            store.get(&task.id).await.unwrap().status,
            TaskStatus::Running
        );

        assert!(
            block_task_with_control_held(&store, &task, "blocked".to_string(), &control,)
                .await
                .is_err()
        );
        assert_eq!(
            store.get(&task.id).await.unwrap().status,
            TaskStatus::Running
        );

        let wakeup = tokio::sync::Notify::new();
        wakeup.notify_one();
        assert!(
            retry_running_scheduler_after_transition_failure(
                &store,
                &task.id,
                &wakeup,
                Err("persist failed".to_string()),
            )
            .await
        );
    }

    #[tokio::test]
    async fn stop_fences_a_claimed_execution_before_runtime_dispatch() {
        let controller = TaskSchedulerController::new();
        let queue_id = claim_execution(&controller.executions, "task-1")
            .await
            .expect("claim execution");

        assert!(controller.authorize_dispatch("task-1", &queue_id).await);
        controller.cancel_execution("task-1").await;
        assert!(!controller.authorize_dispatch("task-1", &queue_id).await);

        release_execution(&controller.executions, "task-1", &queue_id).await;
        assert!(!controller.is_executing("task-1").await);
    }

    #[tokio::test]
    async fn shutdown_gate_rejects_every_new_execution_kind() {
        let controller = TaskSchedulerController::new();
        controller.shutting_down.store(true, Ordering::SeqCst);

        assert!(claim_execution_if_open(
            &controller.executions,
            &controller.shutting_down,
            "run-now",
            None
        )
        .await
        .is_err());
        assert!(claim_detector_invocation(
            &controller.executions,
            &controller.shutting_down,
            "detector",
            None
        )
        .await
        .is_err());
        assert!(claim_pending_activation(
            &controller.executions,
            &controller.shutting_down,
            "pending",
            None,
            None
        )
        .await
        .is_err());
        assert!(controller.executions.read().await.is_empty());
    }

    #[tokio::test]
    async fn detector_finish_before_wait_is_observed_without_timeout() {
        let lifecycle = DetectorExecutionLifecycle::new();
        lifecycle.finish();

        assert!(
            tokio::time::timeout(Duration::from_millis(50), lifecycle.wait_finished())
                .await
                .expect("a completed Detector lifecycle must not wait for the 8s fallback")
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_cancels_a_draft_detector_test_owned_by_the_task() {
        let app = tauri::test::mock_app();
        let controller = TaskSchedulerController::new();
        let task_id = "draft-detector-owner";
        let control = try_acquire_task_control(task_id).await.unwrap();
        let (queue_id, detector) =
            claim_detector_invocation(&controller.executions, &controller.shutting_down, task_id, None)
                .await
                .unwrap();
        let worker = tauri::async_runtime::spawn(run_test_detector_claimed(
            task_id.to_string(),
            queue_id,
            Arc::clone(&controller.executions),
            Arc::clone(&controller.app_handle),
            app.handle().clone(),
            DetectorRunRequest {
                task_id: task_id.to_string(),
                workspace_path: "/tmp".to_string(),
                trigger: crate::task_trigger::TaskTrigger {
                    source: crate::task_trigger::TaskTriggerSource::Time,
                    detector: crate::task_trigger::TaskTriggerDetector::Command {
                        command: crate::task_trigger::TaskTriggerCommand {
                            executable: "/bin/sh".to_string(),
                            args: vec!["-c".to_string(), "sleep 30".to_string()],
                            cwd: Some("/tmp".to_string()),
                        },
                        timeout_ms: Some(30_000),
                    },
                },
                cause: DetectorInvocationCause::Test,
                scheduled_at: None,
                checkpoint: None,
                checkpoint_revision: 0,
                checkpoint_updated_at: None,
                source_grant: false,
            },
            detector,
        ));
        drop(control);

        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if controller.is_executing(task_id).await {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let stop_control = acquire_task_control(task_id).await;
        controller
            .stop_with_control_held(task_id, &stop_control)
            .await
            .unwrap();
        let result = worker.await.unwrap();

        assert!(result.is_err());
        assert!(!controller.is_executing(task_id).await);
    }

    #[test]
    fn detector_test_checkpoint_sources_are_explicit_and_read_only() {
        let current_checkpoint =
            serde_json::Map::from_iter([("cursor".to_string(), serde_json::json!(41))]);
        let state = crate::task_trigger::TaskTriggerRuntimeState {
            checkpoint: Some(current_checkpoint.clone()),
            checkpoint_revision: 7,
            checkpoint_updated_at: Some(1_722_656_400_000),
            ..Default::default()
        };

        assert_eq!(
            detector_test_checkpoint_snapshot(&state, None),
            (7, Some(current_checkpoint.clone()), Some(1_722_656_400_000)),
            "task-id tests read the Task's current durable checkpoint"
        );

        let fixture = serde_json::Map::from_iter([("cursor".to_string(), serde_json::json!(99))]);
        assert_eq!(
            detector_test_checkpoint_snapshot(&state, Some(Some(fixture.clone()))),
            (0, Some(fixture), None),
            "an explicit CLI fixture is an isolated revision-zero snapshot"
        );
        assert_eq!(
            detector_test_checkpoint_snapshot(&state, Some(None)),
            (0, None, None),
            "a spec-file test starts from an explicit null checkpoint"
        );
        assert_eq!(state.checkpoint, Some(current_checkpoint));
        assert_eq!(state.checkpoint_revision, 7);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn aborting_a_detector_test_request_cancels_the_tree_and_releases_its_claim() {
        let app = tauri::test::mock_app();
        let executions: ActiveExecutions = Arc::new(RwLock::new(HashMap::new()));
        let app_handle: Arc<RwLock<Option<AppHandle>>> = Arc::new(RwLock::new(None));
        let shutting_down = Arc::new(AtomicBool::new(false));
        let owner_id = "detector-request-abort".to_string();
        let (queue_id, detector) =
            claim_detector_invocation(&executions, &shutting_down, &owner_id, None)
                .await
                .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let child_pid_path = dir.path().join("test-request-child.pid");
        let trigger = crate::task_trigger::TaskTrigger {
            source: crate::task_trigger::TaskTriggerSource::Time,
            detector: crate::task_trigger::TaskTriggerDetector::Command {
                command: crate::task_trigger::TaskTriggerCommand {
                    executable: "/bin/sh".to_string(),
                    args: vec![
                        "-c".to_string(),
                        "sleep 30 & echo $! > \"$1\"; wait".to_string(),
                        "detector".to_string(),
                        child_pid_path.to_string_lossy().into_owned(),
                    ],
                    cwd: Some(dir.path().to_string_lossy().into_owned()),
                },
                timeout_ms: Some(30_000),
            },
        };
        let workspace_path = dir.path().to_string_lossy().into_owned();
        let executions_for_request = Arc::clone(&executions);
        let app_handle_for_request = Arc::clone(&app_handle);
        let mock_handle = app.handle().clone();
        let request = tauri::async_runtime::spawn(async move {
            let mut request_guard =
                DetectorRequestCancellationGuard::new(detector.cancellation.clone());
            let worker = tauri::async_runtime::spawn(run_test_detector_claimed(
                owner_id,
                queue_id,
                executions_for_request,
                app_handle_for_request,
                mock_handle,
                DetectorRunRequest {
                    task_id: "detector-request-abort".to_string(),
                    workspace_path,
                    trigger,
                    cause: DetectorInvocationCause::Test,
                    scheduled_at: None,
                    checkpoint: None,
                    checkpoint_revision: 0,
                    checkpoint_updated_at: None,
                    source_grant: false,
                },
                detector,
            ));
            let result = worker.await.expect("Detector worker must not panic");
            request_guard.disarm();
            result
        });

        let child_pid = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Ok(value) = std::fs::read_to_string(&child_pid_path) {
                    if let Ok(pid) = value.trim().parse::<u32>() {
                        break pid;
                    }
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("Detector descendant must become observable before request abort");

        request.abort();
        assert!(request.await.is_err(), "the request future must be aborted");
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if executions.read().await.is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the detached worker must settle and release its exact claim");

        let still_alive = crate::process_cmd::new("/bin/sh")
            .args(["-c", &format!("kill -0 {child_pid} 2>/dev/null")])
            .status()
            .expect("probe Detector descendant")
            .success();
        assert!(
            !still_alive,
            "Detector descendant {child_pid} survived request cancellation"
        );

        let quiet = r#"{"protocolVersion":1,"control":{"decision":"quiet","reason":{"code":"request_recovered","message":"recovered"}}}"#;
        let (next_queue_id, next_detector) =
            claim_detector_invocation(&executions, &shutting_down, "detector-request-abort", None)
                .await
                .expect("a later test must be admitted after exact cleanup");
        let next_result = run_test_detector_claimed(
            "detector-request-abort".to_string(),
            next_queue_id,
            Arc::clone(&executions),
            Arc::clone(&app_handle),
            app.handle().clone(),
            DetectorRunRequest {
                task_id: "detector-request-abort".to_string(),
                workspace_path: dir.path().to_string_lossy().into_owned(),
                trigger: crate::task_trigger::TaskTrigger {
                    source: crate::task_trigger::TaskTriggerSource::Time,
                    detector: crate::task_trigger::TaskTriggerDetector::Command {
                        command: crate::task_trigger::TaskTriggerCommand {
                            executable: "/bin/sh".to_string(),
                            args: vec!["-c".to_string(), format!("printf '%s' '{quiet}'")],
                            cwd: Some(dir.path().to_string_lossy().into_owned()),
                        },
                        timeout_ms: Some(5_000),
                    },
                },
                cause: DetectorInvocationCause::Test,
                scheduled_at: None,
                checkpoint: None,
                checkpoint_revision: 0,
                checkpoint_updated_at: None,
                source_grant: false,
            },
            next_detector,
        )
        .await
        .expect("a later Detector process must complete after cleanup");
        assert_eq!(
            next_result.decision,
            crate::task_trigger::DetectorDecision::Quiet
        );
    }

    #[tokio::test]
    async fn detached_check_now_pending_queue_is_waited_not_redispatched() {
        let executions: ActiveExecutions = Arc::new(RwLock::new(HashMap::new()));
        let shutting_down = Arc::new(AtomicBool::new(false));
        let queue_id = match claim_pending_activation(
            &executions,
            &shutting_down,
            "task-detached-check",
            Some("queue-check-now"),
            None,
        )
        .await
        .unwrap()
        {
            PendingActivationClaim::Claimed(queue_id) => queue_id,
            PendingActivationClaim::AlreadyOwned(_) => panic!("first owner must claim"),
        };
        assert_eq!(queue_id, "queue-check-now");
        assert_eq!(
            claim_pending_activation(
                &executions,
                &shutting_down,
                "task-detached-check",
                Some("queue-check-now"),
                None,
            )
            .await
            .unwrap(),
            PendingActivationClaim::AlreadyOwned(queue_id.clone())
        );

        let waiter_executions = Arc::clone(&executions);
        let waiter_shutdown = Arc::clone(&shutting_down);
        let waiter_queue = queue_id.clone();
        let mut waiter = tauri::async_runtime::spawn(async move {
            wait_for_exact_execution_settlement(
                &waiter_executions,
                &waiter_shutdown,
                "task-detached-check",
                &waiter_queue,
            )
            .await
        });
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut waiter)
                .await
                .is_err(),
            "recovery must wait for the live exact owner"
        );
        release_execution(&executions, "task-detached-check", &queue_id).await;
        assert!(tokio::time::timeout(Duration::from_secs(1), waiter)
            .await
            .expect("waiter should observe exact settlement")
            .expect("waiter should not panic"));
        assert!(executions.read().await.is_empty());
    }

    #[tokio::test]
    async fn scheduler_sleep_reloads_a_rerun_that_follows_terminal_check_now() {
        let controller = TaskSchedulerController::new();
        let wakeup = Arc::new(tokio::sync::Notify::new());
        let waiter_wakeup = Arc::clone(&wakeup);
        let authoritative_status = Arc::new(RwLock::new(TaskStatus::Done));
        let waiter_status = Arc::clone(&authoritative_status);
        controller
            .wakeups
            .write()
            .await
            .insert("task-check-now".to_string(), wakeup);
        let waiter = tauri::async_runtime::spawn(async move {
            let reached_deadline = sleep_until_wallclock_or_wakeup(
                Utc::now() + chrono::Duration::minutes(5),
                &waiter_wakeup,
            )
            .await;
            (reached_deadline, *waiter_status.read().await)
        });
        tokio::task::yield_now().await;
        *authoritative_status.write().await = TaskStatus::Running;
        controller.wake_task_schedule("task-check-now").await;
        let (reached_deadline, observed_status) =
            tokio::time::timeout(Duration::from_secs(1), waiter)
                .await
                .expect("manual wake should not wait for the stale deadline")
                .expect("waiter should not panic");
        assert!(!reached_deadline);
        assert_eq!(
            observed_status,
            TaskStatus::Running,
            "the awakened scheduler must reload a rerun committed after check-now terminalized"
        );
    }

    #[tokio::test]
    async fn stale_execution_generation_cannot_authorize_after_rerun_claims() {
        let executions: ActiveExecutions = Arc::new(RwLock::new(HashMap::new()));
        let first_queue = claim_execution(&executions, "task-rerun").await.unwrap();
        release_execution(&executions, "task-rerun", &first_queue).await;
        let second_queue = claim_execution(&executions, "task-rerun").await.unwrap();

        assert_ne!(first_queue, second_queue);
        assert!(!execution_is_authorized(&executions, "task-rerun", &first_queue).await);
        assert!(execution_is_authorized(&executions, "task-rerun", &second_queue).await);

        release_execution(&executions, "task-rerun", &second_queue).await;
    }

    #[tokio::test]
    async fn managed_batch_session_binding_requires_the_exact_live_claim() {
        let controller = TaskSchedulerController::new();
        let queue_id = claim_execution(&controller.executions, "managed-task")
            .await
            .unwrap();

        assert!(
            controller
                .bind_execution_session("managed-task", &queue_id, "session-a")
                .await
        );
        assert_eq!(
            controller
                .executions
                .read()
                .await
                .get("managed-task")
                .and_then(|execution| execution.session_id.as_deref()),
            Some("session-a")
        );
        assert!(
            !controller
                .bind_execution_session("managed-task", "stale-queue", "session-b")
                .await
        );
        controller.cancel_execution("managed-task").await;
        assert!(
            !controller
                .bind_execution_session("managed-task", &queue_id, "session-b")
                .await
        );

        release_execution(&controller.executions, "managed-task", &queue_id).await;
    }

    #[tokio::test]
    async fn task_control_serializes_only_the_same_task() {
        let first_task = format!("task-control-first-{}", uuid::Uuid::new_v4());
        let other_task = format!("task-control-other-{}", uuid::Uuid::new_v4());
        let guard = acquire_task_control(&first_task).await;

        assert!(try_acquire_task_control(&first_task).await.is_none());
        assert!(try_acquire_task_control(&other_task).await.is_some());

        drop(guard);
        assert!(try_acquire_task_control(&first_task).await.is_some());
    }

    #[tokio::test]
    async fn run_now_reservation_keeps_a_new_session_transient_until_runtime_admission() {
        let task: Task = serde_json::from_value(serde_json::json!({
            "id": "task-run-now",
            "name": "run now",
            "executor": "agent",
            "workspaceId": "workspace",
            "workspacePath": "/tmp/workspace",
            "executionMode": "recurring",
            "runMode": "new-session",
            "intervalMinutes": 60,
            "sessionIds": ["previous-run"],
            "status": "stopped",
            "tags": [],
            "createdAt": 1,
            "updatedAt": 1,
            "statusHistory": [],
            "dispatchOrigin": "direct"
        }))
        .unwrap();
        let (_dir, store) = store_with_task(&task);
        let task = store.get("task-run-now").await.unwrap();
        let executions: ActiveExecutions = Arc::new(RwLock::new(HashMap::new()));
        let queue_id = claim_execution(&executions, &task.id).await.unwrap();

        let returned_session =
            reserve_claimed_execution_session(&executions, &store, &task, &queue_id, None)
                .await
                .unwrap()
                .expect("ordinary Task execution must reserve a Session");

        let bound_session = executions
            .read()
            .await
            .get(&task.id)
            .and_then(|execution| execution.session_id.clone());
        let persisted = store.get(&task.id).await.unwrap();
        assert_ne!(returned_session.session_id, "previous-run");
        assert_eq!(
            bound_session.as_deref(),
            Some(returned_session.session_id.as_str())
        );
        assert_eq!(
            persisted.session_ids.last().map(String::as_str),
            Some("previous-run"),
            "new-session relation is persisted only by the Runtime admission callback"
        );

        drop(returned_session);
        release_execution(&executions, &task.id, &queue_id).await;
    }

    #[tokio::test]
    async fn metadata_birth_releases_lifecycle_while_execution_remains_active() {
        let session_id = format!("shared-session-{}", uuid::Uuid::new_v4());
        let task: Task = serde_json::from_value(serde_json::json!({
            "id": "task-shared-session",
            "name": "shared session",
            "executor": "agent",
            "workspaceId": "workspace",
            "workspacePath": "/tmp/workspace",
            "executionMode": "recurring",
            "runMode": "single-session",
            "preselectedSessionId": session_id.clone(),
            "intervalMinutes": 60,
            "sessionIds": [],
            "status": "running",
            "tags": [],
            "createdAt": 1,
            "updatedAt": 1,
            "statusHistory": [],
            "dispatchOrigin": "direct"
        }))
        .unwrap();
        let (_dir, store) = store_with_task(&task);
        let task = store.get(&task.id).await.unwrap();
        let executions: ActiveExecutions = Arc::new(RwLock::new(HashMap::new()));
        let queue_id = claim_execution(&executions, &task.id).await.unwrap();
        let reservation =
            reserve_claimed_execution_session(&executions, &store, &task, &queue_id, None)
                .await
                .unwrap()
                .expect("ordinary Task execution must reserve a Session");
        assert_ne!(reservation.session_id, session_id);
        assert!(reservation.initialize_session);
        let rebound = store.get(&task.id).await.unwrap();
        assert_eq!(
            rebound.preselected_session_id.as_deref(),
            Some(reservation.session_id.as_str())
        );
        assert!(!rebound.session_ids.iter().any(|value| value == &session_id));
        assert!(rebound
            .session_ids
            .iter()
            .any(|value| value == &reservation.session_id));

        let (acquired_tx, mut acquired_rx) = tokio::sync::mpsc::unbounded_channel();
        let session_for_waiter = reservation.session_id.clone();
        let waiter = tauri::async_runtime::spawn(async move {
            let _guard = crate::sidecar::acquire_session_lifecycle(&[&session_for_waiter]).await;
            let _ = acquired_tx.send(());
        });
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), acquired_rx.recv())
                .await
                .is_err(),
            "a Starting joiner must remain behind the creator's metadata-birth boundary"
        );

        let reservation_session_id = reservation.session_id.clone();
        let dispatch_lifecycle = Arc::clone(&reservation.birth_lifecycle);
        drop(reservation);
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), acquired_rx.recv())
                .await
                .is_err(),
            "dispatch must share the reservation's existing lifecycle acquisition"
        );
        drop(dispatch_lifecycle);
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), acquired_rx.recv())
                .await
                .is_err(),
            "dropping the worker-side leases must not release exact-generation birth authority"
        );
        assert!(
            clear_pending_session_birth(&executions, &task.id, &queue_id, &reservation_session_id)
                .await,
            "metadata birth must clear only the exact generation's long-lived lease"
        );
        assert!(
            executions.read().await.contains_key(&task.id),
            "the AI turn remains active after Session metadata is born"
        );
        tokio::time::timeout(std::time::Duration::from_secs(2), acquired_rx.recv())
            .await
            .expect("joiner should acquire after metadata birth, before the AI turn completes")
            .expect("joiner should report its acquisition");
        tokio::time::timeout(std::time::Duration::from_secs(2), waiter)
            .await
            .expect("joiner should resume after metadata birth")
            .expect("joiner task should not panic");
        release_execution(&executions, &task.id, &queue_id).await;
    }

    #[tokio::test]
    async fn abandoned_worker_keeps_birth_lifecycle_until_metadata_observer_clears_it() {
        let task_id = "task-abandoned-birth";
        let session_id = format!("abandoned-birth-{}", uuid::Uuid::new_v4());
        let executions: ActiveExecutions = Arc::new(RwLock::new(HashMap::new()));
        let queue_id = claim_execution(&executions, task_id).await.unwrap();
        let lifecycle = Arc::new(crate::sidecar::acquire_session_lifecycle(&[&session_id]).await);
        {
            let mut active = executions.write().await;
            let execution = active.get_mut(task_id).unwrap();
            execution.session_id = Some(session_id.clone());
            execution.pending_session_birth = Some(PendingSessionBirth {
                session_id: session_id.clone(),
                _lifecycle: Arc::clone(&lifecycle),
            });
        }
        drop(lifecycle);
        let claim = ExecutionClaimGuard::new(
            Arc::clone(&executions),
            Arc::new(RwLock::new(None)),
            task_id.to_string(),
            queue_id.clone(),
        );
        drop(claim);
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if executions
                    .read()
                    .await
                    .get(task_id)
                    .is_some_and(|execution| execution.state == TaskExecutionState::StopFailed)
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("abandoned worker should become a visible StopFailed generation");

        let (acquired_tx, mut acquired_rx) = tokio::sync::mpsc::unbounded_channel();
        let session_for_waiter = session_id.clone();
        let waiter = tauri::async_runtime::spawn(async move {
            let _guard = crate::sidecar::acquire_session_lifecycle(&[&session_for_waiter]).await;
            let _ = acquired_tx.send(());
        });
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(75), acquired_rx.recv())
                .await
                .is_err(),
            "worker loss must not release exact-generation birth authority"
        );

        assert!(clear_pending_session_birth(&executions, task_id, &queue_id, &session_id).await);
        tokio::time::timeout(std::time::Duration::from_secs(2), acquired_rx.recv())
            .await
            .expect("metadata birth should release the exact generation's lease")
            .expect("next creator should report its acquisition");
        tokio::time::timeout(std::time::Duration::from_secs(2), waiter)
            .await
            .expect("next creator should finish after metadata birth")
            .expect("next creator should not panic");
        release_execution(&executions, task_id, &queue_id).await;
    }

    #[tokio::test]
    async fn managed_batch_reservation_does_not_bind_or_persist_a_session() {
        let task: Task = serde_json::from_value(serde_json::json!({
            "id": "managed-batch",
            "name": "memory batch",
            "executor": "agent",
            "workspaceId": "workspace",
            "workspacePath": "/tmp/workspace",
            "executionMode": "recurring",
            "runMode": "new-session",
            "intervalMinutes": 60,
            "managedKind": "memory_auto_update_batch",
            "sessionIds": [],
            "status": "stopped",
            "tags": [],
            "createdAt": 1,
            "updatedAt": 1,
            "statusHistory": [],
            "dispatchOrigin": "direct"
        }))
        .unwrap();
        let (_dir, store) = store_with_task(&task);
        let task = store.get("managed-batch").await.unwrap();
        let executions: ActiveExecutions = Arc::new(RwLock::new(HashMap::new()));
        let queue_id = claim_execution(&executions, &task.id).await.unwrap();

        let reserved =
            reserve_claimed_execution_session(&executions, &store, &task, &queue_id, None)
                .await
                .unwrap();

        let bound_session = executions
            .read()
            .await
            .get(&task.id)
            .and_then(|execution| execution.session_id.clone());
        let persisted = store.get(&task.id).await.unwrap();
        assert!(reserved.is_none());
        assert_eq!(bound_session, None);
        assert!(persisted.session_ids.is_empty());

        release_execution(&executions, &task.id, &queue_id).await;
    }

    #[tokio::test]
    async fn active_execution_protects_its_reserved_session_until_release() {
        let executions: ActiveExecutions = Arc::new(RwLock::new(HashMap::new()));
        executions.write().await.insert(
            "task-1".to_string(),
            ActiveTaskExecution {
                scheduled_at: None,
                notification_policy: None,
                queue_id: "queue-1".to_string(),
                canceled: false,
                disarm_only: false,
                session_id: Some("session-1".to_string()),
                pending_session_birth: None,
                state: TaskExecutionState::Running,
                error: None,
                detector: None,
            },
        );

        assert!(active_execution_protects_session(&executions, "session-1").await);
        release_execution(&executions, "task-1", "queue-1").await;
        assert!(!active_execution_protects_session(&executions, "session-1").await);
    }

    #[tokio::test]
    async fn abandoned_worker_claim_becomes_visible_stop_failure() {
        let executions: ActiveExecutions = Arc::new(RwLock::new(HashMap::new()));
        let app_handle = Arc::new(RwLock::new(None));
        let queue_id = claim_execution(&executions, "task-abandoned")
            .await
            .unwrap();
        let claim = ExecutionClaimGuard::new(
            Arc::clone(&executions),
            app_handle,
            "task-abandoned".to_string(),
            queue_id,
        );

        drop(claim);
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                let state = executions
                    .read()
                    .await
                    .get("task-abandoned")
                    .map(|execution| execution.state);
                if state == Some(TaskExecutionState::StopFailed) {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("Drop cleanup should surface an unsettled worker");
    }

    #[tokio::test]
    async fn worker_settlement_does_not_clear_an_unconfirmed_stop() {
        let executions: ActiveExecutions = Arc::new(RwLock::new(HashMap::new()));
        let app_handle = Arc::new(RwLock::new(None));
        let queue_id = claim_execution(&executions, "task-stop-failed")
            .await
            .unwrap();
        {
            let mut active = executions.write().await;
            let execution = active.get_mut("task-stop-failed").unwrap();
            execution.canceled = true;
            execution.state = TaskExecutionState::StopFailed;
            execution.error = Some("stop not confirmed".to_string());
        }
        let claim = ExecutionClaimGuard::new(
            Arc::clone(&executions),
            app_handle,
            "task-stop-failed".to_string(),
            queue_id.clone(),
        );

        claim.settle().await;

        let active = executions.read().await;
        let execution = active.get("task-stop-failed").unwrap();
        assert_eq!(execution.queue_id, queue_id);
        assert_eq!(execution.state, TaskExecutionState::StopFailed);
    }

    #[tokio::test]
    async fn runtime_termination_ambiguity_keeps_the_exact_execution_retryable() {
        let executions: ActiveExecutions = Arc::new(RwLock::new(HashMap::new()));
        let app_handle = Arc::new(RwLock::new(None));
        let queue_id = claim_execution(&executions, "task-orphan").await.unwrap();
        retain_unconfirmed_execution(
            &executions,
            "task-orphan",
            &queue_id,
            "runtime process may still be alive".to_string(),
        )
        .await;
        let claim = ExecutionClaimGuard::new(
            Arc::clone(&executions),
            app_handle,
            "task-orphan".to_string(),
            queue_id.clone(),
        );

        claim.settle().await;

        let active = executions.read().await;
        let execution = active.get("task-orphan").unwrap();
        assert_eq!(execution.queue_id, queue_id);
        assert!(execution.canceled);
        assert_eq!(execution.state, TaskExecutionState::StopFailed);
        assert_eq!(
            execution.error.as_deref(),
            Some("runtime process may still be alive")
        );
    }

    #[tokio::test]
    async fn runtime_termination_ambiguity_still_authorizes_terminal_settlement() {
        let executions: ActiveExecutions = Arc::new(RwLock::new(HashMap::new()));
        let queue_id = claim_execution(&executions, "task-orphan-settlement")
            .await
            .unwrap();
        retain_unconfirmed_execution(
            &executions,
            "task-orphan-settlement",
            &queue_id,
            "runtime process may still be alive".to_string(),
        )
        .await;

        let active = executions.read().await;
        let execution = active.get("task-orphan-settlement").unwrap();
        assert!(execution_authorizes_terminal_settlement(
            execution, &queue_id, true,
        ));
        assert!(!execution_authorizes_terminal_settlement(
            execution,
            "another-generation",
            true,
        ));
        assert!(!execution_authorizes_terminal_settlement(
            execution, &queue_id, false,
        ));
    }

    #[test]
    fn attached_task_protects_its_session_until_terminal_completion() {
        let mut task: Task = serde_json::from_value(serde_json::json!({
            "id": "attached-task",
            "name": "Space issue",
            "executor": "agent",
            "workspaceId": "workspace",
            "workspacePath": "/tmp/workspace",
            "executionMode": "once",
            "sessionIds": ["session-1"],
            "status": "running",
            "tags": [],
            "createdAt": 1,
            "updatedAt": 1,
            "statusHistory": [],
            "dispatchOrigin": "attached-session"
        }))
        .unwrap();

        for status in [
            TaskStatus::Todo,
            TaskStatus::Running,
            TaskStatus::Verifying,
            TaskStatus::Blocked,
            TaskStatus::Stopped,
        ] {
            task.status = status;
            assert!(task_protects_session_identity(&task, "session-1"));
        }
        for status in [TaskStatus::Done, TaskStatus::Archived, TaskStatus::Deleted] {
            task.status = status;
            assert!(!task_protects_session_identity(&task, "session-1"));
        }
        task.status = TaskStatus::Running;
        task.deleted = true;
        assert!(!task_protects_session_identity(&task, "session-1"));
    }

    #[test]
    fn only_running_direct_single_session_tasks_protect_idle_identity() {
        let mut task: Task = serde_json::from_value(serde_json::json!({
            "id": "direct-task",
            "name": "Direct",
            "executor": "agent",
            "workspaceId": "workspace",
            "workspacePath": "/tmp/workspace",
            "executionMode": "recurring",
            "runMode": "single-session",
            "preselectedSessionId": "session-1",
            "sessionIds": [],
            "status": "running",
            "tags": [],
            "createdAt": 1,
            "updatedAt": 1,
            "statusHistory": [],
            "dispatchOrigin": "direct"
        }))
        .unwrap();

        assert!(task_protects_session_identity(&task, "session-1"));
        task.status = TaskStatus::Stopped;
        assert!(!task_protects_session_identity(&task, "session-1"));
        task.status = TaskStatus::Running;
        task.run_mode = Some(crate::task::TaskRunMode::NewSession);
        assert!(!task_protects_session_identity(&task, "session-1"));
    }

    #[test]
    fn loop_is_not_a_valid_task_schedule() {
        let mut task: Task = serde_json::from_value(serde_json::json!({
            "id": "task-1",
            "name": "test",
            "executor": "agent",
            "workspaceId": "workspace",
            "workspacePath": "/tmp/workspace",
            "executionMode": "loop",
            "sessionIds": [],
            "status": "running",
            "tags": [],
            "createdAt": 1,
            "updatedAt": 1,
            "statusHistory": [],
            "dispatchOrigin": "direct"
        }))
        .unwrap();
        task.execution_mode = TaskExecutionMode::Loop;
        assert!(validate_task_schedule(&task).is_err());
    }

    #[test]
    fn recurring_start_at_is_the_first_trigger_anchor() {
        let task: Task = serde_json::from_value(serde_json::json!({
            "id": "task-start-at",
            "name": "Memory Gardener",
            "executor": "agent",
            "workspaceId": "ws",
            "workspacePath": "/tmp/ws",
            "executionMode": "recurring",
            "intervalMinutes": 4320,
            "startAt": "2099-07-08T00:00:00Z",
            "sessionIds": [],
            "status": "running",
            "tags": [],
            "createdAt": 1,
            "updatedAt": 1,
            "statusHistory": [],
            "dispatchOrigin": "direct"
        }))
        .expect("task json");

        assert_eq!(
            next_execution_at(&task).unwrap().unwrap().to_rfc3339(),
            "2099-07-08T00:00:00+00:00"
        );
    }

    #[test]
    fn manual_history_does_not_skip_the_first_scheduled_anchor() {
        let task: Task = serde_json::from_value(serde_json::json!({
            "id": "task-manual-first",
            "name": "Memory Gardener",
            "executor": "agent",
            "workspaceId": "ws",
            "workspacePath": "/tmp/ws",
            "executionMode": "recurring",
            "intervalMinutes": 4320,
            "startAt": "2099-07-08T00:00:00Z",
            "sessionIds": [],
            "status": "running",
            "tags": [],
            "createdAt": 1,
            "updatedAt": 1,
            "lastExecutedAt": 2,
            "executionCount": 1,
            "statusHistory": [],
            "dispatchOrigin": "direct"
        }))
        .unwrap();

        assert_eq!(
            next_execution_at(&task).unwrap().unwrap().to_rfc3339(),
            "2099-07-08T00:00:00+00:00"
        );
    }

    #[test]
    fn recurring_schedule_uses_the_last_timer_run_not_run_now() {
        let now = Utc::now();
        let scheduled = now - chrono::Duration::minutes(10);
        let manual = now - chrono::Duration::minutes(1);
        let task: Task = serde_json::from_value(serde_json::json!({
            "id": "task-anchor",
            "name": "anchored",
            "executor": "agent",
            "workspaceId": "ws",
            "workspacePath": "/tmp/ws",
            "executionMode": "recurring",
            "intervalMinutes": 60,
            "sessionIds": [],
            "status": "running",
            "tags": [],
            "createdAt": 1,
            "updatedAt": 1,
            "lastExecutedAt": manual.timestamp_millis(),
            "lastScheduledAt": scheduled.timestamp_millis(),
            "executionCount": 2,
            "statusHistory": [],
            "dispatchOrigin": "direct"
        }))
        .unwrap();

        let next = next_execution_at(&task).unwrap().unwrap();
        let expected = scheduled + chrono::Duration::minutes(60);
        assert!((next - expected).num_seconds().abs() <= 1);
    }

    #[test]
    fn ses7_detector_ignores_session_occupation_until_activation() {
        use crate::wake_policy::Decision;
        let mut task = matrix_task(TaskExecutionMode::Recurring);
        task.id = "ses7-detector".into();
        let mut round = WakeRound::default();
        assert!(matches!(round.check(&task, None, true, true, true, Instant::now()), Decision::Deliver));
        assert!(matches!(round.check(&task, None, true, true, false, Instant::now()), Decision::Park { reason: "blocked" }));
    }

    #[test]
    fn ses7_park_is_counted_once_per_episode() {
        let mut task = matrix_task(TaskExecutionMode::Recurring);
        task.id = "ses7-repeated".into();
        let mut round = WakeRound::default();
        for busy in [true,true,true,false,true] {
            round.check(&task, None, busy, false, false, Instant::now());
        }
        let view = serde_json::to_value(wake::snapshot(&task.id)).unwrap();
        assert_eq!(view["counts"]["park.busy"], 2);
    }

    #[tokio::test]
    async fn ses7_wakeup_reloads_and_honors_shutdown() {
        let stale = matrix_task(TaskExecutionMode::Recurring);
        let mut current = stale.clone();
        current.name = "changed during defer".into();
        let (_dir, store) = store_with_task(&current);
        let shutdown = AtomicBool::new(false);
        assert_eq!(WakeRound::reload(&stale,&store,&shutdown).await.unwrap().name, current.name);
        shutdown.store(true, Ordering::SeqCst);
        assert!(WakeRound::reload(&stale,&store,&shutdown).await.is_none());
        current.status = TaskStatus::Stopped;
        let (_dir, stopped) = store_with_task(&current);
        assert!(WakeRound::reload(&stale,&stopped,&AtomicBool::new(false)).await.is_none());
    }

    #[tokio::test]
    async fn ses7_denial_releases_owner_without_start_or_error() {
        let mut task = matrix_task(TaskExecutionMode::Recurring);
        task.id = "ses7-exhausted".into();
        task.end_conditions = Some(crate::task::TaskEndConditions {max_executions:Some(1),..Default::default()});
        task.execution_count = 1;
        let (_dir, store) = store_with_task(&task);
        let executions: ActiveExecutions = Arc::new(RwLock::new(HashMap::new()));
        let queue = claim_execution(&executions, &task.id).await.unwrap();
        let mut reserved = reserve_claimed_execution_session(&executions, &store, &task, &queue, None)
            .await.unwrap();
        let session_id = reserved.as_ref().unwrap().session_id.clone();
        assert!(executions.read().await[&task.id].pending_session_birth.is_some());
        let mut started = false;
        let result = admit_attempt(
            &task, &queue, TaskExecutionTrigger::Scheduled, Instant::now(),
            async { started = true; },
            release_denied_reservation(None, &task, &executions, &queue, &mut reserved),
        ).await;
        assert!(matches!(result, Err(RunDisposition::Continue)));
        assert!(!started && reserved.is_none());
        assert!(executions.read().await[&task.id].pending_session_birth.is_none());
        let _guard = tokio::time::timeout(Duration::from_secs(2),
            crate::sidecar::acquire_session_lifecycle(&[&session_id])).await.unwrap();
        assert_eq!(store.get(&task.id).await.unwrap().status, TaskStatus::Running);
        assert!(!wake::reserved(&task.id));
    }

    fn matrix_task(mode: TaskExecutionMode) -> Task {
        let mut task: Task = serde_json::from_value(serde_json::json!({
            "id": "task-detector-matrix",
            "name": "detector matrix",
            "executor": "agent",
            "workspaceId": "ws",
            "workspacePath": "/tmp/ws",
            "executionMode": "once",
            "sessionIds": [],
            "status": "running",
            "tags": [],
            "createdAt": 1,
            "updatedAt": 1,
            "executionCount": 0,
            "statusHistory": [],
            "dispatchOrigin": "direct"
        }))
        .unwrap();
        task.execution_mode = mode;
        task
    }

    #[tokio::test]
    async fn continuity_contract_quiet_one_shot_waits_for_proof() {
        for mode in [TaskExecutionMode::Once, TaskExecutionMode::Scheduled] {
            let mut task = matrix_task(mode);
            task.id = uuid::Uuid::new_v4().to_string();
            task.status = TaskStatus::Todo;
            let workspace = tempfile::tempdir().unwrap();
            task.workspace_path = workspace.path().to_string_lossy().into_owned();
            task.run_mode = Some(crate::task::TaskRunMode::NewSession);
            task.preselected_session_id = None;
            task.session_ids.clear();
            let quiet = r#"{"protocolVersion":1,"control":{"decision":"quiet","reason":{"code":"unchanged","message":"No change"}}}"#;
            task.trigger = Some(crate::task_trigger::TaskTrigger {
                source: crate::task_trigger::TaskTriggerSource::Time,
                detector: crate::task_trigger::TaskTriggerDetector::Command {
                    command: crate::task_trigger::TaskTriggerCommand {
                        executable: "/bin/sh".to_string(),
                        args: vec!["-c".to_string(), format!("printf '%s' '{quiet}'")],
                        cwd: Some(workspace.path().to_string_lossy().into_owned()),
                    },
                    timeout_ms: Some(5_000),
                },
            });
            let (_dir, store) = store_with_task(&task);
            let action = serde_json::from_str(r#"{"op":"add","id":"verify","label":"acceptance","kind":"verification","required":true}"#).unwrap();
            store
                .change_continuity(&task.id, action, crate::task::EvidencePrincipal::Api)
                .await
                .unwrap();
            store
                .update_status(TaskUpdateStatusInput {
                    id: task.id.clone(),
                    status: TaskStatus::Running,
                    actor: TransitionActor::System,
                    source: Some(TransitionSource::Scheduler),
                    message: None,
                })
                .await
                .unwrap();
            let executions: ActiveExecutions = Arc::new(RwLock::new(HashMap::new()));
            let shutting_down = Arc::new(AtomicBool::new(false));
            let app_handle: Arc<RwLock<Option<AppHandle>>> = Arc::new(RwLock::new(None));
            let (queue_id, detector) =
                claim_detector_invocation(&executions, &shutting_down, &task.id, None)
                    .await
                    .unwrap();

            let result = run_command_check_claimed(
                &task.id,
                &queue_id,
                &store,
                &executions,
                &app_handle,
                CommandCheckInvocation {
                    cause: DetectorInvocationCause::Scheduled,
                    scheduled_at: Some(1),
                    detector_lifecycle: detector,
                    detach_activation: true,
                    schedule_wakeup: None,
                    detector_result_override: Some(Ok(crate::task_trigger::DetectorRunSuccess {
                        invocation_id: "quiet-no-session".to_string(),
                        decision: crate::task_trigger::DetectorDecision::Quiet,
                        reason: crate::task_trigger::TaskTriggerReason {
                            code: "unchanged".to_string(),
                            message: "No change".to_string(),
                        },
                        event: None,
                        handoff: None,
                        next_checkpoint: None,
                        duration_ms: 1,
                        exit_code: 0,
                        stderr_tail: None,
                    })),
                },
            )
            .await
            .expect("quiet check should commit successfully");

            assert!(!result.activation_detached);
            assert!(matches!(result.disposition, RunDisposition::Stop));
            let blocked = store.get(&task.id).await.unwrap();
            assert_eq!(blocked.status, TaskStatus::Blocked);
            assert_eq!(blocked.execution_count, 0);
            assert_eq!(
                serde_json::to_value(blocked).unwrap()["missingEvidence"],
                serde_json::json!(["verify"])
            );
        }
    }

    #[tokio::test]
    async fn quiet_detector_check_never_reserves_or_persists_a_session() {
        let workspace = tempfile::tempdir().unwrap();
        let mut task = matrix_task(TaskExecutionMode::Recurring);
        task.id = format!("task-quiet-no-session-{}", uuid::Uuid::new_v4());
        task.workspace_path = workspace.path().to_string_lossy().into_owned();
        task.run_mode = Some(crate::task::TaskRunMode::NewSession);
        task.preselected_session_id = None;
        task.session_ids.clear();
        let quiet = r#"{"protocolVersion":1,"control":{"decision":"quiet","reason":{"code":"unchanged","message":"No change"}}}"#;
        task.trigger = Some(crate::task_trigger::TaskTrigger {
            source: crate::task_trigger::TaskTriggerSource::Time,
            detector: crate::task_trigger::TaskTriggerDetector::Command {
                command: crate::task_trigger::TaskTriggerCommand {
                    executable: "/bin/sh".to_string(),
                    args: vec!["-c".to_string(), format!("printf '%s' '{quiet}'")],
                    cwd: Some(workspace.path().to_string_lossy().into_owned()),
                },
                timeout_ms: Some(5_000),
            },
        });
        let (_store_dir, store) = store_with_task(&task);
        let executions: ActiveExecutions = Arc::new(RwLock::new(HashMap::new()));
        let shutting_down = Arc::new(AtomicBool::new(false));
        let app_handle: Arc<RwLock<Option<AppHandle>>> = Arc::new(RwLock::new(None));
        let (queue_id, detector) = claim_detector_invocation(&executions, &shutting_down, &task.id, None)
            .await
            .unwrap();

        let result = run_command_check_claimed(
            &task.id,
            &queue_id,
            &store,
            &executions,
            &app_handle,
            CommandCheckInvocation {
                cause: DetectorInvocationCause::CheckNow,
                scheduled_at: None,
                detector_lifecycle: detector,
                detach_activation: true,
                schedule_wakeup: None,
                detector_result_override: Some(Ok(crate::task_trigger::DetectorRunSuccess {
                    invocation_id: "quiet-no-session".to_string(),
                    decision: crate::task_trigger::DetectorDecision::Quiet,
                    reason: crate::task_trigger::TaskTriggerReason {
                        code: "unchanged".to_string(),
                        message: "No change".to_string(),
                    },
                    event: None,
                    handoff: None,
                    next_checkpoint: None,
                    duration_ms: 1,
                    exit_code: 0,
                    stderr_tail: None,
                })),
            },
        )
        .await
        .expect("quiet check should commit successfully");
        assert!(!wake::reserved(&task.id));

        assert!(!result.activation_detached);
        assert!(matches!(result.disposition, RunDisposition::Continue));
        let active = executions.read().await;
        let exact = active
            .get(&task.id)
            .expect("Detector claim remains caller-owned");
        assert_eq!(exact.state, TaskExecutionState::Checking);
        assert_eq!(exact.session_id, None);
        assert!(exact.pending_session_birth.is_none());
        drop(active);
        assert!(
            store.get(&task.id).await.unwrap().session_ids.is_empty(),
            "quiet must not persist a Session identity"
        );
        release_execution(&executions, &task.id, &queue_id).await;
    }

    #[test]
    fn task_wake_activity_is_projection_only() {
        let mut task = matrix_task(TaskExecutionMode::Recurring);
        task.id = "projection-only".into();
        let before = serde_json::to_value(&task).unwrap();
        let quiet = Utc::now() + chrono::Duration::minutes(2);
        let decision = wake::timer(&task, Some(quiet.timestamp_millis() - 500),
            Some(quiet), true, true, Instant::now(), &mut None);
        assert!(matches!(decision, crate::wake_policy::Decision::Defer { until_ms }
            if until_ms == quiet.timestamp_millis() as u64));
        let view = serde_json::to_value(wake::snapshot(&task.id)).unwrap();
        assert_eq!(view["lastReason"], "defer.quiet");
        assert_eq!(before, serde_json::to_value(task).unwrap());
    }

    #[test]
    fn explicit_poll_fold_preserves_durable_payload_and_rejects_protected_work() {
        let mut task = matrix_task(TaskExecutionMode::Recurring);
        task.audience = Some(crate::task::TaskAudience::InternalWatcher);
        let mut pending = matrix_pending(DetectorInvocationCause::Scheduled);
        let original = pending.clone();
        let mut input: crate::wake_policy::WakeInput = serde_json::from_value(serde_json::json!({
            "kind":"trigger","nowMs":9,
            "current":{"teamId":"a","workspaceId":task.workspace_id,"accountScope":"a","sourceNamespace":"detector","ruleId":task.id,
            "authVersion":"1","target":"s","occurrence":"o","eventKey":"second","source":"poll","foldKey":"explicit","dispatched":false}
        })).unwrap();
        input.previous = Some(serde_json::from_value(serde_json::json!({
            "teamId":"a","workspaceId":task.workspace_id,"accountScope":"a","sourceNamespace":"detector","ruleId":task.id,
            "authVersion":"1","target":"s","occurrence":"o","eventKey":pending.event.id,"source":"poll","foldKey":"explicit","dispatched":false
        })).unwrap());
        let mut stats = wake::FoldStats::default();
        assert!(stats.try_fold(&task, &pending, &input, false));
        assert_eq!((stats.coalesced_count, stats.last_ms), (1,9));
        assert_eq!(pending, original);
        assert!(!stats.try_fold(&task, &pending, &input, true));
        task.audience = Some(crate::task::TaskAudience::UserAutomation);
        assert!(!stats.try_fold(&task, &pending, &input, false));
        task.audience = Some(crate::task::TaskAudience::InternalWatcher);
        pending.invocation_cause = DetectorInvocationCause::CheckNow;
        assert!(!stats.try_fold(&task, &pending, &input, false));
        pending.invocation_cause = DetectorInvocationCause::Scheduled;
        pending.queue_id = Some("claimed".into());
        assert!(!stats.try_fold(&task, &pending, &input, false));
        assert_eq!(stats.coalesced_count, 1);
    }

    fn matrix_pending(cause: DetectorInvocationCause) -> PendingTaskActivation {
        PendingTaskActivation {
            event: crate::task_trigger::TaskActivationEvent {
                id: "event-matrix".to_string(),
                kind: "state.changed".to_string(),
                occurred_at: "2026-08-03T09:30:00Z".to_string(),
            },
            handoff: crate::task_trigger::TaskActivationHandoff {
                summary: "State changed".to_string(),
                text: None,
                data: None,
            },
            reason: crate::task_trigger::TaskTriggerReason {
                code: "changed".to_string(),
                message: "Changed".to_string(),
            },
            invocation_cause: cause,
            detected_at: 1,
            task_updated_at: 1,
            delivery_state: crate::task_trigger::TaskActivationDeliveryState::Pending,
            queue_id: None,
        }
    }

    #[test]
    fn startup_pending_recovery_preserves_detector_origin_and_task_status() {
        let mut task = matrix_task(TaskExecutionMode::Recurring);
        for cause in [
            DetectorInvocationCause::Scheduled,
            DetectorInvocationCause::CheckNow,
        ] {
            let pending = matrix_pending(cause);
            task.status = TaskStatus::Running;
            assert_eq!(
                startup_pending_recovery_plan(&task, &pending),
                StartupPendingRecoveryPlan::Scheduler
            );
            assert_eq!(
                pending_execution_trigger(&pending).unwrap(),
                if cause == DetectorInvocationCause::Scheduled {
                    TaskExecutionTrigger::Scheduled
                } else {
                    TaskExecutionTrigger::Manual
                }
            );

            for status in [TaskStatus::Stopped, TaskStatus::Blocked] {
                task.status = status;
                assert_eq!(
                    startup_pending_recovery_plan(&task, &pending),
                    if cause == DetectorInvocationCause::CheckNow {
                        StartupPendingRecoveryPlan::ManualOneShot
                    } else {
                        StartupPendingRecoveryPlan::None
                    },
                    "recovery plan for {cause:?}/{status:?}"
                );
                assert_eq!(task.status, status, "planning must not mutate Task status");
            }
        }
    }

    #[tokio::test]
    async fn run_now_rejects_a_durable_pending_activation() {
        let mut task = matrix_task(TaskExecutionMode::Recurring);
        task.id = format!("task-run-now-pending-{}", uuid::Uuid::new_v4());
        task.trigger = Some(crate::task_trigger::TaskTrigger {
            source: crate::task_trigger::TaskTriggerSource::Time,
            detector: crate::task_trigger::TaskTriggerDetector::Command {
                command: crate::task_trigger::TaskTriggerCommand {
                    executable: "node".to_string(),
                    args: vec!["detector.mjs".to_string()],
                    cwd: None,
                },
                timeout_ms: None,
            },
        });
        let (_dir, store) = store_with_task(&task);
        store
            .commit_detector_success(
                &task,
                &crate::task_trigger::DetectorRunSuccess {
                    invocation_id: "invocation-run-now-fence".to_string(),
                    decision: crate::task_trigger::DetectorDecision::Activate,
                    reason: crate::task_trigger::TaskTriggerReason {
                        code: "changed".to_string(),
                        message: "Changed".to_string(),
                    },
                    event: Some(matrix_pending(DetectorInvocationCause::CheckNow).event),
                    handoff: Some(matrix_pending(DetectorInvocationCause::CheckNow).handoff),
                    next_checkpoint: None,
                    duration_ms: 1,
                    exit_code: 0,
                    stderr_tail: None,
                },
                DetectorInvocationCause::CheckNow,
            )
            .await
            .unwrap();

        let error = ensure_run_now_outbox_clear(&store, &task)
            .await
            .expect_err("pending Activation Event must be exclusive");
        assert!(error.contains("Activation Event is pending"));

        let controller = TaskSchedulerController::new();
        let task_control = acquire_task_control(&task.id).await;
        let busy = controller
            .trigger_now_with_store(&task.id, &store)
            .await
            .expect_err("Task control must serialize run-now admission");
        assert!(busy.contains("changing scheduler state"));
        drop(task_control);

        let pending = controller
            .trigger_now_with_store(&task.id, &store)
            .await
            .expect_err("controller path must reject the durable outbox");
        assert!(pending.contains("Activation Event is pending"));
        assert!(controller.executions.read().await.is_empty());
    }

    fn matrix_outcome(success: bool) -> crate::task_execution::TaskExecutionOutcome {
        crate::task_execution::TaskExecutionOutcome {
            success,
            turn_dispatched: true,
            termination_unconfirmed: false,
            failure_retryable: true,
            error: (!success).then(|| "AI execution failed".to_string()),
            ai_exit_reason: None,
            output_text: None,
            session_id: Some("session-matrix".to_string()),
            duration_ms: 1,
        }
    }

    #[test]
    fn scheduled_detector_and_activation_matrix_preserves_binary_semantics() {
        use crate::cron_task::CronRunRecord;

        let success_record = CronRunRecord {
            ts: 1,
            ok: true,
            duration_ms: 1,
            content: None,
            error: None,
        };
        for mode in [
            TaskExecutionMode::Once,
            TaskExecutionMode::Scheduled,
            TaskExecutionMode::Recurring,
        ] {
            let one_shot = matches!(mode, TaskExecutionMode::Once | TaskExecutionMode::Scheduled);
            assert_eq!(
                detector_scheduled_terminal_status(
                    mode,
                    DetectorScheduledOutcome::QuietOrDeduplicated,
                ),
                one_shot.then_some(TaskStatus::Done),
                "quiet/deduplicated matrix for {mode:?}"
            );
            assert_eq!(
                detector_scheduled_terminal_status(
                    mode,
                    DetectorScheduledOutcome::Failure {
                        consecutive_failures: 1,
                    },
                ),
                one_shot.then_some(TaskStatus::Blocked),
                "first Detector program failure matrix for {mode:?}"
            );
            assert_eq!(
                detector_scheduled_terminal_status(
                    mode,
                    DetectorScheduledOutcome::Failure {
                        consecutive_failures: 5,
                    },
                ),
                Some(TaskStatus::Blocked),
                "fifth Detector program failure matrix for {mode:?}"
            );

            let transition = execution_terminal_transition(
                &matrix_task(mode),
                TaskExecutionTrigger::Scheduled,
                Some(DetectorInvocationCause::Scheduled),
                &success_record,
                Some(&matrix_outcome(true)),
                None,
            );
            assert_eq!(
                transition.as_ref().map(|value| value.status),
                one_shot.then_some(TaskStatus::Done),
                "activate AI-success matrix for {mode:?}"
            );

            let ai_failure_record = CronRunRecord {
                ok: false,
                error: Some("AI execution failed".to_string()),
                ..success_record.clone()
            };
            let transition = execution_terminal_transition(
                &matrix_task(mode),
                TaskExecutionTrigger::Scheduled,
                Some(DetectorInvocationCause::Scheduled),
                &ai_failure_record,
                Some(&matrix_outcome(false)),
                None,
            );
            assert_eq!(
                transition.as_ref().map(|value| value.status),
                one_shot.then_some(TaskStatus::Blocked),
                "activate AI-failure matrix for {mode:?}"
            );
        }
    }

    #[test]
    fn recurring_ai_failures_block_only_on_fifth_retryable_or_first_permanent_failure() {
        let record = crate::cron_task::CronRunRecord {
            ts: 1,
            ok: false,
            duration_ms: 1,
            content: None,
            error: Some("execution failed".to_string()),
        };
        let retryable = matrix_outcome(false);
        let mut recurring = matrix_task(TaskExecutionMode::Recurring);

        for prior_failures in 0..4 {
            recurring.consecutive_execution_failures = prior_failures;
            assert!(execution_terminal_transition(
                &recurring,
                TaskExecutionTrigger::Scheduled,
                None,
                &record,
                Some(&retryable),
                None,
            )
            .is_none());
        }

        recurring.consecutive_execution_failures = 4;
        assert_eq!(
            execution_terminal_transition(
                &recurring,
                TaskExecutionTrigger::Scheduled,
                None,
                &record,
                Some(&retryable),
                None,
            )
            .map(|transition| transition.status),
            Some(TaskStatus::Blocked)
        );

        recurring.consecutive_execution_failures = 0;
        let mut permanent = matrix_outcome(false);
        permanent.failure_retryable = false;
        assert_eq!(
            execution_terminal_transition(
                &recurring,
                TaskExecutionTrigger::Scheduled,
                None,
                &record,
                Some(&permanent),
                None,
            )
            .map(|transition| transition.status),
            Some(TaskStatus::Blocked)
        );
        assert_eq!(
            execution_terminal_transition(
                &recurring,
                TaskExecutionTrigger::Scheduled,
                None,
                &record,
                None,
                Some(false),
            )
            .map(|transition| transition.status),
            Some(TaskStatus::Blocked),
            "permanent preflight failures use structured classification"
        );

        let mut ambiguous = matrix_outcome(false);
        ambiguous.termination_unconfirmed = true;
        assert_eq!(
            execution_terminal_transition(
                &recurring,
                TaskExecutionTrigger::Scheduled,
                None,
                &record,
                Some(&ambiguous),
                None,
            )
            .map(|transition| transition.status),
            Some(TaskStatus::Blocked),
            "unknown termination blocks immediately and retains exact owner authority"
        );

        assert!(execution_terminal_transition(
            &recurring,
            TaskExecutionTrigger::Manual,
            None,
            &record,
            Some(&permanent),
            None,
        )
        .is_none());
    }

    #[tokio::test]
    async fn recurring_preadmission_activation_failure_uses_retry_policy_without_receipt() {
        let mut task = matrix_task(TaskExecutionMode::Recurring);
        task.id = format!("activation-retry-{}", uuid::Uuid::new_v4());
        let (_dir, store) = store_with_task(&task);
        let activation = matrix_pending(DetectorInvocationCause::Scheduled);
        let mut rejected = matrix_outcome(false);
        rejected.turn_dispatched = false;
        rejected.error = Some("Runtime admission transport failed".to_string());
        let record = crate::cron_task::CronRunRecord {
            ts: 1,
            ok: false,
            duration_ms: 1,
            content: None,
            error: rejected.error.clone(),
        };

        assert!(!activation_turn_was_admitted(
            Some(&activation),
            Some(&rejected),
        ));
        let terminal = execution_terminal_transition(
            &task,
            TaskExecutionTrigger::Scheduled,
            Some(DetectorInvocationCause::Scheduled),
            &record,
            Some(&rejected),
            None,
        );
        assert!(terminal.is_none(), "failure 1 must remain retryable");

        let updated = store
            .settle_execution_if_status(
                &task.id,
                None,
                TaskExecutionTrigger::Scheduled,
                task.status,
                TaskExecutionSettlement {
                    result: String::new(),
                    success: false,
                    duration_ms: 1,
                    session_id: rejected.session_id.clone(),
                    error: rejected.error.clone(),
                    error_code: None,
                    aborted_mid_turn: None,
                },
                terminal,
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(updated.status, TaskStatus::Running);
        assert_eq!(updated.consecutive_execution_failures, 1);
        assert_eq!(updated.last_activation_event_id, None);
    }

    #[test]
    fn max_executions_counts_ai_turns_not_quiet_detector_checks() {
        let mut recurring = matrix_task(TaskExecutionMode::Recurring);
        recurring.end_conditions = Some(crate::task::TaskEndConditions {
            deadline: None,
            max_executions: Some(1),
            ai_can_exit: true,
        });
        assert_eq!(
            detector_scheduled_terminal_status(
                recurring.execution_mode,
                DetectorScheduledOutcome::QuietOrDeduplicated,
            ),
            None,
            "a quiet check must not consume maxExecutions"
        );
        let record = crate::cron_task::CronRunRecord {
            ts: 1,
            ok: true,
            duration_ms: 1,
            content: None,
            error: None,
        };
        assert_eq!(
            execution_terminal_transition(
                &recurring,
                TaskExecutionTrigger::Scheduled,
                Some(DetectorInvocationCause::Scheduled),
                &record,
                Some(&matrix_outcome(true)),
                None,
            )
            .map(|value| value.status),
            Some(TaskStatus::Done)
        );
    }

    #[test]
    fn check_now_activation_honors_running_end_conditions_but_preserves_paused_status() {
        let mut recurring = matrix_task(TaskExecutionMode::Recurring);
        recurring.end_conditions = Some(crate::task::TaskEndConditions {
            deadline: None,
            max_executions: Some(1),
            ai_can_exit: true,
        });
        let record = crate::cron_task::CronRunRecord {
            ts: 1,
            ok: true,
            duration_ms: 1,
            content: None,
            error: None,
        };
        assert_eq!(
            execution_terminal_transition(
                &recurring,
                TaskExecutionTrigger::Manual,
                Some(DetectorInvocationCause::CheckNow),
                &record,
                Some(&matrix_outcome(true)),
                None,
            )
            .map(|value| value.status),
            Some(TaskStatus::Done),
            "a check-now AI turn counts toward maxExecutions"
        );

        let mut ai_exit = matrix_outcome(true);
        ai_exit.ai_exit_reason = Some("Goal reached".to_string());
        assert_eq!(
            execution_terminal_transition(
                &recurring,
                TaskExecutionTrigger::Manual,
                Some(DetectorInvocationCause::CheckNow),
                &record,
                Some(&ai_exit),
                None,
            )
            .map(|value| value.message),
            Some("Goal reached".to_string())
        );

        for status in [TaskStatus::Stopped, TaskStatus::Blocked] {
            recurring.status = status;
            assert!(execution_terminal_transition(
                &recurring,
                TaskExecutionTrigger::Manual,
                Some(DetectorInvocationCause::CheckNow),
                &record,
                Some(&ai_exit),
                None,
            )
            .is_none());
            assert_eq!(recurring.status, status);
        }
    }

    #[test]
    fn rerun_one_shot_is_not_gated_by_cumulative_execution_count() {
        for (mode, dispatch_at) in [
            (TaskExecutionMode::Once, None),
            (
                TaskExecutionMode::Scheduled,
                Some(Utc::now().timestamp_millis() - 1_000),
            ),
        ] {
            let mut task: Task = serde_json::from_value(serde_json::json!({
                "id": "task-rerun",
                "name": "rerun",
                "executor": "agent",
                "workspaceId": "ws",
                "workspacePath": "/tmp/ws",
                "executionMode": "once",
                "sessionIds": [],
                "executionCount": 3,
                "status": "running",
                "tags": [],
                "createdAt": 1,
                "updatedAt": 1,
                "statusHistory": [],
                "dispatchOrigin": "direct"
            }))
            .unwrap();
            task.execution_mode = mode;
            task.dispatch_at = dispatch_at;
            assert!(next_execution_at(&task).unwrap().is_some());
        }
    }
    #[tokio::test]
    async fn parent_notification_policy_requires_the_exact_live_execution() {
        let scheduler = TaskSchedulerController::new();
        scheduler.executions.write().await.insert("parent".into(), ActiveTaskExecution {
            scheduled_at: None,
            notification_policy: Some(crate::task::NotificationConfig { desktop: false, im: Some(crate::task::notification::NotificationTarget::Off), events: Some(vec![]), ..Default::default() }),
            queue_id: "q1".into(), canceled: false, disarm_only: false, session_id: Some("B".into()), pending_session_birth: None,
            state: TaskExecutionState::Running, error: None, detector: None,
        });
        let policy = scheduler.notification_policy_for_execution("parent", "q1", "B").await.unwrap();
        assert!(!policy.desktop); assert_eq!(policy.events, Some(vec![]));
        for (task, queue, session) in [("other", "q1", "B"), ("parent", "q2", "B"), ("parent", "q1", "A")] {
            assert!(scheduler.notification_policy_for_execution(task, queue, session).await.is_err());
        }
        scheduler.executions.write().await.get_mut("parent").unwrap().canceled = true;
        assert!(scheduler.notification_policy_for_execution("parent", "q1", "B").await.is_err());
    }

    #[tokio::test]
    async fn egress_park_is_reversible_and_never_sets_permanent_shutting_down() {
        let scheduler = TaskSchedulerController::new();
        assert!(!scheduler.shutting_down.load(Ordering::SeqCst));
        assert!(!scheduler.egress_parked.load(Ordering::SeqCst));

        let outcome = scheduler.park_for_egress_restriction().await;
        assert!(outcome.failures.is_empty());
        assert!(
            !scheduler.shutting_down.load(Ordering::SeqCst),
            "egress park must never flip permanent shutting_down"
        );
        assert!(scheduler.egress_parked.load(Ordering::SeqCst));

        scheduler.resume_after_egress_unpark().await;
        assert!(!scheduler.egress_parked.load(Ordering::SeqCst));
        assert!(!scheduler.shutting_down.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn self_stop_disarm_only_preserves_current_turn_and_lease_when_session_and_queue_match() {
        let scheduler = TaskSchedulerController::new();
        scheduler.executions.write().await.insert(
            "task-self".into(),
            ActiveTaskExecution {
                scheduled_at: None,
                notification_policy: None,
                queue_id: "exec-q1".into(),
                canceled: false,
                disarm_only: false,
                session_id: Some("sess-fixed-1".into()),
                pending_session_birth: None,
                state: TaskExecutionState::Running,
                error: None,
                detector: None,
            },
        );
        let control = acquire_task_control("task-self").await;
        let outcome = scheduler
            .stop_with_control_held_and_options(
                "task-self",
                &control,
                &TaskStopOptions {
                    caller_session_id: Some("sess-fixed-1".into()),
                    caller_execution_id: Some("exec-q1".into()),
                    abort_current_turn: false,
                },
            )
            .await
            .expect("self-stop disarm-only must succeed without app handle or killing turn");
        assert!(outcome.schedule_stopped);
        assert!(outcome.current_turn_preserved);

        let guard = scheduler.executions.read().await;
        let exec = guard.get("task-self").expect("execution lease must be preserved");
        assert!(exec.disarm_only);
        assert!(!exec.canceled);
        assert!(execution_authorizes_terminal_settlement(exec, "exec-q1", false));
    }

    #[tokio::test]
    async fn stop_with_mismatched_session_or_queue_or_abort_flag_never_preserves_turn() {
        for (label, opts) in [
            (
                "different session",
                TaskStopOptions {
                    caller_session_id: Some("sess-other".into()),
                    caller_execution_id: Some("exec-q1".into()),
                    abort_current_turn: false,
                },
            ),
            (
                "same session different task execution",
                TaskStopOptions {
                    caller_session_id: Some("sess-fixed-1".into()),
                    caller_execution_id: Some("exec-other-task".into()),
                    abort_current_turn: false,
                },
            ),
            (
                "explicit abort_current_turn",
                TaskStopOptions {
                    caller_session_id: Some("sess-fixed-1".into()),
                    caller_execution_id: Some("exec-q1".into()),
                    abort_current_turn: true,
                },
            ),
            (
                "UI/external stop without caller credentials",
                TaskStopOptions::default(),
            ),
        ] {
            let scheduler = TaskSchedulerController::new();
            scheduler.executions.write().await.insert(
                "task-ext".into(),
                ActiveTaskExecution {
                    scheduled_at: None,
                    notification_policy: None,
                    queue_id: "exec-q1".into(),
                    canceled: false,
                    disarm_only: false,
                    session_id: Some("sess-fixed-1".into()),
                    pending_session_birth: None,
                    state: TaskExecutionState::Running,
                    error: None,
                    detector: None,
                },
            );
            let control = acquire_task_control("task-ext").await;
            let res = scheduler
                .stop_with_control_held_and_options("task-ext", &control, &opts)
                .await;
            assert!(res.is_err(), "{label}: must enter hard-stop branch");
            let guard = scheduler.executions.read().await;
            let exec = guard.get("task-ext").unwrap();
            assert!(exec.canceled, "{label}: must mark execution canceled");
            assert!(!exec.disarm_only, "{label}: must not set disarm_only");
        }
    }

    #[test]
    fn single_activation_max_executions_one_transitions_to_done_after_first_success() {
        let mut task = matrix_task(TaskExecutionMode::Recurring);
        task.status = TaskStatus::Running;
        task.execution_count = 0;
        task.end_conditions = Some(crate::task::TaskEndConditions {
            max_executions: Some(1),
            ai_can_exit: true,
            ..Default::default()
        });
        let ok_record = CronRunRecord {
            ts: 1,
            ok: true,
            duration_ms: 100,
            content: Some("done".into()),
            error: None,
        };
        let transition = execution_terminal_transition(
            &task,
            TaskExecutionTrigger::Scheduled,
            Some(DetectorInvocationCause::Scheduled),
            &ok_record,
            None,
            None,
        )
        .expect("max_executions=1 must auto-complete on first successful activation");
        assert_eq!(transition.status, TaskStatus::Done);
    }

    #[tokio::test]
    async fn self_stop_disarm_only_settles_execution_count_and_last_execution_without_illegal_stopped_to_done() {
        let mut running = matrix_task(TaskExecutionMode::Recurring);
        running.id = format!("self-stop-disarm-{}", uuid::Uuid::new_v4());
        running.status = TaskStatus::Running;
        running.execution_count = 0;
        running.end_conditions = Some(crate::task::TaskEndConditions {
            deadline: None,
            max_executions: Some(1),
            ai_can_exit: true,
        });

        // Simulate same-turn self-stop disarm_only: persisted status becomes Stopped
        // while the active execution lease remains held until turn completion.
        let mut stopped = running.clone();
        stopped.status = TaskStatus::Stopped;
        let (_dir, store) = store_with_task(&stopped);

        let scheduler = TaskSchedulerController::new();
        scheduler.executions.write().await.insert(
            running.id.clone(),
            ActiveTaskExecution {
                scheduled_at: None,
                notification_policy: None,
                queue_id: "exec-self-1".into(),
                canceled: false,
                disarm_only: false,
                session_id: Some("sess-self-stop".into()),
                pending_session_birth: None,
                state: TaskExecutionState::Running,
                error: None,
                detector: None,
            },
        );
        let control = acquire_task_control(&running.id).await;
        let stop_outcome = scheduler
            .stop_with_control_held_and_options(
                &running.id,
                &control,
                &TaskStopOptions {
                    caller_session_id: Some("sess-self-stop".into()),
                    caller_execution_id: Some("exec-self-1".into()),
                    abort_current_turn: false,
                },
            )
            .await
            .unwrap();
        assert!(stop_outcome.schedule_stopped);
        assert!(stop_outcome.current_turn_preserved);

        // Normal completion computes Some(Done) because max_executions == 1.
        // Without clearing terminal under disarm_only, settle_execution_if_status(Stopped)
        // fails with "invalid execution terminal transition: stopped -> done".
        let ok_record = CronRunRecord {
            ts: 100,
            ok: true,
            duration_ms: 250,
            content: Some("completed cleanly".into()),
            error: None,
        };
        let raw_terminal = execution_terminal_transition(
            &running,
            TaskExecutionTrigger::Scheduled,
            None,
            &ok_record,
            None,
            None,
        );
        assert_eq!(raw_terminal.as_ref().map(|t| t.status), Some(TaskStatus::Done));

        let disarm_only = scheduler
            .executions
            .read()
            .await
            .get(&running.id)
            .is_some_and(|e| e.queue_id == "exec-self-1" && e.disarm_only);
        assert!(disarm_only);
        let terminal = apply_disarm_only_settlement_terminal(disarm_only, raw_terminal);
        assert!(terminal.is_none());

        let settled = store
            .settle_execution_if_status(
                &running.id,
                None,
                TaskExecutionTrigger::Scheduled,
                TaskStatus::Stopped,
                TaskExecutionSettlement {
                    result: "completed cleanly".into(),
                    success: true,
                    duration_ms: 250,
                    session_id: Some("sess-self-stop".into()),
                    error: None,
                    error_code: None,
                    aborted_mid_turn: None,
                },
                terminal,
            )
            .await
            .expect("disarm_only settlement must not fail with stopped -> done")
            .expect("settled task must be returned");

        assert_eq!(settled.status, TaskStatus::Stopped);
        assert_eq!(settled.execution_count, 1);
        let last = settled.last_execution.expect("last_execution must be recorded");
        assert!(last.success);
        assert_eq!(last.duration_ms, 250);
        assert_eq!(last.error_code, None);
        assert_eq!(last.aborted_mid_turn, None);
    }

    #[test]
    fn classify_task_execution_failure_records_structured_error_code_and_aborted_mid_turn() {
        assert_eq!(
            classify_task_execution_failure(true, None, false, true),
            (None, None)
        );
        assert_eq!(
            classify_task_execution_failure(
                false,
                Some("Watchdog: no runtime activity for 30 minutes"),
                false,
                true,
            ),
            (Some("watchdog_timeout".to_string()), Some(true))
        );
        assert_eq!(
            classify_task_execution_failure(
                false,
                Some("503 Execution stopped"),
                false,
                true,
            ),
            (Some("execution_stopped".to_string()), Some(true))
        );
        assert_eq!(
            classify_task_execution_failure(false, Some("preflight failed"), false, false),
            (Some("execution_failed".to_string()), None)
        );
    }
}

pub(crate) mod wake;
