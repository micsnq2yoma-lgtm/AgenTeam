// IM-source detection — shared with the renderer's `taskCenterUtils.isImSource`.
//
// The server cannot import renderer code (process boundary), and we don't want
// this single one-line check to grow a `shared/` dependency, so it lives here.
// Keep the suffix conventions in lock-step with renderer / SessionMetadata type
// (`SessionSource = 'desktop' | `${string}_private` | `${string}_group`).

import type { SessionOrigin } from '../../shared/session-origin';
import type { InteractionScenario } from '../system-prompt';
import type { SessionSource } from '../types/session';

// Birth is a peer fact, independent of analytics attribution and any bound DM.
export function imBirthOrigin(scenario: InteractionScenario): SessionOrigin | undefined {
  if (scenario.type !== 'im' && scenario.type !== 'agent-channel') return undefined;
  return { kind: 'agent-channel', surface: 'channel_message', imGroup: scenario.sourceType === 'group' };
}

export function isImSourcedSession(source: SessionSource | string | undefined | null): boolean {
  if (!source) return false;
  if (source === 'desktop') return false;
  return source.endsWith('_private') || source.endsWith('_group');
}

/**
 * Deprecated guard retained for old call sites/tests. v0.2.39 changed the
 * ownership rule: an explicit desktop PATCH is allowed to promote even a pure
 * IM-sourced session to a self-contained snapshot, so no IM-shaped source is
 * dropped at the server boundary anymore.
 */
export function shouldDropSnapshotPatchOnImSession(
  _existingMeta: { source?: SessionSource | string | null; configSnapshotAt?: string | null } | null | undefined,
): boolean {
  return false;
}
