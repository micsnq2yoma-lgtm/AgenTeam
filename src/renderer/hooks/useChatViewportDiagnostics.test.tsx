import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { useChatViewportDiagnostics } from './useChatViewportDiagnostics';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('cancels stale measurements and samples a late restore independently of loading', () => {
  vi.useFakeTimers();
  const scroller = document.body.appendChild(document.createElement('div'));
  const query = vi.spyOn(scroller, 'querySelector');
  const initialProps = {
    scroller, sessionId: 'one', canLayoutVirtualList: true, isViewportRecoveryFenced: false,
    dataLen: 1, firstItemIndex: 0, isStreaming: false, showStatus: true, isLoading: true,
  };
  const { rerender, unmount } = renderHook(useChatViewportDiagnostics, { initialProps });
  const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
  advance(1000);
  const next = { ...initialProps, sessionId: 'two' };
  rerender(next);
  advance(1000);
  expect(query).not.toHaveBeenCalled();
  rerender({ ...next, canLayoutVirtualList: false });
  advance(6000);
  expect(query).not.toHaveBeenCalled();
  rerender(next);
  advance(5000);
  expect(query).toHaveBeenCalledTimes(2);
  rerender({ ...next, dataLen: 81 });
  advance(1000);
  rerender({ ...next, dataLen: 82 });
  advance(500);
  expect(query).toHaveBeenCalledTimes(3);
  rerender({ ...next, dataLen: 162 });
  unmount();
  advance(6000);
  expect(query).toHaveBeenCalledTimes(3);
  scroller.remove();
});
