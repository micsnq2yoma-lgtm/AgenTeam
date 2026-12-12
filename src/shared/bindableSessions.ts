import { workspacePathsEqual } from './workspacePath';
import { isLegacyImChannelSource, type SessionOrigin } from './session-origin';
import type { SystemMaintenanceSessionKind } from './managedScheduledJob';

export interface BindableSessionCandidate {
  id: string;
  agentDir: string;
  title?: string;
  createdAt?: string;
  lastActiveAt?: string;
  cronTaskId?: string;
  systemMaintenanceKind?: SystemMaintenanceSessionKind;
  source?: string;
  origin?: SessionOrigin;
  materializationState?: 'prepared';
  sessionKind?: string;
}

const AUTOMATION_SURFACES = new Set([
  'cron',
  'task_run',
  'task_notification',
  'memory_update',
  'channel_heartbeat',
]);

const AUTOMATION_LEGACY_SOURCES = new Set([
  'cron',
  'scheduled',
  'automation',
  'task',
  'heartbeat',
  'memory_update',
]);

/**
 * Returns `true` when a session belongs to `workspacePath` and is an ordinary
 * conversation eligible for IM channel binding (never a scheduled/automation,
 * maintenance, or unmaterialized prepared session).
 */
export function isBindableChannelSession(
  session: BindableSessionCandidate,
  workspacePath?: string,
): boolean {
  if (!session.id?.trim()) return false;
  if (session.materializationState === 'prepared') return false;
  if (session.systemMaintenanceKind) return false;
  if (session.sessionKind === 'meeting' || session.sessionKind === 'assistant') return false;

  const originKind = session.origin?.kind?.trim();
  const originSurface = session.origin?.surface?.trim();
  if (originKind === 'automation') return false;
  if (originSurface && AUTOMATION_SURFACES.has(originSurface)) return false;

  const hasExplicitNonAutomationOrigin = Boolean(originKind && originKind !== 'unknown');
  if (!hasExplicitNonAutomationOrigin) {
    if (session.source) {
      const normalized = session.source.trim().toLowerCase();
      if (AUTOMATION_LEGACY_SOURCES.has(normalized)) return false;
      if (!isLegacyImChannelSource(normalized) && session.cronTaskId && session.cronTaskId.trim().length > 0) {
        return false;
      }
    } else if (session.cronTaskId && session.cronTaskId.trim().length > 0) {
      return false;
    }
  }

  if (workspacePath !== undefined) {
    if (!workspacePath.trim()) return false;
    if (!workspacePathsEqual(session.agentDir, workspacePath)) return false;
  }
  return true;
}

/**
 * Filter and sort ordinary bindable conversations for a given Agent workspace
 * (most recently active first).
 */
export function filterBindableChannelSessions<T extends BindableSessionCandidate>(
  sessions: readonly T[],
  workspacePath?: string,
): T[] {
  return sessions
    .filter((session) => isBindableChannelSession(session, workspacePath))
    .sort((a, b) => {
      const aTime = a.lastActiveAt || a.createdAt || '';
      const bTime = b.lastActiveAt || b.createdAt || '';
      if (aTime !== bTime) return bTime.localeCompare(aTime);
      return a.id.localeCompare(b.id);
    });
}
