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

  it('prevents a stale concurrent refresh from overwriting a newer refresh result', async () => {
    let resolveFirst!: (value: EmployeeRecord[]) => void;
    let resolveSecond!: (value: EmployeeRecord[]) => void;

    mocks.invoke
      .mockImplementationOnce(() => new Promise<EmployeeRecord[]>((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<EmployeeRecord[]>((resolve) => { resolveSecond = resolve; }));

    render(<Subscriber label="sub" />);

    // First refresh started by initial mount; now trigger a newer refresh before the first finishes.
    const secondPromise = refreshEmployees();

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
});
