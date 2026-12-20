import { useTranslation } from 'react-i18next';
import { memo } from 'react';
import {
  isProjectItemOverdue,
  type ProjectItem,
  type ProjectItemStatus,
} from '../../../shared/types/projectManagement';
import { getStatusMeta } from './ProjectGanttView';

export interface ProjectKanbanViewProps {
  items: readonly ProjectItem[];
  selectedItemId: string | null;
  onSelectItem: (item: ProjectItem) => void;
  onChangeStatus: (item: ProjectItem, nextStatus: ProjectItemStatus) => void;
}

interface KanbanColumnDef {
  id: string;
  title: string;
  targetStatus: ProjectItemStatus;
  match: (item: ProjectItem) => boolean;
}

export const ProjectKanbanView = memo(function ProjectKanbanView({
  items,
  selectedItemId,
  onSelectItem,
  onChangeStatus,
}: ProjectKanbanViewProps) {
  const { t } = useTranslation('task');
  const KANBAN_COLUMNS: readonly KanbanColumnDef[] = [
    {
      id: 'waiting',
      title: '⏳ ' + t('projectManagement.waiting'),
      targetStatus: 'waiting_user',
      match: (item) =>
        item.status === 'waiting_user'
        || item.status === 'due_soon'
        || (item.status !== 'done' && isProjectItemOverdue(item)),
    },
    {
      id: 'in_progress',
      title: '🔥 ' + t('projectManagement.progress'),
      targetStatus: 'in_progress',
      match: (item) => item.status === 'in_progress' && !isProjectItemOverdue(item),
    },
    {
      id: 'paused',
      title: '⏸ ' + t('projectManagement.paused'),
      targetStatus: 'paused',
      match: (item) => item.status === 'paused' && !isProjectItemOverdue(item),
    },
    {
      id: 'done',
      title: '✅ ' + t('projectManagement.done'),
      targetStatus: 'done',
      match: (item) => item.status === 'done',
    },
  ];
  return (
    <div
      className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-auto md:grid-cols-2 xl:grid-cols-4"
      data-project-kanban-view
    >
      {KANBAN_COLUMNS.map((column) => {
        const colItems = items.filter(column.match);
        return (
          // No definite min-height on the grid item: it would replace the automatic
          // content-based minimum size and let the grid row shrink below the cards,
          // painting over the next row (DEF-015). Keep the height floor on the body,
          // and use flex-auto (basis: auto) rather than flex-1 (basis: 0%) so the
          // body still contributes its card content to the column's intrinsic height
          // while growing to fill the column when the grid row stretches.
          <section
            key={column.id}
            data-kanban-column={column.id}
            className="flex flex-col rounded-xl border border-[var(--line-subtle)] bg-[var(--paper-inset)]/50 p-3"
          >
            <header className="mb-2.5 flex items-center justify-between px-1">
              <h3 className="text-xs font-medium text-[var(--ink)]">{column.title}</h3>
              <span className="rounded-full bg-[var(--paper-elevated)] px-2 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
                {colItems.length}
              </span>
            </header>

            <div data-kanban-column-body className="flex min-h-[240px] flex-auto flex-col gap-2">
              {colItems.length === 0 ? (
                <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-[var(--line)] p-4 text-xs text-[var(--ink-muted)]">
                  {t('projectManagement.empty')}
                </div>
              ) : (
                colItems.map((item) => {
                  const overdue = isProjectItemOverdue(item);
                  const meta = getStatusMeta(item.status, overdue, t);
                  const isSelected = selectedItemId === item.id;
                  return (
                    <article
                      key={item.id}
                      data-kanban-card={item.id}
                      className={`flex flex-col gap-2 rounded-xl border bg-[var(--paper-elevated)] p-3 shadow-xs transition-all ${
                        isSelected
                          ? 'border-[var(--accent)] ring-1 ring-[var(--accent)]/40'
                          : 'border-[var(--line-subtle)] hover:border-[var(--line)]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => onSelectItem(item)}
                        className="flex flex-col gap-1.5 text-left"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate rounded-md bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs font-medium text-[var(--ink-secondary)]">
                            {item.teamName}
                          </span>
                          <span
                            className={`shrink-0 rounded-full border px-2 py-0.5 text-xs font-medium ${meta.badgeClass}`}
                          >
                            {meta.label}
                          </span>
                        </div>
                        <div className="text-xs font-medium leading-snug text-[var(--ink)]">
                          {item.title}
                        </div>
                        {item.blockerNote && (
                          <p className="line-clamp-2 text-xs text-[var(--ink-secondary)]">
                            {item.blockerNote}
                          </p>
                        )}
                      </button>

                      <div className="flex items-center justify-between gap-2 border-t border-[var(--line-subtle)] pt-2 text-xs text-[var(--ink-muted)]">
                        <span className={overdue ? 'font-medium text-[var(--accent)]' : ''}>
                          {t('projectManagement.due', { date: item.dueDate })}
                        </span>
                        <div className="flex items-center gap-1">
                          {item.status !== 'in_progress' && item.status !== 'done' && (
                            <button
                              type="button"
                              onClick={() => onChangeStatus(item, 'in_progress')}
                              className="rounded-md border border-[var(--line)] bg-[var(--paper)] px-1.5 py-0.5 text-xs font-medium text-[var(--ink-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
                            >
                              {t('projectManagement.advance')}
                            </button>
                          )}
                          {item.status !== 'done' && (
                            <button
                              type="button"
                              onClick={() => onChangeStatus(item, 'done')}
                              className="rounded-md border border-[var(--line)] bg-[var(--paper)] px-1.5 py-0.5 text-xs font-medium text-[var(--ink-secondary)] hover:border-[var(--success)] hover:text-[var(--success)]"
                            >
                              {t('projectManagement.finish')}
                            </button>
                          )}
                        </div>
                      </div>
                    </article>
                  );
                })
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
});
