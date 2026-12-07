import { memo, useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { AlertIcon, CheckIcon, LoaderIcon, RefreshIcon } from '@/components/icons';
import Tip from '@/components/Tip';
import {
  formatImDeliveryTime,
  normalizeImPlatformKey,
  summarizeImDeliveryReceipts,
  type ImDeliveryReceipt,
} from '@/hooks/useImDeliveryReceipts';

interface ImDeliveryReceiptBadgeProps {
  receipts?: readonly ImDeliveryReceipt[];
  onRetry?: (channelId: string) => void | Promise<void>;
  className?: string;
}

const KNOWN_PLATFORM_KEYS = new Set(['weixin', 'feishu', 'lark', 'telegram', 'dingtalk', 'unknown']);

function resolveChannelLabel(
  receipt: ImDeliveryReceipt,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const customName = receipt.channelName?.trim();
  if (customName) return customName;
  const key = normalizeImPlatformKey(receipt.platform);
  if (KNOWN_PLATFORM_KEYS.has(key)) {
    return t(`message.imDelivery.platforms.${key}`);
  }
  return key || t('message.imDelivery.platforms.unknown');
}

function formatReceiptTooltip(
  receipt: ImDeliveryReceipt,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const channel = resolveChannelLabel(receipt, t);
  if (receipt.status === 'sending') {
    return t('message.imDelivery.sending', { channel });
  }
  if (receipt.status === 'failed') {
    const reason = receipt.error?.trim();
    return reason
      ? t('message.imDelivery.failedWithReason', { channel, reason })
      : t('message.imDelivery.failed', { channel });
  }
  const time = formatImDeliveryTime(receipt.updatedAt);
  return time
    ? t('message.imDelivery.sentAt', { channel, time })
    : t('message.imDelivery.sent', { channel });
}

/**
 * Minimalist IM outbound delivery receipt indicator (#55).
 * Renders nothing for messages without IM outbound receipts.
 */
const ImDeliveryReceiptBadge = memo(function ImDeliveryReceiptBadge({
  receipts,
  onRetry,
  className = '',
}: ImDeliveryReceiptBadgeProps) {
  const { t } = useTranslation('app');
  const [retrying, setRetrying] = useState(false);

  const handleRetry = useCallback(async () => {
    if (!receipts || !onRetry || retrying) return;
    const { failedRetryable } = summarizeImDeliveryReceipts(receipts);
    if (failedRetryable.length === 0) return;

    setRetrying(true);
    try {
      for (const receipt of failedRetryable) {
        await onRetry(receipt.channelId);
      }
    } finally {
      setRetrying(false);
    }
  }, [receipts, onRetry, retrying]);

  if (!receipts || receipts.length === 0) {
    return null;
  }

  const { overallStatus, failedRetryable } = summarizeImDeliveryReceipts(receipts);
  const tooltip = receipts.map((receipt) => formatReceiptTooltip(receipt, t)).join(' · ');

  return (
    <span
      data-im-delivery-status={overallStatus}
      className={`inline-flex shrink-0 items-center gap-1 ${className}`}
    >
      <Tip label={tooltip}>
        <span
          role="status"
          aria-label={tooltip}
          className="inline-flex items-center justify-center"
        >
          {overallStatus === 'sending' && (
            <LoaderIcon className="size-3 animate-spin text-[var(--ink-muted)]" />
          )}
          {overallStatus === 'sent' && (
            <CheckIcon className="size-3 text-[var(--success)]/80" />
          )}
          {overallStatus === 'failed' && (
            <AlertIcon className="size-3 text-[var(--error)]" />
          )}
        </span>
      </Tip>
      {overallStatus === 'failed' && failedRetryable.length > 0 && onRetry && (
        <Tip label={t('message.imDelivery.retry')}>
          <button
            type="button"
            disabled={retrying}
            aria-label={t('message.imDelivery.retry')}
            data-im-delivery-retry=""
            onClick={handleRetry}
            className="inline-flex size-5 items-center justify-center rounded text-[var(--error)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:pointer-events-none disabled:opacity-50"
          >
            <RefreshIcon className={`size-3 ${retrying ? 'animate-spin' : ''}`} />
          </button>
        </Tip>
      )}
    </span>
  );
});

export default ImDeliveryReceiptBadge;
