import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import ImDeliveryReceiptBadge from './ImDeliveryReceiptBadge';
import type { ImDeliveryReceipt } from '@/hooks/useImDeliveryReceipts';

function makeReceipt(overrides: Partial<ImDeliveryReceipt> = {}): ImDeliveryReceipt {
  return {
    sessionId: 'sess-1',
    messageId: 'msg-1',
    channelId: 'ch-wx',
    platform: 'openclaw:openclaw-weixin',
    channelName: '微信工作号',
    status: 'sent',
    updatedAt: new Date(2026, 11, 7, 14, 32, 0).toISOString(),
    canRetry: false,
    ...overrides,
  };
}

describe('ImDeliveryReceiptBadge', () => {
  it('renders nothing when there are no IM delivery receipts', () => {
    const { container } = render(<ImDeliveryReceiptBadge receipts={[]} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders a spinning loader with localized tooltip while sending', () => {
    const { container } = render(
      <ImDeliveryReceiptBadge receipts={[makeReceipt({ status: 'sending' })]} />,
    );
    expect(container.querySelector('[data-im-delivery-status="sending"]')).toBeInTheDocument();
    expect(screen.getByRole('status', { name: '正在发送至 微信工作号…' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '重试发送' })).not.toBeInTheDocument();
  });

  it('renders a check icon with channel and local HH:mm time when sent', () => {
    const { container } = render(<ImDeliveryReceiptBadge receipts={[makeReceipt()]} />);
    expect(container.querySelector('[data-im-delivery-status="sent"]')).toBeInTheDocument();
    expect(
      screen.getByRole('status', { name: '已发送至 微信工作号 · 14:32' }),
    ).toBeInTheDocument();
  });

  it('renders failure reason and triggers retry for failed retryable receipts', async () => {
    const onRetry = vi.fn().mockResolvedValue(undefined);
    const { container } = render(
      <ImDeliveryReceiptBadge
        receipts={[
          makeReceipt({
            channelName: undefined,
            platform: 'openclaw:openclaw-weixin',
            status: 'failed',
            error: '网络超时',
            canRetry: true,
          }),
        ]}
        onRetry={onRetry}
      />,
    );

    expect(container.querySelector('[data-im-delivery-status="failed"]')).toBeInTheDocument();
    expect(
      screen.getByRole('status', { name: '发送至 微信 失败：网络超时' }),
    ).toBeInTheDocument();

    const retryBtn = screen.getByRole('button', { name: '重试发送' });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(onRetry).toHaveBeenCalledWith('ch-wx');
    });
  });

  it('hides retry button when a failed receipt cannot be retried', () => {
    render(
      <ImDeliveryReceiptBadge
        receipts={[
          makeReceipt({
            status: 'failed',
            error: '发送失败',
            canRetry: false,
          }),
        ]}
        onRetry={vi.fn()}
      />,
    );

    expect(screen.queryByRole('button', { name: '重试发送' })).not.toBeInTheDocument();
  });

  it('aggregates multiple channels with failed status taking precedence and retries only failed channels', async () => {
    const onRetry = vi.fn().mockResolvedValue(undefined);
    const { container } = render(
      <ImDeliveryReceiptBadge
        receipts={[
          makeReceipt({ channelId: 'ch-wx', channelName: '微信', status: 'sent' }),
          makeReceipt({
            channelId: 'ch-fs',
            platform: 'feishu',
            channelName: undefined,
            status: 'failed',
            error: '渠道离线',
            canRetry: true,
          }),
        ]}
        onRetry={onRetry}
      />,
    );

    expect(container.querySelector('[data-im-delivery-status="failed"]')).toBeInTheDocument();
    expect(
      screen.getByRole('status', { name: '已发送至 微信 · 14:32 · 发送至 飞书 失败：渠道离线' }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '重试发送' }));
    await waitFor(() => {
      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(onRetry).toHaveBeenCalledWith('ch-fs');
    });
  });
});
