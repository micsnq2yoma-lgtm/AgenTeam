import { updateSession, type SessionMetadata } from '@/api/sessionClient';
import {
  createEmployee,
  listEmployees,
  updateEmployee,
  type EmployeeRecord,
} from '@/config/services/employeeService';
import { getSessionDisplayText } from '@/utils/taskCenterUtils';
import { isLeaderEmployee } from '../../../shared/leaderEmployee';

export function getDefaultTeamLeaderRoleTitle(language?: string): string {
  return (language ?? '').toLowerCase().startsWith('zh') ? '负责人' : 'Lead';
}

export function getDefaultTeamMemberRoleTitle(language?: string): string {
  return (language ?? '').toLowerCase().startsWith('zh') ? '执行智能体' : 'Executor';
}

export interface TeamLeaderMutationResult {
  employee: EmployeeRecord;
  demotedEmployees: EmployeeRecord[];
  updatedSessions: SessionMetadata[];
}

export interface DemoteOtherTeamLeadersOptions {
  teamAgentId: string;
  keepEmployeeId: string;
  memberRoleTitle: string;
  teamEmployees?: readonly EmployeeRecord[];
  sessionsById?: ReadonlyMap<string, Pick<SessionMetadata, 'id' | 'pinnedAt'>>;
}

export interface SetSessionAsTeamLeaderOptions {
  teamAgentId: string;
  session: Pick<SessionMetadata, 'id' | 'title' | 'lastMessagePreview' | 'pinnedAt'>;
  existingEmployee?: EmployeeRecord | null;
  teamEmployees?: readonly EmployeeRecord[];
  sessionsById?: ReadonlyMap<string, Pick<SessionMetadata, 'id' | 'pinnedAt'>>;
  leaderRoleTitle: string;
  memberRoleTitle: string;
}

export interface UnsetTeamLeaderOptions {
  employee: EmployeeRecord;
  session?: Pick<SessionMetadata, 'id' | 'pinnedAt'> | null;
  memberRoleTitle: string;
}

export interface SyncTeamLeaderAfterEmployeeSaveOptions {
  teamAgentId: string;
  savedEmployee: EmployeeRecord;
  wasLeaderBefore: boolean;
  isLeaderNow: boolean;
  memberRoleTitle: string;
  teamEmployees?: readonly EmployeeRecord[];
  sessionsById?: ReadonlyMap<string, Pick<SessionMetadata, 'id' | 'pinnedAt'>>;
}

async function unpinSessionBestEffort(
  sessionId: string | undefined,
  sessionsById?: ReadonlyMap<string, Pick<SessionMetadata, 'id' | 'pinnedAt'>>,
): Promise<SessionMetadata | null> {
  const trimmed = sessionId?.trim();
  if (!trimmed) return null;
  if (sessionsById) {
    const known = sessionsById.get(trimmed);
    if (known && !known.pinnedAt) return null;
  }
  try {
    return await updateSession(trimmed, { pinned: false });
  } catch {
    return null;
  }
}

/**
 * Enforces single-leader mode within `teamAgentId`:
 * demotes every other leader employee to a non-empty non-leader `roleTitle`
 * (preventing `isLeaderEmployee`'s name-fallback from bouncing back to true)
 * and unpins their active sessions.
 */
export async function demoteOtherTeamLeaders({
  teamAgentId,
  keepEmployeeId,
  memberRoleTitle,
  teamEmployees,
  sessionsById,
}: DemoteOtherTeamLeadersOptions): Promise<{
  demotedEmployees: EmployeeRecord[];
  updatedSessions: SessionMetadata[];
}> {
  const resolvedMemberRole = memberRoleTitle.trim() || 'Executor';
  const candidates = teamEmployees
    ? teamEmployees.filter((item) => item.teamAgentId === teamAgentId)
    : await listEmployees(teamAgentId);

  const otherLeaders = candidates.filter(
    (item) => item.teamAgentId === teamAgentId && item.id !== keepEmployeeId && isLeaderEmployee(item),
  );

  const demotedEmployees: EmployeeRecord[] = [];
  const updatedSessions: SessionMetadata[] = [];

  for (const other of otherLeaders) {
    const demoted = await updateEmployee(other.id, { roleTitle: resolvedMemberRole });
    demotedEmployees.push(demoted);
    const unpinned = await unpinSessionBestEffort(other.activeSessionId, sessionsById);
    if (unpinned) {
      updatedSessions.push(unpinned);
    }
  }

  return { demotedEmployees, updatedSessions };
}

/**
 * Promotes a session (either bound to an existing employee or a plain chat session)
 * to be the sole team leader for `teamAgentId`:
 * - Preserves the session's existing display name when creating a new EmployeeRecord.
 * - Preserves custom leader `roleTitle` if the employee already has one matching `isLeaderEmployee`.
 * - Pins the target session (without toggling off an already-pinned session).
 * - Demotes and unpins any previous leaders in the same team.
 */
export async function setSessionAsTeamLeader({
  teamAgentId,
  session,
  existingEmployee,
  teamEmployees,
  sessionsById,
  leaderRoleTitle,
  memberRoleTitle,
}: SetSessionAsTeamLeaderOptions): Promise<TeamLeaderMutationResult> {
  const resolvedLeaderRole = leaderRoleTitle.trim() || 'Lead';
  const allTeamEmployees = teamEmployees
    ? teamEmployees.filter((item) => item.teamAgentId === teamAgentId)
    : await listEmployees(teamAgentId);

  const boundEmployee =
    existingEmployee
    ?? allTeamEmployees.find((item) => item.activeSessionId === session.id)
    ?? null;

  let targetEmployee: EmployeeRecord;
  if (boundEmployee) {
    const hasCustomLeaderRole =
      Boolean(boundEmployee.roleTitle?.trim()) && isLeaderEmployee({ roleTitle: boundEmployee.roleTitle });
    targetEmployee = hasCustomLeaderRole
      ? boundEmployee
      : await updateEmployee(boundEmployee.id, { roleTitle: resolvedLeaderRole });
  } else {
    const preservedName = getSessionDisplayText(session).trim() || session.title?.trim() || resolvedLeaderRole;
    targetEmployee = await createEmployee({
      teamAgentId,
      name: preservedName,
      roleTitle: resolvedLeaderRole,
      activeSessionId: session.id,
    });
  }

  const updatedSessions: SessionMetadata[] = [];
  if (!session.pinnedAt) {
    const pinned = await updateSession(session.id, { pinned: true });
    if (pinned) {
      updatedSessions.push(pinned);
    }
  }

  const { demotedEmployees, updatedSessions: demotedSessions } = await demoteOtherTeamLeaders({
    teamAgentId,
    keepEmployeeId: targetEmployee.id,
    memberRoleTitle,
    teamEmployees: allTeamEmployees,
    sessionsById,
  });
  updatedSessions.push(...demotedSessions);

  return {
    employee: targetEmployee,
    demotedEmployees,
    updatedSessions,
  };
}

/**
 * Demotes an existing team leader back to a regular team member:
 * - Writes a non-empty non-leader `roleTitle` so `isLeaderEmployee` cannot fall back to `name`.
 * - Unpins the leader's active session if pinned.
 */
export async function unsetTeamLeader({
  employee,
  session,
  memberRoleTitle,
}: UnsetTeamLeaderOptions): Promise<{
  employee: EmployeeRecord;
  updatedSessions: SessionMetadata[];
}> {
  const resolvedMemberRole = memberRoleTitle.trim() || 'Executor';
  const updatedEmployee = await updateEmployee(employee.id, { roleTitle: resolvedMemberRole });
  const updatedSessions: SessionMetadata[] = [];

  const shouldUnpin = session ? Boolean(session.pinnedAt) : Boolean(employee.activeSessionId);
  if (shouldUnpin && employee.activeSessionId) {
    const unpinned = await updateSession(employee.activeSessionId, { pinned: false });
    if (unpinned) {
      updatedSessions.push(unpinned);
    }
  }

  return {
    employee: updatedEmployee,
    updatedSessions,
  };
}

/**
 * Reconciles pin state and single-leader exclusivity after TeamEmployeesTab
 * creates or edits an employee record.
 */
export async function syncTeamLeaderAfterEmployeeSave({
  teamAgentId,
  savedEmployee,
  wasLeaderBefore,
  isLeaderNow,
  memberRoleTitle,
  teamEmployees,
  sessionsById,
}: SyncTeamLeaderAfterEmployeeSaveOptions): Promise<{
  demotedEmployees: EmployeeRecord[];
  updatedSessions: SessionMetadata[];
}> {
  const updatedSessions: SessionMetadata[] = [];

  if (isLeaderNow) {
    if (savedEmployee.activeSessionId) {
      const pinned = await updateSession(savedEmployee.activeSessionId, { pinned: true }).catch(() => null);
      if (pinned) {
        updatedSessions.push(pinned);
      }
    }
    const { demotedEmployees, updatedSessions: demotedSessions } = await demoteOtherTeamLeaders({
      teamAgentId,
      keepEmployeeId: savedEmployee.id,
      memberRoleTitle,
      teamEmployees,
      sessionsById,
    });
    updatedSessions.push(...demotedSessions);
    return { demotedEmployees, updatedSessions };
  }

  if (wasLeaderBefore && !isLeaderNow && savedEmployee.activeSessionId) {
    const unpinned = await unpinSessionBestEffort(savedEmployee.activeSessionId, sessionsById);
    if (unpinned) {
      updatedSessions.push(unpinned);
    }
  }

  return { demotedEmployees: [], updatedSessions };
}
