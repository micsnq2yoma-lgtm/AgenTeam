/**
 * Team ownership isolation for sessions and employees.
 *
 * A workspace path is not an ownership identity: deleting a managed team and
 * creating another team with the same (or a case-variant) folder name reuses
 * the path. Sessions and EmployeeRecords left behind by the deleted team must
 * never be re-attributed to the new team. The live teamAgentId (project.agentId
 * falling back to project.id) is the ownership identity.
 */
import { workspacePathsEqual } from './workspacePath';

export interface TeamOwnershipProject {
  id?: string | null;
  agentId?: string | null;
  path?: string | null;
}

export interface TeamOwnershipEmployee {
  id: string;
  teamAgentId: string;
  activeSessionId?: string | null;
  archivedSessionIds?: readonly string[] | null;
}

export interface TeamOwnershipSession {
  id: string;
  agentDir?: string | null;
  agentId?: string | null;
  employeeId?: string | null;
}

export interface TeamOwnershipContext {
  liveTeamIds: ReadonlySet<string>;
  employeeById: ReadonlyMap<string, TeamOwnershipEmployee>;
  /** Sessions owned by a live employee, mapped to that employee's live team. */
  liveSessionOwners: ReadonlyMap<string, string>;
  /** Sessions referenced by employees whose team no longer exists. */
  deadEmployeeSessionIds: ReadonlySet<string>;
}

export function teamIdForProject(project: TeamOwnershipProject): string {
  const agentId = project.agentId?.trim();
  if (agentId) return agentId;
  return project.id?.trim() ?? '';
}

function employeeSessionIds(employee: TeamOwnershipEmployee): string[] {
  const ids: string[] = [];
  if (employee.activeSessionId?.trim()) ids.push(employee.activeSessionId.trim());
  for (const id of employee.archivedSessionIds ?? []) {
    if (id.trim()) ids.push(id.trim());
  }
  return ids;
}

export function createTeamOwnershipContext(
  projects: readonly TeamOwnershipProject[],
  employees: readonly TeamOwnershipEmployee[],
): TeamOwnershipContext {
  const liveTeamIds = new Set<string>();
  for (const project of projects) {
    const teamId = teamIdForProject(project);
    if (teamId) liveTeamIds.add(teamId);
  }

  const employeeById = new Map<string, TeamOwnershipEmployee>();
  const liveSessionOwners = new Map<string, string>();
  const deadEmployeeSessionIds = new Set<string>();

  for (const employee of employees) {
    employeeById.set(employee.id, employee);
    const teamId = employee.teamAgentId.trim();
    const sessionIds = employeeSessionIds(employee);
    if (liveTeamIds.has(teamId)) {
      for (const sessionId of sessionIds) {
        if (!liveSessionOwners.has(sessionId)) {
          liveSessionOwners.set(sessionId, teamId);
        }
      }
    } else {
      for (const sessionId of sessionIds) {
        deadEmployeeSessionIds.add(sessionId);
      }
    }
  }

  // A session explicitly claimed by a live employee is never a dead orphan.
  for (const sessionId of liveSessionOwners.keys()) {
    deadEmployeeSessionIds.delete(sessionId);
  }

  return { liveTeamIds, employeeById, liveSessionOwners, deadEmployeeSessionIds };
}

/** True when the session carries or inherits an owner from a deleted team. */
export function isOrphanedTeamSession(
  session: TeamOwnershipSession,
  context: TeamOwnershipContext,
): boolean {
  const explicitTeam = session.agentId?.trim();
  if (explicitTeam && !context.liveTeamIds.has(explicitTeam)) return true;

  const employeeId = session.employeeId?.trim();
  if (employeeId) {
    const employee = context.employeeById.get(employeeId);
    if (!employee || !context.liveTeamIds.has(employee.teamAgentId.trim())) return true;
  }

  const liveOwner = context.liveSessionOwners.get(session.id);
  if (liveOwner) return false;
  return context.deadEmployeeSessionIds.has(session.id);
}

/** True when `session` belongs to `project`'s live team. */
export function isSessionOwnedByTeam(
  session: TeamOwnershipSession,
  project: TeamOwnershipProject,
  context: TeamOwnershipContext,
): boolean {
  const teamId = teamIdForProject(project);
  if (!teamId || !context.liveTeamIds.has(teamId)) return false;

  const explicitTeam = session.agentId?.trim();
  if (explicitTeam && explicitTeam !== teamId) return false;

  const employeeId = session.employeeId?.trim();
  if (employeeId) {
    const employee = context.employeeById.get(employeeId);
    if (!employee || employee.teamAgentId.trim() !== teamId) return false;
  }

  const liveOwner = context.liveSessionOwners.get(session.id);
  if (liveOwner && liveOwner !== teamId) return false;

  if (!liveOwner && context.deadEmployeeSessionIds.has(session.id)) return false;

  if (isOrphanedTeamSession(session, context)) return false;

  return workspacePathsEqual(session.agentDir, project.path);
}

export function isEmployeeOwnedByTeam(
  employee: TeamOwnershipEmployee,
  project: TeamOwnershipProject,
): boolean {
  const teamId = teamIdForProject(project);
  return Boolean(teamId) && employee.teamAgentId.trim() === teamId;
}

/** Session ids referenced by the surviving employees of one team. */
export function collectTeamEmployeeSessionIds(
  employees: readonly TeamOwnershipEmployee[],
  teamAgentId: string,
): Set<string> {
  const ids = new Set<string>();
  for (const employee of employees) {
    if (employee.teamAgentId.trim() !== teamAgentId) continue;
    for (const id of employeeSessionIds(employee)) ids.add(id);
  }
  return ids;
}

/** Keep only sessions that are still attached to one of this team's employees. */
export function filterTeamEmployeeSessions<T extends TeamOwnershipSession>(
  sessions: readonly T[],
  employees: readonly TeamOwnershipEmployee[],
  teamAgentId: string,
): T[] {
  const owned = collectTeamEmployeeSessionIds(employees, teamAgentId);
  return sessions.filter((session) => {
    if (!owned.has(session.id)) return false;
    if (session.employeeId) {
      const employee = employees.find((item) => item.id === session.employeeId);
      if (employee && employee.teamAgentId.trim() !== teamAgentId) return false;
    }
    return true;
  });
}
