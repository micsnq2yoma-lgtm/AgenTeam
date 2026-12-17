import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: false,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}));

vi.mock('@/utils/browserMock', () => ({
  isTauriEnvironment: () => mocks.isTauri,
}));

import {
  applyOptimisticEmployeeNameForSession,
  getEmployeesSnapshot,
  refreshEmployees,
  createEmployee,
  deleteEmployee,
  listEmployees,
  resetEmployeeTurn,
  resetFallbackEmployeeStore,
  updateEmployee,
  type EmployeeRecord,
} from './employeeService';

describe('employeeService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isTauri = false;
    resetFallbackEmployeeStore();
  });

  it.each([false, true])('does not stamp an optimistic title on both candidates (reverse=%s)', async reverse => {
    mocks.isTauri = true;
    const a = { id: 'emp-a', teamAgentId: 'team', name: '原工位', activeSessionId: 'next',
      archivedSessionIds: ['previous'], createdAt: '2026-01-01', updatedAt: '2026-01-02' };
    const b = { ...a, id: 'next', name: 'New Chat', archivedSessionIds: [] };
    const rows = reverse ? [b, a] : [a, b];
    const original = rows.map(item => item.name);
    mocks.invoke.mockResolvedValueOnce(rows);
    await refreshEmployees({ force: true });
    applyOptimisticEmployeeNameForSession('next', '手动改名');
    expect(getEmployeesSnapshot().map(item => item.name)).toEqual(original);
    mocks.invoke.mockResolvedValueOnce([{ ...a, name: '手动改名' }]);
    await refreshEmployees({ force: true });
    expect(getEmployeesSnapshot()).toEqual([{ ...a, name: '手动改名' }]);
  });

  it('invokes exact Tauri IPC commands when running in Tauri', async () => {
    mocks.isTauri = true;
    const sample: EmployeeRecord = {
      id: 'emp-1',
      teamAgentId: 'team-1',
      name: '工程师',
      roleTitle: 'Rust 底座',
      defaultTarget: { runtime: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'medium' },
      permissionMode: 'auto',
      activeSessionId: 'sess-1',
      archivedSessionIds: [],
      createdAt: '2026-12-06T00:00:00Z',
      updatedAt: '2026-12-06T00:00:00Z',
    };

    mocks.invoke.mockResolvedValueOnce([sample]);
    expect(await listEmployees('team-1')).toEqual([sample]);
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_list_employees', { teamAgentId: 'team-1' });

    mocks.invoke.mockResolvedValueOnce(sample);
    await createEmployee({
      teamAgentId: 'team-1',
      name: '  工程师 ',
      roleTitle: ' Rust 底座 ',
      defaultTarget: { runtime: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'medium' },
      permissionMode: 'auto',
    });
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_create_employee', {
      input: {
        teamAgentId: 'team-1',
        name: '工程师',
        roleTitle: 'Rust 底座',
        defaultTarget: { runtime: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'medium' },
        permissionMode: 'auto',
      },
    });

    mocks.invoke.mockResolvedValueOnce({ ...sample, roleTitle: '首席架构师' });
    await updateEmployee('emp-1', { roleTitle: '首席架构师' });
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_update_employee', {
      employeeId: 'emp-1',
      patch: { roleTitle: '首席架构师' },
    });

    mocks.invoke.mockResolvedValueOnce({ ...sample, activeSessionId: 'sess-2', archivedSessionIds: ['sess-1'] });
    await resetEmployeeTurn('emp-1', 'sess-2');
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_reset_employee_turn', {
      employeeId: 'emp-1',
      newSessionId: 'sess-2',
    });

    mocks.invoke.mockResolvedValueOnce(true);
    expect(await deleteEmployee('emp-1')).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_delete_employee', { employeeId: 'emp-1' });
  });

  it('gracefully degrades to an in-memory store outside Tauri', async () => {
    mocks.isTauri = false;
    const created = await createEmployee({
      teamAgentId: 'team-a',
      name: '研发一号',
      roleTitle: '前端',
      defaultTarget: { runtime: 'builtin', model: 'claude-sonnet' },
      permissionMode: 'plan',
    });
    await createEmployee({ teamAgentId: 'team-b', name: '其他团队员工' });

    const teamAList = await listEmployees('team-a');
    expect(teamAList).toHaveLength(1);
    expect(teamAList[0].name).toBe('研发一号');

    const updated = await updateEmployee(created.id, { roleTitle: '全栈', permissionMode: null });
    expect(updated.roleTitle).toBe('全栈');
    expect(updated.permissionMode).toBeUndefined();

    const rotated = await resetEmployeeTurn(created.id, 'sess-next');
    expect(rotated.activeSessionId).toBe('sess-next');
    expect(rotated.archivedSessionIds).toEqual([created.activeSessionId]);

    expect(await deleteEmployee(created.id)).toBe(true);
    expect(await listEmployees('team-a')).toHaveLength(0);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
});
