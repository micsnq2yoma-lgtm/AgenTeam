import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowRightIcon, ClockIcon, HelperIcon } from '@/components/icons';
import type { Task } from '../../../shared/types/task';
import {
  formatAutomationScheduleLabel,
  isAutomationTaskEnabled,
  resolveAutomationTaskStatusBucket,
  type AutomationTaskSourceKind,
} from '@/features/task-center/automationTaskAgentService';

export interface AutomationTaskCardProps {
  task: Task;
  modelLabel: string;
  summaryText: string;
  sourceLabel?: string;
  sourceKind?: AutomationTaskSourceKind;
  openLabel?: string;
  nowMs?: number;
  busy?: boolean;
  onOpenChat: (task: Task) => void;
  onToggleEnabled: (task: Task, nextEnabled: boolean) => void;
}

function formatNextFireTime(nextFireAt: number): string {
  const d = new Date(nextFireAt);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

export const AutomationTaskCard = memo(function AutomationTaskCard({
  task,
  modelLabel,
  summaryText,
  sourceLabel,
  sourceKind,
  openLabel,
  nowMs,
  busy = false,
  onOpenChat,
  onToggleEnabled,
}: AutomationTaskCardProps) {
  const { t } = useTranslation('task');
  const bucket = resolveAutomationTaskStatusBucket(task);
  const enabled = isAutomationTaskEnabled(task);
  const scheduleLabel = formatAutomationScheduleLabel(task);

  const formatRelativeTime = (timestampMs?: number): string => {
    if (!timestampMs) return t('automation.card.neverRun', '尚未执行');
    const referenceMs = nowMs ?? timestampMs;
    const diffMs = Math.max(0, referenceMs - timestampMs);
    if (diffMs < 60_000) return t('automation.card.justRan', '刚刚执行');
    const mins = Math.floor(diffMs / 60_000);
    if (mins < 60) return t('automation.card.lastMinutesAgo', { count: mins, defaultValue: `上次 ${mins} 分钟前` });
    const hours = Math.floor(mins / 60);
    if (hours < 24) return t('automation.card.lastHoursAgo', { count: hours, defaultValue: `上次 ${hours} 小时前` });
    const days = Math.floor(hours / 24);
    return t('automation.card.lastDaysAgo', { count: days, defaultValue: `上次 ${days} 天前` });
  };

  const nextFireAt =
    typeof task.dispatchAt === 'number' && Number.isFinite(task.dispatchAt) && task.dispatchAt > 0
      ? task.dispatchAt
      : undefined;

  const statusText =
    bucket === 'running'
      ? t('automation.card.running', '运行中…')
      : bucket === 'paused'
        ? t('automation.card.paused', '已暂停')
        : nextFireAt
          ? t('automation.card.nextRun', {
              time: formatNextFireTime(nextFireAt),
              defaultValue: `下次 ${formatNextFireTime(nextFireAt)}`,
            })
          : formatRelativeTime(task.lastExecutedAt ?? task.lastExecution?.at);

  const ctaText = openLabel ?? t('automation.card.openChat', '单击对话');
  const trimmedSummary = summaryText.trim();

  return (
    <article
      role="button"
      tabIndex={0}
      data-automation-task-card={task.id}
      data-automation-task-status={bucket}
      data-automation-task-source={sourceKind ?? 'independent'}
      onClick={() => onOpenChat(task)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpenChat(task);
        }
      }}
      className={`automation-task-card group flex cursor-pointer flex-col justify-between rounded-xl p-4 text-left transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
        bucket === 'paused' ? 'automation-task-card--paused' : ''
      } ${busy ? 'opacity-65' : ''}`}
    >
      <div>
        {/* Top row: native status dot + task name + enable/pause switch */}
        <div className="flex items-start justify-between gap-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span
              aria-hidden="true"
              data-automation-status-dot={bucket}
              className={`automation-status-dot automation-status-dot--${bucket} h-2 w-2 shrink-0 rounded-full`}
            />
            <h3 className="min-w-0 flex-1 truncate text-sm font-semibold text-[var(--ink)]">
              {task.name}
            </h3>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label={
              enabled
                ? t('automation.card.pauseAria', { name: task.name, defaultValue: `暂停任务 ${task.name}` })
                : t('automation.card.enableAria', { name: task.name, defaultValue: `启用任务 ${task.name}` })
            }
            disabled={busy}
            data-automation-task-toggle={task.id}
            onClick={(event) => {
              event.stopPropagation();
              onToggleEnabled(task, !enabled);
            }}
            onKeyDown={(event) => {
              event.stopPropagation();
            }}
            className={`automation-toggle-switch relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:cursor-not-allowed ${
              enabled ? 'automation-toggle-switch--on' : 'automation-toggle-switch--off'
            }`}
          >
            <span
              className={`automation-toggle-thumb inline-block h-3.5 w-3.5 rounded-full transition-transform ${
                enabled ? 'translate-x-[18px]' : 'translate-x-[3px]'
              }`}
            />
          </button>
        </div>

        {/* Middle row: source attribution + schedule pill + model badge */}
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          {sourceLabel && (
            <span
              data-automation-source-badge={sourceKind ?? 'team'}
              className="inline-flex max-w-full items-center rounded-md border border-[var(--line-subtle)] bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium text-[var(--ink-secondary)]"
            >
              <span className="truncate">{sourceLabel}</span>
            </span>
          )}
          <span
            className={`automation-schedule-pill inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium ${
              bucket === 'running' ? 'automation-schedule-pill--running' : ''
            }`}
          >
            <ClockIcon className="h-3 w-3 shrink-0" />
            <span>{scheduleLabel}</span>
          </span>
          <span
            data-automation-model-badge={task.id}
            className="automation-model-pill inline-flex max-w-full items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium"
          >
            <HelperIcon className="h-3 w-3 shrink-0" />
            <span className="truncate">{modelLabel}</span>
          </span>
        </div>

        {/* Summary: 2-line clamp; omitted cleanly when empty (no placeholder dash) */}
        {trimmedSummary && (
          <p
            data-automation-card-summary={task.id}
            className="mt-3 line-clamp-2 text-xs leading-relaxed text-[var(--ink-secondary)]"
          >
            {trimmedSummary}
          </p>
        )}
      </div>

      {/* Bottom row: last/next status + action CTA */}
      <div className="mt-3.5 flex items-center justify-between gap-2 border-t border-[var(--line-subtle)] pt-2.5">
        <span
          className={`min-w-0 truncate text-xs ${
            bucket === 'running'
              ? 'font-medium text-[var(--accent)]'
              : 'text-[var(--ink-muted)]'
          }`}
        >
          {statusText}
        </span>

        <button
          type="button"
          data-automation-open-chat={task.id}
          onClick={(event) => {
            event.stopPropagation();
            onOpenChat(task);
          }}
          className="automation-task-chat-cta inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
        >
          <span>{ctaText}</span>
          <ArrowRightIcon className="h-3 w-3 transition-transform group-hover:translate-x-0.5" />
        </button>
      </div>
    </article>
  );
});
