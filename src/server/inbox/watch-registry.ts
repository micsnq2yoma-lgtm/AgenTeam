import type { NetworkReturnReference } from '../../shared/agentNetworkReturn';

export interface PendingSessionWatch {
  resultMode?: import('../../shared/inboxResultMode').InboxResultMode;
  watchId: string;
  watcherSessionId: string;
  watcherResumeWorkspacePath?: string;
  targetSessionId: string;
  targetLabel: string;
  targetStateAtRegistration: string;
  registeredAt: string;
  turnId?: string;
  /** Host-verified remote device scope, or the local caller identity. */
  observerScope?: string;
  networkReturn?: NetworkReturnReference;
}

const pendingWatches = new Map<string, PendingSessionWatch>();
const inFlightWatchIds = new Set<string>();
const settledWatchIds = new Set<string>();
const SETTLED_WATCH_HISTORY_LIMIT = 4096;

function rememberSettledWatch(watchId: string): void {
  settledWatchIds.delete(watchId);
  settledWatchIds.add(watchId);
  if (settledWatchIds.size > SETTLED_WATCH_HISTORY_LIMIT) {
    const oldest = settledWatchIds.values().next().value;
    if (oldest !== undefined) settledWatchIds.delete(oldest);
  }
}

export function registerPendingSessionWatch(watch: PendingSessionWatch): PendingSessionWatch | undefined {
  if (settledWatchIds.has(watch.watchId) || inFlightWatchIds.has(watch.watchId)) return undefined;
  if (watch.turnId) {
    const existing = [...pendingWatches.values()].find(item =>
      item.turnId === watch.turnId && item.targetSessionId === watch.targetSessionId &&
      item.watcherSessionId === watch.watcherSessionId &&
      (item.resultMode ?? 'full') === (watch.resultMode ?? 'full') && item.observerScope === watch.observerScope);
    if (existing) return existing;
  }
  pendingWatches.set(watch.watchId, watch);
  return watch;
}

export function listPendingSessionWatches(): PendingSessionWatch[] {
  return [...pendingWatches.values()];
}

/** Atomically take ownership of a pending watch before delivering its single
 * terminal event. A settled or in-flight watch cannot be claimed twice. */
export function claimPendingSessionWatch(watchId: string): PendingSessionWatch | undefined {
  if (settledWatchIds.has(watchId) || inFlightWatchIds.has(watchId)) return undefined;
  const watch = pendingWatches.get(watchId);
  if (!watch) return undefined;
  pendingWatches.delete(watchId);
  inFlightWatchIds.add(watchId);
  return watch;
}

/** Permanently close a watch after its terminal event was delivered or may
 * already have reached the watcher; late cleanup cannot emit a second event. */
export function settlePendingSessionWatch(watchId: string): void {
  pendingWatches.delete(watchId);
  inFlightWatchIds.delete(watchId);
  rememberSettledWatch(watchId);
}

/** Put a claimed watch back in the pending queue after a definite delivery
 * failure so a later attempt can still notify the watcher. */
export function restorePendingSessionWatch(watch: PendingSessionWatch): void {
  inFlightWatchIds.delete(watch.watchId);
  if (settledWatchIds.has(watch.watchId)) return;
  if (!pendingWatches.has(watch.watchId)) pendingWatches.set(watch.watchId, watch);
}

export function ackPendingSessionWatch(watchId: string): void {
  settlePendingSessionWatch(watchId);
}

export type WatchRollbackOutcome = 'cancelled' | 'owned' | 'absent';

/** Roll back an uncertain registration by ID. Cancelling a still-pending watch
 * permanently closes the ID so a late register attempt cannot resurrect it;
 * an in-flight or already-settled watch belongs to the target's once-only
 * terminal state machine and must not be cancelled or duplicated. */
export function rollbackPendingSessionWatch(watchId: string): WatchRollbackOutcome {
  if (inFlightWatchIds.has(watchId) || settledWatchIds.has(watchId)) return 'owned';
  if (pendingWatches.delete(watchId)) {
    rememberSettledWatch(watchId);
    return 'cancelled';
  }
  // Even an absent registration closes the ID: the original request may still
  // be in flight and arrive after the rollback response.
  rememberSettledWatch(watchId);
  return 'absent';
}

/** Network cleanup cannot delete a local or replacement watch with the same
 * watch ID. No turn is cancelled and no ordinary inbox queue is touched. */
export function removeNetworkSessionWatch(watchId: string, reference: NetworkReturnReference): boolean {
  const watch = pendingWatches.get(watchId);
  if (watch?.networkReturn?.opId !== reference.opId
    || watch.networkReturn.returnRouteId !== reference.returnRouteId
    || watch.networkReturn.connectionId !== reference.connectionId) return false;
  return pendingWatches.delete(watchId);
}

export function clearPendingSessionWatchesForTest(): void {
  pendingWatches.clear();
  inFlightWatchIds.clear();
  settledWatchIds.clear();
}

export function pendingSessionWatchCount(): number {
  return pendingWatches.size;
}

export function manageLocalSessionWatches(watcherSessionId: string, cancel?: string, all = false) {
  return listPendingSessionWatches().filter(watch => !watch.networkReturn && watch.watcherSessionId === watcherSessionId)
    .map(watch => {
      const cancelled = all || cancel === watch.watchId;
      if (cancelled) ackPendingSessionWatch(watch.watchId);
      return { watchId: watch.watchId, targetSessionId: watch.targetSessionId, turnId: watch.turnId, source: 'local', cancelled };
    });
}
