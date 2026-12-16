import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  updateSession: vi.fn(),
  listEmployees: vi.fn(),
  createEmployee: vi.fn(),
  updateEmployee: vi.fn(),
}));

vi.mock('@/api/sessionClient', () => ({
  updateSession: (...args: unknown[]) => mocks.updateSession(...args),
}));

vi.mock('@/config/services/employeeService', () => ({
  listEmployees: (...args: unknown[]) => mocks.listEmployees(...args),
  createEmployee: (...args: unknown[]) => mocks.createEmployee(...args),
  updateEmployee: (...args: unknown[]) => mocks.updateEmployee(...args),
}));

import type { EmployeeRecord } from '@/config/services/employeeService';
import { isLeaderEmployee } from '../../../shared/leaderEmployee';
import {
  getDefaultTeamLeaderRoleTitle,
  getDefaultTeamMemberRoleTitle,
  setSessionAsTeamLeader,
  syncTeamLeaderAfterEmployeeSave,
  unsetTeamLeader,
} from './teamLeaderService';

function makeEmployee(overrides: Partial<EmployeeRecord> & { id: string; name: string; activeSessionId: string }): EmployeeRecord {
  return {
    teamAgentId: 'team-1',
    archivedSessionIds: [],
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

describe('teamLeaderService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listEmployees.mockResolvedValue([]);
    mocks.createEmployee.mockImplementation(async (input) => ({
      id: 'emp-created',
      teamAgentId: input.teamAgentId,
      name: input.name,
      roleTitle: input.roleTitle,
      activeSessionId: input.activeSessionId,
      archivedSessionIds: [],
      createdAt: '2026-12-11T00:00:00Z',
      updatedAt: '2026-12-11T00:00:00Z',
    }));
    mocks.updateEmployee.mockImplementation(async (id: string, patch: { roleTitle?: string | null }) => ({
      id,
      teamAgentId: 'team-1',
      name: id === 'emp-old-leader' ? '项目负责人' : '普通成员',
      roleTitle: patch.roleTitle ?? undefined,
      activeSessionId: id === 'emp-old-leader' ? 'sess-old-leader' : 'sess-member',
      archivedSessionIds: [],
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-11T00:00:00Z',
    }));
    mocks.updateSession.mockImplementation(async (sessionId: string, patch: { pinned?: boolean }) => ({
      id: sessionId,
      agentDir: '/work/team-1',
      title: `Session ${sessionId}`,
      createdAt: '2026-12-01T00:00:00Z',
      lastActiveAt: '2026-12-11T00:00:00Z',
      ...(patch.pinned ? { pinnedAt: '2026-12-11T00:00:00Z' } : {}),
    }));
  });

  it('resolves locale-appropriate default leader and member role titles', () => {
    expect(getDefaultTeamLeaderRoleTitle('zh-CN')).toBe('负责人');
    expect(getDefaultTeamMemberRoleTitle('zh-CN')).toBe('执行智能体');
    expect(getDefaultTeamLeaderRoleTitle('en-US')).toBe('Lead');
    expect(getDefaultTeamMemberRoleTitle('en-US')).toBe('Executor');
    expect(isLeaderEmployee({ roleTitle: getDefaultTeamLeaderRoleTitle('zh-CN') })).toBe(true);
    expect(isLeaderEmployee({ roleTitle: getDefaultTeamLeaderRoleTitle('en-US') })).toBe(true);
    expect(isLeaderEmployee({ name: '项目负责人', roleTitle: getDefaultTeamMemberRoleTitle('zh-CN') })).toBe(false);
    expect(isLeaderEmployee({ name: 'Project Lead', roleTitle: getDefaultTeamMemberRoleTitle('en-US') })).toBe(false);
  });

  it('promotes a plain session without EmployeeRecord while preserving its title and pinning it', async () => {
    const result = await setSessionAsTeamLeader({
      teamAgentId: 'team-1',
      session: {
        id: 'sess-plain',
        title: '需求梳理讨论',
      },
      teamEmployees: [],
      leaderRoleTitle: '负责人',
      memberRoleTitle: '执行智能体',
    });

    expect(mocks.createEmployee).toHaveBeenCalledWith({
      teamAgentId: 'team-1',
      name: '需求梳理讨论',
      roleTitle: '负责人',
      activeSessionId: 'sess-plain',
    });
    expect(mocks.updateSession).toHaveBeenCalledWith('sess-plain', { pinned: true });
    expect(result.employee.name).toBe('需求梳理讨论');
    expect(isLeaderEmployee(result.employee)).toBe(true);
    expect(result.updatedSessions).toHaveLength(1);
    expect(result.updatedSessions[0]?.pinnedAt).toBeTruthy();
  });

  it('promotes an existing regular employee, preserves already-pinned state, and demotes + unpins previous template leader', async () => {
    const oldLeader = makeEmployee({
      id: 'emp-old-leader',
      name: '项目负责人',
      roleTitle: '负责人',
      activeSessionId: 'sess-old-leader',
    });
    const member = makeEmployee({
      id: 'emp-member',
      name: '前端架构师',
      roleTitle: '执行智能体',
      activeSessionId: 'sess-member',
    });

    const result = await setSessionAsTeamLeader({
      teamAgentId: 'team-1',
      session: {
        id: 'sess-member',
        title: '前端架构师',
        pinnedAt: '2026-12-10T00:00:00Z',
      },
      existingEmployee: member,
      teamEmployees: [oldLeader, member],
      sessionsById: new Map([
        ['sess-old-leader', { id: 'sess-old-leader', pinnedAt: '2026-12-09T00:00:00Z' }],
        ['sess-member', { id: 'sess-member', pinnedAt: '2026-12-10T00:00:00Z' }],
      ]),
      leaderRoleTitle: '负责人',
      memberRoleTitle: '执行智能体',
    });

    expect(mocks.updateEmployee).toHaveBeenCalledWith('emp-member', { roleTitle: '负责人' });
    // Already pinned target should not be redundantly toggled
    expect(mocks.updateSession).not.toHaveBeenCalledWith('sess-member', expect.anything());
    // Old leader named '项目负责人' MUST receive a non-empty non-leader roleTitle to prevent name fallback bounce
    expect(mocks.updateEmployee).toHaveBeenCalledWith('emp-old-leader', { roleTitle: '执行智能体' });
    expect(mocks.updateSession).toHaveBeenCalledWith('sess-old-leader', { pinned: false });
    expect(result.demotedEmployees).toHaveLength(1);
    expect(isLeaderEmployee(result.demotedEmployees[0])).toBe(false);
  });

  it('demotes a template leader named 项目负责人 via unsetTeamLeader without falling back to name', async () => {
    const oldLeader = makeEmployee({
      id: 'emp-old-leader',
      name: '项目负责人',
      roleTitle: '负责人',
      activeSessionId: 'sess-old-leader',
    });

    const result = await unsetTeamLeader({
      employee: oldLeader,
      session: { id: 'sess-old-leader', pinnedAt: '2026-12-09T00:00:00Z' },
      memberRoleTitle: '执行智能体',
    });

    expect(mocks.updateEmployee).toHaveBeenCalledWith('emp-old-leader', { roleTitle: '执行智能体' });
    expect(mocks.updateSession).toHaveBeenCalledWith('sess-old-leader', { pinned: false });
    expect(isLeaderEmployee(result.employee)).toBe(false);
  });

  it('reconciles pin and single-leader exclusivity after TeamEmployeesTab save', async () => {
    const oldLeader = makeEmployee({
      id: 'emp-old-leader',
      name: '项目负责人',
      roleTitle: '负责人',
      activeSessionId: 'sess-old-leader',
    });
    const newLeader = makeEmployee({
      id: 'emp-new-leader',
      name: '技术总管',
      roleTitle: '负责人',
      activeSessionId: 'sess-new-leader',
    });

    const promoted = await syncTeamLeaderAfterEmployeeSave({
      teamAgentId: 'team-1',
      savedEmployee: newLeader,
      wasLeaderBefore: false,
      isLeaderNow: true,
      memberRoleTitle: '执行智能体',
      teamEmployees: [oldLeader, newLeader],
    });

    expect(mocks.updateSession).toHaveBeenCalledWith('sess-new-leader', { pinned: true });
    expect(mocks.updateEmployee).toHaveBeenCalledWith('emp-old-leader', { roleTitle: '执行智能体' });
    expect(mocks.updateSession).toHaveBeenCalledWith('sess-old-leader', { pinned: false });
    expect(promoted.demotedEmployees).toHaveLength(1);
    expect(isLeaderEmployee(promoted.demotedEmployees[0])).toBe(false);

    vi.clearAllMocks();
    await syncTeamLeaderAfterEmployeeSave({
      teamAgentId: 'team-1',
      savedEmployee: { ...oldLeader, roleTitle: '执行智能体' },
      wasLeaderBefore: true,
      isLeaderNow: false,
      memberRoleTitle: '执行智能体',
      teamEmployees: [oldLeader],
    });
    expect(mocks.updateSession).toHaveBeenCalledWith('sess-old-leader', { pinned: false });
  });

  it('demotes legacy leaders bound to project.id alias and ignores missing/dead team employees', async () => {
    const legacyAliasLeader = makeEmployee({
      id: 'emp-legacy-leader',
      teamAgentId: 'project-id',
      name: '项目负责人',
      roleTitle: '负责人',
      activeSessionId: 'sess-legacy-leader',
    });
    const newLeader = makeEmployee({
      id: 'emp-new-leader',
      teamAgentId: 'team-agent-id',
      name: '技术总管',
      roleTitle: '负责人',
      activeSessionId: 'sess-new-leader',
    });
    const deadTeamLeader = makeEmployee({
      id: 'emp-dead-leader',
      teamAgentId: 'dead-team',
      name: '旧负责人',
      roleTitle: '负责人',
      activeSessionId: 'sess-dead-leader',
    });
    const missingTeamLeader = makeEmployee({
      id: 'emp-missing-team',
      teamAgentId: undefined as unknown as string,
      name: '无归属负责人',
      roleTitle: '负责人',
      activeSessionId: 'sess-missing-team',
    });

    const result = await syncTeamLeaderAfterEmployeeSave({
      teamAgentId: 'team-agent-id',
      teamAgentIds: ['project-id'],
      savedEmployee: newLeader,
      wasLeaderBefore: false,
      isLeaderNow: true,
      memberRoleTitle: '执行智能体',
      teamEmployees: [legacyAliasLeader, newLeader, deadTeamLeader, missingTeamLeader],
    });

    expect(mocks.updateEmployee).toHaveBeenCalledWith('emp-legacy-leader', {
      roleTitle: '执行智能体',
    });
    expect(mocks.updateSession).toHaveBeenCalledWith('sess-legacy-leader', { pinned: false });
    expect(mocks.updateEmployee).not.toHaveBeenCalledWith('emp-dead-leader', expect.anything());
    expect(mocks.updateEmployee).not.toHaveBeenCalledWith('emp-missing-team', expect.anything());
    expect(result.demotedEmployees.map((item) => item.id)).toEqual(['emp-legacy-leader']);
  });
});
