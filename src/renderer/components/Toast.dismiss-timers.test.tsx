import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ToastProvider, useToast } from './Toast';

function Trigger() {
  const toast = useToast();
  return (
    <button type="button" onClick={() => toast.success('saved', 10_000)}>
      toast
    </button>
  );
}

describe('ToastProvider dismiss timers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('clears pending auto-dismiss timers on unmount', () => {
    const view = render(
      <ToastProvider>
        <Trigger />
      </ToastProvider>,
    );
    act(() => {
      view.getByRole('button').click();
    });
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drops the timer bookkeeping after a toast dismisses itself', () => {
    const view = render(
      <ToastProvider>
        <Trigger />
      </ToastProvider>,
    );
    act(() => {
      view.getByRole('button').click();
    });
    act(() => {
      vi.advanceTimersByTime(10_000);
    });

    expect(vi.getTimerCount()).toBe(0);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
