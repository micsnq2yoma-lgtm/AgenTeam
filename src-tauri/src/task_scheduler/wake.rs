use super::*;
use crate::wake_policy::{evaluate, Decision, Signal, WakeInput, WakeTarget};
use std::sync::{LazyLock, Mutex};

#[derive(Clone, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    counts: HashMap<String, u64>,
    last_reason: String,
    at_ms: u64,
    until_ms: Option<u64>,
}

static ACTIVITY: LazyLock<Mutex<HashMap<String, Activity>>> = LazyLock::new(Default::default);
pub(crate) fn snapshot(id: &str) -> Option<Activity> {
    ACTIVITY
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(id)
        .cloned()
}

fn decide(id: &str, input: &WakeInput) -> Decision {
    record(id, input, evaluate(input))
}

fn record(id: &str, input: &WakeInput, decision: Decision) -> Decision {
    let (action, reason, until) = match decision {
        Decision::Fold { .. } => ("fold", "equivalentPoll", None),
        Decision::Defer { until_ms } => (
            "defer",
            if input.quiet_until_ms == Some(until_ms) {
                "quiet"
            } else if input.cooldown_until_ms == Some(until_ms) {
                "cooldown"
            } else {
                "notBefore"
            },
            Some(until_ms),
        ),
        Decision::Drop { reason } => ("drop", reason, None),
        Decision::Park { reason } => ("park", reason, None),
        Decision::Reject { reason } => ("reject", reason, None),
        _ => return decision,
    };
    let count = {
        let mut map = ACTIVITY
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if map.len() >= 2048 && !map.contains_key(id) {
            if let Some(old) = map
                .iter()
                .min_by_key(|(_, v)| v.at_ms)
                .map(|(id, _)| id.clone())
            {
                map.remove(&old);
            }
        }
        let a = map.entry(id.into()).or_default();
        a.at_ms = input.now_ms;
        a.until_ms = until;
        a.last_reason = format!("{action}.{reason}");
        let count = a.counts.entry(a.last_reason.clone()).or_default();
        *count = count.saturating_add(1);
        *count
    };
    ulog_info!(
        "[task-wake] task={} action={} reason={} count={} untilMs={:?}",
        id,
        action,
        reason,
        count,
        until
    );
    decision
}

fn now() -> u64 {
    Utc::now().timestamp_millis().max(0) as u64
}

pub(crate) fn human() {
    // Fail open to the existing interactive path even on a policy regression.
    if !matches!(
        evaluate(&WakeInput::new(Signal::Human, now())),
        Decision::Deliver
    ) {
        ulog_error!("[im] human wake invariant violated; delivering directly");
    }
}

pub(super) fn timer(
    task: &Task,
    cooldown: Option<i64>,
    quiet: Option<DateTime<Utc>>,
    busy: bool,
    blocked: bool,
    started: Instant,
    last_park: &mut Option<&'static str>,
) -> Decision {
    let mut i = WakeInput::new(Signal::Trigger, now());
    i.window_age_ms = Some(started.elapsed().as_millis() as u64);
    i.cooldown_until_ms = cooldown.map(|t| t.max(0) as u64);
    i.quiet_until_ms = quiet.map(|t| t.timestamp_millis().max(0) as u64);
    i.busy = Some(busy);
    i.blocked = Some(blocked);
    let decision = evaluate(&i);
    if let Decision::Park { reason } = decision {
        if last_park.replace(reason) == Some(reason) {
            return decision;
        }
    } else {
        *last_park = None;
    }
    record(&task.id, &i, decision)
}

// One execution window per task. The durable owner advances execution_count;
// this process only holds reservations while that snapshot is current.
#[derive(Clone, Debug, Hash, Eq, PartialEq)]
struct Key {
    team: String,
    source: &'static str,
    target: String,
    rule: String,
    period: u32,
}
#[derive(Default)]
struct Gate {
    windows: HashMap<Key, HashMap<String, bool>>,
}
static GATE: LazyLock<Mutex<Gate>> = LazyLock::new(Default::default);
impl Gate {
    fn reserve(
        &mut self,
        key: &Key,
        queue: &str,
        i: &mut WakeInput,
        limit: Option<u64>,
    ) -> Decision {
        let used = self.windows.get(key).map_or(0, |w| w.len() as u64);
        i.budget = limit.map(|n| n.saturating_sub(used));
        let d = decide(&key.rule, i);
        if matches!(d, Decision::Deliver) {
            self.windows
                .entry(key.clone())
                .or_default()
                .entry(queue.into())
                .or_insert(false);
        }
        d
    }
    fn settle(&mut self, key: &Key, queue: &str, admitted: bool) {
        if let Some(w) = self.windows.get_mut(key) {
            if let Some(charged) = w.get_mut(queue) {
                if admitted {
                    *charged = true;
                } else if !*charged {
                    w.remove(queue);
                }
            }
            if w.is_empty() {
                self.windows.remove(key);
            }
        }
    }
}

pub(super) struct Permit(Key);
impl Permit {
    pub(super) fn reserve(
        task: &Task,
        queue: &str,
        trigger: TaskExecutionTrigger,
        started: Instant,
    ) -> Result<Self, String> {
        let key = Key {
            team: task.workspace_id.clone(),
            source: if task.effective_trigger().is_command() {
                "command"
            } else {
                "always"
            },
            target: crate::task_execution::reused_session(task)
                .unwrap_or(&task.id)
                .into(),
            rule: task.id.clone(),
            period: task.execution_count,
        };
        let mut i = WakeInput::new(Signal::Trigger, now());
        i.window_age_ms = Some(started.elapsed().as_millis() as u64);
        let remaining = task
            .end_conditions
            .as_ref()
            .and_then(|c| c.max_executions)
            .map(|max| u64::from(max.saturating_sub(task.execution_count)));
        // Manual and recovered claims keep the owner's original entitlement.
        let limit = if trigger == TaskExecutionTrigger::Scheduled
            && task.execution_mode == TaskExecutionMode::Recurring
            && task.continuity.external_follow_up.is_none()
        {
            remaining
        } else {
            None
        };
        let d = GATE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .reserve(&key, queue, &mut i, limit);
        if matches!(d, Decision::Deliver) {
            Ok(Self(key))
        } else {
            Err(format!("Task wake admission: {d:?}"))
        }
    }
    pub(super) fn settle(&self, queue: &str, admitted: bool) {
        GATE.lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .settle(&self.0, queue, admitted);
    }
}

#[cfg(test)]
pub(super) fn reserved(id: &str) -> bool {
    GATE.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .windows
        .keys()
        .any(|k| k.rule == id)
}

pub(super) fn confirm(id: &str, queue: &str) {
    let mut gate = GATE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    for (_, w) in gate.windows.iter_mut().filter(|(k, _)| k.rule == id) {
        if let Some(value) = w.get_mut(queue) {
            *value = true;
        }
    }
}
// Only after exact owner settlement; ambiguous executions retain their permit.
pub(super) fn release(id: &str, queue: &str) {
    GATE.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .windows
        .retain(|k, w| {
            if k.rule == id {
                w.remove(queue);
            }
            !w.is_empty()
        });
}

// S3 source contract only. Existing Task rows have neither an equivalence
// assertion nor an employee generation. Never infer either from display names.
#[derive(Default)]
#[allow(dead_code)]
pub(crate) struct FoldStats {
    pub coalesced_count: u64,
    pub last_ms: u64,
}
impl FoldStats {
    #[allow(dead_code)]
    pub(crate) fn try_fold(
        &mut self,
        task: &Task,
        pending: &PendingTaskActivation,
        i: &WakeInput,
        recovery: bool,
    ) -> bool {
        if recovery
            || task.audience != Some(crate::task::TaskAudience::InternalWatcher)
            || task.lease_policy.is_some()
            || task.managed_kind.is_some()
            || pending.invocation_cause != DetectorInvocationCause::Scheduled
            || pending.queue_id.is_some()
            || pending.delivery_state != crate::task_trigger::TaskActivationDeliveryState::Pending
            || !matches!(i.kind, Signal::Trigger)
            || !i.previous.as_ref().is_some_and(|e| {
                e.rule_id == task.id
                    && e.workspace_id == task.workspace_id
                    && e.event_key == pending.event.id
                    && !e.occurrence.is_empty()
            })
        {
            return false;
        }
        if let Decision::Fold { count_delta } = decide(&task.id, i) {
            self.coalesced_count = self.coalesced_count.saturating_add(count_delta.into());
            self.last_ms = i.now_ms;
            return true;
        }
        false
    }
}

pub(crate) struct Employee<'a> {
    pub team: &'a str,
    pub workspace: &'a str,
    pub id: &'a str,
    pub generation: u64,
    pub active: bool,
    pub authorized: bool,
    pub session: &'a str,
}
pub(crate) fn freeze(
    mode: WakeTarget,
    team: &str,
    workspace: &str,
    id: &str,
    generation: u64,
    live: Option<&Employee<'_>>,
) -> Option<String> {
    let session = match mode {
        WakeTarget::FixedSession => id,
        WakeTarget::FollowActiveEmployee => {
            let e = live?;
            if !e.active
                || !e.authorized
                || team.is_empty()
                || workspace.is_empty()
                || id.is_empty()
                || e.team != team
                || e.workspace != workspace
                || e.id != id
                || e.generation != generation
            {
                return None;
            }
            e.session
        }
    };
    (!session.trim().is_empty()).then(|| session.to_owned())
}
#[cfg(test)]
impl Key {
    fn test() -> Self {
        Self {
            team: "t".into(),
            source: "poll",
            rule: "test-budget".into(),
            target: "s".into(),
            period: 1,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn protected_and_discardable_are_distinct() {
        let mut input = WakeInput::new(Signal::Human, 10);
        input.queue_full = Some(true);
        input.busy = Some(true);
        input.quiet_until_ms = Some(20);
        input.discardable = Some(true);
        assert!(matches!(decide("human", &input), Decision::Deliver));
        input.kind = Signal::Trigger;
        input.quiet_until_ms = None;
        input.discardable = None;
        assert!(matches!(decide("watch", &input), Decision::Park { .. }));
        input.discardable = Some(true);
        assert!(matches!(decide("watch", &input), Decision::Drop { .. }));
        assert_eq!(snapshot("watch").unwrap().counts["drop.queueFull"], 1);
    }
    #[test]
    fn frozen_identity_survives_reset() {
        let mut live = Employee {
            team: "t",
            workspace: "w",
            id: "e",
            generation: 1,
            active: true,
            authorized: true,
            session: "old",
        };
        let resolve =
            |e: &Employee| freeze(WakeTarget::FollowActiveEmployee, "t", "w", "e", 1, Some(e));
        let claimed = resolve(&live).unwrap();
        live.session = "new";
        live.generation = 2;
        assert!(resolve(&live).is_none());
        assert_eq!(claimed, "old");
        live.generation = 1;
        live.authorized = false;
        assert!(resolve(&live).is_none());
    }
    #[test]
    fn admission_is_atomic_and_defers_until_latest_boundary() {
        let mut gate = Gate::default();
        let mut input = WakeInput::new(Signal::Trigger, 10);
        input.cooldown_until_ms = Some(20);
        input.quiet_until_ms = Some(30);
        let key = Key::test();
        assert!(matches!(
            gate.reserve(&key, "a", &mut input, Some(1)),
            Decision::Defer { until_ms: 30 }
        ));
        input.now_ms = 30;
        assert!(matches!(
            gate.reserve(&key, "a", &mut input, Some(1)),
            Decision::Deliver
        ));
        assert!(matches!(
            gate.reserve(&key, "b", &mut input, Some(1)),
            Decision::Park { .. }
        ));
        gate.settle(&key, "a", false);
        assert!(matches!(
            gate.reserve(&key, "b", &mut input, Some(1)),
            Decision::Deliver
        ));
        gate.settle(&key, "b", true);
        assert!(matches!(
            gate.reserve(&key, "c", &mut input, Some(1)),
            Decision::Park { .. }
        ));
    }
}
