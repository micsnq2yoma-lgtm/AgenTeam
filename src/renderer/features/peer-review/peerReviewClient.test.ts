import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PeerReviewRun } from '../../../shared/types/peer-review';

import {
  cancelPeerReviewRun,
  createTabTransport,
  fetchPeerReviewRun,
  fetchSessionPeerReviews,
  isPeerReviewConflict,
  peerReviewErrorMessage,
  resumePeerReviewRun,
  startPeerReviewRun,
  submitPeerReviewDecision,
  type PeerReviewTransport,
} from './peerReviewClient';
import {
  isPeerReviewExecuting,
  isPeerReviewLive,
  PeerReviewRunStore,
} from './peerReviewRunStore';
import { reviewRun } from './peerReviewTestData';

describe('peerReviewClient', () => {
  it('extracts error before message before fallback and detects 409 conflicts', () => {
    expect(peerReviewErrorMessage({ error: 'E1', message: 'M1' }, 'FB')).toBe('E1');
    expect(peerReviewErrorMessage({ error: '   ', message: 'M1' }, 'FB')).toBe('M1');
    expect(peerReviewErrorMessage({ error: '', message: '' }, 'FB')).toBe('FB');
    expect(peerReviewErrorMessage('raw error', 'FB')).toBe('raw error');
    expect(peerReviewErrorMessage(null, 'FB')).toBe('FB');

    expect(isPeerReviewConflict({ status: 409 })).toBe(true);
    expect(isPeerReviewConflict({ status: 400 })).toBe(false);
    expect(isPeerReviewConflict(null)).toBe(false);
  });

  it('maps all six /api/peer-review/* endpoints to the exact backend routes', async () => {
    const run = reviewRun({ runId: 'run/1' });
    const apiGet = vi.fn(async (path: string) =>
      path.includes('/session/') ? { ok: true, runs: [run] } : { ok: true, run },
    ) as unknown as <T>(path: string) => Promise<T>;
    const apiPost = vi.fn(async (path: string) => {
      if (path.endsWith('/start')) return { ok: true, created: true, run };
      if (path.endsWith('/cancel')) return { ok: true, run };
      return { ok: true, run };
    }) as unknown as <T>(path: string, body?: unknown) => Promise<T>;
    const transport = createTabTransport({ apiGet, apiPost });

    await expect(fetchSessionPeerReviews(transport, 'sess/1')).resolves.toEqual([run]);
    expect(apiGet).toHaveBeenCalledWith('/api/peer-review/session/sess%2F1');

    await expect(fetchPeerReviewRun(transport, 'run/1')).resolves.toEqual(run);
    expect(apiGet).toHaveBeenCalledWith('/api/peer-review/runs/run%2F1');

    const startBody = {
      request: {
        callerSessionId: 'sess/1',
        callerAgentId: 'agent-1',
        advisoryTeamId: 'team-1',
        roundMode: 'one_round' as const,
        idempotencyKey: 'idem-1',
        seats: [run.seats[0].spec],
      },
      contextPacket: 'ctx',
      advisoryTeamWorkspacePath: '/advisory',
      synthesizerSeat: run.seats[0].spec,
    };
    await startPeerReviewRun(transport, startBody);
    expect(apiPost).toHaveBeenCalledWith('/api/peer-review/start', startBody);

    await cancelPeerReviewRun(transport, 'run/1');
    expect(apiPost).toHaveBeenCalledWith('/api/peer-review/runs/run%2F1/cancel', {});

    const resumeBody = {
      mode: 'continue_synthesis' as const,
      contextPacket: 'ctx',
      advisoryTeamWorkspacePath: '/advisory',
      synthesizerSeat: run.seats[0].spec,
    };
    await expect(resumePeerReviewRun(transport, 'run/1', resumeBody)).resolves.toEqual(run);
    expect(apiPost).toHaveBeenCalledWith('/api/peer-review/runs/run%2F1/resume', resumeBody);

    await expect(
      submitPeerReviewDecision(transport, {
        runId: 'run/1',
        expectedRevision: 7,
        submissionId: 'sub-1',
        action: 'confirm',
        selections: { D1: '1A' },
      }),
    ).resolves.toEqual(run);
    expect(apiPost).toHaveBeenCalledWith('/api/peer-review/runs/run%2F1/decide', {
      expectedRevision: 7,
      submissionId: 'sub-1',
      action: 'confirm',
      selections: { D1: '1A' },
    });
  });
});

describe('PeerReviewRunStore', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('ignores stale revisions and classifies live vs executing phases', () => {
    const running = reviewRun({ runId: 'r1', phase: 'round1_running', revision: 3, updatedAtMs: 30 });
    const waiting = reviewRun({ runId: 'r1', phase: 'wait_for_user', revision: 4, updatedAtMs: 40 });
    const unconsumedDecided = reviewRun({
      runId: 'r1',
      phase: 'decided',
      revision: 5,
      decisionState: { status: 'decided', consumed: false, selections: {} },
    });
    const consumedDecided = reviewRun({
      runId: 'r1',
      phase: 'decided',
      revision: 6,
      decisionState: { status: 'decided', consumed: true, selections: {} },
    });

    expect(isPeerReviewExecuting(running)).toBe(true);
    expect(isPeerReviewLive(running)).toBe(true);
    expect(isPeerReviewExecuting(waiting)).toBe(false);
    expect(isPeerReviewLive(waiting)).toBe(false);
    expect(isPeerReviewLive(unconsumedDecided)).toBe(true);
    expect(isPeerReviewLive(consumedDecided)).toBe(false);

    const store = new PeerReviewRunStore({
      acquire: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
      transport: vi.fn(),
      reader: { get: vi.fn() },
      pollIntervalMs: 1000,
    });

    store.publish(waiting);
    store.publish(running); // older revision must not roll back
    expect(store.getRun('r1')?.revision).toBe(4);
    expect(store.getRun('r1')?.phase).toBe('wait_for_user');
  });

  it('holds a companion sidecar owner while live and releases once settled', async () => {
    vi.useFakeTimers();
    const initial = reviewRun({ runId: 'r-live', phase: 'round1_running', revision: 1 });
    const settled = reviewRun({ runId: 'r-live', phase: 'wait_for_user', revision: 2 });

    const acquire = vi.fn(async () => undefined);
    const release = vi.fn(async () => undefined);
    const readerGet = vi
      .fn<PeerReviewTransport['get']>()
      .mockResolvedValueOnce({ ok: true, run: initial })
      .mockResolvedValueOnce({ ok: true, run: settled });

    const store = new PeerReviewRunStore({
      acquire,
      release,
      transport: vi.fn(),
      reader: { get: readerGet as unknown as PeerReviewTransport['get'] },
      pollIntervalMs: 500,
    });

    store.follow(initial, '/ws');
    await vi.advanceTimersByTimeAsync(0);
    expect(acquire).toHaveBeenCalledWith('session-1', '/ws', 'peer-review-r-live');
    expect(release).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    expect(store.getRun('r-live')?.phase).toBe('wait_for_user');
    expect(release).toHaveBeenCalledWith('session-1', 'peer-review-r-live');
  });

  it('acquires and releases a temporary companion owner around withCompanion commands', async () => {
    const acquire = vi.fn(async () => undefined);
    const release = vi.fn(async () => undefined);
    const transport: PeerReviewTransport = {
      get: vi.fn(),
      post: vi.fn(async () => ({ ok: true })) as unknown as PeerReviewTransport['post'],
    };
    const store = new PeerReviewRunStore({
      acquire,
      release,
      transport: vi.fn(() => transport),
      reader: { get: vi.fn() },
      pollIntervalMs: 1000,
    });

    const result = await store.withCompanion('r-cmd', 'session-1', '/ws', (t) =>
      t.post<{ ok: boolean }>('/api/peer-review/runs/r-cmd/cancel', {}),
    );
    expect(result).toEqual({ ok: true });
    expect(acquire).toHaveBeenCalledWith('session-1', '/ws', 'peer-review-command-r-cmd');
    expect(release).toHaveBeenCalledWith('session-1', 'peer-review-command-r-cmd');
  });

  it('re-hydrates live session runs via loadSession without rolling back settled ones', async () => {
    const runs: PeerReviewRun[] = [
      reviewRun({ runId: 'r-done', phase: 'wait_for_user', revision: 2 }),
    ];
    const acquire = vi.fn(async () => undefined);
    const store = new PeerReviewRunStore({
      acquire,
      release: vi.fn(async () => undefined),
      transport: vi.fn(),
      reader: {
        get: vi.fn(async () => ({ ok: true, runs })) as unknown as PeerReviewTransport['get'],
      },
      pollIntervalMs: 1000,
    });

    await store.loadSession('session-1', '/ws');
    expect(store.getSessionRuns('session-1')).toHaveLength(1);
    expect(acquire).not.toHaveBeenCalled();
  });
});
