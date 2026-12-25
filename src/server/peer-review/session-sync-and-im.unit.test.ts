import { describe, expect, it, vi } from 'vitest';
import type { PeerReviewRun } from '../../shared/types/peer-review';
import { PEER_REVIEW_REMINDER_MAX_BYTES } from '../../shared/systemReminder';
import {
  formatPeerReviewImSummary,
  parseStrictImPeerReviewDecision,
  peerReviewShortId,
  redactLocalPathsForIm,
  shouldMirrorPeerReviewPhaseToIm,
} from './im-adapter';
import {
  acknowledgePeerReviewReminderAfterTurn,
  appendPeerReviewCardMessage,
  prepareUserTurnWithPeerReviewReminder,
  shouldSuppressPeerReviewTrigger,
} from './session-sync';

function makeWaitForUserRun(runId = 'run-20261225-a1b2c3'): PeerReviewRun {
  const now = Date.now();
  return {
    schemaVersion: 1,
    runId,
    callerSessionId: 'main-sess-1',
    idempotencyKey: 'idem-1',
    roundMode: 'two_round',
    phase: 'wait_for_user',
    revision: 5,
    fence: 1,
    assemblyNonce: 'asm-1',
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
          displayName: 'Gemini 顾问',
          runtime: 'antigravity',
          modelId: 'gemini-4-neon',
          votingEnabled: true,
        },
        ballotNonce: 'bn-a',
        r1: {
          attempt: 1,
          status: 'succeeded',
          progressVersion: 1,
          lastActivityAtMs: now,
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
      lastActivityAtMs: now,
      blindSuspect: false,
      toolAuditHits: [],
    },
    cardPayload: {
      runId,
      revision: 5,
      consensusTier: 'split',
      participatingSeats: ['seat-a', 'seat-b'],
      absentSeats: [],
      dimensions: [
        {
          dimensionId: 'D1',
          voteCounts: { '1A': 1, '1B': 1 },
          agreeCounts: { '1A': 1, '1B': 1 },
          totalBallots: 2,
          unanimous: false,
          tied: true,
        },
        {
          dimensionId: 'D2',
          voteCounts: { '2A': 2 },
          agreeCounts: { '2A': 2 },
          totalBallots: 2,
          unanimous: true,
          tied: false,
          recommendedChoice: '2A',
        },
      ],
      summaryMarkdown:
        '请检查 C:\\Users\\jielu\\secret\\repo\\index.ts 与 /Users/alice/private/app.ts 及 \\\\fileserver\\share\\doc.md 与 file:///D:/work/a.ts。',
      markdownFallback: false,
      draftRefs: [],
    },
    decisionState: { status: 'pending', consumed: false, selections: {} },
    decisionHistory: [],
    outbox: [],
    lateDroppedCount: 0,
    createdAtMs: now,
    updatedAtMs: now,
  };
}

describe('Main-session reminder sync (D6-A) & IM adapter (#48b Matrix 5 & 6)', () => {
  it('writes synthetic card without incrementing turnSeq (D6-A), injects <=2048B reminder once, advances cursor, and suppresses re-trigger on decision turn', async () => {
    const run = makeWaitForUserRun();
    let persistedMeta: {
      turnSeq: number;
      peerReviewCursorMessageId?: string;
      pendingPeerReviewReminderRunId?: string;
    } = { turnSeq: 7 };
    const observed: unknown[] = [];

    await appendPeerReviewCardMessage({
      sessionId: 'main-sess-1',
      run,
      observeMessage: (msg) => {
        observed.push(msg);
      },
      updateMetadata: async (_sid, patch) => {
        // Strictly no turnSeq property in patch
        expect('turnSeq' in patch).toBe(false);
        persistedMeta = { ...persistedMeta, ...patch };
      },
    });

    expect(observed).toHaveLength(1);
    expect(persistedMeta.turnSeq).toBe(7); // D6-A: turnSeq strictly unchanged
    expect(persistedMeta.pendingPeerReviewReminderRunId).toBe(run.runId);

    const firstTurn = prepareUserTurnWithPeerReviewReminder({
      sessionMeta: persistedMeta,
      userText: '为什么 1A 比 1B 好？',
      run,
    });
    expect(firstTurn.injected).toBe(true);
    expect(firstTurn.reminderBytes).toBeLessThanOrEqual(PEER_REVIEW_REMINDER_MAX_BYTES);
    expect(firstTurn.promptText).toContain('<PEER_REVIEW_CONTEXT');
    expect(firstTurn.promptText).toContain('为什么 1A 比 1B 好？');

    const ackOutbox = vi.fn(async () => undefined);
    await acknowledgePeerReviewReminderAfterTurn({
      sessionId: 'main-sess-1',
      cursorKey: firstTurn.cursorKey!,
      runId: run.runId,
      consumedOutboxId: 'ob-1',
      dispatchMessageId: 'msg-1',
      updateMetadata: async (_sid, patch) => {
        persistedMeta = { ...persistedMeta, ...patch };
      },
      ackOutbox,
    });

    expect(ackOutbox).toHaveBeenCalledWith(run.runId, {
      outboxId: 'ob-1',
      dispatchMessageId: 'msg-1',
      markConsumed: true,
    });

    // Subsequent turn must NOT re-inject the same reminder
    const secondTurn = prepareUserTurnWithPeerReviewReminder({
      sessionMeta: persistedMeta,
      userText: '继续下一项',
      run,
    });
    expect(secondTurn.injected).toBe(false);
    expect(secondTurn.promptText).toBe('继续下一项');

    expect(shouldSuppressPeerReviewTrigger({ isPeerReviewDecisionTurn: true })).toBe(true);
    expect(shouldSuppressPeerReviewTrigger({ isPeerReviewDecisionTurn: false })).toBe(false);
  });

  it('keeps intermediate phases silent on IM and strictly redacts Windows/UNC/file:///POSIX paths in terminal summary', () => {
    expect(shouldMirrorPeerReviewPhaseToIm('pending')).toBe(false);
    expect(shouldMirrorPeerReviewPhaseToIm('round1_running')).toBe(false);
    expect(shouldMirrorPeerReviewPhaseToIm('round2_running')).toBe(false);
    expect(shouldMirrorPeerReviewPhaseToIm('synthesizing')).toBe(false);
    expect(shouldMirrorPeerReviewPhaseToIm('wait_for_user')).toBe(true);

    const run = makeWaitForUserRun();
    const summary = formatPeerReviewImSummary(run);
    expect(summary).toContain(`#${peerReviewShortId(run.runId)}`);
    expect(summary).not.toContain('C:\\Users\\jielu');
    expect(summary).not.toContain('/Users/alice');
    expect(summary).not.toContain('\\\\fileserver\\share');
    expect(summary).not.toContain('file:///D:/work');

    const redacted = redactLocalPathsForIm(
      'check ~/.agenteam/sessions-v2/a.jsonl and /home/bob/code.ts and D:/proj/x.rs',
    );
    expect(redacted).not.toContain('.agenteam');
    expect(redacted).not.toContain('/home/bob');
    expect(redacted).not.toContain('D:/proj');
  });

  it('parses strict IM decision commands with multi-run disambiguation, missing-dimension check, and 0% false positives on chat', () => {
    const run1 = makeWaitForUserRun('run-111111');
    const run2 = makeWaitForUserRun('run-222222');

    // Ordinary chat NEVER triggers decision
    expect(parseStrictImPeerReviewDecision('1A 看起来不错，先聊聊细节', [run1])).toEqual({
      kind: 'not_a_decision',
    });
    expect(parseStrictImPeerReviewDecision('帮我看看 2B 的代码', [run1])).toEqual({
      kind: 'not_a_decision',
    });

    // Multi-run without shortId -> disambiguation prompt
    const disamb = parseStrictImPeerReviewDecision('拍板 1A', [run1, run2]);
    expect(disamb.kind).toBe('needs_disambiguation');

    // Valid single-run command with note
    const parsed1 = parseStrictImPeerReviewDecision('拍板 1A 2A 备注：先做底座', [run1]);
    expect(parsed1).toEqual({
      kind: 'parsed',
      runId: 'run-111111',
      selections: { D1: '1A', D2: '2A' },
      customNote: '先做底座',
    });

    // Valid multi-run command with explicit #shortId
    const parsed2 = parseStrictImPeerReviewDecision(
      `/decide #${peerReviewShortId(run2.runId)} 1B`,
      [run1, run2],
    );
    expect(parsed2).toEqual({
      kind: 'parsed',
      runId: 'run-222222',
      selections: { D1: '1B' },
      customNote: undefined,
    });

    // Missing required tied dimension D1 -> explicit prompt instead of guessing
    const missing = parseStrictImPeerReviewDecision('拍板 2A', [run1]);
    expect(missing.kind).toBe('missing_dimensions');
    if (missing.kind === 'missing_dimensions') {
      expect(missing.missingDimensions).toEqual(['D1']);
    }
  });
});
