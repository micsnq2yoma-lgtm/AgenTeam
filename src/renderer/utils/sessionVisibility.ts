import { isHiddenOrEphemeralSession } from '../../shared/sessionPrivacy';
import {
  isAutomationHistoryOrigin,
  isSystemMaintenanceSession,
  type SessionOrigin,
} from '../../shared/session-origin';

export interface SessionVisibilityCandidate {
  id: string;
  origin?: SessionOrigin;
  cronTaskId?: string;
  source?: string;
  systemMaintenanceKind?: string;
  sessionKind?: string;
  hidden?: boolean;
  ephemeral?: boolean;
}

/**
 * Layer 1 (Membership) policy shared by GlobalSidebar, TeamOffice, and
 * SessionHistoryDropdown. Intentionally excludes store-internal concerns such
 * as deletion tombstones — callers outside taskCenterStore should apply
 * tombstone checks at their own boundary.
 */
export interface SessionVisibilityPolicy {
  /** Global preference: when false (default), all automation sessions are hidden (including running). */
  showAutomationSessions: boolean;
  /** Session IDs archived by employee turn resets (`employees[].archivedSessionIds`). */
  archivedEmployeeSessionIds: ReadonlySet<string>;
}

const EMPTY_ID_SET: ReadonlySet<string> = new Set();

export function collectArchivedEmployeeSessionIds(
  employees: readonly { activeSessionId?: string; archivedSessionIds?: readonly string[] }[],
): ReadonlySet<string> {
  if (employees.length === 0) return EMPTY_ID_SET;
  const archived = new Set<string>();
  for (const employee of employees) {
    for (const id of employee.archivedSessionIds ?? []) {
      if (id) archived.add(id);
    }
  }
  for (const employee of employees) {
    if (employee.activeSessionId) archived.delete(employee.activeSessionId);
  }
  return archived;
}

/** Single predicate for whether a session is an automation history session. */
export function isAutomationSession(session: SessionVisibilityCandidate): boolean {
  return isAutomationHistoryOrigin(session.origin, {
    cronTaskId: session.cronTaskId,
    source: session.source,
  });
}

/**
 * Layer 1 (Membership): single source of truth for whether a session belongs
 * in a team's visible session list.
 */
export function isSessionVisible(
  session: SessionVisibilityCandidate,
  policy: SessionVisibilityPolicy,
): boolean {
  if (isHiddenOrEphemeralSession(session)) return false;
  if (session.sessionKind === 'meeting' || session.sessionKind === 'assistant') return false;
  if (isSystemMaintenanceSession(session)) return false;
  if (policy.archivedEmployeeSessionIds.has(session.id)) return false;
  if (!policy.showAutomationSessions && isAutomationSession(session)) return false;
  return true;
}

/** Layer 1 (Membership): filter a session array with the shared visibility policy. */
export function filterVisibleSessions<T extends SessionVisibilityCandidate>(
  sessions: readonly T[],
  policy: SessionVisibilityPolicy,
): T[] {
  return sessions.filter((session) => isSessionVisible(session, policy));
}

export interface CollapsedAutomationEntry<T extends SessionVisibilityCandidate, TStatus> {
  /** Representative session: first in input order (most recently active). */
  session: T;
  status: TStatus;
  isAutomation: boolean;
}

/**
 * Layer 2 (TeamOffice-only presentation — GlobalSidebar does NOT call this):
 * given visible sessions already sorted by recent activity, collapse automation
 * runs sharing the same non-empty `cronTaskId` into a single desk, keeping the
 * most recent run as the representative session and promoting the highest-priority
 * status (where `compareStatusPriority(a, b) < 0` means `a` has higher priority).
 * Automation sessions without a `cronTaskId` each keep their own desk.
 */
export function collapseAutomationSessionsByTask<
  T extends SessionVisibilityCandidate,
  TStatus,
>(
  visibleSessions: readonly T[],
  resolveStatus: (session: T) => TStatus,
  compareStatusPriority: (a: TStatus, b: TStatus) => number,
): CollapsedAutomationEntry<T, TStatus>[] {
  const entries: CollapsedAutomationEntry<T, TStatus>[] = [];
  const automationByTask = new Map<string, CollapsedAutomationEntry<T, TStatus>>();

  for (const session of visibleSessions) {
    const status = resolveStatus(session);
    const isAutomation = isAutomationSession(session);

    if (isAutomation) {
      const taskId = session.cronTaskId?.trim();
      const existing = taskId ? automationByTask.get(taskId) : undefined;
      if (existing) {
        if (compareStatusPriority(status, existing.status) < 0) {
          existing.status = status;
        }
        continue;
      }
      const entry: CollapsedAutomationEntry<T, TStatus> = {
        session,
        status,
        isAutomation: true,
      };
      entries.push(entry);
      if (taskId) automationByTask.set(taskId, entry);
      continue;
    }

    entries.push({ session, status, isAutomation: false });
  }

  return entries;
}
