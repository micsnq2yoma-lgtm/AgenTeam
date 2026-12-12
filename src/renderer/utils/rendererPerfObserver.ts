/**
 * Zero-intrusion renderer main-thread telemetry (ISS-016 P0-1).
 *
 * Uses native `PerformanceObserver` (`longtask` and slow `event` timing) and
 * aggregates counters in plain numbers with a 30 s flush window. Emits nothing
 * during idle windows and never touches React state or the DOM.
 */

import { RENDERER_PERF_PHASE, type PerfTraceDetail } from '../../shared/perfTrace';
import { isPerfPhaseEnabled, perfMark } from './perfMark';

export const LONGTASK_THRESHOLD_MS = 50;
export const LONGTASK_SEVERE_MS = 100;
export const EVENT_TIMING_THRESHOLD_MS = 50;
const DEFAULT_FLUSH_INTERVAL_MS = 30_000;

export interface PerfWindowAccumulator {
  count: number;
  severeCount: number;
  maxMs: number;
  totalMs: number;
}

export function createPerfWindowAccumulator(): PerfWindowAccumulator {
  return { count: 0, severeCount: 0, maxMs: 0, totalMs: 0 };
}

export function recordPerfWindowSample(
  acc: PerfWindowAccumulator,
  durationMs: number,
  thresholdMs: number,
  severeMs: number,
): void {
  if (!Number.isFinite(durationMs) || durationMs < thresholdMs) return;
  acc.count += 1;
  if (durationMs >= severeMs) acc.severeCount += 1;
  if (durationMs > acc.maxMs) acc.maxMs = durationMs;
  acc.totalMs += durationMs;
}

export function drainPerfWindowAccumulator(acc: PerfWindowAccumulator): PerfTraceDetail | null {
  if (acc.count === 0) return null;
  const detail: PerfTraceDetail = {
    count: acc.count,
    severeCount: acc.severeCount,
    maxMs: Math.round(acc.maxMs),
    totalMs: Math.round(acc.totalMs),
  };
  acc.count = 0;
  acc.severeCount = 0;
  acc.maxMs = 0;
  acc.totalMs = 0;
  return detail;
}

interface PerformanceObserverLike {
  observe(options: Record<string, unknown>): void;
  disconnect(): void;
}

interface PerformanceObserverCtorLike {
  new (
    callback: (list: { getEntries(): ReadonlyArray<{ duration: number }> }) => void,
  ): PerformanceObserverLike;
  supportedEntryTypes?: readonly string[];
}

export interface InstallRendererPerfObserverOptions {
  flushIntervalMs?: number;
  emit?: (phase: string, detail?: PerfTraceDetail) => void;
  ObserverCtor?: PerformanceObserverCtorLike;
  enabled?: boolean;
}

let installedCleanup: (() => void) | null = null;

/**
 * Install passive longtask/event-timing observers once per window.
 * Safe no-op when unsupported or explicitly disabled via `agenteam:perf=0`.
 */
export function installRendererPerfObserver(
  options: InstallRendererPerfObserverOptions = {},
): () => void {
  const isDefaultInstall =
    options.emit === undefined
    && options.ObserverCtor === undefined
    && options.enabled === undefined
    && options.flushIntervalMs === undefined;

  if (isDefaultInstall && installedCleanup) {
    return installedCleanup;
  }

  const enabled = options.enabled ?? isPerfPhaseEnabled(
    RENDERER_PERF_PHASE.longTaskWindow,
    Boolean(import.meta.env?.DEV) || import.meta.env?.VITE_DEBUG_MODE === 'true',
    (key) => (typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null),
  );
  if (!enabled) return () => {};

  const ObserverCtor = options.ObserverCtor
    ?? (typeof PerformanceObserver !== 'undefined'
      ? (PerformanceObserver as unknown as PerformanceObserverCtorLike)
      : undefined);
  if (!ObserverCtor) return () => {};

  const supported = Array.isArray(ObserverCtor.supportedEntryTypes)
    ? new Set(ObserverCtor.supportedEntryTypes)
    : null;
  const emit = options.emit ?? perfMark;
  const longTasks = createPerfWindowAccumulator();
  const slowEvents = createPerfWindowAccumulator();
  const observers: PerformanceObserverLike[] = [];

  if (!supported || supported.has('longtask')) {
    try {
      const obs = new ObserverCtor((list) => {
        for (const entry of list.getEntries()) {
          recordPerfWindowSample(
            longTasks,
            entry.duration,
            LONGTASK_THRESHOLD_MS,
            LONGTASK_SEVERE_MS,
          );
        }
      });
      obs.observe({ type: 'longtask', buffered: false });
      observers.push(obs);
    } catch {
      // Unsupported in this engine; silently skip.
    }
  }

  if (!supported || supported.has('event')) {
    try {
      const obs = new ObserverCtor((list) => {
        for (const entry of list.getEntries()) {
          recordPerfWindowSample(
            slowEvents,
            entry.duration,
            EVENT_TIMING_THRESHOLD_MS,
            LONGTASK_SEVERE_MS,
          );
        }
      });
      obs.observe({
        type: 'event',
        durationThreshold: EVENT_TIMING_THRESHOLD_MS,
        buffered: false,
      });
      observers.push(obs);
    } catch {
      // Unsupported in this engine; silently skip.
    }
  }

  if (observers.length === 0) return () => {};

  const flush = () => {
    const longTaskDetail = drainPerfWindowAccumulator(longTasks);
    if (longTaskDetail) emit(RENDERER_PERF_PHASE.longTaskWindow, longTaskDetail);
    const eventDetail = drainPerfWindowAccumulator(slowEvents);
    if (eventDetail) emit(RENDERER_PERF_PHASE.eventTimingWindow, eventDetail);
  };

  const intervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  const timer = setInterval(flush, intervalMs);
  const onPageHide = () => flush();
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', onPageHide);
  }

  const cleanup = () => {
    clearInterval(timer);
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pagehide', onPageHide);
    }
    flush();
    for (const obs of observers) {
      try {
        obs.disconnect();
      } catch {
        // ignore
      }
    }
    if (isDefaultInstall && installedCleanup === cleanup) {
      installedCleanup = null;
    }
  };

  if (isDefaultInstall) {
    installedCleanup = cleanup;
  }
  return cleanup;
}
