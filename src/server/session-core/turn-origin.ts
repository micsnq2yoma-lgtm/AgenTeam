import type { SessionOrigin } from '../../shared/session-origin';
import type { TurnOwner } from './turn-queue';

export type ActiveTurnOriginKind =
  | 'desktop'
  | 'im_private'
  | 'im_group'
  | 'automation'
  | 'session_inbox'
  | 'unknown';

export interface ActiveTurnOriginInput {
  origin?: SessionOrigin | null;
  turnOwner?: TurnOwner | null;
  isInbox?: boolean;
  analyticsSource?: string | null;
  metadataSource?: string | null;
  sourceType?: 'private' | 'group' | null;
}

/**
 * Classify the currently executing turn into the authoritative origin kind
 * shared with Rust `management_api` (`TurnOriginKind`).
 *
 * Security-first ordering: automation / inbox / group IM origins ALWAYS win over
 * desktop fallback so an injected or channel-triggered turn on a shared main
 * agent session can never masquerade as a desktop interactive turn.
 * At the same time, an explicit `desktop` turn on an IM-bound main session is
 * not misclassified by a stale generic `agent-channel` analyticsSource, and
 * ambiguous channel turns without explicit private proof fail closed to `unknown`.
 */
export function classifyActiveTurnOriginKind(
  input: ActiveTurnOriginInput,
): ActiveTurnOriginKind {
  if (input.turnOwner) {
    return 'automation';
  }
  if (input.isInbox || input.origin?.kind === 'session-inbox') {
    return 'session_inbox';
  }
  if (input.origin?.kind === 'automation') {
    return 'automation';
  }
  const sourceLower = (input.analyticsSource ?? '').toLowerCase();
  const metaLower = (input.metadataSource ?? '').toLowerCase();
  const hasGroupSignal =
    input.sourceType === 'group' ||
    (input.origin?.kind === 'agent-channel' && input.origin.imGroup === true) ||
    sourceLower.includes('group') ||
    metaLower.includes('group');
  if (hasGroupSignal) {
    return 'im_group';
  }
  if (input.origin?.kind === 'desktop') {
    if (
      sourceLower.endsWith('_private') ||
      metaLower.endsWith('_private')
    ) {
      return 'im_private';
    }
    return 'desktop';
  }
  const isChannelOrigin =
    input.origin?.kind === 'agent-channel' ||
    input.origin?.kind === 'registered-agent' ||
    (sourceLower.length > 0 &&
      sourceLower !== 'desktop' &&
      sourceLower !== 'floating_ball' &&
      sourceLower !== 'unknown');
  if (isChannelOrigin) {
    const hasPrivateProof =
      input.sourceType === 'private' ||
      (input.origin?.kind === 'agent-channel' && input.origin.imGroup === false) ||
      sourceLower.endsWith('_private') ||
      metaLower.endsWith('_private');
    return hasPrivateProof ? 'im_private' : 'unknown';
  }
  return 'unknown';
}
