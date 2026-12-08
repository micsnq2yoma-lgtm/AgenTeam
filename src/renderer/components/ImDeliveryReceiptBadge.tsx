import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { AlertIcon, CheckIcon, LoaderIcon, RefreshIcon } from '@/components/icons';
import Tip from '@/components/Tip';
import {
  IM_DELIVERY_STALE_SENDING_MS,
  formatImDeliveryTime,
  isStaleSendingReceipt,
  normalizeImPlatformKey,
  resolveEffectiveImDeliveryReceipt,
  summarizeImDeliveryReceipts,
  type ImDeliveryReceipt,
} from '@/hooks/useImDeliveryReceipts';
import { getChannelTypeBrand } from '@/utils/taskCenterUtils';

interface ImDeliveryReceiptBadgeProps {
  receipts?: readonly ImDeliveryReceipt[];
  onRetry?: (channelId: string) => void | Promise<void>;
  className?: string;
}

const KNOWN_PLATFORM_KEYS = new Set([
  'weixin',
  'wecom',
  'feishu',
  'lark',
  'telegram',
  'dingtalk',
  'qqbot',
  'discord',
  'unknown',
]);

const PLATFORM_KEY_TO_BRAND_ID: Record<string, string> = {
  weixin: 'openclaw:openclaw-weixin',
  wecom: 'openclaw:wecom',
  feishu: 'feishu',
  lark: 'feishu',
  telegram: 'telegram',
  dingtalk: 'dingtalk',
  qqbot: 'openclaw:qqbot',
};

function resolvePlatformIcon(platform: string): string | undefined {
  const direct = getChannelTypeBrand(platform).icon;
  if (direct) return direct;
  const key = normalizeImPlatformKey(platform);
  const mappedId = PLATFORM_KEY_TO_BRAND_ID[key];
  return mappedId ? getChannelTypeBrand(mappedId).icon : undefined;
}

function resolvePlatformLabel(
  platform: string,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const key = normalizeImPlatformKey(platform);
  if (KNOWN_PLATFORM_KEYS.has(key)) {
    return t(`message.imDelivery.platforms.${key}`);
  }
  return key || t('message.imDelivery.platforms.unknown');
}

/**
 * Format channel display label with explicit IM platform type + bot name
 * (deduplicated when bot name matches platform name) so IM bots that share
 * a name with an Agent are never confused with that Agent.
 */
function resolveChannelLabel(
  receipt: ImDeliveryReceipt,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const platformLabel = resolvePlatformLabel(receipt.platform, t);
  const customName = receipt.channelName?.trim();
  if (!customName) return platformLabel;
  if (customName.toLowerCase() === platformLabel.toLowerCase()) {
    return platformLabel;
  }
  return t('message.imDelivery.channelWithName', {
    platform: platformLabel,
    name: customName,
  });
}

function formatReceiptTooltip(
  receipt: ImDeliveryReceipt,
  t: (key: string, options?: Record<string, unknown>) => string,
  wasCoercedStale: boolean,
): string {
  const channel = resolveChannelLabel(receipt, t);
  if (receipt.status === 'sending') {
    return t('message.imDelivery.sending', { channel });
  }
  if (receipt.status === 'failed') {
    const reason = receipt.error?.trim() || (wasCoercedStale ? t('message.imDelivery.staleTimeout') : '');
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
 * Displays the official IM platform icon alongside a compact status mark so
 * users can distinguish IM bot deliveries from identically named Agents.
 * Automatically reconciles stale `sending` entries so finished chats never spin forever.
 */
const ImDeliveryReceiptBadge = memo(function ImDeliveryReceiptBadge({
  receipts,
  onRetry,
  className = '',
}: ImDeliveryReceiptBadgeProps) {
  const { t } = useTranslation('app');
  const [retrying, setRetrying] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Schedule a single wake-up when any active `sending` receipt reaches the stale timeout.
  useEffect(() => {
    if (!receipts || receipts.length === 0) return;
    let earliestRemaining: number | null = null;
    const currentNow = Date.now();
    for (const receipt of receipts) {
      if (receipt.status !== 'sending') continue;
      const ts = Date.parse(receipt.updatedAt);
      const remaining = Number.isFinite(ts)
        ? ts + IM_DELIVERY_STALE_SENDING_MS - currentNow
        : 0;
      if (remaining <= 0) {
        if (earliestRemaining === null || 0 < earliestRemaining) {
          earliestRemaining = 0;
        }
      } else if (earliestRemaining === null || remaining < earliestRemaining) {
        earliestRemaining = remaining;
      }
    }
    if (earliestRemaining === null) return;
    const timer = window.setTimeout(() => {
      setNowMs(Date.now());
    }, Math.max(50, earliestRemaining));
    return () => window.clearTimeout(timer);
  }, [receipts]);

  const effectiveEntries = useMemo(() => {
    if (!receipts || receipts.length === 0) return [];
    return receipts.map((receipt) => {
      const coercedStale = isStaleSendingReceipt(receipt, nowMs);
      const effective = coercedStale ? resolveEffectiveImDeliveryReceipt(receipt, nowMs) : receipt;
      return {
        receipt: effective,
        coercedStale,
        platformKey: normalizeImPlatformKey(effective.platform),
        platformIcon: resolvePlatformIcon(effective.platform),
      };
    });
  }, [receipts, nowMs]);

  const effectiveReceipts = useMemo(
    () => effectiveEntries.map((entry) => entry.receipt),
    [effectiveEntries],
  );

  const handleRetry = useCallback(async () => {
    if (effectiveReceipts.length === 0 || !onRetry || retrying) return;
    const { failedRetryable } = summarizeImDeliveryReceipts(effectiveReceipts);
    if (failedRetryable.length === 0) return;

    setRetrying(true);
    try {
      for (const receipt of failedRetryable) {
        await onRetry(receipt.channelId);
      }
    } finally {
      setRetrying(false);
    }
  }, [effectiveReceipts, onRetry, retrying]);

  if (effectiveEntries.length === 0) {
    return null;
  }

  const { overallStatus, failedRetryable } = summarizeImDeliveryReceipts(effectiveReceipts);
  const tooltip = effectiveEntries
    .map((entry) => formatReceiptTooltip(entry.receipt, t, entry.coercedStale))
    .join(' · ');

  return (
    <span
      data-im-delivery-status={overallStatus}
      className={`inline-flex shrink-0 items-center gap-1 ${className}`}
    >
      <Tip label={tooltip}>
        <span
          role="status"
          aria-label={tooltip}
          className="inline-flex items-center gap-1.5"
        >
          {effectiveEntries.map(({ receipt, platformKey, platformIcon }) => (
            <span
              key={receipt.channelId}
              data-im-delivery-platform={platformKey}
              className="inline-flex items-center gap-0.5"
            >
              {platformIcon && (
                <img
                  src={platformIcon}
                  alt=""
                  aria-hidden="true"
                  data-im-platform-icon={platformKey}
                  className="size-3.5 shrink-0 rounded-[3px] object-contain"
                />
              )}
              {receipt.status === 'sending' && (
                <LoaderIcon className="size-3 animate-spin text-[var(--ink-muted)]" />
              )}
              {receipt.status === 'sent' && (
                <CheckIcon className="size-3 text-[var(--success)]/80" />
              )}
              {receipt.status === 'failed' && (
                <AlertIcon className="size-3 text-[var(--error)]" />
              )}
            </span>
          ))}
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
