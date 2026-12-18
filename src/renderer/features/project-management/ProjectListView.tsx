import { memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  isProjectItemAlertable,
  isProjectItemOverdue,
  type ProjectItem,
} from '../../../shared/types/projectManagement';
import { getStatusMeta } from './ProjectGanttView';

export interface ProjectListViewProps {
  items: readonly ProjectItem[];
  activeDecisionId: string | null;
  selectedItemId: string | null;
  flashingItemId: string | null;
  showDone: boolean;
  onToggleShowDone: () => void;
  onSelectItem: (item: ProjectItem) => void;
}

export const ProjectListView = memo(function ProjectListView({
  items,
  activeDecisionId,
  selectedItemId,
  flashingItemId,
  showDone,
  onToggleShowDone,
  onSelectItem,
}: ProjectListViewProps) {
  const { t } = useTranslation('task');

  const { waitingItems, activeItems, doneItems } = useMemo(() => {
    const waiting: ProjectItem[] = [];
    const active: ProjectItem[] = [];
    const done: ProjectItem[] = [];
    for (const item of items) {
      if (item.status === 'done') {
        done.push(item);
      } else if (isProjectItemAlertable(item)) {
        waiting.push(item);
      } else {
        active.push(item);
      }
    }
    return { waitingItems: waiting, activeItems: active, doneItems: done };
  }, [items]);

  const renderRow = (item: ProjectItem, group: 'waiting' | 'active' | 'done') => {
    const overdue = isProjectItemOverdue(item);
    const meta = getStatusMeta(item.status, overdue, t);
    const isSelected =
      (group === 'waiting' && activeDecisionId === item.id) || selectedItemId === item.id;
    const isFlashing = flashingItemId === item.id;

    return (
      <button
        key={item.id}
        type="button"
        data-pm-list-row={item.id}
        data-pm-list-group={group}
        aria-current={isSelected ? 'true' : undefined}
        onClick={() => onSelectItem(item)}
        className={`group flex w-full items-center justify-between gap-3 border-b border-[var(--line-subtle)] px-4 py-3 text-left transition-colors last:border-b-0 ${
          isFlashing ? 'pm-row-flash' : ''
        } ${
          isSelected
            ? 'bg-[var(--paper-inset)]'
            : 'bg-transparent hover:bg-[var(--paper-inset)]/55'
        }`}
      >
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <span
            aria-hidden="true"
            className="mt-1.5 h-2 w-2 shrink-0 rounded-full"
            style={{ backgroundColor: meta.dotColor }}
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span
                className={`min-w-0 truncate text-sm font-medium ${
                  group === 'done'
                    ? 'text-[var(--ink-muted)] line-through decoration-[var(--line)]'
                    : 'text-[var(--ink)]'
                }`}
              >
                {item.title}
              </span>
              {item.isBackgroundAutomation && (
                <span className="shrink-0 rounded-md border border-[var(--line-subtle)] bg-[var(--paper)] px-1.5 py-0.5 text-xs text-[var(--ink-muted)]">
                  {t('projectManagement.automation')}
                </span>
              )}
            </div>
            {group === 'waiting' && item.blockerNote && (
              <p className="mt-0.5 truncate text-xs text-[var(--ink-secondary)]">
                {item.blockerNote}
              </p>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2.5">
          <span className="max-w-[120px] truncate rounded-md bg-[var(--paper-inset)] px-2 py-0.5 text-xs text-[var(--ink-secondary)]">
            {item.teamName}
          </span>
          <span
            className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-xs font-medium tabular-nums ${meta.badgeClass}`}
          >
            {!overdue && item.status === 'in_progress'
              ? `${meta.label} ${item.progressPercent}%`
              : meta.label}
          </span>
          <span
            className={`w-[78px] shrink-0 text-right text-xs tabular-nums ${
              overdue ? 'font-medium text-[var(--accent)]' : 'text-[var(--ink-muted)]'
            }`}
          >
            {item.dueDate}
          </span>
        </div>
      </button>
    );
  };

  return (
    <div
      data-project-list-view
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto rounded-xl border border-[var(--line-subtle)] bg-[var(--paper-elevated)]"
    >
      {waitingItems.length > 0 && (
        <section data-pm-list-section="waiting" className="border-b border-[var(--line-subtle)] last:border-b-0">
          <header className="flex items-center justify-between border-b border-[var(--line-subtle)] bg-[var(--paper-inset)]/55 px-4 py-2">
            <span className="flex items-center gap-2 text-xs font-medium text-[var(--ink)]">
              <span aria-hidden="true" className="h-2 w-2 rounded-full bg-[var(--accent)]" />
              {t('projectManagement.listGroupWaiting')}
            </span>
            <span className="text-xs font-medium tabular-nums text-[var(--accent)]">
              {waitingItems.length}
            </span>
          </header>
          <div>{waitingItems.map((item) => renderRow(item, 'waiting'))}</div>
        </section>
      )}

      {activeItems.length > 0 && (
        <section data-pm-list-section="active" className="border-b border-[var(--line-subtle)] last:border-b-0">
          <header className="flex items-center justify-between border-b border-[var(--line-subtle)] bg-[var(--paper-inset)]/40 px-4 py-2">
            <span className="text-xs font-medium text-[var(--ink-secondary)]">
              {t('projectManagement.listGroupActive')}
            </span>
            <span className="text-xs tabular-nums text-[var(--ink-muted)]">
              {activeItems.length}
            </span>
          </header>
          <div>{activeItems.map((item) => renderRow(item, 'active'))}</div>
        </section>
      )}

      {doneItems.length > 0 && (
        <section data-pm-list-section="done" data-pm-list-done-archive>
          <button
            type="button"
            data-pm-list-done-toggle
            aria-expanded={showDone}
            onClick={onToggleShowDone}
            className="flex w-full items-center justify-between border-b border-[var(--line-subtle)] bg-[var(--paper-inset)]/35 px-4 py-2 text-left text-xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--paper-inset)]/65"
          >
            <span className="flex items-center gap-1.5">
              <span className="text-[var(--ink-muted)]">{showDone ? '▾' : '▸'}</span>
              <span>{t('projectManagement.archive', { total: doneItems.length })}</span>
            </span>
            <span className="text-xs text-[var(--ink-muted)]">
              {showDone ? t('projectManagement.collapse') : t('projectManagement.expand')}
            </span>
          </button>
          {showDone && <div>{doneItems.map((item) => renderRow(item, 'done'))}</div>}
        </section>
      )}
    </div>
  );
});
