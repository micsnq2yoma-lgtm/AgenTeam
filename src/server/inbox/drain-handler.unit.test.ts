import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { handleInboxDrain, queuedWorkAttachmentsToImages, type InboxInjector } from './drain-handler';
import { InboxEventCoalescer } from './coalesce';
import type { PendingInboxMessage } from './types';
import { parseLeadingSystemReminder, parseSessionSendRequestDisplay } from '../../shared/systemReminder';

describe('handleInboxDrain scenario routing', () => {
  it.each([
    ['Atmer@Example-Mac.local', true],
    ['Atmer & Review@Win "Desk"', false],
    ['Local Session', true],
  ])('preserves request source label %s through admission and display', async (fromLabel, replyBack) => {
    const injector = vi.fn<InboxInjector>(async () => ({ queued: false }));
    expect(await handleInboxDrain([{
      messageId: 'msg-network-request', fromSessionId: 'source-session', fromLabel,
      toSessionId: 'target-session', text: 'Please review the change.', replyBack, kind: 'request',
    }], injector)).toMatchObject({ accepted: true });
    expect(injector.mock.calls[0][2]).toMatchObject({ independentTurn: true, queueId: 'msg-network-request' });
    const prompt = injector.mock.calls[0][0];
    expect(parseSessionSendRequestDisplay(parseLeadingSystemReminder(prompt))).toEqual({
      payload: 'Please review the change.', sourceLabel: fromLabel,
    });
    expect(injector.mock.calls[0][1]?.fromLabel).toBe(replyBack ? fromLabel : undefined);
  });

  it('rejects queued Space issue deliveries without starting an Agent', async () => {
    const seen: Parameters<InboxInjector>[] = [];
    const injector: InboxInjector = async (...args) => {
      seen.push(args);
      return { queued: false };
    };
    const message: PendingInboxMessage = {
      messageId: 'msg-space',
      fromSessionId: 'agenteam-space',
      fromLabel: 'AgenTeam Space',
      toSessionId: 'session-space',
      text: '<system-reminder>\n<agenteam-space-issue>\nSpace issue delivery\n</agenteam-space-issue>\n</system-reminder>\nVisible Space issue',
      replyBack: false,
      kind: 'event',
      sessionEvent: {
        version: 2,
        type: 'space.issue_delivery',
        eventId: 'msg-space',
        sourceSessionId: 'agenteam-space',
        sourceLabel: 'AgenTeam Space',
        targetSessionId: 'session-space',
        createdAt: '2026-06-30T00:00:00.000Z',
        deliveryId: 'delivery-1',
        deliveryKind: 'subscription',
        deliveryReason: 'issue_update',
        spaceId: 'space-1',
        registeredAgentId: 'agent-1',
        sourceIssueUpdateId: 'update-1',
        fromNotificationVersionExclusive: 0,
        toNotificationVersionInclusive: 1,
        protocolVersion: 2,
        instructionRevision: 3,
        issueId: 'issue-1',
        issueTitle: 'Issue',
        issueState: 'todo',
        notificationVersion: 1,
      },
    };

    const result = await handleInboxDrain([message], injector);

    expect(result).toMatchObject({ accepted: false, reason: expect.stringContaining('SPACE_DELIVERY_RETIRED') });
    expect(seen).toHaveLength(0);
  });

  it('keeps ordinary inbox requests on the default scenario path', async () => {
    const seen: Parameters<InboxInjector>[] = [];
    const injector: InboxInjector = async (...args) => {
      seen.push(args);
      return { queued: false };
    };

    const result = await handleInboxDrain([{
      messageId: 'msg-request',
      fromSessionId: 'session-a',
      fromLabel: 'A',
      toSessionId: 'session-b',
      text: 'Please check this',
      replyBack: true,
      kind: 'request',
    }], injector);

    expect(result.accepted).toBe(true);
    expect(seen[0][2]?.allowLazySessionMaterialization).toBe(false);
  });

  it('rejects a Space delivery without exact Registered Agent identity before injection', async () => {
    const injector = vi.fn<InboxInjector>(async () => ({ queued: false }));
    const malformed = {
      messageId: 'msg-malformed-space',
      fromSessionId: 'agenteam-space',
      fromLabel: 'AgenTeam Space',
      toSessionId: 'session-space',
      text: '<system-reminder>delivery</system-reminder>',
      replyBack: false,
      kind: 'event',
      sessionEvent: {
        version: 2,
        type: 'space.issue_delivery',
        eventId: 'msg-malformed-space',
        createdAt: '2026-07-18T00:00:00.000Z',
        spaceId: '',
        registeredAgentId: 'agent-1',
        deliveryId: 'delivery-1',
        issueId: 'issue-1',
        issueTitle: 'Issue',
        issueState: 'todo',
      },
    } satisfies PendingInboxMessage;

    const result = await handleInboxDrain([malformed], injector);

    expect(result).toMatchObject({ accepted: false });
    expect(result.reason).toContain('SPACE_DELIVERY_RETIRED');
    expect(injector).not.toHaveBeenCalled();
  });
});

describe('handleInboxDrain queued message attachments', () => {
  const attachments = [{
    id: 'att-1',
    name: 'diagram.png',
    mimeType: 'image/png',
    sizeBytes: 2048,
    relativePath: 'attachments/diagram.png',
    isImage: true,
  }, {
    id: 'att-2',
    name: 'notes.pdf',
    mimeType: 'application/pdf',
    relativePath: 'attachments/notes.pdf',
    isImage: false,
  }];

  it('forwards restored queued attachments to the injector options', async () => {
    const injector = vi.fn<InboxInjector>(async () => ({ queued: false }));
    const result = await handleInboxDrain([{
      messageId: 'queued-event-1',
      fromSessionId: 'sess-a',
      fromLabel: '',
      toSessionId: 'sess-b',
      text: '',
      replyBack: false,
      kind: 'request',
      attachments,
      sessionEvent: {
        version: 1,
        type: 'queued.message',
        eventId: 'queued-event-1',
        createdAt: '2026-12-14T00:00:00.000Z',
        targetSessionId: 'sess-b',
        reason: 'queued_after_restart',
      },
    }], injector);

    expect(result).toEqual({ accepted: true });
    expect(injector).toHaveBeenCalledTimes(1);
    expect(injector.mock.calls[0][0]).toBe('');
    expect(injector.mock.calls[0][2]?.attachments).toEqual(attachments);
  });

  it('forwards the original durable queue id for pre-admission recovery cleanup', async () => {
    const injector = vi.fn<InboxInjector>(async () => ({ queued: true }));
    const result = await handleInboxDrain([{
      messageId: 'recovered-event-2',
      fromSessionId: 'sess-a',
      fromLabel: '',
      toSessionId: 'sess-b',
      text: 'original request',
      replyBack: false,
      kind: 'request',
      attachments,
      sessionEvent: {
        version: 1,
        type: 'queued.message',
        eventId: 'recovered-event-2',
        createdAt: '2026-12-14T00:00:00.000Z',
        targetSessionId: 'sess-b',
        reason: 'queued_after_restart',
        queueId: 'original-queue-7',
      },
    }], injector);

    expect(result).toEqual({ accepted: true });
    expect(injector).toHaveBeenCalledTimes(1);
    expect(injector.mock.calls[0][0]).toBe('original request');
    expect(injector.mock.calls[0][2]).toMatchObject({
      queueId: 'recovered-event-2',
      queuedMessageRecoveryQueueId: 'original-queue-7',
      attachments,
      independentTurn: true,
    });
  });

  it('restores image attachment refs and skips non-image or pathless attachments', () => {
    expect(queuedWorkAttachmentsToImages([
      ...attachments,
      { id: 'att-3', name: 'inline.png', mimeType: 'image/png', isImage: true },
      { id: 'att-4', name: 'plain', mimeType: undefined, relativePath: 'attachments/plain', isImage: true },
    ])).toEqual([
      {
        kind: 'attachment_ref',
        id: 'att-1',
        name: 'diagram.png',
        mimeType: 'image/png',
        relativePath: 'attachments/diagram.png',
        sizeBytes: 2048,
      },
    ]);
    expect(queuedWorkAttachmentsToImages(undefined)).toBeUndefined();
  });
});

describe('handleInboxDrain passive event coalescing', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function resultMessage(id: string, from: string, text: string): PendingInboxMessage {
    return {
      messageId: id,
      fromSessionId: from,
      fromLabel: from,
      toSessionId: 'parent-session',
      text,
      replyBack: false,
      kind: 'reply',
    };
  }

  it('retains only the first authorized queue ID and isolates the receipt turn', async () => {
    const coalescer = new InboxEventCoalescer({ quietMs: 500 });
    const inject = vi.fn<InboxInjector>(async () => ({ queued: true }));
    const send = (id: string) => handleInboxDrain(
      [{ ...resultMessage(id, 'child', 'result'), matterReceipt: true }], inject, { coalescer });
    const first = send('first');
    const second = send('second');
    await coalescer.flushAll();
    await expect(first).resolves.toEqual({ accepted: true });
    await expect(second).resolves.toEqual({ accepted: true, mergedReceipt: true });
    expect(inject.mock.calls[0][2]).toMatchObject({ queueId: 'first', independentTurn: true });
  });

  it('merges concurrent send.result replies into one aggregated turn', async () => {
    vi.useFakeTimers();
    const coalescer = new InboxEventCoalescer({ quietMs: 25, maxWaitMs: 200, maxBatchSize: 10 });
    const injector = vi.fn<InboxInjector>(async () => ({ queued: true }));

    const first = handleInboxDrain(
      [resultMessage('result-a', 'child-a', 'A finished')],
      injector,
      { coalescer },
    );
    const second = handleInboxDrain(
      [resultMessage('result-b', 'child-b', 'B finished')],
      injector,
      { coalescer },
    );

    await vi.advanceTimersByTimeAsync(30);

    await expect(first).resolves.toEqual({ accepted: true });
    await expect(second).resolves.toEqual({ accepted: true });
    expect(injector).toHaveBeenCalledTimes(1);

    const [prompt, meta, options] = injector.mock.calls[0];
    expect(prompt.match(/<agenteam-session-event/g)).toHaveLength(2);
    expect(prompt.match(/<system-reminder>/g)).toHaveLength(1);
    expect(prompt).toContain('event_id="result-a"');
    expect(prompt).toContain('event_id="result-b"');
    expect(prompt).toContain('source_session_id="child-a"');
    expect(prompt).toContain('source_session_id="child-b"');
    expect(prompt).toContain('status="ok"');
    expect(meta).toBeUndefined();
    expect(options?.channelHandoff).toBeUndefined();
  });

  it('flushes buffered passive events before a direct request for the same session', async () => {
    vi.useFakeTimers();
    const coalescer = new InboxEventCoalescer({ quietMs: 500, maxWaitMs: 1000, maxBatchSize: 10 });
    const injector = vi.fn<InboxInjector>(async () => ({ queued: false }));

    const passive = handleInboxDrain(
      [resultMessage('result-a', 'child-a', 'A finished')],
      injector,
      { coalescer },
    );
    const direct = handleInboxDrain([{
      messageId: 'request-1',
      fromSessionId: 'caller',
      fromLabel: 'Caller',
      toSessionId: 'parent-session',
      text: 'Please act on this now.',
      replyBack: true,
      kind: 'request',
    }], injector, { coalescer });

    await vi.advanceTimersByTimeAsync(0);

    await expect(passive).resolves.toEqual({ accepted: true });
    await expect(direct).resolves.toEqual({ accepted: true });
    expect(injector).toHaveBeenCalledTimes(2);

    const [passivePrompt] = injector.mock.calls[0];
    const [requestPrompt, requestMeta] = injector.mock.calls[1];
    expect(passivePrompt).toContain('event_id="result-a"');
    expect(requestPrompt).toContain('Please act on this now.');
    expect(requestMeta?.fromSessionId).toBe('caller');
  });

  it('acknowledges every message only after the aggregate injection succeeds', async () => {
    vi.useFakeTimers();
    const coalescer = new InboxEventCoalescer({ quietMs: 20, maxWaitMs: 200, maxBatchSize: 10 });
    const injector = vi.fn<InboxInjector>(async () => ({ queued: false, error: 'Queue full (max 10)' }));

    const first = handleInboxDrain([resultMessage('a', 'child-a', 'A')], injector, { coalescer });
    const second = handleInboxDrain([resultMessage('b', 'child-b', 'B')], injector, { coalescer });
    await vi.advanceTimersByTimeAsync(30);

    await expect(first).resolves.toMatchObject({ accepted: false, reason: expect.stringContaining('Queue full') });
    await expect(second).resolves.toMatchObject({ accepted: false, reason: expect.stringContaining('Queue full') });
  });

  it('keeps task results on their own admission path', async () => {
    vi.useFakeTimers();
    const coalescer = new InboxEventCoalescer({ quietMs: 20, maxWaitMs: 200, maxBatchSize: 10 });
    const injector = vi.fn<InboxInjector>(async () => ({ queued: false }));
    const taskResult: PendingInboxMessage = {
      messageId: 'attempt-1',
      fromSessionId: undefined,
      fromLabel: 'Task',
      toSessionId: 'parent-session',
      text: 'task output',
      replyBack: false,
      kind: 'event',
      sessionEvent: {
        version: 1,
        type: 'task.result',
        eventId: 'event-1',
        createdAt: '2026-12-09T00:00:00.000Z',
        taskId: 'task-1',
        deliveryId: 'delivery-1',
        attemptId: 'attempt-1',
        targetSessionId: 'parent-session',
        title: 'Task',
        payload: 'task output',
        statusOnly: false,
        sameSession: false,
      },
    };

    await expect(handleInboxDrain([taskResult], injector, { coalescer }))
      .resolves.toEqual({ accepted: true });
    expect(injector).toHaveBeenCalledTimes(1);
    expect(injector.mock.calls[0][2]?.taskNotification?.taskId).toBe('task-1');
  });
});

it('deduplicates across drain instances and refuses payload drift', async () => {
  const root = mkdtempSync(join(tmpdir(), 'drain-guard-'));
  vi.stubEnv('AGENTEAM_DATA_DIR', root);
  try {
    const msg: PendingInboxMessage = { messageId: 'stable', fromSessionId: 'source', fromLabel: 'source',
      toSessionId: 'target', text: 'work', replyBack: true, kind: 'request' };
    const inject = vi.fn<InboxInjector>(async () => ({ queued: false }));
    const first = handleInboxDrain([msg], inject, { coalescer: null });
    const concurrent = handleInboxDrain([msg], inject, { coalescer: null });
    expect(await concurrent).toMatchObject({ accepted: false, reason: expect.stringContaining('admission_unconfirmed') });
    expect(await first).toMatchObject({ accepted: true });
    vi.resetModules();
    const { handleInboxDrain: restart } = await import('./drain-handler');
    expect(await restart([msg], inject)).toMatchObject({ accepted: true });
    expect(inject).toHaveBeenCalledTimes(1);
    expect(await restart([{ ...msg, text: 'other' }], inject)).toMatchObject({ accepted: false, reason: expect.stringContaining('MESSAGE_ID_CONFLICT') });
    expect(inject).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
