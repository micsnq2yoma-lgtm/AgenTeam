import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createPerfWindowAccumulator,
  drainPerfWindowAccumulator,
  installRendererPerfObserver,
  LONGTASK_SEVERE_MS,
  LONGTASK_THRESHOLD_MS,
  recordPerfWindowSample,
} from './rendererPerfObserver';

describe('rendererPerfObserver', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('aggregates samples above threshold and resets cleanly on drain', () => {
    const acc = createPerfWindowAccumulator();
    recordPerfWindowSample(acc, 49.9, LONGTASK_THRESHOLD_MS, LONGTASK_SEVERE_MS);
    recordPerfWindowSample(acc, Number.NaN, LONGTASK_THRESHOLD_MS, LONGTASK_SEVERE_MS);
    expect(drainPerfWindowAccumulator(acc)).toBeNull();

    recordPerfWindowSample(acc, 62.4, LONGTASK_THRESHOLD_MS, LONGTASK_SEVERE_MS);
    recordPerfWindowSample(acc, 145.6, LONGTASK_THRESHOLD_MS, LONGTASK_SEVERE_MS);
    expect(drainPerfWindowAccumulator(acc)).toEqual({
      count: 2,
      severeCount: 1,
      maxMs: 146,
      totalMs: 208,
    });
    expect(drainPerfWindowAccumulator(acc)).toBeNull();
  });

  it('flushes aggregated longtask and slow event windows without emitting during idle', () => {
    vi.useFakeTimers();
    const callbacks = new Map<string, (list: { getEntries(): ReadonlyArray<{ duration: number }> }) => void>();
    const disconnected: string[] = [];

    class FakePerformanceObserver {
      static supportedEntryTypes = ['longtask', 'event'];
      private observedType = '';
      private readonly cb: (list: { getEntries(): ReadonlyArray<{ duration: number }> }) => void;

      constructor(cb: (list: { getEntries(): ReadonlyArray<{ duration: number }> }) => void) {
        this.cb = cb;
      }

      observe(options: Record<string, unknown>): void {
        this.observedType = String(options.type);
        callbacks.set(this.observedType, this.cb);
      }

      disconnect(): void {
        disconnected.push(this.observedType);
      }
    }

    const emit = vi.fn();
    const cleanup = installRendererPerfObserver({
      enabled: true,
      flushIntervalMs: 1000,
      emit,
      ObserverCtor: FakePerformanceObserver,
    });

    // Idle interval emits nothing.
    vi.advanceTimersByTime(1000);
    expect(emit).not.toHaveBeenCalled();

    // Feed longtask & slow event entries.
    callbacks.get('longtask')?.({ getEntries: () => [{ duration: 30 }, { duration: 75 }, { duration: 120 }] });
    callbacks.get('event')?.({ getEntries: () => [{ duration: 85 }] });

    vi.advanceTimersByTime(1000);
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenNthCalledWith(1, 'longtask_window', {
      count: 2,
      severeCount: 1,
      maxMs: 120,
      totalMs: 195,
    });
    expect(emit).toHaveBeenNthCalledWith(2, 'event_timing_window', {
      count: 1,
      severeCount: 0,
      maxMs: 85,
      totalMs: 85,
    });

    cleanup();
    expect(disconnected).toEqual(['longtask', 'event']);
  });

  it('is a safe no-op when disabled', () => {
    const emit = vi.fn();
    const cleanup = installRendererPerfObserver({ enabled: false, emit });
    cleanup();
    expect(emit).not.toHaveBeenCalled();
  });
});
