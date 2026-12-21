import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useEmployeeCapsules } from './employeeCapsules';

const { load, listeners } = vi.hoisted(() => ({
  load: vi.fn(),
  listeners: new Map<string, () => void>(),
}));
vi.mock('@/utils/browserMock', () => ({ isTauriEnvironment: () => true }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: load }));
vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: async (name: string, notify: () => void) => {
    listeners.set(name, notify);
    return { isRegistered: () => true };
  },
}));

it('subscribes before reading and discards snapshots overtaken by either event', async () => {
  let finish!: (snapshot: unknown) => void;
  load.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce({ s: { status: 'working' } });
  const seen: string[] = [];
  const { result, unmount } = renderHook(() => {
    const value = useEmployeeCapsules(null);
    if (value.s) seen.push(value.s.status);
    return value;
  });
  await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  await act(async () => {
    listeners.get('matter:changed')!();
    listeners.get('session:activity-changed')!();
    finish({ s: { status: 'error' } });
  });
  expect(load).toHaveBeenCalledTimes(2);
  expect(result.current.s.status).toBe('working');
  expect(seen).not.toContain('error');
  unmount();
});
