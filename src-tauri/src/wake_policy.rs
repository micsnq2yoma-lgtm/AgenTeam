//! Pure scheduling decisions. Host owns clocks, reservations, and delivery.
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
pub enum WakeTarget {
    FixedSession,
    FollowActiveEmployee,
}

#[derive(Debug, Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum Signal {
    Human,
    Reply,
    Continue,
    Trigger,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Window {
    quiet_ms: u64,
    max_wait_ms: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Inbox {
    idle: Window,
    busy: Window,
    hard_limit_ms: u64,
    max_batch: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Priority {
    human: u8,
    reply: u8,
    r#continue: u8,
    trigger: u8,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Policy {
    priority: Priority,
    inbox: Inbox,
}

fn policy() -> Policy {
    serde_json::from_str(include_str!("../../src/shared/wake-policy.v1.json"))
        .expect("invalid embedded wake policy")
}

pub fn priority(kind: Signal) -> u8 {
    let p = policy().priority;
    match kind {
        Signal::Human => p.human,
        Signal::Reply => p.reply,
        Signal::Continue => p.r#continue,
        Signal::Trigger => p.trigger,
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventIdentity {
    pub team_id: String,
    pub workspace_id: String,
    pub account_scope: String,
    pub source_namespace: String,
    pub rule_id: String,
    pub auth_version: String,
    pub target: String,
    pub occurrence: String,
    pub event_key: String,
    pub source: String,
    pub fold_key: Option<String>,
    pub dispatched: bool,
}

/// Nonnegative JS safe integers. Monotonic age, UTC deadlines.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakeInput {
    pub kind: Signal,
    pub now_ms: u64,
    pub has_inbox_meta: Option<bool>,
    pub reply_type: Option<String>,
    pub pending_count: Option<u64>,
    pub window_age_ms: Option<u64>,
    pub max_wait_ms: Option<u64>,
    pub quiet_ms: Option<u64>,
    pub remaining_ms: Option<u64>,
    pub reserve_ms: Option<u64>,
    pub remaining_waits: Option<u64>,
    pub not_before_ms: Option<u64>,
    pub expires_at_ms: Option<u64>,
    pub cooldown_until_ms: Option<u64>,
    pub quiet_until_ms: Option<u64>,
    pub budget: Option<u64>,
    pub busy: Option<bool>,
    pub blocked: Option<bool>,
    pub queue_full: Option<bool>,
    pub discardable: Option<bool>,
    pub current: Option<EventIdentity>,
    pub previous: Option<EventIdentity>,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Decision {
    Deliver,
    Direct {
        flush_pending_before: bool,
    },
    Flush {
        flush_pending_before: bool,
    },
    Batch {
        wait_ms: u64,
        flush_pending_before: bool,
    },
    ResolveWait {
        emit_continue: bool,
    },
    Reject {
        reason: &'static str,
    },
    Drop {
        reason: &'static str,
    },
    Park {
        reason: &'static str,
    },
    Duplicate,
    Fold {
        count_delta: u8,
    },
    Defer {
        until_ms: u64,
    },
}

impl WakeInput {
    pub(crate) fn new(kind: Signal, now_ms: u64) -> Self {
        Self {
            kind,
            now_ms,
            has_inbox_meta: None,
            reply_type: None,
            pending_count: None,
            window_age_ms: None,
            max_wait_ms: None,
            quiet_ms: None,
            remaining_ms: None,
            reserve_ms: None,
            remaining_waits: None,
            not_before_ms: None,
            expires_at_ms: None,
            cooldown_until_ms: None,
            quiet_until_ms: None,
            budget: None,
            busy: None,
            blocked: None,
            queue_full: None,
            discardable: None,
            current: None,
            previous: None,
        }
    }
}

fn reply(i: &WakeInput) -> Decision {
    let inbox = policy().inbox;
    let defaults = if i.busy == Some(true) {
        inbox.busy
    } else {
        inbox.idle
    };
    let max = i
        .max_wait_ms
        .unwrap_or(defaults.max_wait_ms)
        .min(inbox.hard_limit_ms)
        .min(15000);
    let left = max.saturating_sub(i.window_age_ms.unwrap_or_default());
    let pending = i.pending_count.unwrap_or_default();
    if i.has_inbox_meta == Some(true)
        || i.reply_type.as_deref() != Some("passive")
        || max == 0
        || i.remaining_ms
            .is_some_and(|ms| ms < i.reserve_ms.unwrap_or_default().saturating_add(left))
    {
        return Decision::Direct {
            flush_pending_before: pending > 0,
        };
    }
    let wait_ms = left.min(i.quiet_ms.unwrap_or(defaults.quiet_ms));
    if pending >= inbox.max_batch.saturating_sub(1) || wait_ms == 0 {
        return Decision::Flush {
            flush_pending_before: false,
        };
    }
    Decision::Batch {
        wait_ms,
        flush_pending_before: false,
    }
}

fn match_event(a: &EventIdentity, b: &EventIdentity) -> Option<Decision> {
    if a.team_id != b.team_id
        || a.workspace_id != b.workspace_id
        || a.account_scope != b.account_scope
        || a.source_namespace != b.source_namespace
        || a.rule_id != b.rule_id
        || a.auth_version != b.auth_version
        || a.target != b.target
        || a.occurrence != b.occurrence
        || a.source != b.source
    {
        return None;
    }
    if !a.event_key.is_empty() && a.event_key == b.event_key {
        return Some(Decision::Duplicate);
    }
    if a.source == "poll"
        && !a.dispatched
        && !b.dispatched
        && a.fold_key.as_ref().is_some_and(|k| !k.is_empty())
        && a.fold_key == b.fold_key
    {
        return Some(Decision::Fold { count_delta: 1 });
    }
    None
}

pub(crate) fn park_continuation(busy: bool, blocked: bool) -> bool {
    let signal = WakeInput {
        kind: Signal::Continue,
        now_ms: chrono::Utc::now().timestamp_millis().max(0) as u64,
        busy: Some(busy),
        blocked: Some(blocked),
        has_inbox_meta: None,
        reply_type: None,
        pending_count: None,
        window_age_ms: None,
        max_wait_ms: None,
        quiet_ms: None,
        remaining_ms: None,
        reserve_ms: None,
        remaining_waits: None,
        not_before_ms: None,
        expires_at_ms: None,
        cooldown_until_ms: None,
        quiet_until_ms: None,
        budget: None,
        queue_full: None,
        discardable: None,
        current: None,
        previous: None,
    };
    matches!(evaluate(&signal), Decision::Park { .. })
}

pub fn evaluate(i: &WakeInput) -> Decision {
    use Decision::*;
    match i.kind {
        Signal::Human => return Deliver,
        Signal::Reply => return reply(i),
        Signal::Continue => {}
        Signal::Trigger => {
            if let Some(n) = i.remaining_waits {
                return ResolveWait {
                    emit_continue: n == 0,
                };
            }
            let start = i.not_before_ms.unwrap_or_default();
            if i.expires_at_ms.is_some_and(|end| end < start) {
                return Reject {
                    reason: "invalidInterval",
                };
            }
            let can_drop = i.discardable == Some(true)
                && i.current.as_ref().is_none_or(|a| a.source == "poll");
            if i.expires_at_ms.is_some_and(|end| i.now_ms >= end) {
                return if can_drop {
                    Drop { reason: "expired" }
                } else {
                    Reject { reason: "expired" }
                };
            }
            if let (Some(a), Some(b)) = (&i.current, &i.previous) {
                if let Some(result) = match_event(a, b) {
                    return result;
                }
            }
            let until_ms = start
                .max(i.cooldown_until_ms.unwrap_or_default())
                .max(i.quiet_until_ms.unwrap_or_default());
            if until_ms > i.now_ms {
                return Defer { until_ms };
            }
            if i.queue_full == Some(true) || i.budget == Some(0) {
                let reason = if i.queue_full == Some(true) {
                    "queueFull"
                } else {
                    "budget"
                };
                return if can_drop {
                    Drop { reason }
                } else {
                    Park { reason }
                };
            }
        }
    }
    if i.blocked == Some(true) {
        Park { reason: "blocked" }
    } else if i.busy == Some(true) {
        Park { reason: "busy" }
    } else {
        Deliver
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn limits() {
        let p = policy();
        assert_eq!(p.inbox.hard_limit_ms, 15000);
        assert!(p.inbox.idle.max_wait_ms <= 15000 && p.inbox.busy.max_wait_ms <= 15000);
        assert_eq!(
            [
                Signal::Human,
                Signal::Reply,
                Signal::Continue,
                Signal::Trigger
            ]
            .map(priority),
            [4, 3, 2, 1]
        );
    }
    #[test]
    fn parity() {
        let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!(
            "../../src/shared/fixtures/wake-policy-parity.json"
        ))
        .unwrap();
        assert!(cases.len() >= 30);
        for case in cases {
            let input = serde_json::from_value(case["input"].clone()).unwrap();
            assert_eq!(
                serde_json::to_value(evaluate(&input)).unwrap(),
                case["expected"],
                "{case}"
            );
        }
    }
}
