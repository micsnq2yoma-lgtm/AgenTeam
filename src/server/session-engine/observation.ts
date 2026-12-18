import type { SessionEngineLiveState } from './types';

export type SessionActivityState = 'idle' | 'running' | 'waiting_user_action';

/** Projection of facts owned by the adapter. Failures are query errors; an
 * idle/error runtime terminal is not evidence of successful completion.
 * Runtime-owned background work that can outlive the root turn counts as busy
 * so config/runtime switches never race a running child/background task. */
export function projectSessionActivity(state: SessionEngineLiveState): SessionActivityState {
  const busy = state.isBusy
    || state.sessionState === 'running'
    || state.sessionState === 'starting'
    || state.hasBackgroundWork === true;
  if (!busy) return 'idle';
  return state.waitingForUser ? 'waiting_user_action' : 'running';
}
