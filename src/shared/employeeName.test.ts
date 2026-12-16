import { describe, expect, it } from 'vitest';
import {
  deduplicateTeamEmployeeNames,
  findDuplicateEmployeeInTeam,
  type EmployeeNameLike,
} from './employeeName';

function employee(overrides: Partial<EmployeeNameLike> & { id: string; name: string }): EmployeeNameLike {
  return {
    teamAgentId: 'team-agent-id',
    ...overrides,
  };
}

describe('employeeName team identity helpers', () => {
  it('treats both live project aliases as one team and tolerates missing teamAgentId', () => {
    const teamId = { id: 'project-id', agentId: 'team-agent-id' };
    const employees: EmployeeNameLike[] = [
      employee({ id: 'emp-agent', teamAgentId: 'team-agent-id', name: '负责人' }),
      employee({ id: 'emp-legacy', teamAgentId: 'project-id', name: '执行智能体' }),
      employee({ id: 'emp-dead', teamAgentId: 'dead-team', name: '负责人' }),
      employee({ id: 'emp-legacy-missing', teamAgentId: undefined, name: '旧成员' }),
    ];

    // Duplicate detection sees both live aliases, ignores other teams and missing legacy records.
    expect(
      findDuplicateEmployeeInTeam(employees, 'team-agent-id', '负责人')?.id,
    ).toBe('emp-agent');
    expect(
      findDuplicateEmployeeInTeam(employees, 'project-id', '执行智能体')?.id,
    ).toBe('emp-legacy');
    expect(
      findDuplicateEmployeeInTeam(employees, ['team-agent-id', 'project-id'], '旧成员'),
    ).toBeUndefined();
    expect(
      findDuplicateEmployeeInTeam(employees, ['team-agent-id', 'project-id'], '负责人')?.id,
    ).toBe('emp-agent');
    expect(
      findDuplicateEmployeeInTeam(employees, 'project-id', '负责人', 'emp-agent'),
    ).toBeUndefined();

    // Never crashes on missing/empty team values.
    expect(findDuplicateEmployeeInTeam(employees, undefined, '负责人')).toBeUndefined();
    expect(
      findDuplicateEmployeeInTeam(
        [employee({ id: 'emp-empty', teamAgentId: undefined, name: '无归属' })],
        'dead-team',
        '无归属',
      ),
    ).toBeUndefined();

    expect(deduplicateTeamEmployeeNames(employees)).toEqual({
      employees,
      renamed: [],
    });
    expect(teamId).toEqual({ id: 'project-id', agentId: 'team-agent-id' });
  });
});
