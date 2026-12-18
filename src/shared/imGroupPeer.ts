import type { SessionOrigin } from './session-origin';

interface ChannelSession {
  source?: string;
  origin?: SessionOrigin;
  employeeId?: string;
}

/** A channel birth alone is ambiguous (DM or group). Desktop bindings stay explicit. */
export function isGroupPeer(session: ChannelSession, persistedGroup = false): boolean {
  const origin = session.origin;
  if ((typeof session.employeeId === 'string' && session.employeeId.trim()) || origin?.kind !== 'agent-channel' || origin.surface !== 'channel_message') return false;
  const source = typeof session.source === 'string' ? session.source : '';
  return typeof origin.imGroup === 'boolean' ? origin.imGroup
    : source.endsWith('_group') || (persistedGroup && !source.endsWith('_private'));
}
