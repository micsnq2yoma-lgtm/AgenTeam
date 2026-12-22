import { describe, expect, it } from 'vitest';

import type { Message } from '@/types/chat';
import {
  countVisibleChatTimelineRows,
  isVisibleChatTimelineRow,
  projectOptimisticUserMessages,
  projectVisibleChatTimelineRows,
  shiftFirstItemIndexForVisiblePrepend,
} from '@/utils/chatTimelineRows';

function message(id: string, content: string, role: Message['role'] = 'user'): Message {
  return { id, role, content, timestamp: new Date(0) } as Message;
}

describe('chatTimelineRows', () => {
  it('overlays an admitted user before text arrives without seeding canonical offsets', () => {
    const pending = { ...message('local', 'hello'), metadata: { source: 'desktop' as const, clientRequestId: 'request-1' }, deliveryStatus: 'sending' as const };
    const canonical = { ...message('server', ''), metadata: pending.metadata };
    expect(projectOptimisticUserMessages([], [pending])).toEqual([pending]);
    expect(projectOptimisticUserMessages([canonical], [pending])).toEqual([{ ...canonical, content: 'hello' }]);
    expect(canonical.content).toBe('');
    const complete = { ...canonical, content: 'hello' };
    expect(projectOptimisticUserMessages([complete], [pending])).toEqual([complete]);
  });

  it('does not correlate identical text from history or another source', () => {
    const pending = { ...message('local', 'hello'), metadata: { source: 'desktop' as const, clientRequestId: 'request-1' } };
    const other = { ...message('other', 'hello'), metadata: { source: 'desktop' as const, clientRequestId: 'request-2' } };
    expect(projectOptimisticUserMessages([message('history', 'hello'), other], [pending]).map(row => row.id)).toEqual(['history', 'other', 'local']);
  });

  const completedNotification = message(
    'task-notification-bg-1',
    '<task-notification>{"taskId":"bg-1","status":"completed"}</task-notification>',
  );

  it('projects persisted task state out of the visual timeline', () => {
    const visible = projectVisibleChatTimelineRows([
      message('u1', 'question'),
      completedNotification,
      message('a1', 'answer', 'assistant'),
    ]);

    expect(visible.map(row => row.id)).toEqual(['u1', 'a1']);
    expect(countVisibleChatTimelineRows([completedNotification])).toBe(0);
  });

  it.each(['completed', 'error', 'failed', 'stopped'])(
    'filters a parseable %s task notification',
    (status) => {
      const notification = message(
        `task-notification-${status}`,
        `<task-notification>{"taskId":"bg-${status}","status":"${status}"}</task-notification>`,
      );

      expect(isVisibleChatTimelineRow(notification)).toBe(false);
    },
  );

  it('preserves malformed notices but skips valid payloads hidden by Message even without a task ID prefix', () => {
    const prefixOnly = message('task-notification-user-text', 'ordinary user content');
    const malformedPayload = message(
      'task-notification-malformed',
      '<task-notification>{not-json}</task-notification>',
    );
    const tagOnly = message(
      'ordinary-id',
      '<task-notification>{"taskId":"bg-2","status":"completed"}</task-notification>',
    );

    expect(projectVisibleChatTimelineRows([prefixOnly, malformedPayload, tagOnly])).toEqual([
      prefixOnly,
      malformedPayload,
    ]);
  });

  it('counts only visible rows when a pagination page contains hidden state records', () => {
    const page = [
      message('u1', 'question'),
      completedNotification,
      message('a1', 'answer', 'assistant'),
    ];

    expect(countVisibleChatTimelineRows(page)).toBe(2);
    expect(shiftFirstItemIndexForVisiblePrepend(1_000_000, page)).toBe(999_998);
  });
});
