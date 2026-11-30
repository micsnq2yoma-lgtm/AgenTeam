import { useEffect, useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { isTauriEnvironment } from '@/utils/browserMock';
import { listenWithCleanup } from '@/utils/tauriListen';
import { isPendingSessionId } from '../../shared/constants';

export type SessionActivity = 'running' | 'waiting_for_user' | 'completed' | 'error';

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

  function publish(next: Snapshot) {
    snapshot = next;
    for (const notify of subscribers) notify();
  }

  async function start() {
    const active = new AbortController();
    controller = active;
    const { signal } = active;
    let buffer: Map<string, SessionActivity | null> | undefined = new Map();
    try {
      const registered = await listen(({ sessionId, activity }) => {
        if (signal.aborted) return;
        if (buffer) {
          buffer.set(sessionId, activity);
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
      buffer = undefined;
      publish(next);
    } catch (error) {
      if (signal.aborted) return;
      active.abort();
      console.warn('[session-activity] Could not establish the activity projection', error);
      retry = setTimeout(() => { void start(); }, 2_000);
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(notify: () => void) {
      subscribers.add(notify);
      if (subscribers.size === 1) void start();
      return () => {
        subscribers.delete(notify);
        if (subscribers.size !== 0) return;
        controller?.abort();
        clearTimeout(retry);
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

export function useSessionActivity(): Snapshot {
  return useSyncExternalStore(
    isTauriEnvironment() ? projection.subscribe : noopSubscribe,
    projection.getSnapshot,
  );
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
    if (!realSessionId || !isTauriEnvironment()) return;
    void invoke('cmd_acknowledge_session_result', { sessionId: realSessionId }).catch(
      (error: unknown) => {
        console.warn('[session-activity] Could not acknowledge Session result', error);
      },
    );
  }, [realSessionId]);

  useEffect(() => {
    if (
      !realSessionId
      || (activity !== 'completed' && activity !== 'error')
      || !isTauriEnvironment()
    ) {
      return;
    }
    void invoke('cmd_acknowledge_session_result', { sessionId: realSessionId }).catch(
      (error: unknown) => {
        console.warn('[session-activity] Could not acknowledge active Session result', error);
      },
    );
  }, [activity, realSessionId]);
}
