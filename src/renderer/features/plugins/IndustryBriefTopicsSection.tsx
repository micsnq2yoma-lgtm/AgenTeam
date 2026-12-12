import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { taskDelete, taskList, taskRerun, taskRun, taskUpdateStatus } from '@/api/taskCenter';
import ConfirmDialog from '@/components/ConfirmDialog';
import { CheckIcon, CopyIcon, TrashIcon } from '@/components/icons';
import { extractErrorMessage } from '@/components/task-center/errors';
import { useToast } from '@/components/Toast';
import { copyPlainText } from '@/utils/clipboard';
import type { Task } from '../../../shared/types/task';
import { INDUSTRY_BRIEF_TASK_TAG } from '../../../shared/unifiedPlugin';
import { PluginSwitch } from './pluginVisuals';

const TASK_NAME_PREFIX = /^行业简报\s*[·・:：-]\s*/u;

/** Topic name shown in the list: the Task name without the Skill's fixed prefix. */
export function briefTopicName(task: Pick<Task, 'name'>): string {
  return task.name.replace(TASK_NAME_PREFIX, '').trim() || task.name;
}

/**
 * Compact schedule label. Daily `M H * * *` crons read as a time of day;
 * anything else falls back to the raw expression or interval.
 */
export function briefScheduleLabel(
  task: Pick<Task, 'cronExpression' | 'intervalMinutes'>,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const cron = task.cronExpression?.trim();
  if (cron) {
    const daily = cron.match(/^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/);
    if (daily) {
      const time = `${daily[2].padStart(2, '0')}:${daily[1].padStart(2, '0')}`;
      return t('plugins.hub.industryBrief.daily', { time });
    }
    return cron;
  }
  if (task.intervalMinutes) return t('plugins.hub.industryBrief.every', { minutes: task.intervalMinutes });
  return '';
}

const ACTIVE_STATUSES = new Set<Task['status']>(['running']);
const HIDDEN_STATUSES = new Set<Task['status']>(['archived', 'deleted', 'done']);

export function IndustryBriefTopicsSection() {
  const { t, i18n } = useTranslation('settings');
  const toast = useToast();
  // Ref keeps reload/act identities stable even if the provider value changes.
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Task | null>(null);
  const [copied, setCopied] = useState(false);
  const mounted = useRef(true);
  const prompt = t('plugins.hub.industryBrief.prompt');

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const copyPrompt = useCallback(async () => {
    try {
      await copyPlainText(prompt);
      if (mounted.current) setCopied(true);
    } catch (error) {
      toastRef.current.error(extractErrorMessage(error));
    }
  }, [prompt]);

  const reload = useCallback(async () => {
    try {
      const list = await taskList({ tag: INDUSTRY_BRIEF_TASK_TAG });
      if (!mounted.current) return;
      setTasks(
        list
          .filter((task) => !HIDDEN_STATUSES.has(task.status))
          .sort((a, b) => a.createdAt - b.createdAt),
      );
    } catch (error) {
      if (!mounted.current) return;
      setTasks([]);
      toastRef.current.error(extractErrorMessage(error));
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void reload();
    return () => {
      mounted.current = false;
    };
  }, [reload]);

  const act = useCallback(
    async (task: Task, action: () => Promise<unknown>) => {
      setBusyId(task.id);
      try {
        await action();
        await reload();
      } catch (error) {
        toastRef.current.error(extractErrorMessage(error));
      } finally {
        if (mounted.current) setBusyId(null);
      }
    },
    [reload],
  );

  const toggle = useCallback(
    (task: Task, next: boolean) =>
      act(task, () => {
        if (!next) {
          return taskUpdateStatus({ id: task.id, status: 'stopped' });
        }
        if (task.status === 'todo' || task.status === 'running') {
          return taskRun(task.id);
        }
        return taskRerun(task.id);
      }),
    [act],
  );

  const confirmDelete = useCallback(() => {
    const task = deleteTarget;
    setDeleteTarget(null);
    if (task) void act(task, () => taskDelete(task.id));
  }, [act, deleteTarget]);

  const list = tasks ?? [];

  return (
    <section
      className="rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-3.5"
      aria-label={t('plugins.hub.industryBrief.title')}
      data-industry-brief-topics
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-[var(--ink-muted)]">
          {t('plugins.hub.industryBrief.title')}
        </h3>
        <span className="rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
          {list.length}
        </span>
      </div>

      {list.length > 0 && (
        <ul className="mt-2.5 space-y-2">
          {list.map((task) => {
            const active = ACTIVE_STATUSES.has(task.status);
            const blocked = task.status === 'blocked';
            const name = briefTopicName(task);
            const meta = [
              briefScheduleLabel(task, t),
              task.lastExecutedAt
                ? t('plugins.hub.industryBrief.lastRun', {
                  date: new Date(task.lastExecutedAt).toLocaleDateString(i18n.language),
                })
                : null,
            ].filter(Boolean).join(' · ');
            return (
              <li
                key={task.id}
                className="flex items-center gap-2 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2.5"
              >
                <span
                  aria-hidden="true"
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    blocked ? 'bg-[var(--warning)]' : active ? 'bg-[var(--success)]' : 'bg-[var(--ink-subtle)]'
                  }`}
                />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-[var(--ink)]">{name}</p>
                  {(meta || blocked) && (
                    <p className="truncate text-xs text-[var(--ink-muted)]">
                      {blocked ? (
                        <span className="text-[var(--warning)]">{t('plugins.hub.industryBrief.blocked')}</span>
                      ) : meta}
                    </p>
                  )}
                </div>
                <PluginSwitch
                  checked={active}
                  disabled={busyId === task.id}
                  ariaLabel={t('plugins.hub.industryBrief.enabledLabel', { name })}
                  onChange={(next) => void toggle(task, next)}
                />
                <button
                  type="button"
                  disabled={busyId === task.id}
                  aria-label={t('plugins.hub.industryBrief.delete', { name })}
                  title={t('plugins.hub.industryBrief.delete', { name })}
                  onClick={() => setDeleteTarget(task)}
                  className="shrink-0 rounded-md p-1 text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--error)] disabled:opacity-50"
                >
                  <TrashIcon className="h-3.5 w-3.5" />
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <div
        className="mt-2.5 flex items-start gap-2 rounded-lg bg-[var(--paper-inset)] px-3 py-2.5"
        data-industry-brief-prompt
      >
        <p className="min-w-0 flex-1 select-text text-xs leading-relaxed text-[var(--ink-secondary)]">{prompt}</p>
        <button
          type="button"
          aria-label={t('plugins.hub.industryBrief.copyPrompt')}
          title={copied ? t('plugins.hub.industryBrief.copied') : t('plugins.hub.industryBrief.copyPrompt')}
          onClick={() => void copyPrompt()}
          className="shrink-0 rounded-md p-1 text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
        >
          {copied
            ? <CheckIcon className="h-3.5 w-3.5 text-[var(--success)]" />
            : <CopyIcon className="h-3.5 w-3.5" />}
        </button>
      </div>

      {deleteTarget && (
        <ConfirmDialog
          title={t('plugins.hub.industryBrief.deleteTitle')}
          message={t('plugins.hub.industryBrief.deleteConfirm', { name: briefTopicName(deleteTarget) })}
          confirmText={t('plugins.hub.industryBrief.deleteAction')}
          confirmVariant="danger"
          onConfirm={confirmDelete}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
    </section>
  );
}
