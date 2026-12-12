import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/api/tauriClient';

export const DEFAULT_IDLE_TAB_HIBERNATE_MS = 12 * 60 * 1000;

let cachedIdleTabHibernateMsPromise: Promise<number> | null = null;

/**
 * Resolve the effective idle-Tab hibernation timeout in ms from Rust
 * (`AGENTEAM_IDLE_TAB_HIBERNATE_MS`, default 12 minutes, `0` disables).
 */
export function getIdleTabHibernateMs(): Promise<number> {
  if (!isTauri()) {
    return Promise.resolve(DEFAULT_IDLE_TAB_HIBERNATE_MS);
  }
  if (!cachedIdleTabHibernateMsPromise) {
    cachedIdleTabHibernateMsPromise = invoke<number>('cmd_get_idle_tab_hibernate_ms')
      .then((value) =>
        typeof value === 'number' && Number.isFinite(value) && value >= 0
          ? value
          : DEFAULT_IDLE_TAB_HIBERNATE_MS,
      )
      .catch((error) => {
        console.warn(
          '[idleTabHibernation] Failed to query idle tab hibernate timeout, using default:',
          error,
        );
        return DEFAULT_IDLE_TAB_HIBERNATE_MS;
      });
  }
  return cachedIdleTabHibernateMsPromise;
}

export interface IdleTabHibernateResult {
  hibernated: boolean;
  reason: string;
}

/**
 * Atomically verify backend safety invariants (no other live/persisted owners,
 * no running/waiting_user_action turn) and retire an idle background Tab's
 * Session Sidecar (plus external CLI children).
 */
export async function hibernateIdleTabSession(
  sessionId: string,
  tabId: string,
): Promise<IdleTabHibernateResult> {
  if (!isTauri()) {
    return { hibernated: false, reason: 'non-tauri' };
  }
  try {
    return await invoke<IdleTabHibernateResult>('cmd_hibernate_idle_tab_session', {
      sessionId,
      tabId,
    });
  } catch (error) {
    console.warn(
      `[idleTabHibernation] Failed to hibernate idle tab session ${sessionId}:`,
      error,
    );
    return { hibernated: false, reason: 'invoke-error' };
  }
}

/**
 * Transparently recreate a hibernated Tab's Session Sidecar on demand.
 */
export async function wakeHibernatedTabSession(
  sessionId: string,
  workspacePath: string,
  tabId: string,
): Promise<void> {
  if (!isTauri()) {
    return;
  }
  await invoke('cmd_ensure_session_sidecar', {
    sessionId,
    workspacePath,
    ownerType: 'tab',
    ownerId: tabId,
  });
}

export interface IdleTabHibernationSnapshot {
  /** Configured timeout in ms; `<= 0` disables automatic hibernation. */
  hibernateMs: number;
  /** True when this Tab is currently the active foreground Tab. */
  isActive: boolean;
  /** Workspace path bound to this Tab. */
  agentDir: string;
  /** Current session ID bound to this Tab. */
  sessionId: string | null;
  /** True while a pending session is still waiting for its initial birth config. */
  isBirthPending: boolean;
  /** True when the backend Sidecar for this Tab has already been hibernated. */
  isHibernated: boolean;
  /** True while the Tab currently holds an active SSE connection to its Sidecar. */
  isConnected: boolean;
  /** True when a turn or optimistic desktop send is in progress. */
  isLoading: boolean;
  /** True when backend sessionState classifies as active (starting/running/stopping). */
  isSessionActive: boolean;
  /** True while a streaming assistant message is active. */
  isStreaming: boolean;
  /** True when any permission / AskUserQuestion / plan-mode prompt is awaiting user input. */
  hasPendingInteractiveRequest: boolean;
  /** True when messages are queued or currently being delivered. */
  hasQueuedOrSendingMessages: boolean;
  /** True while persisted session restore is in flight. */
  isRestoring: boolean;
}

/**
 * Pure safety predicate for ISS-016 B2 idle background-Tab hibernation.
 *
 * Returns true ONLY when every frontend safety invariant holds:
 * - feature is enabled (`hibernateMs > 0`)
 * - Tab is NOT the active foreground Tab
 * - Tab has an attached, live Sidecar connection
 * - No turn is running/streaming/queued/sending
 * - No human approval/question/plan prompt is waiting
 * - No persisted restore or birth handshake is in flight
 */
export function canHibernateIdleTab(snapshot: IdleTabHibernationSnapshot): boolean {
  if (!Number.isFinite(snapshot.hibernateMs) || snapshot.hibernateMs <= 0) {
    return false;
  }
  if (snapshot.isActive) return false;
  if (!snapshot.agentDir || !snapshot.sessionId) return false;
  if (snapshot.isBirthPending) return false;
  if (snapshot.isHibernated) return false;
  if (!snapshot.isConnected) return false;
  if (snapshot.isLoading) return false;
  if (snapshot.isSessionActive) return false;
  if (snapshot.isStreaming) return false;
  if (snapshot.hasPendingInteractiveRequest) return false;
  if (snapshot.hasQueuedOrSendingMessages) return false;
  if (snapshot.isRestoring) return false;
  return true;
}

export interface IdleTabHibernateControllerDeps {
  getSnapshot: () => IdleTabHibernationSnapshot;
  disconnectSseSilently: () => Promise<void>;
  reconnectSse: () => Promise<void>;
  hibernateBackend: (sessionId: string) => Promise<{ hibernated: boolean; reason: string }>;
  wakeBackend: (sessionId: string, agentDir: string) => Promise<void>;
  onHibernatedChange: (hibernated: boolean) => void;
  onResetServerUrlCache: () => void;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface IdleTabHibernateController {
  /** Re-evaluate eligibility and arm/disarm the idle timer. */
  sync(): void;
  /** Cancel any pending timer without changing hibernated state. */
  cancelTimer(): void;
  /** Single-flight transparent wake for any operation requiring a live Sidecar. */
  ensureAwake(): Promise<void>;
  /** Reset local hibernation state (e.g., on session switch / unmount). */
  reset(): void;
  /** True while the Tab is currently hibernated. */
  isHibernated(): boolean;
  /** Dispose timers on unmount. */
  dispose(): void;
}

/**
 * Coordinates background idle-Tab Sidecar hibernation and single-flight
 * transparent wake without touching frontend DOM, messages, or composer drafts.
 */
export function createIdleTabHibernateController(
  deps: IdleTabHibernateControllerDeps,
): IdleTabHibernateController {
  const scheduleTimer = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const cancelScheduledTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle));

  let timer: ReturnType<typeof setTimeout> | null = null;
  let armedKey: string | null = null;
  let hibernated = false;
  let hibernating = false;
  let disposed = false;
  let wakePromise: Promise<void> | null = null;

  const setHibernatedState = (next: boolean) => {
    if (hibernated === next) return;
    hibernated = next;
    deps.onHibernatedChange(next);
  };

  const cancelTimer = () => {
    if (timer !== null) {
      cancelScheduledTimer(timer);
      timer = null;
    }
    armedKey = null;
  };

  const triggerHibernate = async () => {
    timer = null;
    armedKey = null;
    if (disposed || hibernated || hibernating) return;

    const snapshot = deps.getSnapshot();
    if (!canHibernateIdleTab(snapshot) || !snapshot.sessionId) {
      return;
    }

    const targetSessionId = snapshot.sessionId;
    hibernating = true;
    setHibernatedState(true);
    try {
      await deps.disconnectSseSilently();
      if (disposed) return;

      const current = deps.getSnapshot();
      if (current.sessionId !== targetSessionId || current.isActive) {
        // Tab switched session or returned to foreground while disconnecting.
        // If still on the same session and foregrounded, keep hibernated only
        // if backend was actually retired; here we haven't called backend yet,
        // so restore SSE cleanly if still on the same session.
        if (current.sessionId === targetSessionId) {
          setHibernatedState(false);
          await deps.reconnectSse().catch(() => {});
        }
        return;
      }

      const result = await deps.hibernateBackend(targetSessionId);
      if (disposed) return;

      if (result.hibernated) {
        deps.onResetServerUrlCache();
        return;
      }

      // Backend refused hibernation (e.g. IM/Task/Goal owner or active turn).
      // Roll back cleanly and reconnect SSE without disturbing UI state.
      if (deps.getSnapshot().sessionId === targetSessionId) {
        setHibernatedState(false);
        await deps.reconnectSse().catch(() => {});
      }
    } catch {
      if (!disposed && deps.getSnapshot().sessionId === targetSessionId) {
        setHibernatedState(false);
        await deps.reconnectSse().catch(() => {});
      }
    } finally {
      hibernating = false;
    }
  };

  const sync = () => {
    if (disposed) return;
    const snapshot = deps.getSnapshot();
    if (!canHibernateIdleTab(snapshot)) {
      cancelTimer();
      return;
    }
    const nextKey = `${snapshot.sessionId}:${snapshot.hibernateMs}`;
    if (timer !== null && armedKey === nextKey) {
      return;
    }
    cancelTimer();
    armedKey = nextKey;
    timer = scheduleTimer(() => {
      void triggerHibernate();
    }, snapshot.hibernateMs);
  };

  const ensureAwake = async (): Promise<void> => {
    if (disposed || !hibernated) return;
    if (wakePromise) {
      return wakePromise;
    }
    const snapshot = deps.getSnapshot();
    const targetSessionId = snapshot.sessionId;
    const targetAgentDir = snapshot.agentDir;
    if (!targetSessionId || !targetAgentDir) {
      setHibernatedState(false);
      return;
    }

    const task = (async () => {
      await deps.wakeBackend(targetSessionId, targetAgentDir);
      if (disposed) return;
      deps.onResetServerUrlCache();
      setHibernatedState(false);
      await deps.reconnectSse();
    })();

    wakePromise = task;
    try {
      await task;
    } finally {
      if (wakePromise === task) {
        wakePromise = null;
      }
    }
  };

  const reset = () => {
    cancelTimer();
    hibernating = false;
    wakePromise = null;
    setHibernatedState(false);
  };

  const dispose = () => {
    disposed = true;
    cancelTimer();
  };

  return {
    sync,
    cancelTimer,
    ensureAwake,
    reset,
    isHibernated: () => hibernated,
    dispose,
  };
}
