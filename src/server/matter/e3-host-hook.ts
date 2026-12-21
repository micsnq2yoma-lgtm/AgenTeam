import { managementApi } from '../utils/management-api-client';
import type { MatterDecisionInput } from '../../shared/types/matter';

export type E3TurnBlockReason =
  | 'turn_stalled_unresolved'
  | 'external_action_required'
  | 'transient_permission'
  | 'inline_followup';

export interface E3HostHookEvent {
  channelKind: 'desktop' | 'im_private' | 'im_group';
  /** Required for `im_private` to prove verified owner authority. */
  matterGrant?: string;
  sessionId: string;
  turnId: string;
  generation: number;
  activeMatterId?: string | null;
  activeMatterRevision?: number | null;
  blockReason: E3TurnBlockReason;
  requestId: string;
  prompt: string;
  options?: string[];
  expiresAtMs?: number | null;
}

export type E3HookEvaluation =
  | {
      allow: false;
      reason:
        | 'im_group_forbidden'
        | 'unverified_im_private'
        | 'transient_stays_in_chat'
        | 'no_linked_matter'
        | 'invalid_decision_payload';
    }
  | {
      allow: true;
      matterId: string;
      expectedRevision: number;
      decision: MatterDecisionInput;
    };

/**
 * Deterministic Phase-1 E3 host hook evaluator (zero extra LLM calls).
 *
 * Enforces:
 * - Hard block on `im_group` (zero auto-cards / zero auto-red-dots from group chats).
 * - Verified `matterGrant` required for `im_private`.
 * - 2A restraint: transient permissions and inline follow-ups stay in chat;
 *   only unresolved stalled turns or external user actions (login/quota/auth)
 *   raise `needs_me` on an already linked active matter.
 */
export function evaluateE3MatterHook(event: E3HostHookEvent): E3HookEvaluation {
  if (event.channelKind === 'im_group') {
    return { allow: false, reason: 'im_group_forbidden' };
  }
  if (event.channelKind === 'im_private' && !event.matterGrant?.trim()) {
    return { allow: false, reason: 'unverified_im_private' };
  }
  if (
    event.blockReason === 'transient_permission'
    || event.blockReason === 'inline_followup'
  ) {
    return { allow: false, reason: 'transient_stays_in_chat' };
  }
  if (
    !event.activeMatterId?.trim()
    || typeof event.activeMatterRevision !== 'number'
    || event.activeMatterRevision <= 0
  ) {
    return { allow: false, reason: 'no_linked_matter' };
  }
  if (
    !event.sessionId.trim()
    || !event.turnId.trim()
    || !event.requestId.trim()
    || !event.prompt.trim()
    || event.generation <= 0
  ) {
    return { allow: false, reason: 'invalid_decision_payload' };
  }

  const kind: MatterDecisionInput['kind'] =
    event.blockReason === 'external_action_required' ? 'external_action' : 'runtime_question';

  return {
    allow: true,
    matterId: event.activeMatterId.trim(),
    expectedRevision: event.activeMatterRevision,
    decision: {
      decisionId: `e3-${event.requestId.trim()}`,
      kind,
      prompt: event.prompt.trim(),
      options: (event.options ?? []).map((o) => o.trim()).filter(Boolean),
      sourceSessionId: event.sessionId.trim(),
      sourceGeneration: event.generation,
      sourceTurnId: event.turnId.trim(),
      requestId: event.requestId.trim(),
      expiresAtMs: event.expiresAtMs ?? null,
    },
  };
}

export interface E3HookResult {
  dispatched: boolean;
  reason: string;
}

/**
 * Execute the deterministic E3 host hook against Rust MatterStore via management API.
 * Respects Wave 1 `suppressed_sources` and `403` denials silently without retrying.
 */
export async function runE3MatterDecisionHook(
  event: E3HostHookEvent,
  apiFn: typeof managementApi = managementApi,
): Promise<E3HookResult> {
  const evaluation = evaluateE3MatterHook(event);
  if (!evaluation.allow) {
    return { dispatched: false, reason: evaluation.reason };
  }

  try {
    const res = await apiFn('/api/matter/ask-decision', 'POST', {
      id: evaluation.matterId,
      expectedRevision: evaluation.expectedRevision,
      decision: evaluation.decision,
    });
    if (res && typeof res === 'object' && 'ok' in res && res.ok === false) {
      const code = typeof (res as { code?: unknown }).code === 'string'
        ? (res as { code: string }).code
        : 'MATTER_REJECTED';
      return { dispatched: false, reason: code };
    }
    return { dispatched: true, reason: 'dispatched' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/suppressed by undo/i.test(message)) {
      return { dispatched: false, reason: 'suppressed_by_undo' };
    }
    return { dispatched: false, reason: 'dispatch_failed' };
  }
}
