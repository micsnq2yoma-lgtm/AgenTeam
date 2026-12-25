import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PeerReviewRun } from '../../shared/types/peer-review';
import type { DesktopMessageRequest } from '../session-engine/types';
import { utf8ByteLength } from '../../shared/systemReminder';

const capturedDesktopRequests: DesktopMessageRequest[] = [];
const metadataUpdates: Array<{ sessionId: string; patch: Record<string, unknown> }> = [];
const ackedOutboxes: Array<{ runId: string; body: Record<string, unknown> }> = [];

const mockRun: PeerReviewRun = {
  schemaVersion: 1,
  runId: 'pr-sel-1',
  callerSessionId: 'main-sess-sel',
  idempotencyKey: 'idem-sel-1',
  roundMode: 'one_round',
  phase: 'wait_for_user',
  fence: 1,
  revision: 4,
  assemblyNonce: 'asm-sel-1',
  createdAtMs: 1700000000000,
  updatedAtMs: 1700000060000,
  policy: {
    inactivityTimeoutMs: 180_000,
    round1HardTimeoutMs: 1_800_000,
    round2HardTimeoutMs: 1_800_000,
    synthesisHardTimeoutMs: 900_000,
    waitingUserActionPolicy: 'auto_deny_continue',
  },
  seats: [],
  synthesis: {
    attempt: 1,
    status: 'succeeded',
    progressVersion: 1,
    lastActivityAtMs: 1700000000000,
    blindSuspect: false,
    toolAuditHits: [],
  },
  cardPayload: {
    runId: 'pr-sel-1',
    revision: 4,
    consensusTier: 'unanimous',
    participatingSeats: ['顾问 A', '顾问 B'],
    absentSeats: [],
    summaryMarkdown: '两位顾问均同意采用方案 A，先落地持久化再接前端。',
    markdownFallback: false,
    draftRefs: [],
    dimensions: [
      {
        dimensionId: 'D1',
        voteCounts: { '1A': 2 },
        agreeCounts: { '1A': 2 },
        totalBallots: 2,
        recommendedChoice: '1A',
        unanimous: true,
        tied: false,
      },
    ],
  },
  decisionState: {
    status: 'decided',
    consumed: false,
    selections: { D1: '1A' },
  },
  decisionHistory: [],
  outbox: [],
  lateDroppedCount: 0,
};

vi.mock('../session-engine/builtin-adapter', () => ({
  createBuiltinSessionEngine: () => ({
    kind: 'builtin',
    sendDesktopMessage: vi.fn(async (req: DesktopMessageRequest) => {
      capturedDesktopRequests.push(req);
      return { success: true, queueId: 'q-msg-1' };
    }),
    enqueueImMessage: vi.fn(async () => ({ success: true })),
    enqueueInboxMessage: vi.fn(async () => ({ queued: true })),
    respondPermission: vi.fn(async () => true),
    respondAskUserQuestion: vi.fn(async () => true),
    respondPlanApproval: vi.fn(async () => true),
  }),
}));

vi.mock('../runtimes/external-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtimes/external-session')>();
  return {
    ...actual,
    shouldUseExternalRuntime: () => false,
  };
});

vi.mock('../SessionStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../SessionStore')>();
  return {
    ...actual,
    getSessionMetadata: vi.fn((sid: string) =>
      sid === 'main-sess-sel'
        ? {
            id: 'main-sess-sel',
            agentDir: 'C:/repo/app',
            title: '主会话',
            createdAt: '2026-12-25T13:00:00.000Z',
            lastActiveAt: '2026-12-25T13:00:00.000Z',
            pendingPeerReviewReminderRunId: 'pr-sel-1',
          }
        : null,
    ),
    updateSessionMetadata: vi.fn(async (sid: string, patch: Record<string, unknown>) => {
      metadataUpdates.push({ sessionId: sid, patch });
      return null;
    }),
  };
});

vi.mock('./rust-client', () => ({
  createManagementPeerReviewClient: () => ({
    getRun: vi.fn(async () => mockRun),
    ackOutbox: vi.fn(async (runId: string, body: Record<string, unknown>) => {
      ackedOutboxes.push({ runId, body });
      return mockRun;
    }),
  }),
}));

describe('selector.ts sendDesktopMessage peer-review <system-reminder> wiring', () => {
  beforeEach(() => {
    capturedDesktopRequests.length = 0;
    metadataUpdates.length = 0;
    ackedOutboxes.length = 0;
  });

  it('injects <= 2048 B leading <system-reminder>, preserves clean visibleText, advances cursor, and acks outbox', async () => {
    const { getSessionEngine } = await import('../session-engine/selector');
    const engine = getSessionEngine();

    const result = await engine.sendDesktopMessage({
      sessionId: 'main-sess-sel',
      workspacePath: 'C:/repo/app',
      scenario: { type: 'desktop' },
      text: '按拍板结果继续开发',
      isPeerReviewDecisionTurn: true,
      peerReviewOutboxRef: { runId: 'pr-sel-1', outboxId: 'outbox-42' },
    });

    expect(result.success).toBe(true);
    expect(capturedDesktopRequests.length).toBe(1);
    const sent = capturedDesktopRequests[0];

    // 1. Model text has leading <system-reminder><PEER_REVIEW_CONTEXT> capped <= 2048 B
    expect(sent.text).toContain('<system-reminder>');
    expect(sent.text).toContain('<PEER_REVIEW_CONTEXT');
    expect(sent.text).toContain('pr-sel-1');
    expect(sent.text.endsWith('按拍板结果继续开发')).toBe(true);
    const reminderPrefix = sent.text.slice(0, sent.text.indexOf('</system-reminder>') + '</system-reminder>'.length);
    expect(utf8ByteLength(reminderPrefix)).toBeLessThanOrEqual(2048);

    // 2. UI bubble visibleText stays completely clean (unpolluted by hidden reminder)
    expect(sent.desktopQuery?.visibleText).toBe('按拍板结果继续开发');

    // 3. Cursor advanced & pendingPeerReviewReminderRunId cleared (and turnSeq untouched)
    expect(metadataUpdates).toEqual([
      {
        sessionId: 'main-sess-sel',
        patch: {
          peerReviewCursorMessageId: 'peer-review:pr-sel-1:rev-4',
          pendingPeerReviewReminderRunId: undefined,
        },
      },
    ]);

    // 4. Outbox marked consumed
    expect(ackedOutboxes).toEqual([
      {
        runId: 'pr-sel-1',
        body: {
          outboxId: 'outbox-42',
          dispatchMessageId: 'q-msg-1',
          markConsumed: true,
        },
      },
    ]);
  });
});
