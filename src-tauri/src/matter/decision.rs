//! Why each host signal did or did not become a matter.
//!
//! Diagnostics only: rows live in memory, never grant a capability and never
//! change an admission result. A row holds opaque identities plus closed enums,
//! so user text, file contents and account names have no field to land in.
use super::ipc;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, VecDeque};
use std::sync::{Mutex, PoisonError};

const CAPACITY: usize = 200;
const ALARM_AFTER: u32 = 10;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Signal {
    Dispatch,
    Goal,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Outcome {
    Created,
    Attached,
    Rejected,
    Suppressed,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Reason {
    // The turn or message is not allowed to open a matter.
    AutomationTurn,
    ChannelUnverified,
    CrossTeam,
    DesktopUnattended,
    GoalContinuation,
    GoalInactive,
    GroupChat,
    HopLimit,
    InternalReceipt,
    MeetingSession,
    NetworkTarget,
    NoReplyExpected,
    NotInternalSession,
    OwnerUnverified,
    SelfTarget,
    SourceSuppressed,
    SystemSession,
    // The request never reached its target.
    DeliveryFailed,
    // The host lost track of work it should have been able to register.
    AlreadyLinked,
    AnchorMismatch,
    CallerUnresolved,
    FreshSession,
    HostUnavailable,
    IdentityConflict,
    InvalidInput,
    NoTitle,
    OriginUnreported,
    OwnerAmbiguous,
    OwnerMissing,
    ScheduledSession,
    SenderMismatch,
    SessionAmbiguous,
    SessionStoreUnreadable,
    SessionUnknown,
    SourceArchived,
    SourceExpired,
    SourceMessageMissing,
    SourceTurnMissing,
    StoreError,
    StoreUnavailable,
    TargetUnregistered,
    TeamUnresolved,
    TranscriptUnreadable,
    TurnMissing,
    Unclassified,
}

impl Reason {
    /// Refusals the product wants. They say nothing about a broken pipeline.
    fn intended(self) -> bool {
        self <= Reason::DeliveryFailed
    }

    pub(crate) fn from_mint(reason: &str) -> Self {
        match reason {
            "delegation_ineligible_message" => Self::NotInternalSession,
            "caller_sidecar_unresolved" => Self::CallerUnresolved,
            "delegation_sender_mismatch" => Self::SenderMismatch,
            "delegation_hop_limit" => Self::HopLimit,
            "group_chat_blocked" => Self::GroupChat,
            "desktop_unattended" => Self::DesktopUnattended,
            "automation_cannot_delegate" => Self::AutomationTurn,
            "delegation_not_minted_origin_unknown" => Self::OriginUnreported,
            "workspace_identity_unresolved" => Self::TeamUnresolved,
            _ => Self::Unclassified,
        }
    }

    /// Store and transcript errors may quote paths or content. Only a known
    /// code leaves this function; anything else becomes `fallback`.
    pub(crate) fn from_error(error: &str, fallback: Self) -> Self {
        match error {
            "Source suppressed by undo" => Self::SourceSuppressed,
            "Source archived" => Self::SourceArchived,
            "Matter not found" => Self::SourceExpired,
            "Source turn missing" => Self::SourceTurnMissing,
            "Source message missing" => Self::SourceMessageMissing,
            "No safe quote" => Self::NoTitle,
            "Message anchor does not match the original turn" => Self::AnchorMismatch,
            "Invalid session identity" => Self::SessionUnknown,
            "Invalid new matter" => Self::InvalidInput,
            _ if error.starts_with("Conflicting host identity") => Self::IdentityConflict,
            _ => fallback,
        }
    }
}

/// The identities of one signal, fixed before anyone decides about it.
#[derive(Clone, Debug)]
pub(crate) struct Trace {
    pub(crate) signal: Signal,
    pub(crate) merge_key: String,
    pub(crate) session_id: Option<String>,
    pub(crate) turn_id: Option<String>,
    pub(crate) team_id: Option<String>,
    /// The host proved that a person started this turn.
    pub(crate) human: bool,
}

impl Trace {
    pub(crate) fn reject(&self, reason: Reason) {
        self.record(Outcome::Rejected, Some(reason), None);
    }

    pub(crate) fn undelivered(&self) {
        self.record(Outcome::Failed, Some(Reason::DeliveryFailed), None);
    }

    pub(crate) fn record(&self, outcome: Outcome, reason: Option<Reason>, matter: Option<&str>) {
        let pushed = log().push(Row::new(self, outcome, reason, matter));
        let Some((row, alarm)) = pushed else { return };
        let reason = row.reason.map_or("-".into(), |r| code(&r));
        crate::ulog_info!(
            "matter.trigger.decision signal={} outcome={} reason={} matterId={} mergeKey={}",
            code(&row.signal), code(&row.outcome), reason,
            row.matter_id.as_deref().unwrap_or("-"), row.merge_key;
            session_id = row.session_id.as_deref().unwrap_or("-"),
            turn_id = row.turn_id.as_deref().unwrap_or("-")
        );
        if alarm {
            crate::ulog_warn!(
                "matter.trigger.blackhole misses={} lastReason={}",
                ALARM_AFTER,
                reason
            );
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    at_ms: i64,
    signal: Signal,
    outcome: Outcome,
    reason: Option<Reason>,
    matter_id: Option<String>,
    session_id: Option<String>,
    turn_id: Option<String>,
    merge_key: String,
    #[serde(skip)]
    team_id: Option<String>,
    #[serde(skip)]
    human: bool,
}

impl Row {
    fn new(trace: &Trace, outcome: Outcome, reason: Option<Reason>, matter: Option<&str>) -> Self {
        Self {
            at_ms: super::now(),
            signal: trace.signal,
            outcome,
            reason,
            matter_id: matter.map(opaque),
            session_id: trace.session_id.as_deref().map(opaque),
            turn_id: trace.turn_id.as_deref().map(opaque),
            merge_key: opaque(&trace.merge_key),
            team_id: trace.team_id.clone(),
            human: trace.human,
        }
    }

    fn landed(&self) -> bool {
        matches!(self.outcome, Outcome::Created | Outcome::Attached)
    }
}

// Some identities arrive in a request body. Never let one carry prose.
fn opaque(id: &str) -> String {
    let safe = !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_:.".contains(&b));
    if safe { id } else { "invalid" }.into()
}

fn code(value: &impl Serialize) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default()
}

struct Log {
    rows: VecDeque<Row>,
    misses: u32,
}

impl Log {
    const fn new() -> Self {
        Self {
            rows: VecDeque::new(),
            misses: 0,
        }
    }

    // A goal is reported again on every activity update of its turn. Once it
    // has landed, or failed the same way, there is nothing new to say.
    fn repeated(&self, key: &str, outcome: Outcome, reason: Option<Reason>) -> bool {
        self.rows.iter().any(|r| {
            r.signal == Signal::Goal
                && r.merge_key == key
                && (r.landed() || (r.outcome == outcome && r.reason == reason))
        })
    }

    fn push(&mut self, row: Row) -> Option<(Row, bool)> {
        if row.signal == Signal::Goal && self.repeated(&row.merge_key, row.outcome, row.reason) {
            return None;
        }
        let mut alarm = false;
        if row.signal == Signal::Dispatch && row.human {
            if row.landed() {
                self.misses = 0;
            } else if !row.reason.is_some_and(Reason::intended) {
                self.misses = self.misses.saturating_add(1);
                alarm = self.misses == ALARM_AFTER;
            }
        }
        if self.rows.len() == CAPACITY {
            self.rows.pop_front();
        }
        self.rows.push_back(row.clone());
        Some((row, alarm))
    }

    fn report(&self, team: &str) -> Value {
        let rows: Vec<_> = self
            .rows
            .iter()
            .rev()
            .filter(|r| r.team_id.as_deref() == Some(team))
            .collect();
        let mut outcomes = BTreeMap::new();
        let mut reasons = BTreeMap::new();
        for row in &rows {
            *outcomes.entry(code(&row.outcome)).or_insert(0) += 1;
            if let Some(reason) = row.reason {
                *reasons.entry(code(&reason)).or_insert(0) += 1;
            }
        }
        json!({
            "decisions": rows,
            "outcomeCounts": outcomes,
            "reasonCounts": reasons,
            "unattributed": self.rows.iter().filter(|r| r.team_id.is_none()).count(),
            "consecutiveMisses": self.misses,
        })
    }
}

static LOG: Mutex<Log> = Mutex::new(Log::new());

fn log() -> std::sync::MutexGuard<'static, Log> {
    LOG.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Lets a frequently reported goal skip the identity lookup for a known answer.
pub(crate) fn goal_known(goal_key: &str, reason: Reason) -> bool {
    log().repeated(&opaque(goal_key), Outcome::Rejected, Some(reason))
}

/// Another team's rows are only counted, never shown.
pub(crate) fn diagnose(team: &str) -> Value {
    let mut report = log().report(team);
    report["store"] = ipc::status(team);
    report
}

#[cfg(test)]
#[path = "decision_tests.rs"]
mod tests;
