import { useEffect, useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { isTauriEnvironment } from '@/utils/browserMock';
import { listenWithCleanup } from '@/utils/tauriListen';
import { isPendingSessionId } from '../../shared/constants';

export type SessionActivity = 'running' | 'waiting_for_user' | 'completed' | 'error';

function isResultActivity(activity: SessionActivity | null | undefined): boolean {
  return activity === 'completed' || activity === 'error';
}

type ActivityChange = {
  sessionId: string;
  activity: SessionActivity | null;
};

type Snapshot = ReadonlyMap<string, SessionActivity>;

const EMPTY: Snapshot = new Map();

export function createSessionActivityProjection(
  listen: (change: (event: ActivityChange) => void, signal: AbortSignal) => Promise<boolean>,
  load: () => Promise<Record<string, SessionActivity>>,
) {
  const subscribers = new Set<() => void>();
  let snapshot = EMPTY;
  let controller: AbortController | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let activeBuffer: Map<string, SessionActivity | null> | undefined;
  let acknowledgedWhileLoading: Set<string> | undefined;

  function publish(next: Snapshot) {
    snapshot = next;
    for (const notify of subscribers) notify();
  }

  async function start() {
    const active = new AbortController();
    controller = active;
    const { signal } = active;
    const buffer = new Map<string, SessionActivity | null>();
    const acknowledged = new Set<string>();
    activeBuffer = buffer;
    acknowledgedWhileLoading = acknowledged;
    try {
      const registered = await listen(({ sessionId, activity }) => {
        if (signal.aborted) return;
        if (activeBuffer === buffer) {
          buffer.set(sessionId, activity);
          acknowledged.delete(sessionId);
          return;
        }
        if ((snapshot.get(sessionId) ?? null) === activity) return;
        const next = new Map(snapshot);
        if (activity === null) next.delete(sessionId);
        else next.set(sessionId, activity);
        publish(next);
      }, signal);
      if (signal.aborted) return;
      if (!registered) throw new Error('Session activity listener unavailable');
      const next = new Map(Object.entries(await load()));
      if (signal.aborted) return;
      for (const [id, activity] of buffer) {
        if (activity === null) next.delete(id);
        else next.set(id, activity);
      }
      for (const id of acknowledged) {
        if (isResultActivity(next.get(id))) next.delete(id);
      }
      activeBuffer = undefined;
      acknowledgedWhileLoading = undefined;
      publish(next);
    } catch (error) {
      if (signal.aborted) return;
      activeBuffer = undefined;
      acknowledgedWhileLoading = undefined;
      active.abort();
      console.warn('[session-activity] Could not establish the activity projection', error);
      retry = setTimeout(() => { void start(); }, 2_000);
    }
  }

  return {
    getSnapshot: () => snapshot,
    acknowledgeLocal(sessionId: string) {
      if (activeBuffer && acknowledgedWhileLoading) {
        const buffered = activeBuffer.get(sessionId);
        if (isResultActivity(buffered)) {
          activeBuffer.set(sessionId, null);
        }
        if (buffered !== 'running' && buffered !== 'waiting_for_user') {
          acknowledgedWhileLoading.add(sessionId);
        }
      }
      if (!isResultActivity(snapshot.get(sessionId))) return;
      const next = new Map(snapshot);
      next.delete(sessionId);
      publish(next);
    },
    subscribe(notify: () => void) {
      subscribers.add(notify);
      if (subscribers.size === 1) void start();
      return () => {
        subscribers.delete(notify);
        if (subscribers.size !== 0) return;
        controller?.abort();
        clearTimeout(retry);
        activeBuffer = undefined;
        acknowledgedWhileLoading = undefined;
        snapshot = EMPTY;
      };
    },
  };
}

const projection = createSessionActivityProjection(
  async (change, signal) => {
    const result = await listenWithCleanup<ActivityChange>(
      'session:activity-changed', (event) => change(event.payload), signal,
    );
    return result.isRegistered();
  },
  () => invoke('cmd_session_activity_snapshot'),
);

const noopSubscribe = () => () => undefined;

export const getSessionActivitySnapshot = projection.getSnapshot;

/** For callers reacting to transitions rather than rendering the current state. */
export function subscribeSessionActivity(notify: () => void): () => void {
  return isTauriEnvironment() ? projection.subscribe(notify) : noopSubscribe();
}

export function useSessionActivity(): Snapshot {
  return useSyncExternalStore(subscribeSessionActivity, getSessionActivitySnapshot);
}

/**
 * Subscribe to a single Session's activity value. `useSyncExternalStore`
 * compares the returned primitive with `Object.is`, so changes on unrelated
 * Sessions do not re-render callers such as `App`.
 */
export function useSessionActivityOf(
  sessionId: string | null | undefined,
): SessionActivity | undefined {
  return useSyncExternalStore(
    isTauriEnvironment() && sessionId ? projection.subscribe : noopSubscribe,
    () => (sessionId ? projection.getSnapshot().get(sessionId) : undefined),
  );
}

/**
 * Explicitly acknowledge a Session's terminal result status (`completed` / `error`).
 * Optimistically clears any local result dot without affecting live `running` or
 * `waiting_for_user` states, then persists the acknowledgement through Tauri.
 */
export function acknowledgeSessionResult(
  sessionId: string | null | undefined,
): void {
  const realSessionId =
    sessionId && !isPendingSessionId(sessionId) ? sessionId : null;
  if (!realSessionId) return;
  projection.acknowledgeLocal(realSessionId);
  if (!isTauriEnvironment()) return;
  void invoke('cmd_acknowledge_session_result', { sessionId: realSessionId }).catch(
    (error: unknown) => {
      console.warn('[session-activity] Could not acknowledge Session result', error);
    },
  );
}

/**
 * Keeps the active session's result status (`completed` / `error`) cleared
 * both when entering the session and when it finishes while being viewed.
 * Subscribes only to the active session's primitive activity value so changes
 * on unrelated sessions never trigger re-renders or redundant IPC calls.
 */
export function useAcknowledgeActiveSessionResult(
  sessionId: string | null | undefined,
): void {
  const realSessionId =
    sessionId && !isPendingSessionId(sessionId) ? sessionId : null;
  const activity = useSessionActivityOf(realSessionId);

  useEffect(() => {
    if (!realSessionId) return;
    acknowledgeSessionResult(realSessionId);
  }, [realSessionId]);

  useEffect(() => {
    if (!realSessionId || !isResultActivity(activity)) {
      return;
    }
    acknowledgeSessionResult(realSessionId);
  }, [activity, realSessionId]);
}
