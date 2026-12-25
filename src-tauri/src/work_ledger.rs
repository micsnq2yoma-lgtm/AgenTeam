//! ISS-021 P0-4 (3A): Single-writer atomic file Active-Work Ledger.
//!
//! Persists all 6 active work item classes in `<app_data_dir>/work-ledger/`
//! using `snapshot.json` + append-only `fsync`'d `wal.jsonl`.
//!
//! Guarantees:
//! - Record-before-accept: items are appended to `wal.jsonl` and `sync_all`'d
//!   before callers treat work as accepted or retired.
//! - No destructive `take_at()` read-and-delete: recovery transitions an item to
//!   `Resuming { attempt_no, continuation_id }` and keeps it durable across
//!   back-to-back restarts until terminal settlement (`Settled`).
//! - Replay protection: items already in `ResultCommitted` (or whose `turn_id`
//!   is confirmed committed in V2 transcript) only deliver outbox replies and
//!   never re-run the model.
//! - Tail-corruption tolerance: truncated/partial trailing WAL lines after a
//!   hard crash are ignored safely during replay.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};

use crate::{ulog_error, ulog_info, ulog_warn};

const LEDGER_DIR_NAME: &str = "work-ledger";
const SNAPSHOT_FILE: &str = "snapshot.json";
const WAL_FILE: &str = "wal.jsonl";
const SNAPSHOT_VERSION: u32 = 1;
const WAL_COMPACT_THRESHOLD: usize = 128;
const MAX_ITEM_AGE_MS: i64 = 24 * 60 * 60 * 1000;

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkOrigin {
    Desktop,
    SessionInbox,
    Channel,
    Automation,
    PeerReview,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WorkItemKind {
    DesktopTurn {
        session_id: String,
        workspace: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        boot_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sidecar_generation: Option<u64>,
    },
    SessionInbox {
        session_id: String,
        workspace: String,
        event_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        payload_json: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        boot_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sidecar_generation: Option<u64>,
    },
    QueuedMessage {
        session_id: String,
        #[serde(default)]
        workspace: String,
        queue_id: String,
        runtime_queue: String,
        #[serde(default)]
        preview: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        payload_json: Option<String>,
    },
    TaskFiring {
        task_id: String,
        firing_id: String,
        replay_mode: crate::task_scheduler::EgressReplay,
    },
    GoalRun {
        goal_id: String,
        #[serde(default)]
        control_revision: u64,
        #[serde(default)]
        pause_cause: String,
    },
    InboxOutbox {
        from_session_id: String,
        to_session_id: String,
        original_message_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reply_text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from_label: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_event_json: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum WorkItemState {
    Received,
    Queued,
    Dispatched,
    Running,
    WaitingForUser,
    Resuming {
        attempt_no: u32,
        continuation_id: String,
    },
    ResultCommitted {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
    },
    Delivered,
    Settled,
}

impl WorkItemState {
    pub fn is_settled(&self) -> bool {
        matches!(self, Self::Settled)
    }

    pub fn attempt_no(&self) -> u32 {
        match self {
            Self::Resuming { attempt_no, .. } => *attempt_no,
            _ => 0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkLedgerItem {
    pub id: String,
    pub origin: WorkOrigin,
    pub item: WorkItemKind,
    pub state: WorkItemState,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

impl WorkLedgerItem {
    pub fn turn_id(&self) -> Option<&str> {
        if let WorkItemState::ResultCommitted { turn_id: Some(id) } = &self.state {
            return Some(id.as_str());
        }
        match &self.item {
            WorkItemKind::DesktopTurn { turn_id, .. }
            | WorkItemKind::SessionInbox { turn_id, .. }
            | WorkItemKind::InboxOutbox { turn_id, .. } => turn_id.as_deref(),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResumeAction {
    SkipSettled,
    WaitForUser,
    DeliverOutboxOnly,
    ResumeModel,
    ResumeQueuedMessage,
    ReplayTask,
    ResumeGoal,
    NotifyChannelOnly,
}

/// One queued message snapshot reported by a Node runtime queue.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueuedMessageSnapshot {
    pub queue_id: String,
    pub runtime_queue: String,
    pub preview: String,
    pub payload_json: Option<String>,
}

/// Decide the idempotent recovery action for a ledger item given the set of
/// `turn_id` values already confirmed committed in V2 transcripts.
pub fn decide_resume_action(
    item: &WorkLedgerItem,
    committed_turn_ids: &BTreeSet<String>,
) -> ResumeAction {
    if item.state.is_settled() {
        return ResumeAction::SkipSettled;
    }
    if matches!(item.origin, WorkOrigin::PeerReview) {
        return ResumeAction::WaitForUser;
    }
    if matches!(item.state, WorkItemState::WaitingForUser) {
        return ResumeAction::WaitForUser;
    }
    if matches!(
        item.state,
        WorkItemState::ResultCommitted { .. } | WorkItemState::Delivered
    ) {
        return ResumeAction::DeliverOutboxOnly;
    }
    if let Some(turn_id) = item.turn_id() {
        if committed_turn_ids.contains(turn_id) {
            return ResumeAction::DeliverOutboxOnly;
        }
    }
    if matches!(&item.item, WorkItemKind::QueuedMessage { .. }) {
        return ResumeAction::ResumeQueuedMessage;
    }
    match (&item.origin, &item.item) {
        (_, WorkItemKind::InboxOutbox { .. }) => ResumeAction::DeliverOutboxOnly,
        (_, WorkItemKind::TaskFiring { .. }) => ResumeAction::ReplayTask,
        (_, WorkItemKind::GoalRun { .. }) => ResumeAction::ResumeGoal,
        (WorkOrigin::Channel, _) => ResumeAction::NotifyChannelOnly,
        (WorkOrigin::PeerReview, _) => ResumeAction::WaitForUser,
        (WorkOrigin::Desktop | WorkOrigin::SessionInbox | WorkOrigin::Automation, _) => {
            ResumeAction::ResumeModel
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LedgerSnapshot {
    version: u32,
    items: BTreeMap<String, WorkLedgerItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum WalRecord {
    Upsert {
        item: WorkLedgerItem,
    },
    Transition {
        id: String,
        state: WorkItemState,
        updated_at_ms: i64,
    },
    Remove {
        id: String,
    },
}

struct LedgerInner {
    dir: PathBuf,
    items: BTreeMap<String, WorkLedgerItem>,
    wal_entries_since_compact: usize,
}

/// Single-writer atomic file work ledger.
pub struct WorkLedger {
    inner: Mutex<LedgerInner>,
}

impl WorkLedger {
    pub fn open(dir: PathBuf) -> Result<Self, String> {
        fs::create_dir_all(&dir).map_err(|e| format!("create work-ledger dir failed: {e}"))?;
        let mut items = load_snapshot(&dir.join(SNAPSHOT_FILE));
        let wal_count = replay_wal(&dir.join(WAL_FILE), &mut items);
        let ledger = Self {
            inner: Mutex::new(LedgerInner {
                dir,
                items,
                wal_entries_since_compact: wal_count,
            }),
        };
        if wal_count > 0 {
            let _ = ledger.compact();
        }
        Ok(ledger)
    }

    pub fn record_item(&self, item: WorkLedgerItem) -> Result<(), String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        append_wal_record(&guard.dir, &WalRecord::Upsert { item: item.clone() })?;
        guard.items.insert(item.id.clone(), item);
        guard.wal_entries_since_compact += 1;
        if guard.wal_entries_since_compact >= WAL_COMPACT_THRESHOLD {
            compact_locked(&mut guard)?;
        }
        Ok(())
    }

    pub fn transition(&self, id: &str, state: WorkItemState, now_ms: i64) -> Result<bool, String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(existing) = guard.items.get(id) else {
            return Ok(false);
        };
        if existing.state == state {
            return Ok(true);
        }
        append_wal_record(
            &guard.dir,
            &WalRecord::Transition {
                id: id.to_string(),
                state: state.clone(),
                updated_at_ms: now_ms,
            },
        )?;
        if let Some(entry) = guard.items.get_mut(id) {
            entry.state = state;
            entry.updated_at_ms = now_ms;
        }
        guard.wal_entries_since_compact += 1;
        if guard.wal_entries_since_compact >= WAL_COMPACT_THRESHOLD {
            compact_locked(&mut guard)?;
        }
        Ok(true)
    }

    /// Mark an active item as `Resuming(attempt_no + 1, continuation_id)` and
    /// fsync it to WAL without deleting the record (replaces destructive `take_at`).
    pub fn begin_resume(
        &self,
        id: &str,
        continuation_id: String,
        now_ms: i64,
    ) -> Result<Option<WorkLedgerItem>, String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(existing) = guard.items.get(id) else {
            return Ok(None);
        };
        if matches!(existing.state, WorkItemState::Delivered | WorkItemState::Settled) {
            return Ok(None);
        }
        let next_attempt = existing.state.attempt_no().saturating_add(1);
        let next_state = WorkItemState::Resuming {
            attempt_no: next_attempt,
            continuation_id,
        };
        append_wal_record(
            &guard.dir,
            &WalRecord::Transition {
                id: id.to_string(),
                state: next_state.clone(),
                updated_at_ms: now_ms,
            },
        )?;
        let updated = {
            let entry = guard.items.get_mut(id).expect("checked above");
            entry.state = next_state;
            entry.updated_at_ms = now_ms;
            entry.clone()
        };
        guard.wal_entries_since_compact += 1;
        Ok(Some(updated))
    }

    /// Process-scoped claim prefix. Claims held by the same live process are
    /// skipped; claims from a prior crashed process are taken over.
    pub fn current_process_claim_prefix() -> &'static str {
        static PREFIX: OnceLock<String> = OnceLock::new();
        PREFIX.get_or_init(|| {
            format!("proc-{}-{}", std::process::id(), uuid::Uuid::new_v4())
        })
    }

    pub fn recovery_continuation_id() -> String {
        format!(
            "{}:{}",
            Self::current_process_claim_prefix(),
            uuid::Uuid::new_v4()
        )
    }

    /// Claim an item for resume via atomic CAS transition to `Resuming`.
    /// Returns `None` when another live claim in this process already owns it,
    /// when delivery is confirmed, or when the item is settled or gone.
    pub fn claim_resume(
        &self,
        id: &str,
        continuation_id: String,
        now_ms: i64,
    ) -> Result<Option<WorkLedgerItem>, String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(existing) = guard.items.get(id) else {
            return Ok(None);
        };
        if matches!(existing.state, WorkItemState::Delivered | WorkItemState::Settled) {
            return Ok(None);
        }
        if let WorkItemState::Resuming {
            continuation_id: held,
            ..
        } = &existing.state
        {
            if held.starts_with(Self::current_process_claim_prefix()) {
                return Ok(None);
            }
        }
        let next_attempt = existing.state.attempt_no().saturating_add(1);
        let next_state = WorkItemState::Resuming {
            attempt_no: next_attempt,
            continuation_id,
        };
        append_wal_record(
            &guard.dir,
            &WalRecord::Transition {
                id: id.to_string(),
                state: next_state.clone(),
                updated_at_ms: now_ms,
            },
        )?;
        let updated = {
            let entry = guard.items.get_mut(id).expect("checked above");
            entry.state = next_state;
            entry.updated_at_ms = now_ms;
            entry.clone()
        };
        guard.wal_entries_since_compact += 1;
        if guard.wal_entries_since_compact >= WAL_COMPACT_THRESHOLD {
            compact_locked(&mut guard)?;
        }
        Ok(Some(updated))
    }

    /// Release a transiently failed claim while keeping the item in
    /// `Resuming(attempt_no)`; a later recovery attempt can take it over.
    pub fn release_resume_claim(&self, id: &str, now_ms: i64) -> Result<bool, String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(existing) = guard.items.get(id) else {
            return Ok(false);
        };
        let WorkItemState::Resuming { attempt_no, .. } = &existing.state else {
            return Ok(false);
        };
        let next_state = WorkItemState::Resuming {
            attempt_no: *attempt_no,
            continuation_id: format!("released:{}", uuid::Uuid::new_v4()),
        };
        append_wal_record(
            &guard.dir,
            &WalRecord::Transition {
                id: id.to_string(),
                state: next_state.clone(),
                updated_at_ms: now_ms,
            },
        )?;
        if let Some(entry) = guard.items.get_mut(id) {
            entry.state = next_state;
            entry.updated_at_ms = now_ms;
        }
        guard.wal_entries_since_compact += 1;
        Ok(true)
    }

    pub fn mark_waiting_for_user(&self, id: &str, now_ms: i64) -> Result<bool, String> {
        self.transition(id, WorkItemState::WaitingForUser, now_ms)
    }

    /// Mark SessionInbox items bound to the given turn as WaitingForUser so a
    /// restart preserves the pending permission/question instead of resuming
    /// the model.
    pub fn mark_bound_inbox_waiting_for_user(
        &self,
        session_id: &str,
        turn_id: &str,
        now_ms: i64,
    ) -> usize {
        let ids: Vec<String> = {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .items
                .values()
                .filter(|entry| {
                    !entry.state.is_settled()
                        && matches!(
                            &entry.item,
                            WorkItemKind::SessionInbox {
                                session_id: target,
                                event_id,
                                turn_id: bound_turn,
                                ..
                            } if target == session_id
                                && (bound_turn.as_deref() == Some(turn_id)
                                    || event_id.as_str() == turn_id)
                        )
                })
                .map(|entry| entry.id.clone())
                .collect()
        };
        let mut changed = 0;
        for id in ids {
            if self.mark_waiting_for_user(&id, now_ms).unwrap_or(false) {
                changed += 1;
            }
        }
        changed
    }

    /// Bind a SessionInbox item to the concrete turn/event id reported by the
    /// runtime and mark it Running. Only an exact event id match is bound.
    pub fn bind_session_inbox_to_turn(
        &self,
        session_id: &str,
        turn_id: &str,
        boot_id: Option<&str>,
        sidecar_generation: Option<u64>,
        now_ms: i64,
    ) -> Result<usize, String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        // Build updated clones in an immutable scan first so no borrow of
        // `guard.items` overlaps the WAL append / counter mutation below.
        let mut updates = Vec::new();
        for entry in guard.items.values() {
            if entry.state.is_settled() {
                continue;
            }
            let (matches, same_owner) = match &entry.item {
                WorkItemKind::SessionInbox {
                    session_id: target,
                    event_id,
                    boot_id: item_boot_id,
                    sidecar_generation: item_generation,
                    ..
                } if target == session_id && event_id == turn_id => (
                    true,
                    item_boot_id.as_deref() == boot_id && *item_generation == sidecar_generation,
                ),
                _ => (false, false),
            };
            if !matches {
                continue;
            }
            let already_bound = matches!(
                &entry.state,
                WorkItemState::Running | WorkItemState::WaitingForUser
            ) && entry.turn_id() == Some(turn_id)
                && same_owner;
            if already_bound {
                continue;
            }
            let mut updated = entry.clone();
            if let WorkItemKind::SessionInbox {
                turn_id: slot,
                boot_id: boot_slot,
                sidecar_generation: gen_slot,
                ..
            } = &mut updated.item
            {
                *slot = Some(turn_id.to_string());
                *boot_slot = boot_id.map(str::to_string);
                *gen_slot = sidecar_generation;
            }
            updated.state = WorkItemState::Running;
            updated.updated_at_ms = now_ms;
            updates.push(updated);
        }
        if updates.is_empty() {
            return Ok(0);
        }
        for updated in &updates {
            append_wal_record(&guard.dir, &WalRecord::Upsert { item: updated.clone() })?;
            guard.wal_entries_since_compact += 1;
        }
        let updated_count = updates.len();
        for updated in updates {
            guard.items.insert(updated.id.clone(), updated);
        }
        if guard.wal_entries_since_compact >= WAL_COMPACT_THRESHOLD {
            compact_locked(&mut guard)?;
        }
        Ok(updated_count)
    }

    /// Settle only the SessionInbox ledger item bound one-to-one to the given
    /// turn (exact `turn_id` or matching event id). Other inbox items for the
    /// same session stay active for their own turn.
    pub fn settle_inbox_for_turn(
        &self,
        session_id: &str,
        turn_id: &str,
        committed: bool,
        now_ms: i64,
    ) -> Result<usize, String> {
        let matching_ids: Vec<String> = {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .items
                .values()
                .filter(|entry| {
                    matches!(
                        &entry.item,
                        WorkItemKind::SessionInbox {
                            session_id: target,
                            event_id,
                            turn_id: bound_turn,
                            ..
                        } if target == session_id
                            && (bound_turn.as_deref() == Some(turn_id)
                                || event_id.as_str() == turn_id)
                    ) && !entry.state.is_settled()
                })
                .map(|entry| entry.id.clone())
                .collect()
        };
        let mut settled = 0;
        for id in matching_ids {
            {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                let prepared = guard.items.get(&id).and_then(|entry| {
                    if let WorkItemKind::SessionInbox { turn_id: slot, .. } = &entry.item {
                        if slot.is_none() {
                            let mut cloned = entry.clone();
                            if let WorkItemKind::SessionInbox { turn_id: slot, .. } =
                                &mut cloned.item
                            {
                                *slot = Some(turn_id.to_string());
                            }
                            return Some(cloned);
                        }
                    }
                    None
                });
                if let Some(cloned) = prepared {
                    append_wal_record(&guard.dir, &WalRecord::Upsert { item: cloned.clone() })?;
                    guard.wal_entries_since_compact += 1;
                    guard.items.insert(id.clone(), cloned);
                    if guard.wal_entries_since_compact >= WAL_COMPACT_THRESHOLD {
                        compact_locked(&mut guard)?;
                    }
                }
            }
            if committed {
                self.mark_result_committed(&id, Some(turn_id.to_string()), now_ms)?;
            }
            if self.mark_settled(&id, now_ms)? {
                settled += 1;
            }
        }
        Ok(settled)
    }

    /// Upsert the authoritative queued-message snapshot for a session and
    /// atomically settle queued items that disappeared from the live queue.
    pub fn reconcile_queued_messages(
        &self,
        session_id: &str,
        workspace: &str,
        snapshot: &[QueuedMessageSnapshot],
        now_ms: i64,
    ) -> Result<usize, String> {
        let mut changed = 0usize;
        let live_ids: BTreeSet<String> = snapshot.iter().map(|q| q.queue_id.clone()).collect();
        for queued in snapshot {
            let id = format!("queue:{}:{}", session_id, queued.queue_id);
            let existing = self.get(&id);
            let same = existing.as_ref().is_some_and(|entry| {
                entry.state == WorkItemState::Queued
                    && matches!(
                        &entry.item,
                        WorkItemKind::QueuedMessage {
                            session_id: target,
                            workspace: item_workspace,
                            queue_id,
                            runtime_queue,
                            preview,
                            payload_json,
                        } if target == session_id
                            && item_workspace == workspace
                            && queue_id == &queued.queue_id
                            && runtime_queue == &queued.runtime_queue
                            && preview == &queued.preview
                            && payload_json == &queued.payload_json
                    )
            });
            if same {
                continue;
            }
            self.record_item(WorkLedgerItem {
                id,
                origin: WorkOrigin::Desktop,
                item: WorkItemKind::QueuedMessage {
                    session_id: session_id.to_string(),
                    workspace: workspace.to_string(),
                    queue_id: queued.queue_id.clone(),
                    runtime_queue: queued.runtime_queue.clone(),
                    preview: queued.preview.clone(),
                    payload_json: queued.payload_json.clone(),
                },
                state: WorkItemState::Queued,
                created_at_ms: existing.as_ref().map(|e| e.created_at_ms).unwrap_or(now_ms),
                updated_at_ms: now_ms,
            })?;
            changed += 1;
        }
        let stale_ids: Vec<String> = {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .items
                .values()
                .filter(|entry| {
                    matches!(
                        &entry.item,
                        WorkItemKind::QueuedMessage {
                            session_id: target,
                            queue_id,
                            ..
                        } if target == session_id && !live_ids.contains(queue_id)
                    ) && entry.state == WorkItemState::Queued
                })
                .map(|entry| entry.id.clone())
                .collect()
        };
        for id in stale_ids {
            if self.mark_settled(&id, now_ms)? {
                changed += 1;
            }
        }
        Ok(changed)
    }

    /// Error terminal for a turn: remove that turn's session/desktop entry and
    /// the exact SessionInbox/QueuedMessage entries bound to it.
    pub fn settle_session_error_turn(
        &self,
        session_id: &str,
        turn_id: Option<&str>,
        now_ms: i64,
    ) -> usize {
        let mut settled = 0usize;
        let desktop_id = format!("session:{session_id}");
        if self.mark_settled(&desktop_id, now_ms).unwrap_or(false) {
            settled += 1;
        }
        if let Some(turn_id) = turn_id {
            if self
                .settle_inbox_for_turn(session_id, turn_id, false, now_ms)
                .unwrap_or(0)
                > 0
            {
                settled += 1;
            }
            let queued_id = format!("queue:{session_id}:{turn_id}");
            if self.mark_settled(&queued_id, now_ms).unwrap_or(false) {
                settled += 1;
            }
        }
        settled
    }

    /// Idle report: no live turn exists for this Sidecar instance, so settle
    /// the desktop entry and any SessionInbox item already bound to a running
    /// turn owned by the exact same `(boot_id, sidecar_generation)`.
    ///
    /// Pre-restart / legacy entries (`boot_id: None` or a different `boot_id`),
    /// older Sidecar generations, `Queued` / `Resuming` items, and unbound
    /// `Received` / `Dispatched` inbox items are NEVER settled by a cold-start
    /// `Idle` report.
    pub fn settle_session_idle(
        &self,
        session_id: &str,
        boot_id: &str,
        sidecar_generation: Option<u64>,
        now_ms: i64,
    ) -> usize {
        fn idle_report_owns_item(
            item_boot_id: Option<&str>,
            item_generation: Option<u64>,
            report_boot_id: &str,
            report_generation: Option<u64>,
        ) -> bool {
            item_boot_id == Some(report_boot_id) && item_generation == report_generation
        }

        let mut settled = 0usize;
        let desktop_id = format!("session:{session_id}");
        let settle_desktop = {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.items.get(&desktop_id).is_some_and(|entry| {
                matches!(
                    entry.state,
                    WorkItemState::Running | WorkItemState::WaitingForUser
                ) && matches!(
                    &entry.item,
                    WorkItemKind::DesktopTurn {
                        boot_id: item_boot_id,
                        sidecar_generation: item_generation,
                        ..
                    } if idle_report_owns_item(
                        item_boot_id.as_deref(),
                        *item_generation,
                        boot_id,
                        sidecar_generation,
                    )
                )
            })
        };
        if settle_desktop && self.mark_settled(&desktop_id, now_ms).unwrap_or(false) {
            settled += 1;
        }
        let running_inbox_ids: Vec<String> = {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .items
                .values()
                .filter(|entry| {
                    matches!(
                        &entry.item,
                        WorkItemKind::SessionInbox {
                            session_id: target,
                            boot_id: item_boot_id,
                            sidecar_generation: item_generation,
                            ..
                        } if target == session_id
                            && idle_report_owns_item(
                                item_boot_id.as_deref(),
                                *item_generation,
                                boot_id,
                                sidecar_generation,
                            )
                    ) && matches!(
                        entry.state,
                        WorkItemState::Running | WorkItemState::WaitingForUser
                    )
                })
                .map(|entry| entry.id.clone())
                .collect()
        };
        for id in running_inbox_ids {
            if self.mark_settled(&id, now_ms).unwrap_or(false) {
                settled += 1;
            }
        }
        settled
    }

    /// Session deletion: settle every active ledger entry targeting the
    /// deleted session (desktop turn, bound inbox events, queued messages).
    pub fn settle_session_deleted(&self, session_id: &str, now_ms: i64) -> usize {
        let ids: Vec<String> = {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .items
                .values()
                .filter(|entry| {
                    if entry.state.is_settled() {
                        return false;
                    }
                    match &entry.item {
                        WorkItemKind::DesktopTurn { session_id: target, .. }
                        | WorkItemKind::SessionInbox { session_id: target, .. }
                        | WorkItemKind::QueuedMessage { session_id: target, .. } => {
                            target == session_id
                        }
                        _ => false,
                    }
                })
                .map(|entry| entry.id.clone())
                .collect()
        };
        let mut settled = 0usize;
        for id in ids {
            if self.mark_settled(&id, now_ms).unwrap_or(false) {
                settled += 1;
            }
        }
        settled
    }

    pub fn mark_dispatched(&self, id: &str, now_ms: i64) -> Result<bool, String> {
        self.transition(id, WorkItemState::Dispatched, now_ms)
    }

    pub fn mark_result_committed(
        &self,
        id: &str,
        turn_id: Option<String>,
        now_ms: i64,
    ) -> Result<bool, String> {
        self.transition(id, WorkItemState::ResultCommitted { turn_id }, now_ms)
    }

    pub fn mark_delivered(&self, id: &str, now_ms: i64) -> Result<bool, String> {
        self.transition(id, WorkItemState::Delivered, now_ms)
    }

    /// Settle all `SessionInbox` items already dispatched to `session_id` once
    /// that target session commits a terminal turn.
    pub fn settle_dispatched_inbox_for_session(&self, session_id: &str, now_ms: i64) -> usize {
        let matching_ids: Vec<String> = {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .items
                .values()
                .filter(|entry| {
                    matches!(
                        &entry.item,
                        WorkItemKind::SessionInbox {
                            session_id: target,
                            ..
                        } if target == session_id
                    ) && matches!(
                        entry.state,
                        WorkItemState::Dispatched | WorkItemState::Running
                    )
                })
                .map(|entry| entry.id.clone())
                .collect()
        };
        let mut settled = 0;
        for id in matching_ids {
            if self.mark_settled(&id, now_ms).unwrap_or(false) {
                settled += 1;
            }
        }
        settled
    }

    pub fn mark_settled(&self, id: &str, now_ms: i64) -> Result<bool, String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !guard.items.contains_key(id) {
            return Ok(false);
        }
        Self::settle_locked(&mut guard, id, now_ms)
    }

    /// Finish an interrupted Delivered -> Settled transition under the same
    /// lock as the state check. Never remove a concurrent sender's live claim.
    pub(crate) fn settle_if_delivered(&self, id: &str, now_ms: i64) -> Result<bool, String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        match guard.items.get(id).map(|item| &item.state) {
            None | Some(WorkItemState::Settled) => Ok(true),
            Some(WorkItemState::Delivered) => Self::settle_locked(&mut guard, id, now_ms),
            _ => Ok(false),
        }
    }

    fn settle_locked(guard: &mut LedgerInner, id: &str, now_ms: i64) -> Result<bool, String> {
        append_wal_record(
            &guard.dir,
            &WalRecord::Transition {
                id: id.to_string(),
                state: WorkItemState::Settled,
                updated_at_ms: now_ms,
            },
        )?;
        append_wal_record(
            &guard.dir,
            &WalRecord::Remove {
                id: id.to_string(),
            },
        )?;
        guard.items.remove(id);
        guard.wal_entries_since_compact += 2;
        if guard.wal_entries_since_compact >= WAL_COMPACT_THRESHOLD {
            compact_locked(guard)?;
        }
        Ok(true)
    }

    pub fn list_active(&self, now_ms: i64) -> Vec<WorkLedgerItem> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .items
            .values()
            .filter(|item| {
                !item.state.is_settled()
                    && now_ms.saturating_sub(item.updated_at_ms) <= MAX_ITEM_AGE_MS
            })
            .cloned()
            .collect()
    }

    pub fn get(&self, id: &str) -> Option<WorkLedgerItem> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.items.get(id).cloned()
    }

    pub fn compact(&self) -> Result<(), String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        compact_locked(&mut guard)
    }

    /// Idempotently import an unconsumed legacy `network_resume.json` into the
    /// ledger and archive the legacy file as `network_resume.json.migrated`.
    pub fn migrate_legacy_network_resume(
        &self,
        legacy_path: &Path,
        now_ms: i64,
    ) -> Result<usize, String> {
        if !legacy_path.exists() {
            return Ok(0);
        }
        let raw = match fs::read_to_string(legacy_path) {
            Ok(content) => content,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
            Err(error) => return Err(format!("read legacy network_resume.json failed: {error}")),
        };
        let work: crate::network_resume::InterruptedWork = match serde_json::from_str(&raw) {
            Ok(work) => work,
            Err(error) => {
                ulog_warn!(
                    "[work-ledger] ignoring unreadable legacy network_resume.json: {}",
                    error
                );
                let _ = archive_legacy_file(legacy_path);
                return Ok(0);
            }
        };
        if now_ms.saturating_sub(work.captured_at_ms) > MAX_ITEM_AGE_MS {
            let _ = archive_legacy_file(legacy_path);
            return Ok(0);
        }
        let imported = self.import_interrupted_work(&work, now_ms)?;
        archive_legacy_file(legacy_path)?;
        if imported > 0 {
            ulog_info!(
                "[work-ledger] migrated {} legacy network_resume item(s)",
                imported
            );
        }
        Ok(imported)
    }

    /// Import an `InterruptedWork` batch into the durable ledger (idempotent by
    /// stable item ID).
    pub fn import_interrupted_work(
        &self,
        work: &crate::network_resume::InterruptedWork,
        now_ms: i64,
    ) -> Result<usize, String> {
        let ts = if work.captured_at_ms > 0 {
            work.captured_at_ms
        } else {
            now_ms
        };
        let mut count = 0usize;

        for (session_id, workspace) in &work.sessions {
            let id = format!("session:{session_id}");
            if self.get(&id).is_none() {
                self.record_item(WorkLedgerItem {
                    id,
                    origin: WorkOrigin::Desktop,
                    item: WorkItemKind::DesktopTurn {
                        session_id: session_id.clone(),
                        workspace: workspace.clone(),
                        turn_id: None,
                        boot_id: None,
                        sidecar_generation: None,
                    },
                    state: WorkItemState::Running,
                    created_at_ms: ts,
                    updated_at_ms: ts,
                })?;
                count += 1;
            }
        }

        for (session_id, workspace) in &work.notify {
            let id = format!("notify:{session_id}");
            if self.get(&id).is_none() {
                self.record_item(WorkLedgerItem {
                    id,
                    origin: WorkOrigin::Channel,
                    item: WorkItemKind::DesktopTurn {
                        session_id: session_id.clone(),
                        workspace: workspace.clone(),
                        turn_id: None,
                        boot_id: None,
                        sidecar_generation: None,
                    },
                    state: WorkItemState::Running,
                    created_at_ms: ts,
                    updated_at_ms: ts,
                })?;
                count += 1;
            }
        }

        for goal_id in &work.goals {
            let id = format!("goal:{goal_id}");
            if self.get(&id).is_none() {
                self.record_item(WorkLedgerItem {
                    id,
                    origin: WorkOrigin::Automation,
                    item: WorkItemKind::GoalRun {
                        goal_id: goal_id.clone(),
                        control_revision: 0,
                        pause_cause: "egress_parked".to_string(),
                    },
                    state: WorkItemState::Running,
                    created_at_ms: ts,
                    updated_at_ms: ts,
                })?;
                count += 1;
            }
        }

        for (task_id, replay_mode) in &work.tasks {
            let firing_id = if replay_mode.firing_id().is_empty() {
                format!("legacy:{task_id}")
            } else {
                replay_mode.firing_id().to_string()
            };
            let id = format!("task:{task_id}:{firing_id}");
            if self.get(&id).is_none() {
                self.record_item(WorkLedgerItem {
                    id,
                    origin: WorkOrigin::Automation,
                    item: WorkItemKind::TaskFiring {
                        task_id: task_id.clone(),
                        firing_id,
                        replay_mode: replay_mode.clone(),
                    },
                    state: WorkItemState::Running,
                    created_at_ms: ts,
                    updated_at_ms: ts,
                })?;
                count += 1;
            }
        }

        Ok(count)
    }
}

fn archive_legacy_file(legacy_path: &Path) -> Result<(), String> {
    let archived = legacy_path.with_extension("json.migrated");
    atomic_replace_file(legacy_path, &archived)
}

fn load_snapshot(path: &Path) -> BTreeMap<String, WorkLedgerItem> {
    let Ok(raw) = fs::read_to_string(path) else {
        return BTreeMap::new();
    };
    match serde_json::from_str::<LedgerSnapshot>(&raw) {
        Ok(snapshot) if snapshot.version == SNAPSHOT_VERSION => snapshot.items,
        Ok(snapshot) => {
            ulog_warn!(
                "[work-ledger] ignoring unsupported snapshot version {}",
                snapshot.version
            );
            BTreeMap::new()
        }
        Err(error) => {
            ulog_warn!("[work-ledger] ignoring corrupt snapshot.json: {}", error);
            BTreeMap::new()
        }
    }
}

fn replay_wal(path: &Path, items: &mut BTreeMap<String, WorkLedgerItem>) -> usize {
    let Ok(file) = File::open(path) else {
        return 0;
    };
    let reader = BufReader::new(file);
    let mut replayed = 0usize;
    for (line_idx, line_res) in reader.lines().enumerate() {
        let Ok(line) = line_res else {
            ulog_warn!(
                "[work-ledger] stopped WAL replay on I/O error at line {}",
                line_idx + 1
            );
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        match serde_json::from_str::<WalRecord>(trimmed) {
            Ok(WalRecord::Upsert { item }) => {
                items.insert(item.id.clone(), item);
                replayed += 1;
            }
            Ok(WalRecord::Transition {
                id,
                state,
                updated_at_ms,
            }) => {
                if let Some(entry) = items.get_mut(&id) {
                    entry.state = state;
                    entry.updated_at_ms = updated_at_ms;
                }
                replayed += 1;
            }
            Ok(WalRecord::Remove { id }) => {
                items.remove(&id);
                replayed += 1;
            }
            Err(error) => {
                // Tolerate truncated trailing lines from a hard crash.
                ulog_warn!(
                    "[work-ledger] ignoring malformed WAL tail at line {}: {}",
                    line_idx + 1,
                    error
                );
                break;
            }
        }
    }
    replayed
}

fn append_wal_record(dir: &Path, record: &WalRecord) -> Result<(), String> {
    let wal_path = dir.join(WAL_FILE);
    let mut line = serde_json::to_string(record).map_err(|e| e.to_string())?;
    line.push('\n');
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&wal_path)
        .map_err(|e| format!("open wal.jsonl failed: {e}"))?;
    file.write_all(line.as_bytes())
        .map_err(|e| format!("write wal.jsonl failed: {e}"))?;
    file.sync_all()
        .map_err(|e| format!("fsync wal.jsonl failed: {e}"))?;
    Ok(())
}

fn compact_locked(guard: &mut LedgerInner) -> Result<(), String> {
    let snapshot = LedgerSnapshot {
        version: SNAPSHOT_VERSION,
        items: guard.items.clone(),
    };
    let payload = serde_json::to_vec_pretty(&snapshot).map_err(|e| e.to_string())?;
    write_atomic_snapshot(&guard.dir.join(SNAPSHOT_FILE), &payload)?;

    // Truncate WAL after snapshot is durably in place.
    let wal_path = guard.dir.join(WAL_FILE);
    let file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&wal_path)
        .map_err(|e| format!("truncate wal.jsonl failed: {e}"))?;
    file.sync_all()
        .map_err(|e| format!("fsync truncated wal.jsonl failed: {e}"))?;
    guard.wal_entries_since_compact = 0;
    Ok(())
}

fn write_atomic_snapshot(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| "snapshot path has no parent".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("create snapshot parent failed: {e}"))?;
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!("{SNAPSHOT_FILE}.tmp.{}.{}", std::process::id(), seq));
    {
        let mut file = File::create(&tmp_path).map_err(|e| format!("create tmp snapshot failed: {e}"))?;
        file.write_all(bytes)
            .map_err(|e| format!("write tmp snapshot failed: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("fsync tmp snapshot failed: {e}"))?;
    }
    if let Err(err) = atomic_replace_file(&tmp_path, target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    #[cfg(unix)]
    {
        if let Ok(dir_file) = File::open(parent) {
            let _ = dir_file.sync_all();
        }
    }
    Ok(())
}

/// Atomic file replacement with Windows AV transient lock retry (15ms x 3).
fn atomic_replace_file(src: &Path, dst: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let mut last_err = None;
        for attempt in 0..4 {
            if dst.exists() {
                let _ = fs::remove_file(dst);
            }
            match fs::rename(src, dst) {
                Ok(()) => return Ok(()),
                Err(error) => {
                    last_err = Some(error);
                    if attempt < 3 {
                        std::thread::sleep(std::time::Duration::from_millis(15));
                    }
                }
            }
        }
        Err(format!(
            "atomic replace {} -> {} failed: {:?}",
            src.display(),
            dst.display(),
            last_err
        ))
    }
    #[cfg(not(target_os = "windows"))]
    {
        fs::rename(src, dst).map_err(|e| {
            format!(
                "atomic replace {} -> {} failed: {e}",
                src.display(),
                dst.display()
            )
        })
    }
}

static GLOBAL_LEDGER: OnceLock<Option<WorkLedger>> = OnceLock::new();

pub fn global_work_ledger() -> Option<&'static WorkLedger> {
    GLOBAL_LEDGER
        .get_or_init(|| {
            let dir = crate::app_dirs::agenteam_data_dir()?.join(LEDGER_DIR_NAME);
            match WorkLedger::open(dir) {
                Ok(ledger) => Some(ledger),
                Err(error) => {
                    ulog_error!("[work-ledger] failed to open global ledger: {}", error);
                    None
                }
            }
        })
        .as_ref()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn desktop_item(id: &str, state: WorkItemState, turn_id: Option<&str>) -> WorkLedgerItem {
        WorkLedgerItem {
            id: id.to_string(),
            origin: WorkOrigin::Desktop,
            item: WorkItemKind::DesktopTurn {
                session_id: format!("sess-{id}"),
                workspace: "/ws".to_string(),
                turn_id: turn_id.map(str::to_string),
                boot_id: None,
                sidecar_generation: None,
            },
            state,
            created_at_ms: 1_000,
            updated_at_ms: 1_000,
        }
    }

    #[test]
    fn ledger_survives_all_8_states_and_truncated_wal_tail_on_crash_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let ledger_dir = dir.path().join("ledger");
        let ledger = WorkLedger::open(ledger_dir.clone()).unwrap();

        let states = [
            ("i-received", WorkItemState::Received),
            ("i-queued", WorkItemState::Queued),
            ("i-dispatched", WorkItemState::Dispatched),
            ("i-running", WorkItemState::Running),
            ("i-waiting", WorkItemState::WaitingForUser),
            (
                "i-resuming",
                WorkItemState::Resuming {
                    attempt_no: 2,
                    continuation_id: "cont-2".into(),
                },
            ),
            (
                "i-committed",
                WorkItemState::ResultCommitted {
                    turn_id: Some("turn-committed".into()),
                },
            ),
            ("i-delivered", WorkItemState::Delivered),
            ("i-settled", WorkItemState::Settled),
        ];

        for (id, st) in &states {
            ledger
                .record_item(desktop_item(id, st.clone(), None))
                .unwrap();
        }
        // Settle the last item explicitly so it is cleared from active set.
        ledger.mark_settled("i-settled", 2_000).unwrap();

        // Simulate a hard crash leaving a truncated partial JSON line at WAL tail.
        let mut wal = OpenOptions::new()
            .append(true)
            .open(ledger_dir.join(WAL_FILE))
            .unwrap();
        wal.write_all(b"{\"op\":\"upsert\",\"item\":{\"id\":\"corrupt-half-line")
            .unwrap();
        wal.sync_all().unwrap();
        drop(wal);
        drop(ledger);

        // Reopen ledger after simulated kill -9: all 8 active items must survive intact.
        let reopened = WorkLedger::open(ledger_dir).unwrap();
        let active = reopened.list_active(2_500);
        assert_eq!(active.len(), 8);
        assert!(reopened.get("i-settled").is_none());
        assert_eq!(
            reopened.get("i-resuming").unwrap().state,
            WorkItemState::Resuming {
                attempt_no: 2,
                continuation_id: "cont-2".into(),
            }
        );
        assert_eq!(
            reopened.get("i-committed").unwrap().state,
            WorkItemState::ResultCommitted {
                turn_id: Some("turn-committed".into()),
            }
        );
    }

    #[test]
    fn back_to_back_restarts_during_cold_start_vacuum_never_lose_resuming_item() {
        let dir = tempfile::tempdir().unwrap();
        let ledger_dir = dir.path().join("ledger");

        // Instance 1 records an active desktop turn and parks.
        let l1 = WorkLedger::open(ledger_dir.clone()).unwrap();
        l1.record_item(desktop_item("session:s-vacuum", WorkItemState::Running, None))
            .unwrap();
        // Instance 2 begins resume -> marks Resuming(attempt=1), does NOT delete!
        let r1 = l1
            .begin_resume("session:s-vacuum", "cont-1".into(), 2_000)
            .unwrap()
            .unwrap();
        assert_eq!(
            r1.state,
            WorkItemState::Resuming {
                attempt_no: 1,
                continuation_id: "cont-1".into(),
            }
        );
        drop(l1);

        // Simulated second crash during the 8.5-15.3s cold-start vacuum before
        // the resumed turn reaches Running.
        let l2 = WorkLedger::open(ledger_dir.clone()).unwrap();
        assert_eq!(l2.list_active(3_000).len(), 1);
        let r2 = l2
            .begin_resume("session:s-vacuum", "cont-2".into(), 3_000)
            .unwrap()
            .unwrap();
        assert_eq!(
            r2.state,
            WorkItemState::Resuming {
                attempt_no: 2,
                continuation_id: "cont-2".into(),
            }
        );

        // Only terminal settlement clears the record.
        l2.mark_settled("session:s-vacuum", 4_000).unwrap();
        assert!(l2.list_active(4_500).is_empty());
    }

    #[test]
    fn committed_result_only_delivers_outbox_and_never_reruns_model() {
        let committed_item = desktop_item(
            "session:s-done",
            WorkItemState::ResultCommitted {
                turn_id: Some("t-1".into()),
            },
            Some("t-1"),
        );
        assert_eq!(
            decide_resume_action(&committed_item, &BTreeSet::new()),
            ResumeAction::DeliverOutboxOnly
        );

        let running_but_transcript_committed =
            desktop_item("session:s-transcript", WorkItemState::Running, Some("t-2"));
        let committed_turns = BTreeSet::from(["t-2".to_string()]);
        assert_eq!(
            decide_resume_action(&running_but_transcript_committed, &committed_turns),
            ResumeAction::DeliverOutboxOnly
        );

        let genuinely_interrupted =
            desktop_item("session:s-open", WorkItemState::Running, Some("t-3"));
        assert_eq!(
            decide_resume_action(&genuinely_interrupted, &committed_turns),
            ResumeAction::ResumeModel
        );
    }

    #[test]
    fn legacy_network_resume_migration_is_idempotent_and_preserves_all_entries() {
        let dir = tempfile::tempdir().unwrap();
        let legacy_path = dir.path().join("network_resume.json");
        let legacy = crate::network_resume::InterruptedWork {
            version: 1,
            captured_at_ms: 5_000,
            sessions: BTreeMap::from([("s1".into(), "/ws".into())]),
            notify: BTreeMap::from([("im1".into(), "/ws".into())]),
            goals: BTreeSet::from(["g1".into()]),
            tasks: BTreeMap::from([(
                "t1".into(),
                crate::task_scheduler::EgressReplay::RunNow {
                    firing_id: "firing-t1-1".into(),
                },
            )]),
        };
        crate::network_resume::save_at(&legacy_path, legacy).unwrap();

        let ledger = WorkLedger::open(dir.path().join("ledger")).unwrap();
        let first = ledger
            .migrate_legacy_network_resume(&legacy_path, 6_000)
            .unwrap();
        assert_eq!(first, 4);
        assert!(!legacy_path.exists());
        assert!(legacy_path.with_extension("json.migrated").exists());

        // Second call is a clean idempotent no-op.
        let second = ledger
            .migrate_legacy_network_resume(&legacy_path, 6_500)
            .unwrap();
        assert_eq!(second, 0);
        assert_eq!(ledger.list_active(6_500).len(), 4);
    }

    #[test]
    fn hard_crash_skipping_park_business_recovers_all_production_item_kinds() {
        let dir = tempfile::tempdir().unwrap();
        let ledger_dir = dir.path().join("ledger");
        {
            let ledger = WorkLedger::open(ledger_dir.clone()).unwrap();
            // Record all 5 production classes on accept/dispatch without ever calling park_business.
            ledger
                .record_item(WorkLedgerItem {
                    id: "session:s-live".to_string(),
                    origin: WorkOrigin::Desktop,
                    item: WorkItemKind::DesktopTurn {
                        session_id: "s-live".to_string(),
                        workspace: "/ws".to_string(),
                        turn_id: Some("turn-live-1".to_string()),
                        boot_id: Some("boot-1".to_string()),
                        sidecar_generation: Some(1),
                    },
                    state: WorkItemState::Running,
                    created_at_ms: 10_000,
                    updated_at_ms: 10_000,
                })
                .unwrap();
            ledger
                .record_item(WorkLedgerItem {
                    id: "inbox:evt-1".to_string(),
                    origin: WorkOrigin::SessionInbox,
                    item: WorkItemKind::SessionInbox {
                        session_id: "emp-2".to_string(),
                        workspace: "/ws".to_string(),
                        event_id: "evt-1".to_string(),
                        turn_id: None,
                        payload_json: None,
                        boot_id: None,
                        sidecar_generation: None,
                    },
                    state: WorkItemState::Received,
                    created_at_ms: 10_010,
                    updated_at_ms: 10_010,
                })
                .unwrap();
            ledger
                .record_item(WorkLedgerItem {
                    id: "task:t-cron:firing-real-42".to_string(),
                    origin: WorkOrigin::Automation,
                    item: WorkItemKind::TaskFiring {
                        task_id: "t-cron".to_string(),
                        firing_id: "firing-real-42".to_string(),
                        replay_mode: crate::task_scheduler::EgressReplay::RunNow {
                            firing_id: "firing-real-42".to_string(),
                        },
                    },
                    state: WorkItemState::Dispatched,
                    created_at_ms: 10_020,
                    updated_at_ms: 10_020,
                })
                .unwrap();
            ledger
                .record_item(WorkLedgerItem {
                    id: "goal:g-real".to_string(),
                    origin: WorkOrigin::Automation,
                    item: WorkItemKind::GoalRun {
                        goal_id: "g-real".to_string(),
                        control_revision: 7,
                        pause_cause: "egress_restriction".to_string(),
                    },
                    state: WorkItemState::Running,
                    created_at_ms: 10_030,
                    updated_at_ms: 10_030,
                })
                .unwrap();
            ledger
                .record_item(WorkLedgerItem {
                    id: "outbox:evt-1:rep-1".to_string(),
                    origin: WorkOrigin::SessionInbox,
                    item: WorkItemKind::InboxOutbox {
                        from_session_id: "emp-2".to_string(),
                        to_session_id: "lead-1".to_string(),
                        original_message_id: "evt-1".to_string(),
                        turn_id: Some("turn-emp-2".to_string()),
                        reply_text: Some("done".to_string()),
                        from_label: Some("Worker".to_string()),
                        workspace: Some("/ws".to_string()),
                        session_event_json: None,
                    },
                    state: WorkItemState::ResultCommitted {
                        turn_id: Some("turn-emp-2".to_string()),
                    },
                    created_at_ms: 10_040,
                    updated_at_ms: 10_040,
                })
                .unwrap();
            // Simulate abrupt SIGKILL / power loss: drop without compacting.
        }

        let recovered = WorkLedger::open(ledger_dir).unwrap();
        let active = recovered.list_active(11_000);
        assert_eq!(active.len(), 5);

        let goal = recovered.get("goal:g-real").unwrap();
        match &goal.item {
            WorkItemKind::GoalRun {
                control_revision,
                pause_cause,
                ..
            } => {
                assert_eq!(*control_revision, 7);
                assert_eq!(pause_cause, "egress_restriction");
            }
            other => panic!("unexpected goal item: {other:?}"),
        }
        let task = recovered.get("task:t-cron:firing-real-42").unwrap();
        match &task.item {
            WorkItemKind::TaskFiring {
                firing_id,
                replay_mode,
                ..
            } => {
                assert_eq!(firing_id, "firing-real-42");
                assert_eq!(replay_mode.firing_id(), "firing-real-42");
            }
            other => panic!("unexpected task item: {other:?}"),
        }
        let empty = BTreeSet::new();
        assert_eq!(
            decide_resume_action(&recovered.get("session:s-live").unwrap(), &empty),
            ResumeAction::ResumeModel
        );
        assert_eq!(
            decide_resume_action(&recovered.get("inbox:evt-1").unwrap(), &empty),
            ResumeAction::ResumeModel
        );
        assert_eq!(
            decide_resume_action(&task, &empty),
            ResumeAction::ReplayTask
        );
        assert_eq!(
            decide_resume_action(&goal, &empty),
            ResumeAction::ResumeGoal
        );
        assert_eq!(
            decide_resume_action(&recovered.get("outbox:evt-1:rep-1").unwrap(), &empty),
            ResumeAction::DeliverOutboxOnly
        );
    }

    #[test]
    fn waiting_for_user_is_preserved_without_model_resume_and_error_settles_entry() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = WorkLedger::open(dir.path().join("ledger")).unwrap();
        ledger
            .record_item(desktop_item("session:s-wait", WorkItemState::Running, Some("t-wait")))
            .unwrap();
        ledger
            .mark_waiting_for_user("session:s-wait", 2_000)
            .unwrap();
        let item = ledger.get("session:s-wait").unwrap();
        assert_eq!(
            decide_resume_action(&item, &BTreeSet::new()),
            ResumeAction::WaitForUser
        );
        assert_eq!(ledger.list_active(2_100).len(), 1);
        // Error terminal settles the failed turn instead of leaving it for auto-rerun.
        ledger
            .settle_session_error_turn("s-wait", Some("t-wait"), 3_000);
        assert!(ledger.get("session:s-wait").is_none());
        assert!(ledger.list_active(3_100).is_empty());
    }

    #[test]
    fn delivered_item_cannot_be_claimed_again() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = WorkLedger::open(dir.path().join("ledger")).unwrap();
        let item = desktop_item("session:delivered", WorkItemState::Delivered, Some("t"));
        ledger.record_item(item.clone()).unwrap();

        let claim = ledger
            .claim_resume(&item.id, WorkLedger::recovery_continuation_id(), 3_000)
            .unwrap();
        assert!(claim.is_none());
        let after = ledger.get(&item.id).unwrap();
        assert_eq!(after.state.attempt_no(), item.state.attempt_no());
        assert_eq!(after, item);
    }

    #[test]
    fn concurrent_claim_resume_grants_only_one_owner_for_same_live_process() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = std::sync::Arc::new(WorkLedger::open(dir.path().join("ledger")).unwrap());
        ledger
            .record_item(desktop_item("session:s-race", WorkItemState::Running, Some("t-race")))
            .unwrap();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let mut handles = Vec::new();
        for _ in 0..2 {
            let ledger = ledger.clone();
            let barrier = barrier.clone();
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                ledger
                    .claim_resume(
                        "session:s-race",
                        WorkLedger::recovery_continuation_id(),
                        2_000,
                    )
                    .unwrap()
                    .is_some()
            }));
        }
        let claimed: usize = handles
            .into_iter()
            .map(|handle| usize::from(handle.join().unwrap()))
            .sum();
        assert_eq!(claimed, 1);
        // A claim left by a dead previous process is taken over on restart.
        // Rewrite the held continuation id with a foreign process prefix so the
        // reopened ledger does not mistake it for a live claim of this process.
        ledger
            .begin_resume(
                "session:s-race",
                "proc-dead-old:claim-1".into(),
                2_500,
            )
            .unwrap()
            .expect("active item accepts a foreign-process claim transition");
        drop(ledger);
        let reopened = WorkLedger::open(dir.path().join("ledger")).unwrap();
        let first_after_restart = reopened
            .claim_resume(
                "session:s-race",
                WorkLedger::recovery_continuation_id(),
                3_000,
            )
            .unwrap();
        assert!(first_after_restart.is_some());
        assert!(reopened
            .claim_resume(
                "session:s-race",
                WorkLedger::recovery_continuation_id(),
                3_100,
            )
            .unwrap()
            .is_none());
    }

    #[test]
    fn exact_inbox_settlement_never_settles_unrelated_dispatched_event() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = WorkLedger::open(dir.path().join("ledger")).unwrap();
        for evt in ["evt-a", "evt-b"] {
            ledger
                .record_item(WorkLedgerItem {
                    id: format!("inbox:{evt}"),
                    origin: WorkOrigin::SessionInbox,
                    item: WorkItemKind::SessionInbox {
                        session_id: "s-inbox".into(),
                        workspace: "/ws".into(),
                        event_id: evt.into(),
                        turn_id: None,
                        payload_json: Some(format!("{{\"text\":\"{evt}\"}}")),
                        boot_id: None,
                        sidecar_generation: None,
                    },
                    state: WorkItemState::Dispatched,
                    created_at_ms: 1_000,
                    updated_at_ms: 1_000,
                })
                .unwrap();
        }
        assert_eq!(
            ledger
                .bind_session_inbox_to_turn("s-inbox", "evt-a", Some("boot-1"), Some(1), 2_000)
                .unwrap(),
            1
        );
        assert_eq!(
            ledger
                .settle_inbox_for_turn("s-inbox", "evt-a", true, 3_000)
                .unwrap(),
            1
        );
        assert!(ledger.get("inbox:evt-a").is_none());
        let other = ledger.get("inbox:evt-b").unwrap();
        assert_eq!(other.state, WorkItemState::Dispatched);
        assert_eq!(
            decide_resume_action(&other, &BTreeSet::new()),
            ResumeAction::ResumeModel
        );
    }

    #[test]
    fn queued_snapshot_payload_survives_crash_and_reconcile_removes_consumed_item() {
        let dir = tempfile::tempdir().unwrap();
        let ledger_dir = dir.path().join("ledger");
        {
            let ledger = WorkLedger::open(ledger_dir.clone()).unwrap();
            ledger
                .reconcile_queued_messages(
                    "s-q",
                    "/ws-q",
                    &[QueuedMessageSnapshot {
                        queue_id: "q-1".into(),
                        runtime_queue: "builtin".into(),
                        preview: "hello".into(),
                        payload_json: Some("{\"text\":\"hello\"}".into()),
                    }],
                    1_000,
                )
                .unwrap();
        }
        let reopened = WorkLedger::open(ledger_dir).unwrap();
        let item = reopened.get("queue:s-q:q-1").unwrap();
        assert_eq!(
            decide_resume_action(&item, &BTreeSet::new()),
            ResumeAction::ResumeQueuedMessage
        );
        match &item.item {
            WorkItemKind::QueuedMessage { payload_json, .. } => {
                assert_eq!(payload_json.as_deref(), Some("{\"text\":\"hello\"}"));
            }
            other => panic!("unexpected queued item: {other:?}"),
        }
        reopened
            .reconcile_queued_messages("s-q", "/ws-q", &[], 2_000)
            .unwrap();
        assert!(reopened.get("queue:s-q:q-1").is_none());
    }

    #[test]
    fn reconcile_keeps_promoted_item_until_running_report_settles_it() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = WorkLedger::open(dir.path().join("ledger")).unwrap();
        let snapshots = vec![
            QueuedMessageSnapshot {
                queue_id: "q-promoted".into(),
                runtime_queue: "builtin".into(),
                preview: "promoted".into(),
                payload_json: Some(
                    serde_json::json!({
                        "text": "",
                        "attachments": [{
                            "id": "att-1",
                            "name": "image.png",
                            "mimeType": "image/png",
                            "relativePath": "attachments/image.png",
                            "isImage": true
                        }]
                    })
                    .to_string(),
                ),
            },
            QueuedMessageSnapshot {
                queue_id: "q-stale".into(),
                runtime_queue: "builtin".into(),
                preview: "stale".into(),
                payload_json: Some("{\"text\":\"stale\"}".into()),
            },
        ];
        ledger
            .reconcile_queued_messages("s-promoted", "/ws", &snapshots, 1_000)
            .unwrap();
        // The promoted item has left the pending queue but is still in flight;
        // rust reports it in the snapshot until the running turn is bound.
        ledger
            .reconcile_queued_messages("s-promoted", "/ws", &snapshots[..1], 2_000)
            .unwrap();
        let promoted = ledger.get("queue:s-promoted:q-promoted").unwrap();
        assert_eq!(
            decide_resume_action(&promoted, &BTreeSet::new()),
            ResumeAction::ResumeQueuedMessage
        );
        match &promoted.item {
            WorkItemKind::QueuedMessage { payload_json, .. } => {
                let payload: serde_json::Value =
                    serde_json::from_str(payload_json.as_deref().unwrap()).unwrap();
                assert_eq!(payload["attachments"][0]["relativePath"], "attachments/image.png");
            }
            other => panic!("unexpected queued item: {other:?}"),
        }
        assert!(ledger.get("queue:s-promoted:q-stale").is_none());
    }

    #[test]
    fn cold_start_idle_never_settles_pre_restart_legacy_or_foreign_generation_items() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = WorkLedger::open(dir.path().join("ledger")).unwrap();

        // 1. Legacy item deserialized without boot_id / sidecar_generation.
        let legacy_json = r#"{"id":"session:s-legacy","origin":"desktop","item":{"kind":"desktop_turn","session_id":"s-legacy","workspace":"/ws","turn_id":"t-legacy"},"state":{"state":"running"},"createdAtMs":1000,"updatedAtMs":1000}"#;
        let legacy_item: WorkLedgerItem = serde_json::from_str(legacy_json).unwrap();
        ledger.record_item(legacy_item).unwrap();
        assert_eq!(ledger.settle_session_idle("s-legacy", "boot-new", Some(1), 2_000), 0);
        assert!(ledger.get("session:s-legacy").is_some());

        // 2. Previous boot DesktopTurn + bound SessionInbox survive new boot Idle.
        ledger
            .record_item(WorkLedgerItem {
                id: "session:s-restart".into(),
                origin: WorkOrigin::Desktop,
                item: WorkItemKind::DesktopTurn {
                    session_id: "s-restart".into(),
                    workspace: "/ws".into(),
                    turn_id: Some("t-old".into()),
                    boot_id: Some("boot-old".into()),
                    sidecar_generation: Some(7),
                },
                state: WorkItemState::Running,
                created_at_ms: 1_000,
                updated_at_ms: 1_000,
            })
            .unwrap();
        ledger
            .record_item(WorkLedgerItem {
                id: "inbox:evt-old".into(),
                origin: WorkOrigin::SessionInbox,
                item: WorkItemKind::SessionInbox {
                    session_id: "s-restart".into(),
                    workspace: "/ws".into(),
                    event_id: "evt-old".into(),
                    turn_id: Some("evt-old".into()),
                    payload_json: None,
                    boot_id: Some("boot-old".into()),
                    sidecar_generation: Some(7),
                },
                state: WorkItemState::Running,
                created_at_ms: 1_000,
                updated_at_ms: 1_000,
            })
            .unwrap();
        assert_eq!(ledger.settle_session_idle("s-restart", "boot-new", Some(1), 2_000), 0);
        assert!(ledger.get("session:s-restart").is_some());
        assert!(ledger.get("inbox:evt-old").is_some());

        // 3. Same boot_id but newer sidecar_generation (e.g. sidecar respawn) also preserves old turn.
        assert_eq!(ledger.settle_session_idle("s-restart", "boot-old", Some(8), 2_100), 0);
        assert!(ledger.get("session:s-restart").is_some());
        assert!(ledger.get("inbox:evt-old").is_some());

        // 4. Resuming or Queued items are never settled by Idle even for matching boot/generation.
        ledger
            .record_item(WorkLedgerItem {
                id: "session:s-resuming".into(),
                origin: WorkOrigin::Desktop,
                item: WorkItemKind::DesktopTurn {
                    session_id: "s-resuming".into(),
                    workspace: "/ws".into(),
                    turn_id: Some("t-resuming".into()),
                    boot_id: Some("boot-new".into()),
                    sidecar_generation: Some(3),
                },
                state: WorkItemState::Resuming {
                    attempt_no: 1,
                    continuation_id: "cont-1".into(),
                },
                created_at_ms: 1_000,
                updated_at_ms: 1_000,
            })
            .unwrap();
        ledger
            .record_item(WorkLedgerItem {
                id: "session:s-queued".into(),
                origin: WorkOrigin::Desktop,
                item: WorkItemKind::DesktopTurn {
                    session_id: "s-queued".into(),
                    workspace: "/ws".into(),
                    turn_id: Some("t-queued".into()),
                    boot_id: Some("boot-new".into()),
                    sidecar_generation: Some(3),
                },
                state: WorkItemState::Queued,
                created_at_ms: 1_000,
                updated_at_ms: 1_000,
            })
            .unwrap();
        assert_eq!(ledger.settle_session_idle("s-resuming", "boot-new", Some(3), 2_200), 0);
        assert_eq!(ledger.settle_session_idle("s-queued", "boot-new", Some(3), 2_200), 0);
        assert!(ledger.get("session:s-resuming").is_some());
        assert!(ledger.get("session:s-queued").is_some());

        // 5. Same (boot_id, sidecar_generation) normal Running -> Idle settles both DesktopTurn & bound SessionInbox.
        assert_eq!(ledger.settle_session_idle("s-restart", "boot-old", Some(7), 2_300), 2);
        assert!(ledger.get("session:s-restart").is_none());
        assert!(ledger.get("inbox:evt-old").is_none());
    }
}
