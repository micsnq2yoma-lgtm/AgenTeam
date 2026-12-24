export const MATTER_COMMANDS = [
  'list', 'get', 'create', 'update', 'ask-decision', 'add-deliverable', 'wait-set', 'wait-clear', 'deliver', 'undo', 'diagnose',
] as const;

export type MatterCommand = typeof MATTER_COMMANDS[number];
export type MatterStatus = 'needs_me' | 'in_progress' | 'delivered' | 'archived';
export interface MatterSourceAnchor {
  sourceKind?: 'chat' | 'manual' | 'goal' | 'legacy_migration';
  goalId?: string | null;
  legacyId?: string | null;
  sessionId: string;
  messageId: string;
  turnId: string;
  quote: string;
  channelKind: 'desktop' | 'im_private' | 'im_group';
}

export interface MatterDecisionInput {
  decisionId: string;
  kind: 'business_choice' | 'runtime_question' | 'approval' | 'external_action';
  prompt: string;
  options: string[];
  sourceSessionId: string;
  sourceGeneration: number;
  sourceTurnId: string;
  requestId: string;
  expiresAtMs?: number | null;
}

export interface MatterDecision extends MatterDecisionInput {
  status: 'pending' | 'confirming' | 'resolved' | 'dismissed';
  claimedActionId: string | null;
  claimedRevision: number | null;
  answer: string | null;
  resolvedAtMs: number | null;
}

export interface MatterDeliverableInput {
  id: string;
  kind: 'local_file' | 'image' | 'url' | 'pr' | 'summary_anchor';
  label: string;
  pathOrUrl: string;
  required: boolean;
  version: number;
}

export interface MatterDeliverable extends MatterDeliverableInput {
  sha256?: string | null;
  stale?: boolean;
  versions?: { version: number; sha256: string; bytes: number; hasText: boolean; pathOrUrl?: string; producerSessionId?: string }[];
  comments?: { id: string; deliverableId: string; version: number; sha256: string; body: string; author: string;
    excerpt: string; createdAt: number; startLine?: number | null; endLine?: number | null; status: 'open' | 'resolved' }[];
  reviews?: { requestId: string; reviewerSessionId: string; reviewerModel: string; isolationMode: 'independent_review' | 'host_isolated_blind';
    version: number; sha256: string; deliverableId: string; summary: string; verdict: 'PASS' | 'BLOCK'; stale: boolean; recordedAt: number }[];
  pendingReview?: { requestId: string } | null;
  verificationStatus: 'verified' | 'attached' | 'unavailable';
  verifiedAtMs: number | null;
  verifiedSizeBytes: number | null;
}

export interface MatterFields {
  title: string;
  progressSummary: string;
  ownerEmployeeId: string;
  participantEmployeeIds: string[];
  initiativeId: string | null;
  requireHumanAcceptance: boolean;
}

export interface MatterWaitInput {
  waitKey: string;
  kind: 'external' | 'time';
  ref: string;
  reason: string;
  notBeforeMs?: number | null;
}
export interface ExternalWait extends MatterWaitInput {
  waitId: string;
  addedRevision: number;
  sinceMs: number;
  declaredBySessionId: string;
  declaredInTurnId: string;
}
export type MatterWaitingOn = ExternalWait | { kind: 'user'; decisionId: string; ref: string; reason: string }
  | { kind: 'agent'; ref: string; reason: 'reply' | 'watch'; sinceMs?: number | null; targetSessionId: string; requestEventId?: string; watchId?: string };
export type MatterWaitSet = MatterMutation & MatterWaitInput;
export type MatterWaitClear = MatterMutation & { waitKey: string } & (
  | { waitId?: string; callback?: never }
  | { waitId: string; callback: {
    teamId: string; workspaceId: string; matterId: string; addedRevision: number;
    sourceRevision: number; outcome: 'completed' | 'failed' | 'expired' | 'revoked';
  } }
);

export interface MatterAttribution {
  matterId: string;
  reportedTurns: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  humanInterventions: number;
  firstPassAccepted: boolean | null;
}

export interface MatterRecord extends MatterFields {
  hostAutoTitle?: boolean;
  hostGoalActive?: boolean;
  hostBlocked?: boolean;
  pendingDelegations?: number;
  candidateActive?: boolean;
  attribution?: MatterAttribution;
  reviewGate?: { enabled: boolean };
  revisionOfMatterId?: string | null;
  externalWaits?: ExternalWait[];
  snoozedUntilMs?: number | null;
  waitingOn?: MatterWaitingOn[];
  id: string;
  revision: number;
  createdAtMs: number;
  updatedAtMs: number;
  status: MatterStatus;
  teamId: string;
  workspaceId: string;
  sourceAnchor: MatterSourceAnchor;
  lockedFields: string[];
  decisions: MatterDecision[];
  deliverables: MatterDeliverable[];
  acceptedAtMs: number | null;
  linkedWatcherTaskIds: string[];
  confidenceTier: 'confirmed' | 'candidate';
  expiresAtMs: number | null;
  undoHistory: Array<{ revision: number; fields: string[] }>;
}

export type MatterCreate = Pick<MatterFields, 'title' | 'ownerEmployeeId'> & Partial<MatterFields> & {
  expectedRevision: 0;
  teamId: string;
  workspaceId: string;
  sourceAnchor: MatterSourceAnchor;
};
export type MatterMutation = { id: string; expectedRevision: number };
export type MatterUpdate = MatterMutation & { patch: Partial<MatterFields> };
export type MatterUndo = MatterMutation & { targetRevision: number };
export type MatterClaim = MatterMutation & { decisionId: string; actionId: string; answer: string };
export type MatterClaimReceipt = Omit<MatterClaim, 'expectedRevision'> & { revision: number };
export type MatterConfirmation = Pick<MatterClaim, 'id' | 'decisionId' | 'actionId'>;
export type MatterDismiss = MatterMutation & { decisionId: string };
export type MatterAskDecision = MatterMutation & { decision: MatterDecisionInput };
export type MatterAddDeliverable = MatterMutation & { deliverable: MatterDeliverableInput };
export type MatterUnavailable = MatterMutation & { deliverableId: string };
