export type PeerReviewPhase =
  | 'pending'
  | 'round1_running'
  | 'round2_running'
  | 'synthesizing'
  | 'wait_for_user'
  | 'decided'
  | 'cancelled'
  | 'failed';

export type PeerReviewRoundMode = 'one_round' | 'two_round';

export type PeerReviewSeatAttemptStatus =
  | 'pending'
  | 'dispatched'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export type PeerReviewWaitingUserActionPolicy = 'auto_deny_continue';

export interface PeerReviewPolicyConfig {
  inactivityTimeoutMs: number;
  round1HardTimeoutMs: number;
  round2HardTimeoutMs: number;
  synthesisHardTimeoutMs: number;
  waitingUserActionPolicy: PeerReviewWaitingUserActionPolicy;
}

export interface PeerReviewSeatSpec {
  seatId: string;
  employeeId: string;
  displayName: string;
  runtime: string;
  providerId?: string | null;
  modelId?: string | null;
  votingEnabled: boolean;
  roleLabel?: string | null;
}

export interface PeerReviewSeatAttemptState {
  attempt: number;
  status: PeerReviewSeatAttemptStatus;
  runSessionId?: string | null;
  progressVersion: number;
  lastActivityAtMs: number;
  startedAtMs?: number | null;
  completedAtMs?: number | null;
  draftPath?: string | null;
  draftSha256?: string | null;
  draftBytes?: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  blindSuspect: boolean;
  toolAuditHits: string[];
}

export type PeerReviewBallotStance = 'agree' | 'disagree' | 'abstain';

export interface PeerReviewBallot {
  seatId: string;
  dimensionId: string;
  choice: string;
  stance: PeerReviewBallotStance;
  rationale?: string | null;
}

export interface PeerReviewSeatState {
  spec: PeerReviewSeatSpec;
  ballotNonce: string;
  r1: PeerReviewSeatAttemptState;
  r2?: PeerReviewSeatAttemptState | null;
  ballots: PeerReviewBallot[];
}

export type PeerReviewConsensusTier =
  | 'unanimous'
  | 'reduced_panel'
  | 'single_fallback'
  | 'no_valid_seats'
  | 'split';

export interface PeerReviewDimensionTally {
  dimensionId: string;
  voteCounts: Record<string, number>;
  agreeCounts: Record<string, number>;
  totalBallots: number;
  unanimous: boolean;
  tied: boolean;
  recommendedChoice?: string | null;
}

export interface HostTallySummary {
  participatingSeats: string[];
  absentSeats: string[];
  consensusTier: PeerReviewConsensusTier;
  dimensions: PeerReviewDimensionTally[];
}

export interface PeerReviewDraftRef {
  seatId: string;
  round: 'r1' | 'r2' | 'synthesis';
  draftPath: string;
  sha256: string;
  bytes: number;
}

export interface PeerReviewCardPayload {
  runId: string;
  revision: number;
  consensusTier: PeerReviewConsensusTier;
  participatingSeats: string[];
  absentSeats: string[];
  dimensions: PeerReviewDimensionTally[];
  summaryMarkdown?: string | null;
  markdownFallback: boolean;
  structuredData?: Record<string, unknown> | null;
  draftRefs: PeerReviewDraftRef[];
}

export type PeerReviewDecisionAction =
  | 'confirm'
  | 'revoke_before_consumption'
  | 'amend_after_consumption';

export type PeerReviewDecisionStatus = 'pending' | 'decided';

export interface PeerReviewDecisionState {
  status: PeerReviewDecisionStatus;
  consumed: boolean;
  selections: Record<string, string>;
  customNote?: string | null;
  submissionId?: string | null;
  decidedAtMs?: number | null;
  dispatchMessageId?: string | null;
}

export interface PeerReviewDecisionHistoryEntry {
  submissionId: string;
  action: PeerReviewDecisionAction;
  selections: Record<string, string>;
  customNote?: string | null;
  revision: number;
  createdAtMs: number;
}

export type PeerReviewOutboxStatus = 'pending' | 'delivered' | 'consumed' | 'superseded';

export interface PeerReviewDecisionOutboxEntry {
  outboxId: string;
  submissionId: string;
  action: PeerReviewDecisionAction;
  selections: Record<string, string>;
  customNote?: string | null;
  status: PeerReviewOutboxStatus;
  dispatchMessageId?: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface PeerReviewRun {
  schemaVersion: number;
  runId: string;
  callerSessionId: string;
  idempotencyKey: string;
  teamId?: string | null;
  roundMode: PeerReviewRoundMode;
  phase: PeerReviewPhase;
  interruptedFrom?: PeerReviewPhase | null;
  revision: number;
  fence: number;
  assemblyNonce: string;
  policy: PeerReviewPolicyConfig;
  seats: PeerReviewSeatState[];
  synthesis: PeerReviewSeatAttemptState;
  hostTally?: HostTallySummary | null;
  cardPayload?: PeerReviewCardPayload | null;
  decisionState: PeerReviewDecisionState;
  decisionHistory: PeerReviewDecisionHistoryEntry[];
  outbox: PeerReviewDecisionOutboxEntry[];
  lateDroppedCount: number;
  cancelReason?: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export const PEER_REVIEW_MIN_SEATS_REQUIRED = 'PEER_REVIEW_MIN_SEATS_REQUIRED';
export const PEER_REVIEW_INVALID_SEAT_SELECTION = 'PEER_REVIEW_INVALID_SEAT_SELECTION';

export interface CreatePeerReviewRunRequest {
  runId?: string;
  callerSessionId: string;
  idempotencyKey: string;
  teamId?: string;
  roundMode: PeerReviewRoundMode;
  policy?: Partial<PeerReviewPolicyConfig>;
  seats: PeerReviewSeatSpec[];
  /** Optional explicit participating employee IDs for this run (deduplicated; must belong to `teamId` and have >= 2 effective seats). */
  selectedSeatEmployeeIds?: string[];
}

export interface CreatePeerReviewRunResponse {
  ok: boolean;
  created: boolean;
  run: PeerReviewRun;
}

export interface PeerReviewSinkRequest {
  target: 'r1' | 'r2' | 'synthesis';
  seatId?: string;
  attempt: number;
  fence: number;
  terminalStatus: 'succeeded' | 'failed' | 'cancelled';
  rawContent?: string;
  errorCode?: string;
  errorMessage?: string;
  blindSuspect?: boolean;
  toolAuditHits?: string[];
  ballots?: PeerReviewBallot[];
  cardPayload?: Record<string, unknown>;
  markdownReport?: string;
  markdownFallback?: boolean;
}

export interface PeerReviewSinkResponse {
  ok: boolean;
  accepted: boolean;
  reason?: 'stale_fence' | 'attempt_mismatch' | 'terminal_phase' | 'seat_not_found';
  currentFence: number;
  revision: number;
  run?: PeerReviewRun;
}

export interface SubmitPeerReviewDecisionRequest {
  runId: string;
  expectedRevision: number;
  submissionId: string;
  action: PeerReviewDecisionAction;
  selections: Record<string, string>;
  customNote?: string;
}

export interface CancelPeerReviewRunResponse {
  ok: boolean;
  run: PeerReviewRun;
  inFlightRunSessionIds: string[];
}
