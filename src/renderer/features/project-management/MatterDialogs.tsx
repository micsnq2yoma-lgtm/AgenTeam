import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import CustomSelect from '@/components/CustomSelect';
import { CloseIcon } from '@/components/icons';

import { desktopAnchor, type Draft } from './conversationRows';
import type { Project } from '@/config/types';
import type { EmployeeRecord } from '../../../shared/types/employee';
import type { SessionMetadata } from '@/api/sessionClient';
import type { MatterCreate } from '../../../shared/types/matter';

export interface CreateMatterModalProps {
  draft?: Draft;
  open: boolean;
  projects: readonly Project[];
  employees: readonly EmployeeRecord[];
  busy: boolean;
  onClose: () => void;
  onSubmit: (input: MatterCreate) => Promise<void>;
}

export function CreateMatterModal({
  draft,
  open,
  projects,
  employees,
  busy,
  onClose,
  onSubmit,
}: CreateMatterModalProps) {
  const { t } = useTranslation('task');
  const visibleProjects = projects.filter((p) => !p.hidden && !p.internal);
  const [title, setTitle] = useState(draft?.title ?? '');
  const [progressSummary, setProgressSummary] = useState(draft?.progress ?? '');
  const [workspaceId, setWorkspaceId] = useState(
    draft?.workspaceId ?? (visibleProjects.length === 1 ? visibleProjects[0]?.id : '') ?? '',
  );
  const [owner, setOwner] = useState(draft?.owner ?? '');
  const [requireHumanAcceptance, setRequireHumanAcceptance] = useState(false);
  if (!open) return null;
  const project = visibleProjects.find((p) => p.id === workspaceId);
  const team = project?.agentId || project?.id;
  const eligible = employees.filter((e) => team && e.teamAgentId === team);
  const ownerEmployeeId =
    eligible.find((e) => e.id === owner)?.id || (eligible.length === 1 ? eligible[0]?.id : '') || '';
  const handleSubmit = async () => {
    const trimmedTitle = title.trim();
    if (!trimmedTitle || !team || !project || !ownerEmployeeId) return;
    await onSubmit({
      expectedRevision: 0,
      title: trimmedTitle,
      progressSummary: progressSummary.trim(),
      teamId: team,
      workspaceId: workspaceId,
      ownerEmployeeId: ownerEmployeeId,
      participantEmployeeIds: [],
      initiativeId: null,
      requireHumanAcceptance,
      sourceAnchor: draft?.anchor ?? desktopAnchor({ sourceKind: 'manual' }),
    });
    setTitle('');
    setProgressSummary('');

    setRequireHumanAcceptance(false);
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('matter.createModalTitle')}
        className="w-full max-w-md rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)] shadow-xl"
      >
        <div className="flex items-center justify-between border-b border-[var(--line)] px-4 py-3">
          <h3 className="text-sm font-semibold text-[var(--ink)]">{t('matter.createModalTitle')}</h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]"
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 p-4">
          <label className="block space-y-1">
            <span className="text-xs font-medium text-[var(--ink-secondary)]">{t('matter.fieldTitle')}</span>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('matter.fieldTitlePlaceholder')}
              className="w-full rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm text-[var(--ink)]"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-xs font-medium text-[var(--ink-secondary)]">
              {t('matter.fieldProgress')}
            </span>
            <input
              type="text"
              value={progressSummary}
              onChange={(e) => setProgressSummary(e.target.value)}
              placeholder={t('matter.fieldProgressPlaceholder')}
              className="w-full rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm text-[var(--ink)]"
            />
          </label>

          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <span className="text-xs font-medium text-[var(--ink-secondary)]">{t('matter.fieldTeam')}</span>
              <CustomSelect
                size="sm"
                value={workspaceId}
                placeholder={t('matter.chooseTeam')}
                onChange={(id) => {
                  setWorkspaceId(id);
                  setOwner('');
                }}
                options={visibleProjects.map((project) => ({
                  value: project.id,
                  label: project.displayName || project.name,
                }))}
              />
            </div>

            <div className="space-y-1">
              <span className="text-xs font-medium text-[var(--ink-secondary)]">
                {t('matter.fieldOwner')}
              </span>
              <CustomSelect
                size="sm"
                value={ownerEmployeeId}
                placeholder={t('matter.chooseOwner')}
                onChange={setOwner}
                options={eligible.map((emp) => ({ value: emp.id, label: emp.name }))}
              />
            </div>
          </div>

          <label className="flex items-center gap-2 text-xs text-[var(--ink-secondary)]">
            <input
              type="checkbox"
              checked={requireHumanAcceptance}
              onChange={(e) => setRequireHumanAcceptance(e.target.checked)}
              className="rounded border-[var(--line)]"
            />
            <span>{t('matter.requireHumanAcceptance')}</span>
          </label>
        </div>

        <div className="flex justify-end gap-2 border-t border-[var(--line)] px-4 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl px-3 py-1.5 text-xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)]"
          >
            {t('matter.cancel')}
          </button>
          <button
            type="button"
            disabled={busy || !title.trim() || !ownerEmployeeId}
            onClick={() => void handleSubmit()}
            className="rounded-xl bg-[var(--button-primary-bg)] px-3.5 py-1.5 text-xs font-medium text-[var(--button-primary-text)] hover:opacity-95 disabled:opacity-50"
          >
            {t('matter.createSubmit')}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface RecentSessionBackfillCandidate {
  session: SessionMetadata;
  teamId: string;
  workspaceId: string;
  teamName: string;
  ownerEmployeeId: string;
  title: string;
  quote: string;
  messageId: string;
  turnId: string;
}

export interface RecoverRecentMattersModalProps {
  open: boolean;
  candidates: readonly RecentSessionBackfillCandidate[];
  busy: boolean;
  onClose: () => void;
  onImport: (selected: RecentSessionBackfillCandidate[]) => Promise<void>;
}

/**
 * User-triggered cold-start preview backfill (14-day desktop sessions).
 * All items are UNCHECKED by default; excludes group chats and temp drafts.
 */
export function RecoverRecentMattersModal({
  open,
  candidates,
  busy,
  onClose,
  onImport,
}: RecoverRecentMattersModalProps) {
  const { t } = useTranslation('task');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());

  if (!open) return null;

  const toggle = (sessionId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  };

  const handleImport = async () => {
    const picked = candidates.filter((c) => selectedIds.has(c.session.id));
    if (picked.length === 0) return;
    await onImport(picked);
    setSelectedIds(new Set());
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('matter.recoverTitle')}
        className="w-full max-w-lg rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)] shadow-xl"
      >
        <div className="flex items-center justify-between border-b border-[var(--line)] px-4 py-3">
          <h3 className="text-sm font-semibold text-[var(--ink)]">{t('matter.recoverTitle')}</h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]"
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-80 space-y-2 overflow-y-auto p-4">
          {candidates.length === 0 ? (
            <p className="py-8 text-center text-xs text-[var(--ink-muted)]">
              {t('matter.recoverEmpty')}
            </p>
          ) : (
            candidates.map((item) => {
              const checked = selectedIds.has(item.session.id);
              return (
                <label
                  key={item.session.id}
                  className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 py-2.5 hover:bg-[var(--hover-bg)]"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggle(item.session.id)}
                    className="mt-0.5 rounded border-[var(--line)]"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-[var(--ink)]">{item.title}</div>
                    <div className="mt-0.5 truncate text-xs text-[var(--ink-muted)]">
                      {item.teamName} · {item.quote}
                    </div>
                  </div>
                </label>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between border-t border-[var(--line)] px-4 py-3">
          <span className="text-xs text-[var(--ink-muted)]">
            {t('matter.recoverSelectedCount', { count: selectedIds.size })}
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl px-3 py-1.5 text-xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)]"
            >
              {t('matter.cancel')}
            </button>
            <button
              type="button"
              disabled={busy || selectedIds.size === 0}
              onClick={() => void handleImport()}
              className="rounded-xl bg-[var(--button-primary-bg)] px-3.5 py-1.5 text-xs font-medium text-[var(--button-primary-text)] hover:opacity-95 disabled:opacity-50"
            >
              {t('matter.recoverImportBtn')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
