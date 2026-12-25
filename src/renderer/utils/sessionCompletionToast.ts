import { isLeaderEmployee } from '../../shared/leaderEmployee';
import { originFromSessionMetadataLike } from '../../shared/session-origin';
import {
  createTeamOwnershipContext,
  isSessionOwnedByTeam,
  type TeamOwnershipEmployee,
  type TeamOwnershipProject,
  type TeamOwnershipSession,
} from '../../shared/teamOwnership';
import { workspacePathsEqual } from '../../shared/workspacePath';
import {
  collectArchivedEmployeeSessionIds,
  isSessionVisible,
  type SessionVisibilityCandidate,
} from './sessionVisibility';

type CandidateSession = SessionVisibilityCandidate & TeamOwnershipSession;

interface CandidateEmployee extends TeamOwnershipEmployee {
  activeSessionId?: string;
  archivedSessionIds?: readonly string[];
  name?: string;
  roleTitle?: string;
}

/** Sessions seen running that have just completed. A cold snapshot has no `running` predecessor. */
export function completedTransitions(
  previous: ReadonlyMap<string, string>,
  next: ReadonlyMap<string, string>,
): string[] {
  return [...next]
    .filter(([id, activity]) => activity === 'completed' && previous.get(id) === 'running')
    .map(([id]) => id);
}

/**
 * Resolves a completed session to its toast target, or null when the result is
 * not a delivery to the user: team members, automation, channels, hidden or
 * unknown sessions only ever light the sidebar dot.
 */
export function resolveCompletionToastTarget<
  S extends CandidateSession,
  P extends TeamOwnershipProject,
  E extends CandidateEmployee,
>(
  sessionId: string,
  { sessions, projects, employees, deletedSessionIds }: {
    sessions: readonly S[];
    projects: readonly P[];
    employees: readonly E[];
    deletedSessionIds?: ReadonlySet<string>;
  },
): { session: S; project: P; employee?: E } | null {
  const session = sessions.find((candidate) => candidate.id === sessionId);
  if (!session) return null;
  if (!isSessionVisible(session, {
    showAutomationSessions: false,
    archivedEmployeeSessionIds: collectArchivedEmployeeSessionIds(employees),
  })) return null;

  const context = createTeamOwnershipContext(projects, employees);
  const project = projects.find((candidate) =>
    workspacePathsEqual(session.agentDir, candidate.path)
    && isSessionOwnedByTeam(session, candidate, context, deletedSessionIds));
  if (!project) return null;

  const employee = employees.find((candidate) => candidate.activeSessionId === sessionId);
  if (employee) return isLeaderEmployee(employee) ? { session, project, employee } : null;
  if (session.employeeId) return null;

  const { kind } = originFromSessionMetadataLike(session);
  return kind === 'desktop' || kind === 'unknown' ? { session, project } : null;
}
