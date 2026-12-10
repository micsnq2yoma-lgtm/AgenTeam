import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: true,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}));

vi.mock('@/utils/browserMock', () => ({
  isTauriEnvironment: () => mocks.isTauri,
}));

import {
  __resetEmployeeStoreForTest,
  createEmployee,
  refreshEmployees,
  resetEmployeeTurn,
  type EmployeeRecord,
} from '@/config/services/employeeService';
import { useEmployees } from './useEmployees';

function makeEmployee(overrides: Partial<EmployeeRecord> = {}): EmployeeRecord {
  return {
    id: 'emp-1',
    teamAgentId: 'team-1',
    name: '前端工程师',
    activeSessionId: 'sess-1',
    archivedSessionIds: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function Subscriber({ label }: { label: string }) {
  const employees = useEmployees();
  return (
    <div data-testid={label}>
      {employees.map((e) => `${e.id}:${e.activeSessionId}:[${e.archivedSessionIds.join(',')}]`).join('|')}
    </div>
  );
}

describe('useEmployees shared store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isTauri = true;
    __resetEmployeeStoreForTest();
  });

  it('loads once for multiple concurrent subscribers and updates all subscribers on resetEmployeeTurn', async () => {
    const initial = makeEmployee();
    mocks.invoke.mockResolvedValueOnce([initial]);

    render(
      <>
        <Subscriber label="sub-a" />
        <Subscriber label="sub-b" />
      </>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('sub-a')).toHaveTextContent('emp-1:sess-1:[]');
      expect(screen.getByTestId('sub-b')).toHaveTextContent('emp-1:sess-1:[]');
    });
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_list_employees', {});

    const rotated = makeEmployee({
      activeSessionId: 'sess-2',
      archivedSessionIds: ['sess-1'],
    });
    mocks.invoke.mockResolvedValueOnce(rotated);

    await act(async () => {
      await resetEmployeeTurn('emp-1', 'sess-2');
    });

    expect(screen.getByTestId('sub-a')).toHaveTextContent('emp-1:sess-2:[sess-1]');
    expect(screen.getByTestId('sub-b')).toHaveTextContent('emp-1:sess-2:[sess-1]');
  });

  it('prevents a stale concurrent refresh from overwriting a newer forced refresh result', async () => {
    let resolveFirst!: (value: EmployeeRecord[]) => void;
    let resolveSecond!: (value: EmployeeRecord[]) => void;

    mocks.invoke
      .mockImplementationOnce(() => new Promise<EmployeeRecord[]>((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<EmployeeRecord[]>((resolve) => { resolveSecond = resolve; }));

    render(<Subscriber label="sub" />);

    // First refresh started by initial mount; now trigger a forced newer refresh before the first finishes.
    const secondPromise = refreshEmployees({ force: true });

    await act(async () => {
      resolveSecond([makeEmployee({ activeSessionId: 'sess-newer', archivedSessionIds: ['sess-old'] })]);
      await secondPromise;
    });

    expect(screen.getByTestId('sub')).toHaveTextContent('emp-1:sess-newer:[sess-old]');

    // Now the older first request resolves late — it must NOT overwrite the newer snapshot.
    await act(async () => {
      resolveFirst([makeEmployee({ activeSessionId: 'sess-stale', archivedSessionIds: [] })]);
      await Promise.resolve();
    });

    expect(screen.getByTestId('sub')).toHaveTextContent('emp-1:sess-newer:[sess-old]');
  });

  it('reloads full list when a write happens while the initial load is still pending (R2)', async () => {
    let resolveInitial!: (value: EmployeeRecord[]) => void;
    let resolveFollowUp!: (value: EmployeeRecord[]) => void;

    const existing = makeEmployee({ id: 'emp-existing', activeSessionId: 'sess-existing' });
    const created = makeEmployee({ id: 'emp-new', activeSessionId: 'sess-new' });

    mocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === 'cmd_create_employee') return Promise.resolve(created);
      if (cmd === 'cmd_list_employees') {
        if (!resolveInitial) {
          return new Promise<EmployeeRecord[]>((resolve) => { resolveInitial = resolve; });
        }
        return new Promise<EmployeeRecord[]>((resolve) => { resolveFollowUp = resolve; });
      }
      return Promise.resolve([]);
    });

    render(<Subscriber label="sub" />);

    // Write while initial load is still pending.
    await act(async () => {
      await createEmployee({ teamAgentId: 'team-1', name: '新员工', activeSessionId: 'sess-new' });
    });

    // Newly created employee is immediately visible, and a follow-up full load was scheduled.
    expect(screen.getByTestId('sub')).toHaveTextContent('emp-new:sess-new:[]');
    expect(resolveFollowUp).toBeTypeOf('function');

    // Stale initial load resolves — ignored because generation moved forward.
    await act(async () => {
      resolveInitial([existing]);
      await Promise.resolve();
    });
    expect(screen.getByTestId('sub')).toHaveTextContent('emp-new:sess-new:[]');

    // Follow-up authoritative full load resolves — both existing and new employees are present.
    await act(async () => {
      resolveFollowUp([existing, created]);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByTestId('sub')).toHaveTextContent(
        'emp-existing:sess-existing:[]|emp-new:sess-new:[]',
      );
    });
  });

  it('recovers full employee list when a write happens after initial load failed (R2)', async () => {
    const existing = makeEmployee({ id: 'emp-existing', activeSessionId: 'sess-existing' });
    const created = makeEmployee({ id: 'emp-new', activeSessionId: 'sess-new' });
    let listCalls = 0;

    mocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === 'cmd_create_employee') return Promise.resolve(created);
      if (cmd === 'cmd_list_employees') {
        listCalls += 1;
        if (listCalls === 1) return Promise.reject(new Error('transient io error'));
        return Promise.resolve([existing, created]);
      }
      return Promise.resolve([]);
    });

    render(<Subscriber label="sub" />);
    await waitFor(() => expect(listCalls).toBe(1));

    await act(async () => {
      await createEmployee({ teamAgentId: 'team-1', name: '新员工', activeSessionId: 'sess-new' });
    });

    await waitFor(() => {
      expect(screen.getByTestId('sub')).toHaveTextContent(
        'emp-existing:sess-existing:[]|emp-new:sess-new:[]',
      );
    });
    expect(listCalls).toBe(2);
  });

  it('deduplicates concurrent refreshEmployees calls into a single IPC request (R3)', async () => {
    let resolveList!: (value: EmployeeRecord[]) => void;
    mocks.invoke.mockImplementationOnce(
      () => new Promise<EmployeeRecord[]>((resolve) => { resolveList = resolve; }),
    );

    const p1 = refreshEmployees();
    const p2 = refreshEmployees();
    const p3 = refreshEmployees();

    expect(p1).toBe(p2);
    expect(p2).toBe(p3);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);

    resolveList([makeEmployee()]);
    await Promise.all([p1, p2, p3]);
  });

  it('picks up external server-side employee changes on subsequent refreshEmployees (R3)', async () => {
    mocks.invoke
      .mockResolvedValueOnce([makeEmployee({ activeSessionId: 'sess-1', archivedSessionIds: [] })])
      .mockResolvedValueOnce([makeEmployee({ activeSessionId: 'sess-2', archivedSessionIds: ['sess-1'] })]);

    render(<Subscriber label="sub" />);
    await waitFor(() => {
      expect(screen.getByTestId('sub')).toHaveTextContent('emp-1:sess-1:[]');
    });

    await act(async () => {
      await refreshEmployees();
    });

    expect(screen.getByTestId('sub')).toHaveTextContent('emp-1:sess-2:[sess-1]');
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
  });
});
