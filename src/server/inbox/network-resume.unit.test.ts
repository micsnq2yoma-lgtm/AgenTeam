import { describe, expect, it, vi } from 'vitest';

import {
  NETWORK_RESUME_TAG,
  NETWORK_RESUME_VISIBLE_MESSAGE,
  parseLeadingSystemReminder,
} from '../../shared/systemReminder';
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
