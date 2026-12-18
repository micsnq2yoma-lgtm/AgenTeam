import { useTranslation } from 'react-i18next';
import { memo, useState } from 'react';
import CustomSelect from '@/components/CustomSelect';
import {
  isProjectItemAlertable,
  isProjectItemOverdue,
  type ProjectItem,
  type ProjectItemStatus,
} from '../../../shared/types/projectManagement';
import { getStatusMeta } from './ProjectGanttView';

export interface ProjectDetailDrawerProps {
  item: ProjectItem;
  busy: boolean;
  canJumpToLeader: boolean;
  onClose: () => void;
  onJumpToLeader: (item: ProjectItem) => void;
  onAcknowledge: (item: ProjectItem) => void;
  onSnooze: (item: ProjectItem, minutes: number) => void;
  onChangeStatus: (item: ProjectItem, nextStatus: ProjectItemStatus) => void;
  onToggleReminder: (item: ProjectItem, enabled: boolean) => void;
  onDelete: (item: ProjectItem) => void;
}

export const ProjectDetailDrawer = memo(function ProjectDetailDrawer({
  item,
  busy,
  canJumpToLeader,
  onClose,
  onJumpToLeader,
  onAcknowledge,
  onSnooze,
  onChangeStatus,
  onToggleReminder,
  onDelete,
}: ProjectDetailDrawerProps) {
  const { t } = useTranslation('task');
  const STATUS_OPTIONS: readonly { value: ProjectItemStatus; label: string }[] = [
    { value: 'waiting_user', label: t('projectManagement.waiting') },
    { value: 'in_progress', label: t('projectManagement.progress') },
    { value: 'due_soon', label: t('projectManagement.soon') },
    { value: 'paused', label: t('projectManagement.paused') },
    { value: 'done', label: t('projectManagement.done') },
  ];
  const [renderedAtMs] = useState(() => Date.now());
  const overdue = isProjectItemOverdue(item);
  const meta = getStatusMeta(item.status, overdue, t);
  const needsAck = isProjectItemAlertable(item);
  const isAutoSynced = Boolean(item.autoKey && item.source && item.source !== 'manual');

  return (
    <aside
      data-project-detail-drawer={item.id}
      aria-label={t('projectManagement.details')}
      className="flex h-full w-[356px] shrink-0 flex-col border-l border-[var(--line)] bg-[var(--paper-elevated)] shadow-lg"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3 border-b border-[var(--line-subtle)] px-5 py-4">
        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
            <span className="truncate rounded-md bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium text-[var(--ink-secondary)]">
              {item.teamName}
            </span>
            <span
              className={`shrink-0 rounded-full border px-2 py-0.5 text-xs font-medium ${meta.badgeClass}`}
            >
              {meta.label}
            </span>
            {isAutoSynced && (
              <span
                data-pm-auto-badge
                className="shrink-0 rounded-full border border-[var(--line)] bg-[var(--paper)] px-2 py-0.5 text-xs font-medium text-[var(--ink-muted)]"
              >
                {t('projectManagement.synced')}
              </span>
            )}
          </div>
          <h2 className="text-sm font-medium leading-snug text-[var(--ink)]">
            {item.title}
          </h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('projectManagement.closeDetails')}
          className="rounded-lg p-1 text-xs text-[var(--ink-muted)] hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
        >
          ✕
        </button>
      </div>

      {/* Scrollable Body */}
      <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-5 py-4 text-xs">
        {/* Blocker callout */}
        {item.blockerNote && (
          <div className="rounded-xl border border-[color-mix(in_srgb,var(--accent)_35%,var(--line))] bg-[var(--accent-warm-subtle)] p-3">
            <div className="mb-1 text-xs font-medium text-[var(--accent)]">
              {item.source === 'auto-task' && item.status !== 'waiting_user' ? t('projectManagement.source') : t('projectManagement.blocker')}
            </div>
            <p className="leading-relaxed text-[var(--ink)]">{item.blockerNote}</p>
          </div>
        )}

        {/* Quick Status + Schedule Grid */}
        <div className="grid grid-cols-2 gap-3 rounded-xl border border-[var(--line-subtle)] bg-[var(--paper)] p-3">
          <div>
            <div className="mb-1 text-xs text-[var(--ink-muted)]">{t('projectManagement.status')}</div>
            <CustomSelect
              value={item.status}
              options={STATUS_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label }))}
              disabled={busy}
              onChange={(val) => onChangeStatus(item, val as ProjectItemStatus)}
              size="sm"
            />
          </div>
          <div>
            <div className="mb-1 text-xs text-[var(--ink-muted)]">{t('projectManagement.completion')}</div>
            <div className="flex h-[28px] items-center gap-2">
              <div className="h-2 flex-1 overflow-hidden rounded-full bg-[var(--paper-inset)]">
                <div
                  className="h-full rounded-full bg-[var(--accent)]"
                  style={{ width: `${item.progressPercent}%` }}
                />
              </div>
              <span className="font-medium text-[var(--ink)]">{item.progressPercent}%</span>
            </div>
          </div>
          <div>
            <div className="mb-0.5 text-xs text-[var(--ink-muted)]">{t('projectManagement.start')}</div>
            <div className="font-medium text-[var(--ink)]">{item.startDate}</div>
          </div>
          <div>
            <div className="mb-0.5 text-xs text-[var(--ink-muted)]">{t('projectManagement.deadline')}</div>
            <div className={`font-medium ${overdue ? 'text-[var(--accent)]' : 'text-[var(--ink)]'}`}>
              {item.dueDate}
              {overdue ? t('projectManagement.lateMark') : ''}
            </div>
          </div>
        </div>

        {/* Desktop Reminder Switch */}
        <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--line-subtle)] bg-[var(--paper)] px-3.5 py-2.5">
          <div>
            <div className="font-medium text-[var(--ink)]">{t('projectManagement.notifications')}</div>
            <div className="text-xs text-[var(--ink-muted)]">
              {t('projectManagement.threshold', { hours: item.remindAfterHours })}
            </div>
            {item.snoozedUntil && Date.parse(item.snoozedUntil) > renderedAtMs && (
              <div className="mt-1 text-xs font-medium text-[var(--accent)]">
                {t('projectManagement.snoozed', { time: new Date(item.snoozedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) })}
              </div>
            )}
          </div>
          <input
            type="checkbox"
            aria-label={t('projectManagement.notifications')}
            checked={item.reminderEnabled}
            disabled={busy}
            onChange={(e) => onToggleReminder(item, e.target.checked)}
            className="h-4 w-4 accent-[var(--accent)]"
          />
        </div>

        {/* Artifact Path */}
        {item.artifactPath && (
          <div className="rounded-xl border border-[var(--line-subtle)] bg-[var(--paper)] p-3">
            <div className="mb-1 text-xs text-[var(--ink-muted)]">{t('projectManagement.artifacts')}</div>
            <div className="break-all font-mono text-xs text-[var(--ink-secondary)]">
              {item.artifactPath}
            </div>
          </div>
        )}

        {/* Recent Updates */}
        <div className="flex flex-col gap-2">
          <div className="text-xs font-medium text-[var(--ink-secondary)]">
            {t('projectManagement.updates', { total: item.updates.length })}
          </div>
          {item.updates.length === 0 ? (
            <div className="rounded-lg border border-dashed border-[var(--line)] p-3 text-center text-xs text-[var(--ink-muted)]">
              {t('projectManagement.noUpdates')}
            </div>
          ) : (
            <ul className="flex flex-col gap-2">
              {item.updates.slice(0, 8).map((upd) => (
                <li
                  key={upd.id}
                  className="rounded-lg border border-[var(--line-subtle)] bg-[var(--paper)] px-3 py-2"
                >
                  <div className="text-xs text-[var(--ink)]">{upd.text}</div>
                  <div className="mt-1 text-xs text-[var(--ink-muted)]">
                    {upd.author ? `${upd.author} · ` : ''}
                    {new Date(upd.createdAt).toLocaleString()}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {/* Action Footer */}
      <div className="flex flex-col gap-2 border-t border-[var(--line-subtle)] bg-[var(--paper)] px-5 py-3.5">
        {canJumpToLeader && (
          <button
            type="button"
            disabled={busy}
            onClick={() => onJumpToLeader(item)}
            className="flex h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--ink)] px-3 text-xs font-medium text-[var(--paper)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <span>{isAutoSynced ? t('projectManagement.chat') : t('projectManagement.ownerChat')}</span>
          </button>
        )}

        <div className="grid grid-cols-2 gap-2">
          {needsAck && (
            <button
              type="button"
              disabled={busy}
              onClick={() => onAcknowledge(item)}
              className="flex h-8 items-center justify-center rounded-lg border border-[color-mix(in_srgb,var(--accent)_40%,var(--line))] bg-[var(--accent-warm-subtle)] px-2.5 text-xs font-medium text-[var(--accent)] hover:brightness-97 disabled:opacity-45"
            >
              {t('projectManagement.confirm')}
            </button>
          )}
          <button
            type="button"
            disabled={busy || item.status === 'done'}
            onClick={() => onSnooze(item, 30)}
            className={`flex h-8 items-center justify-center rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-2.5 text-xs font-medium text-[var(--ink-secondary)] hover:border-[var(--accent)] hover:text-[var(--ink)] disabled:opacity-45 ${
              needsAck ? '' : 'col-span-2'
            }`}
          >
            {t('projectManagement.snooze')}
          </button>
        </div>

        <button
          type="button"
          disabled={busy}
          onClick={() => onDelete(item)}
          className="mt-0.5 text-center text-xs font-medium text-[var(--ink-muted)] hover:text-[var(--error)] disabled:opacity-45"
        >
          {isAutoSynced ? t('projectManagement.hide') : t('projectManagement.delete')}
        </button>
      </div>
    </aside>
  );
});
