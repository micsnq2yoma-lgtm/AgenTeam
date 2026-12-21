use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, LazyLock, Mutex, Weak,
};
use std::time::Duration;

#[derive(Default)]
struct Pulse {
    wake_epoch: AtomicU64,
    changed: tokio::sync::Notify,
}

static LISTENERS: LazyLock<Mutex<HashMap<String, Weak<Pulse>>>> = LazyLock::new(Default::default);

fn listen(session: &str) -> Arc<Pulse> {
    let mut listeners = LISTENERS.lock().unwrap_or_else(|e| e.into_inner());
    listeners.retain(|_, p| p.strong_count() > 0);
    let pulse = Arc::new(Pulse::default());
    listeners.insert(session.to_owned(), Arc::downgrade(&pulse));
    pulse
}

pub(crate) fn signal_change(session: Option<&str>) {
    let listeners = LISTENERS.lock().unwrap_or_else(|e| e.into_inner());
    for (key, weak) in listeners.iter() {
        if session.is_some_and(|id| id != key) {
            continue;
        }
        if let Some(pulse) = weak.upgrade() {
            pulse.wake_epoch.fetch_add(1, Ordering::Release);
            pulse.changed.notify_one();
        }
    }
}

async fn park(pulse: &Pulse, epoch: u64, control: &tokio::sync::Notify) {
    let changed = pulse.changed.notified();
    if pulse.wake_epoch.load(Ordering::Acquire) != epoch {
        return;
    }
    tokio::select! {
        _ = changed => {}
        _ = control.notified() => {}
    }
}

use tauri::Manager;

use super::manager::{end_condition_reason, failure_backoff, GoalEndConditionStopSource};
use super::{
    execution, get_session_goal_manager, GoalStatus, GoalTurnFinalizationRequest,
    SessionGoalManager,
};
use crate::{ulog_error, ulog_info, ulog_warn};

pub(super) fn request_continuation(goal_id: String, delay_secs: u64) {
    tauri::async_runtime::spawn(async move {
        get_session_goal_manager()
            .ensure_continuation(&goal_id, delay_secs)
            .await;
    });
}

// A slot stays in the manager throughout prepare, dispatch and settlement.
// The timer is local to select!, so cancellation never aborts a claim.
#[derive(Default)]
pub(super) struct Continuation {
    wake_epoch: u64,
    changed: std::sync::Arc<tokio::sync::Notify>,
    due: Option<tokio::time::Instant>,
}

impl Continuation {
    pub(super) fn schedule(&mut self, due: Option<tokio::time::Instant>) {
        self.wake_epoch += 1;
        self.due = due;
        self.changed.notify_one();
    }
}

impl SessionGoalManager {
    pub(super) async fn ensure_continuation(&self, goal_id: &str, delay_secs: u64) {
        let mut slots = self.continuation_handles.write().await;
        let due = tokio::time::Instant::now() + Duration::from_secs(delay_secs);
        if let Some(slot) = slots.get_mut(goal_id) {
            slot.schedule(Some(slot.due.map_or(due, |old| old.min(due))));
            return;
        }
        let id = goal_id.to_owned();
        slots.insert(
            id.clone(),
            Continuation {
                due: Some(due),
                ..Default::default()
            },
        );
        let manager = self.clone();
        tauri::async_runtime::spawn(async move {
            manager.drive_continuation(&id).await;
        });
    }

    async fn drive_continuation(&self, id: &str) {
        loop {
            let (epoch, due, changed) = {
                let mut slots = self.continuation_handles.write().await;
                let Some(slot) = slots.get_mut(id) else {
                    return;
                };
                let Some(due) = slot.due else {
                    slots.remove(id);
                    return;
                };
                (slot.wake_epoch, due, slot.changed.clone())
            };
            if due > tokio::time::Instant::now() {
                tokio::select! {
                    _ = changed.notified() => continue,
                    _ = tokio::time::sleep_until(due) => {}
                }
            }
            {
                let mut slots = self.continuation_handles.write().await;
                let Some(slot) = slots.get_mut(id) else {
                    return;
                };
                if slot.wake_epoch != epoch {
                    continue;
                }
                slot.due = None;
            }
            let Ok(Some(goal)) = self.get(id).await else {
                self.continuation_handles.write().await.remove(id);
                return;
            };
            let pulse = listen(&goal.session_id);
            let epoch_before_probe = pulse.wake_epoch.load(Ordering::Acquire);
            let next = run_once(self, id, &pulse, epoch_before_probe, &changed).await;
            let mut slots = self.continuation_handles.write().await;
            let Some(slot) = slots.get_mut(id) else {
                return;
            };
            // A claim cancels only the old timer. A subsequent rollback or
            // finalization has already installed its own due time.
            if slot.wake_epoch == epoch {
                slot.due = next.map(|secs| tokio::time::Instant::now() + Duration::from_secs(secs));
            }
        }
    }

    pub(super) async fn ensure_deadline(&self, goal_id: &str) {
        let deadline = match self.get(goal_id).await {
            Ok(Some(goal)) if !goal.is_terminal() => goal.end_conditions.deadline,
            _ => None,
        };
        let mut handles = self.deadline_handles.write().await;
        if let Some(previous) = handles.remove(goal_id) {
            previous.abort();
        }
        let Some(deadline) = deadline else {
            return;
        };

        let goal_id_owned = goal_id.to_string();
        let manager = self.clone();
        let handle = tauri::async_runtime::spawn(async move {
            sleep_until_wallclock(deadline).await;
            loop {
                match manager
                    .stop_goal_for_end_condition(
                        &goal_id_owned,
                        "Goal deadline reached".to_string(),
                        GoalEndConditionStopSource::DeadlineWatchdog,
                    )
                    .await
                {
                    Ok(_) => break,
                    Err(error) if error.code() == "goal_changed" => {
                        ulog_warn!(
                            "[Goal] Deadline cleanup owner {} no longer exists; stopping watchdog",
                            goal_id_owned
                        );
                        break;
                    }
                    Err(error) => {
                        ulog_error!(
                            "[Goal] Deadline terminal commit failed for {}: {}; retrying",
                            goal_id_owned,
                            error
                        );
                        tokio::time::sleep(Duration::from_secs(3)).await;
                    }
                }
            }
            manager
                .deadline_handles
                .write()
                .await
                .remove(&goal_id_owned);
        });
        handles.insert(goal_id.to_string(), handle);
        drop(handles);

        let deadline_is_still_current = self
            .get(goal_id)
            .await
            .ok()
            .flatten()
            .is_some_and(|goal| goal.end_conditions.deadline == Some(deadline));
        if !deadline_is_still_current {
            self.cancel_deadline(goal_id).await;
        }
    }
}

async fn sleep_until_wallclock(deadline: chrono::DateTime<chrono::Utc>) {
    loop {
        let now = chrono::Utc::now();
        if now >= deadline {
            return;
        }
        let millis = (deadline - now).num_milliseconds().clamp(1, 30_000) as u64;
        tokio::time::sleep(Duration::from_millis(millis)).await;
    }
}

async fn run_once(
    manager: &SessionGoalManager,
    goal_id: &str,
    pulse: &Pulse,
    epoch: u64,
    control: &tokio::sync::Notify,
) -> Option<u64> {
    let goal = match manager.get(goal_id).await {
        Ok(Some(goal)) => goal,
        Ok(None) => return None,
        Err(error) => {
            ulog_error!("[Goal] Cannot read {} for continuation: {}", goal_id, error);
            return None;
        }
    };
    if goal.status != GoalStatus::Active {
        return None;
    }
    if !goal.delivery_outbox.is_empty() {
        manager.ensure_delivery_replay(goal_id).await;
        return None;
    }
    if let Some(reason) = end_condition_reason(&goal, chrono::Utc::now()) {
        if let Err(error) = manager
            .stop_goal_for_end_condition(
                goal_id,
                reason.to_string(),
                GoalEndConditionStopSource::BoundaryCheck,
            )
            .await
        {
            ulog_error!(
                "[Goal] End-condition commit failed for {}: {}",
                goal_id,
                error
            );
            return Some(3);
        }
        return None;
    }

    if goal.current_turn.is_some() {
        return None;
    }
    let blocked = !goal.pending_work.is_empty()
        || goal.waiting_turn.as_deref().is_some_and(|turn| {
            crate::matter::ipc::goal_waiting(&goal.session_id, turn).unwrap_or(true)
        });
    let busy = manager
        .app_handle
        .read()
        .await
        .as_ref()
        .and_then(|app| app.try_state::<crate::sidecar::ManagedSidecarManager>())
        .is_some_and(|sidecars| {
            let Ok(owner) = sidecars.lock() else {
                return true;
            };
            owner
                .generation_for(&goal.session_id)
                .is_some_and(|generation| {
                    owner
                        .session_activity
                        .continuation_busy(&goal.session_id, generation)
                })
        });
    if crate::wake_policy::park_continuation(busy, blocked) {
        park(pulse, epoch, control).await;
        return Some(0);
    }
    let request = match manager.prepare_continuation(goal_id).await {
        Ok(request) => request,
        Err(error)
            if matches!(
                error.code(),
                "turn_conflict" | "stale_revision" | "terminal"
            ) =>
        {
            ulog_info!("[Goal] Continuation {} deferred: {}", goal_id, error);
            return None;
        }
        Err(error) => {
            ulog_error!(
                "[Goal] Continuation {} preparation failed: {}",
                goal_id,
                error
            );
            return Some(3);
        }
    };
    let expected_control_revision = request.expected_control_revision;
    let queue_id = request.queue_id.clone();
    let turn_number = request.turn_number;
    let Some(app_handle) = manager.app_handle.read().await.clone() else {
        let updated = manager
            .record_dispatch_failure(
                goal_id,
                expected_control_revision,
                Some("App handle unavailable".to_string()),
            )
            .await
            .ok();
        return updated.and_then(next_failure_delay);
    };

    let response = execution::execute(&app_handle, &request).await;
    // No runtime turn was admitted. Waiting is neither an execution failure
    // nor model progress; keep end conditions in this scheduler's next probe.
    if response.as_ref().is_ok_and(continuation_work_pending) {
        park(pulse, epoch, control).await;
        return Some(0);
    }
    if response
        .as_ref()
        .is_ok_and(|response| response.termination_unconfirmed)
    {
        if let Err(error) = manager
            .confirm_current_turn_stopped(goal_id, &queue_id)
            .await
        {
            ulog_error!(
                "[Goal] Turn {} termination is unconfirmed; preserving exact authority: {}",
                queue_id,
                error
            );
            return None;
        }
    }
    let latest = manager.get(goal_id).await.ok().flatten();
    if latest.as_ref().is_some_and(|goal| {
        goal.turn_count >= turn_number
            || goal.is_terminal()
            || goal.control_revision != expected_control_revision
    }) {
        return None;
    }

    let error = match response {
        Ok(response) if response.success => {
            // The Sidecar route only returns success after it durably finalizes
            // this exact queue item. Reaching this branch means its response was
            // malformed or finalization was skipped.
            Some("Goal turn returned before durable finalization".to_string())
        }
        Ok(response) => response.error.or(Some("Goal turn failed".to_string())),
        Err(error) => Some(error),
    };

    if latest
        .as_ref()
        .and_then(|goal| goal.current_turn.as_ref())
        .is_some_and(|turn| turn.queue_id == queue_id)
    {
        let sidecar_generation = latest
            .as_ref()
            .and_then(|goal| goal.current_turn.as_ref())
            .map(|turn| turn.sidecar_generation)
            .expect("current Goal turn was checked above");
        let sidecars = app_handle.state::<crate::sidecar::ManagedSidecarManager>();
        match manager
            .finalize_turn_from_sidecar(
                goal_id,
                &queue_id,
                GoalTurnFinalizationRequest {
                    success: false,
                    error: error.clone(),
                    output_text: None,
                    duration_ms: 0,
                    consumed_tokens: 0,
                    channel_delivery_expected: false,
                    channel_delivery_mode: Default::default(),
                },
                sidecar_generation,
                sidecars.inner(),
            )
            .await
        {
            Ok(_) => return None,
            Err(finalize_error) => {
                ulog_error!(
                    "[Goal] Failed to finalize dispatched turn {}: {}",
                    queue_id,
                    finalize_error
                );
                return Some(3);
            }
        }
    }

    let updated = match manager
        .record_dispatch_failure(goal_id, expected_control_revision, error.clone())
        .await
    {
        Ok(goal) => goal,
        Err(record_error) => {
            ulog_error!(
                "[Goal] Failed to record dispatch failure for {}: {}",
                goal_id,
                record_error
            );
            return Some(3);
        }
    };
    if updated.is_terminal() {
        return None;
    }
    let delay = failure_backoff(updated.consecutive_failures);
    ulog_warn!(
        "[Goal] Continuation {} failure #{}; retrying in {}s: {}",
        goal_id,
        updated.consecutive_failures,
        delay,
        error.as_deref().unwrap_or("unknown failure")
    );
    Some(delay)
}

fn next_failure_delay(goal: super::SessionGoal) -> Option<u64> {
    (!goal.is_terminal()).then(|| failure_backoff(goal.consecutive_failures))
}

fn continuation_work_pending(response: &crate::sidecar::GoalExecuteResponse) -> bool {
    !response.success
        && !response.turn_dispatched
        && !response.termination_unconfirmed
        && response.code.as_deref() == Some("goal_work_pending")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn change_during_probe_is_not_lost_or_shared_with_unrelated_sessions() {
        let pulse = listen("parked");
        signal_change(Some("other"));
        assert_eq!(pulse.wake_epoch.load(Ordering::Acquire), 0);
        signal_change(Some("parked"));
        tokio::time::timeout(
            Duration::from_secs(1),
            park(&pulse, 0, &tokio::sync::Notify::new()),
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn parked_continuation_requires_a_change_or_control_event() {
        let pulse = Pulse::default();
        let control = tokio::sync::Notify::new();
        let wait = park(&pulse, 0, &control);
        tokio::pin!(wait);
        assert!(tokio::time::timeout(Duration::from_millis(20), &mut wait)
            .await
            .is_err());
        control.notify_one();
        tokio::time::timeout(Duration::from_secs(1), wait)
            .await
            .unwrap();
    }

    #[test]
    fn only_confirmed_undispatched_work_waits_bypass_failure_accounting() {
        let mut response: crate::sidecar::GoalExecuteResponse = serde_json::from_value(
            serde_json::json!({ "success": false, "code": "goal_work_pending", "sessionId": "session-1" }),
        ).unwrap();
        assert!(continuation_work_pending(&response));
        response.turn_dispatched = true;
        assert!(!continuation_work_pending(&response));
        response.turn_dispatched = false;
        response.termination_unconfirmed = true;
        assert!(!continuation_work_pending(&response));
        response.termination_unconfirmed = false;
        response.code = Some("configuration_failed".to_string());
        assert!(!continuation_work_pending(&response));
        // Old Sidecars did not have a deferral result; their failures retain
        // the existing bounded retry/blocked policy.
        response.code = None;
        assert!(!continuation_work_pending(&response));
    }
}
