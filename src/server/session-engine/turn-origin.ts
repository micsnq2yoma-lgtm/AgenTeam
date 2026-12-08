import type { SessionOrigin } from '../../shared/session-origin';
import type { TurnOwner } from '../session-core/turn-queue';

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
  sourceType?: 'private' | 'group' | null;
}

/**
 * Classify the currently executing turn into the authoritative origin kind
 * shared with Rust `management_api` (`TurnOriginKind`).
 *
 * Security-first ordering: automation / inbox / IM origins ALWAYS win over
 * desktop fallback so an injected or channel-triggered turn on a shared main
 * agent session can never masquerade as a desktop interactive turn.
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
  const isChannelOrigin =
    input.origin?.kind === 'agent-channel' ||
    input.origin?.kind === 'registered-agent' ||
    (sourceLower.length > 0 &&
      sourceLower !== 'desktop' &&
      sourceLower !== 'floating_ball' &&
      sourceLower !== 'unknown');
  if (isChannelOrigin) {
    if (input.sourceType === 'group' || sourceLower.includes('group')) {
      return 'im_group';
    }
    return 'im_private';
  }
  if (input.origin?.kind === 'desktop') {
    return 'desktop';
  }
  return 'unknown';
}
