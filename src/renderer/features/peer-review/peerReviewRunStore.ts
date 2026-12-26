import { useCallback, useSyncExternalStore } from 'react';

import type { PeerReviewRun } from '../../../shared/types/peer-review';

import { ensureSessionSidecar, releaseSessionSidecar } from '@/api/tauriClient';

import {
  createCompanionTransport,
  fetchPeerReviewRun,
  fetchSessionPeerReviews,
  peerReviewErrorStatus,
  peerReviewReader,
  type PeerReviewTransport,
} from './peerReviewClient';

const EMPTY: readonly PeerReviewRun[] = Object.freeze([]);
const MAX_CONSECUTIVE_FAILURES = 20;

export function isPeerReviewExecuting(run: PeerReviewRun): boolean {
  return (
    run.phase === 'pending' ||
    run.phase === 'round1_running' ||
    run.phase === 'round2_running' ||
    run.phase === 'synthesizing'
  );
}

/** Host work remains: seats are running, or a decision has not been consumed yet. */
export function isPeerReviewLive(run: PeerReviewRun): boolean {
  return isPeerReviewExecuting(run) || (run.phase === 'decided' && !run.decisionState.consumed);
}

export interface PeerReviewRunStoreDeps {
  acquire(sessionId: string, workspacePath: string, ownerId: string): Promise<unknown>;
  release(sessionId: string, ownerId: string): Promise<unknown>;
  transport(sessionId: string, ownerId: string): PeerReviewTransport;
  reader: Pick<PeerReviewTransport, 'get'>;
  pollIntervalMs: number;
}

/**
 * App-level owner of peer-review progress. The host drives a run inside the
 * caller Session's Sidecar, so a closed or hibernated Tab must not take that
 * process down: while a run is live this store holds its own companion owner
 * and polls. Closing the Tab only drops a subscriber; it never cancels a run.
 */
export class PeerReviewRunStore {
  private readonly runsBySession = new Map<string, readonly PeerReviewRun[]>();
  private readonly listeners = new Set<() => void>();
  private readonly watching = new Set<string>();

  constructor(private readonly deps: PeerReviewRunStoreDeps) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSessionRuns(sessionId: string | null | undefined): readonly PeerReviewRun[] {
    return (sessionId && this.runsBySession.get(sessionId)) || EMPTY;
  }

  getRun(runId: string): PeerReviewRun | undefined {
    for (const runs of this.runsBySession.values()) {
      const found = runs.find((run) => run.runId === runId);
      if (found) return found;
    }
    return undefined;
  }

  /** Newer revisions win; a late poll can never roll a run back. */
  publish(...incoming: PeerReviewRun[]): void {
    let changed = false;
    for (const run of incoming) {
      const runs = this.getSessionRuns(run.callerSessionId);
      const current = runs.find((item) => item.runId === run.runId);
      if (
        current &&
        (current.revision > run.revision ||
          (current.revision === run.revision && current.updatedAtMs >= run.updatedAtMs))
      ) {
        continue;
      }
      this.runsBySession.set(
        run.callerSessionId,
        [...runs.filter((item) => item.runId !== run.runId), run].sort(
          (a, b) => a.createdAtMs - b.createdAtMs,
        ),
      );
      changed = true;
    }
    if (changed) for (const listener of [...this.listeners]) listener();
  }

  /** Publish a run and keep following it until the host has nothing left to do. */
  follow(run: PeerReviewRun, workspacePath: string): void {
    this.publish(run);
    if (this.watching.has(run.runId) || !isPeerReviewLive(this.getRun(run.runId) ?? run)) return;
    this.watching.add(run.runId);
    void this.poll(run.runId, run.callerSessionId, workspacePath);
  }

  /** Read-only refresh; live runs are picked up again after an app restart. */
  async loadSession(sessionId: string, workspacePath: string): Promise<void> {
    const runs = await fetchSessionPeerReviews(this.deps.reader, sessionId);
    this.publish(...runs);
    for (const run of runs) this.follow(run, workspacePath);
  }

  async loadRun(runId: string, workspacePath?: string): Promise<PeerReviewRun> {
    const run = await fetchPeerReviewRun(this.deps.reader, runId);
    if (workspacePath) this.follow(run, workspacePath);
    else this.publish(run);
    return this.getRun(runId) ?? run;
  }

  /** Run one command under a temporary companion owner (cold or closed Tabs). */
  async withCompanion<T>(
    runId: string,
    sessionId: string,
    workspacePath: string,
    work: (transport: PeerReviewTransport) => Promise<T>,
  ): Promise<T> {
    const ownerId = `peer-review-command-${runId}`;
    await this.deps.acquire(sessionId, workspacePath, ownerId);
    try {
      return await work(this.deps.transport(sessionId, ownerId));
    } finally {
      await this.deps.release(sessionId, ownerId).catch(() => undefined);
    }
  }

  private async poll(runId: string, sessionId: string, workspacePath: string): Promise<void> {
    const ownerId = `peer-review-${runId}`;
    let failures = 0;
    let acquired = false;
    let settled = false;
    while (failures < MAX_CONSECUTIVE_FAILURES) {
      try {
        if (!acquired) {
          await this.deps.acquire(sessionId, workspacePath, ownerId);
          acquired = true;
        }
        this.publish(await fetchPeerReviewRun(this.deps.reader, runId));
        failures = 0;
      } catch (error) {
        if (peerReviewErrorStatus(error) === 404) break;
        failures += 1;
        // The Sidecar may have been replaced; re-assert ownership next time.
        acquired = false;
      }
      const run = this.getRun(runId);
      if (run && !isPeerReviewLive(run)) {
        settled = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, this.deps.pollIntervalMs));
    }
    await this.deps.release(sessionId, ownerId).catch(() => undefined);
    this.watching.delete(runId);
    // A decision may have revived the run between the last read and release.
    const run = this.getRun(runId);
    if (settled && run && isPeerReviewLive(run)) this.follow(run, workspacePath);
  }
}

export const peerReviewRunStore = new PeerReviewRunStore({
  acquire: (sessionId, workspacePath, ownerId) =>
    ensureSessionSidecar(sessionId, workspacePath, 'companion', ownerId),
  release: (sessionId, ownerId) => releaseSessionSidecar(sessionId, 'companion', ownerId),
  transport: createCompanionTransport,
  reader: peerReviewReader,
  pollIntervalMs: 2000,
});

export function useSessionPeerReviews(
  sessionId: string | null | undefined,
): readonly PeerReviewRun[] {
  return useSyncExternalStore(
    peerReviewRunStore.subscribe,
    useCallback(() => peerReviewRunStore.getSessionRuns(sessionId), [sessionId]),
  );
}

export function usePeerReviewRun(runId: string): PeerReviewRun | undefined {
  return useSyncExternalStore(
    peerReviewRunStore.subscribe,
    useCallback(() => peerReviewRunStore.getRun(runId), [runId]),
  );
}
