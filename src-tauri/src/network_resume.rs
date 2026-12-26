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
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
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
/// Sidecar).
/// - Desktop: persists the interrupted turn into the host `work_ledger` and
///   schedules the host recovery coordinator (since Node self-probing is
///   disabled under ISS-021 P0-1).
/// - Channel: notify the user now, never continue.
/// - Automation: its owner's own failure handling applies.
pub fn network_interrupted(
    app: Option<&AppHandle>,
    sidecars: &crate::sidecar::ManagedSidecarManager,
    session_id: &str,
    turn_id: Option<String>,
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
    let workspace_str = workspace.to_string_lossy().into_owned();
    match kind {
        InterruptedWorkKind::Desktop => {
            if let Some(ledger) = crate::work_ledger::global_work_ledger() {
                let now_ms = chrono::Utc::now().timestamp_millis();
                if let Err(error) = record_desktop_network_interrupted(
                    ledger,
                    session_id,
                    &workspace_str,
                    turn_id,
                    now_ms,
                ) {
                    ulog_warn!(
                        "[network-resume] failed to record desktop network interruption for {}: {}",
                        session_id,
                        error
                    );
                }
            }
            if let Some(app) = app {
                if !crate::egress_shell::is_business_parked() {
                    schedule_desktop_resume_after_network_interruption(
                        app.clone(),
                        session_id.to_string(),
                    );
                }
            }
        }
        InterruptedWorkKind::Channel => {
            if let Some(app) = app {
                crate::notification::show_with_navigation_target(
                    app,
                    "对话因网络中断未完成",
                    "一个 IM / Agent 网络对话的这一轮因网络中断失败，没有自动继续。网络恢复后请在对应渠道重新发送。",
                    crate::notification::NotificationNavigation::for_session(
                        None,
                        session_id.to_string(),
                        workspace_str,
                    ),
                );
            }
        }
        InterruptedWorkKind::Automation => {}
    }
    kind
}

/// Delays between lightweight connectivity probes after a desktop network
/// interruption. The first attempt waits 3s; later attempts back off when the
/// network is still unreachable instead of blindly injecting a resume turn.
const DESKTOP_RESUME_BACKOFF_MS: &[u64] = &[3_000, 3_000, 6_000, 12_000, 24_000];
const LIGHT_CONNECTIVITY_PROBE_URL: &str = "https://www.cloudflare.com/cdn-cgi/trace";

/// Pure admission decision for delayed desktop resume: only inject when the
/// egress gate is in an allowed state (Disabled/Matched, never Checking or a
/// locked/suspect state) AND the lightweight connectivity probe succeeded.
fn desktop_resume_can_inject(
    state: crate::egress_restriction::CheckState,
    reachable: bool,
) -> bool {
    matches!(
        state,
        crate::egress_restriction::CheckState::Disabled
            | crate::egress_restriction::CheckState::Matched
    ) && reachable
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DesktopResumeDecision {
    StopLocked,
    WaitForEgress,
    BackoffUnreachable,
    ResumeNow,
}

/// Single egress/connectivity gate for both delayed recovery and unpark recovery.
/// A restriction lock stops automatic recovery; an unverified/non-allowed state
/// waits; an allowed state still needs a successful connectivity probe.
fn desktop_resume_decision(
    status: &crate::egress_restriction::EgressRestrictionStatus,
    reachable: bool,
) -> DesktopResumeDecision {
    if status.must_lock() {
        DesktopResumeDecision::StopLocked
    } else if !status.is_allowed() {
        DesktopResumeDecision::WaitForEgress
    } else if desktop_resume_can_inject(status.state, reachable) {
        DesktopResumeDecision::ResumeNow
    } else {
        DesktopResumeDecision::BackoffUnreachable
    }
}

async fn light_network_reachable_probe() -> bool {
    let client = match crate::proxy_config::build_egress_probe_client(
        Duration::from_secs(2),
        Duration::from_secs(2),
    ) {
        Ok(client) => client,
        Err(error) => {
            ulog_warn!(
                "[network-resume] failed to build connectivity probe client: {}",
                error
            );
            return false;
        }
    };
    match client
        .get(LIGHT_CONNECTIVITY_PROBE_URL)
        .header("Connection", "close")
        .send()
        .await
    {
        Ok(resp) => resp.status().is_success(),
        Err(error) => {
            ulog_info!(
                "[network-resume] lightweight connectivity probe failed: {}",
                error
            );
            false
        }
    }
}

fn schedule_desktop_resume_after_network_interruption(app: AppHandle, session_id: String) {
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        for (attempt, delay_ms) in DESKTOP_RESUME_BACKOFF_MS.iter().enumerate() {
            tokio::time::sleep(Duration::from_millis(*delay_ms)).await;
            if crate::egress_shell::is_business_parked() {
                return;
            }
            let Some(ledger) = crate::work_ledger::global_work_ledger() else {
                return;
            };
            // The Error activity may settle the desktop turn placeholder while
            // the preserved raw queued request stays active; keep waiting for
            // any recoverable item owned by this session, not only the turn.
            if !session_has_recoverable_ledger_work(
                ledger,
                &session_id,
                chrono::Utc::now().timestamp_millis(),
            ) {
                return;
            }
            let status = crate::egress_restriction::cmd_get_egress_restriction();
            if status.must_lock() {
                ulog_info!(
                    "[network-resume] egress locked; leaving {} for unpark recovery",
                    session_id
                );
                return;
            }
            if !status.is_allowed() {
                continue;
            }
            let reachable = light_network_reachable_probe().await;
            match desktop_resume_decision(&status, reachable) {
                DesktopResumeDecision::ResumeNow => {
                    ulog_info!(
                        "[network-resume] connectivity restored (attempt {}), resuming {}",
                        attempt + 1,
                        session_id
                    );
                    resume_after_verified_egress_recovery(app_clone).await;
                    return;
                }
                DesktopResumeDecision::StopLocked => {
                    ulog_info!(
                        "[network-resume] egress locked; leaving {} for unpark recovery",
                        session_id
                    );
                    return;
                }
                DesktopResumeDecision::WaitForEgress => continue,
                DesktopResumeDecision::BackoffUnreachable => {
                    ulog_warn!(
                        "[network-resume] network still unreachable for {} (attempt {}), backing off",
                        session_id,
                        attempt + 1
                    );
                }
            }
        }
        ulog_warn!(
            "[network-resume] automatic resume gave up after backoff for {}; item remains durable in work-ledger",
            session_id
        );
    });
}

pub(crate) fn record_desktop_network_interrupted(
    ledger: &crate::work_ledger::WorkLedger,
    session_id: &str,
    workspace: &str,
    turn_id: Option<String>,
    now_ms: i64,
) -> Result<(), String> {
    ledger.record_item(crate::work_ledger::WorkLedgerItem {
        id: format!("session:{session_id}"),
        origin: crate::work_ledger::WorkOrigin::Desktop,
        item: crate::work_ledger::WorkItemKind::DesktopTurn {
            session_id: session_id.to_string(),
            workspace: workspace.to_string(),
            turn_id,
            boot_id: None,
            sidecar_generation: None,
        },
        state: crate::work_ledger::WorkItemState::Queued,
        created_at_ms: now_ms,
        updated_at_ms: now_ms,
    })
}

/// Extract all `turn_id` values already committed as terminal (`complete` or
/// `stopped`) in a session's V2 transcript (`<data_dir>/sessions-v2/<id>.jsonl`).
pub(crate) fn committed_turn_ids_for_session(
    data_dir: &Path,
    session_id: &str,
) -> BTreeSet<String> {
    let mut committed = BTreeSet::new();
    if !crate::session_transcript::is_valid_session_id(session_id) {
        return committed;
    }
    let path = data_dir
        .join("sessions-v2")
        .join(format!("{session_id}.jsonl"));
    let Ok(file) = std::fs::File::open(&path) else {
        return committed;
    };
    let Ok(transcript) = crate::session_transcript::read_transcript(file, session_id) else {
        return committed;
    };
    for (turn_id, turn_val) in &transcript.projection.turns {
        let status = turn_val.get("status").and_then(serde_json::Value::as_str);
        if matches!(status, Some("complete" | "stopped")) {
            committed.insert(turn_id.clone());
        }
    }
    committed
}

fn collect_committed_turns_for_items(
    data_dir: Option<&Path>,
    items: &[crate::work_ledger::WorkLedgerItem],
) -> BTreeSet<String> {
    let Some(data_dir) = data_dir else {
        return BTreeSet::new();
    };
    let mut sessions = BTreeSet::new();
    for entry in items {
        match &entry.item {
            crate::work_ledger::WorkItemKind::DesktopTurn { session_id, .. }
            | crate::work_ledger::WorkItemKind::SessionInbox { session_id, .. }
            | crate::work_ledger::WorkItemKind::QueuedMessage { session_id, .. } => {
                sessions.insert(session_id.as_str());
            }
            crate::work_ledger::WorkItemKind::InboxOutbox {
                from_session_id, ..
            } => {
                if !from_session_id.is_empty() {
                    sessions.insert(from_session_id.as_str());
                }
            }
            _ => {}
        }
    }
    let mut committed = BTreeSet::new();
    for sid in sessions {
        committed.extend(committed_turn_ids_for_session(data_dir, sid));
    }
    committed
}

fn build_outbox_reply_message(
    item: &crate::work_ledger::WorkLedgerItem,
) -> Option<(crate::inbox::types::PendingInboxMessage, Option<PathBuf>)> {
    let crate::work_ledger::WorkItemKind::InboxOutbox {
        from_session_id,
        to_session_id,
        original_message_id,
        reply_text,
        from_label,
        workspace,
        session_event_json,
        ..
    } = &item.item
    else {
        return None;
    };
    let session_event = session_event_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok());
    let mut msg = crate::inbox::types::PendingInboxMessage::new_reply(
        from_session_id.clone(),
        from_label.clone().unwrap_or_default(),
        to_session_id.clone(),
        reply_text.clone().unwrap_or_default(),
        original_message_id.clone(),
    );
    // Deterministic idempotency key derived from the durable ledger item id so
    // retries/duplicate claims of the same Outbox reply carry the same identity.
    msg.message_id = stable_outbox_message_id(&item.id);
    msg.session_event = session_event;
    Some((msg, workspace.as_deref().map(PathBuf::from)))
}

fn stable_outbox_message_id(item_id: &str) -> String {
    let digest = Sha256::digest(item_id.as_bytes());
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    uuid::Uuid::from_bytes(bytes).to_string()
}

/// Whether a `DeliverOutcome::Rejected { reason }` is a permanent session
/// lifecycle rejection (archived / deleted / ownership changed) that can never
/// succeed on future retries and should be settled immediately from the ledger.
/// Transient rejections such as `TARGET_GENERATION_CHANGED` or preparation
/// failures MUST return `false` so they remain retryable.
pub(crate) fn is_permanent_delivery_rejection(reason: &str) -> bool {
    matches!(
        reason,
        "SESSION_ARCHIVED"
            | "SOURCE_SESSION_ARCHIVED"
            | "SESSION_DELETED"
            | "SOURCE_SESSION_DELETED"
            | "SESSION_OWNERSHIP_CHANGED"
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RecoveryDeliveryOutcome {
    /// Recovery message was actually delivered to the target session.
    Delivered,
    /// Item was permanently settled without delivery (e.g. SessionNotFound or
    /// permanent archived/deleted rejection).
    SettledWithoutDelivery,
    /// Item was already claimed by another worker or already settled.
    AlreadyClaimedOrSettled,
    /// Transient failure; claim released and item retained for retry.
    RetryLater,
}

/// Real Outbox redelivery state machine for `ResumeAction::DeliverOutboxOnly`.
/// Never settles on transient failure; only marks `Delivered -> Settled` on
/// confirmed delivery, or `Settled` when the target session is permanently gone
/// or rejected due to a permanent lifecycle state (archived / deleted).
pub(crate) async fn deliver_outbox_with_sender<F, Fut>(
    ledger: &crate::work_ledger::WorkLedger,
    item: &crate::work_ledger::WorkLedgerItem,
    continuation_id: String,
    now_ms: i64,
    sender: F,
) -> bool
where
    F: FnOnce(crate::inbox::types::PendingInboxMessage, Option<PathBuf>) -> Fut,
    Fut: std::future::Future<Output = crate::inbox::deliver::DeliverOutcome>,
{
    let Some((msg, workspace)) = build_outbox_reply_message(item) else {
        // Non-outbox item whose model turn is already confirmed committed in V2
        // transcript: never re-run the model; settle cleanly.
        let _ = ledger.mark_settled(&item.id, now_ms);
        return true;
    };
    match ledger.claim_resume(&item.id, continuation_id, now_ms) {
        Ok(Some(_)) => {}
        Ok(None) => {
            // A crash can leave a confirmed delivery without its final removal.
            return ledger.settle_if_delivered(&item.id, now_ms).unwrap_or_else(|error| {
                ulog_warn!("[network-resume] outbox settlement failed for {}: {}", item.id, error);
                false
            });
        }
        Err(error) => {
            ulog_warn!(
                "[network-resume] outbox claim failed for {}: {}",
                item.id,
                error
            );
            return false;
        }
    }
    let receipt = crate::session_goal::dependencies::Receipt::capture(&msg);
    let outcome = sender(msg, workspace).await;
    if let Some(receipt) = receipt { receipt.settle(&outcome).await; }
    let settled_at = chrono::Utc::now().timestamp_millis();
    match outcome {
        crate::inbox::deliver::DeliverOutcome::Delivered { .. } => {
            // Settle straight from the held claim: a separate `Delivered`
            // transition would drop the claim before the item is removed, and a
            // concurrent recovery pass could then claim and send it again.
            let _ = ledger.mark_settled(&item.id, settled_at);
            true
        }
        crate::inbox::deliver::DeliverOutcome::SessionNotFound => {
            let _ = ledger.mark_settled(&item.id, settled_at);
            true
        }
        crate::inbox::deliver::DeliverOutcome::Rejected { reason }
            if is_permanent_delivery_rejection(&reason) =>
        {
            let _ = ledger.mark_settled(&item.id, settled_at);
            ulog_info!(
                "[network-resume] outbox {} permanently rejected ({}); settling ledger item",
                item.id,
                reason
            );
            true
        }
        other => {
            let _ = ledger.release_resume_claim(&item.id, settled_at);
            ulog_warn!(
                "[network-resume] outbox redelivery failed for {}: {:?}; retaining in ledger",
                item.id,
                other
            );
            false
        }
    }
}

/// Build the exact recovery message for a ledger item:
/// - SessionInbox: original persisted PendingInboxMessage payload if present,
///   else legacy synthetic network.resume event;
/// - DesktopTurn: synthetic network.resume event;
/// - QueuedMessage: recover the original queued user text via a dedicated
///   transport event so the runtime injects the raw message once.
pub(crate) fn recovery_message_for_item(
    item: &crate::work_ledger::WorkLedgerItem,
) -> Option<(crate::inbox::types::PendingInboxMessage, Option<PathBuf>)> {
    match &item.item {
        crate::work_ledger::WorkItemKind::SessionInbox {
            session_id,
            workspace,
            payload_json,
            ..
        } => {
            if let Some(original) = payload_json
                .as_deref()
                .and_then(|raw| serde_json::from_str::<crate::inbox::types::PendingInboxMessage>(raw).ok())
            {
                return Some((original, (!workspace.is_empty()).then(|| PathBuf::from(workspace))));
            }
            Some((
                resume_event_message(session_id),
                (!workspace.is_empty()).then(|| PathBuf::from(workspace)),
            ))
        }
        crate::work_ledger::WorkItemKind::DesktopTurn {
            session_id,
            workspace,
            ..
        } => Some((
            resume_event_message(session_id),
            (!workspace.is_empty()).then(|| PathBuf::from(workspace)),
        )),
        crate::work_ledger::WorkItemKind::QueuedMessage {
            session_id,
            workspace,
            queue_id,
            payload_json,
            ..
        } => {
            let payload = payload_json
                .as_deref()
                .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())?;
            let text = payload
                .get("text")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string();
            let attachments: Option<Vec<crate::inbox::types::PendingInboxAttachment>> =
                match payload.get("attachments") {
                    None | Some(serde_json::Value::Null) => None,
                    Some(value) => {
                        let parsed: Vec<crate::inbox::types::PendingInboxAttachment> =
                            serde_json::from_value(value.clone()).ok()?;
                        (!parsed.is_empty()).then_some(parsed)
                    }
                };
            if text.is_empty() && attachments.is_none() {
                return None;
            }
            let event_id = stable_outbox_message_id(&format!("queued:{session_id}:{queue_id}"));
            let mut msg = crate::inbox::types::PendingInboxMessage::new_external_request(
                session_id.clone(),
                text,
            );
            msg.message_id = event_id.clone();
            msg.attachments = attachments;
            msg.session_event = Some(serde_json::json!({
                "version": 1,
                "type": "queued.message",
                "eventId": event_id,
                "createdAt": chrono::Utc::now().to_rfc3339(),
                "targetSessionId": session_id,
                "reason": "queued_after_restart",
                "queueId": queue_id,
            }));
            Some((msg, (!workspace.is_empty()).then(|| PathBuf::from(workspace))))
        }
        _ => None,
    }
}

fn recovery_item_session_id(item: &crate::work_ledger::WorkLedgerItem) -> Option<&str> {
    match &item.item {
        crate::work_ledger::WorkItemKind::DesktopTurn { session_id, .. }
        | crate::work_ledger::WorkItemKind::SessionInbox { session_id, .. }
        | crate::work_ledger::WorkItemKind::QueuedMessage { session_id, .. } => {
            Some(session_id.as_str())
        }
        _ => None,
    }
}

/// Whether any active recoverable ledger item belongs to this session.
fn session_has_recoverable_ledger_work(
    ledger: &crate::work_ledger::WorkLedger,
    session_id: &str,
    now_ms: i64,
) -> bool {
    ledger
        .list_active(now_ms)
        .iter()
        .any(|item| recovery_item_session_id(item) == Some(session_id))
}

/// Desktop turn placeholders whose turnId names a still-recoverable raw
/// QueuedMessage payload. Recovery must deliver that original request once
/// instead of also injecting a generic `network.resume` continuation.
fn desktop_turns_superseded_by_queued_messages(
    items: &[crate::work_ledger::WorkLedgerItem],
) -> BTreeSet<String> {
    use crate::work_ledger::WorkItemKind;

    let queued_turns: BTreeSet<(&str, &str)> = items
        .iter()
        .filter_map(|item| match &item.item {
            WorkItemKind::QueuedMessage {
                session_id,
                queue_id,
                ..
            } if recovery_message_for_item(item).is_some() => {
                Some((session_id.as_str(), queue_id.as_str()))
            }
            _ => None,
        })
        .collect();
    if queued_turns.is_empty() {
        return BTreeSet::new();
    }
    items
        .iter()
        .filter_map(|item| match &item.item {
            WorkItemKind::DesktopTurn {
                session_id,
                turn_id: Some(turn_id),
                ..
            } if queued_turns.contains(&(session_id.as_str(), turn_id.as_str())) => {
                Some(item.id.clone())
            }
            _ => None,
        })
        .collect()
}

/// Deliver a recovery message under a fresh ledger claim and settle only on
/// confirmed delivery (or permanently missing / archived / deleted target).
/// Transient failures release the claim and retain the item for a later pass.
async fn deliver_claimed_recovery_message<F, Fut>(
    ledger: &crate::work_ledger::WorkLedger,
    item: &crate::work_ledger::WorkLedgerItem,
    continuation_id: String,
    msg: crate::inbox::types::PendingInboxMessage,
    workspace: Option<PathBuf>,
    now_ms: i64,
    sender: F,
) -> RecoveryDeliveryOutcome
where
    F: FnOnce(crate::inbox::types::PendingInboxMessage, Option<PathBuf>) -> Fut,
    Fut: std::future::Future<Output = crate::inbox::deliver::DeliverOutcome>,
{
    match ledger.claim_resume(&item.id, continuation_id, now_ms) {
        Ok(Some(_)) => {}
        Ok(None) => return RecoveryDeliveryOutcome::AlreadyClaimedOrSettled,
        Err(error) => {
            ulog_warn!(
                "[network-resume] claim failed for {}: {}",
                item.id,
                error
            );
            return RecoveryDeliveryOutcome::RetryLater;
        }
    }
    let outcome = sender(msg, workspace).await;
    let settled_at = chrono::Utc::now().timestamp_millis();
    match outcome {
        crate::inbox::deliver::DeliverOutcome::Delivered { .. } => {
            // Settle straight from the held claim: a separate `Delivered`
            // transition would drop the claim before the item is removed, and a
            // concurrent recovery pass could then claim and send it again.
            let _ = ledger.mark_settled(&item.id, settled_at);
            RecoveryDeliveryOutcome::Delivered
        }
        crate::inbox::deliver::DeliverOutcome::SessionNotFound => {
            let _ = ledger.mark_settled(&item.id, settled_at);
            RecoveryDeliveryOutcome::SettledWithoutDelivery
        }
        crate::inbox::deliver::DeliverOutcome::Rejected { reason }
            if is_permanent_delivery_rejection(&reason) =>
        {
            let _ = ledger.mark_settled(&item.id, settled_at);
            ulog_info!(
                "[network-resume] recovery {} permanently rejected ({}); settling ledger item",
                item.id,
                reason
            );
            RecoveryDeliveryOutcome::SettledWithoutDelivery
        }
        other => {
            let _ = ledger.release_resume_claim(&item.id, settled_at);
            ulog_warn!(
                "[network-resume] recovery delivery failed for {}: {:?}; retaining in ledger",
                item.id,
                other
            );
            RecoveryDeliveryOutcome::RetryLater
        }
    }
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
        reply_to_request_message_id: None,
        from_session_id: None,
        source_kind: crate::inbox::types::InboxSourceKind::InternalSession,
        from_label: "AgenTeam".to_string(),
        to_session_id: session_id.to_string(),
        text: String::new(),
        attachments: None,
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

const MAX_RECONCILE_STALE_PAGES: usize = 64;

#[derive(Debug, Default, PartialEq, Eq)]
struct ReconcileStaleSummary {
    pages: usize,
    reconciled_count: usize,
    stopped_by_page_cap: bool,
}

/// Paginate `POST /sessions/reconcile-stale` across `truncated / nextCursor`
/// pages (ISS-022 R-15) with strict monotonicity and page-cap safety.
async fn reconcile_stale_pages_with<F, Fut>(
    mut fetch_page: F,
) -> Result<ReconcileStaleSummary, String>
where
    F: FnMut(usize) -> Fut,
    Fut: std::future::Future<Output = Result<serde_json::Value, String>>,
{
    let mut cursor: usize = 0;
    let mut summary = ReconcileStaleSummary::default();
    for _ in 0..MAX_RECONCILE_STALE_PAGES {
        let body = fetch_page(cursor).await?;
        summary.pages += 1;
        summary.reconciled_count += body
            .get("reconciledSessionIds")
            .and_then(|v| v.as_array())
            .map(|arr| arr.len())
            .unwrap_or(0);
        let truncated = body
            .get("truncated")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        let next_cursor = body
            .get("nextCursor")
            .and_then(serde_json::Value::as_u64)
            .map(|n| n as usize);
        match (truncated, next_cursor) {
            (true, Some(next)) if next > cursor => {
                cursor = next;
            }
            _ => return Ok(summary),
        }
    }
    summary.stopped_by_page_cap = true;
    Ok(summary)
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
    let result = reconcile_stale_pages_with(|cursor| {
        let client = client.clone();
        let url = url.clone();
        let exclude = exclude_session_ids.clone();
        async move {
            let resp = client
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
                .json(&serde_json::json!({
                    "excludeSessionIds": exclude,
                    "cursor": cursor,
                }))
                .send()
                .await
                .map_err(|e| format!("request failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("HTTP {}", resp.status()));
            }
            resp.json::<serde_json::Value>()
                .await
                .map_err(|e| format!("invalid JSON response: {e}"))
        }
    })
    .await;

    match result {
        Ok(summary) => {
            if summary.reconciled_count > 0 || summary.pages > 1 {
                ulog_info!(
                    "[network-resume] reconciled {} stale streaming/running transcript(s) across {} page(s) (capped={})",
                    summary.reconciled_count,
                    summary.pages,
                    summary.stopped_by_page_cap
                );
            }
        }
        Err(error) => {
            ulog_warn!(
                "[network-resume] stale transcript reconciliation failed: {}",
                error
            );
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UnparkRecoveryOutcome {
    Resumed,
    AbortedLocked,
    Parked,
    GaveUp,
}

/// Bounded egress/connectivity-gated recovery used after an unpark transition.
/// Each attempt re-reads the egress restriction; the probe and resume closure
/// run only while the restriction is Disabled/Matched. A failed probe backs off
/// and retries instead of permanently stranding durable work.
async fn run_unpark_recovery_with_backoff<R, P, PF, S, SF, K, Res, ResF>(
    delays_ms: &[u64],
    mut read_status: R,
    mut probe: P,
    mut sleep: S,
    mut is_parked: K,
    mut resume: Res,
) -> UnparkRecoveryOutcome
where
    R: FnMut() -> crate::egress_restriction::EgressRestrictionStatus,
    P: FnMut() -> PF,
    PF: std::future::Future<Output = bool>,
    S: FnMut(u64) -> SF,
    SF: std::future::Future<Output = ()>,
    K: FnMut() -> bool,
    Res: FnMut() -> ResF,
    ResF: std::future::Future<Output = ()>,
{
    let last_attempt = delays_ms.len();
    for attempt in 0..=last_attempt {
        if attempt > 0 {
            sleep(delays_ms[attempt - 1]).await;
        }
        if is_parked() {
            return UnparkRecoveryOutcome::Parked;
        }
        let status = read_status();
        if status.must_lock() {
            return UnparkRecoveryOutcome::AbortedLocked;
        }
        if !status.is_allowed() {
            if attempt == last_attempt {
                return UnparkRecoveryOutcome::GaveUp;
            }
            continue;
        }
        let reachable = probe().await;
        // Re-check after the probe so a concurrent lock transition wins.
        let latest = read_status();
        match desktop_resume_decision(&latest, reachable) {
            DesktopResumeDecision::ResumeNow => {
                resume().await;
                return UnparkRecoveryOutcome::Resumed;
            }
            DesktopResumeDecision::StopLocked => return UnparkRecoveryOutcome::AbortedLocked,
            DesktopResumeDecision::WaitForEgress
            | DesktopResumeDecision::BackoffUnreachable => {
                if attempt == last_attempt {
                    return UnparkRecoveryOutcome::GaveUp;
                }
            }
        }
    }
    UnparkRecoveryOutcome::GaveUp
}

/// Resume all active work items from the durable `work_ledger` after either a
/// full app restart or an in-process reversible egress unpark (ISS-021 P0-4).
///
/// Unlike legacy `take_at()`, items are marked `Resuming(attempt_no, continuation_id)`
/// and stay durable across back-to-back restarts until terminal settlement.
pub async fn resume_after_egress_recovery(app: AppHandle) {
    let outcome = run_unpark_recovery_with_backoff(
        DESKTOP_RESUME_BACKOFF_MS,
        crate::egress_restriction::cmd_get_egress_restriction,
        light_network_reachable_probe,
        |delay_ms| tokio::time::sleep(Duration::from_millis(delay_ms)),
        crate::egress_shell::is_business_parked,
        move || {
            let app = app.clone();
            async move {
                // Still goes through the process-wide single-flight lock in
                // resume_from_ledger_or_legacy before claiming any work item.
                resume_after_verified_egress_recovery(app).await;
            }
        },
    )
    .await;
    match outcome {
        UnparkRecoveryOutcome::Resumed => {}
        UnparkRecoveryOutcome::AbortedLocked => {
            ulog_info!(
                "[network-resume] egress locked during unpark recovery; leaving work-ledger items durable"
            );
        }
        UnparkRecoveryOutcome::Parked => {
            ulog_info!(
                "[network-resume] business parked during unpark recovery; leaving work-ledger items durable"
            );
        }
        UnparkRecoveryOutcome::GaveUp => {
            ulog_warn!(
                "[network-resume] unpark recovery gave up after backoff; keeping work-ledger items durable"
            );
        }
    }
}

/// Run only after the caller observed an allowed egress verdict and a
/// successful connectivity probe (or equivalent startup recovery policy).
async fn resume_after_verified_egress_recovery(app: AppHandle) {
    resume_from_ledger_or_legacy(app, false).await;
}

/// Consume pending work after the App came back in full mode. Runs after the
/// Task scheduler and Goal manager finished their own startup recovery.
pub async fn resume_after_restart(app: AppHandle) {
    resume_from_ledger_or_legacy(app, true).await;
}

fn resume_recovery_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

async fn resume_from_ledger_or_legacy(app: AppHandle, reconcile_stale: bool) {
    // Process-level single-flight: concurrent recovery triggers (egress unpark,
    // delayed network resume, startup) must never resume the same turn twice or
    // emit duplicate Outbox/Goal replies.
    let _single_flight = resume_recovery_lock().lock().await;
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
    let data_dir = crate::app_dirs::agenteam_data_dir();
    let committed_turns = collect_committed_turns_for_items(data_dir.as_deref(), &active_items);
    let superseded_desktop_turns =
        desktop_turns_superseded_by_queued_messages(&active_items);
    let mut resumed_session_ids = Vec::new();
    let mut channel_notifications: Vec<(String, String)> = Vec::new();

    for item in active_items {
        if superseded_desktop_turns.contains(&item.id) {
            if let Err(error) = ledger.mark_settled(&item.id, now_ms) {
                ulog_warn!(
                    "[network-resume] failed to settle superseded desktop turn {}: {}",
                    item.id,
                    error
                );
            }
            ulog_info!(
                "[network-resume] desktop turn {} superseded by recoverable queued request",
                item.id
            );
            continue;
        }
        let action = crate::work_ledger::decide_resume_action(&item, &committed_turns);
        let continuation_id = crate::work_ledger::WorkLedger::recovery_continuation_id();
        match action {
            crate::work_ledger::ResumeAction::SkipSettled => continue,
            crate::work_ledger::ResumeAction::WaitForUser => {
                // Preserve the session waiting on a permission/question answer;
                // never inject a model continuation turn on restart.
                ulog_info!(
                    "[network-resume] keeping {} in WaitingForUser state",
                    item.id
                );
                continue;
            }
            crate::work_ledger::ResumeAction::DeliverOutboxOnly => {
                // Result already committed — never re-run the model. Perform real
                // Outbox redelivery and only settle when delivery is confirmed or
                // the target session is permanently gone.
                let app_ref = &app;
                let sidecars_ref = &sidecars;
                let _ = deliver_outbox_with_sender(
                    ledger,
                    &item,
                    continuation_id,
                    now_ms,
                    |msg, ws| async move {
                        crate::inbox::deliver::deliver_existing_session_with_resume(
                            app_ref,
                            sidecars_ref,
                            msg,
                            ws,
                        )
                        .await
                    },
                )
                .await;
            }
            crate::work_ledger::ResumeAction::ResumeGoal => {
                {
                    let claimed = match ledger.claim_resume(&item.id, continuation_id, now_ms) {
                        Ok(Some(claimed)) => claimed,
                        Ok(None) => continue,
                        Err(error) => {
                            ulog_warn!(
                                "[network-resume] goal claim failed for {}: {}",
                                item.id,
                                error
                            );
                            continue;
                        }
                    };
                    let crate::work_ledger::WorkItemKind::GoalRun {
                        goal_id, control_revision, pause_cause,
                    } = &claimed.item else { continue };
                    match goals.resume_checked(goal_id, Some((pause_cause, *control_revision))).await {
                        Ok(_) => {
                            ulog_info!("[network-resume] goal {} resumed", goal_id);
                            let _ = ledger
                                .mark_settled(&item.id, chrono::Utc::now().timestamp_millis());
                        }
                        Err(error) if error.code() == "stale_revision" => {
                            let _ = ledger.mark_settled(&item.id, chrono::Utc::now().timestamp_millis());
                        }
                        Err(error) => {
                            let _ = ledger.release_resume_claim(
                                &item.id,
                                chrono::Utc::now().timestamp_millis(),
                            );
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
                    match ledger.claim_resume(&item.id, continuation_id, now_ms) {
                        Ok(Some(_)) => {}
                        Ok(None) => continue,
                        Err(error) => {
                            ulog_warn!(
                                "[network-resume] task claim failed for {}: {}",
                                item.id,
                                error
                            );
                            continue;
                        }
                    }
                    match scheduler.replay_egress_firing(task_id, replay_mode).await {
                        Ok(
                            crate::task_scheduler::EgressReplayOutcome::Executed
                            | crate::task_scheduler::EgressReplayOutcome::AlreadyCompleted,
                        ) => {
                            ulog_info!(
                                "[network-resume] task {} replay ({:?}) completed",
                                task_id,
                                replay_mode
                            );
                            let _ = ledger
                                .mark_settled(&item.id, chrono::Utc::now().timestamp_millis());
                        }
                        Ok(crate::task_scheduler::EgressReplayOutcome::PermanentlyUnreplayable) => {
                            ulog_info!(
                                "[network-resume] task {} replay ({:?}) is permanently unreplayable; settling ledger item",
                                task_id,
                                replay_mode
                            );
                            let _ = ledger
                                .mark_settled(&item.id, chrono::Utc::now().timestamp_millis());
                        }
                        Ok(crate::task_scheduler::EgressReplayOutcome::InProgress) => {
                            let _ = ledger.release_resume_claim(
                                &item.id,
                                chrono::Utc::now().timestamp_millis(),
                            );
                            ulog_info!(
                                "[network-resume] task {} replay ({:?}) is still in progress; retaining ledger item",
                                task_id,
                                replay_mode
                            );
                        }
                        Err(error) => {
                            let _ = ledger.release_resume_claim(
                                &item.id,
                                chrono::Utc::now().timestamp_millis(),
                            );
                            ulog_warn!(
                                "[network-resume] task {} not run again: {}",
                                task_id,
                                error
                            );
                        }
                    }
                }
            }
            crate::work_ledger::ResumeAction::ResumeModel
            | crate::work_ledger::ResumeAction::ResumeQueuedMessage => {
                let Some((msg, workspace)) = recovery_message_for_item(&item) else {
                    ulog_warn!(
                        "[network-resume] no recoverable payload for {}, retaining",
                        item.id
                    );
                    continue;
                };
                let app_ref = &app;
                let sidecars_ref = &sidecars;
                let is_queued = matches!(
                    action,
                    crate::work_ledger::ResumeAction::ResumeQueuedMessage
                );
                let outcome = deliver_claimed_recovery_message(
                    ledger,
                    &item,
                    continuation_id,
                    msg,
                    workspace,
                    now_ms,
                    |msg, ws| async move {
                        crate::inbox::deliver::deliver_existing_session_with_resume(
                            app_ref,
                            sidecars_ref,
                            msg,
                            ws,
                        )
                        .await
                    },
                )
                .await;
                let delivered = outcome == RecoveryDeliveryOutcome::Delivered;
                if delivered {
                    if let Some(session_id) = recovery_item_session_id(&item) {
                        resumed_session_ids.push(session_id.to_string());
                    }
                }
                ulog_info!(
                    "[network-resume] {} {} recovery outcome={:?} delivered={}",
                    if is_queued { "queued message" } else { "session" },
                    item.id,
                    outcome,
                    delivered
                );
            }
            crate::work_ledger::ResumeAction::NotifyChannelOnly => {
                match ledger.claim_resume(&item.id, continuation_id, now_ms) {
                    Ok(Some(_)) => {}
                    Ok(None) => continue,
                    Err(error) => {
                        ulog_warn!(
                            "[network-resume] channel notify claim failed for {}: {}",
                            item.id,
                            error
                        );
                        continue;
                    }
                }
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
            tasks: BTreeMap::from([(
                "t1".into(),
                crate::task_scheduler::EgressReplay::RunNow {
                    firing_id: "firing-t1-1".into(),
                },
            )]),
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

    #[test]
    fn committed_turn_ids_for_session_reads_v2_transcript_and_skips_model_rerun() {
        use sha2::{Digest, Sha256};

        let dir = tempfile::tempdir().unwrap();
        let v2_dir = dir.path().join("sessions-v2");
        std::fs::create_dir_all(&v2_dir).unwrap();
        let session_id = "sess-v2-replay-check";
        let header = serde_json::json!({
            "kind": "session-transcript",
            "version": 2,
            "sessionId": session_id,
            "generation": "gen-1",
            "baseRevision": 0,
            "baseline": false
        });
        let batch = serde_json::json!({
            "id": "b-1",
            "mode": "delta",
            "fromRevision": 1,
            "revision": 2,
            "operations": [
                {
                    "kind": "turn-update",
                    "turn": {
                        "id": "turn-done-1",
                        "rootUserMessageId": "u-1",
                        "startedAt": "2026-12-14T10:00:00Z",
                        "status": "complete"
                    }
                },
                {
                    "kind": "turn-update",
                    "turn": {
                        "id": "turn-open-2",
                        "rootUserMessageId": "u-2",
                        "startedAt": "2026-12-14T10:01:00Z",
                        "status": "running"
                    }
                }
            ]
        });
        let batch_body = serde_json::to_string(&batch).unwrap();
        let checksum = format!("{:x}", Sha256::digest(batch_body.as_bytes()));
        let content = format!(
            "{}\n{{\"batch\":{},\"checksum\":\"{}\"}}\n",
            serde_json::to_string(&header).unwrap(),
            batch_body,
            checksum
        );
        std::fs::write(v2_dir.join(format!("{session_id}.jsonl")), content).unwrap();

        let committed = committed_turn_ids_for_session(dir.path(), session_id);
        assert!(committed.contains("turn-done-1"));
        assert!(!committed.contains("turn-open-2"));

        let done_item = crate::work_ledger::WorkLedgerItem {
            id: format!("session:{session_id}:done"),
            origin: crate::work_ledger::WorkOrigin::Desktop,
            item: crate::work_ledger::WorkItemKind::DesktopTurn {
                session_id: session_id.to_string(),
                workspace: "/ws".to_string(),
                turn_id: Some("turn-done-1".to_string()),
                boot_id: None,
                sidecar_generation: None,
            },
            state: crate::work_ledger::WorkItemState::Running,
            created_at_ms: 1_000,
            updated_at_ms: 1_000,
        };
        assert_eq!(
            crate::work_ledger::decide_resume_action(&done_item, &committed),
            crate::work_ledger::ResumeAction::DeliverOutboxOnly
        );

        let open_item = crate::work_ledger::WorkLedgerItem {
            id: format!("session:{session_id}:open"),
            origin: crate::work_ledger::WorkOrigin::Desktop,
            item: crate::work_ledger::WorkItemKind::DesktopTurn {
                session_id: session_id.to_string(),
                workspace: "/ws".to_string(),
                turn_id: Some("turn-open-2".to_string()),
                boot_id: None,
                sidecar_generation: None,
            },
            state: crate::work_ledger::WorkItemState::Running,
            created_at_ms: 1_000,
            updated_at_ms: 1_000,
        };
        assert_eq!(
            crate::work_ledger::decide_resume_action(&open_item, &committed),
            crate::work_ledger::ResumeAction::ResumeModel
        );
    }

    fn committed_outbox_item() -> crate::work_ledger::WorkLedgerItem {
        crate::work_ledger::WorkLedgerItem {
            id: "outbox:req-1:rep-1".to_string(),
            origin: crate::work_ledger::WorkOrigin::SessionInbox,
            item: crate::work_ledger::WorkItemKind::InboxOutbox {
                from_session_id: "worker-1".to_string(),
                to_session_id: "caller-1".to_string(),
                original_message_id: "req-1".to_string(),
                turn_id: Some("turn-99".to_string()),
                reply_text: Some("final report".to_string()),
                from_label: Some("Worker".to_string()),
                workspace: Some("/ws".to_string()),
                session_event_json: None,
            },
            state: crate::work_ledger::WorkItemState::ResultCommitted {
                turn_id: Some("turn-99".to_string()),
            },
            created_at_ms: 2_000,
            updated_at_ms: 2_000,
        }
    }

    #[tokio::test]
    async fn delivered_outbox_after_restart_settles_without_resending() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ledger");
        let item = committed_outbox_item();
        {
            let ledger = crate::work_ledger::WorkLedger::open(path.clone()).unwrap();
            ledger.record_item(item.clone()).unwrap();
            assert!(ledger.mark_delivered(&item.id, 3_000).unwrap());
        }
        let ledger = crate::work_ledger::WorkLedger::open(path).unwrap();
        let active = ledger.list_active(4_000);
        assert_eq!(active.len(), 1);
        assert_eq!(
            crate::work_ledger::decide_resume_action(&active[0], &BTreeSet::new()),
            crate::work_ledger::ResumeAction::DeliverOutboxOnly
        );
        // Replay both the durable entry and a stale snapshot after removal.
        for snapshot in [&active[0], &item] {
            let done = deliver_outbox_with_sender(
                &ledger,
                snapshot,
                crate::work_ledger::WorkLedger::recovery_continuation_id(),
                4_000,
                |_, _| async { panic!("already delivered reply must not be sent again") },
            )
            .await;
            assert!(done);
            assert!(ledger.get(&item.id).is_none());
        }
    }

    #[tokio::test]
    async fn deliver_outbox_only_retains_on_failure_and_settles_on_delivered() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = crate::work_ledger::WorkLedger::open(dir.path().join("ledger")).unwrap();
        let outbox_item = committed_outbox_item();
        ledger.record_item(outbox_item.clone()).unwrap();

        // 1. Transient failure must retain the outbox item in ledger (never silent settle).
        let ok1 = deliver_outbox_with_sender(
            &ledger,
            &outbox_item,
            "cont-1".to_string(),
            2_100,
            |msg, _ws| async move {
                assert_eq!(msg.to_session_id, "caller-1");
                assert_eq!(msg.text, "final report");
                assert_eq!(msg.in_reply_to.as_deref(), Some("req-1"));
                crate::inbox::deliver::DeliverOutcome::DeliveryFailed {
                    reason: "sidecar temporarily busy".to_string(),
                    ambiguous: false,
                }
            },
        )
        .await;
        assert!(!ok1);
        let retained = ledger
            .get("outbox:req-1:rep-1")
            .expect("failed outbox redelivery must stay durable");
        assert!(matches!(
            retained.state,
            crate::work_ledger::WorkItemState::Resuming { attempt_no: 1, .. }
        ));

        // 2. Confirmed delivery marks Delivered -> Settled and removes from active list.
        let ok2 = deliver_outbox_with_sender(
            &ledger,
            &retained,
            "cont-2".to_string(),
            2_200,
            |msg, _ws| async move {
                crate::inbox::deliver::DeliverOutcome::Delivered {
                    message_id: msg.message_id,
                }
            },
        )
        .await;
        assert!(ok2);
        assert!(ledger.get("outbox:req-1:rep-1").is_none());
    }

    #[test]
    fn desktop_network_interrupted_writes_work_ledger_for_host_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let ledger_dir = dir.path().join("ledger");
        {
            let ledger = crate::work_ledger::WorkLedger::open(ledger_dir.clone()).unwrap();
            record_desktop_network_interrupted(
                &ledger,
                "sess-desktop-net",
                "/ws/project",
                Some("turn-net-7".to_string()),
                5_000,
            )
            .unwrap();
        }
        // Simulate process restart and verify host coordinator sees the item.
        let reopened = crate::work_ledger::WorkLedger::open(ledger_dir).unwrap();
        let item = reopened
            .get("session:sess-desktop-net")
            .expect("desktop network interruption must survive restart");
        assert_eq!(item.origin, crate::work_ledger::WorkOrigin::Desktop);
        assert_eq!(item.turn_id(), Some("turn-net-7"));
        assert_eq!(
            crate::work_ledger::decide_resume_action(&item, &BTreeSet::new()),
            crate::work_ledger::ResumeAction::ResumeModel
        );
    }

    #[test]
    fn delayed_resume_requires_allowed_egress_and_successful_connectivity_probe() {
        use crate::egress_restriction::CheckState;
        assert!(desktop_resume_can_inject(CheckState::Matched, true));
        assert!(desktop_resume_can_inject(CheckState::Disabled, true));
        assert!(!desktop_resume_can_inject(CheckState::Matched, false));
        assert!(!desktop_resume_can_inject(CheckState::Disabled, false));
        assert!(!desktop_resume_can_inject(CheckState::Checking, true));
        assert!(!desktop_resume_can_inject(CheckState::Suspect, true));
        assert!(!desktop_resume_can_inject(CheckState::Mismatch, true));
        assert!(!desktop_resume_can_inject(CheckState::Unavailable, true));
    }

    #[test]
    fn egress_pause_resume_waits_until_egress_is_matched_and_connectivity_passes() {
        use crate::egress_restriction::{CheckState, EgressRestrictionStatus};

        let status = |state: CheckState| EgressRestrictionStatus {
            enabled: true,
            expected_ip: "203.0.113.10".to_string(),
            observed_ip: Some("198.51.100.7".to_string()),
            state,
            admission_epoch: 1,
            lock_epoch: 1,
            policy_epoch: 1,
        };

        // A verification pause records durable desktop work for the host
        // coordinator; it must never inject a resume turn while the egress is
        // locked, unverified, or connectivity is down.
        let dir = tempfile::tempdir().unwrap();
        let ledger = crate::work_ledger::WorkLedger::open(dir.path().join("ledger")).unwrap();
        record_desktop_network_interrupted(
            &ledger,
            "sess-egress-pause",
            "/ws/egress",
            Some("turn-egress-1".to_string()),
            9_000,
        )
        .unwrap();
        let item = ledger.get("session:sess-egress-pause").unwrap();
        assert_eq!(
            crate::work_ledger::decide_resume_action(&item, &BTreeSet::new()),
            crate::work_ledger::ResumeAction::ResumeModel
        );

        for state in [
            CheckState::Mismatch,
            CheckState::Unavailable,
            CheckState::Checking,
            CheckState::Suspect,
        ] {
            for reachable in [false, true] {
                assert_ne!(
                    desktop_resume_decision(&status(state), reachable),
                    DesktopResumeDecision::ResumeNow,
                    "must not resume in {:?} (reachable={})",
                    state,
                    reachable
                );
            }
        }
        assert_eq!(
            desktop_resume_decision(&status(CheckState::Mismatch), true),
            DesktopResumeDecision::StopLocked
        );
        assert_eq!(
            desktop_resume_decision(&status(CheckState::Unavailable), true),
            DesktopResumeDecision::StopLocked
        );
        assert_eq!(
            desktop_resume_decision(&status(CheckState::Checking), true),
            DesktopResumeDecision::WaitForEgress
        );
        assert_eq!(
            desktop_resume_decision(&status(CheckState::Suspect), true),
            DesktopResumeDecision::WaitForEgress
        );

        // Once the host reports Matched (or restriction is Disabled), the
        // resume still requires a successful connectivity probe.
        let matched = status(CheckState::Matched);
        assert_eq!(
            desktop_resume_decision(&matched, false),
            DesktopResumeDecision::BackoffUnreachable
        );
        assert_eq!(
            desktop_resume_decision(&matched, true),
            DesktopResumeDecision::ResumeNow
        );
        assert_eq!(
            desktop_resume_decision(&status(CheckState::Disabled), true),
            DesktopResumeDecision::ResumeNow
        );
        // The durable item is still queued until the authorized recovery
        // coordinator consumes it.
        assert!(!ledger.get("session:sess-egress-pause").unwrap().state.is_settled());
    }

    #[tokio::test]
    async fn hard_crash_before_inbox_ack_redelivers_original_inbox_payload() {
        let dir = tempfile::tempdir().unwrap();
        let ledger_dir = dir.path().join("ledger");
        let original = crate::inbox::types::PendingInboxMessage::new_request(
            "worker-9".to_string(),
            "Worker 9".to_string(),
            "boss-1".to_string(),
            "please generate the report".to_string(),
            true,
        );
        let original_json = serde_json::to_string(&original).unwrap();
        let expected_id = original.message_id.clone();
        {
            let ledger = crate::work_ledger::WorkLedger::open(ledger_dir.clone()).unwrap();
            ledger
                .record_item(crate::work_ledger::WorkLedgerItem {
                    id: format!("inbox:{expected_id}"),
                    origin: crate::work_ledger::WorkOrigin::SessionInbox,
                    item: crate::work_ledger::WorkItemKind::SessionInbox {
                        session_id: "boss-1".to_string(),
                        workspace: "/ws".to_string(),
                        event_id: expected_id.clone(),
                        turn_id: None,
                        payload_json: Some(original_json),
                        boot_id: None,
                        sidecar_generation: None,
                    },
                    state: crate::work_ledger::WorkItemState::Received,
                    created_at_ms: 1_000,
                    updated_at_ms: 1_000,
                })
                .unwrap();
            // Simulate hard crash before dispatch/ACK: drop without settling.
        }
        let reopened = crate::work_ledger::WorkLedger::open(ledger_dir).unwrap();
        let item = reopened
            .get(&format!("inbox:{expected_id}"))
            .unwrap();
        assert_eq!(
            crate::work_ledger::decide_resume_action(&item, &BTreeSet::new()),
            crate::work_ledger::ResumeAction::ResumeModel
        );
        let (recovered, ws) = recovery_message_for_item(&item).expect("must rebuild original");
        assert_eq!(recovered.message_id, expected_id);
        assert_eq!(recovered.to_session_id, "boss-1");
        assert_eq!(recovered.text, "please generate the report");
        assert_eq!(recovered.from_session_id.as_deref(), Some("worker-9"));
        assert_eq!(ws, Some(PathBuf::from("/ws")));

        let expected_id_for_delivery = expected_id.clone();
        let outcome = deliver_claimed_recovery_message(
            &reopened,
            &item,
            crate::work_ledger::WorkLedger::recovery_continuation_id(),
            recovered,
            ws,
            2_000,
            |msg, _ws| async move {
                assert_eq!(msg.message_id, expected_id_for_delivery);
                assert_eq!(msg.text, "please generate the report");
                crate::inbox::deliver::DeliverOutcome::Delivered {
                    message_id: msg.message_id,
                }
            },
        )
        .await;
        assert_eq!(outcome, RecoveryDeliveryOutcome::Delivered);
        assert!(reopened
            .get(&format!("inbox:{expected_id}"))
            .is_none());
    }

    #[tokio::test]
    async fn hard_crash_after_queued_accept_redelivers_original_queued_payload() {
        let dir = tempfile::tempdir().unwrap();
        let ledger_dir = dir.path().join("ledger");
        {
            let ledger = crate::work_ledger::WorkLedger::open(ledger_dir.clone()).unwrap();
            ledger
                .reconcile_queued_messages(
                    "sess-q",
                    "/ws-q",
                    &[crate::work_ledger::QueuedMessageSnapshot {
                        queue_id: "q-42".into(),
                        runtime_queue: "builtin".into(),
                        preview: "second queued question".into(),
                        payload_json: Some(
                            serde_json::json!({"text": "second queued question"}).to_string(),
                        ),
                    }],
                    1_000,
                )
                .unwrap();
        }
        let reopened = crate::work_ledger::WorkLedger::open(ledger_dir).unwrap();
        let item = reopened.get("queue:sess-q:q-42").unwrap();
        assert_eq!(
            crate::work_ledger::decide_resume_action(&item, &BTreeSet::new()),
            crate::work_ledger::ResumeAction::ResumeQueuedMessage
        );
        let (recovered, ws) = recovery_message_for_item(&item).expect("queued payload");
        assert_eq!(recovered.text, "second queued question");
        assert_eq!(recovered.to_session_id, "sess-q");
        assert_eq!(
            recovered.session_event.as_ref().and_then(|v| v["type"].as_str()),
            Some("queued.message")
        );
        assert_eq!(ws, Some(PathBuf::from("/ws-q")));

        let outcome = deliver_claimed_recovery_message(
            &reopened,
            &item,
            crate::work_ledger::WorkLedger::recovery_continuation_id(),
            recovered,
            ws,
            2_000,
            |msg, _ws| async move {
                assert_eq!(msg.text, "second queued question");
                crate::inbox::deliver::DeliverOutcome::Delivered {
                    message_id: msg.message_id,
                }
            },
        )
        .await;
        assert_eq!(outcome, RecoveryDeliveryOutcome::Delivered);
        assert!(reopened.get("queue:sess-q:q-42").is_none());
    }

    #[test]
    fn queued_payload_recovery_restores_attachment_only_messages() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = crate::work_ledger::WorkLedger::open(dir.path().join("ledger")).unwrap();
        let payload = serde_json::json!({
            "text": "",
            "attachments": [{
                "id": "att-1",
                "name": "diagram.png",
                "mimeType": "image/png",
                "sizeBytes": 2048,
                "relativePath": "attachments/diagram.png",
                "isImage": true
            }]
        });
        ledger
            .reconcile_queued_messages(
                "sess-att",
                "/ws-att",
                &[crate::work_ledger::QueuedMessageSnapshot {
                    queue_id: "q-att".into(),
                    runtime_queue: "builtin".into(),
                    preview: "diagram.png".into(),
                    payload_json: Some(payload.to_string()),
                }],
                1_000,
            )
            .unwrap();
        let item = ledger.get("queue:sess-att:q-att").unwrap();
        let (recovered, ws) = recovery_message_for_item(&item).expect("attachment payload");
        assert_eq!(recovered.text, "");
        assert_eq!(recovered.to_session_id, "sess-att");
        assert_eq!(ws, Some(PathBuf::from("/ws-att")));
        assert_eq!(
            recovered
                .session_event
                .as_ref()
                .and_then(|v| v.get("queueId"))
                .and_then(|v| v.as_str()),
            Some("q-att"),
            "queued recovery event must carry the original durable queue id"
        );
        let attachments = recovered.attachments.expect("recovered attachments");
        assert_eq!(attachments.len(), 1);
        assert_eq!(attachments[0].id, "att-1");
        assert_eq!(attachments[0].name, "diagram.png");
        assert_eq!(attachments[0].mime_type.as_deref(), Some("image/png"));
        assert_eq!(attachments[0].size_bytes, Some(2048));
        assert_eq!(
            attachments[0].relative_path.as_deref(),
            Some("attachments/diagram.png")
        );
        assert_eq!(attachments[0].is_image, Some(true));
        assert_eq!(
            recovered.session_event.as_ref().and_then(|v| v["type"].as_str()),
            Some("queued.message")
        );
    }

    #[test]
    fn queued_payload_recovery_supersedes_matching_desktop_turn_placeholder() {
        use crate::work_ledger::{
            QueuedMessageSnapshot, WorkItemKind, WorkItemState, WorkLedger, WorkLedgerItem,
            WorkOrigin,
        };

        let dir = tempfile::tempdir().unwrap();
        let ledger = WorkLedger::open(dir.path().join("ledger")).unwrap();
        record_desktop_network_interrupted(
            &ledger,
            "sess-q",
            "/ws-q",
            Some("q-42".to_string()),
            1_000,
        )
        .unwrap();
        ledger
            .reconcile_queued_messages(
                "sess-q",
                "/ws-q",
                &[QueuedMessageSnapshot {
                    queue_id: "q-42".into(),
                    runtime_queue: "external".into(),
                    preview: "original request with attachment".into(),
                    payload_json: Some(
                        serde_json::json!({
                            "text": "original request with attachment",
                            "attachments": [{
                                "id": "att-1",
                                "name": "diagram.png",
                                "mimeType": "image/png",
                                "sizeBytes": 2048,
                                "relativePath": "sess-q/att-diagram.png",
                                "isImage": true
                            }]
                        })
                        .to_string(),
                    ),
                }],
                1_100,
            )
            .unwrap();
        ledger
            .record_item(WorkLedgerItem {
                id: "session:sess-other".into(),
                origin: WorkOrigin::Desktop,
                item: WorkItemKind::DesktopTurn {
                    session_id: "sess-other".into(),
                    workspace: "/ws-other".into(),
                    turn_id: Some("turn-other".into()),
                    boot_id: None,
                    sidecar_generation: None,
                },
                state: WorkItemState::Queued,
                created_at_ms: 1_000,
                updated_at_ms: 1_000,
            })
            .unwrap();

        let active = ledger.list_active(2_000);
        let superseded = desktop_turns_superseded_by_queued_messages(&active);
        assert!(superseded.contains("session:sess-q"));
        assert!(!superseded.contains("session:sess-other"));

        let queue_item = active
            .iter()
            .find(|item| item.id == "queue:sess-q:q-42")
            .expect("queued payload item");
        let (recovered, _ws) = recovery_message_for_item(queue_item).expect("queued payload");
        assert_eq!(recovered.text, "original request with attachment");
        assert_eq!(
            recovered
                .session_event
                .as_ref()
                .and_then(|v| v.get("queueId"))
                .and_then(|v| v.as_str()),
            Some("q-42")
        );
        let attachments = recovered.attachments.expect("recovered attachments");
        assert_eq!(attachments.len(), 1);
        assert_eq!(attachments[0].name, "diagram.png");
        assert_eq!(
            attachments[0].relative_path.as_deref(),
            Some("sess-q/att-diagram.png")
        );
    }

    #[test]
    fn delayed_resume_keeps_waiting_while_only_queued_work_remains_for_session() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = crate::work_ledger::WorkLedger::open(dir.path().join("ledger")).unwrap();
        assert!(!session_has_recoverable_ledger_work(&ledger, "sess-q", 2_000));

        ledger
            .reconcile_queued_messages(
                "sess-q",
                "/ws-q",
                &[crate::work_ledger::QueuedMessageSnapshot {
                    queue_id: "q-42".into(),
                    runtime_queue: "external".into(),
                    preview: "original".into(),
                    payload_json: Some(serde_json::json!({"text": "original"}).to_string()),
                }],
                1_000,
            )
            .unwrap();
        assert!(session_has_recoverable_ledger_work(&ledger, "sess-q", 2_000));
        assert!(!session_has_recoverable_ledger_work(&ledger, "sess-other", 2_000));

        ledger
            .reconcile_queued_messages("sess-q", "/ws-q", &[], 2_500)
            .unwrap();
        assert!(!session_has_recoverable_ledger_work(&ledger, "sess-q", 3_000));
    }

    #[tokio::test]
    async fn unpark_recovery_retries_probe_with_backoff_then_resumes() {
        use crate::egress_restriction::{CheckState, EgressRestrictionStatus};
        use std::sync::atomic::{AtomicUsize, Ordering};

        let status = || EgressRestrictionStatus {
            enabled: true,
            expected_ip: "203.0.113.10".to_string(),
            observed_ip: Some("203.0.113.10".to_string()),
            state: CheckState::Matched,
            admission_epoch: 1,
            lock_epoch: 1,
            policy_epoch: 1,
        };
        let delays = [5_000u64, 10_000u64];
        let probe_calls = AtomicUsize::new(0);
        let resume_calls = AtomicUsize::new(0);
        let sleeps = std::sync::Arc::new(std::sync::Mutex::new(Vec::<u64>::new()));
        let sleeps_recorded = std::sync::Arc::clone(&sleeps);
        let outcome = run_unpark_recovery_with_backoff(
            &delays,
            &status,
            || async {
                probe_calls.fetch_add(1, Ordering::SeqCst) > 0
            },
            move |delay_ms| {
                let sleeps_recorded = std::sync::Arc::clone(&sleeps_recorded);
                async move {
                    sleeps_recorded.lock().unwrap().push(delay_ms);
                }
            },
            || false,
            || async {
                resume_calls.fetch_add(1, Ordering::SeqCst);
            },
        )
        .await;
        assert_eq!(outcome, UnparkRecoveryOutcome::Resumed);
        assert_eq!(probe_calls.load(Ordering::SeqCst), 2);
        assert_eq!(resume_calls.load(Ordering::SeqCst), 1);
        assert_eq!(*sleeps.lock().unwrap(), vec![5_000]);
    }

    #[tokio::test]
    async fn unpark_recovery_aborts_when_egress_locks_during_backoff() {
        use crate::egress_restriction::{CheckState, EgressRestrictionStatus};
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let locked = AtomicBool::new(false);
        let status = || EgressRestrictionStatus {
            enabled: true,
            expected_ip: "203.0.113.10".to_string(),
            observed_ip: Some("198.51.100.7".to_string()),
            state: if locked.load(Ordering::SeqCst) {
                CheckState::Mismatch
            } else {
                CheckState::Matched
            },
            admission_epoch: 1,
            lock_epoch: 1,
            policy_epoch: 1,
        };
        let probe_calls = AtomicUsize::new(0);
        let resume_calls = AtomicUsize::new(0);
        let sleep_calls = AtomicUsize::new(0);
        let outcome = run_unpark_recovery_with_backoff(
            &[5_000u64, 10_000u64, 15_000u64],
            &status,
            || async {
                probe_calls.fetch_add(1, Ordering::SeqCst);
                false
            },
            |_delay_ms| async {
                sleep_calls.fetch_add(1, Ordering::SeqCst);
                locked.store(true, Ordering::SeqCst);
            },
            || false,
            || async {
                resume_calls.fetch_add(1, Ordering::SeqCst);
            },
        )
        .await;
        assert_eq!(outcome, UnparkRecoveryOutcome::AbortedLocked);
        assert_eq!(probe_calls.load(Ordering::SeqCst), 1);
        assert_eq!(sleep_calls.load(Ordering::SeqCst), 1);
        assert_eq!(resume_calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn concurrent_outbox_recovery_claims_send_only_once_and_carry_idempotency_key() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = std::sync::Arc::new(
            crate::work_ledger::WorkLedger::open(dir.path().join("ledger")).unwrap(),
        );
        let outbox = crate::work_ledger::WorkLedgerItem {
            id: "outbox:req-9:rep-2".into(),
            origin: crate::work_ledger::WorkOrigin::SessionInbox,
            item: crate::work_ledger::WorkItemKind::InboxOutbox {
                from_session_id: "w".into(),
                to_session_id: "c".into(),
                original_message_id: "req-9".into(),
                turn_id: Some("turn-9".into()),
                reply_text: Some("done".into()),
                from_label: Some("Worker".into()),
                workspace: Some("/ws".into()),
                session_event_json: None,
            },
            state: crate::work_ledger::WorkItemState::ResultCommitted {
                turn_id: Some("turn-9".into()),
            },
            created_at_ms: 1_000,
            updated_at_ms: 1_000,
        };
        ledger.record_item(outbox.clone()).unwrap();
        let (first, _) = build_outbox_reply_message(&outbox).unwrap();
        let (second, _) = build_outbox_reply_message(&outbox).unwrap();
        assert_eq!(first.message_id, second.message_id);
        assert_eq!(
            first.message_id,
            stable_outbox_message_id("outbox:req-9:rep-2")
        );

        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let sent_total = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let mut handles = Vec::new();
        for _ in 0..2 {
            let ledger = ledger.clone();
            let item = outbox.clone();
            let barrier = barrier.clone();
            let sent_total = sent_total.clone();
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap();
                rt.block_on(async move {
                    deliver_outbox_with_sender(
                        &ledger,
                        &item,
                        crate::work_ledger::WorkLedger::recovery_continuation_id(),
                        2_000,
                        |msg, _ws| {
                            let sent_total = sent_total.clone();
                            async move {
                                sent_total.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                                assert_eq!(
                                    msg.message_id,
                                    stable_outbox_message_id("outbox:req-9:rep-2")
                                );
                                crate::inbox::deliver::DeliverOutcome::Delivered {
                                    message_id: msg.message_id,
                                }
                            }
                        },
                    )
                    .await
                })
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }
        assert_eq!(
            sent_total.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "concurrent recovery must send the Outbox reply exactly once"
        );
        assert!(ledger.get("outbox:req-9:rep-2").is_none());
    }

    #[tokio::test]
    async fn reconcile_stale_paginates_truncated_pages_and_stops_safely_on_legacy_or_cap() {
        // 1. Multi-page truncated response with advancing nextCursor
        let mut seen_cursors = Vec::new();
        let summary = reconcile_stale_pages_with(|cursor| {
            seen_cursors.push(cursor);
            async move {
                match cursor {
                    0 => Ok(serde_json::json!({
                        "reconciledSessionIds": ["s1", "s2"],
                        "truncated": true,
                        "nextCursor": 64
                    })),
                    64 => Ok(serde_json::json!({
                        "reconciledSessionIds": ["s3"],
                        "truncated": false,
                        "nextCursor": null
                    })),
                    other => Err(format!("unexpected cursor {other}")),
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(seen_cursors, vec![0, 64]);
        assert_eq!(
            summary,
            ReconcileStaleSummary {
                pages: 2,
                reconciled_count: 3,
                stopped_by_page_cap: false,
            }
        );

        // 2. Legacy response with truncated=true but no nextCursor terminates safely after 1 page
        let legacy = reconcile_stale_pages_with(|cursor| async move {
            assert_eq!(cursor, 0);
            Ok(serde_json::json!({
                "reconciledSessionIds": ["legacy-1"],
                "truncated": true
            }))
        })
        .await
        .unwrap();
        assert_eq!(legacy.pages, 1);
        assert_eq!(legacy.reconciled_count, 1);
        assert!(!legacy.stopped_by_page_cap);

        // 3. Page cap prevents infinite loops even if server always returns truncated=true
        let capped = reconcile_stale_pages_with(|cursor| async move {
            Ok(serde_json::json!({
                "reconciledSessionIds": [],
                "truncated": true,
                "nextCursor": cursor + 64
            }))
        })
        .await
        .unwrap();
        assert_eq!(capped.pages, MAX_RECONCILE_STALE_PAGES);
        assert!(capped.stopped_by_page_cap);
    }

    #[tokio::test]
    async fn permanent_rejections_settle_zombie_items_while_transient_failures_stay_retained() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = crate::work_ledger::WorkLedger::open(dir.path().join("ledger")).unwrap();

        // 1. Outbox with permanent rejections settles immediately.
        for (idx, reason) in [
            "SESSION_ARCHIVED",
            "SOURCE_SESSION_ARCHIVED",
            "SESSION_DELETED",
            "SOURCE_SESSION_DELETED",
            "SESSION_OWNERSHIP_CHANGED",
        ]
        .iter()
        .enumerate()
        {
            let mut outbox = committed_outbox_item();
            outbox.id = format!("outbox:perm-{idx}");
            ledger.record_item(outbox.clone()).unwrap();
            let reason_owned = (*reason).to_string();
            let settled = deliver_outbox_with_sender(
                &ledger,
                &outbox,
                crate::work_ledger::WorkLedger::recovery_continuation_id(),
                2_000,
                |_msg, _ws| async move {
                    crate::inbox::deliver::DeliverOutcome::Rejected {
                        reason: reason_owned,
                    }
                },
            )
            .await;
            assert!(settled, "permanent rejection {reason} must settle outbox");
            assert!(ledger.get(&outbox.id).is_none());
        }

        // 2. Transient rejection (TARGET_GENERATION_CHANGED) stays retained.
        let mut transient_outbox = committed_outbox_item();
        transient_outbox.id = "outbox:transient-gen".to_string();
        ledger.record_item(transient_outbox.clone()).unwrap();
        let settled = deliver_outbox_with_sender(
            &ledger,
            &transient_outbox,
            crate::work_ledger::WorkLedger::recovery_continuation_id(),
            2_000,
            |_msg, _ws| async move {
                crate::inbox::deliver::DeliverOutcome::Rejected {
                    reason: "TARGET_GENERATION_CHANGED".to_string(),
                }
            },
        )
        .await;
        assert!(!settled);
        assert!(ledger.get(&transient_outbox.id).is_some());

        // 3. Recovery message: permanent rejection settles as SettledWithoutDelivery (not Delivered),
        //    already-settled item returns AlreadyClaimedOrSettled (never false-positive Delivered),
        //    and transient DeliveryFailed returns RetryLater and retains item.
        let perm_item = crate::work_ledger::WorkLedgerItem {
            id: "session:s-archived".to_string(),
            origin: crate::work_ledger::WorkOrigin::Desktop,
            item: crate::work_ledger::WorkItemKind::DesktopTurn {
                session_id: "s-archived".to_string(),
                workspace: "/ws".to_string(),
                turn_id: Some("t-1".to_string()),
                boot_id: Some("boot-old".to_string()),
                sidecar_generation: Some(1),
            },
            state: crate::work_ledger::WorkItemState::Running,
            created_at_ms: 1_000,
            updated_at_ms: 1_000,
        };
        ledger.record_item(perm_item.clone()).unwrap();
        let (msg, ws) = recovery_message_for_item(&perm_item).unwrap();
        let perm_outcome = deliver_claimed_recovery_message(
            &ledger,
            &perm_item,
            crate::work_ledger::WorkLedger::recovery_continuation_id(),
            msg,
            ws,
            2_000,
            |_msg, _ws| async move {
                crate::inbox::deliver::DeliverOutcome::Rejected {
                    reason: "SESSION_ARCHIVED".to_string(),
                }
            },
        )
        .await;
        assert_eq!(perm_outcome, RecoveryDeliveryOutcome::SettledWithoutDelivery);
        assert!(ledger.get(&perm_item.id).is_none());

        // Calling again after already settled must return AlreadyClaimedOrSettled, never Delivered.
        let (msg2, ws2) = recovery_message_for_item(&perm_item).unwrap();
        let already_outcome = deliver_claimed_recovery_message(
            &ledger,
            &perm_item,
            crate::work_ledger::WorkLedger::recovery_continuation_id(),
            msg2,
            ws2,
            2_100,
            |_msg, _ws| async move {
                panic!("sender must not run when item is already settled");
            },
        )
        .await;
        assert_eq!(
            already_outcome,
            RecoveryDeliveryOutcome::AlreadyClaimedOrSettled
        );

        // Transient DeliveryFailed retains item and returns RetryLater.
        let transient_item = crate::work_ledger::WorkLedgerItem {
            id: "session:s-retry".to_string(),
            origin: crate::work_ledger::WorkOrigin::Desktop,
            item: crate::work_ledger::WorkItemKind::DesktopTurn {
                session_id: "s-retry".to_string(),
                workspace: "/ws".to_string(),
                turn_id: Some("t-retry".to_string()),
                boot_id: Some("boot-old".to_string()),
                sidecar_generation: Some(1),
            },
            state: crate::work_ledger::WorkItemState::Running,
            created_at_ms: 1_000,
            updated_at_ms: 1_000,
        };
        ledger.record_item(transient_item.clone()).unwrap();
        let (msg3, ws3) = recovery_message_for_item(&transient_item).unwrap();
        let retry_outcome = deliver_claimed_recovery_message(
            &ledger,
            &transient_item,
            crate::work_ledger::WorkLedger::recovery_continuation_id(),
            msg3,
            ws3,
            2_200,
            |_msg, _ws| async move {
                crate::inbox::deliver::DeliverOutcome::DeliveryFailed {
                    reason: "sidecar busy".to_string(),
                    ambiguous: false,
                }
            },
        )
        .await;
        assert_eq!(retry_outcome, RecoveryDeliveryOutcome::RetryLater);
        assert!(ledger.get(&transient_item.id).is_some());

        // 4. Task replay error classification: permanent vs transient.
        assert!(crate::task_scheduler::is_permanent_egress_replay_error(
            "task not found: t-1"
        ));
        assert!(crate::task_scheduler::is_permanent_egress_replay_error(
            "task t-1 is done; run-now only supports running or stopped tasks"
        ));
        assert!(crate::task_scheduler::is_permanent_egress_replay_error(
            "task t-1 is blocked; run-now only supports running or stopped tasks"
        ));
        assert!(crate::task_scheduler::is_permanent_egress_replay_error(
            "task t-1 is archived; run-now only supports running or stopped tasks"
        ));
        assert!(crate::task_scheduler::is_permanent_egress_replay_error(
            "task t-1 does not execute in a Session"
        ));
        assert!(crate::task_scheduler::is_permanent_egress_replay_error(
            "task t-1 is deleted"
        ));
        assert!(!crate::task_scheduler::is_permanent_egress_replay_error(
            "task store not initialized"
        ));
        assert!(!crate::task_scheduler::is_permanent_egress_replay_error(
            "task t-1 is stopping or changing scheduler state; retry after it settles"
        ));
    }
}
