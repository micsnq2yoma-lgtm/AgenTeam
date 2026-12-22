import { ArtifactPanel } from './ArtifactPanel';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  isExecutableDeliverablePath,
  openMatterDeliverable,
} from '@/api/matterClient';
import CustomSelect from '@/components/CustomSelect';
import {
  ArchiveIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  ExternalIcon,
  FolderOpenIcon,
  PlusIcon,
  UndoIcon,
} from '@/components/icons';
import type {
  MatterDeliverable,
  MatterDeliverableInput,
  MatterRecord,
} from '../../../shared/types/matter';
import type { Task } from '../../../shared/types/task';

export interface MatterDetailDrawerProps {
  matter: MatterRecord | null;
  teamNameById: ReadonlyMap<string, string>;
  employeeNameById: ReadonlyMap<string, string>;
  watcherTasksById: ReadonlyMap<string, Task>;
  busy: boolean;
  onRevision?: (id: string) => void;
  onClose: () => void;
  onJumpToSource: (sessionId: string, messageId?: string) => void;
  onAddDeliverable: (matter: MatterRecord, deliverable: MatterDeliverableInput) => Promise<void>;
  onMarkDeliverableUnavailable: (matter: MatterRecord, deliverableId: string) => Promise<void>;
  onDeliver: (matter: MatterRecord) => Promise<void>;
  onAccept: (matter: MatterRecord) => Promise<void>;
  onArchive: (matter: MatterRecord) => Promise<void>;
  onUndo: (matter: MatterRecord, targetRevision: number) => Promise<void>;
  onNotify: (kind: 'info' | 'warning' | 'error', message: string) => void;
}

function formatShortTime(tsMs: number | null): string {
  if (!tsMs) return '';
  try {
    return new Date(tsMs).toLocaleString(undefined, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function formatSizeBytes(bytes: number | null): string {
  if (bytes === null || bytes === undefined || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function MatterDetailDrawer({
  matter,
  teamNameById,
  employeeNameById,
  watcherTasksById,
  busy,
  onRevision,
  onClose,
  onJumpToSource,
  onAddDeliverable,
  onMarkDeliverableUnavailable,
  onDeliver,
  onAccept,
  onArchive,
  onUndo,
  onNotify,
}: MatterDetailDrawerProps) {
  const { t } = useTranslation('task');
  const [processOpen, setProcessOpen] = useState(false);
  const [addingDeliverable, setAddingDeliverable] = useState(false);
  const [delivKind, setDelivKind] = useState<MatterDeliverableInput['kind']>('local_file');
  const [delivLabel, setDelivLabel] = useState('');
  const [delivPath, setDelivPath] = useState('');

  if (!matter) return null;

  const teamName = teamNameById.get(matter.teamId) ?? matter.teamId;
  const ownerName = employeeNameById.get(matter.ownerEmployeeId) ?? matter.ownerEmployeeId;
  const participantNames = matter.participantEmployeeIds
    .filter((id) => id !== matter.ownerEmployeeId)
    .map((id) => employeeNameById.get(id) ?? id);

  const canDeliver = matter.status === 'in_progress' && matter.deliverables.length > 0 &&
    matter.deliverables.every(d => !d.stale && (!matter.reviewGate?.enabled ||
      (!d.pendingReview && d.reviews?.at(-1)?.verdict === 'PASS' && !d.reviews.at(-1)?.stale)));
  const canAccept =
    matter.status === 'in_progress'
    && matter.requireHumanAcceptance
    && !matter.acceptedAtMs;
  const canArchive = matter.status !== 'archived' && matter.status !== 'needs_me';
  const latestUndoStep = matter.undoHistory[matter.undoHistory.length - 1] ?? null;

  const handleOpenDeliverable = async (item: MatterDeliverable) => {
    const result = await openMatterDeliverable(item);
    if (result.action === 'blocked_executable') {
      onNotify('warning', t('matter.deliverableBlockedExec'));
    } else if (result.action === 'invalid_url') {
      onNotify('warning', t('matter.deliverableInvalidUrl'));
    } else if (result.action === 'unavailable') {
      onNotify('warning', t('matter.deliverableUnavailable'));
    }
  };

  const handleSubmitDeliverable = async () => {
    const label = delivLabel.trim();
    const pathOrUrl = delivPath.trim();
    if (!label || !pathOrUrl) return;
    const previous = matter.deliverables.find(item => item.kind === delivKind && item.pathOrUrl === pathOrUrl);
    await onAddDeliverable(matter, {
      id: previous?.id ?? `deliv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      kind: delivKind,
      label,
      pathOrUrl,
      required: true,
      version: (previous?.version ?? 0) + 1,
    });
    setDelivLabel('');
    setDelivPath('');
    setAddingDeliverable(false);
  };

  return (
    <aside
      data-matter-detail-drawer
      className="flex h-full w-96 shrink-0 flex-col border-l border-[var(--line)] bg-[var(--paper-elevated)] shadow-lg"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3 border-b border-[var(--line)] px-4 py-3.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="rounded-md bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium text-[var(--ink-secondary)]">
              {t(`matter.status.${matter.status}`)}
            </span>
            {matter.acceptedAtMs && (
              <span
                data-matter-accepted-badge
                className="inline-flex items-center gap-1 rounded-md bg-[var(--success)]/12 px-2 py-0.5 text-xs font-medium text-[var(--success)]"
              >
                <CheckIcon className="h-3 w-3" />
                {t('matter.accepted')}
              </span>
            )}
          </div>
          <h3 className="mt-1.5 text-sm font-semibold text-[var(--ink)]">{matter.title}</h3>
          <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
            {teamName} · {ownerName}
            {participantNames.length > 0 ? ` + ${participantNames.join('、')}` : ''}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('matter.closeDrawer')}
          className="rounded-lg p-1 text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
        >
          <CloseIcon className="h-4 w-4" />
        </button>
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
        {/* Progress summary */}
        <section className="space-y-1">
          <div className="text-xs font-medium text-[var(--ink-muted)]">{t('matter.drawer.progress')}</div>
          <p className="rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm text-[var(--ink)]">
            {matter.progressSummary.trim() || t('matter.drawer.noProgress')}
          </p>
        </section>

        {matter.sourceAnchor.quote ? (
        <section className="space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-[var(--ink-muted)]">{t('matter.drawer.sourceQuote')}</span>
            {matter.sourceAnchor.sessionId && (
              <button
                type="button"
                data-matter-source-jump
                onClick={() => onJumpToSource(matter.sourceAnchor.sessionId, matter.sourceAnchor.messageId)}
                className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent)] hover:underline"
              >
                <ExternalIcon className="h-3 w-3" />
                {t('matter.jumpToSource')}
              </button>
            )}
          </div>
          <blockquote className="rounded-xl border border-[var(--line)] bg-[var(--paper-inset)]/60 px-3 py-2 text-xs leading-relaxed text-[var(--ink-secondary)]">
            {matter.sourceAnchor.quote}
          </blockquote>
        </section>
        ) : matter.sourceAnchor.sessionId ? (
          <button type="button" onClick={() => onJumpToSource(matter.sourceAnchor.sessionId)}
            className="text-xs text-[var(--accent)]">{t('matter.backChat')}</button>
        ) : null}

        {/* Deliverables */}
        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-[var(--ink-muted)]">
              {t('matter.drawer.deliverables')} ({matter.deliverables.length})
            </span>
            {matter.status !== 'archived' && matter.status !== 'delivered' && (
              <button
                type="button"
                disabled={busy}
                onClick={() => setAddingDeliverable((v) => !v)}
                className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent)] hover:underline disabled:opacity-50"
              >
                <PlusIcon className="h-3 w-3" />
                {t('matter.addDeliverable')}
              </button>
            )}
          </div>

          {addingDeliverable && (
            <div className="space-y-2 rounded-xl border border-[var(--line)] bg-[var(--paper)] p-3">
              <div className="flex gap-2">
                <CustomSelect
                  size="sm"
                  value={delivKind}
                  onChange={(v) => setDelivKind(v as MatterDeliverableInput['kind'])}
                  options={[
                    { value: 'local_file', label: t('matter.deliverableKind.local_file') },
                    { value: 'image', label: t('matter.deliverableKind.image') },
                    { value: 'url', label: t('matter.deliverableKind.url') },
                    { value: 'pr', label: t('matter.deliverableKind.pr') },
                  ]}
                  className="w-28 shrink-0"
                />
                <input
                  type="text"
                  value={delivLabel}
                  onChange={(e) => setDelivLabel(e.target.value)}
                  placeholder={t('matter.deliverableLabelPlaceholder')}
                  className="min-w-0 flex-1 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-2.5 py-1 text-xs text-[var(--ink)]"
                />
              </div>
              <input
                type="text"
                value={delivPath}
                onChange={(e) => setDelivPath(e.target.value)}
                placeholder={t('matter.deliverablePathPlaceholder')}
                className="w-full rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-2.5 py-1 text-xs text-[var(--ink)]"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setAddingDeliverable(false)}
                  className="rounded-lg px-2.5 py-1 text-xs text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]"
                >
                  {t('matter.cancel')}
                </button>
                <button
                  type="button"
                  disabled={busy || !delivLabel.trim() || !delivPath.trim()}
                  onClick={() => void handleSubmitDeliverable()}
                  className="rounded-lg bg-[var(--button-primary-bg)] px-2.5 py-1 text-xs font-medium text-[var(--button-primary-text)] disabled:opacity-50"
                >
                  {t('matter.save')}
                </button>
              </div>
            </div>
          )}

          {matter.deliverables.length === 0 ? (
            <p className="rounded-xl border border-dashed border-[var(--line)] px-3 py-3 text-center text-xs text-[var(--ink-muted)]">
              {t('matter.drawer.noDeliverables')}
            </p>
          ) : (
            <div className="space-y-1.5">
              {matter.deliverables.map((item) => {
                const isUnavailable = item.verificationStatus === 'unavailable';
                const isExec =
                  (item.kind === 'local_file' || item.kind === 'image')
                  && isExecutableDeliverablePath(item.pathOrUrl);
                return (
                  <div
                    key={`${item.id}-v${item.version}`}
                    data-deliverable-status={item.verificationStatus}
                    className="rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 py-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-medium text-[var(--ink)]">
                            {item.label}
                          </span>
                          <span className="shrink-0 rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs text-[var(--ink-muted)]">
                            v{item.version}
                          </span>
                        </div>
                        <div className="mt-0.5 truncate text-xs text-[var(--ink-muted)]">
                          {isUnavailable
                            ? t('matter.deliverableUnavailableBadge')
                            : item.stale ? t('matter.artifact.stale') : item.verificationStatus === 'verified'
                              ? t('matter.deliverableVerified')
                              : t('matter.deliverableAttached')}
                          {item.verifiedAtMs ? ` · ${formatShortTime(item.verifiedAtMs)}` : ''}
                          {item.verifiedSizeBytes ? ` · ${formatSizeBytes(item.verifiedSizeBytes)}` : ''}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {!isUnavailable && (
                          <button
                            type="button"
                            onClick={() => void handleOpenDeliverable(item)}
                            title={isExec ? t('matter.revealInFolder') : t('matter.openDeliverable')}
                            className="rounded-lg p-1.5 text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                          >
                            {item.kind === 'url' || item.kind === 'pr' ? (
                              <ExternalIcon className="h-3.5 w-3.5" />
                            ) : (
                              <FolderOpenIcon className="h-3.5 w-3.5" />
                            )}
                          </button>
                        )}
                        {matter.status === 'delivered' && !isUnavailable && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void onMarkDeliverableUnavailable(matter, item.id)}
                            className="rounded-lg px-2 py-1 text-xs text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]"
                          >
                            {t('matter.markUnavailable')}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <ArtifactPanel key={matter.id} matter={matter} onRevision={onRevision} />

        {/* Collapsible underlying process / internal_watcher records */}
        <section className="rounded-xl border border-[var(--line)] bg-[var(--paper)]">
          <button
            type="button"
            onClick={() => setProcessOpen((v) => !v)}
            className="flex w-full items-center justify-between px-3 py-2 text-xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)]"
          >
            <span>
              {t('matter.drawer.processLog')} ({matter.linkedWatcherTaskIds.length})
            </span>
            {processOpen ? (
              <ChevronDownIcon className="h-3.5 w-3.5" />
            ) : (
              <ChevronRightIcon className="h-3.5 w-3.5" />
            )}
          </button>
          {processOpen && (
            <div className="space-y-1.5 border-t border-[var(--line)] px-3 py-2 text-xs text-[var(--ink-muted)]">
              {matter.linkedWatcherTaskIds.length === 0 ? (
                <p>{t('matter.drawer.noWatchers')}</p>
              ) : (
                matter.linkedWatcherTaskIds.map((taskId) => {
                  const task = watcherTasksById.get(taskId);
                  return (
                    <div key={taskId} className="flex items-center justify-between gap-2">
                      <span className="truncate text-[var(--ink-secondary)]">
                        {task?.humanSummary || task?.name || taskId}
                      </span>
                      <span className="shrink-0 rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs">
                        {task?.status ?? 'active'}
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </section>
      </div>

      {/* Footer actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] px-4 py-3">
        <div className="flex items-center gap-1.5">
          {latestUndoStep && matter.status !== 'archived' && matter.status !== 'delivered' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void onUndo(matter, latestUndoStep.revision)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--line)] px-2.5 py-1.5 text-xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)] disabled:opacity-50"
            >
              <UndoIcon className="h-3.5 w-3.5" />
              {t('matter.undo')}
            </button>
          )}
          {canArchive && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void onArchive(matter)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--line)] px-2.5 py-1.5 text-xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)] disabled:opacity-50"
            >
              <ArchiveIcon className="h-3.5 w-3.5" />
              {t('matter.archive')}
            </button>
          )}
        </div>
        <div className="flex items-center gap-2">
          {canAccept && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void onAccept(matter)}
              className="rounded-lg border border-[var(--accent)] px-3 py-1.5 text-xs font-medium text-[var(--accent)] hover:bg-[var(--accent)]/10 disabled:opacity-50"
            >
              {t('matter.acceptBtn')}
            </button>
          )}
          {canDeliver && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void onDeliver(matter)}
              className="rounded-lg bg-[var(--button-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--button-primary-text)] hover:opacity-95 disabled:opacity-50"
            >
              {t('matter.deliverBtn')}
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
