import { describe, expect, it } from 'vitest';
import type { EmployeeRecord } from './employeeService';
import {
  buildChannelBindingPatch,
  resolveTeamLeaderBinding,
} from './channelLeaderBinding';

function makeEmployee(overrides: Partial<EmployeeRecord> & Pick<EmployeeRecord, 'id' | 'name' | 'activeSessionId'>): EmployeeRecord {
  return {
    teamAgentId: 'team-1',
    archivedSessionIds: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('channelLeaderBinding', () => {
  it('resolves designated team leader via isLeaderEmployee and ignores non-leaders', () => {
    const member = makeEmployee({
      id: 'emp-member',
      name: '研发工程师',
      roleTitle: '执行智能体',
      activeSessionId: 'sess-member',
      createdAt: '2026-12-01T00:00:00.000Z',
    });
    const leader = makeEmployee({
      id: 'emp-leader',
      name: '项目负责人',
      roleTitle: '团队负责人',
      activeSessionId: 'sess-leader',
      createdAt: '2026-12-02T00:00:00.000Z',
    });

    expect(resolveTeamLeaderBinding([member, leader])).toEqual({
      boundEmployeeId: 'emp-leader',
      defaultSessionId: 'sess-leader',
    });

    // Returns null when no leader exists (never falls back to regular member).
    expect(resolveTeamLeaderBinding([member])).toBeNull();

    // Skips leader with empty activeSessionId.
    expect(resolveTeamLeaderBinding([
      makeEmployee({ id: 'emp-empty', name: '负责人', roleTitle: '负责人', activeSessionId: '   ' }),
    ])).toBeNull();
  });

  it('builds consistent binding patches for employee session, plain session, and explicit clear', () => {
    const employees = [
      makeEmployee({ id: 'emp-leader', name: '负责人', roleTitle: '负责人', activeSessionId: 'sess-leader' }),
      makeEmployee({ id: 'emp-member', name: '成员', roleTitle: '执行智能体', activeSessionId: 'sess-member' }),
    ];

    expect(buildChannelBindingPatch('sess-member', employees)).toEqual({
      defaultSessionId: 'sess-member',
      boundEmployeeId: 'emp-member',
      bindingExplicitlyCleared: undefined,
    });

    expect(buildChannelBindingPatch('sess-standalone', employees)).toEqual({
      defaultSessionId: 'sess-standalone',
      boundEmployeeId: undefined,
      bindingExplicitlyCleared: undefined,
    });

    expect(buildChannelBindingPatch(undefined, employees)).toEqual({
      defaultSessionId: undefined,
      boundEmployeeId: undefined,
      bindingExplicitlyCleared: true,
    });
  });
});
