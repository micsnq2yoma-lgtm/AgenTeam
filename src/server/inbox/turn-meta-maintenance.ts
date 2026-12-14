import { pruneExpiredPersistedInboxTurnMetas } from './turn-meta-store';

export const INBOX_TURN_META_MAINTENANCE_INITIAL_DELAY_MS = 30 * 1000;
export const INBOX_TURN_META_MAINTENANCE_INTERVAL_MS = 30 * 60 * 1000;

export interface InboxTurnMetaMaintenanceOptions {
  initialDelayMs?: number;
  intervalMs?: number;
  prune?: () => number;
}

/**
 * Low-frequency background sweeper for persisted inbox turn metadata.
 *
 * Intentionally runs ONLY on the Global Sidecar role outside the
 * `POST /sessions/reconcile-stale` hot path (ISS-021 P0-5 Bomb C).
 * Both timers are `.unref()`'d so they never prevent clean process exit.
 */
export function startInboxTurnMetaMaintenance(
  options: InboxTurnMetaMaintenanceOptions = {},
): () => void {
  const initialDelayMs =
    options.initialDelayMs ?? INBOX_TURN_META_MAINTENANCE_INITIAL_DELAY_MS;
  const intervalMs =
    options.intervalMs ?? INBOX_TURN_META_MAINTENANCE_INTERVAL_MS;
  const prune = options.prune ?? pruneExpiredPersistedInboxTurnMetas;

  let stopped = false;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;

  const runOnce = () => {
    if (stopped) return;
    try {
      prune();
    } catch (err) {
      console.warn('[inbox/turn-meta-maintenance] sweep failed:', err);
    }
  };

  const initialTimer = setTimeout(() => {
    if (stopped) return;
    runOnce();
    intervalTimer = setInterval(runOnce, intervalMs);
    intervalTimer.unref?.();
  }, initialDelayMs);
  initialTimer.unref?.();

  return () => {
    stopped = true;
    clearTimeout(initialTimer);
    if (intervalTimer !== null) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
  };
}
