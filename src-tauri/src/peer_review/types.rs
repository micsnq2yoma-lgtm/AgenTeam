//! ISS-041 Wave 3A: Canonical types for the host-authoritative `PeerReviewRun`
//! single-writer state machine. Serialized 1:1 with `src/shared/types/peer-review.ts`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const PEER_REVIEW_SCHEMA_VERSION: u32 = 1;
pub const DEFAULT_INACTIVITY_TIMEOUT_MS: u64 = 300_000;
pub const DEFAULT_ROUND1_HARD_TIMEOUT_MS: u64 = 1_800_000;
pub const DEFAULT_ROUND2_HARD_TIMEOUT_MS: u64 = 1_800_000;
pub const DEFAULT_SYNTHESIS_HARD_TIMEOUT_MS: u64 = 900_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerReviewPhase {
    Pending,
    Round1Running,
    Round2Running,
    Synthesizing,
    WaitForUser,
    Decided,
    Cancelled,
    Failed,
}

impl PeerReviewPhase {
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Decided | Self::Cancelled | Self::Failed)
    }

    pub fn is_in_flight(self) -> bool {
        matches!(
            self,
            Self::Pending | Self::Round1Running | Self::Round2Running | Self::Synthesizing
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerReviewRoundMode {
    OneRound,
    TwoRound,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerReviewSeatAttemptStatus {
    Pending,
    Dispatched,
    Running,
    Succeeded,
    Failed,
    Cancelled,
    Interrupted,
}

impl PeerReviewSeatAttemptStatus {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Succeeded | Self::Failed | Self::Cancelled | Self::Interrupted
        )
    }

    pub fn is_non_terminal(self) -> bool {
        matches!(self, Self::Pending | Self::Dispatched | Self::Running)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerReviewWaitingUserActionPolicy {
    #[default]
    AutoDenyContinue,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerReviewPolicyConfig {
    #[serde(default = "default_inactivity_timeout_ms")]
    pub inactivity_timeout_ms: u64,
    #[serde(default = "default_round1_hard_timeout_ms")]
    pub round1_hard_timeout_ms: u64,
    #[serde(default = "default_round2_hard_timeout_ms")]
    pub round2_hard_timeout_ms: u64,
    #[serde(default = "default_synthesis_hard_timeout_ms")]
    pub synthesis_hard_timeout_ms: u64,
    #[serde(default)]
    pub waiting_user_action_policy: PeerReviewWaitingUserActionPolicy,
}

fn default_inactivity_timeout_ms() -> u64 {
    DEFAULT_INACTIVITY_TIMEOUT_MS
}

fn default_round1_hard_timeout_ms() -> u64 {
    DEFAULT_ROUND1_HARD_TIMEOUT_MS
}

fn default_round2_hard_timeout_ms() -> u64 {
    DEFAULT_ROUND2_HARD_TIMEOUT_MS
}

fn default_synthesis_hard_timeout_ms() -> u64 {
    DEFAULT_SYNTHESIS_HARD_TIMEOUT_MS
}

impl Default for PeerReviewPolicyConfig {
    fn default() -> Self {
        Self {
            inactivity_timeout_ms: DEFAULT_INACTIVITY_TIMEOUT_MS,
            round1_hard_timeout_ms: DEFAULT_ROUND1_HARD_TIMEOUT_MS,
            round2_hard_timeout_ms: DEFAULT_ROUND2_HARD_TIMEOUT_MS,
            synthesis_hard_timeout_ms: DEFAULT_SYNTHESIS_HARD_TIMEOUT_MS,
            waiting_user_action_policy: PeerReviewWaitingUserActionPolicy::AutoDenyContinue,
        }
    }
}

fn default_voting_enabled() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerReviewSeatSpec {
    pub seat_id: String,
    pub employee_id: String,
    pub display_name: String,
    pub runtime: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default = "default_voting_enabled")]
    pub voting_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerReviewSeatAttemptState {
    pub attempt: u32,
    pub status: PeerReviewSeatAttemptStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_session_id: Option<String>,
    #[serde(default)]
    pub progress_version: u64,
    #[serde(default)]
    pub last_activity_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(default)]
    pub blind_suspect: bool,
    #[serde(default)]
    pub tool_audit_hits: Vec<String>,
}

impl PeerReviewSeatAttemptState {
    pub fn initial(now_ms: i64) -> Self {
        Self {
            attempt: 1,
            status: PeerReviewSeatAttemptStatus::Pending,
            run_session_id: None,
            progress_version: 0,
            last_activity_at_ms: now_ms,
            started_at_ms: None,
            completed_at_ms: None,
            draft_path: None,
            draft_sha256: None,
            draft_bytes: None,
            error_code: None,
            error_message: None,
            blind_suspect: false,
            tool_audit_hits: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerReviewBallotStance {
    Agree,
    Disagree,
    Abstain,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerReviewBallot {
    pub seat_id: String,
    pub dimension_id: String,
    pub choice: String,
    pub stance: PeerReviewBallotStance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rationale: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerReviewSeatState {
    pub spec: PeerReviewSeatSpec,
    pub ballot_nonce: String,
    pub r1: PeerReviewSeatAttemptState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r2: Option<PeerReviewSeatAttemptState>,
    #[serde(default)]
    pub ballots: Vec<PeerReviewBallot>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerReviewConsensusTier {
    Unanimous,
    ReducedPanel,
    SingleFallback,
    NoValidSeats,
    Split,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerReviewDimensionTally {
    pub dimension_id: String,
    pub vote_counts: BTreeMap<String, u32>,
    pub agree_counts: BTreeMap<String, u32>,
    pub total_ballots: u32,
    pub unanimous: bool,
    pub tied: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended_choice: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostTallySummary {
    pub participating_seats: Vec<String>,
    pub absent_seats: Vec<String>,
    pub consensus_tier: PeerReviewConsensusTier,
    pub dimensions: Vec<PeerReviewDimensionTally>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerReviewSinkTarget {
    R1,
    R2,
    Synthesis,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerReviewDraftRef {
    pub seat_id: String,
    pub round: PeerReviewSinkTarget,
    pub draft_path: String,
    pub sha256: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerReviewCardPayload {
    pub run_id: String,
    pub revision: u64,
    pub consensus_tier: PeerReviewConsensusTier,
    pub participating_seats: Vec<String>,
    pub absent_seats: Vec<String>,
    pub dimensions: Vec<PeerReviewDimensionTally>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary_markdown: Option<String>,
    #[serde(default)]
    pub markdown_fallback: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub structured_data: Option<Value>,
    #[serde(default)]
    pub draft_refs: Vec<PeerReviewDraftRef>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerReviewDecisionAction {
    Confirm,
    RevokeBeforeConsumption,
    AmendAfterConsumption,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerReviewDecisionStatus {
    #[default]
    Pending,
    Decided,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerReviewDecisionState {
    pub status: PeerReviewDecisionStatus,
    #[serde(default)]
    pub consumed: bool,
    #[serde(default)]
    pub selections: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submission_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decided_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_message_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerReviewDecisionHistoryEntry {
    pub submission_id: String,
    pub action: PeerReviewDecisionAction,
    #[serde(default)]
    pub selections: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_note: Option<String>,
    pub revision: u64,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerReviewOutboxStatus {
    Pending,
    Delivered,
    Consumed,
    Superseded,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerReviewDecisionOutboxEntry {
    pub outbox_id: String,
    pub submission_id: String,
    pub action: PeerReviewDecisionAction,
    #[serde(default)]
    pub selections: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_note: Option<String>,
    pub status: PeerReviewOutboxStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_message_id: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerReviewRun {
    pub schema_version: u32,
    pub run_id: String,
    pub caller_session_id: String,
    pub idempotency_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team_id: Option<String>,
    pub round_mode: PeerReviewRoundMode,
    pub phase: PeerReviewPhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interrupted_from: Option<PeerReviewPhase>,
    pub revision: u64,
    pub fence: u64,
    pub assembly_nonce: String,
    #[serde(default)]
    pub policy: PeerReviewPolicyConfig,
    pub seats: Vec<PeerReviewSeatState>,
    pub synthesis: PeerReviewSeatAttemptState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_tally: Option<HostTallySummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card_payload: Option<PeerReviewCardPayload>,
    #[serde(default)]
    pub decision_state: PeerReviewDecisionState,
    #[serde(default)]
    pub decision_history: Vec<PeerReviewDecisionHistoryEntry>,
    #[serde(default)]
    pub outbox: Vec<PeerReviewDecisionOutboxEntry>,
    #[serde(default)]
    pub late_dropped_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancel_reason: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

// --- Request / Response DTOs ---

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePeerReviewRunRequest {
    #[serde(default)]
    pub run_id: Option<String>,
    pub caller_session_id: String,
    pub idempotency_key: String,
    #[serde(default)]
    pub team_id: Option<String>,
    pub round_mode: PeerReviewRoundMode,
    #[serde(default)]
    pub policy: Option<PeerReviewPolicyConfig>,
    pub seats: Vec<PeerReviewSeatSpec>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePeerReviewRunResult {
    pub created: bool,
    pub run: PeerReviewRun,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSeatStateRequest {
    pub target: PeerReviewSinkTarget,
    #[serde(default)]
    pub seat_id: Option<String>,
    pub attempt: u32,
    pub fence: u64,
    #[serde(default)]
    pub status: Option<PeerReviewSeatAttemptStatus>,
    #[serde(default)]
    pub run_session_id: Option<String>,
    #[serde(default)]
    pub progress_version: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvanceRunRequest {
    pub fence: u64,
    pub target_phase: PeerReviewPhase,
    #[serde(default)]
    pub retry_seat_id: Option<String>,
    #[serde(default)]
    pub retry_target: Option<PeerReviewSinkTarget>,
    #[serde(default)]
    pub allow_same_payload: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SinkTerminalStatus {
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerReviewSinkRequest {
    pub target: PeerReviewSinkTarget,
    #[serde(default)]
    pub seat_id: Option<String>,
    pub attempt: u32,
    pub fence: u64,
    pub terminal_status: SinkTerminalStatus,
    #[serde(default)]
    pub raw_content: Option<String>,
    #[serde(default)]
    pub error_code: Option<String>,
    #[serde(default)]
    pub error_message: Option<String>,
    #[serde(default)]
    pub blind_suspect: bool,
    #[serde(default)]
    pub tool_audit_hits: Vec<String>,
    #[serde(default)]
    pub ballots: Vec<PeerReviewBallot>,
    #[serde(default)]
    pub card_payload: Option<Value>,
    #[serde(default)]
    pub markdown_report: Option<String>,
    #[serde(default)]
    pub markdown_fallback: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerReviewSinkResult {
    pub accepted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub current_fence: u64,
    pub revision: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run: Option<PeerReviewRun>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelPeerReviewRunRequest {
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelPeerReviewRunResult {
    pub run: PeerReviewRun,
    pub in_flight_run_session_ids: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitDecisionRequest {
    pub run_id: String,
    pub expected_revision: u64,
    pub submission_id: String,
    pub action: PeerReviewDecisionAction,
    #[serde(default)]
    pub selections: BTreeMap<String, String>,
    #[serde(default)]
    pub custom_note: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxAckRequest {
    pub outbox_id: String,
    #[serde(default)]
    pub dispatch_message_id: Option<String>,
    #[serde(default)]
    pub mark_consumed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerReviewError {
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_revision: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_fence: Option<u64>,
}

impl PeerReviewError {
    pub fn bad_request(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            current_revision: None,
            current_fence: None,
        }
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::bad_request("run_not_found", message)
    }

    pub fn revision_conflict(current_revision: u64) -> Self {
        Self {
            code: "revision_conflict",
            message: format!("Revision conflict; current revision is {current_revision}"),
            current_revision: Some(current_revision),
            current_fence: None,
        }
    }

    pub fn stale_fence(current_fence: u64) -> Self {
        Self {
            code: "stale_fence",
            message: format!("Stale fence; current fence is {current_fence}"),
            current_revision: None,
            current_fence: Some(current_fence),
        }
    }

    pub fn storage(message: impl Into<String>) -> Self {
        Self::bad_request("storage_error", message)
    }
}

impl std::fmt::Display for PeerReviewError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}
