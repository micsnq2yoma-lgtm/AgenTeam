import { describe, expect, it } from 'vitest';
import type { Message } from '@/types/chat';
import { projectOptimisticUserMessages } from './chatTimelineRows';
import {
  shouldClearRestoredDraftAfterResend,
  shouldRestoreFailedDraftToComposer,
} from './dispatchFailedRecovery';

describe('dispatchFailedRecovery', () => {
  it('restores failed draft only when composer text and images are both empty', () => {
    expect(shouldRestoreFailedDraftToComposer('', 0)).toBe(true);
    expect(shouldRestoreFailedDraftToComposer('   \n\t ', 0)).toBe(true);
    expect(shouldRestoreFailedDraftToComposer('用户已经开始打新字', 0)).toBe(false);
    expect(shouldRestoreFailedDraftToComposer('', 1)).toBe(false);
  });

  it('clears auto-restored draft after resend only when composer still holds that exact restored draft', () => {
    const marker = {
      failedMessageId: 'msg-failed-1',
      text: '帮我查一下日志',
      imageCount: 1,
    };

    expect(
      shouldClearRestoredDraftAfterResend(marker, 'msg-failed-1', '帮我查一下日志', 1),
    ).toBe(true);
    // Different failed bubble id -> do not touch composer.
    expect(
      shouldClearRestoredDraftAfterResend(marker, 'msg-failed-2', '帮我查一下日志', 1),
    ).toBe(false);
    // User edited the restored text -> preserve user's new draft.
    expect(
      shouldClearRestoredDraftAfterResend(marker, 'msg-failed-1', '帮我查一下日志（补充）', 1),
    ).toBe(false);
    // User changed attached images -> preserve user's new draft.
    expect(
      shouldClearRestoredDraftAfterResend(marker, 'msg-failed-1', '帮我查一下日志', 2),
    ).toBe(false);
    expect(
      shouldClearRestoredDraftAfterResend(null, 'msg-failed-1', '帮我查一下日志', 1),
    ).toBe(false);
  });

  it('gives preserved failed status precedence over a matching clientRequestId history replay row', () => {
    const historyRow: Message = {
      id: 'srv-msg-1',
      role: 'user',
      content: '原始提问',
      timestamp: new Date('2026-12-13T00:00:00Z'),
      metadata: { source: 'desktop', clientRequestId: 'req-1' },
    };
    const failedPendingRow: Message = {
      ...historyRow,
      deliveryStatus: 'failed',
      deliveryUnconfirmed: false,
    };

    const projected = projectOptimisticUserMessages([historyRow], [failedPendingRow]);
    expect(projected).toHaveLength(1);
    expect(projected[0]?.deliveryStatus).toBe('failed');
    expect(projected[0]?.deliveryUnconfirmed).toBe(false);
  });
});
