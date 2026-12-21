import type { SessionOrigin } from '../../shared/session-origin';
import type { TurnOwner } from './turn-queue';
import type { TurnChannelDelivery } from './channel-delivery';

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

export interface DesktopDirectTurnSourceInput {
  origin?: SessionOrigin | null;
  turnOwner?: TurnOwner | null;
  isInbox?: boolean;
  inboxMeta?: unknown;
  requestId?: string | null;
  inputSource?: 'desktop' | 'im' | 'inbox' | null;
  groupGoal?: boolean | null;
  scenarioType?: string | null;
  sourceType?: 'private' | 'group' | null;
  analyticsSource?: string | null;
  metadataSource?: string | null;
  channelDelivery?: TurnChannelDelivery | null;
}

/**
 * Whether a turn is unambiguous direct desktop input eligible for desktop
 * pre-admission recovery and automatic resume.
 *
 * Mirrors the Rust network_resume source gate: IM/channel, group, inbox and
 * automation turns must never be written into the desktop queued-work ledger
 * (where reconciliation attributes every row to Desktop). Fail closed on any
 * missing or non-desktop evidence.
 */
export function isDesktopDirectTurnSource(
  input: DesktopDirectTurnSourceInput,
): boolean {
  if (input.turnOwner) return false;
  if (input.isInbox || input.inboxMeta) return false;
  if (input.groupGoal === true) return false;
  if (input.requestId) return false;
  if (input.inputSource === 'im' || input.inputSource === 'inbox') return false;
  if (input.sourceType === 'group') return false;
  if (input.scenarioType && input.scenarioType !== 'desktop') return false;
  if (input.origin && input.origin.kind !== 'desktop') return false;

  const delivery = input.channelDelivery;
  if (delivery) {
    const desktopDelivery =
      delivery.user === 'session-binding' && delivery.assistant === 'session-binding';
    const noDelivery = delivery.user === 'none' && delivery.assistant === 'none';
    if (!desktopDelivery && !noDelivery) return false;
  }

  const analyticsLower = (input.analyticsSource ?? '').trim().toLowerCase();
  if (
    analyticsLower.length > 0
    && analyticsLower !== 'desktop'
    && analyticsLower !== 'floating_ball'
  ) {
    return false;
  }
  const metadataLower = (input.metadataSource ?? '').trim().toLowerCase();
  if (metadataLower.length > 0 && metadataLower !== 'desktop') {
    return false;
  }

  return (
    input.origin?.kind === 'desktop'
    || input.scenarioType === 'desktop'
    || input.inputSource === 'desktop'
    || analyticsLower === 'desktop'
    || analyticsLower === 'floating_ball'
    || metadataLower === 'desktop'
    || Boolean(
      delivery
      && delivery.user === 'session-binding'
      && delivery.assistant === 'session-binding',
    )
  );
}
