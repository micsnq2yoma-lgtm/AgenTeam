import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PeerReviewRun } from '../../shared/types/peer-review';
import type { SessionMetadata } from '../types/session';
import { createPeerReviewSeatRunner, persistPeerReviewCardToMainSession } from './runtime-service';
import { deliverPeerReviewTurnSink } from './turn-sink';
import type { PeerReviewRustClient } from './rust-client';
import { handleEmployeeHire } from '../employees/admin-handlers';
import { utf8ByteLength } from '../../shared/systemReminder';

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

function makeSampleRun(overrides: Partial<PeerReviewRun> = {}): PeerReviewRun {
  return {
    schemaVersion: 1,
    runId: 'pr-wire-1',
    callerSessionId: 'main-sess-1',
    idempotencyKey: 'idem-wire-1',
    roundMode: 'one_round',
    phase: 'wait_for_user',
    fence: 1,
    revision: 3,
    assemblyNonce: 'asm-nonce-1',
    createdAtMs: 1700000000000,
    updatedAtMs: 1700000060000,
    policy: {
      inactivityTimeoutMs: 180_000,
      round1HardTimeoutMs: 1_800_000,
      round2HardTimeoutMs: 1_800_000,
      synthesisHardTimeoutMs: 900_000,
      waitingUserActionPolicy: 'auto_deny_continue',
    },
    seats: [
      {
        spec: {
          seatId: 'seat-a',
          employeeId: 'emp-a',
          displayName: '顾问 A',
          runtime: 'claude-code',
          modelId: 'claude-sonnet',
          votingEnabled: true,
        },
        ballotNonce: 'nonce-seat-a',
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
      status: 'succeeded',
      progressVersion: 1,
      lastActivityAtMs: 1700000000000,
      blindSuspect: false,
      toolAuditHits: [],
    },
    cardPayload: {
      runId: 'pr-wire-1',
      revision: 3,
      consensusTier: 'unanimous',
      participatingSeats: ['顾问 A'],
      absentSeats: [],
      summaryMarkdown: '全部席位一致建议采用方案 A。',
      markdownFallback: false,
      draftRefs: [],
      dimensions: [
        {
          dimensionId: 'D1',
          voteCounts: { '1A': 1 },
          agreeCounts: { '1A': 1 },
          totalBallots: 1,
          recommendedChoice: '1A',
          unanimous: true,
          tied: false,
        },
      ],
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

describe('ISS-041 Wave 3B real production wiring', () => {
  it('runtime-service materializes peer_review session and delivers via /api/inbox/deliver (replyBack=false), never calling fake /api/session/* routes', async () => {
    const savedMetadata = new Map<string, SessionMetadata>();
    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const draftDir = makeTempDir('agenteam-pr-draft-');
    let currentRun = makeSampleRun({
      phase: 'round1_running',
    });

    const fakeRustClient: PeerReviewRustClient = {
      createOrGetRun: vi.fn(),
      getRun: vi.fn(async () => currentRun),
      listSessionRuns: vi.fn(async () => [currentRun]),
      updateSeatState: vi.fn(async () => currentRun),
      ingestSink: vi.fn(async (_runId, req) => {
        const draftPath = join(draftDir, `${req.seatId ?? 'synth'}-r1.md`);
        writeFileSync(draftPath, req.rawContent ?? '', 'utf8');
        currentRun = {
          ...currentRun,
          seats: currentRun.seats.map((s) =>
            s.spec.seatId === req.seatId
              ? {
                  ...s,
                  r1: {
                    ...s.r1,
                    status: 'succeeded',
                    draftPath,
                  },
                }
              : s,
          ),
        };
        return {
          ok: true,
          accepted: true,
          currentFence: currentRun.fence,
          revision: currentRun.revision,
          run: currentRun,
        };
      }),
      advanceRun: vi.fn(async () => currentRun),
      cancelRun: vi.fn(),
      submitDecision: vi.fn(async () => currentRun),
      ackOutbox: vi.fn(async () => currentRun),
    };

    const runner = createPeerReviewSeatRunner({
      rustClient: fakeRustClient,
      managementPort: '19999',
      pollIntervalMs: 10,
      headers: () => ({ 'Content-Type': 'application/json' }),
      saveMetadata: async (meta) => {
        savedMetadata.set(meta.id, structuredClone(meta));
      },
      updateMetadata: async (sid, patch) => {
        const existing = savedMetadata.get(sid);
        if (!existing) return null;
        const merged = { ...existing, ...patch } as SessionMetadata;
        savedMetadata.set(sid, merged);
        return merged;
      },
      getMetadata: (sid) => savedMetadata.get(sid) ?? null,
      fetchImpl: (async (url: string | URL, init?: RequestInit) => {
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        fetchCalls.push({ url: String(url), body: parsedBody });
        // Simulate target Sidecar finishing turn and hitting turn-sink hook!
        const msg = parsedBody.message as { toSessionId: string };
        setTimeout(() => {
          void deliverPeerReviewTurnSink(
            msg.toSessionId,
            {
              text: '独立分析结论\n```json\n{"ballotNonce":"nonce-seat-a","ballots":{"D1":"1A"}}\n```',
              terminalStatus: 'complete',
            },
            {
              getMetadata: (sid) => savedMetadata.get(sid) ?? null,
              rustClient: fakeRustClient,
              collectToolCalls: async () => [],
            },
          );
        }, 15);
        return new Response(
          JSON.stringify({ ok: true, outcome: { status: 'delivered' } }),
          { status: 200 },
        );
      }) as typeof import('../utils/cancellation').cancellableFetch,
    });

    const controller = new AbortController();
    const res = await runner({
      runId: 'pr-wire-1',
      fence: 1,
      target: 'r1',
      seat: currentRun.seats[0].spec,
      attempt: 1,
      prompt: '请评审方案',
      ballotNonce: 'nonce-seat-a',
      callerWorkspacePath: 'C:/repo/caller',
      captureOnly: false,
      lockedConfig: {
        employeeId: 'emp-a',
        runtime: 'claude-code',
        cwd: 'C:/teams/advisory',
        permissionMode: 'plan',
        enforceReadOnlyGuardrail: true,
        additionalDirectories: ['C:/repo/caller'],
        origin: { kind: 'desktop', surface: 'peer_review' },
      },
      signal: controller.signal,
      callbacks: {
        onDispatched: vi.fn(),
        onActivity: vi.fn(),
        onWaitingUserAction: () => ({ behavior: 'deny', message: 'auto-deny', interrupt: false }),
      },
    });

    expect(res.status).toBe('succeeded');
    expect(res.alreadySunk).toBe(true);
    expect(res.rawContent).toContain('独立分析结论');

    // Verify ZERO fake /api/session/* routes were called
    expect(fetchCalls.length).toBe(1);
    expect(fetchCalls[0].url).toBe('http://127.0.0.1:19999/api/inbox/deliver');
    expect(fetchCalls[0].url).not.toContain('/api/session/');
    const inboxMsg = fetchCalls[0].body.message as Record<string, unknown>;
    expect(inboxMsg.replyBack).toBe(false);
    expect(inboxMsg.kind).toBe('request');

    // Verify SessionStore received real materialized peer_review metadata
    expect(savedMetadata.size).toBe(1);
    const [matMeta] = [...savedMetadata.values()];
    expect(matMeta.origin).toEqual({ kind: 'desktop', surface: 'peer_review' });
    expect(matMeta.hidden).toBe(true);
    expect(matMeta.permissionMode).toBe('plan');
    expect(matMeta.agentDir).toBe('C:/teams/advisory');
    expect(matMeta.peerReviewRunContext).toMatchObject({
      runId: 'pr-wire-1',
      target: 'r1',
      seatId: 'seat-a',
      attempt: 1,
      fence: 1,
      ballotNonce: 'nonce-seat-a',
      callerWorkspacePath: 'C:/repo/caller',
      captureOnly: false,
    });
  });

  it('persistPeerReviewCardToMainSession writes V2 transcript card & pendingPeerReviewReminderRunId without touching turnSeq', async () => {
    const run = makeSampleRun();
    const observedOps: unknown[] = [];
    let flushed = false;
    const broadcasted: Array<{ event: string; data: unknown }> = [];
    const metadataPatches: Array<Record<string, unknown>> = [];

    const fakeTranscript = {
      writer: {
        projection: { messages: new Map<string, unknown>() },
        observe: (op: unknown) => {
          observedOps.push(op);
        },
        flush: async () => {
          flushed = true;
        },
      },
    };

    await persistPeerReviewCardToMainSession(run, {
      getActiveTranscript: () => fakeTranscript as never,
      activateTranscript: async () => fakeTranscript as never,
      updateMetadata: async (_sid, patch) => {
        metadataPatches.push(patch as Record<string, unknown>);
        return null;
      },
      broadcastOp: (event, data) => {
        broadcasted.push({ event, data });
      },
    });

    expect(observedOps.length).toBe(1);
    expect((observedOps[0] as { kind: string }).kind).toBe('message-create');
    expect(flushed).toBe(true);
    expect(broadcasted.length).toBe(1);
    expect(broadcasted[0].event).toBe('chat:transcript-operation');
    expect(metadataPatches).toEqual([{ pendingPeerReviewReminderRunId: 'pr-wire-1' }]);
    expect('turnSeq' in metadataPatches[0]).toBe(false);
  });

  it('mirrorIfChannelBound makes 0 requests to /api/im/mirror for origin.surface === peer_review', async () => {
    const prevPort = process.env.AGENTEAM_MANAGEMENT_PORT;
    process.env.AGENTEAM_MANAGEMENT_PORT = '19998';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const sessionStore = await import('../SessionStore');
    vi.spyOn(sessionStore, 'getSessionMetadata').mockReturnValue({
      id: 'pr-child-sess-1',
      agentDir: 'C:/teams/advisory',
      title: '评审子会话',
      createdAt: '2026-12-25T13:00:00.000Z',
      lastActiveAt: '2026-12-25T13:00:00.000Z',
      origin: { kind: 'desktop', surface: 'peer_review' },
    });

    try {
      const { mirrorIfChannelBound } = await import('../utils/im-mirror');
      await mirrorIfChannelBound({
        sessionId: 'pr-child-sess-1',
        role: 'assistant',
        text: '这份 R1 评审中间稿绝不能泄漏到 IM',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      if (prevPort === undefined) delete process.env.AGENTEAM_MANAGEMENT_PORT;
      else process.env.AGENTEAM_MANAGEMENT_PORT = prevPort;
    }
  });

  it('handleEmployeeHire defaults forbidDirectCodeWrites=true and read-only permissionMode for advisory-team projects', async () => {
    const homeDir = makeTempDir('agenteam-advisory-hire-home-');
    const teamWs = makeTempDir('agenteam-advisory-hire-ws-');
    let savedMeta: SessionMetadata | undefined;

    const fakeRegistry = {
      config: {
        defaultPermissionMode: 'fullAgency',
      },
      agentProjections: [
        {
          agentId: 'team-advisory-1',
          workspacePath: teamWs,
          project: {
            id: 'proj-adv-1',
            name: '智囊团',
            path: teamWs,
            templateId: 'advisory-team',
          },
          agent: {
            id: 'team-advisory-1',
            name: '智囊团',
            runtime: 'claude-code',
            permissionMode: 'dangerously-skip-permissions',
            runtimeConfig: {
              model: 'claude-sonnet',
            },
          },
        },
      ],
    };

    const result = await handleEmployeeHire(
      {
        teamId: 'team-advisory-1',
        name: '首席架构顾问',
        roleTitle: '架构评审席',
      },
      {
        homeDir,
        callerSessionId: 'caller-sess',
        sourceKind: 'external-cli',
        resolveRegistry: async () => fakeRegistry as never,
        saveMetadata: async (meta) => {
          savedMeta = meta;
        },
      },
    );

    expect(result.success).toBe(true);
    const emp = result.employee as {
      coordinatorGuardrails?: { forbidDirectCodeWrites?: boolean };
      permissionMode?: string;
    };
    expect(emp.coordinatorGuardrails?.forbidDirectCodeWrites).toBe(true);
    expect(emp.permissionMode).toBe('plan');
    expect(savedMeta?.permissionMode).toBe('plan');
  });

  it('prepareUserTurnWithPeerReviewReminder caps leading <system-reminder> at <= 2048 UTF-8 bytes and preserves clean visibleText', async () => {
    const { prepareUserTurnWithPeerReviewReminder } = await import('./session-sync');
    const hugeSummary = '非常长的评审结论总结，包含大量中文字符与技术细节。'.repeat(200);
    const run = makeSampleRun({
      cardPayload: {
        ...makeSampleRun().cardPayload!,
        summaryMarkdown: hugeSummary,
      },
    });
    const prep = prepareUserTurnWithPeerReviewReminder({
      sessionMeta: {
        pendingPeerReviewReminderRunId: run.runId,
      },
      userText: '请按方案 A 开始实现',
      run,
    });
    expect(prep.injected).toBe(true);
    expect(prep.reminderBytes).toBeLessThanOrEqual(2048);
    expect(utf8ByteLength(prep.promptText.split('\n\n请按方案 A 开始实现')[0])).toBeLessThanOrEqual(2048);
    expect(prep.promptText.endsWith('请按方案 A 开始实现')).toBe(true);
  });
});
