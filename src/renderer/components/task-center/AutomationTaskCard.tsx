import { ruleTime, safeRuleText } from '@/features/task-center/automationDisplay';
import { memo, useState, useRef } from 'react';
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
  organizing?: boolean;
  onClassify: (task: Task, audience: 'user_automation' | 'internal_watcher', summary?: string) => Promise<boolean>;
  busy?: boolean;
  onOpenChat: (task: Task) => void;
  onToggleEnabled: (task: Task, nextEnabled: boolean) => void;
}

export const AutomationTaskCard = memo(function AutomationTaskCard({
  task,
  modelLabel,
  summaryText,
  sourceLabel,
  sourceKind,
  openLabel,
  organizing,
  onClassify,
  busy = false,
  onOpenChat,
  onToggleEnabled,
}: AutomationTaskCardProps) {
  const { t, i18n } = useTranslation('task');
  const [purpose, setPurpose] = useState<string | null>(null);
  const [showError, setShowError] = useState(false);
  const details = useRef<HTMLDialogElement>(null);
  const name = safeRuleText(task.name) || t('automation.rules.title');
  const bucket = resolveAutomationTaskStatusBucket(task);
  const enabled = isAutomationTaskEnabled(task);
  const scheduleLabel = formatAutomationScheduleLabel(task, i18n?.language);
  const next = task.nextExecutionAt ?? (task.executionMode === 'scheduled' ? task.dispatchAt : undefined);
  const statusText = bucket === 'running' ? t('automation.card.running')
    : bucket === 'paused' ? t('automation.card.paused') : t('automation.rules.scheduled');
  const error = task.lastExecution?.error ?? '';
  const lastResult = !task.lastExecution ? '' : task.lastExecution.success ? t('automation.rules.success')
    : /execution stopped|cancelled|aborted/i.test(error) ? t('automation.rules.stopped')
    : /usage limit|quota (?:exceeded|exhausted)|insufficient_quota/i.test(error) ? t('automation.rules.quota')
    : /429|rate.limit/i.test(error) ? t('automation.rules.limited')
    : /timed? ?out/i.test(error) ? t('automation.rules.timeout') : t('automation.rules.failed');

  const ctaText = openLabel ?? t('automation.card.openChat', '单击对话');
  const trimmedSummary = summaryText.trim();

  return (
    <article
      role={organizing ? undefined : "button"}
      tabIndex={organizing ? undefined : 0}
      data-automation-task-card={organizing ? undefined : task.id}
      data-automation-task-status={bucket}
      data-automation-task-source={sourceKind ?? 'independent'}
      onClick={organizing ? undefined : () => onOpenChat(task)}
      onKeyDown={(event) => {
        if (organizing || event.target !== event.currentTarget) return;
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
              {name}
            </h3>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label={
              enabled
                ? t('automation.card.pauseAria', { name: name, defaultValue: `暂停任务 ${name}` })
                : t('automation.card.enableAria', { name: name, defaultValue: `启用任务 ${name}` })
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
          {modelLabel && <span
            data-automation-model-badge={task.id}
            className="automation-model-pill inline-flex max-w-full items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium"
          >
            <HelperIcon className="h-3 w-3 shrink-0" />
            <span className="truncate">{modelLabel}</span>
          </span>}
        </div>

        <p data-automation-card-summary={task.id} className="mt-3 line-clamp-2 text-xs text-[var(--ink-secondary)]">
          {trimmedSummary || t('automation.rules.fallback', { team: sourceLabel })}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-[var(--ink-secondary)]">
          {enabled && next != null && <span>{t('automation.card.nextRun', { time: ruleTime(next, task.cronTimezone) })}</span>}
          {lastResult && <span>{lastResult}</span>}
          {error && !organizing && <>
            <button type="button" onClick={event => { event.stopPropagation(); setShowError(true); details.current?.showModal(); }}>
              {t('automation.rules.details')}
            </button>
            <dialog ref={details} onClose={() => setShowError(false)} onClick={event => event.stopPropagation()}
              className="m-auto max-h-[70vh] max-w-lg rounded-xl bg-[var(--paper)] p-5 text-[var(--ink)]">
              <pre className="whitespace-pre-wrap break-words">{showError && error}</pre>
              <button type="button" onClick={() => details.current?.close()}>{t('automation.rules.close')}</button>
            </dialog>
          </>}
          {organizing ? <>
            <button type="button" disabled={busy} onClick={() => void onClassify(task, 'user_automation')}>{t('automation.rules.claim')}</button>
            <button type="button" disabled={busy} onClick={() => void onClassify(task, 'internal_watcher')}>{t('automation.rules.background')}</button>
          </> : purpose === null ? (
            <button type="button" onClick={event => { event.stopPropagation(); setPurpose(trimmedSummary); }}>
              {trimmedSummary ? t('automation.rules.editSummary') : t('automation.rules.summary')}
            </button>
          ) : (
            <form className="flex w-full gap-2" onClick={event => event.stopPropagation()} onSubmit={event => {
              event.preventDefault();
              if (safeRuleText(purpose)) void onClassify(task, 'user_automation', purpose.trim()).then(saved => { if (saved) setPurpose(null); });
            }}>
              <input className="min-w-0 flex-1 rounded border border-[var(--line)] p-1" maxLength={180}
                aria-label={t('automation.rules.summary')} value={purpose} onChange={event => setPurpose(event.target.value)} />
              <button disabled={busy || !safeRuleText(purpose)}>{t('automation.rules.save')}</button>
              <button type="button" onClick={() => setPurpose(null)}>{t('automation.rules.cancel')}</button>
            </form>
          )}
        </div>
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

        {!organizing && <button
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
        </button>}
      </div>
    </article>
  );
});
