/**
 * ContextUsageIndicator — 对话框右下角的统一单环指标（上下文 + 订阅额度）。
 *
 * 形态：model 选择器左侧唯一一个单环（无外部圆形底色，白底融入工具栏）：
 * - 外环：订阅额度（自动抓取当前会话 Provider 最紧窗口；无订阅额度时退化为上下文进度）。
 * - 中心点：当前会话上下文状态（正常浅灰小环点、预警琥珀、临界绯红）。
 * - 悬停/点击：弹出 312px 白底卡片，上区上下文（含压缩），下区订阅额度（含换模型与多订阅摘要）。
 *
 * 关键约束：
 * - **自取数**：通过 `useTabState()` 订阅 `contextUsage`、`useSubscriptionQuota()` 订阅额度，
 *   数据不经 SimpleChatInput props 传入，不打穿 SimpleChatInput 的 React.memo。
 * - 压缩与换模型能力分别由调用方注入，本组件不自行切换 Provider。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useTabStateOptional, type TabContextValue } from '@/context/TabContext';
import { useSubscriptionQuota } from '@/hooks/useSubscriptionQuota';
import {
  quotaProvidersByPressure,
  quotaSeverity,
  tightestQuotaReading,
  type QuotaSeverity,
  type SubscriptionQuotaProvider,
  type SubscriptionQuotaReading,
} from '../../shared/subscriptionQuota';
import { formatAge, formatResetIn, percentText, quotaWindowLabel, sanitizeQuotaReading } from './SubscriptionQuotaIndicator';
import { LoaderIcon } from '@/components/icons';
import { useLiveQuotaRefresh } from '@/hooks/useLiveQuotaRefresh';
import Popover from './ui/Popover';
import Tip from './Tip';

/** hover 离开后延迟关闭，给「环 → 卡片」鼠标移动留缓冲。 */
const HOVER_CLOSE_DELAY_MS = 140;

const CONTEXT_WARNING_PERCENT = 75;
const CONTEXT_CRITICAL_PERCENT = 88;

type MetricLevel = 'normal' | 'warning' | 'critical' | 'stale';

function contextLevel(usedPercent: number): Exclude<MetricLevel, 'stale'> {
  if (usedPercent >= CONTEXT_CRITICAL_PERCENT) return 'critical';
  if (usedPercent >= CONTEXT_WARNING_PERCENT) return 'warning';
  return 'normal';
}

function quotaToMetricLevel(severity: QuotaSeverity): MetricLevel {
  return severity;
}

const LEVEL_STROKE: Record<MetricLevel, string> = {
  normal: 'var(--accent)',
  stale: 'var(--line-strong)',
  warning: 'var(--warning)',
  critical: 'var(--error)',
};

const LEVEL_TEXT: Record<MetricLevel, string> = {
  normal: 'text-[var(--ink-muted)]',
  stale: 'text-[var(--ink-muted)]',
  warning: 'font-semibold text-[var(--warning)]',
  critical: 'font-semibold text-[var(--error)]',
};

const LEVEL_BAR: Record<MetricLevel, string> = {
  normal: 'bg-[var(--accent)]',
  stale: 'bg-[var(--line-strong)]',
  warning: 'bg-[var(--warning)]',
  critical: 'bg-[var(--error)]',
};

const LEVEL_DOT: Record<MetricLevel, string> = {
  normal: 'bg-[var(--ink-muted)]',
  stale: 'bg-[var(--line-strong)]',
  warning: 'bg-[var(--warning)]',
  critical: 'bg-[var(--error)]',
};

function formatTokens(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(2)}M`;
  }
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(n));
}

function MiniRing({ percent, color }: { percent: number; color: string }) {
  const r = 9.2;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - Math.min(100, Math.max(0, percent)) / 100);
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" className="block shrink-0" aria-hidden="true">
      <circle cx={12} cy={12} r={r} fill="none" stroke="var(--line-strong)" strokeWidth={2.8} />
      <circle
        cx={12}
        cy={12}
        r={r}
        fill="none"
        stroke={color}
        strokeWidth={2.8}
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={offset}
        transform="rotate(-90 12 12)"
      />
    </svg>
  );
}

/**
 * 单环 4：外环 = 订阅额度（自动取最紧项；无额度时退化为上下文），中心点 = 上下文。
 * 无任何外部圆形底色或边框，保持纯白底融入工具栏。
 */
function UnifiedSingleRing({
  outerPercent,
  outerLevel,
  centerContextLevel,
}: {
  outerPercent: number;
  outerLevel: MetricLevel;
  centerContextLevel: Exclude<MetricLevel, 'stale'> | null;
}) {
  const r = 9.0;
  const c = 2 * Math.PI * r;
  const clamped = outerLevel === 'stale' ? 0 : Math.min(100, Math.max(0, outerPercent));
  const offset = c * (1 - clamped / 100);

  return (
    <svg width={20} height={20} viewBox="0 0 24 24" className="block shrink-0" aria-hidden="true">
      <circle cx={12} cy={12} r={r} fill="none" stroke="var(--line-strong)" strokeWidth={2.4} />
      {clamped > 0 && (
        <circle
          cx={12}
          cy={12}
          r={r}
          fill="none"
          stroke={LEVEL_STROKE[outerLevel]}
          strokeWidth={2.4}
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={offset}
          transform="rotate(-90 12 12)"
          style={{ transition: 'stroke-dashoffset 0.45s cubic-bezier(0.22, 0.61, 0.36, 1)' }}
        />
      )}
      {centerContextLevel && (
        centerContextLevel === 'normal' ? (
          <circle cx={12} cy={12} r={2.2} fill="none" stroke="var(--ink-muted)" strokeWidth={1.3} opacity={0.75} />
        ) : (
          <circle
            cx={12}
            cy={12}
            r={3.3}
            fill={centerContextLevel === 'critical' ? 'var(--error)' : 'var(--warning)'}
          />
        )
      )}
    </svg>
  );
}

function QuotaWindowBarRow({ reading, now }: { reading: SubscriptionQuotaReading; now: number }) {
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
    <li className="flex flex-col gap-[5px]">
      <div className="flex items-baseline justify-between gap-3 text-xs tabular-nums">
        <span className="text-[var(--ink-secondary)]">{quotaWindowLabel(reading, t)}</span>
        <span className={LEVEL_TEXT[severity]}>{detail}</span>
      </div>
      <div className="h-[5px] overflow-hidden rounded-full bg-[var(--paper-inset)]" aria-hidden="true">
        <div className={`h-full rounded-full ${LEVEL_BAR[severity]}`} style={{ width: `${width}%` }} />
      </div>
    </li>
  );
}

type ContextUsageValue = TabContextValue['contextUsage'];

interface UnifiedUsageRingViewProps {
  contextUsage: ContextUsageValue;
  isLoading: boolean;
  quotaProvider?: SubscriptionQuotaProvider | null;
  onCompact?: () => void;
  onSwitchModel?: () => void;
}

function UnifiedUsageRingView({
  contextUsage,
  isLoading,
  quotaProvider,
  onCompact,
  onSwitchModel,
}: UnifiedUsageRingViewProps) {
  const { t } = useTranslation('app');
  const { readings, now } = useSubscriptionQuota();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const openedByHoverOrFocusRef = useRef(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelClose = useCallback(() => {
    if (closeTimer.current) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);
  const closeNow = useCallback(() => {
    cancelClose();
    openedByHoverOrFocusRef.current = false;
    setOpen(false);
  }, [cancelClose]);
  const scheduleClose = useCallback(() => {
    cancelClose();
    closeTimer.current = setTimeout(() => {
      openedByHoverOrFocusRef.current = false;
      setOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  }, [cancelClose]);
  const openNow = useCallback(() => {
    cancelClose();
    setOpen(current => {
      if (!current) openedByHoverOrFocusRef.current = true;
      return true;
    });
  }, [cancelClose]);
  useEffect(() => cancelClose, [cancelClose]);
  // Read the quota live while the card is open (see subscription_quota.md).
  const liveQuota = useLiveQuotaRefresh(open && !!quotaProvider);

  const cleanReadings = readings.map(sanitizeQuotaReading);
  const tightestQuota = quotaProvider ? tightestQuotaReading(cleanReadings, quotaProvider, now) : null;
  const hasContext = !!contextUsage;
  const hasQuota = !!tightestQuota;

  if (!hasContext && !hasQuota) return null;

  const ctxLevel = contextUsage ? contextLevel(contextUsage.usedPercent) : null;
  const quotaLevel = tightestQuota ? quotaToMetricLevel(quotaSeverity(tightestQuota, now)) : null;

  // 外环：有订阅额度时显示最紧额度；无订阅额度时退化为上下文进度。
  const outerPercent = tightestQuota
    ? (quotaLevel === 'stale' ? 0 : (tightestQuota.utilization ?? (tightestQuota.status === 'rejected' ? 100 : 0)))
    : (contextUsage?.usedPercent ?? 0);
  const outerLevel: MetricLevel = quotaLevel ?? ctxLevel ?? 'normal';
  // 中心点：上下文状态（有上下文时显示）。
  const centerContextLevel = ctxLevel;

  // Only the subscription this session draws on; other providers' quotas are
  // not shown here (they say nothing about whether this session can continue).
  const primaryGroup = hasQuota && quotaProvider
    ? quotaProvidersByPressure(cleanReadings.filter(r => r.provider === quotaProvider), now)[0] ?? null
    : null;
  const latestObserved = primaryGroup
    ? Math.max(...primaryGroup.windows.map(w => w.observedAt))
    : null;

  let ariaLabel: string;
  if (tightestQuota && contextUsage && quotaProvider) {
    const qVal = quotaLevel === 'stale'
      ? t('subscriptionQuota.staleShort')
      : (percentText(tightestQuota) ?? (tightestQuota.status === 'rejected' ? t('subscriptionQuota.usedUp') : '—'));
    ariaLabel = `${t('subscriptionQuota.chipAria', {
      provider: t(`subscriptionQuota.provider.${quotaProvider}`),
      window: quotaWindowLabel(tightestQuota, t),
      value: qVal,
    })} · ${t('contextUsage.aria', { percent: contextUsage.usedPercent.toFixed(0) })}`;
  } else if (tightestQuota && quotaProvider) {
    const qVal = quotaLevel === 'stale'
      ? t('subscriptionQuota.staleShort')
      : (percentText(tightestQuota) ?? (tightestQuota.status === 'rejected' ? t('subscriptionQuota.usedUp') : '—'));
    ariaLabel = t('subscriptionQuota.chipAria', {
      provider: t(`subscriptionQuota.provider.${quotaProvider}`),
      window: quotaWindowLabel(tightestQuota, t),
      value: qVal,
    });
  } else if (contextUsage) {
    ariaLabel = t('contextUsage.aria', { percent: contextUsage.usedPercent.toFixed(0) });
  } else {
    ariaLabel = t('subscriptionQuota.combinedAria');
  }

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        onMouseEnter={openNow}
        onMouseLeave={scheduleClose}
        onFocus={openNow}
        onBlur={scheduleClose}
        onClick={() => {
          cancelClose();
          if (openedByHoverOrFocusRef.current) {
            openedByHoverOrFocusRef.current = false;
            setOpen(true);
            return;
          }
          setOpen(current => !current);
        }}
        aria-label={ariaLabel}
        aria-expanded={open}
        className="flex h-[30px] w-[30px] items-center justify-center border-0 bg-transparent p-0 transition-opacity hover:opacity-80"
      >
        <UnifiedSingleRing
          outerPercent={outerPercent}
          outerLevel={outerLevel}
          centerContextLevel={centerContextLevel}
        />
      </button>

      <Popover
        open={open}
        onClose={closeNow}
        anchorRef={anchorRef}
        placement="top"
        offset={10}
        unstyled
        className="w-[312px]"
      >
        <div
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
          className="rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)] px-4 pb-3.5 pt-[15px] shadow-xl"
        >
          {contextUsage && ctxLevel && (
            <section aria-label={t('contextUsage.shortTitle')}>
              <div className="mb-2 flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-bold text-[var(--ink)]">
                  <MiniRing percent={contextUsage.usedPercent} color={LEVEL_STROKE[ctxLevel]} />
                  {t('contextUsage.shortTitle')}
                </span>
                {onCompact && (
                  <Tip label={t('contextUsage.compactTip')} position="top" align="end">
                    <button
                      type="button"
                      disabled={isLoading}
                      onClick={() => {
                        onCompact();
                        setOpen(false);
                      }}
                      className="-mr-1.5 rounded-full px-2 py-0.5 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {t('contextUsage.compactShort')}
                    </button>
                  </Tip>
                )}
              </div>
              <div className="mb-[5px] flex items-baseline justify-between text-xs tabular-nums">
                <span className="text-[var(--ink-secondary)]">
                  {formatTokens(contextUsage.contextTokens)} / {formatTokens(contextUsage.contextWindow)}
                </span>
                <span className={LEVEL_TEXT[ctxLevel]}>{Math.round(contextUsage.usedPercent)}%</span>
              </div>
              <div className="h-[5px] overflow-hidden rounded-full bg-[var(--paper-inset)]" aria-hidden="true">
                <div
                  className={`h-full rounded-full ${LEVEL_BAR[ctxLevel]}`}
                  style={{ width: `${Math.min(100, Math.max(0, contextUsage.usedPercent))}%` }}
                />
              </div>
            </section>
          )}

          {contextUsage && primaryGroup && <div className="my-3 h-px bg-[var(--line)]" />}

          {primaryGroup && (
            <section aria-label={t(`subscriptionQuota.provider.${primaryGroup.provider}`)}>
              <div className="mb-2 flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-bold text-[var(--ink)]">
                  <span
                    className={`inline-block h-1.5 w-1.5 rounded-full ${LEVEL_DOT[quotaLevel ?? 'normal']}`}
                    aria-hidden="true"
                  />
                  {t('subscriptionQuota.providerLimits', {
                    provider: t(`subscriptionQuota.provider.${primaryGroup.provider}`),
                  })}
                  {liveQuota.refreshing && (
                    <LoaderIcon
                      className="h-3 w-3 animate-spin text-[var(--ink-muted)]"
                      aria-label={t('subscriptionQuota.refreshing')}
                      data-quota-refreshing
                    />
                  )}
                </span>
                {onSwitchModel && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeNow();
                      onSwitchModel();
                    }}
                    className="-mr-1.5 rounded-full px-2 py-0.5 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                  >
                    {t('subscriptionQuota.switchModelShort')}
                  </button>
                )}
              </div>
              <ul className="flex flex-col gap-2.5">
                {primaryGroup.windows.map(window => (
                  <QuotaWindowBarRow key={window.windowKey} reading={window} now={now} />
                ))}
              </ul>
              {liveQuota.failed && latestObserved !== null && (
                <p role="status" className="mt-2.5 text-xs tabular-nums text-[var(--ink-muted)]">
                  {t('subscriptionQuota.liveReadFailed', { age: formatAge(latestObserved, now, t) })}
                </p>
              )}
            </section>
          )}
        </div>
      </Popover>
    </>
  );
}

export interface ContextUsageIndicatorProps {
  /** 当前会话使用的订阅 Provider（由 SimpleChatInput 传入；非订阅 Provider 为 null）。 */
  quotaProvider?: SubscriptionQuotaProvider | null;
  /**
   * 触发智能压缩。Chat.tsx 负责选择 builtin SDK 命令或 Runtime 原生控制面；
   * 未提供时不渲染压缩按钮。
   */
  onCompact?: () => void;
  /** 点击卡片内「换模型」时打开模型菜单。 */
  onSwitchModel?: () => void;
}

export default function ContextUsageIndicator({
  quotaProvider = null,
  onCompact,
  onSwitchModel,
}: ContextUsageIndicatorProps) {
  const tabState = useTabStateOptional();
  return (
    <UnifiedUsageRingView
      contextUsage={tabState?.contextUsage ?? null}
      isLoading={tabState?.isLoading ?? false}
      quotaProvider={quotaProvider}
      onCompact={onCompact}
      onSwitchModel={onSwitchModel}
    />
  );
}

/** Launcher 模式（无 TabContext）使用的同款单环指标，只消费订阅额度。 */
export function LauncherQuotaRingIndicator({
  quotaProvider,
  onSwitchModel,
}: {
  quotaProvider: SubscriptionQuotaProvider;
  onSwitchModel?: () => void;
}) {
  return (
    <UnifiedUsageRingView
      contextUsage={null}
      isLoading={false}
      quotaProvider={quotaProvider}
      onSwitchModel={onSwitchModel}
    />
  );
}
