import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { ToolAttachment } from '../../shared/types/tool-attachment';
import { useAttachmentUrl } from './toolAttachment';

describe('useAttachmentUrl', () => {
  const savedAttachment: ToolAttachment = {
    kind: 'image',
    mimeType: 'image/png',
    refPath: '/api/attachment/tool/session-a/turn-b/chart.png',
    savedPath: '/tmp/chart.png',
  };

  it('resolves persisted attachment URL synchronously on mount and remount without flashing loading state', () => {
    const first = renderHook(() => useAttachmentUrl(savedAttachment, 'session-a'));
    expect(first.result.current).toEqual({
      state: 'ready',
      url: '/api/attachment/tool/session-a/turn-b/chart.png',
    });
    first.unmount();

    // Simulate Virtuoso recycling and remounting the same image row.
    const remount = renderHook(() => useAttachmentUrl(savedAttachment, 'session-a'));
    expect(remount.result.current).toEqual({
      state: 'ready',
      url: '/api/attachment/tool/session-a/turn-b/chart.png',
    });
  });

  it('preserves pending and error states synchronously', () => {
    const pending = renderHook(() =>
      useAttachmentUrl(
        { kind: 'image', mimeType: 'image/png', refPath: '', pendingId: 'p-1' },
        'session-a',
      ),
    );
    expect(pending.result.current).toEqual({ state: 'pending' });

    const mismatch = renderHook(() => useAttachmentUrl(savedAttachment, 'session-other'));
    expect(mismatch.result.current).toEqual({ state: 'error', reason: 'session_mismatch' });
  });
});
