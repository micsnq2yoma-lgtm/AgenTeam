import { memo } from 'react';
import { ArrowRightIcon, ClockIcon, HelperIcon } from '@/components/icons';
import type { Task } from '../../../shared/types/task';
import {
  formatAutomationScheduleLabel,
  isAutomationTaskEnabled,
  resolveAutomationTaskStatusBucket,
} from '@/features/task-center/automationTaskAgentService';

export interface AutomationTaskCardProps {
  task: Task;
  modelLabel: string;
  summaryText: string;
  busy?: boolean;
  onOpenChat: (task: Task) => void;
  onToggleEnabled: (task: Task, nextEnabled: boolean) => void;
}

function formatRelativeTime(timestampMs?: number): string {
  if (!timestampMs) return '尚未执行';
  const diffMs = Date.now() - timestampMs;
  if (diffMs < 60_000) return '刚刚执行';
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `上次 ${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `上次 ${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return `上次 ${days} 天前`;
}

export const AutomationTaskCard = memo(function AutomationTaskCard({
  task,
  modelLabel,
  summaryText,
  busy = false,
  onOpenChat,
  onToggleEnabled,
}: AutomationTaskCardProps) {
  const bucket = resolveAutomationTaskStatusBucket(task);
  const enabled = isAutomationTaskEnabled(task);
  const scheduleLabel = formatAutomationScheduleLabel(task);

  const statusText =
    bucket === 'running'
      ? '运行中...'
      : bucket === 'paused'
        ? '已暂停'
        : formatRelativeTime(task.lastExecutedAt ?? task.lastExecution?.at);

  return (
    <article
      role="button"
      tabIndex={0}
      data-automation-task-card={task.id}
      data-automation-task-status={bucket}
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
            aria-label={enabled ? `暂停任务 ${task.name}` : `启用任务 ${task.name}`}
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

        {/* Middle row: schedule pill + model badge */}
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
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

        {/* Summary: 2-line clamp */}
        <p className="mt-3 line-clamp-2 min-h-[2.5rem] text-xs leading-relaxed text-[var(--ink-secondary)]">
          {summaryText || '暂无任务指令摘要，单击卡片进入对话查看或调整。'}
        </p>
      </div>

      {/* Bottom row: last/next status + visible "单击对话 →" button tray */}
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
          <span>单击对话</span>
          <ArrowRightIcon className="h-3 w-3 transition-transform group-hover:translate-x-0.5" />
        </button>
      </div>
    </article>
  );
});
