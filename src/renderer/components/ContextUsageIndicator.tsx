/**
 * ContextUsageIndicator — 对话框右下角的统一速度仪表盘指标（上下文 + 订阅额度）。
 *
 * 形态：model 选择器左侧唯一一个经典速度仪表盘（250° 开口表弧 + 动态指针，透明底融入工具栏）：
 * - 外弧：订阅额度（自动抓取当前会话 Provider 最紧窗口；无订阅额度时退化为上下文进度）。
 * - 动态指针 + 中心圆轴：有上下文时按上下文占用率在 -125°..+125° 平滑偏转；
 *   单指标模式（仅额度或仅上下文）下指针同步指向外弧进度并与主弧同色。
 * - 悬停/点击：弹出 312px 白底卡片，上区上下文（含压缩），下区订阅额度（含换模型与多订阅摘要）。
 *
 * 关键约束：
 * - **自取数**：通过 `useTabState()` 订阅 `contextUsage`、`useSubscriptionQuota()` 订阅额度，
 *   数据不经 SimpleChatInput props 传入，不打穿 SimpleChatInput 的 React.memo。
 * - 压缩与换模型能力分别由调用方注入，本组件不自行切换 Provider。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useTabCoreStateOptional, type TabContextValue } from '@/context/TabContext';
import { useSubscriptionQuota } from '@/hooks/useSubscriptionQuota';
import {
  QUOTA_WARNING_PERCENT,
  QUOTA_CRITICAL_PERCENT,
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
import './usage-panel.css';

function contextLevel(percent: number): QuotaSeverity {
  if (percent >= QUOTA_CRITICAL_PERCENT) return 'critical';
  return percent >= QUOTA_WARNING_PERCENT ? 'warning' : 'normal';
}

function UsageBar({ percent }: { percent: number }) {
  const width = Math.min(100, Math.max(0, percent));
  return (
    <div className="usage-bar" aria-hidden="true">
      <i style={{ width: width + '%', minWidth: width > 0 ? '4px' : 0 }} />
    </div>
  );
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(2)}M`;
  }
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(n));
}

const GAUGE_CX = 12;
const GAUGE_CY = 13;
const GAUGE_RADIUS = 8.2;
const GAUGE_START_DEG = -125;
const GAUGE_SWEEP_DEG = 250;
const GAUGE_NEEDLE_LENGTH = 5.2;
const GAUGE_ARC_LENGTH = (GAUGE_SWEEP_DEG / 360) * 2 * Math.PI * GAUGE_RADIUS;

function polarPoint(cx: number, cy: number, radius: number, angleDegFromTop: number): { x: number; y: number } {
  const rad = ((angleDegFromTop - 90) * Math.PI) / 180;
  return {
    x: Number((cx + radius * Math.cos(rad)).toFixed(2)),
    y: Number((cy + radius * Math.sin(rad)).toFixed(2)),
  };
}

const GAUGE_ARC_START = polarPoint(GAUGE_CX, GAUGE_CY, GAUGE_RADIUS, GAUGE_START_DEG);
const GAUGE_ARC_END = polarPoint(GAUGE_CX, GAUGE_CY, GAUGE_RADIUS, GAUGE_START_DEG + GAUGE_SWEEP_DEG);
const GAUGE_ARC_PATH = `M ${GAUGE_ARC_START.x} ${GAUGE_ARC_START.y} A ${GAUGE_RADIUS} ${GAUGE_RADIUS} 0 1 1 ${GAUGE_ARC_END.x} ${GAUGE_ARC_END.y}`;

function UnifiedSingleRing({ outerPercent, needlePercent, high }: {
  outerPercent: number;
  needlePercent: number;
  high: boolean;
}) {
  const clampedOuter = Math.min(100, Math.max(0, outerPercent));
  const clampedNeedle = Math.min(100, Math.max(0, needlePercent));
  const dashOffset = GAUGE_ARC_LENGTH * (1 - clampedOuter / 100);
  const needleAngleDeg = GAUGE_START_DEG + (clampedNeedle / 100) * GAUGE_SWEEP_DEG;
  const needleTip = polarPoint(GAUGE_CX, GAUGE_CY, GAUGE_NEEDLE_LENGTH, needleAngleDeg);

  return (
    <svg
      width={19}
      height={19}
      viewBox="0 0 24 24"
      className="block shrink-0"
      aria-hidden="true"
      data-gauge="speedometer"
    >
      <path
        d={GAUGE_ARC_PATH}
        fill="none"
        stroke="var(--usage-gauge-track)"
        strokeWidth={2.2}
        strokeLinecap="round"
        data-gauge-track
      />
      {clampedOuter > 0 && (
        <path
          d={GAUGE_ARC_PATH}
          fill="none"
          stroke="currentColor" className="usage-arc"
          strokeWidth={2.2}
          strokeLinecap="round"
          strokeDasharray={GAUGE_ARC_LENGTH}
          strokeDashoffset={dashOffset}
          style={{ '--arc-length': GAUGE_ARC_LENGTH } as React.CSSProperties}
          data-level={contextLevel(clampedOuter)}
          data-gauge-arc
        />
      )}
      <line
        x1={GAUGE_CX}
        y1={GAUGE_CY}
        x2={needleTip.x}
        y2={needleTip.y}
        stroke="currentColor"
        strokeWidth={1.7}
        strokeLinecap="round"
        data-level={contextLevel(clampedNeedle)}
        data-gauge-needle
      />
      <circle
        cx={GAUGE_CX}
        cy={GAUGE_CY}
        r={1.8}
        fill="currentColor"
        data-level={contextLevel(clampedNeedle)}
        data-gauge-hub
      />
      {high && <circle data-gauge-dot cx={20} cy={4} r={2.5} fill="var(--usage-critical)" />}
    </svg>
  );
}

function QuotaWindowBarRow({ reading, now }: { reading: SubscriptionQuotaReading; now: number }) {
  const { t } = useTranslation('app');
  const cleanReading = sanitizeQuotaReading(reading);
  const severity = quotaSeverity(cleanReading, now);
  const percent = percentText(cleanReading);
  const resetAt = cleanReading.resetsAt;
  const stale = severity === 'stale';
  const value = percent ?? (cleanReading.status === 'rejected' ? t('subscriptionQuota.usedUp') : t('subscriptionQuota.unknownUse'));
  return (
    <li data-level={stale || cleanReading.utilization === null ? severity : contextLevel(cleanReading.utilization)}>
      <div className="usage-row">
        <span className="mr-auto">{quotaWindowLabel(reading, t)}</span>
        <span className="usage-muted text-right">{stale ? t('subscriptionQuota.staleWindow') : resetAt !== null && formatResetIn(resetAt, now, t)}</span>
        {!stale && <strong>{value}</strong>}
      </div>
      <UsageBar percent={stale ? 0 : cleanReading.utilization ?? (cleanReading.status === 'rejected' ? 100 : 0)} />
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
  const pinned = useRef(false);
  const panel = useRef<HTMLDivElement>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelTimer = useCallback(() => {
    if (hoverTimer.current) {
      clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
  }, []);
  const closeNow = useCallback(() => {
    cancelTimer();
    pinned.current = false;
    setOpen(false);
  }, [cancelTimer]);
  const scheduleClose = () => {
    cancelTimer();
    if (!pinned.current && !panel.current?.contains(document.activeElement) &&
        !anchorRef.current?.matches(':focus-visible')) hoverTimer.current = setTimeout(closeNow, 180);
  };
  const onBlur = (event: React.FocusEvent) => {
    if (!panel.current?.contains(event.relatedTarget) && event.relatedTarget !== anchorRef.current) closeNow();
  };
  useEffect(() => cancelTimer, [cancelTimer]);
  // Read the quota live on session entry/switch and while the card is open (see subscription_quota.md).
  const liveQuota = useLiveQuotaRefresh(open && !!quotaProvider, quotaProvider);

  const cleanReadings = readings.map(sanitizeQuotaReading);
  const tightestQuota = quotaProvider ? tightestQuotaReading(cleanReadings, quotaProvider, now) : null;
  const hasContext = !!contextUsage;
  const hasQuota = !!tightestQuota;

  if (!hasContext && !hasQuota) return null;

  const ctxLevel = contextUsage ? contextLevel(contextUsage.usedPercent) : null;
  const quotaLevel = tightestQuota ? quotaSeverity(tightestQuota, now) : null;

  // 外弧：有订阅额度时显示最紧额度；无订阅额度时退化为上下文进度。
  const outerPercent = tightestQuota
    ? (quotaLevel === 'stale' ? 0 : (tightestQuota.utilization ?? (tightestQuota.status === 'rejected' ? 100 : 0)))
    : (contextUsage?.usedPercent ?? 0);
  const needlePercent = contextUsage?.usedPercent ?? outerPercent;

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
        onMouseEnter={() => {
          cancelTimer();
          if (!open) hoverTimer.current = setTimeout(() => setOpen(true), 75);
        }}
        onMouseLeave={scheduleClose}
        onFocus={() => { cancelTimer(); setOpen(true); }}
        onBlur={onBlur}
        onKeyDown={event => {
          if (event.key === 'Escape') closeNow();
          if (event.key === 'Tab' && !event.shiftKey && open) {
            const action = panel.current?.querySelector('button:enabled');
            if (action instanceof HTMLElement) {
              event.preventDefault();
              action.focus();
            }
          }
        }}
        onClick={() => {
          cancelTimer();
          if (pinned.current) closeNow();
          else {
            pinned.current = true;
            setOpen(true);
          }
        }}
        aria-label={ariaLabel}
        aria-expanded={open}
        className="flex h-[30px] w-[30px] items-center justify-center border-0 bg-transparent p-0 usage-gauge"
      >
        <UnifiedSingleRing
          outerPercent={outerPercent}
          needlePercent={needlePercent}
          high={needlePercent >= 85 || primaryGroup?.windows.some(w =>
            quotaSeverity(w, now) !== 'stale' && (w.utilization ?? (w.status === 'rejected' ? 100 : 0)) >= 85
          ) === true}
        />
      </button>

      <Popover
        open={open}
        onClose={closeNow}
        anchorRef={anchorRef}
        placement="top"
        offset={10}
        unstyled
        className="w-[312px] max-w-[calc(100vw-16px)]"
      >
        <div
          onMouseEnter={cancelTimer}
          onMouseLeave={scheduleClose}
          ref={panel}
          tabIndex={-1}
          onFocus={cancelTimer}
          onBlur={onBlur}
          onKeyDown={event => {
            if (event.key === 'Escape' || (event.key === 'Tab' && event.shiftKey &&
                event.target === panel.current?.querySelector('button:enabled'))) {
              event.preventDefault();
              anchorRef.current?.focus();
              if (event.key === 'Escape') closeNow();
            }
          }}
          className="usage-panel rounded-[14px] border border-[var(--line)] bg-[var(--paper-elevated)] tabular-nums"
        >
          {contextUsage && ctxLevel && (
            <section className="usage-context" data-level={ctxLevel} aria-label={t('contextUsage.shortTitle')}>
              <div className="usage-row">
                <span className="shrink-0 font-semibold">{t('contextUsage.shortTitle')}</span>
                <span className="usage-muted mr-auto">
                  {formatTokens(contextUsage.contextTokens)} / {formatTokens(contextUsage.contextWindow)}
                </span>
                {onCompact && (
                  <Tip label={t('contextUsage.compactTip')} position="top" align="end">
                    <button
                      type="button"
                      disabled={isLoading}
                      onClick={() => {
                        onCompact();
                        closeNow();
                      }}
                      className="-mr-1.5 rounded-full px-2 py-0.5 text-xs font-medium usage-muted transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {t('contextUsage.compactShort')}
                    </button>
                  </Tip>
                )}
                <strong>{Math.round(contextUsage.usedPercent)}%</strong>
              </div>
              <UsageBar percent={contextUsage.usedPercent} />
            </section>
          )}

          {primaryGroup && (
            <section className="usage-quota" aria-label={t(`subscriptionQuota.provider.${primaryGroup.provider}`)}>
              <div className="mb-2 flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-bold text-[var(--ink)]">
                  {t('subscriptionQuota.providerLimits', {
                    provider: t(`subscriptionQuota.provider.${primaryGroup.provider}`),
                  })}
                  {liveQuota.refreshing && (
                    <LoaderIcon
                      className="h-3 w-3 animate-spin usage-muted"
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
                    className="-mr-1.5 rounded-full px-2 py-0.5 text-xs font-medium usage-muted transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                  >
                    {t('subscriptionQuota.switchModelShort')} <span aria-hidden="true">&rsaquo;</span>
                  </button>
                )}
              </div>
              <ul className="flex flex-col gap-2.5">
                {primaryGroup.windows.map(window => (
                  <QuotaWindowBarRow key={window.windowKey} reading={window} now={now} />
                ))}
              </ul>
              {liveQuota.failed && latestObserved !== null && (
                <p role="status" className="mt-2.5 text-xs tabular-nums usage-muted">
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
  const tabState = useTabCoreStateOptional();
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
