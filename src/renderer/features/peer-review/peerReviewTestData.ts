import type {
  PeerReviewCardPayload,
  PeerReviewRun,
  PeerReviewSeatAttemptState,
  PeerReviewSeatState,
} from '../../../shared/types/peer-review';

export function attempt(
  patch: Partial<PeerReviewSeatAttemptState> = {},
): PeerReviewSeatAttemptState {
  return {
    attempt: 1,
    status: 'succeeded',
    progressVersion: 1,
    lastActivityAtMs: 1,
    blindSuspect: false,
    toolAuditHits: [],
    ...patch,
  };
}

export function seat(
  id: string,
  name: string,
  patch: Partial<PeerReviewSeatState> = {},
): PeerReviewSeatState {
  return {
    spec: { seatId: id, employeeId: id, displayName: name, runtime: 'builtin', votingEnabled: true },
    ballotNonce: 'n',
    r1: attempt(),
    r2: attempt(),
    ballots: [],
    ...patch,
  };
}

export function cardPayload(patch: Partial<PeerReviewCardPayload> = {}): PeerReviewCardPayload {
  return {
    runId: 'run-1',
    revision: 7,
    consensusTier: 'split',
    participatingSeats: ['gpt', 'gemini'],
    absentSeats: [],
    dimensions: [
      {
        dimensionId: 'D1',
        voteCounts: { A: 1, B: 1 },
        agreeCounts: { A: 1, B: 0 },
        totalBallots: 2,
        unanimous: false,
        tied: false,
        recommendedChoice: 'A',
      },
    ],
    summaryMarkdown: '综合结论正文',
    markdownFallback: false,
    structuredData: {
      consensusPoints: ['保留单一权威'],
      disagreements: [
        {
          dimensionId: 'D1',
          title: '存储方案',
          options: [
            { id: '1A', label: '文件存储' },
            { id: '1B', label: '数据库' },
          ],
        },
      ],
    },
    draftRefs: [
      {
        seatId: 'gpt',
        round: 'r1',
        draftPath: 'peer-reviews/artifacts/fixture/r1-gpt-a1.md',
        sha256: 'x',
        bytes: 9,
      },
    ],
    ...patch,
  };
}

export function reviewRun(patch: Partial<PeerReviewRun> = {}): PeerReviewRun {
  return {
    schemaVersion: 1,
    runId: 'run-1',
    callerSessionId: 'session-1',
    idempotencyKey: 'k',
    teamId: 'team-1',
    roundMode: 'two_round',
    phase: 'wait_for_user',
    revision: 7,
    fence: 1,
    assemblyNonce: 'a',
    policy: {
      inactivityTimeoutMs: 1,
      round1HardTimeoutMs: 1,
      round2HardTimeoutMs: 1,
      synthesisHardTimeoutMs: 1,
      waitingUserActionPolicy: 'auto_deny_continue',
    },
    seats: [
      seat('gpt', 'GPT 顾问', {
        ballots: [
          { seatId: 'gpt', dimensionId: 'D1', choice: 'A', stance: 'agree', rationale: '迁移成本低' },
        ],
      }),
      seat('gemini', 'Gemini 顾问', {
        ballots: [
          { seatId: 'gemini', dimensionId: 'D1', choice: 'B', stance: 'agree', rationale: '查询更快' },
        ],
      }),
    ],
    synthesis: attempt(),
    cardPayload: cardPayload(),
    decisionState: { status: 'pending', consumed: false, selections: {} },
    decisionHistory: [],
    outbox: [],
    lateDroppedCount: 0,
    createdAtMs: 1,
    updatedAtMs: 1,
    ...patch,
  };
}
