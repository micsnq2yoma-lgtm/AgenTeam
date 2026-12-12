import type { Message } from '@/types/chat';

export interface TabStreamingStoreOptions {
  /** Initial Tab visibility (defaults to true for standalone / test usage). */
  initialActive?: boolean;
  /** Minimum interval (ms) between subscriber notifications while Tab is hidden. */
  hiddenThrottleMs?: number;
}

export interface TabStreamingStore {
  /** Subscribe to published streamingMessage snapshots (for useSyncExternalStore). */
  subscribe: (listener: () => void) => () => void;
  /** Read the current published snapshot (throttled when hidden, live when active). */
  getSnapshot: () => Message | null;
  /** Read the latest authoritative streamingMessage regardless of visibility throttle. */
  getLatest: () => Message | null;
  /** Update the authoritative streamingMessage and notify subscribers per visibility policy. */
  setSnapshot: (next: Message | null) => void;
  /** Update Tab visibility; transitioning false -> true immediately flushes the latest snapshot. */
  setActive: (active: boolean) => void;
  /** Cancel pending throttle timers and clear listeners on Tab unmount. */
  dispose: () => void;
}

export const DEFAULT_HIDDEN_STREAMING_THROTTLE_MS = 500;

/**
 * Per-Tab external store for high-frequency streamingMessage updates (ISS-016 P1-2).
 *
 * Isolates ~30Hz text/thinking/tool deltas from the 60-field TabContext so Chat.tsx
 * stays at 0 commits/s during streaming while only the active streaming row subscribes.
 * Hidden Tabs throttle subscriber notifications and flush losslessly on re-activation.
 */
export function createTabStreamingStore(
  options?: TabStreamingStoreOptions,
): TabStreamingStore {
  let latest: Message | null = null;
  let published: Message | null = null;
  let isActive = options?.initialActive ?? true;
  const hiddenThrottleMs =
    options?.hiddenThrottleMs ?? DEFAULT_HIDDEN_STREAMING_THROTTLE_MS;
  let throttleTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const clearThrottleTimer = () => {
    if (throttleTimer !== null) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
  };

  const flush = () => {
    clearThrottleTimer();
    if (disposed || published === latest) return;
    published = latest;
    notify();
  };

  return {
    subscribe(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getSnapshot() {
      return published;
    },

    getLatest() {
      return latest;
    },

    setSnapshot(next) {
      if (disposed || next === latest) return;
      const prevId = latest?.id ?? null;
      const nextId = next?.id ?? null;
      const identityChanged = prevId !== nextId;
      latest = next;

      // Active Tabs and streaming start/end/id transitions publish immediately.
      if (isActive || identityChanged) {
        clearThrottleTimer();
        published = next;
        notify();
        return;
      }

      // Hidden Tab receiving high-frequency deltas for the same streaming message:
      // keep `latest` authoritative and throttle visual subscriber notifications.
      if (throttleTimer === null) {
        throttleTimer = setTimeout(flush, hiddenThrottleMs);
      }
    },

    setActive(active) {
      if (disposed || isActive === active) return;
      isActive = active;
      if (active) {
        flush();
      }
    },

    dispose() {
      disposed = true;
      clearThrottleTimer();
      listeners.clear();
    },
  };
}
