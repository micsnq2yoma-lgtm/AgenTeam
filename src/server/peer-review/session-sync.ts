import {
  PEER_REVIEW_REMINDER_MAX_BYTES,
  buildPeerReviewContextReminder,
  prependPeerReviewContextReminder,
  utf8ByteLength,
} from '../../shared/systemReminder';
import type { PeerReviewRun } from '../../shared/types/peer-review';
import type { SessionMetadata } from '../types/session';
import type { OutboxAckPayload } from './rust-client';

export interface PeerReviewSyntheticCardMessage {
  id: string;
  role: 'assistant';
  content: string;
  timestamp: string;
  details: {
    peerReviewCard: NonNullable<PeerReviewRun['cardPayload']>;
  };
}

export function buildPeerReviewCursorKey(run: Pick<PeerReviewRun, 'runId' | 'revision'>): string {
  return `peer-review:${run.runId}:rev-${run.revision}`;
}

export function buildPeerReviewCardMessageId(runId: string): string {
  return `peer-review-card-${runId}`;
}

/**
 * D6-A: Writes/updates the synthetic peer-review card message in the main
 * session's V2 transcript WITHOUT incrementing `turnSeq`, and records
 * `pendingPeerReviewReminderRunId` so the next user turn receives a one-time
 * leading `<= 2KiB` `<system-reminder>`.
 */
export async function appendPeerReviewCardMessage(params: {
  sessionId: string;
  run: PeerReviewRun;
  observeMessage: (msg: PeerReviewSyntheticCardMessage) => Promise<void> | void;
  updateMetadata: (
    sessionId: string,
    patch: Pick<SessionMetadata, 'pendingPeerReviewReminderRunId'>,
  ) => Promise<unknown>;
  /**
   * When `false` (or when `run.decisionState.consumed === true`), updates the
   * card in place without re-arming `pendingPeerReviewReminderRunId`.
   */
  rearmPendingReminder?: boolean;
}): Promise<PeerReviewSyntheticCardMessage | null> {
  if (!params.run.cardPayload) return null;
  const summary =
    params.run.cardPayload.summaryMarkdown?.trim() ||
    `多模型评审（${params.run.runId}）已完成，共识等级：${params.run.cardPayload.consensusTier}。`;
  const msg: PeerReviewSyntheticCardMessage = {
    id: buildPeerReviewCardMessageId(params.run.runId),
    role: 'assistant',
    content: summary,
    timestamp: new Date().toISOString(),
    details: {
      peerReviewCard: params.run.cardPayload,
    },
  };
  await params.observeMessage(msg);
  // Strictly NEVER touch `turnSeq` here (D6-A).
  const shouldArm =
    params.rearmPendingReminder !== false && params.run.decisionState.consumed !== true;
  if (shouldArm) {
    await params.updateMetadata(params.sessionId, {
      pendingPeerReviewReminderRunId: params.run.runId,
    });
  }
  return msg;
}

export interface PreparePeerReviewReminderResult {
  promptText: string;
  injected: boolean;
  reminderBytes: number;
  cursorKey?: string;
}

/**
 * Prepends a one-time `<= 2048 B` UTF-8 `<system-reminder><PEER_REVIEW_CONTEXT>`
 * block to the next user turn when an unsynced peer-review card exists.
 */
export function prepareUserTurnWithPeerReviewReminder(params: {
  sessionMeta: Pick<
    SessionMetadata,
    'peerReviewCursorMessageId' | 'pendingPeerReviewReminderRunId'
  > | null | undefined;
  userText: string;
  run: PeerReviewRun | null | undefined;
}): PreparePeerReviewReminderResult {
  const { sessionMeta, userText, run } = params;
  if (!run || !run.cardPayload) {
    return { promptText: userText, injected: false, reminderBytes: 0 };
  }
  const cursorKey = buildPeerReviewCursorKey(run);
  if (sessionMeta?.peerReviewCursorMessageId === cursorKey) {
    return { promptText: userText, injected: false, reminderBytes: 0 };
  }
  if (
    sessionMeta?.pendingPeerReviewReminderRunId &&
    sessionMeta.pendingPeerReviewReminderRunId !== run.runId
  ) {
    return { promptText: userText, injected: false, reminderBytes: 0 };
  }

  const disagreementsSummary = run.cardPayload.dimensions
    .filter((d) => !d.unanimous)
    .map((d) => `${d.dimensionId}:${Object.entries(d.voteCounts).map(([c, n]) => `${c}(${n})`).join('/')}`)
    .join('; ');

  const reminderInput = {
    runId: run.runId,
    revision: run.revision,
    consensusTier: run.cardPayload.consensusTier,
    participatingSeats: run.cardPayload.participatingSeats,
    absentSeats: run.cardPayload.absentSeats,
    decisionStatus: run.decisionState.status,
    selections: run.decisionState.selections,
    customNote: run.decisionState.customNote,
    consensusSummary: run.cardPayload.summaryMarkdown,
    disagreementsSummary: disagreementsSummary || undefined,
    maxBytes: PEER_REVIEW_REMINDER_MAX_BYTES,
  };

  const reminder = buildPeerReviewContextReminder(reminderInput);
  const reminderBytes = utf8ByteLength(reminder);
  const promptText = prependPeerReviewContextReminder(userText, reminderInput);

  return {
    promptText,
    injected: true,
    reminderBytes,
    cursorKey,
  };
}

/**
 * Advances the main session's peer-review reminder cursor after the model turn
 * completes so subsequent turns never re-inject the same reminder, and marks
 * the decision outbox entry as `consumed` when applicable.
 */
export async function acknowledgePeerReviewReminderAfterTurn(params: {
  sessionId: string;
  cursorKey: string;
  runId: string;
  consumedOutboxId?: string;
  dispatchMessageId?: string;
  updateMetadata: (
    sessionId: string,
    patch: Pick<SessionMetadata, 'peerReviewCursorMessageId' | 'pendingPeerReviewReminderRunId'>,
  ) => Promise<unknown>;
  ackOutbox?: (runId: string, req: OutboxAckPayload) => Promise<unknown>;
}): Promise<void> {
  await params.updateMetadata(params.sessionId, {
    peerReviewCursorMessageId: params.cursorKey,
    pendingPeerReviewReminderRunId: undefined,
  });
  if (params.consumedOutboxId && params.ackOutbox) {
    await params.ackOutbox(params.runId, {
      outboxId: params.consumedOutboxId,
      dispatchMessageId: params.dispatchMessageId,
      markConsumed: true,
    });
  }
}

/**
 * Decision turns must NEVER re-trigger a new multi-model peer review, even when
 * the user has enabled persistent review lock in the UI (ISS-041 6A).
 */
export function shouldSuppressPeerReviewTrigger(params: {
  isPeerReviewDecisionTurn?: boolean;
}): boolean {
  return params.isPeerReviewDecisionTurn === true;
}
