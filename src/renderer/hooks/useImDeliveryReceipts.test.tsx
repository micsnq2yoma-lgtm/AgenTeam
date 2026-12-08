import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn();
let isTauriMock = true;
let liveHandler: ((event: { payload: ImDeliveryReceipt }) => void) | null = null;

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('@/utils/browserMock', () => ({
  isTauriEnvironment: () => isTauriMock,
}));

vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: vi.fn(
    async (_event: string, handler: (event: { payload: ImDeliveryReceipt }) => void, signal: AbortSignal) => {
      liveHandler = handler;
      signal.addEventListener('abort', () => {
        if (liveHandler === handler) {
          liveHandler = null;
        }
      });
      return {
        isRegistered: () => !signal.aborted,
        unlisten: () => {
          if (liveHandler === handler) liveHandler = null;
        },
      };
    },
  ),
}));

import {
  IM_DELIVERY_STALE_SENDING_MS,
  __resetImDeliveryReceiptsStoreForTest,
  normalizeImPlatformKey,
  useImDeliveryReceipts,
  type ImDeliveryReceipt,
} from './useImDeliveryReceipts';

function makeReceipt(overrides: Partial<ImDeliveryReceipt> = {}): ImDeliveryReceipt {
  return {
    sessionId: 'sess-1',
    messageId: 'msg-1',
    channelId: 'ch-wx',
    platform: 'openclaw:openclaw-weixin',
    channelName: '微信',
    status: 'sent',
    updatedAt: '2026-12-07T06:00:00.000Z',
    canRetry: false,
    ...overrides,
  };
}

describe('useImDeliveryReceipts', () => {
  beforeEach(() => {
    __resetImDeliveryReceiptsStoreForTest();
    invokeMock.mockReset();
    isTauriMock = true;
    liveHandler = null;
  });

  afterEach(() => {
    __resetImDeliveryReceiptsStoreForTest();
  });

  it('hydrates persisted receipts and updates incrementally on live Tauri events', async () => {
    const persisted = makeReceipt({ messageId: 'msg-persisted', status: 'sent' });
    invokeMock.mockResolvedValueOnce([persisted]);

    const { result } = renderHook(() => useImDeliveryReceipts('sess-1'));

    await waitFor(() => {
      expect(result.current.receiptsByMessageId.get('msg-persisted')).toEqual([persisted]);
    });
    expect(invokeMock).toHaveBeenCalledWith('cmd_get_im_delivery_receipts', {
      sessionId: 'sess-1',
    });

    const persistedArrayRef = result.current.receiptsByMessageId.get('msg-persisted');

    // Live event for another message updates only that message while keeping
    // unrelated message arrays referentially stable for React.memo rows.
    const liveSending = makeReceipt({
      messageId: 'msg-live',
      status: 'sending',
      updatedAt: '2026-12-07T06:01:00.000Z',
    });
    act(() => {
      liveHandler?.({ payload: liveSending });
    });

    expect(result.current.receiptsByMessageId.get('msg-live')).toEqual([liveSending]);
    expect(result.current.receiptsByMessageId.get('msg-persisted')).toBe(persistedArrayRef);

    const liveFailed = makeReceipt({
      messageId: 'msg-live',
      status: 'failed',
      error: '网络超时',
      canRetry: true,
      updatedAt: '2026-12-07T06:01:05.000Z',
    });
    act(() => {
      liveHandler?.({ payload: liveFailed });
    });
    expect(result.current.receiptsByMessageId.get('msg-live')).toEqual([liveFailed]);
  });

  it('invokes cmd_retry_im_delivery and applies the returned receipt', async () => {
    invokeMock.mockResolvedValueOnce([
      makeReceipt({
        messageId: 'msg-retry',
        status: 'failed',
        error: '渠道离线',
        canRetry: true,
      }),
    ]);

    const { result } = renderHook(() => useImDeliveryReceipts('sess-1'));
    await waitFor(() => {
      expect(result.current.receiptsByMessageId.get('msg-retry')?.[0]?.status).toBe('failed');
    });

    const retriedSent = makeReceipt({
      messageId: 'msg-retry',
      status: 'sent',
      updatedAt: '2026-12-07T06:05:00.000Z',
      canRetry: false,
    });
    invokeMock.mockResolvedValueOnce(retriedSent);

    await act(async () => {
      await result.current.retryDelivery('msg-retry', 'ch-wx');
    });

    expect(invokeMock).toHaveBeenCalledWith('cmd_retry_im_delivery', {
      sessionId: 'sess-1',
      messageId: 'msg-retry',
      channelId: 'ch-wx',
    });
    expect(result.current.receiptsByMessageId.get('msg-retry')).toEqual([retriedSent]);
  });

  it('stays completely idle outside Tauri environments', () => {
    isTauriMock = false;
    const { result } = renderHook(() => useImDeliveryReceipts('sess-1'));
    expect(result.current.receiptsByMessageId.size).toBe(0);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('accepts terminal hydration over a same-timestamp sending receipt and refreshes on session revisit', async () => {
    const ts = new Date().toISOString();
    invokeMock.mockResolvedValueOnce([]);

    const { result, rerender } = renderHook(
      ({ sessionId }) => useImDeliveryReceipts(sessionId),
      { initialProps: { sessionId: 'sess-revisit' as string | null } },
    );

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledTimes(1);
    });

    // Live sending arrives; terminal event is missed while switched away.
    act(() => {
      liveHandler?.({
        payload: makeReceipt({
          sessionId: 'sess-revisit',
          messageId: 'msg-1',
          status: 'sending',
          updatedAt: ts,
        }),
      });
    });
    expect(result.current.receiptsByMessageId.get('msg-1')?.[0]?.status).toBe('sending');

    // Switch to another session and back: backend returns terminal `sent` with the exact same timestamp.
    invokeMock.mockResolvedValueOnce([]);
    rerender({ sessionId: 'sess-other' });
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('cmd_get_im_delivery_receipts', {
        sessionId: 'sess-other',
      });
    });

    invokeMock.mockResolvedValueOnce([
      makeReceipt({
        sessionId: 'sess-revisit',
        messageId: 'msg-1',
        status: 'sent',
        updatedAt: ts,
      }),
    ]);
    rerender({ sessionId: 'sess-revisit' });

    await waitFor(() => {
      expect(result.current.receiptsByMessageId.get('msg-1')?.[0]?.status).toBe('sent');
    });
  });

  it('auto-reconciles stale sending receipts after timeout even if no terminal event arrives', async () => {
    vi.useFakeTimers();
    try {
      const staleTime = new Date(Date.now() - IM_DELIVERY_STALE_SENDING_MS - 1_000).toISOString();
      invokeMock.mockResolvedValueOnce([
        makeReceipt({
          sessionId: 'sess-stale',
          messageId: 'msg-stuck',
          status: 'sending',
          updatedAt: staleTime,
        }),
      ]);
      invokeMock.mockResolvedValueOnce([]);

      const { result } = renderHook(() => useImDeliveryReceipts('sess-stale'));
      await act(async () => {
        await Promise.resolve();
      });
      expect(result.current.receiptsByMessageId.get('msg-stuck')?.[0]?.status).toBe('sending');

      await act(async () => {
        vi.advanceTimersByTime(100);
        await Promise.resolve();
      });

      expect(result.current.receiptsByMessageId.get('msg-stuck')?.[0]?.status).toBe('failed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('normalizes wecom, weixin, feishu, lark, dingtalk, telegram, qqbot, and discord keys', () => {
    expect(normalizeImPlatformKey('openclaw:wecom-openclaw-plugin')).toBe('wecom');
    expect(normalizeImPlatformKey('work-wechat')).toBe('wecom');
    expect(normalizeImPlatformKey('openclaw:openclaw-weixin')).toBe('weixin');
    expect(normalizeImPlatformKey('openclaw:openclaw-lark')).toBe('lark');
    expect(normalizeImPlatformKey('feishu')).toBe('feishu');
    expect(normalizeImPlatformKey('dingtalk')).toBe('dingtalk');
    expect(normalizeImPlatformKey('telegram')).toBe('telegram');
    expect(normalizeImPlatformKey('openclaw:qqbot')).toBe('qqbot');
    expect(normalizeImPlatformKey('discord')).toBe('discord');
  });
});
