import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';

import ImDeliveryReceiptBadge from './ImDeliveryReceiptBadge';
import {
  IM_DELIVERY_STALE_SENDING_MS,
  type ImDeliveryReceipt,
} from '@/hooks/useImDeliveryReceipts';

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
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('renders nothing when there are no IM delivery receipts', () => {
    const { container } = render(<ImDeliveryReceiptBadge receipts={[]} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders a spinning loader with platform + bot name tooltip while actively sending', () => {
    const { container } = render(
      <ImDeliveryReceiptBadge
        receipts={[
          makeReceipt({
            channelName: '项目负责人',
            status: 'sending',
            updatedAt: new Date().toISOString(),
          }),
        ]}
      />,
    );
    expect(container.querySelector('[data-im-delivery-status="sending"]')).toBeInTheDocument();
    expect(container.querySelector('[data-im-platform-icon="weixin"]')).toBeInTheDocument();
    expect(
      screen.getByRole('status', { name: '正在发送至 微信（项目负责人）…' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '重试发送' })).not.toBeInTheDocument();
  });

  it('reconciles stale sending receipts into failed instead of spinning forever', () => {
    const staleUpdatedAt = new Date(Date.now() - IM_DELIVERY_STALE_SENDING_MS - 30_000).toISOString();
    const { container } = render(
      <ImDeliveryReceiptBadge
        receipts={[
          makeReceipt({
            channelName: '项目负责人',
            status: 'sending',
            updatedAt: staleUpdatedAt,
          }),
        ]}
      />,
    );

    expect(container.querySelector('[data-im-delivery-status="failed"]')).toBeInTheDocument();
    expect(
      screen.getByRole('status', { name: '发送至 微信（项目负责人） 失败：发送超时' }),
    ).toBeInTheDocument();
  });

  it('renders official platform icon with platform + bot name and local HH:mm time when sent', () => {
    const { container } = render(<ImDeliveryReceiptBadge receipts={[makeReceipt()]} />);
    expect(container.querySelector('[data-im-delivery-status="sent"]')).toBeInTheDocument();
    const icon = container.querySelector<HTMLImageElement>('[data-im-platform-icon="weixin"]');
    expect(icon).toBeInTheDocument();
    expect(icon?.getAttribute('src')).toBeTruthy();
    expect(
      screen.getByRole('status', { name: '已发送至 微信（微信工作号） · 14:32' }),
    ).toBeInTheDocument();
  });

  it('deduplicates platform label when bot name matches platform name', () => {
    render(
      <ImDeliveryReceiptBadge
        receipts={[makeReceipt({ channelName: '微信', status: 'sent' })]}
      />,
    );
    expect(
      screen.getByRole('status', { name: '已发送至 微信 · 14:32' }),
    ).toBeInTheDocument();
  });

  it('renders official icons and disambiguated labels across weixin, wecom, feishu, dingtalk, telegram, and qqbot', () => {
    const cases: Array<{ platform: string; key: string; channelName: string; expected: string }> = [
      { platform: 'openclaw:openclaw-weixin', key: 'weixin', channelName: '项目负责人', expected: '微信（项目负责人）' },
      { platform: 'openclaw:wecom-openclaw-plugin', key: 'wecom', channelName: 'EENT 团队负责人', expected: '企业微信（EENT 团队负责人）' },
      { platform: 'openclaw:openclaw-lark', key: 'lark', channelName: '研发助手', expected: '飞书（研发助手）' },
      { platform: 'dingtalk', key: 'dingtalk', channelName: '值班机器人', expected: '钉钉（值班机器人）' },
      { platform: 'telegram', key: 'telegram', channelName: 'Telegram', expected: 'Telegram' },
      { platform: 'openclaw:qqbot', key: 'qqbot', channelName: '小助手', expected: 'QQ（小助手）' },
    ];

    for (const item of cases) {
      const { container, unmount } = render(
        <ImDeliveryReceiptBadge
          receipts={[
            makeReceipt({
              channelId: `ch-${item.key}`,
              platform: item.platform,
              channelName: item.channelName,
              status: 'sent',
            }),
          ]}
        />,
      );
      const icon = container.querySelector<HTMLImageElement>(`[data-im-platform-icon="${item.key}"]`);
      expect(icon).toBeInTheDocument();
      expect(icon?.getAttribute('src')).toBeTruthy();
      expect(
        screen.getByRole('status', { name: `已发送至 ${item.expected} · 14:32` }),
      ).toBeInTheDocument();
      unmount();
    }
  });

  it('formats disambiguated platform + bot name in en-US locale', async () => {
    await i18n.changeLanguage('en-US');
    render(
      <ImDeliveryReceiptBadge
        receipts={[
          makeReceipt({
            platform: 'openclaw:wecom',
            channelName: 'Project Lead',
            status: 'sent',
          }),
        ]}
      />,
    );
    expect(
      screen.getByRole('status', { name: 'Sent to WeCom (Project Lead) · 14:32' }),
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
    expect(container.querySelector('[data-im-platform-icon="weixin"]')).toBeInTheDocument();
    expect(container.querySelector('[data-im-platform-icon="feishu"]')).toBeInTheDocument();
    expect(
      screen.getByRole('status', { name: '已发送至 微信 · 14:32 · 发送至 飞书 失败：渠道离线' }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '重试发送' }));
    await waitFor(() => {
      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(onRetry).toHaveBeenCalledWith('ch-fs');
    });
  });

  it('shows disabled-channel failure reason, retries after re-enable, and turns green when updated to sent', async () => {
    const onRetry = vi.fn().mockResolvedValue(undefined);
    const failedReceipt = makeReceipt({
      channelId: 'ch-wx',
      channelName: undefined,
      platform: 'openclaw:openclaw-weixin',
      status: 'failed',
      error: '渠道已停用',
      canRetry: true,
    });
    const { container, rerender } = render(
      <ImDeliveryReceiptBadge receipts={[failedReceipt]} onRetry={onRetry} />,
    );

    expect(container.querySelector('[data-im-delivery-status="failed"]')).toBeInTheDocument();
    expect(
      screen.getByRole('status', { name: '发送至 微信 失败：渠道已停用' }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '重试发送' }));
    await waitFor(() => {
      expect(onRetry).toHaveBeenCalledWith('ch-wx');
    });

    // After re-enabling channel and successful retry, receipt transitions to sent.
    rerender(
      <ImDeliveryReceiptBadge
        receipts={[{ ...failedReceipt, status: 'sent', error: undefined, canRetry: false }]}
        onRetry={onRetry}
      />,
    );
    expect(container.querySelector('[data-im-delivery-status="sent"]')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '重试发送' })).not.toBeInTheDocument();
  });
});
