use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

macro_rules! choices {
    ($name:ident { $($variant:ident),+ }) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
        #[serde(rename_all = "snake_case")]
        pub(super) enum $name { $($variant),+ }
    }
}
choices!(Status {
    NeedsMe,
    InProgress,
    Delivered,
    Archived
});
choices!(Confidence {
    Confirmed,
    Candidate
});
choices!(DecisionKind {
    BusinessChoice,
    RuntimeQuestion,
    Approval,
    ExternalAction
});
choices!(DecisionStatus {
    Pending,
    Confirming,
    Resolved,
    Dismissed
});
choices!(Kind {
    LocalFile,
    Image,
    Url,
    Pr,
    SummaryAnchor
});
choices!(Verification {
    Verified,
    Attached,
    Unavailable
});

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SourceAnchor {
    #[serde(default)]
    pub source_kind: SourceKind,
    #[serde(default)]
    pub goal_id: Option<String>,
    #[serde(default)]
    pub legacy_id: Option<String>,
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub message_id: String,
    #[serde(default)]
    pub turn_id: String,
    #[serde(default)]
    pub quote: String,
    #[serde(default)]
    pub channel_kind: String,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum SourceKind {
    #[default]
    Chat,
    Manual,
    Goal,
    LegacyMigration,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub(super) struct HostTrace {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub merge_keys: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub source_turn_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub suggested_merge_matter_ids: Vec<String>,
    pub pending: BTreeMap<String, String>,
    pub finished: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub completion_order: Vec<String>,
    pub ended: Option<i64>,
    pub blocked: bool,
    pub auto_title: bool,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct DecisionInput {
    pub decision_id: String,
    pub kind: DecisionKind,
    pub prompt: String,
    pub options: Vec<String>,
    pub source_session_id: String,
    pub source_generation: u64,
    pub source_turn_id: String,
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_kind: Option<String>,
    pub expires_at_ms: Option<i64>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MatterDecision {
    #[serde(flatten)]
    pub input: DecisionInput,
    pub status: DecisionStatus,
    pub claimed_action_id: Option<String>,
    pub claimed_revision: Option<u64>,
    pub answer: Option<String>,
    pub resolved_at_ms: Option<i64>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct DeliverableInput {
    pub id: String,
    pub kind: Kind,
    pub label: String,
    pub path_or_url: String,
    pub required: bool,
    pub version: u32,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MatterDeliverable {
    #[serde(flatten)]
    pub input: DeliverableInput,
    pub verification_status: Verification,
    pub verified_at_ms: Option<i64>,
    pub verified_size_bytes: Option<u64>,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub stale: bool,
    #[serde(default)]
    pub versions: Vec<Value>,
    #[serde(default)]
    pub comments: Vec<Value>,
    #[serde(default)]
    pub reviews: Vec<Value>,
    #[serde(default)]
    pub pending_review: Option<Value>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UndoStep {
    pub revision: u64,
    pub manual: bool,
    pub before: BTreeMap<String, Value>,
    pub after: BTreeMap<String, Value>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct MatterDirectBypass {
    pub at_ms: i64,
    pub caller_session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller_employee_id: Option<String>,
    pub target_employee_id: String,
    pub target_session_id: String,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct MatterDispatchStats {
    #[serde(default)]
    pub work_items: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub distinct_workers: Vec<String>,
    #[serde(default)]
    pub round_trips: u32,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MatterRecord {
    pub id: String,
    pub revision: u64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub status: Status,
    pub title: String,
    pub progress_summary: String,
    pub team_id: String,
    pub workspace_id: String,
    pub owner_employee_id: String,
    pub participant_employee_ids: Vec<String>,
    pub initiative_id: Option<String>,
    pub source_anchor: SourceAnchor,
    pub locked_fields: Vec<String>,
    pub decisions: Vec<MatterDecision>,
    pub deliverables: Vec<MatterDeliverable>,
    pub require_human_acceptance: bool,
    pub accepted_at_ms: Option<i64>,
    pub linked_watcher_task_ids: Vec<String>,
    #[serde(default)]
    pub external_waits: Vec<ExternalWait>,
    #[serde(default)]
    pub snoozed_until_ms: Option<i64>,
    pub watcher_generations: BTreeMap<String, u64>,
    pub confidence_tier: Confidence,
    pub expires_at_ms: Option<i64>,
    pub undo_history: Vec<UndoStep>,
    #[serde(default)]
    pub host_trace: Option<HostTrace>,
    #[serde(default)]
    pub revision_of_matter_id: Option<String>,
    #[serde(default)]
    pub review_gate: ReviewGate,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub direct_bypasses: Vec<MatterDirectBypass>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_stats: Option<MatterDispatchStats>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct ReviewGate {
    pub enabled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Create {
    pub expected_revision: u64,
    pub title: String,
    #[serde(default)]
    pub progress_summary: String,
    pub team_id: String,
    pub workspace_id: String,
    pub owner_employee_id: String,
    #[serde(default)]
    pub participant_employee_ids: Vec<String>,
    pub initiative_id: Option<String>,
    pub source_anchor: SourceAnchor,
    #[serde(default)]
    pub require_human_acceptance: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Mutation {
    pub id: String,
    pub expected_revision: u64,
    pub patch: Option<BTreeMap<String, Value>>,
    pub decision: Option<DecisionInput>,
    pub decision_id: Option<String>,
    pub deliverable: Option<DeliverableInput>,
    pub target_revision: Option<u64>,
    pub deliverable_id: Option<String>,
}

/// Produced by the management route only, never deserialized from a CLI body.
pub(crate) struct WatcherGrant {
    pub task_id: String,
    pub workspace: String,
    pub generation: u64,
    pub parents: Vec<String>,
}
pub(crate) struct Caller {
    pub delegated: bool,
    pub bound_only: bool,
    pub employee_ids: Vec<String>,
    pub watcher: Option<WatcherGrant>,
    pub actor_session_id: String,
    pub actor_turn_id: String,
    pub session_id: String,
    pub turn_id: String,
    pub team_id: String,
    pub channel_kind: String,
    pub generation: u64,
}

choices!(WaitKind { External, Time });

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct WaitInput {
    pub wait_key: String,
    pub kind: WaitKind,
    pub r#ref: String,
    pub reason: String,
    pub not_before_ms: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExternalWait {
    #[serde(flatten)]
    pub input: WaitInput,
    pub wait_id: String,
    pub added_revision: u64,
    pub since_ms: i64,
    pub declared_by_session_id: String,
    pub declared_in_turn_id: String,
}
