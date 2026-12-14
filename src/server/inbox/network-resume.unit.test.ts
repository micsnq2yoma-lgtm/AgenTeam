import { describe, expect, it, vi } from 'vitest';

import {
  NETWORK_RESUME_TAG,
  NETWORK_RESUME_VISIBLE_MESSAGE,
  parseLeadingSystemReminder,
} from '../../shared/systemReminder';
import { InboxEventCoalescer } from './coalesce';
import { handleInboxDrain, type InboxInjector } from './drain-handler';
import type { PendingInboxMessage } from './types';

// Mirrors `network_resume::resume_event_message` in Rust.
function resumeMessage(overrides: Partial<PendingInboxMessage> = {}): PendingInboxMessage {
  return {
    messageId: 'event-1',
    fromLabel: 'AgenTeam',
    sourceKind: 'internal-session',
    toSessionId: 'desk',
    text: '',
    replyBack: false,
    timestampMs: 1,
    kind: 'event',
    sessionEvent: {
      version: 1,
      type: 'network.resume',
      eventId: 'event-1',
      createdAt: '2026-12-04T00:00:00Z',
      targetSessionId: 'desk',
      reason: 'restricted_mode_restart',
    },
    ...overrides,
  } as PendingInboxMessage;
}

describe('network.resume Inbox event', () => {
  it('continues the turn with a hidden instruction and one visible line', async () => {
    const injector = vi.fn<InboxInjector>(async () => ({ queued: false }));
    const result = await handleInboxDrain([resumeMessage()], injector);
    expect(result.accepted).toBe(true);
    const [prompt, meta] = injector.mock.calls[0]!;
    expect(meta).toBeUndefined();
    const parsed = parseLeadingSystemReminder(prompt);
    expect(parsed.kind).toBe(NETWORK_RESUME_TAG);
    expect(parsed.body).toContain('so no step with side effects runs twice');
    expect(parsed.visibleText).toBe(NETWORK_RESUME_VISIBLE_MESSAGE);
  });

  it.each([
    ['a reply-back request', { replyBack: true }],
    ['another target', { toSessionId: 'other' }],
    ['a non-event kind', { kind: 'request' as const }],
  ])('rejects %s', async (_, overrides) => {
    const injector = vi.fn<InboxInjector>(async () => ({ queued: false }));
    const result = await handleInboxDrain([resumeMessage(overrides)], injector);
    expect(result.accepted).toBe(false);
    expect(injector).not.toHaveBeenCalled();
  });
});

function queuedMessage(overrides: Partial<PendingInboxMessage> = {}): PendingInboxMessage {
  return {
    messageId: 'queued-1',
    fromLabel: 'AgenTeam',
    sourceKind: 'internal-session',
    toSessionId: 'desk',
    text: 'Original queued user text <verbatim>',
    replyBack: false,
    timestampMs: 1,
    kind: 'request',
    sessionEvent: {
      version: 1,
      type: 'queued.message',
      eventId: 'queued-1',
      createdAt: '2026-12-14T00:00:00Z',
      targetSessionId: 'desk',
      reason: 'restricted_mode_restart',
    },
    ...overrides,
  } as PendingInboxMessage;
}

describe('queued.message Inbox event', () => {
  it('replays the persisted raw user text with queue identity and no synthetic wrapper', async () => {
    const injector = vi.fn<InboxInjector>(async () => ({ queued: false }));
    const result = await handleInboxDrain([queuedMessage()], injector);
    expect(result.accepted).toBe(true);
    expect(injector).toHaveBeenCalledTimes(1);
    const [prompt, meta, options] = injector.mock.calls[0]!;
    expect(meta).toBeUndefined();
    expect(prompt).toBe('Original queued user text <verbatim>');
    expect(options?.queueId).toBe('queued-1');
  });

  it.each([
    ['a reply-back request', { replyBack: true }],
    ['a non-request kind', { kind: 'event' as const }],
    ['another target', { toSessionId: 'other' }],
    ['a mismatched message/event id', { messageId: 'queued-other' }],
    ['a networkReturn marker', { networkReturn: { requestEventId: 'r', watchId: 'w', targetSessionId: 'desk' } }],
  ])('rejects %s', async (_, overrides) => {
    const injector = vi.fn<InboxInjector>(async () => ({ queued: false }));
    const result = await handleInboxDrain([queuedMessage(overrides as Partial<PendingInboxMessage>)], injector);
    expect(result.accepted).toBe(false);
    expect(injector).not.toHaveBeenCalled();
  });

  it('rejects a sessionEvent target mismatch', async () => {
    const base = queuedMessage();
    const injector = vi.fn<InboxInjector>(async () => ({ queued: false }));
    const result = await handleInboxDrain([queuedMessage({
      sessionEvent: { ...(base.sessionEvent as unknown as Record<string, unknown>), targetSessionId: 'other' } as never,
    })], injector);
    expect(result.accepted).toBe(false);
    expect(injector).not.toHaveBeenCalled();
  });

  it('never coalesces queued.message payloads into a synthetic aggregate turn', async () => {
    const coalescer = new InboxEventCoalescer({ quietMs: 50, maxWaitMs: 100 });
    const injector = vi.fn<InboxInjector>(async () => ({ queued: false }));
    const first = queuedMessage({
      messageId: 'queued-a',
      text: 'first queued prompt',
      sessionEvent: {
        ...(queuedMessage().sessionEvent as unknown as Record<string, unknown>),
        eventId: 'queued-a',
      } as never,
    });
    const second = queuedMessage({
      messageId: 'queued-b',
      text: 'second queued prompt',
      sessionEvent: {
        ...(queuedMessage().sessionEvent as unknown as Record<string, unknown>),
        eventId: 'queued-b',
      } as never,
    });
    const results = await Promise.all([
      handleInboxDrain([first], injector, { coalescer }),
      handleInboxDrain([second], injector, { coalescer }),
    ]);
    expect(results.every(result => result.accepted)).toBe(true);
    expect(injector).toHaveBeenCalledTimes(2);
    expect(injector.mock.calls.map(call => call[0])).toEqual(['first queued prompt', 'second queued prompt']);
    expect(injector.mock.calls.map(call => call[2]?.queueId)).toEqual(['queued-a', 'queued-b']);
  });
});
