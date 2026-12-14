//! Resume work that the network interrupted.
//!
//! When restricted mode locks (the exit IP no longer matches, or cannot be
//! confirmed) `egress_shell` stops every model process and restarts the App.
//! Before that it records here what was interrupted; once the App is back in
//! full mode the record is consumed exactly once:
//!
//! - desktop conversations get one `network.resume` Inbox event, which asks
//!   the model to continue the unfinished turn;
//! - Goals paused by the lock are resumed through `SessionGoalManager`;
//! - an interrupted Task firing runs again: Recurring runs once now, Once is
//!   re-dispatched, Scheduled is left due so the scheduler fires it itself;
//! - IM and Agent network conversations are never continued automatically:
//!   the user gets one notification instead.
//!
//! The same classification decides, for a desktop turn that ended with a
//! network error, whether Node may wait for the network and continue it
//! (`/api/session/network-interrupted`). See
//! `specs/tech_docs/network_interruption_resume.md`.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::session_activity::SessionActivity;
use crate::sidecar::SidecarOwner;
use crate::{ulog_error, ulog_info, ulog_warn};

const RECORD_FILE: &str = "network_resume.json";
const RECORD_VERSION: u32 = 1;
/// A record older than this describes work the user has long moved on from.
const RECORD_MAX_AGE_MS: i64 = 24 * 60 * 60 * 1000;

pub const RESUME_EVENT_TYPE: &str = "network.resume";

/// Who may continue an interrupted turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InterruptedWorkKind {
    /// A conversation the user drives from the desktop: continue it.
    Desktop,
    /// IM or Agent network: notify only.
    Channel,
    /// A Task or Goal turn: its own owner replays or resumes it.
    Automation,
}

/// The single policy for every network interruption. Task and Goal owners
/// win (they replay their own work); any Channel owner or a Session born
/// outside the desktop means a remote party is waiting, so it is never
/// continued without them.
pub fn classify<'a>(
    owners: impl IntoIterator<Item = &'a SidecarOwner>,
    born_on_desktop: bool,
) -> InterruptedWorkKind {
    let mut channel = !born_on_desktop;
    for owner in owners {
        match owner {
            SidecarOwner::Task(_) | SidecarOwner::Goal(_) => {
                return InterruptedWorkKind::Automation
            }
            SidecarOwner::Agent(_) => channel = true,
            SidecarOwner::Tab(_)
            | SidecarOwner::Companion(_)
            | SidecarOwner::BackgroundCompletion(_) => {}
        }
    }
    if channel {
        InterruptedWorkKind::Channel
    } else {
        InterruptedWorkKind::Desktop
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InterruptedWork {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub captured_at_ms: i64,
    /// Desktop Session id -> workspace path.
    #[serde(default)]
    pub sessions: BTreeMap<String, String>,
    /// IM / Agent network Session id -> workspace path (notify only).
    #[serde(default)]
    pub notify: BTreeMap<String, String>,
    #[serde(default)]
    pub goals: BTreeSet<String>,
    /// Tasks whose interrupted firing runs again after recovery.
    #[serde(default)]
    pub tasks: BTreeMap<String, crate::task_scheduler::EgressReplay>,
}

impl InterruptedWork {
    pub fn is_empty(&self) -> bool {
        self.sessions.is_empty()
            && self.notify.is_empty()
            && self.goals.is_empty()
            && self.tasks.is_empty()
    }

    /// A second lock before the first record was consumed adds to it.
    fn merge(&mut self, other: InterruptedWork) {
        self.captured_at_ms = self.captured_at_ms.max(other.captured_at_ms);
        self.sessions.extend(other.sessions);
        self.notify.extend(other.notify);
        self.goals.extend(other.goals);
        self.tasks.extend(other.tasks);
        for id in self.sessions.keys() {
            self.notify.remove(id);
        }
    }
}

/// Running or waiting Sessions, with what the Sidecar manager knows about
/// them. Read before any Sidecar stops: retiring a process clears its activity.
pub(crate) fn interrupted_sessions(
    activity: &std::collections::HashMap<String, SessionActivity>,
    sidecars: &crate::sidecar::ManagedSidecarManager,
    born_on_desktop: impl Fn(&str) -> bool,
) -> InterruptedWork {
    let mut work = InterruptedWork::default();
    // Copy what the manager knows, then read session metadata outside its lock.
    let candidates: Vec<_> = {
        let Ok(manager) = sidecars.lock() else {
            return work;
        };
        activity
            .iter()
            .filter(|(_, state)| {
                matches!(
                    state,
                    SessionActivity::Running | SessionActivity::WaitingForUser
                )
            })
            .filter_map(|(session_id, _)| {
                manager
                    .session_owners_and_workspace(session_id)
                    .map(|(owners, workspace)| (session_id.clone(), owners, workspace))
            })
            .collect()
    };
    for (session_id, owners, workspace) in candidates {
        let workspace = workspace.to_string_lossy().into_owned();
        match classify(owners.iter(), born_on_desktop(&session_id)) {
            InterruptedWorkKind::Desktop => {
                work.sessions.insert(session_id, workspace);
            }
            InterruptedWorkKind::Channel => {
                work.notify.insert(session_id, workspace);
            }
            InterruptedWorkKind::Automation => {}
        }
    }
    work
}

/// A turn of a live Session ended with a network error (reported by its
/// Sidecar). Desktop: the Sidecar may wait for the network and continue once.
/// Channel: notify the user now, never continue. Automation: its owner's own
/// failure handling applies.
pub fn network_interrupted(
    app: Option<&AppHandle>,
    sidecars: &crate::sidecar::ManagedSidecarManager,
    session_id: &str,
) -> InterruptedWorkKind {
    let found = sidecars
        .lock()
        .ok()
        .and_then(|manager| manager.session_owners_and_workspace(session_id));
    let Some((owners, workspace)) = found else {
        return InterruptedWorkKind::Automation;
    };
    let kind = classify(
        owners.iter(),
        crate::session_visibility::session_eligible_for_network_resume(session_id),
    );
    if kind == InterruptedWorkKind::Channel {
        if let Some(app) = app {
            crate::notification::show_with_navigation_target(
                app,
                "对话因网络中断未完成",
                "一个 IM / Agent 网络对话的这一轮因网络中断失败，没有自动继续。网络恢复后请在对应渠道重新发送。",
                crate::notification::NotificationNavigation::for_session(
                    None,
                    session_id.to_string(),
                    workspace.to_string_lossy().into_owned(),
                ),
            );
        }
    }
    kind
}

static RECORD_LOCK: Mutex<()> = Mutex::new(());

fn record_path() -> Option<PathBuf> {
    crate::app_dirs::agenteam_data_dir().map(|dir| dir.join(RECORD_FILE))
}

fn read_record(path: &Path) -> Option<InterruptedWork> {
    let content = std::fs::read_to_string(path).ok()?;
    match serde_json::from_str::<InterruptedWork>(&content) {
        Ok(work) if work.version == RECORD_VERSION => Some(work),
        Ok(work) => {
            ulog_warn!("[network-resume] ignoring record version {}", work.version);
            None
        }
        Err(error) => {
            ulog_warn!("[network-resume] ignoring unreadable record: {}", error);
            None
        }
    }
}

pub(crate) fn save_at(path: &Path, mut work: InterruptedWork) -> Result<(), String> {
    let _guard = RECORD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    work.version = RECORD_VERSION;
    if let Some(mut existing) = read_record(path) {
        existing.merge(work);
        work = existing;
    }
    if work.is_empty() {
        return Ok(());
    }
    let content = serde_json::to_string_pretty(&work).map_err(|e| e.to_string())?;
    crate::task::write_atomic_text(path, &content)
}

/// Read and delete the record: whatever happens next, it is acted on once.
pub(crate) fn take_at(path: &Path, now_ms: i64) -> Option<InterruptedWork> {
    let _guard = RECORD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let work = read_record(path);
    match std::fs::remove_file(path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return None,
        Err(error) => {
            // Never act on a record that would be acted on again next launch.
            ulog_error!("[network-resume] could not consume record: {}", error);
            return None;
        }
    }
    work.filter(|work| now_ms.saturating_sub(work.captured_at_ms) <= RECORD_MAX_AGE_MS)
}

pub fn save(work: InterruptedWork) {
    if work.is_empty() {
        return;
    }
    let now_ms = chrono::Utc::now().timestamp_millis();
    if let Some(ledger) = crate::work_ledger::global_work_ledger() {
        match ledger.import_interrupted_work(&work, now_ms) {
            Ok(count) => {
                ulog_info!(
                    "[network-resume] recorded {} interrupted work item(s) in work-ledger",
                    count
                );
                return;
            }
            Err(error) => {
                ulog_error!(
                    "[network-resume] work-ledger write failed, falling back to legacy record: {}",
                    error
                );
            }
        }
    }
    let Some(path) = record_path() else {
        ulog_error!("[network-resume] data directory unavailable; interrupted work not recorded");
        return;
    };
    match save_at(&path, work) {
        Ok(()) => ulog_info!("[network-resume] recorded interrupted work"),
        Err(error) => ulog_error!(
            "[network-resume] could not record interrupted work: {}",
            error
        ),
    }
}

fn resume_event_message(session_id: &str) -> crate::inbox::types::PendingInboxMessage {
    let event_id = uuid::Uuid::new_v4().to_string();
    crate::inbox::types::PendingInboxMessage {
        message_id: event_id.clone(),
        from_session_id: None,
        source_kind: crate::inbox::types::InboxSourceKind::InternalSession,
        from_label: "AgenTeam".to_string(),
        to_session_id: session_id.to_string(),
        text: String::new(),
        reply_back: false,
        timestamp_ms: chrono::Utc::now().timestamp_millis(),
        kind: crate::inbox::types::InboxMessageKind::Event,
        in_reply_to: None,
        session_event: Some(serde_json::json!({
            "version": 1,
            "type": RESUME_EVENT_TYPE,
            "eventId": event_id,
            "createdAt": chrono::Utc::now().to_rfc3339(),
            "targetSessionId": session_id,
            "reason": "restricted_mode_restart",
        })),
        network_return: None,
    }
}

/// Combine live/recovering sidecar session IDs with freshly resumed session IDs
/// so startup stale-transcript reconciliation never touches an active session.
pub(crate) fn collect_reconcile_exclude_session_ids(
    tracked: impl IntoIterator<Item = String>,
    resumed: impl IntoIterator<Item = String>,
) -> Vec<String> {
    let mut set = BTreeSet::new();
    for id in tracked.into_iter().chain(resumed) {
        let trimmed = id.trim();
        if !trimmed.is_empty() {
            set.insert(trimmed.to_string());
        }
    }
    set.into_iter().collect()
}

/// Ask the Global Sidecar to finalize any `sessions-v2/<id>.jsonl` files left in
/// `running` / `streaming` state by a hard kill, skipping every session that
/// currently has a live/recovering Sidecar or was just resumed.
async fn reconcile_stale_transcripts_after_restart(
    app: &AppHandle,
    sidecars: &crate::sidecar::ManagedSidecarManager,
    resumed_session_ids: &[String],
) {
    let tracked = sidecars
        .lock()
        .map(|manager| manager.all_tracked_and_lingering_ids())
        .unwrap_or_default();
    let exclude_session_ids = collect_reconcile_exclude_session_ids(
        tracked,
        resumed_session_ids.iter().cloned(),
    );

    let app_clone = app.clone();
    let sidecars_clone = sidecars.clone();
    let (port, generation) = match tauri::async_runtime::spawn_blocking(move || {
        crate::sidecar::start_global_sidecar_with_generation(&app_clone, &sidecars_clone)
    })
    .await
    {
        Ok(Ok(pair)) => pair,
        Ok(Err(error)) => {
            ulog_warn!(
                "[network-resume] skipped stale transcript reconciliation (global sidecar unavailable): {}",
                error
            );
            return;
        }
        Err(error) => {
            ulog_warn!(
                "[network-resume] skipped stale transcript reconciliation (join error): {}",
                error
            );
            return;
        }
    };

    let client = match crate::local_http::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            ulog_warn!(
                "[network-resume] failed to build HTTP client for stale transcript reconciliation: {}",
                error
            );
            return;
        }
    };

    let url = format!("http://127.0.0.1:{}/sessions/reconcile-stale", port);
    match client
        .post(&url)
        .header(
            crate::external_cli::INTERNAL_TOKEN_HEADER,
            crate::external_cli::internal_token(),
        )
        .header(
            crate::external_cli::BOOT_ID_HEADER,
            crate::external_cli::boot_id(),
        )
        .header("x-agenteam-sidecar-generation", generation.to_string())
        .json(&serde_json::json!({ "excludeSessionIds": exclude_session_ids }))
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            if let Ok(body) = resp.json::<serde_json::Value>().await {
                let count = body
                    .get("reconciledSessionIds")
                    .and_then(|v| v.as_array())
                    .map(|arr| arr.len())
                    .unwrap_or(0);
                if count > 0 {
                    ulog_info!(
                        "[network-resume] reconciled {} stale streaming/running transcript(s) to interrupted",
                        count
                    );
                }
            }
        }
        Ok(resp) => {
            ulog_warn!(
                "[network-resume] stale transcript reconciliation returned HTTP {}",
                resp.status()
            );
        }
        Err(error) => {
            ulog_warn!(
                "[network-resume] stale transcript reconciliation request failed: {}",
                error
            );
        }
    }
}

/// Resume all active work items from the durable `work_ledger` after either a
/// full app restart or an in-process reversible egress unpark (ISS-021 P0-4).
///
/// Unlike legacy `take_at()`, items are marked `Resuming(attempt_no, continuation_id)`
/// and stay durable across back-to-back restarts until terminal settlement.
pub async fn resume_after_egress_recovery(app: AppHandle) {
    resume_from_ledger_or_legacy(app, false).await;
}

/// Consume pending work after the App came back in full mode. Runs after the
/// Task scheduler and Goal manager finished their own startup recovery.
pub async fn resume_after_restart(app: AppHandle) {
    resume_from_ledger_or_legacy(app, true).await;
}

async fn resume_from_ledger_or_legacy(app: AppHandle, reconcile_stale: bool) {
    let sidecars = app
        .state::<crate::sidecar::ManagedSidecarManager>()
        .inner()
        .clone();
    let now_ms = chrono::Utc::now().timestamp_millis();

    let Some(ledger) = crate::work_ledger::global_work_ledger() else {
        if reconcile_stale {
            reconcile_stale_transcripts_after_restart(&app, &sidecars, &[]).await;
        }
        return;
    };

    // Idempotently migrate any unconsumed legacy `network_resume.json`.
    if let Some(legacy_path) = record_path() {
        if let Err(error) = ledger.migrate_legacy_network_resume(&legacy_path, now_ms) {
            ulog_warn!("[network-resume] legacy migration warning: {}", error);
        }
    }

    let active_items = ledger.list_active(now_ms);
    if active_items.is_empty() {
        if reconcile_stale {
            reconcile_stale_transcripts_after_restart(&app, &sidecars, &[]).await;
        }
        return;
    }

    ulog_info!(
        "[network-resume] resuming {} active work-ledger item(s)",
        active_items.len()
    );

    let goals = crate::session_goal::get_session_goal_manager();
    let scheduler = crate::task_scheduler::get_task_scheduler();
    let committed_turns = BTreeSet::new();
    let mut resumed_session_ids = Vec::new();
    let mut channel_notifications: Vec<(String, String)> = Vec::new();

    for item in active_items {
        let action = crate::work_ledger::decide_resume_action(&item, &committed_turns);
        let continuation_id = uuid::Uuid::new_v4().to_string();
        match action {
            crate::work_ledger::ResumeAction::SkipSettled => continue,
            crate::work_ledger::ResumeAction::DeliverOutboxOnly => {
                // Result already committed — never re-run the model.
                let _ = ledger.mark_settled(&item.id, chrono::Utc::now().timestamp_millis());
            }
            crate::work_ledger::ResumeAction::ResumeGoal => {
                if let crate::work_ledger::WorkItemKind::GoalRun { goal_id, .. } = &item.item {
                    let _ = ledger.begin_resume(&item.id, continuation_id, now_ms);
                    match goals.resume_goal(goal_id).await {
                        Ok(_) => {
                            ulog_info!("[network-resume] goal {} resumed", goal_id);
                            let _ = ledger
                                .mark_settled(&item.id, chrono::Utc::now().timestamp_millis());
                        }
                        Err(error) => {
                            ulog_warn!("[network-resume] goal {} not resumed: {}", goal_id, error);
                        }
                    }
                }
            }
            crate::work_ledger::ResumeAction::ReplayTask => {
                if let crate::work_ledger::WorkItemKind::TaskFiring {
                    task_id,
                    replay_mode,
                    ..
                } = &item.item
                {
                    let _ = ledger.begin_resume(&item.id, continuation_id, now_ms);
                    let result = match replay_mode {
                        crate::task_scheduler::EgressReplay::RunNow => {
                            scheduler.trigger_now(task_id).await.map(|_| ())
                        }
                        crate::task_scheduler::EgressReplay::Rerun => {
                            match crate::task::get_task_store() {
                                Some(store) => {
                                    crate::task_application::TaskApplication::new(store, None)
                                        .rerun_ordinary(task_id)
                                        .await
                                        .map(|_| ())
                                        .map_err(|error| error.to_string())
                                }
                                None => Err("task store not initialized".to_string()),
                            }
                        }
                    };
                    match result {
                        Ok(()) => {
                            ulog_info!(
                                "[network-resume] task {} run again ({:?})",
                                task_id,
                                replay_mode
                            );
                            let _ = ledger
                                .mark_settled(&item.id, chrono::Utc::now().timestamp_millis());
                        }
                        Err(error) => {
                            ulog_warn!(
                                "[network-resume] task {} not run again: {}",
                                task_id,
                                error
                            );
                        }
                    }
                }
            }
            crate::work_ledger::ResumeAction::ResumeModel => {
                let target = match &item.item {
                    crate::work_ledger::WorkItemKind::DesktopTurn {
                        session_id,
                        workspace,
                        ..
                    }
                    | crate::work_ledger::WorkItemKind::SessionInbox {
                        session_id,
                        workspace,
                        ..
                    } => Some((session_id.clone(), workspace.clone())),
                    _ => None,
                };
                if let Some((session_id, workspace)) = target {
                    let _ = ledger.begin_resume(&item.id, continuation_id, now_ms);
                    resumed_session_ids.push(session_id.clone());
                    let outcome = crate::inbox::deliver::deliver_existing_session_with_resume(
                        &app,
                        &sidecars,
                        resume_event_message(&session_id),
                        Some(PathBuf::from(&workspace)),
                    )
                    .await;
                    ulog_info!(
                        "[network-resume] session {} continue: {:?}",
                        session_id,
                        outcome
                    );
                    if matches!(
                        outcome,
                        crate::inbox::deliver::DeliverOutcome::Delivered { .. }
                            | crate::inbox::deliver::DeliverOutcome::SessionNotFound
                    ) {
                        let _ =
                            ledger.mark_settled(&item.id, chrono::Utc::now().timestamp_millis());
                    }
                }
            }
            crate::work_ledger::ResumeAction::NotifyChannelOnly => {
                if let crate::work_ledger::WorkItemKind::DesktopTurn {
                    session_id,
                    workspace,
                    ..
                } = &item.item
                {
                    channel_notifications.push((session_id.clone(), workspace.clone()));
                }
                let _ = ledger.mark_settled(&item.id, chrono::Utc::now().timestamp_millis());
            }
        }
    }

    if reconcile_stale {
        reconcile_stale_transcripts_after_restart(&app, &sidecars, &resumed_session_ids).await;
    }

    if let Some((session_id, workspace)) = channel_notifications.first() {
        let body = if channel_notifications.len() == 1 {
            "一个 IM / Agent 网络对话的上一轮因网络中断未完成，没有自动继续。请在对应渠道重新发送。"
                .to_string()
        } else {
            format!(
                "{} 个 IM / Agent 网络对话的上一轮因网络中断未完成，没有自动继续。请在对应渠道重新发送。",
                channel_notifications.len()
            )
        };
        crate::notification::show_with_navigation_target(
            &app,
            "网络已恢复",
            &body,
            crate::notification::NotificationNavigation::for_session(
                None,
                session_id.clone(),
                workspace.clone(),
            ),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tab() -> SidecarOwner {
        SidecarOwner::Tab("t".into())
    }

    #[test]
    fn desktop_conversations_are_continued_and_others_are_not() {
        assert_eq!(classify([&tab()], true), InterruptedWorkKind::Desktop);
        assert_eq!(
            classify([&SidecarOwner::BackgroundCompletion("b".into())], true),
            InterruptedWorkKind::Desktop
        );
        assert_eq!(
            classify([&tab(), &SidecarOwner::Agent("im".into())], true),
            InterruptedWorkKind::Channel,
            "a remote party is waiting on any Channel-owned turn"
        );
        assert_eq!(
            classify([&tab()], false),
            InterruptedWorkKind::Channel,
            "an IM-born Session opened in a Tab is still an IM conversation"
        );
        assert_eq!(
            classify([&tab(), &SidecarOwner::Goal("g".into())], true),
            InterruptedWorkKind::Automation
        );
        assert_eq!(
            classify(
                [
                    &SidecarOwner::Task("x".into()),
                    &SidecarOwner::Agent("a".into())
                ],
                false
            ),
            InterruptedWorkKind::Automation
        );
    }

    fn sample(captured_at_ms: i64) -> InterruptedWork {
        InterruptedWork {
            captured_at_ms,
            sessions: BTreeMap::from([("s1".into(), "/w".into())]),
            notify: BTreeMap::from([("im".into(), "/w".into())]),
            goals: BTreeSet::from(["g1".into()]),
            tasks: BTreeMap::from([("t1".into(), crate::task_scheduler::EgressReplay::RunNow)]),
            ..Default::default()
        }
    }

    #[test]
    fn the_record_is_consumed_exactly_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(RECORD_FILE);
        save_at(&path, sample(1_000)).unwrap();
        let taken = take_at(&path, 2_000).unwrap();
        assert_eq!(taken.sessions.len(), 1);
        assert_eq!(taken.version, RECORD_VERSION);
        assert!(take_at(&path, 2_000).is_none());
        assert!(!path.exists());
    }

    #[test]
    fn a_second_lock_adds_to_an_unconsumed_record() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(RECORD_FILE);
        save_at(&path, sample(1_000)).unwrap();
        save_at(
            &path,
            InterruptedWork {
                captured_at_ms: 1_500,
                sessions: BTreeMap::from([("im".into(), "/w".into())]),
                goals: BTreeSet::from(["g2".into()]),
                ..Default::default()
            },
        )
        .unwrap();
        let taken = take_at(&path, 2_000).unwrap();
        assert_eq!(taken.captured_at_ms, 1_500);
        assert_eq!(taken.goals.len(), 2);
        assert!(taken.sessions.contains_key("im"));
        assert!(
            !taken.notify.contains_key("im"),
            "a Session is either continued or notified"
        );
    }

    #[test]
    fn stale_or_empty_records_do_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(RECORD_FILE);
        save_at(&path, InterruptedWork::default()).unwrap();
        assert!(!path.exists());
        save_at(&path, sample(0)).unwrap();
        assert!(take_at(&path, RECORD_MAX_AGE_MS + 1).is_none());
        assert!(!path.exists(), "a stale record is still consumed");
    }

    #[test]
    fn local_session_inbox_employees_classify_as_resumable_while_im_channels_stay_notify_only() {
        let sessions_json = serde_json::json!([
            {"id": "emp-inbox", "origin": {"kind": "session-inbox", "surface": "session_send"}, "source": null},
            {"id": "wechat-im", "origin": {"kind": "agent-channel", "surface": "channel_message"}},
            {"id": "space-remote", "origin": {"kind": "registered-agent", "surface": "space_issue_delivery"}}
        ])
        .to_string();

        assert_eq!(
            classify(
                [&SidecarOwner::BackgroundCompletion("bg".into())],
                crate::session_visibility::session_eligible_for_network_resume_from_json(
                    "emp-inbox",
                    &sessions_json
                ),
            ),
            InterruptedWorkKind::Desktop,
            "local team employee session-inbox must resume after restart"
        );
        assert_eq!(
            classify(
                [&SidecarOwner::Agent("im-bot".into())],
                crate::session_visibility::session_eligible_for_network_resume_from_json(
                    "emp-inbox",
                    &sessions_json
                ),
            ),
            InterruptedWorkKind::Channel,
            "any session with an active external Agent/IM owner must stay notify-only"
        );
        for external in ["wechat-im", "space-remote"] {
            assert_eq!(
                classify(
                    [&tab()],
                    crate::session_visibility::session_eligible_for_network_resume_from_json(
                        external,
                        &sessions_json
                    ),
                ),
                InterruptedWorkKind::Channel,
                "{external} must never auto-resume"
            );
        }
    }

    #[test]
    fn reconcile_exclude_set_protects_active_and_resumed_sessions() {
        let excluded = collect_reconcile_exclude_session_ids(
            vec!["active-1".into(), "shared".into(), " ".into()],
            vec!["resumed-1".into(), "shared".into()],
        );
        assert_eq!(excluded, vec!["active-1", "resumed-1", "shared"]);
    }
}
