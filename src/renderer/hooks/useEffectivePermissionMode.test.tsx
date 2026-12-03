import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useEffectivePermissionMode } from './useEffectivePermissionMode';
import type { TabApiContextValue } from '../context/TabContext';

afterEach(() => vi.useRealTimers());
it('restores effective permissions, keeps a deferred choice distinct, and refreshes after the boundary', async () => {
  let effective = 'dangerously-skip-permissions';
  const read = vi.fn(async () => ({ effectivePermissionMode: effective }));
  const apiGet = read as TabApiContextValue['apiGet'];
  const { result, unmount } = renderHook(() => useEffectivePermissionMode(true, 'session', 'accept-edits', true, apiGet));
  expect(result.current).toBeNull();
  await waitFor(() => expect(result.current).toBe('dangerously-skip-permissions'));
  unmount();
  const restored = renderHook(() => useEffectivePermissionMode(true, 'session', 'accept-edits', true, apiGet));
  await waitFor(() => expect(restored.result.current).toBe('dangerously-skip-permissions'));
  effective = 'accept-edits';
  await waitFor(() => expect(restored.result.current).toBe('accept-edits'), { timeout: 2000 });
  restored.unmount();
});
it('does not poll idle sessions without a native generation or touch other runtimes', async () => {
  vi.useFakeTimers();
  const read = vi.fn(async () => ({}));
  const { rerender, unmount } = renderHook(({ enabled }) => useEffectivePermissionMode(enabled, 'session', 'auto', false, read as TabApiContextValue['apiGet']), { initialProps: { enabled: false } });
  expect(read).not.toHaveBeenCalled();
  rerender({ enabled: true });
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(read).toHaveBeenCalledOnce();
  unmount();
});
it('does not replace confirmed effective mode with desired when readback fails', async () => {
  const read = vi.fn<() => Promise<{ effectivePermissionMode: string }>>().mockResolvedValueOnce({ effectivePermissionMode: 'accept-edits' }).mockRejectedValue(new Error('offline'));
  const { result, rerender, unmount } = renderHook(({ desired }) => useEffectivePermissionMode(true, 'session', desired, false, read as TabApiContextValue['apiGet']), { initialProps: { desired: 'accept-edits' } });
  await waitFor(() => expect(result.current).toBe('accept-edits'));
  rerender({ desired: 'dangerously-skip-permissions' });
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(result.current).toBe('accept-edits');
  unmount();
});
