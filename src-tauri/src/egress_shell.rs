//! ISS-021 P0-1: Reversible `BusinessGeneration` egress circuit breaker.
//!
//! Replaces the old `app.request_restart()` + second `run_recovery` Builder
//! architecture. The main desktop window, Global Sidecar, and idle sessions
//! remain alive across egress lock/unlock transitions:
//! - `Suspect` closes new admission with retryable `"egress_restriction_verifying"`.
//! - `must_lock()` (`Mismatch` / `Unavailable`) or policy/lock epoch change
//!   0ms-parks `BusinessGeneration`, surgically retires only active unisolated
//!   sessions (1A), and records all interrupted work durably in `work_ledger`.
//! - Once egress recovers (`is_allowed()`), `unpark_business(generation)` reopens
//!   admission and triggers single-coordinator recovery from `work_ledger`.

use crate::egress_restriction::{self, CheckState, EgressRestrictionStatus};
use crate::session_activity::SessionActivity;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tauri::{ipc::Invoke, Manager};
use tokio::sync::watch;

static BUSINESS_GENERATION: AtomicU64 = AtomicU64::new(1);
static BUSINESS_PARKED: AtomicBool = AtomicBool::new(false);

pub fn current_business_generation() -> u64 {
    BUSINESS_GENERATION.load(Ordering::Acquire)
}

pub fn is_business_parked() -> bool {
    BUSINESS_PARKED.load(Ordering::Acquire)
}

/// Backward-compatible alias checked by `management_api` and `sidecar/shutdown`.
/// Semantics: business work is currently parked due to egress restriction
/// (the host application itself NEVER restarts for egress).
pub fn restarting() -> bool {
    is_business_parked()
}

pub fn is_verifying() -> bool {
    !is_business_parked() && !egress_restriction::cmd_get_egress_restriction().is_allowed()
}

/// 0ms synchronous business-generation park. Increments generation, revokes new
/// admission permits reversibly, and never touches permanent `AppExit`.
pub fn park_business(reason: &str) -> u64 {
    let next_gen = BUSINESS_GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
    BUSINESS_PARKED.store(true, Ordering::Release);
    if let Err(error) = crate::sidecar::park_business_creation(next_gen) {
        crate::ulog_warn!(
            "[egress] park_business_creation(gen={}) warning: {}",
            next_gen,
            error
        );
    }
    crate::ulog_info!(
        "[egress] BusinessGeneration parked gen={} reason={}",
        next_gen,
        reason
    );
    next_gen
}

/// Reversibly reopen business admission when egress recovers for `generation`.
pub fn unpark_business(generation: u64) -> bool {
    let current = BUSINESS_GENERATION.load(Ordering::Acquire);
    if current != generation {
        return false;
    }
    BUSINESS_PARKED.store(false, Ordering::Release);
    crate::sidecar::unpark_business_creation(generation);
    crate::ulog_info!("[egress] BusinessGeneration unparked gen={}", generation);
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EgressTransition {
    None,
    Park,
    Unpark,
}

fn decide_transition(
    currently_parked: bool,
    last_allowed: &EgressRestrictionStatus,
    current: &EgressRestrictionStatus,
) -> EgressTransition {
    if currently_parked {
        if current.is_allowed() {
            return EgressTransition::Unpark;
        }
        return EgressTransition::None;
    }
    if current.must_lock()
        || current.lock_epoch != last_allowed.lock_epoch
        || current.policy_epoch != last_allowed.policy_epoch
    {
        return EgressTransition::Park;
    }
    EgressTransition::None
}

pub fn guard_invoke(
    handler: impl Fn(Invoke<tauri::Wry>) -> bool,
) -> impl Fn(Invoke<tauri::Wry>) -> bool {
    move |invoke| {
        if let Some(reason) =
            companion_overlay_invoke_rejection(invoke.message.webview_ref().label())
        {
            invoke.resolver.reject(reason);
            return true;
        }
        let always_allowed = matches!(
            invoke.message.command(),
            "cmd_get_egress_restriction"
                | "cmd_set_egress_restriction"
                | "cmd_recheck_egress_restriction"
                | "cmd_get_proxy_config"
                | "cmd_set_proxy_config"
                | "cmd_get_app_config"
                | "cmd_get_unified_logs"
        );
        if !always_allowed {
            let status = egress_restriction::cmd_get_egress_restriction();
            if let Some(reason) = invoke_gate_rejection(is_business_parked(), &status) {
                invoke.resolver.reject(reason);
                return true;
            }
        }
        handler(invoke)
    }
}

/// Hard-reject ALL business IPC commands originating from the least-privilege
/// `companion-overlay` webview regardless of egress whitelist status.
fn companion_overlay_invoke_rejection(webview_label: &str) -> Option<&'static str> {
    if webview_label == crate::companion_overlay::COMPANION_OVERLAY_WINDOW_LABEL {
        return Some("companion_overlay_ipc_forbidden");
    }
    None
}

/// Fail-closed admission for every non-whitelisted IPC command. `Checking`
/// (policy swap in progress) is neither parked nor `must_lock()`, but it is
/// also not verified as allowed, so it must reject as verifying.
fn invoke_gate_rejection(
    parked: bool,
    status: &EgressRestrictionStatus,
) -> Option<&'static str> {
    if parked || status.must_lock() {
        return Some("egress_restriction_locked");
    }
    if !status.is_allowed() {
        return Some("egress_restriction_verifying");
    }
    None
}

async fn stop_recording_with_retries<F, Fut>(mut stop: F) -> Result<u32, String>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<(), String>>,
{
    let mut last_error = None;
    for attempt in 1..=3 {
        match stop().await {
            Ok(()) => return Ok(attempt),
            Err(error) => last_error = Some(error),
        }
        if attempt < 3 {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }
    Err(last_error.unwrap_or_else(|| "recording stop failed".to_string()))
}

/// Return IDs of actively running sessions that are not proven to be
/// exclusively VerifyBridge-isolated. Idle / WaitingForUser / Completed /
/// Linger sessions are excluded so they stay alive across egress park.
fn collect_unisolated_active_session_ids(
    activity: &HashMap<String, SessionActivity>,
    runtime_lookup: impl Fn(&str) -> Option<Option<String>>,
    verified_bridge_isolated: impl Fn(&str) -> bool,
) -> Vec<String> {
    let mut active = Vec::new();
    for (session_id, state) in activity {
        if *state != SessionActivity::Running {
            continue;
        }
        let Some(runtime) = runtime_lookup(session_id) else {
            active.push(session_id.clone());
            continue;
        };
        if runtime.is_some() || !verified_bridge_isolated(session_id) {
            active.push(session_id.clone());
        }
    }
    active.sort();
    active
}

fn app_unisolated_active_session_ids(app: &tauri::AppHandle) -> Vec<String> {
    let activity = app
        .state::<std::sync::Arc<crate::session_activity::SessionActivityRegistry>>()
        .snapshot();
    if !activity
        .values()
        .any(|state| *state == SessionActivity::Running)
    {
        return Vec::new();
    }
    let sidecars = app
        .state::<crate::sidecar::ManagedSidecarManager>()
        .inner()
        .clone();
    let Ok(manager) = sidecars.lock() else {
        return activity
            .into_iter()
            .filter_map(|(id, st)| (st == SessionActivity::Running).then_some(id))
            .collect();
    };
    collect_unisolated_active_session_ids(
        &activity,
        |session_id| manager.session_runtime(session_id),
        |_session_id| false,
    )
}

/// Park active business work reversibly without restarting the host app or
/// touching Global Sidecar / idle sessions / permanent `AppExit`.
async fn park_business_work(app: &tauri::AppHandle, generation: u64, reason: &str) {
    let scheduler = crate::task_scheduler::get_task_scheduler();
    scheduler.capture_egress_interruptions().await;

    // Restore the legacy exit invariant: an active recording / cloud
    // transcription must stop and finalize before egress is parked, otherwise
    // its external connections would keep running under a locked egress.
    let recording = app
        .state::<crate::recording::ManagedRecordingManager>()
        .inner()
        .clone();
    match stop_recording_with_retries(|| {
        let recording = recording.clone();
        async move { recording.stop_for_app_exit().await }
    })
    .await
    {
        Ok(attempts) => {
            if attempts > 1 {
                crate::ulog_info!(
                    "[egress] recording stopped during park gen={} after {} attempt(s)",
                    generation,
                    attempts
                );
            }
        }
        Err(error) => {
            crate::ulog_error!(
                "[egress] recording finalization failed during park gen={}: {}",
                generation,
                error
            );
        }
    }

    let sidecars = app
        .state::<crate::sidecar::ManagedSidecarManager>()
        .inner()
        .clone();
    let activity = app
        .state::<std::sync::Arc<crate::session_activity::SessionActivityRegistry>>()
        .snapshot();
    let mut interrupted = crate::network_resume::interrupted_sessions(
        &activity,
        &sidecars,
        crate::session_visibility::session_eligible_for_network_resume,
    );

    // 1A: Surgically retire ONLY active unisolated sessions immediately (before
    // any slow checkpoint) while keeping main window, Global Sidecar, and idle
    // sessions alive.
    let active_ids = app_unisolated_active_session_ids(app);
    let sidecars_for_retire = sidecars.clone();
    let reason_owned = reason.to_string();
    let retire_handle = tauri::async_runtime::spawn_blocking(move || {
        let retirement = sidecars_for_retire
            .lock()
            .map_err(|e| e.to_string())?
            .retire_active_sessions_for_egress(&active_ids, &reason_owned);
        retirement.finish_for_egress();
        Ok::<(), String>(())
    });

    // Park active goals and tasks reversibly; always persist every settled item
    // even if a sibling task fails (no mixed-success drop).
    let (goals_res, task_outcome) = tokio::join!(
        crate::session_goal::get_session_goal_manager().pause_active_for_egress_shutdown(),
        scheduler.park_for_egress_restriction(),
    );
    if let Ok(paused) = &goals_res {
        interrupted.goals.extend(paused.iter().cloned());
    } else if let Err(error) = &goals_res {
        crate::ulog_error!(
            "[egress] Could not pause active goals during park gen={}: {}",
            generation,
            error
        );
    }
    interrupted.tasks.extend(task_outcome.settled);
    if !task_outcome.failures.is_empty() {
        crate::ulog_error!(
            "[egress] Partial task park failures gen={}: {}",
            generation,
            task_outcome.failures.join("; ")
        );
    }

    interrupted.captured_at_ms = chrono::Utc::now().timestamp_millis();
    crate::network_resume::save(interrupted);

    match retire_handle.await {
        Ok(Ok(())) => {}
        Ok(Err(error)) => {
            crate::ulog_error!(
                "[egress] Active session retirement error gen={}: {}",
                generation,
                error
            );
        }
        Err(error) => {
            crate::ulog_error!(
                "[egress] Active session retirement join error gen={}: {}",
                generation,
                error
            );
        }
    }
}

pub fn monitor(
    app: tauri::AppHandle,
    mut access: watch::Receiver<EgressRestrictionStatus>,
    initial: EgressRestrictionStatus,
) {
    egress_restriction::start_monitor(app.clone());
    tauri::async_runtime::spawn(async move {
        let mut last_allowed = initial;
        let mut parked_gen: Option<u64> = is_business_parked().then(current_business_generation);

        loop {
            let status = access.borrow_and_update().clone();

            // 1A: During Suspect, retire only active unisolated sessions
            // immediately to prevent unverified packets without restarting the
            // app or killing idle sessions.
            if parked_gen.is_none() && status.state == CheckState::Suspect {
                let active_ids = app_unisolated_active_session_ids(&app);
                if !active_ids.is_empty() {
                    let gen = park_business("suspect_unisolated_active_turn");
                    parked_gen = Some(gen);
                    park_business_work(&app, gen, "suspect-unisolated-active").await;
                    continue;
                }
            }

            match decide_transition(parked_gen.is_some(), &last_allowed, &status) {
                EgressTransition::Park => {
                    let gen = park_business("egress_locked_or_epoch_changed");
                    parked_gen = Some(gen);
                    park_business_work(&app, gen, "egress-locked").await;
                    // Re-evaluate immediately on the next loop iteration: a
                    // park triggered only by a lock/policy epoch change while
                    // the new state is already allowed must not stay parked
                    // waiting for another watch notification.
                    continue;
                }
                EgressTransition::Unpark => {
                    if let Some(gen) = parked_gen.take() {
                        if unpark_business(gen) {
                            last_allowed = status.clone();
                            crate::task_scheduler::get_task_scheduler()
                                .resume_after_egress_unpark()
                                .await;
                            let app_for_resume = app.clone();
                            tauri::async_runtime::spawn(async move {
                                crate::network_resume::resume_after_egress_recovery(app_for_resume)
                                    .await;
                            });
                        }
                    }
                }
                EgressTransition::None => {
                    if parked_gen.is_none() && status.is_allowed() {
                        last_allowed = status;
                    }
                }
            }

            if access.changed().await.is_err() {
                return;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use egress_restriction::CheckState;

    fn status_with(
        state: CheckState,
        admission_epoch: u64,
        lock_epoch: u64,
        policy_epoch: u64,
    ) -> EgressRestrictionStatus {
        EgressRestrictionStatus {
            enabled: true,
            expected_ip: "192.204.1.1".into(),
            observed_ip: (state == CheckState::Matched).then(|| "192.204.1.1".into()),
            state,
            admission_epoch,
            lock_epoch,
            policy_epoch,
        }
    }

    #[test]
    fn replay_1213_nine_egress_flaps_reversibly_parks_and_unparks_with_zero_restarts() {
        let mut last_allowed = status_with(CheckState::Matched, 0, 0, 1);
        let mut parked_gen: Option<u64> = None;
        let mut park_count = 0usize;
        let mut unpark_count = 0usize;

        // Replay 9 consecutive Suspect -> Unavailable -> Matched flaps modeled
        // after the 2026-12-13 evening incident.
        for wave in 1..=9u64 {
            let suspect = status_with(CheckState::Suspect, wave * 2 - 1, wave - 1, 1);
            assert_eq!(
                decide_transition(parked_gen.is_some(), &last_allowed, &suspect),
                EgressTransition::None,
                "idle Suspect must not hard-park"
            );

            let unavailable = status_with(CheckState::Unavailable, wave * 2 - 1, wave, 1);
            assert_eq!(
                decide_transition(parked_gen.is_some(), &last_allowed, &unavailable),
                EgressTransition::Park
            );
            let gen = park_business("replay_flap");
            parked_gen = Some(gen);
            park_count += 1;
            assert!(is_business_parked());

            // While still locked, no unpark occurs.
            assert_eq!(
                decide_transition(parked_gen.is_some(), &last_allowed, &unavailable),
                EgressTransition::None
            );

            // Recovery after 2 authoritative waves restores Matched.
            let matched = status_with(CheckState::Matched, wave * 2, wave, 1);
            assert_eq!(
                decide_transition(parked_gen.is_some(), &last_allowed, &matched),
                EgressTransition::Unpark
            );
            assert!(unpark_business(gen));
            parked_gen = None;
            last_allowed = matched;
            unpark_count += 1;
            assert!(!is_business_parked());
        }

        assert_eq!(park_count, 9);
        assert_eq!(unpark_count, 9);
        // Verify permanent AppExit was never polluted: creation gate is open again.
        assert!(!crate::sidecar::is_update_shutdown_in_progress());
    }

    #[test]
    fn checking_and_unverified_egress_states_fail_closed_for_non_whitelisted_ipc() {
        for state in [
            CheckState::Checking,
            CheckState::Suspect,
            CheckState::Mismatch,
            CheckState::Unavailable,
        ] {
            let status = status_with(state, 0, 0, 1);
            assert_eq!(
                invoke_gate_rejection(false, &status),
                Some(if matches!(state, CheckState::Mismatch | CheckState::Unavailable) {
                    "egress_restriction_locked"
                } else {
                    "egress_restriction_verifying"
                }),
                "state {:?} must fail closed",
                state
            );
        }
        assert_eq!(
            invoke_gate_rejection(false, &status_with(CheckState::Matched, 0, 0, 1)),
            None
        );
        assert_eq!(
            invoke_gate_rejection(false, &status_with(CheckState::Disabled, 0, 0, 1)),
            None
        );
        assert_eq!(
            invoke_gate_rejection(true, &status_with(CheckState::Matched, 0, 0, 1)),
            Some("egress_restriction_locked")
        );
    }

    #[test]
    fn epoch_change_park_with_already_allowed_state_unparks_without_new_notification() {
        let last_allowed = status_with(CheckState::Matched, 0, 0, 1);
        let new_allowed_epoch = status_with(CheckState::Matched, 1, 1, 2);
        // Policy/lock epoch change parks even though the new state is allowed.
        assert_eq!(
            decide_transition(false, &last_allowed, &new_allowed_epoch),
            EgressTransition::Park
        );
        // The monitor `continue`s after parking, so the very next iteration
        // evaluates the same status with parked=true and must immediately unpark.
        assert_eq!(
            decide_transition(true, &last_allowed, &new_allowed_epoch),
            EgressTransition::Unpark
        );
    }

    #[tokio::test]
    async fn park_recording_stop_retries_transient_finalization_failures() {
        let attempts = std::sync::atomic::AtomicU32::new(0);
        let result = stop_recording_with_retries(|| async {
            let n = attempts.fetch_add(1, Ordering::SeqCst) + 1;
            if n < 3 {
                Err("RECORDING_EXIT_FINALIZATION_INCOMPLETE".to_string())
            } else {
                Ok(())
            }
        })
        .await;
        assert_eq!(result, Ok(3));
        assert_eq!(attempts.load(Ordering::SeqCst), 3);

        let failures = std::sync::atomic::AtomicU32::new(0);
        let result = stop_recording_with_retries(|| async {
            failures.fetch_add(1, Ordering::SeqCst);
            Err::<(), String>("RECORDING_EXIT_FINALIZATION_INCOMPLETE".to_string())
        })
        .await;
        assert_eq!(
            result,
            Err("RECORDING_EXIT_FINALIZATION_INCOMPLETE".to_string())
        );
        assert_eq!(failures.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn phase0_1a_retires_only_unisolated_active_sessions_and_preserves_idle_sessions() {
        let mut activity = HashMap::new();
        activity.insert("s-error".to_string(), SessionActivity::Error);
        activity.insert("s-wait".to_string(), SessionActivity::WaitingForUser);
        activity.insert("s-done".to_string(), SessionActivity::Completed);
        activity.insert("s-agy".to_string(), SessionActivity::Running);
        activity.insert("s-builtin-iso".to_string(), SessionActivity::Running);
        activity.insert("s-builtin-raw".to_string(), SessionActivity::Running);

        let retired = collect_unisolated_active_session_ids(
            &activity,
            |id| match id {
                "s-agy" => Some(Some("antigravity".to_string())),
                "s-builtin-iso" | "s-builtin-raw" => Some(None),
                _ => Some(None),
            },
            |id| id == "s-builtin-iso",
        );
        assert_eq!(
            retired,
            vec!["s-agy".to_string(), "s-builtin-raw".to_string()]
        );
    }

    #[test]
    fn companion_overlay_webview_rejects_all_business_ipc_commands() {
        assert_eq!(
            companion_overlay_invoke_rejection(
                crate::companion_overlay::COMPANION_OVERLAY_WINDOW_LABEL
            ),
            Some("companion_overlay_ipc_forbidden")
        );
        assert_eq!(companion_overlay_invoke_rejection("main"), None);
        assert_eq!(companion_overlay_invoke_rejection("chat-popout-1"), None);
    }
}
