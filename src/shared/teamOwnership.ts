/**
 * Team ownership isolation for sessions and employees.
 *
 * A workspace path is not an ownership identity: deleting a managed team and
 * creating another team with the same (or a case-variant) folder name reuses
 * the path. Sessions and EmployeeRecords left behind by the deleted team must
 * never be re-attributed to the new team.
 *
 * Identity table (kept in parity with Rust `employee_store::read_workspace_to_agent_map`):
 * - A live project owns BOTH its `project.agentId` (preferred) and its
 *   `project.id`. Legacy employees/sessions bound to the old `project.id` stay
 *   visible while that project is live.
 * - Explicit `teamAgentId`/session `agentId` values not owned by any live
 *   project are dead and strictly rejected.
 * - Legacy EmployeeRecords with missing/empty `teamAgentId` are incomplete
 *   records, not dead ones: they never throw and never poison their sessions.
 */
import { normalizeWorkspacePathIdentity, workspacePathsEqual } from './workspacePath';

export interface TeamOwnershipProject {
  id?: string | null;
  agentId?: string | null;
  path?: string | null;
}

export interface TeamOwnershipEmployee {
  id: string;
  teamAgentId?: string | null;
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
  /** Null means competing active claims. Archives never establish an active claim. */
  activeProjects: ReadonlyMap<string, TeamOwnershipProject | null>;
  /** Sessions claimed as active by employees belonging to distinct live projects. */
  competingTeamActiveSessions: ReadonlySet<string>;
  ambiguousPaths: ReadonlySet<string>;
  employeeById: ReadonlyMap<string, TeamOwnershipEmployee>;
  /** Sessions owned by a live employee, mapped to that employee's live team. */
  liveSessionOwners: ReadonlyMap<string, string>;
  /** Sessions referenced by employees whose explicit team no longer exists. */
  deadEmployeeSessionIds: ReadonlySet<string>;
}

export interface TeamEmployeeFilterOptions {
  /** Keep sessions of legacy EmployeeRecords whose `teamAgentId` is missing/empty. */
  includeUnscopedLegacy?: boolean;
}

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Canonical primary identity for display/creation: `project.agentId` then `project.id`. */
export function teamIdForProject(project: TeamOwnershipProject): string {
  return trimmed(project.agentId) || trimmed(project.id);
}

/** Every live identity a project owns (alias-compatible with Rust `live_agent_ids`). */
export function projectIdentityIds(project: TeamOwnershipProject): string[] {
  const ids: string[] = [];
  for (const candidate of [trimmed(project.agentId), trimmed(project.id)]) {
    if (candidate && !ids.includes(candidate)) ids.push(candidate);
  }
  return ids;
}

/** Safe `teamAgentId` reader for legacy records with missing or null field. */
export function employeeTeamId(employee: TeamOwnershipEmployee): string {
  return trimmed(employee.teamAgentId);
}

function targetTeamSet(teamAgentId: string | readonly string[]): Set<string> {
  const values = typeof teamAgentId === 'string' ? [teamAgentId] : teamAgentId;
  const targets = new Set<string>();
  for (const value of values) {
    const id = trimmed(value);
    if (id) targets.add(id);
  }
  return targets;
}

function employeeSessionIds(employee: TeamOwnershipEmployee): string[] {
  const ids: string[] = [];
  const active = trimmed(employee.activeSessionId);
  if (active) ids.push(active);
  for (const id of employee.archivedSessionIds ?? []) {
    const value = trimmed(id);
    if (value) ids.push(value);
  }
  return ids;
}

export function createTeamOwnershipContext(
  projects: readonly TeamOwnershipProject[],
  employees: readonly TeamOwnershipEmployee[],
): TeamOwnershipContext {
  const liveTeamIds = new Set<string>();
  const projectById = new Map<string, TeamOwnershipProject>();
  const paths = new Set<string>();
  const ambiguousPaths = new Set<string>();
  const activeProjects = new Map<string, TeamOwnershipProject | null>();
  const firstActiveProject = new Map<string, TeamOwnershipProject>();
  const competingTeamActiveSessions = new Set<string>();
  for (const project of projects) {
    const path = normalizeWorkspacePathIdentity(project.path ?? '');
    if (paths.has(path)) ambiguousPaths.add(path);
    paths.add(path);
    for (const id of projectIdentityIds(project)) {
      liveTeamIds.add(id);
      projectById.set(id, project);
    }
  }

  const employeeById = new Map<string, TeamOwnershipEmployee>();
  const liveSessionOwners = new Map<string, string>();
  const deadEmployeeSessionIds = new Set<string>();

  for (const employee of employees) {
    employeeById.set(employee.id, employee);
    const teamId = employeeTeamId(employee);
    const sessionIds = employeeSessionIds(employee);
    if (!teamId) {
      // Legacy incomplete record: cannot claim liveness and cannot mark death.
      continue;
    }
    if (liveTeamIds.has(teamId)) {
      const active = trimmed(employee.activeSessionId);
      if (active) {
        const project = projectById.get(teamId)!;
        const prior = firstActiveProject.get(active);
        if (!prior) {
          firstActiveProject.set(active, project);
          activeProjects.set(active, project);
        } else {
          // Any duplicate active claim disables deleted-desk rescue (`activeProjects = null`),
          // while only cross-project competing claims mark the session as orphaned.
          activeProjects.set(active, null);
          if (prior !== project) competingTeamActiveSessions.add(active);
        }
      }
      for (const sessionId of sessionIds) {
        if (sessionId === trimmed(employee.activeSessionId) || !liveSessionOwners.has(sessionId)) {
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

  return {
    liveTeamIds,
    activeProjects,
    competingTeamActiveSessions,
    ambiguousPaths,
    employeeById,
    liveSessionOwners,
    deadEmployeeSessionIds,
  };
}

/** True when the session carries or inherits an owner from a deleted team. */
export function isOrphanedTeamSession(
  session: TeamOwnershipSession,
  context: TeamOwnershipContext,
): boolean {
  const explicitTeam = trimmed(session.agentId);
  if (explicitTeam && !context.liveTeamIds.has(explicitTeam)) return true;

  const employeeId = trimmed(session.employeeId);
  const active = context.activeProjects.get(session.id);
  if (context.competingTeamActiveSessions.has(session.id)) return true;
  if (active) {
    const ids = projectIdentityIds(active);
    if (!workspacePathsEqual(session.agentDir, active.path) || (explicitTeam && !ids.includes(explicitTeam))) return true;
    const linked = context.employeeById.get(employeeId);
    if (linked && employeeTeamId(linked) && !ids.includes(employeeTeamId(linked))) return true;
  }
  if (employeeId) {
    const employee = context.employeeById.get(employeeId);
    if (!employee) {
      const path = normalizeWorkspacePathIdentity(session.agentDir ?? '');
      return !active || !path || context.ambiguousPaths.has(path)
        || (session.agentId !== undefined && !explicitTeam);
    }
    const employeeTeam = employeeTeamId(employee);
    // Explicit dead team is rejected; legacy empty teamAgentId is retained.
    if (employeeTeam && !context.liveTeamIds.has(employeeTeam)) return true;
  }

  const liveOwner = context.liveSessionOwners.get(session.id);
  if (liveOwner) return false;
  return context.deadEmployeeSessionIds.has(session.id);
}

/** True when `session` belongs to `project`'s live team (either live project id). */
export function isSessionOwnedByTeam(
  session: TeamOwnershipSession,
  project: TeamOwnershipProject,
  context: TeamOwnershipContext,
  deletedSessionIds?: ReadonlySet<string>,
): boolean {
  // The roster reader independently verifies reassignment on disk. A stale
  // copy of the original desk or an archived reference must not override deletion.
  if (deletedSessionIds?.has(session.id) && (!trimmed(session.employeeId)
    || context.employeeById.has(trimmed(session.employeeId)) || !context.activeProjects.get(session.id))) {
    return false;
  }
  const projectIds = projectIdentityIds(project);
  if (projectIds.length === 0 || !projectIds.some((id) => context.liveTeamIds.has(id))) {
    return false;
  }

  const explicitTeam = trimmed(session.agentId);
  if (explicitTeam && !projectIds.includes(explicitTeam)) return false;

  const employeeId = trimmed(session.employeeId);
  if (employeeId) {
    const employee = context.employeeById.get(employeeId);
    const employeeTeam = employee ? employeeTeamId(employee) : undefined;
    if (employeeTeam && !projectIds.includes(employeeTeam)) return false;
  }

  const liveOwner = context.liveSessionOwners.get(session.id);
  if (liveOwner && !projectIds.includes(liveOwner)) return false;

  if (!liveOwner && context.deadEmployeeSessionIds.has(session.id)) return false;

  if (isOrphanedTeamSession(session, context)) return false;

  return workspacePathsEqual(session.agentDir, project.path);
}

export function isEmployeeOwnedByTeam(
  employee: TeamOwnershipEmployee,
  project: TeamOwnershipProject,
): boolean {
  const teamId = employeeTeamId(employee);
  if (!teamId) return false;
  return projectIdentityIds(project).includes(teamId);
}

/** Session ids referenced by the surviving employees of one team. */
export function collectTeamEmployeeSessionIds(
  employees: readonly TeamOwnershipEmployee[],
  teamAgentId: string | readonly string[],
  options: TeamEmployeeFilterOptions = {},
): Set<string> {
  const targets = targetTeamSet(teamAgentId);
  const ids = new Set<string>();
  if (targets.size === 0) return ids;
  for (const employee of employees) {
    const teamId = employeeTeamId(employee);
    if (teamId) {
      if (!targets.has(teamId)) continue;
    } else if (!options.includeUnscopedLegacy) {
      continue;
    }
    for (const id of employeeSessionIds(employee)) ids.add(id);
  }
  return ids;
}

/** Keep only sessions that are still attached to one of this team's employees. */
export function filterTeamEmployeeSessions<T extends TeamOwnershipSession>(
  sessions: readonly T[],
  employees: readonly TeamOwnershipEmployee[],
  teamAgentId: string | readonly string[],
  options: TeamEmployeeFilterOptions = {},
): T[] {
  const targets = targetTeamSet(teamAgentId);
  const owned = collectTeamEmployeeSessionIds(employees, teamAgentId, options);
  return sessions.filter((session) => {
    if (!owned.has(session.id)) return false;
    const explicitTeam = trimmed(session.agentId);
    if (explicitTeam && !targets.has(explicitTeam)) return false;
    if (session.employeeId) {
      const employee = employees.find((item) => item.id === session.employeeId);
      if (employee) {
        const employeeTeam = employeeTeamId(employee);
        if (employeeTeam) {
          if (!targets.has(employeeTeam)) return false;
        } else if (!options.includeUnscopedLegacy) {
          return false;
        }
      }
    }
    return true;
  });
}
