import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PeerReviewRun, PeerReviewSeatSpec } from '../../shared/types/peer-review';
import type { SessionMetadata } from '../types/session';
import { writeEmployees } from '../employees/employee-store';
import {
  DEFAULT_PEER_REVIEW_POLICY,
  PeerReviewOrchestrator,
  type SeatTurnRunner,
} from './orchestrator';
import {
  createPeerReviewSeatRunner,
  extractPeerReviewOutboxHeader,
  formatPeerReviewOutboxHeader,
} from './runtime-service';
import type { PeerReviewRustClient } from './rust-client';
import { handlePeerReviewRoute } from '../routes/peer-review';
import { deliverPeerReviewTurnSink } from './turn-sink';
import { appendPeerReviewCardMessage } from './session-sync';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeSeat(id: string, empId: string, name: string): PeerReviewSeatSpec {
  return {
    seatId: id,
    employeeId: empId,
    displayName: name,
    runtime: 'claude-code',
    modelId: 'claude-sonnet',
    votingEnabled: true,
  };
}

function makeRun(overrides: Partial<PeerReviewRun> = {}): PeerReviewRun {
  return {
    schemaVersion: 1,
    runId: 'pr-am-1',
    callerSessionId: 'main-sess-am',
    idempotencyKey: 'idem-am-1',
    roundMode: 'two_round',
    phase: 'round1_running',
    fence: 1,
    revision: 1,
    assemblyNonce: 'asm-am-1',
    createdAtMs: 1700000000000,
    updatedAtMs: 1700000000000,
    policy: { ...DEFAULT_PEER_REVIEW_POLICY },
    seats: [
      {
        spec: makeSeat('seat-a', 'emp-a', '顾问 A'),
        ballotNonce: 'nonce-a',
        r1: {
          attempt: 1,
          status: 'dispatched',
          progressVersion: 1,
          lastActivityAtMs: 1700000000000,
          blindSuspect: false,
          toolAuditHits: [],
        },
        ballots: [],
      },
      {
        spec: makeSeat('seat-b', 'emp-b', '顾问 B'),
        ballotNonce: 'nonce-b',
        r1: {
          attempt: 1,
          status: 'dispatched',
          progressVersion: 1,
          lastActivityAtMs: 1700000000000,
          blindSuspect: false,
          toolAuditHits: [],
        },
        ballots: [],
      },
    ],
    synthesis: {
      attempt: 1,
      status: 'pending',
      progressVersion: 0,
      lastActivityAtMs: 1700000000000,
      blindSuspect: false,
      toolAuditHits: [],
    },
    decisionState: {
      status: 'pending',
      consumed: false,
      selections: {},
    },
    decisionHistory: [],
    outbox: [],
    lateDroppedCount: 0,
    ...overrides,
  };
}

describe('PR #602 review fixes A-M regression suite', () => {
  it('Defect A: parses /api/inbox/deliver outcome.status (rejected => failedBeforeDispatch=true without onDispatched; unconfirmed => failedBeforeDispatch=false)', async () => {
    const baseRun = makeRun();
    const fakeRustClient = {
      getRun: vi.fn(async () => baseRun),
    } as unknown as PeerReviewRustClient;

    for (const scenario of [
      {
        name: 'rejected',
        body: { ok: true, outcome: { status: 'rejected', reason: 'busy' } },
        expectedBeforeDispatch: true,
        expectedCode: 'rejected',
      },
      {
        name: 'unconfirmed',
        body: { ok: true, outcome: { status: 'unconfirmed', reason: 'timeout' } },
        expectedBeforeDispatch: false,
        expectedCode: 'unconfirmed',
      },
    ]) {
      const onDispatched = vi.fn();
      const runner = createPeerReviewSeatRunner({
        rustClient: fakeRustClient,
        managementPort: '19997',
        pollIntervalMs: 10,
        headers: () => ({ 'Content-Type': 'application/json' }),
        saveMetadata: async () => undefined,
        updateMetadata: async () => null,
        getMetadata: () => null,
        fetchImpl: (async () =>
          new Response(JSON.stringify(scenario.body), {
            status: 200,
          })) as typeof import('../utils/cancellation').cancellableFetch,
      });

      const res = await runner({
        runId: baseRun.runId,
        fence: 1,
        target: 'r1',
        seat: baseRun.seats[0].spec,
        attempt: 1,
        prompt: 'review',
        lockedConfig: {
          employeeId: 'emp-a',
          runtime: 'claude-code',
          cwd: 'C:/teams/adv',
          permissionMode: 'plan',
          enforceReadOnlyGuardrail: true,
          additionalDirectories: [],
          origin: { kind: 'desktop', surface: 'peer_review' },
        },
        signal: new AbortController().signal,
        callbacks: {
          onDispatched,
          onActivity: vi.fn(),
          onWaitingUserAction: () => ({ behavior: 'deny', message: 'deny', interrupt: false }),
        },
      });

      expect(res.status, scenario.name).toBe('failed');
      expect(res.failedBeforeDispatch, scenario.name).toBe(scenario.expectedBeforeDispatch);
      expect(res.errorCode, scenario.name).toBe(scenario.expectedCode);
      expect(onDispatched, scenario.name).not.toHaveBeenCalled();
    }
  });

  it('Defect B (anti-feedback-loop): single activity bump does NOT self-excite updateSeatState and converges to inactivity_timeout', async () => {
    const homeDir = makeTempDir('agenteam-defect-b-neg-home-');
    const teamWs = makeTempDir('agenteam-defect-b-neg-ws-');
    writeEmployees(
      [
        {
          id: 'emp-a',
          teamAgentId: 'team-1',
          name: '顾问 A',
          defaultTarget: { executor: 'claude-code', providerId: 'claude-code-cli', modelId: 'claude-sonnet' },
          coordinatorGuardrails: { forbidDirectCodeWrites: true },
          activeSessionId: 'active-a',
          archivedSessionIds: [],
          createdAt: '2026-12-25T00:00:00.000Z',
          updatedAt: '2026-12-25T00:00:00.000Z',
        },
      ],
      { homeDir },
    );

    let run = makeRun({
      phase: 'pending',
      roundMode: 'one_round',
      policy: {
        ...DEFAULT_PEER_REVIEW_POLICY,
        inactivityTimeoutMs: 60,
        round1HardTimeoutMs: 5_000,
      },
      seats: [
        {
          spec: makeSeat('seat-a', 'emp-a', '顾问 A'),
          ballotNonce: 'nonce-a',
          r1: {
            attempt: 1,
            status: 'pending',
            progressVersion: 0,
            lastActivityAtMs: Date.now(),
            blindSuspect: false,
            toolAuditHits: [],
          },
          ballots: [],
        },
      ],
    });

    let runningUpdateCalls = 0;
    const sunkPayloads: Array<Record<string, unknown>> = [];

    const fakeRustClient: PeerReviewRustClient = {
      createOrGetRun: vi.fn(),
      getRun: vi.fn(async () => structuredClone(run)),
      listSessionRuns: vi.fn(async () => [structuredClone(run)]),
      updateSeatState: vi.fn(async (_id, req) => {
        // Simulate real async HTTP IPC round-trip to Rust management API
        await new Promise((r) => setTimeout(r, 2));
        const seat = run.seats.find((s) => s.spec.seatId === req.seatId);
        if (seat && req.target === 'r1') {
          if (req.status) seat.r1.status = req.status;
          if (typeof req.progressVersion === 'number' && req.progressVersion > seat.r1.progressVersion) {
            seat.r1.progressVersion = req.progressVersion;
          }
          if (req.runSessionId) seat.r1.runSessionId = req.runSessionId;
          // Mirror Rust store.rs:412-417: unconditionally refresh lastActivityAtMs
          seat.r1.lastActivityAtMs = Date.now();
          if (req.status === 'running') {
            runningUpdateCalls += 1;
          }
        }
        return structuredClone(run);
      }),
      advanceRun: vi.fn(async (_id, req) => {
        run = { ...run, phase: req.targetPhase };
        return structuredClone(run);
      }),
      ingestSink: vi.fn(async (_id, req) => {
        sunkPayloads.push(req as unknown as Record<string, unknown>);
        const seat = run.seats.find((s) => s.spec.seatId === req.seatId);
        if (seat && req.target === 'r1') {
          seat.r1.status = req.terminalStatus === 'succeeded' ? 'succeeded' : 'failed';
          seat.r1.errorCode = req.errorCode;
          seat.r1.errorMessage = req.errorMessage;
        }
        return { ok: true, accepted: true, currentFence: run.fence, revision: run.revision + 1, run: structuredClone(run) };
      }),
      cancelRun: vi.fn(),
      submitDecision: vi.fn(),
      ackOutbox: vi.fn(),
    };

    let probeCalls = 0;
    const runner = createPeerReviewSeatRunner({
      rustClient: fakeRustClient,
      managementPort: '19996',
      pollIntervalMs: 10,
      headers: () => ({ 'Content-Type': 'application/json' }),
      saveMetadata: async () => undefined,
      updateMetadata: async () => null,
      getMetadata: () => null,
      // Initial baseline = 'rev-1'; first poll tick bumps to 'rev-2', then stays frozen forever.
      probeSessionActivityToken: () => {
        probeCalls += 1;
        return probeCalls === 1 ? 'rev-1' : 'rev-2';
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true, outcome: { status: 'delivered' } }), {
          status: 200,
        })) as typeof import('../utils/cancellation').cancellableFetch,
    });

    const orchestrator = new PeerReviewOrchestrator(fakeRustClient, runner);
    const startedAt = Date.now();
    await orchestrator.executeCreatedRun(run, {
      request: {
        callerSessionId: run.callerSessionId,
        idempotencyKey: run.idempotencyKey,
        roundMode: 'one_round',
        seats: run.seats.map((s) => s.spec),
      },
      contextPacket: 'ctx',
      advisoryTeamWorkspacePath: teamWs,
      synthesizerSeat: makeSeat('mod', 'emp-a', '主持'),
      homeDir,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(3_000);
    expect(sunkPayloads.length).toBe(1);
    expect(sunkPayloads[0].terminalStatus).toBe('failed');
    expect(sunkPayloads[0].errorCode).toBe('inactivity_timeout');
    expect(runningUpdateCalls).toBe(1);
  });

  it('Defect B (positive renewal) & J: continuous activity keeps seat alive past single inactivity window and exits cleanly on interrupted', async () => {
    const homeDir = makeTempDir('agenteam-defect-b-pos-home-');
    const teamWs = makeTempDir('agenteam-defect-b-pos-ws-');
    writeEmployees(
      [
        {
          id: 'emp-a',
          teamAgentId: 'team-1',
          name: '顾问 A',
          defaultTarget: { executor: 'claude-code', providerId: 'claude-code-cli', modelId: 'claude-sonnet' },
          coordinatorGuardrails: { forbidDirectCodeWrites: true },
          activeSessionId: 'active-a',
          archivedSessionIds: [],
          createdAt: '2026-12-25T00:00:00.000Z',
          updatedAt: '2026-12-25T00:00:00.000Z',
        },
      ],
      { homeDir },
    );

    let run = makeRun({
      phase: 'pending',
      roundMode: 'one_round',
      policy: {
        ...DEFAULT_PEER_REVIEW_POLICY,
        inactivityTimeoutMs: 50,
        round1HardTimeoutMs: 5_000,
      },
      seats: [
        {
          spec: makeSeat('seat-a', 'emp-a', '顾问 A'),
          ballotNonce: 'nonce-a',
          r1: {
            attempt: 1,
            status: 'pending',
            progressVersion: 0,
            lastActivityAtMs: Date.now(),
            blindSuspect: false,
            toolAuditHits: [],
          },
          ballots: [],
        },
      ],
    });

    let pollCount = 0;
    const fakeRustClient: PeerReviewRustClient = {
      createOrGetRun: vi.fn(),
      getRun: vi.fn(async () => {
        pollCount += 1;
        if (pollCount >= 6) {
          run.seats[0].r1.status = 'succeeded';
        }
        return structuredClone(run);
      }),
      listSessionRuns: vi.fn(async () => [structuredClone(run)]),
      updateSeatState: vi.fn(async (_id, req) => {
        const seat = run.seats.find((s) => s.spec.seatId === req.seatId);
        if (seat && req.target === 'r1') {
          if (req.status) seat.r1.status = req.status;
          if (typeof req.progressVersion === 'number' && req.progressVersion > seat.r1.progressVersion) {
            seat.r1.progressVersion = req.progressVersion;
          }
          seat.r1.lastActivityAtMs = Date.now();
        }
        return structuredClone(run);
      }),
      advanceRun: vi.fn(async (_id, req) => {
        run = { ...run, phase: req.targetPhase };
        return structuredClone(run);
      }),
      ingestSink: vi.fn(async () => ({
        ok: true,
        accepted: true,
        currentFence: run.fence,
        revision: run.revision + 1,
        run: structuredClone(run),
      })),
      cancelRun: vi.fn(),
      submitDecision: vi.fn(),
      ackOutbox: vi.fn(),
    };

    let probeCounter = 0;
    const runner = createPeerReviewSeatRunner({
      rustClient: fakeRustClient,
      managementPort: '19996',
      pollIntervalMs: 15,
      headers: () => ({ 'Content-Type': 'application/json' }),
      saveMetadata: async () => undefined,
      updateMetadata: async () => null,
      getMetadata: () => null,
      probeSessionActivityToken: () => `rev-${++probeCounter}`,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true, outcome: { status: 'delivered' } }), {
          status: 200,
        })) as typeof import('../utils/cancellation').cancellableFetch,
    });

    const orchestrator = new PeerReviewOrchestrator(fakeRustClient, runner);
    await orchestrator.executeCreatedRun(run, {
      request: {
        callerSessionId: run.callerSessionId,
        idempotencyKey: run.idempotencyKey,
        roundMode: 'one_round',
        seats: run.seats.map((s) => s.spec),
      },
      contextPacket: 'ctx',
      advisoryTeamWorkspacePath: teamWs,
      synthesizerSeat: makeSeat('mod', 'emp-a', '主持'),
      homeDir,
    });

    // Survived > 75ms (6 ticks * 15ms > 50ms inactivityTimeoutMs) without timing out
    expect(run.seats[0].r1.status).toBe('succeeded');
    expect(run.seats[0].r1.errorCode).toBeUndefined();

    // Defect J: interrupted terminal status exits runner cleanly
    const interruptedRun = makeRun({
      seats: [
        {
          ...makeRun().seats[0],
          r1: {
            ...makeRun().seats[0].r1,
            status: 'interrupted',
            errorCode: 'host_restarted',
          },
        },
      ],
    });
    const interruptedRunner = createPeerReviewSeatRunner({
      rustClient: { getRun: vi.fn(async () => interruptedRun) } as unknown as PeerReviewRustClient,
      managementPort: '19996',
      pollIntervalMs: 5,
      headers: () => ({ 'Content-Type': 'application/json' }),
      saveMetadata: async () => undefined,
      updateMetadata: async () => null,
      getMetadata: () => null,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true, outcome: { status: 'delivered' } }), {
          status: 200,
        })) as typeof import('../utils/cancellation').cancellableFetch,
    });
    const interruptedRes = await interruptedRunner({
      runId: interruptedRun.runId,
      fence: 1,
      target: 'r1',
      seat: interruptedRun.seats[0].spec,
      attempt: 1,
      prompt: 'review',
      lockedConfig: {
        employeeId: 'emp-a',
        runtime: 'claude-code',
        cwd: 'C:/teams/adv',
        permissionMode: 'plan',
        enforceReadOnlyGuardrail: true,
        additionalDirectories: [],
        origin: { kind: 'desktop', surface: 'peer_review' },
      },
      signal: new AbortController().signal,
      callbacks: {
        onDispatched: vi.fn(),
        onActivity: vi.fn(),
        onWaitingUserAction: () => ({ behavior: 'deny', message: 'deny', interrupt: false }),
      },
    });
    expect(interruptedRes.status).toBe('failed');
    expect(interruptedRes.errorCode).toBe('host_restarted');
    expect(interruptedRes.alreadySunk).toBe(true);
  });

  it('Defect C: /api/peer-review/start merges DEFAULT_PEER_REVIEW_POLICY (inactivityTimeoutMs=180_000) before calling Rust', async () => {
    const createOrGetRun = vi.fn(async (req) => ({
      ok: true,
      created: false,
      run: makeRun({ policy: req.policy }),
    }));
    const req = new Request('http://127.0.0.1/api/peer-review/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        request: {
          callerSessionId: 'main-1',
          idempotencyKey: 'idem-c',
          roundMode: 'one_round',
          seats: [makeSeat('seat-a', 'emp-a', '顾问 A')],
        },
        contextPacket: 'ctx',
        advisoryTeamWorkspacePath: 'C:/teams/adv',
        synthesizerSeat: makeSeat('mod', 'emp-mod', '主持'),
      }),
    });

    const resp = await handlePeerReviewRoute('/api/peer-review/start', req, {
      rustClient: { createOrGetRun } as unknown as PeerReviewRustClient,
      orchestrator: {} as PeerReviewOrchestrator,
      decisionDispatcher: { dispatchDecisionToMainSession: vi.fn() },
    });

    expect(resp?.status).toBe(200);
    expect(createOrGetRun).toHaveBeenCalledTimes(1);
    const passedReq = createOrGetRun.mock.calls[0][0];
    expect(passedReq.policy.inactivityTimeoutMs).toBe(180_000);
    expect(passedReq.policy.round1HardTimeoutMs).toBe(1_800_000);
    expect(passedReq.policy.synthesisHardTimeoutMs).toBe(900_000);
    expect(passedReq.policy.waitingUserActionPolicy).toBe('auto_deny_continue');
  });

  it('Defect D: R1 < 2 valid seats fallback triggers BOTH onCardUpdated and onWaitForUser', async () => {
    const homeDir = makeTempDir('agenteam-defect-d-home-');
    const teamWs = makeTempDir('agenteam-defect-d-ws-');
    writeEmployees(
      [
        {
          id: 'emp-a',
          teamAgentId: 'team-1',
          name: '顾问 A',
          defaultTarget: { executor: 'claude-code', providerId: 'claude-code-cli', modelId: 'claude-sonnet' },
          coordinatorGuardrails: { forbidDirectCodeWrites: true },
          activeSessionId: 'active-a',
          archivedSessionIds: [],
          createdAt: '2026-12-25T00:00:00.000Z',
          updatedAt: '2026-12-25T00:00:00.000Z',
        },
        {
          id: 'emp-b',
          teamAgentId: 'team-1',
          name: '顾问 B',
          defaultTarget: { executor: 'claude-code', providerId: 'claude-code-cli', modelId: 'claude-sonnet' },
          coordinatorGuardrails: { forbidDirectCodeWrites: true },
          activeSessionId: 'active-b',
          archivedSessionIds: [],
          createdAt: '2026-12-25T00:00:00.000Z',
          updatedAt: '2026-12-25T00:00:00.000Z',
        },
      ],
      { homeDir },
    );

    let run = makeRun({ phase: 'pending' });
    const rustClient: PeerReviewRustClient = {
      createOrGetRun: vi.fn(),
      getRun: vi.fn(async () => run),
      listSessionRuns: vi.fn(async () => [run]),
      updateSeatState: vi.fn(async () => run),
      advanceRun: vi.fn(async (_id, req) => {
        run = {
          ...run,
          phase: req.targetPhase,
          cardPayload:
            req.targetPhase === 'wait_for_user'
              ? {
                  runId: run.runId,
                  revision: run.revision + 1,
                  consensusTier: 'single_fallback',
                  participatingSeats: ['顾问 A'],
                  absentSeats: ['顾问 B'],
                  dimensions: [],
                  summaryMarkdown: '仅 1 席有效，单席降级。',
                  markdownFallback: false,
                  draftRefs: [],
                }
              : run.cardPayload,
        };
        return run;
      }),
      ingestSink: vi.fn(async (_id, req) => {
        run = {
          ...run,
          seats: run.seats.map((s) =>
            s.spec.seatId === req.seatId
              ? {
                  ...s,
                  r1: {
                    ...s.r1,
                    status: req.terminalStatus === 'succeeded' ? 'succeeded' : 'failed',
                  },
                }
              : s,
          ),
        };
        return { ok: true, accepted: true, currentFence: run.fence, revision: run.revision, run };
      }),
      cancelRun: vi.fn(),
      submitDecision: vi.fn(),
      ackOutbox: vi.fn(),
    };

    const seatRunner: SeatTurnRunner = async (input) => {
      await input.callbacks.onDispatched(`sess-${input.seat.seatId}`);
      if (input.seat.seatId === 'seat-a') {
        return { status: 'succeeded', rawContent: '单席有效稿', runSessionId: 'sess-seat-a' };
      }
      return { status: 'failed', errorCode: 'safety_filter', errorMessage: 'blocked' };
    };

    const onCardUpdated = vi.fn();
    const onWaitForUser = vi.fn();
    const orchestrator = new PeerReviewOrchestrator(rustClient, seatRunner, undefined, {
      onCardUpdated,
      onWaitForUser,
    });

    const finalRun = await orchestrator.executeCreatedRun(run, {
      request: {
        callerSessionId: run.callerSessionId,
        idempotencyKey: run.idempotencyKey,
        roundMode: 'two_round',
        seats: run.seats.map((s) => s.spec),
      },
      contextPacket: 'ctx',
      advisoryTeamWorkspacePath: teamWs,
      synthesizerSeat: makeSeat('mod', 'emp-a', '主持'),
      homeDir,
    });

    expect(finalRun.phase).toBe('wait_for_user');
    expect(onCardUpdated).toHaveBeenCalledTimes(1);
    expect(onWaitForUser).toHaveBeenCalledTimes(1);
  });

  it('Defect E: turn-sink detects cross_seat_session_ref when slow seat reads sibling seat runSessionId', async () => {
    const homeDir = makeTempDir('agenteam-defect-e-home-');
    const sunkPayloads: Array<Record<string, unknown>> = [];
    const liveRun = makeRun({
      seats: [
        {
          ...makeRun().seats[0],
          r1: { ...makeRun().seats[0].r1, runSessionId: 'fast-seat-session-uuid' },
        },
        {
          ...makeRun().seats[1],
          r1: { ...makeRun().seats[1].r1, runSessionId: 'slow-seat-session-uuid' },
        },
      ],
    });

    const fakeRustClient = {
      getRun: vi.fn(async () => liveRun),
      ingestSink: vi.fn(async (_runId, req) => {
        sunkPayloads.push(req as unknown as Record<string, unknown>);
        return { ok: true, accepted: true, currentFence: 1, revision: 2, run: liveRun };
      }),
    } as unknown as PeerReviewRustClient;

    const slowMeta: SessionMetadata = {
      id: 'slow-seat-session-uuid',
      agentDir: 'C:/teams/adv',
      title: '顾问 B',
      createdAt: '2026-12-25T13:00:00.000Z',
      lastActiveAt: '2026-12-25T13:00:00.000Z',
      origin: { kind: 'desktop', surface: 'peer_review' },
      peerReviewRunContext: {
        runId: liveRun.runId,
        target: 'r1',
        seatId: 'seat-b',
        attempt: 1,
        fence: 1,
        ballotNonce: 'nonce-b',
        homeDir,
        captureOnly: false,
      },
    };

    const ok = await deliverPeerReviewTurnSink(
      'slow-seat-session-uuid',
      { text: '偷看了另一席', terminalStatus: 'complete' },
      {
        getMetadata: () => slowMeta,
        rustClient: fakeRustClient,
        homeDir,
        collectToolCalls: async () => [
          {
            toolName: 'Read',
            input: { file_path: join(homeDir, '.agenteam', 'sessions-v2', 'fast-seat-session-uuid.jsonl') },
          },
        ],
      },
    );

    expect(ok).toBe(true);
    expect(sunkPayloads.length).toBe(1);
    expect(sunkPayloads[0].blindSuspect).toBe(true);
    expect(
      (sunkPayloads[0].toolAuditHits as string[]).some((h) => h.includes('cross_seat_session_ref')),
    ).toBe(true);
  });

  it('Defect I, K, M: outbox header round-trip, resumeRun r2 execution, and no re-arm when consumed/rearmPendingReminder=false', async () => {
    // Defect I
    const header = formatPeerReviewOutboxHeader('pr-99', 'outbox-77');
    const extracted = extractPeerReviewOutboxHeader(`${header}【多模型评审拍板】\nD1: 1A`);
    expect(extracted.ref).toEqual({ runId: 'pr-99', outboxId: 'outbox-77' });
    expect(extracted.cleanText).toBe('【多模型评审拍板】\nD1: 1A');

    // Defect M
    const updateMetadata = vi.fn();
    await appendPeerReviewCardMessage({
      sessionId: 'main-1',
      run: makeRun({
        cardPayload: {
          runId: 'pr-am-1',
          revision: 2,
          consensusTier: 'unanimous',
          participatingSeats: ['顾问 A'],
          absentSeats: [],
          dimensions: [],
          summaryMarkdown: '已拍板',
          markdownFallback: false,
          draftRefs: [],
        },
        decisionState: { status: 'decided', consumed: true, selections: { D1: '1A' } },
      }),
      observeMessage: vi.fn(),
      updateMetadata,
    });
    expect(updateMetadata).not.toHaveBeenCalled();

    // Defect K: resumeRun retryTarget='r2' actually executes seatRunner for r2
    const homeDir = makeTempDir('agenteam-defect-k-home-');
    const teamWs = makeTempDir('agenteam-defect-k-ws-');
    mkdirSync(join(teamWs, 'drafts'), { recursive: true });
    const draftA = join(teamWs, 'drafts', 'a.md');
    writeFileSync(draftA, 'R1 draft A', 'utf8');
    writeEmployees(
      [
        {
          id: 'emp-a',
          teamAgentId: 'team-1',
          name: '顾问 A',
          defaultTarget: { executor: 'claude-code', providerId: 'claude-code-cli', modelId: 'claude-sonnet' },
          coordinatorGuardrails: { forbidDirectCodeWrites: true },
          activeSessionId: 'active-a',
          archivedSessionIds: [],
          createdAt: '2026-12-25T00:00:00.000Z',
          updatedAt: '2026-12-25T00:00:00.000Z',
        },
      ],
      { homeDir },
    );

    let r2Run = makeRun({
      seats: [
        {
          ...makeRun().seats[0],
          r1: { ...makeRun().seats[0].r1, status: 'succeeded', draftPath: draftA },
          r2: {
            attempt: 1,
            status: 'failed',
            progressVersion: 1,
            lastActivityAtMs: 1700000000000,
            blindSuspect: false,
            toolAuditHits: [],
          },
        },
      ],
    });
    const r2RunnerCalls: string[] = [];
    const orchestrator = new PeerReviewOrchestrator(
      {
        createOrGetRun: vi.fn(),
        getRun: vi.fn(async () => r2Run),
        listSessionRuns: vi.fn(async () => [r2Run]),
        updateSeatState: vi.fn(async () => r2Run),
        advanceRun: vi.fn(async (_id, req) => {
          r2Run = { ...r2Run, phase: req.targetPhase };
          return r2Run;
        }),
        ingestSink: vi.fn(async () => ({
          ok: true,
          accepted: true,
          currentFence: 1,
          revision: 2,
          run: r2Run,
        })),
        cancelRun: vi.fn(),
        submitDecision: vi.fn(),
        ackOutbox: vi.fn(),
      },
      async (input) => {
        r2RunnerCalls.push(`${input.target}:${input.seat.seatId}`);
        return { status: 'succeeded', rawContent: 'R2 retried ok' };
      },
    );

    await orchestrator.resumeRun({
      runId: r2Run.runId,
      mode: 'retry_seat',
      retrySeatId: 'seat-a',
      retryTarget: 'r2',
      contextPacket: 'ctx',
      advisoryTeamWorkspacePath: teamWs,
      synthesizerSeat: makeSeat('mod', 'emp-a', '主持'),
      homeDir,
    });
    expect(r2RunnerCalls).toEqual(['r2:seat-a']);
  });

  it('R2 polish: synthesis repair turn preserves homeDir & merges toolCalls audit; rearmPendingReminder=false skips even when consumed=false', async () => {
    // 1. rearmPendingReminder=false skips updateMetadata even while consumed=false
    const updateMetadataNotConsumed = vi.fn();
    await appendPeerReviewCardMessage({
      sessionId: 'main-2',
      run: makeRun({
        cardPayload: {
          runId: 'pr-am-1',
          revision: 2,
          consensusTier: 'unanimous',
          participatingSeats: ['顾问 A'],
          absentSeats: [],
          dimensions: [],
          summaryMarkdown: '待拍板刷新',
          markdownFallback: false,
          draftRefs: [],
        },
        decisionState: { status: 'pending', consumed: false, selections: {} },
      }),
      observeMessage: vi.fn(),
      updateMetadata: updateMetadataNotConsumed,
      rearmPendingReminder: false,
    });
    expect(updateMetadataNotConsumed).not.toHaveBeenCalled();

    // 2. Synthesis repair turn passes homeDir and merges repair toolCalls into ingestSink audit
    const homeDir = makeTempDir('agenteam-repair-home-');
    const teamWs = makeTempDir('agenteam-repair-ws-');
    writeEmployees(
      [
        {
          id: 'emp-a',
          teamAgentId: 'team-1',
          name: '顾问 A',
          defaultTarget: { executor: 'claude-code', providerId: 'claude-code-cli', modelId: 'claude-sonnet' },
          coordinatorGuardrails: { forbidDirectCodeWrites: true },
          activeSessionId: 'active-a',
          archivedSessionIds: [],
          createdAt: '2026-12-25T00:00:00.000Z',
          updatedAt: '2026-12-25T00:00:00.000Z',
        },
        {
          id: 'emp-b',
          teamAgentId: 'team-1',
          name: '顾问 B',
          defaultTarget: { executor: 'claude-code', providerId: 'claude-code-cli', modelId: 'claude-sonnet' },
          coordinatorGuardrails: { forbidDirectCodeWrites: true },
          activeSessionId: 'active-b',
          archivedSessionIds: [],
          createdAt: '2026-12-25T00:00:00.000Z',
          updatedAt: '2026-12-25T00:00:00.000Z',
        },
      ],
      { homeDir },
    );

    let run = makeRun({
      phase: 'pending',
      roundMode: 'one_round',
    });
    const synthesisSinks: Array<Record<string, unknown>> = [];
    const repairHomeDirs: Array<string | undefined> = [];
    let synthesisCallCount = 0;

    const fakeRustClient: PeerReviewRustClient = {
      createOrGetRun: vi.fn(),
      getRun: vi.fn(async () => structuredClone(run)),
      listSessionRuns: vi.fn(async () => [structuredClone(run)]),
      updateSeatState: vi.fn(async () => structuredClone(run)),
      advanceRun: vi.fn(async (_id, req) => {
        run = { ...run, phase: req.targetPhase };
        return structuredClone(run);
      }),
      ingestSink: vi.fn(async (_id, req) => {
        if (req.target === 'synthesis') {
          synthesisSinks.push(req as unknown as Record<string, unknown>);
        } else {
          const seat = run.seats.find((s) => s.spec.seatId === req.seatId);
          if (seat && req.target === 'r1') {
            seat.r1.status = req.terminalStatus === 'succeeded' ? 'succeeded' : 'failed';
          }
        }
        return { ok: true, accepted: true, currentFence: run.fence, revision: run.revision + 1, run: structuredClone(run) };
      }),
      cancelRun: vi.fn(),
      submitDecision: vi.fn(),
      ackOutbox: vi.fn(),
    };

    const runner: SeatTurnRunner = async (input) => {
      await input.callbacks.onDispatched(`sess-${input.target}-${input.seat.seatId}`);
      if (input.target === 'r1') {
        return { status: 'succeeded', rawContent: `R1 ${input.seat.seatId}`, runSessionId: `sess-r1-${input.seat.seatId}` };
      }
      synthesisCallCount += 1;
      if (synthesisCallCount === 1) {
        // Malformed synthesis output without JSON block -> triggers repair turn
        return {
          status: 'succeeded',
          rawContent: '# 总装报告\n缺少 JSON 块',
          runSessionId: 'sess-synth-1',
          toolCalls: [],
        };
      }
      // Repair turn: capture homeDir & emit a forbidden Write tool call
      repairHomeDirs.push(input.homeDir);
      return {
        status: 'succeeded',
        rawContent: `\`\`\`json:peer-review-${run.assemblyNonce}\n{"consensusTier":"unanimous","participatingSeats":["顾问 A","顾问 B"],"absentSeats":[],"dimensions":[],"summaryMarkdown":"已修复"}\n\`\`\``,
        runSessionId: 'sess-synth-1',
        toolCalls: [{ toolName: 'Write', input: { file_path: join(teamWs, 'sneaky.txt') } }],
      };
    };

    const orchestrator = new PeerReviewOrchestrator(fakeRustClient, runner);
    await orchestrator.executeCreatedRun(run, {
      request: {
        callerSessionId: run.callerSessionId,
        idempotencyKey: run.idempotencyKey,
        roundMode: 'one_round',
        seats: run.seats.map((s) => s.spec),
      },
      contextPacket: 'ctx',
      advisoryTeamWorkspacePath: teamWs,
      synthesizerSeat: makeSeat('mod', 'emp-a', '主持'),
      homeDir,
    });

    expect(synthesisCallCount).toBe(2);
    expect(repairHomeDirs).toEqual([homeDir]);
    expect(synthesisSinks.length).toBe(1);
    expect(synthesisSinks[0].blindSuspect).toBe(true);
    expect((synthesisSinks[0].toolAuditHits as string[]).some((h) => h.includes('write_tool:Write'))).toBe(true);
  });
});
