/**
 * Subscription quota, beside the model selector: a compact chip for the plan
 * the current session draws on, a hover panel listing every plan tightest
 * first, and a warning card when the current plan is nearly or fully used.
 *
 * Self-fetching (like ContextUsageIndicator) so quota updates never re-render
 * the composer. Readings come only from vendor events the runtimes already
 * receive; nothing here queries a vendor. See subscription_quota.md.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

import { CloseIcon } from '@/components/icons';
import { useSubscriptionQuota } from '@/hooks/useSubscriptionQuota';
import {
  quotaProvidersByPressure,
  quotaSeverity,
  tightestQuotaReading,
  type QuotaSeverity,
  type SubscriptionQuotaProvider,
  type SubscriptionQuotaReading,
} from '../../shared/subscriptionQuota';
import Popover from './ui/Popover';

const HOVER_CLOSE_DELAY_MS = 140;

const SEVERITY_TEXT: Record<QuotaSeverity, string> = {
  ample: 'text-[var(--ink-muted)]',
  steady: 'text-[var(--ink-muted)]',
  stale: 'text-[var(--ink-muted)]',
  warning: 'text-[var(--warning)]',
  critical: 'text-[var(--error)]',
};

const SEVERITY_BAR: Record<QuotaSeverity, string> = {
  ample: 'bg-[var(--usage-ample)]',
  steady: 'bg-[var(--usage-steady)]',
  stale: 'bg-[var(--line-strong)]',
  warning: 'bg-[var(--warning)]',
  critical: 'bg-[var(--error)]',
};

const CLAUDE_WINDOWS = new Set(['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_overage_included', 'overage']);
const ANTIGRAVITY_WINDOWS = new Set(['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly']);
/** Guard against `1970-01-01T00:00:00Z` untouched-bucket sentinel timestamps from `agy usage --json`. */
const MIN_VALID_RESET_MS = Date.UTC(1970, 0, 2, 0, 0, 0);

export function validQuotaResetAt(resetsAt: number | null | undefined): number | null {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= MIN_VALID_RESET_MS) {
    return null;
  }
  return resetsAt;
}

export function sanitizeQuotaReading(reading: SubscriptionQuotaReading): SubscriptionQuotaReading {
  const resetsAt = validQuotaResetAt(reading.resetsAt);
  return resetsAt === reading.resetsAt ? reading : { ...reading, resetsAt };
}

export function quotaWindowLabel(reading: SubscriptionQuotaReading, t: TFunction, short = false): string {
  const prefix = short ? 'subscriptionQuota.windowShort' : 'subscriptionQuota.window';
  if (reading.provider === 'claude' && CLAUDE_WINDOWS.has(reading.windowKey)) {
    return t(`${prefix}.${reading.windowKey}`);
  }
  if (reading.provider === 'antigravity' && ANTIGRAVITY_WINDOWS.has(reading.windowKey)) {
    return t(`${prefix}.${reading.windowKey}`);
  }
  const minutes = reading.windowMinutes;
  if (minutes === 300) return t(`${prefix}.five_hour`);
  if (minutes === 10_080) return t(`${prefix}.seven_day`);
  if (minutes && minutes % 60 === 0) return t(`${prefix}.hours`, { count: minutes / 60 });
  return reading.windowKey;
}

export function formatResetIn(resetsAt: number, now: number, t: TFunction): string {
  const totalMinutes = Math.max(1, Math.round((resetsAt - now) / 60_000));
  if (totalMinutes >= 48 * 60) return t('subscriptionQuota.resetsInDays', { count: Math.round(totalMinutes / 1440) });
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return t('subscriptionQuota.resetsInMinutes', { count: minutes });
  return t('subscriptionQuota.resetsInHours', { hours, minutes });
}

export function formatAge(observedAt: number, now: number, t: TFunction): string {
  const minutes = Math.floor((now - observedAt) / 60_000);
  if (minutes < 1) return t('subscriptionQuota.observedJustNow');
  if (minutes < 60) return t('subscriptionQuota.observedMinutes', { count: minutes });
  if (minutes < 48 * 60) return t('subscriptionQuota.observedHours', { count: Math.floor(minutes / 60) });
  return t('subscriptionQuota.observedDays', { count: Math.floor(minutes / 1440) });
}

export function percentText(reading: SubscriptionQuotaReading): string | null {
  return reading.utilization === null ? null : `${Math.round(reading.utilization)}%`;
}

function WindowRow({ reading, now }: { reading: SubscriptionQuotaReading; now: number }) {
  const { t } = useTranslation('app');
  const cleanReading = sanitizeQuotaReading(reading);
  const severity = quotaSeverity(cleanReading, now);
  const percent = percentText(cleanReading);
  const resetAt = cleanReading.resetsAt;
  const detail = severity === 'stale'
    ? t('subscriptionQuota.staleWindow')
    : [
        percent ?? (cleanReading.status === 'rejected' ? t('subscriptionQuota.usedUp') : t('subscriptionQuota.unknownUse')),
        resetAt !== null ? formatResetIn(resetAt, now, t) : null,
      ].filter(Boolean).join(' · ');
  const width = severity === 'stale' ? 0 : Math.min(100, cleanReading.utilization ?? (cleanReading.status === 'rejected' ? 100 : 0));
  return (
    <li className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2 whitespace-nowrap text-xs">
        <span className="min-w-0 truncate text-[var(--ink-secondary)]">{quotaWindowLabel(reading, t)}</span>
        <span className={`shrink-0 tabular-nums ${SEVERITY_TEXT[severity]}`}>{detail}</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-[var(--paper-inset)]" aria-hidden="true">
        <div className={`h-full rounded-full ${SEVERITY_BAR[severity]}`} style={{ width: `${width}%` }} />
      </div>
    </li>
  );
}

export function SubscriptionQuotaPanel({
  readings,
  now,
  provider,
}: {
  readings: SubscriptionQuotaReading[];
  now: number;
  provider?: SubscriptionQuotaProvider;
}) {
  const { t } = useTranslation('app');
  const filtered = provider ? readings.filter(reading => reading.provider === provider) : readings;
  const groups = quotaProvidersByPressure(filtered.map(sanitizeQuotaReading), now);
  return (
    <div className="flex flex-col gap-3">
      <span className="text-xs font-semibold text-[var(--ink-muted)]">{t('subscriptionQuota.title')}</span>
      {groups.map(group => {
        const latest = Math.max(...group.windows.map(window => window.observedAt));
        return (
          <section key={group.provider} aria-label={t(`subscriptionQuota.provider.${group.provider}`)} className="flex flex-col gap-2">
            <div className="flex items-baseline justify-between text-sm">
              <span className="font-semibold text-[var(--ink)]">{t(`subscriptionQuota.provider.${group.provider}`)}</span>
              <span className="text-xs text-[var(--ink-muted)]">{formatAge(latest, now, t)}</span>
            </div>
            <ul className="flex flex-col gap-2">
              {group.windows.map(window => <WindowRow key={window.windowKey} reading={window} now={now} />)}
            </ul>
          </section>
        );
      })}
      <p className="m-0 text-xs leading-snug text-[var(--ink-muted)]">{t('subscriptionQuota.passiveNote')}</p>
    </div>
  );
}

export default function SubscriptionQuotaIndicator({ provider }: { provider: SubscriptionQuotaProvider }) {
  const { t } = useTranslation('app');
  const { readings, now } = useSubscriptionQuota();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelClose = useCallback(() => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  }, []);
  const scheduleClose = useCallback(() => {
    cancelClose();
    closeTimer.current = setTimeout(() => setOpen(false), HOVER_CLOSE_DELAY_MS);
  }, [cancelClose]);
  useEffect(() => cancelClose, [cancelClose]);

  const tightest = tightestQuotaReading(readings.map(sanitizeQuotaReading), provider, now);
  if (!tightest) return null;
  const severity = quotaSeverity(tightest, now);
  const value = severity === 'stale'
    ? t('subscriptionQuota.staleShort')
    : percentText(tightest) ?? (tightest.status === 'rejected' ? t('subscriptionQuota.usedUp') : '—');
  const label = quotaWindowLabel(tightest, t, true);

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        onMouseEnter={() => { cancelClose(); setOpen(true); }}
        onMouseLeave={scheduleClose}
        onFocus={() => setOpen(true)}
        onBlur={scheduleClose}
        onClick={() => setOpen(current => !current)}
        aria-label={t('subscriptionQuota.chipAria', { provider: t(`subscriptionQuota.provider.${provider}`), window: quotaWindowLabel(tightest, t), value })}
        aria-expanded={open}
        className={`flex h-[30px] items-center gap-1 rounded-lg px-1.5 text-xs tabular-nums transition-colors hover:bg-[var(--hover-bg)] ${SEVERITY_TEXT[severity]}`}
      >
        <span>{label}</span>
        <span className="font-semibold">{value}</span>
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchorRef={anchorRef} placement="top" offset={10} unstyled className="w-[384px] max-w-[calc(100vw-16px)]">
        <div onMouseEnter={cancelClose} onMouseLeave={scheduleClose} className="rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] px-4 pb-3 pt-3.5 shadow-xl">
          <SubscriptionQuotaPanel readings={readings} now={now} provider={provider} />
        </div>
      </Popover>
    </>
  );
}

/**
 * Shown above the composer when the plan this session draws on is at the
 * warning or critical level. Dismissing hides it until the window escalates
 * (warning → critical) or a different window becomes the tightest. Switching
 * is the user's choice: the app never moves a session to another provider.
 */
export function SubscriptionQuotaNotice({
  provider,
  onSwitchModel,
}: {
  provider: SubscriptionQuotaProvider;
  onSwitchModel?: () => void;
}) {
  const { t } = useTranslation('app');
  const { readings, now } = useSubscriptionQuota();
  const [dismissed, setDismissed] = useState<string | null>(null);
  const tightest = tightestQuotaReading(readings.map(sanitizeQuotaReading), provider, now);
  if (!tightest) return null;
  const severity = quotaSeverity(tightest, now);
  if (severity !== 'warning' && severity !== 'critical') return null;
  const key = `${provider}:${tightest.windowKey}:${severity}`;
  if (dismissed === key) return null;

  const resetAt = validQuotaResetAt(tightest.resetsAt);
  const params = {
    provider: t(`subscriptionQuota.provider.${provider}`),
    window: quotaWindowLabel(tightest, t),
    percent: percentText(tightest) ?? '',
    reset: resetAt !== null ? formatResetIn(resetAt, now, t) : '',
  };
  const usedUp = tightest.status === 'rejected' || (tightest.utilization ?? 0) >= 100;
  const message = usedUp
    ? t(resetAt !== null ? 'subscriptionQuota.noticeUsedUp' : 'subscriptionQuota.noticeUsedUpNoReset', params)
    : t(
        tightest.utilization === null
          ? (resetAt !== null ? 'subscriptionQuota.noticeNear' : 'subscriptionQuota.noticeNearNoReset')
          : (resetAt !== null ? 'subscriptionQuota.noticePercent' : 'subscriptionQuota.noticePercentNoReset'),
        params,
      );

  return (
    <div
      role="status"
      className={`pointer-events-auto flex max-w-[460px] items-center gap-2 rounded-xl border px-3 py-2 text-xs shadow-sm ${severity === 'critical' ? 'border-[var(--error)] bg-[var(--error-bg)]' : 'border-[var(--warning-border)] bg-[var(--warning-bg)]'} text-[var(--ink)]`}
    >
      <span className="min-w-0 flex-1 leading-snug">{message}</span>
      {onSwitchModel && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onSwitchModel();
          }}
          className="shrink-0 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-2 py-1 font-medium hover:bg-[var(--hover-bg)]"
        >
          {t('subscriptionQuota.switchModel')}
        </button>
      )}
      <button type="button" onClick={() => setDismissed(key)} aria-label={t('subscriptionQuota.dismiss')} className="shrink-0 rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]">
        <CloseIcon className="h-3 w-3" />
      </button>
    </div>
  );
}
