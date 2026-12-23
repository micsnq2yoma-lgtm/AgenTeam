import { invoke } from '@tauri-apps/api/core';

import { ensureSessionSidecar, getSessionGeneration, releaseSessionSidecar, sessionSidecarFetch } from './tauriClient';
import { getSessionDetails } from './sessionClient';
import { openExternal } from '@/utils/openExternal';
import { apiFetch } from '@/api/apiFetch';
import { isTauriEnvironment } from '@/utils/browserMock';
import type {
  MatterAddDeliverable,
  MatterAskDecision,
  MatterClaim,
  MatterClaimReceipt,
  MatterConfirmation,
  MatterCreate,
  MatterDecision,
  MatterDeliverable,
  MatterDismiss,
  MatterMutation,
  MatterRecord,
  MatterUnavailable,
  MatterUndo,
  MatterUpdate,
} from '../../shared/types/matter';

const MATTER_CHANGED_EVENT = 'agenteam:matter-changed';

export function emitMatterChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(MATTER_CHANGED_EVENT));
  }
}

export function subscribeMatterChanged(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener(MATTER_CHANGED_EVENT, listener);
  return () => window.removeEventListener(MATTER_CHANGED_EVENT, listener);
}

export function matterStoreAvailable(): boolean {
  return isTauriEnvironment();
}

export async function matterList(includeArchived = false): Promise<MatterRecord[]> {
  if (!isTauriEnvironment()) return [];
  const rows = await invoke<MatterRecord[]>('cmd_matter_list', {
    includeArchived,
  });
  return Array.isArray(rows) ? rows : [];
}

export async function matterGet(id: string): Promise<MatterRecord> {
  return await invoke<MatterRecord>('cmd_matter_get', { id });
}

export async function matterCreate(input: MatterCreate): Promise<MatterRecord> {
  const row = await invoke<MatterRecord>('cmd_matter_create', { input });
  emitMatterChanged();
  return row;
}

export async function matterSnooze(input: MatterMutation & { snoozedUntilMs: number | null }): Promise<MatterRecord> {
  const row = await invoke<MatterRecord>('cmd_matter_snooze', { input });
  emitMatterChanged();
  return row;
}

export async function matterUpdate(input: MatterUpdate): Promise<MatterRecord> {
  const row = await invoke<MatterRecord>('cmd_matter_update', { input });
  emitMatterChanged();
  return row;
}

export async function matterConfirmCandidate(input: MatterMutation): Promise<MatterRecord> {
  const row = await invoke<MatterRecord>('cmd_matter_confirm_candidate', { input });
  emitMatterChanged();
  return row;
}

export async function matterAccept(input: MatterMutation): Promise<MatterRecord> {
  const row = await invoke<MatterRecord>('cmd_matter_accept', { input });
  emitMatterChanged();
  return row;
}

export async function matterAskDecision(input: MatterAskDecision): Promise<MatterRecord> {
  const row = await invoke<MatterRecord>('cmd_matter_ask_decision', { input });
  emitMatterChanged();
  return row;
}

export async function matterClaimDecision(input: MatterClaim): Promise<MatterClaimReceipt> {
  const receipt = await invoke<MatterClaimReceipt>('cmd_matter_claim_decision', { input });
  emitMatterChanged();
  return receipt;
}

export async function matterDismissDecision(input: MatterDismiss): Promise<MatterRecord> {
  const row = await invoke<MatterRecord>('cmd_matter_dismiss_decision', { input });
  emitMatterChanged();
  return row;
}

export async function matterConfirmDecision(input: MatterConfirmation): Promise<MatterRecord> {
  const row = await invoke<MatterRecord>('cmd_matter_confirm_decision', { input });
  emitMatterChanged();
  return row;
}

export async function matterAddDeliverable(input: MatterAddDeliverable): Promise<MatterRecord> {
  const row = await invoke<MatterRecord>('cmd_matter_add_deliverable', { input });
  emitMatterChanged();
  return row;
}

export async function matterMarkUnavailable(input: MatterUnavailable): Promise<MatterRecord> {
  const row = await invoke<MatterRecord>('cmd_matter_mark_unavailable', { input });
  emitMatterChanged();
  return row;
}

export async function matterDeliver(input: MatterMutation): Promise<MatterRecord> {
  const row = await invoke<MatterRecord>('cmd_matter_deliver', { input });
  emitMatterChanged();
  return row;
}

export async function matterUndo(input: MatterUndo): Promise<MatterRecord | { removed: string }> {
  const res = await invoke<MatterRecord | { removed: string }>('cmd_matter_undo', { input });
  emitMatterChanged();
  return res;
}

export async function matterArchive(input: MatterMutation): Promise<MatterRecord> {
  const row = await invoke<MatterRecord>('cmd_matter_archive', { input });
  emitMatterChanged();
  return row;
}

/**
 * Count unresolved `needs_me` matters that belong to the user's red badge.
 * Strictly excludes `in_progress`, `delivered`, `archived`, and `candidate` items.
 * Note: `confirming` decisions still count until receipt confirmation (3A contract).
 */
export function countPendingNeedsMeMatters(matters: readonly MatterRecord[]): number {
  let count = 0;
  for (const matter of matters) {
    if (matter.confidenceTier !== 'confirmed' || matter.status !== 'needs_me') {
      continue;
    }
    const hasOpenDecision = matter.decisions.some(
      (d) => d.status === 'pending' || d.status === 'confirming',
    );
    if (hasOpenDecision) {
      count += 1;
    }
  }
  return count;
}

export function getActiveMatterDecision(matter: MatterRecord): MatterDecision | null {
  return (
    matter.decisions.find((d) => d.status === 'pending' || d.status === 'confirming')
    ?? null
  );
}

/** Executable extensions that must NEVER be directly executed from deliverable click. */
const BLOCKED_EXECUTABLE_EXT_RE = /\.(?:exe|bat|cmd|ps1|vbs|msi)$/i;

export function isExecutableDeliverablePath(pathOrUrl: string): boolean {
  return BLOCKED_EXECUTABLE_EXT_RE.test(pathOrUrl.trim());
}

export function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export async function openMatterDeliverable(
  deliverable: MatterDeliverable,
): Promise<{ ok: boolean; action: 'revealed' | 'opened_url' | 'blocked_executable' | 'invalid_url' | 'unavailable'; message?: string }> {
  if (deliverable.verificationStatus === 'unavailable') {
    return { ok: false, action: 'unavailable' };
  }
  const target = deliverable.pathOrUrl.trim();
  if (deliverable.kind === 'url' || deliverable.kind === 'pr') {
    if (!isSafeHttpUrl(target)) {
      return { ok: false, action: 'invalid_url' };
    }
    if (isTauriEnvironment()) {
      await openExternal(target);
    } else if (typeof window !== 'undefined') {
      window.open(target, '_blank', 'noopener,noreferrer');
    }
    return { ok: true, action: 'opened_url' };
  }

  if (deliverable.kind === 'local_file' || deliverable.kind === 'image') {
    // Always reveal in file manager rather than executing local binaries/scripts.
    const isBlockedExec = isExecutableDeliverablePath(target);
    if (!isTauriEnvironment()) return { ok: false, action: 'unavailable' };
    try {
      await invoke('cmd_open_path_external', { fullPath: target, workspace: null });
    } catch {
      return { ok: false, action: 'unavailable' };
    }
    return {
      ok: !isBlockedExec,
      action: isBlockedExec ? 'blocked_executable' : 'revealed',
    };
  }

  return { ok: false, action: 'unavailable' };
}

async function respondInOriginalSession(decision: MatterDecision, answer: string) {
  const id = decision.sourceSessionId;
  const gone = () => new Response(null, { status: 410 });
  if (await getSessionGeneration(id) !== decision.sourceGeneration) return gone();
  const session = await getSessionDetails(id);
  if (!session?.agentDir || session.id !== id) return gone();
  const owner = { type: 'companion' as const, id: 'matter-' + crypto.randomUUID() };
  await ensureSessionSidecar(id, session.agentDir, owner.type, owner.id);
  try {
    if (await getSessionGeneration(id) !== decision.sourceGeneration) return gone();
    return await sessionSidecarFetch(id, owner, '/api/ask-user-question/respond', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: id, requestId: decision.requestId, matterAnswer: answer,
        sourceTurnId: decision.sourceTurnId, sourceGeneration: decision.sourceGeneration,
      }),
    });
  } finally {
    await releaseSessionSidecar(id, owner.type, owner.id).catch(() => false);
  }
}

export interface SubmitMatterDecisionInput {
  matter: MatterRecord;
  decision: MatterDecision;
  answer: string;
  actionId?: string;
}

export type SubmitMatterDecisionResult =
  | { status: 'resolved'; matter: MatterRecord; actionId: string }
  | { status: 'confirming'; actionId: string; revision: number; reason: 'awaiting_receipt' | 'navigate_approval' | 'session_unavailable'; detail?: string };

export interface SubmitMatterDecisionDeps {
  claimFn?: typeof matterClaimDecision;
  confirmFn?: typeof matterConfirmDecision;
  fetchFn?: typeof apiFetch;
}

function generateDecisionActionId(decisionId: string): string {
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `act-${decisionId}-${rand}`;
}

/**
 * 3A-compliant decision submission pipeline:
 * 1. Atomically claim `(matterId, decisionId, expectedRevision, actionId, answer)` in Rust MatterStore.
 *    Card transitions to `confirming` and red badge does NOT decrement yet.
 * 2. Dispatch according to `decision.kind`:
 *    - `approval`: never remotely approve; direct user to the original approval channel.
 *    - `runtime_question`: respond to the original session's AskUserQuestion request.
 *    - `business_choice` / `external_action`: deliver idempotently to the bound `sourceSessionId`
 *      using the fixed `actionId` (never silently reroute to another employee/session).
 * 3. Only after a verified receipt from the target channel, call `cmd_matter_confirm_decision`
 *    to mark `resolved` and clear the red badge.
 */
export async function submitMatterDecision(
  input: SubmitMatterDecisionInput,
  deps: SubmitMatterDecisionDeps = {},
): Promise<SubmitMatterDecisionResult> {
  const claimFn = deps.claimFn ?? matterClaimDecision;
  const confirmFn = deps.confirmFn ?? matterConfirmDecision;
  const fetchFn = deps.fetchFn ?? apiFetch;

  const trimmedAnswer = input.answer.trim();
  if (!trimmedAnswer) {
    throw new Error('Decision answer cannot be empty');
  }

  // Reuse existing claimedActionId on retry so desktop/IM stays strictly idempotent.
  const actionId =
    input.decision.claimedActionId
    || input.actionId
    || generateDecisionActionId(input.decision.decisionId);

  // Approval decisions must be handled in the original approval channel; never fabricate approval.
  if (input.decision.kind === 'approval') {
    return {
      status: 'confirming',
      actionId,
      revision: input.matter.revision,
      reason: 'navigate_approval',
    };
  }

  if (!/^[a-zA-Z0-9-]{1,99}$/.test(input.decision.sourceSessionId)) {
    return { status: 'confirming', actionId, revision: input.matter.revision, reason: 'session_unavailable' };
  }
  const receipt = await claimFn({
    id: input.matter.id,
    decisionId: input.decision.decisionId,
    expectedRevision: input.matter.revision,
    actionId,
    answer: trimmedAnswer,
  });

  try {
    if (input.decision.kind === 'runtime_question') {
      const response = await respondInOriginalSession(input.decision, trimmedAnswer);
      if (!response.ok) {
        return {
          status: 'confirming',
          actionId,
          revision: receipt.revision,
          reason: response.status === 404 || response.status === 410 ? 'session_unavailable' : 'awaiting_receipt',
          detail: `HTTP ${response.status}`,
        };
      }
      const data = (await response.json().catch(() => null)) as { success?: boolean; received?: boolean } | null;
      if (data && data.success === true) {
        const updated = await confirmFn({
          id: input.matter.id,
          decisionId: input.decision.decisionId,
          actionId,
        });
        return { status: 'resolved', matter: updated, actionId };
      }
      return {
        status: 'confirming',
        actionId,
        revision: receipt.revision,
        reason: 'awaiting_receipt',
      };
    }

    // `business_choice` / `external_action`: bound strictly to original `sourceSessionId` with fixed idempotent `actionId`.
    const response = await fetchFn('/api/admin/session/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        matterDecision: true,
        toSessionId: input.decision.sourceSessionId,
        prompt: `【拍板确认】${input.decision.prompt}\n答复：${trimmedAnswer}`,
        messageId: actionId,
        replyBack: false,
      }),
    });
    if (!response.ok) {
      return {
        status: 'confirming',
        actionId,
        revision: receipt.revision,
        reason: response.status === 404 || response.status === 410 ? 'session_unavailable' : 'awaiting_receipt',
        detail: `HTTP ${response.status}`,
      };
    }
    const payload = (await response.json().catch(() => null)) as {
      success?: boolean;
      delivered?: boolean;
      messageId?: string;
      code?: string;
      queued?: boolean;
      status?: string;
      error?: string;
    } | null;

    // 3A strict receipt contract: `queued` alone stays `confirming` (badge does NOT clear early).
    // Only explicit verified delivery/acceptance transitions to `resolved`.
    const isVerifiedDelivered =
      payload?.success === true
      && payload.messageId === actionId
      && payload.delivered === true
      && payload.queued !== true;

    if (isVerifiedDelivered) {
      const updated = await confirmFn({
        id: input.matter.id,
        decisionId: input.decision.decisionId,
        actionId,
      });
      return { status: 'resolved', matter: updated, actionId };
    }

    return {
      status: 'confirming',
      actionId,
      revision: receipt.revision,
      reason: payload?.success === false ? 'session_unavailable' : 'awaiting_receipt',
      detail: payload?.error,
    };
  } catch (error) {
    return {
      status: 'confirming',
      actionId,
      revision: receipt.revision,
      reason: 'awaiting_receipt',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function matterArtifact(matter: MatterRecord, artifact: Record<string, unknown>, instructions: string) {
  const result = await invoke<MatterRecord & { diff?: string; dispatch?: {
    toSessionId: string; messageId: string; payload: unknown;
  } }>('cmd_matter_update', { input: { id: matter.id, expectedRevision: matter.revision, artifact } });
  if (artifact.op !== 'diff') emitMatterChanged();
  if (result.dispatch) {
    const { toSessionId, messageId, payload } = result.dispatch;
    const response = await apiFetch('/api/admin/session/send', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ matterDecision: true, toSessionId, messageId, replyBack: false,
        prompt: instructions + '\n' + JSON.stringify(payload) }),
    });
    if (!response.ok) throw new Error('Dispatch failed');
    const ack = await response.json();
    if (!ack.success || !(ack.delivered || ack.queued)) throw new Error('Missing receipt');
  }
  return result;
}

export interface MatterAdmission {
  sessionId: string;
  teamId: string | null;
  admitted: boolean;
  reason: string | null;
  channelKind: 'desktop' | 'im_private' | null;
}

export async function evaluateMatterSessions(sessionIds: string[]): Promise<MatterAdmission[]> {
  if (!sessionIds.length || !isTauriEnvironment()) return [];
  return invoke('cmd_matter_evaluate_sessions', { sessionIds });
}
