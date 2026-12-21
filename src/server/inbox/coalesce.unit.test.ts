import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  InboxEventCoalescer,
  isCoalescableInboxMessage,
  mergeCoalescedPrompts,
  resolveInboxCoalesceOptions,
  type CoalescedInboxAdmission,
} from './coalesce';
import { handleInboxDrain } from './drain-handler';
import policy from '../../shared/wake-policy.v1.json';
import type { PendingInboxMessage } from './types';

type InjectMock = (prompt: string) => Promise<{ queued: boolean; error?: string }>;

function makeMessage(overrides: Partial<PendingInboxMessage> = {}): PendingInboxMessage {
  return {
    messageId: 'msg-1',
    fromSessionId: 'child-1',
    fromLabel: 'Child',
    toSessionId: 'parent-1',
    text: 'result text',
    replyBack: false,
    kind: 'reply',
    ...overrides,
  };
}

function makeAdmission(
  message: PendingInboxMessage,
  prompt: string,
  inject: CoalescedInboxAdmission['inject'],
): CoalescedInboxAdmission {
  return { message, prompt, inject };
}

describe('isCoalescableInboxMessage', () => {
  it('accepts passive child results and watch notifications', () => {
    expect(isCoalescableInboxMessage(makeMessage({ kind: 'reply' }))).toBe(true);
    expect(isCoalescableInboxMessage(makeMessage({
      kind: 'event',
      sessionEvent: { version: 1, type: 'watch.completed', eventId: 'e', createdAt: '', watchId: 'w', sourceSessionId: 's', targetSessionId: 'parent-1', targetStateAtRegistration: 'idle', latestResult: 'done' },
    }))).toBe(true);
  });

  it('rejects requests and events with their own admission semantics', () => {
    expect(isCoalescableInboxMessage(makeMessage({ kind: 'request' }))).toBe(false);
    expect(isCoalescableInboxMessage(makeMessage({
      kind: 'event',
      sessionEvent: { version: 1, type: 'task.result', eventId: 'e', createdAt: '', taskId: 't', deliveryId: 'd', attemptId: 'a', targetSessionId: 'x', title: 'Task', payload: 'p', statusOnly: false, sameSession: false },
    }))).toBe(false);
    expect(isCoalescableInboxMessage(makeMessage({
      kind: 'event',
      sessionEvent: { version: 1, type: 'task.comment', eventId: 'e', createdAt: '', taskId: 't', taskName: 'Task', taskMdPath: '/tmp/t.md', commentId: 'c', targetSessionId: 'x' },
    }))).toBe(false);
  });

  it('rejects replies that expect a reply-back or a network return', () => {
    expect(isCoalescableInboxMessage(makeMessage({ replyBack: true }))).toBe(false);
    expect(isCoalescableInboxMessage(makeMessage({
      networkReturn: { opId: 'op-1', returnRouteId: 'route-1' },
    }))).toBe(false);
  });
});

describe('InboxEventCoalescer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    { kind: 'request' as const },
    { replyBack: true },
    { networkReturn: { opId: 'op', returnRouteId: 'route' } },
    { attachments: [{ id: 'img', name: 'image', relativePath: 'a' }] },
    ...['send.request', 'queued.message', 'network.resume', 'task.result', 'task.comment']
      .map(type => ({ sessionEvent: { type, targetSessionId: 'parent-1' } as PendingInboxMessage['sessionEvent'] })),
    { sessionEvent: { type: 'send.result', targetSessionId: 'other' } as PendingInboxMessage['sessionEvent'] },
  ])('delivers protected input separately even with a reply envelope %j', async (fields) => {
    const c = new InboxEventCoalescer();
    const inject = vi.fn<InjectMock>(async () => ({ queued: true }));
    const first = c.admit(makeAdmission(makeMessage(), 'old', inject));
    const direct = c.admit(makeAdmission(makeMessage(fields), 'direct', inject));
    expect(c.pendingCount()).toBe(0);
    await Promise.all([first, direct]);
    expect(inject.mock.calls).toEqual([['old'], ['direct']]);
  });

  it.each(['hasInboxMeta', 'hasDispatchGuard', 'hasDedicatedDisplay', 'hasChannelHandoff'])(
    'honors host flag %s for passive events', async (flag) => {
      const c = new InboxEventCoalescer();
      const result = c.admit(makeAdmission(makeMessage(), 'A', async () => ({ queued: false })), { [flag]: true });
      expect(c.pendingCount()).toBe(0);
      await expect(result).resolves.toEqual({ accepted: true });
    });

  it('serializes concurrent direct drains behind a detached injection only for its target', async () => {
    const coalescer = new InboxEventCoalescer();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const calls: string[] = [];
    const send = (id: string, target = 'parent-1') => handleInboxDrain([
      makeMessage({ messageId: id, kind: id === 'a' ? 'reply' : 'request', toSessionId: target }),
    ], async () => {
      calls.push(id);
      if (id === 'a') await gate;
      return { queued: true };
    }, { coalescer });
    const a = send('a');
    const b = send('b');
    await vi.advanceTimersByTimeAsync(0);
    expect(coalescer.pendingCount()).toBe(0);
    const next = send('c');
    await send('other', 'parent-2');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['a', 'other']);
    release();
    await Promise.all([a, b, next]);
    expect(calls).toEqual(['a', 'other', 'b', 'c']);
  });

  it.each([true, false])('caps oversized windows from first arrival (busy=%s)', async busy => {
    const opts = resolveInboxCoalesceOptions({
      AGENTEAM_INBOX_COALESCE_MAX_WAIT_MS: '60000', AGENTEAM_INBOX_COALESCE_BUSY_MAX_WAIT_MS: '60000',
      AGENTEAM_INBOX_COALESCE_QUIET_MS: '60000', AGENTEAM_INBOX_COALESCE_BUSY_QUIET_MS: '60000',
    });
    const c = new InboxEventCoalescer(opts);
    const inject = vi.fn<InjectMock>(async () => ({ queued: true }));
    void c.admit(makeAdmission(makeMessage(), 'A', inject), { busy });
    await vi.advanceTimersByTimeAsync(14999);
    void c.admit(makeAdmission(makeMessage(), 'B', inject), { busy });
    expect(inject).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(inject.mock.calls).toEqual([['A\n\nB']]);
  });

  it.each([true, false])('does not open or extend a window with insufficient budget (pending=%s)', async pending => {
    const coalescer = new InboxEventCoalescer();
    const inject = vi.fn<InjectMock>(async () => ({ queued: true }));
    if (pending) void handleInboxDrain([makeMessage()], inject, { coalescer });
    const late = handleInboxDrain([makeMessage({ timestampMs: Date.now() - 29000 })], inject, { coalescer });
    expect(coalescer.pendingCount()).toBe(0);
    await late;
    expect(inject).toHaveBeenCalledTimes(pending ? 2 : 1);
  });

  it('includes item 20 immediately even with a larger override', async () => {
    const c = new InboxEventCoalescer({ maxBatchSize: 100 });
    const inject = vi.fn<InjectMock>(async () => ({ queued: true }));
    const ids = Array.from({ length: policy.inbox.maxBatch }, (_, i) => String(i));
    const results = ids.map(id => c.admit(makeAdmission(makeMessage({ messageId: id }), id, inject)));
    expect(c.pendingCount()).toBe(0);
    expect(await Promise.all(results)).toEqual(ids.map(() => ({ accepted: true })));
    expect(inject.mock.calls).toEqual([[ids.join('\n\n')]]);
  });

  it('reserves injection time even when the quiet period alone would fit', async () => {
    const c = new InboxEventCoalescer();
    const result = c.admit(makeAdmission(makeMessage(), 'A', async () => ({ queued: false })),
      { deadline: performance.now() + policy.inbox.idle.maxWaitMs + 100 });
    expect(c.pendingCount()).toBe(0);
    await expect(result).resolves.toEqual({ accepted: true });
  });

  it('merges a burst into one injection while preserving every event block', async () => {
    const coalescer = new InboxEventCoalescer({ quietMs: 50, maxWaitMs: 500, maxBatchSize: 10 });
    const inject = vi.fn<InjectMock>(async () => ({ queued: true }));
    const first = coalescer.admit(makeAdmission(
      makeMessage({ messageId: 'r-1' }),
      '<event id="r-1"/>',
      inject,
    ));
    const second = coalescer.admit(makeAdmission(
      makeMessage({ messageId: 'r-2' }),
      '<event id="r-2"/>',
      inject,
    ));

    expect(coalescer.pendingCount('parent-1')).toBe(2);
    await vi.advanceTimersByTimeAsync(60);

    expect(inject).toHaveBeenCalledTimes(1);
    expect(inject).toHaveBeenCalledWith('<event id="r-1"/>\n\n<event id="r-2"/>');
    await expect(first).resolves.toEqual({ accepted: true });
    await expect(second).resolves.toEqual({ accepted: true });
    expect(coalescer.pendingCount()).toBe(0);
  });

  it('keeps an unverified event out of a receipt-authorized turn', async () => {
    const coalescer = new InboxEventCoalescer({ quietMs: 50 });
    const inject = vi.fn<InjectMock>(async () => ({ queued: false }));
    const trusted = { ...makeMessage({ messageId: 'a' }), matterReceipt: true };
    const first = coalescer.admit(makeAdmission(trusted, 'A', inject));
    const second = coalescer.admit(makeAdmission(makeMessage({ messageId: 'b' }), 'B', inject));
    await coalescer.flushAll();
    await Promise.all([first, second]);
    expect(inject.mock.calls.map(([prompt]) => prompt)).toEqual(['A', 'B']);
  });

  it('flushes at maxWait under a steady trickle', async () => {
    const coalescer = new InboxEventCoalescer({ quietMs: 100, maxWaitMs: 250, maxBatchSize: 10 });
    const inject = vi.fn<InjectMock>(async () => ({ queued: false }));

    for (let i = 0; i < 4; i += 1) {
      void coalescer.admit(makeAdmission(makeMessage({ messageId: `r-${i}` }), `e${i}`, inject));
      await vi.advanceTimersByTimeAsync(80);
    }
    // 320ms elapsed > maxWait 250ms, so the first batch already flushed.
    expect(inject.mock.calls.length).toBeGreaterThanOrEqual(1);
    await vi.advanceTimersByTimeAsync(50);
    const merged = inject.mock.calls.map(([prompt]) => prompt).join('\n\n');
    for (let i = 0; i < 4; i += 1) expect(merged).toContain(`e${i}`);
  });

  it('flushes immediately at the batch cap', async () => {
    const coalescer = new InboxEventCoalescer({ quietMs: 1000, maxWaitMs: 5000, maxBatchSize: 2 });
    const inject = vi.fn<InjectMock>(async () => ({ queued: false }));
    const first = coalescer.admit(makeAdmission(makeMessage({ messageId: 'a' }), 'A', inject));
    const second = coalescer.admit(makeAdmission(makeMessage({ messageId: 'b' }), 'B', inject));

    await vi.advanceTimersByTimeAsync(0);
    expect(inject).toHaveBeenCalledTimes(1);
    await expect(first).resolves.toEqual({ accepted: true });
    await expect(second).resolves.toEqual({ accepted: true });
  });

  it('rejects every batched event when the aggregate injection fails', async () => {
    const coalescer = new InboxEventCoalescer({ quietMs: 20, maxWaitMs: 200, maxBatchSize: 10 });
    const inject = vi.fn<InjectMock>(async () => ({ queued: false, error: 'Queue full (max 10)' }));
    const first = coalescer.admit(makeAdmission(makeMessage({ messageId: 'a' }), 'A', inject));
    const second = coalescer.admit(makeAdmission(makeMessage({ messageId: 'b' }), 'B', inject));

    await vi.advanceTimersByTimeAsync(30);

    await expect(first).resolves.toEqual({ accepted: false, reason: 'Queue full (max 10)' });
    await expect(second).resolves.toEqual({ accepted: false, reason: 'Queue full (max 10)' });
  });

  it('widens the collection window while the target is busy', async () => {
    const coalescer = new InboxEventCoalescer({
      quietMs: 20,
      maxWaitMs: 100,
      busyQuietMs: 200,
      busyMaxWaitMs: 1000,
      maxBatchSize: 10,
    });
    const inject = vi.fn<InjectMock>(async () => ({ queued: true }));
    const first = coalescer.admit(
      makeAdmission(makeMessage({ messageId: 'a' }), 'A', inject),
      { busy: true },
    );
    await vi.advanceTimersByTimeAsync(150);
    expect(inject).not.toHaveBeenCalled();
    const second = coalescer.admit(
      makeAdmission(makeMessage({ messageId: 'b' }), 'B', inject),
      { busy: true },
    );

    await vi.advanceTimersByTimeAsync(210);

    expect(inject).toHaveBeenCalledTimes(1);
    expect(inject).toHaveBeenCalledWith('A\n\nB');
    await expect(first).resolves.toEqual({ accepted: true });
    await expect(second).resolves.toEqual({ accepted: true });
  });

  it('keeps different target sessions in separate batches', async () => {
    const coalescer = new InboxEventCoalescer({ quietMs: 30, maxWaitMs: 300, maxBatchSize: 10 });
    const inject = vi.fn<InjectMock>(async () => ({ queued: false }));
    const a = coalescer.admit(makeAdmission(makeMessage({ messageId: 'a', toSessionId: 'p-1' }), 'A', inject));
    const b = coalescer.admit(makeAdmission(makeMessage({ messageId: 'b', toSessionId: 'p-2' }), 'B', inject));

    await vi.advanceTimersByTimeAsync(40);

    expect(inject).toHaveBeenCalledTimes(2);
    await expect(a).resolves.toEqual({ accepted: true });
    await expect(b).resolves.toEqual({ accepted: true });
  });

  it('can be disabled by a zero quiet window', () => {
    const options = resolveInboxCoalesceOptions({});
    expect(new InboxEventCoalescer({ ...options, quietMs: 0 }).enabled).toBe(false);
  });
});

describe('resolveInboxCoalesceOptions', () => {
  it('reads env overrides and falls back safely', () => {
    expect(resolveInboxCoalesceOptions({
      AGENTEAM_INBOX_COALESCE_QUIET_MS: '120',
      AGENTEAM_INBOX_COALESCE_MAX_WAIT_MS: '800',
      AGENTEAM_INBOX_COALESCE_MAX_BATCH: '7',
    })).toEqual({
      quietMs: 120,
      maxWaitMs: 800,
      busyQuietMs: 1000,
      busyMaxWaitMs: 5000,
      maxBatchSize: 7,
    });
    expect(resolveInboxCoalesceOptions({
      AGENTEAM_INBOX_COALESCE_QUIET_MS: 'nope',
      AGENTEAM_INBOX_COALESCE_MAX_BATCH: '0',
    })).toMatchObject({ quietMs: 250, maxBatchSize: 1 });
  });
});

describe('mergeCoalescedPrompts', () => {
  it('keeps every block and separates them with a blank line', () => {
    expect(mergeCoalescedPrompts(['A', 'B'])).toBe('A\n\nB');
    expect(mergeCoalescedPrompts([])).toBe('');
    expect(mergeCoalescedPrompts(['only'])).toBe('only');
  });

  it('folds per-event reminders into one envelope so display stripping stays shallow', () => {
    expect(mergeCoalescedPrompts([
      '<system-reminder>\n<agenteam-session-event id="1"/>\n</system-reminder>',
      '<system-reminder>\n<agenteam-session-event id="2"/>\n</system-reminder>',
    ])).toBe(
      '<system-reminder>\n<agenteam-session-event id="1"/>\n\n<agenteam-session-event id="2"/>\n</system-reminder>',
    );
  });
});
