import { expect, it } from 'vitest';
import type { MatterRecord } from '../../../shared/types/matter';
import { buildInbox, requestKey, type Block } from './waitingInbox';

const ask: Block = { sessionId: 's', generation: 1, turnId: 't', requestId: 'a', kind: 'ask-user-question' };
const permission: Block = { ...ask, kind: 'permission' };
const matter = {
  id: 'm',
  status: 'needs_me',
  confidenceTier: 'confirmed',
  decisions: [
    {
      decisionId: 'e3-a',
      sourceSessionId: 's',
      sourceGeneration: 1,
      sourceTurnId: 't',
      requestId: 'a',
      kind: 'runtime_question',
      status: 'pending',
    },
    { decisionId: 'b', kind: 'business_choice', status: 'confirming' },
  ],
  waitingOn: [
    { kind: 'agent', reason: 'reply' },
    { kind: 'time', reason: 'deadline' },
  ],
} as MatterRecord;

it('deduplicates exact requests only and counts each matter and remaining session once', () => {
  const result = buildInbox([matter], [ask, permission, permission, { ...ask, generation: 2 }], new Map(), 0);
  expect(result.active).toHaveLength(4);
  expect(result.alertCount).toBe(2);
  expect(result.other).toHaveLength(1);
});
it('counts only host-preflighted acceptance and invalidates a prior decision snooze', () => {
  const review = {
    ...matter,
    decisions: [],
    status: 'in_progress' as const,
    requireHumanAcceptance: true,
    awaitingAcceptance: true,
  };
  expect(buildInbox([review], [], new Map(), 0).alertCount).toBe(1);
  expect(buildInbox([{ ...review, snoozedUntilMs: 10 }], [], new Map(), 1).later).toHaveLength(1);
  expect(
    buildInbox([{ ...review, awaitingAcceptance: false } as MatterRecord], [], new Map(), 1).alertCount,
  ).toBe(0);
});
it('withholds both votes only before the deadline and never counts other waits', () => {
  const delayed = { ...matter, snoozedUntilMs: 10 };
  const until = new Map([[requestKey(permission), 10]]);
  expect(buildInbox([delayed], [permission], until, 9)).toMatchObject({
    alertCount: 0,
    active: [],
    later: expect.any(Array),
  });
  expect(buildInbox([delayed], [permission], until, 9).later).toHaveLength(3);
  expect(buildInbox([delayed], [permission], until, 10).alertCount).toBe(2);
  expect(buildInbox([{ ...matter, decisions: [], status: 'in_progress' }], [], until, 10).alertCount).toBe(0);
});

it('absorbs deferred requests before filtering without delaying another decision', () => {
  const single = { ...matter, decisions: matter.decisions.slice(0, 1) };
  const delays = new Map([[requestKey(ask), 10]]);
  const result = buildInbox([single, { ...single, id: 'other' }], [ask], delays, 1);
  expect(result.active).toHaveLength(0);
  expect(result.later).toHaveLength(1);
  expect(result.alertCount).toBe(0);
  expect(buildInbox([matter], [ask], delays, 1).alertCount).toBe(1);
  expect(
    buildInbox(
      [
        { ...matter, confidenceTier: 'candidate' },
        { ...matter, decisions: [] },
      ],
      [],
      new Map(),
      0,
    ).alertCount,
  ).toBe(0);
});

it('counts only confirmed decisions alongside running, finished and blocked candidates', () => {
  const candidates = [{pendingDelegations:1}, {hostGoalActive:false}, {hostBlocked:true}].map((flags,i) =>
    ({...matter, ...flags, id:String(i), confidenceTier:'candidate'} as MatterRecord));
  expect(buildInbox(candidates, [], new Map(), 0).alertCount).toBe(0);
  expect(buildInbox([...candidates,matter], [], new Map(), 0).alertCount).toBe(1);
});
