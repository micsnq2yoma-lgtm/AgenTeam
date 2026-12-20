import { useTranslation } from 'react-i18next';
import { useEffect, useState, type FormEvent } from 'react';
import CustomSelect from '@/components/CustomSelect';
import {
  addCalendarDays,
  formatLocalDateIso,
  type CreateProjectItemInput,
  type ProjectItemStatus,
} from '../../../shared/types/projectManagement';

export interface TeamOption {
  id: string;
  name: string;
  agentId?: string;
  workspacePath: string;
  leaderSessionId?: string;
}

export interface CreateProjectItemModalProps {
  open: boolean;
  teams: readonly TeamOption[];
  submitting: boolean;
  onClose: () => void;
  onSubmit: (input: CreateProjectItemInput) => Promise<void>;
}

export function CreateProjectItemModal({
  open,
  teams,
  submitting,
  onClose,
  onSubmit,
}: CreateProjectItemModalProps) {
  const { t } = useTranslation('task');
  const STATUS_SELECT_OPTIONS = [
    { value: 'waiting_user', label: '⏳ ' + t('projectManagement.waiting') },
    { value: 'in_progress', label: '🔥 ' + t('projectManagement.progress') },
    { value: 'due_soon', label: '⚡ ' + t('projectManagement.soon') },
    { value: 'paused', label: '⏸ ' + t('projectManagement.paused') },
    { value: 'done', label: '✅ ' + t('projectManagement.done') },
  ];
  const today = formatLocalDateIso();
  const [title, setTitle] = useState('');
  const [selectedTeamId, setSelectedTeamId] = useState(() => teams[0]?.id ?? '');
  const [customTeamName, setCustomTeamName] = useState('');
  const [status, setStatus] = useState<ProjectItemStatus>('waiting_user');
  const [blockerNote, setBlockerNote] = useState('');
  const [startDate, setStartDate] = useState(today);
  const [dueDate, setDueDate] = useState(() => addCalendarDays(today, 3));
  const [reminderEnabled, setReminderEnabled] = useState(true);
  const [remindAfterHours, setRemindAfterHours] = useState(2);
  const [artifactPath, setArtifactPath] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, submitting, onClose]);

  if (!open) return null;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError(t('projectManagement.required'));
      return;
    }
    const effectiveTeamId = selectedTeamId || teams[0]?.id || '';
    const matchedTeam = teams.find((t) => t.id === effectiveTeamId);
    const resolvedTeamName = matchedTeam?.name ?? (customTeamName.trim() || t('projectManagement.unassigned'));

    setError(null);
    try {
      await onSubmit({
        title: trimmedTitle,
        teamId: matchedTeam?.id,
        teamAgentId: matchedTeam?.agentId,
        teamName: resolvedTeamName,
        workspacePath: matchedTeam?.workspacePath,
        targetSessionId: matchedTeam?.leaderSessionId,
        status,
        blockerNote: blockerNote.trim() || undefined,
        startDate,
        dueDate: dueDate < startDate ? startDate : dueDate,
        reminderEnabled,
        remindAfterHours: Math.max(0.5, Number(remindAfterHours) || 2),
        artifactPath: artifactPath.trim() || undefined,
        progressPercent: status === 'done' ? 100 : status === 'in_progress' ? 20 : 0,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('projectManagement.failed'));
    }
  };

  return (
    <div
      data-create-project-item-modal
      role="dialog"
      aria-modal="true"
      aria-label={t('projectManagement.newItem')}
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) {
          onClose();
        }
      }}
      className="absolute inset-0 z-30 flex items-center justify-center bg-black/30 p-4 backdrop-blur-[2px]"
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="flex max-h-[90%] w-full max-w-[460px] flex-col overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5 shadow-2xl"
      >
        <div className="mb-3.5 flex shrink-0 items-center justify-between">
          <h3 className="text-sm font-medium text-[var(--ink)]">{t('projectManagement.newItem')}</h3>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            aria-label={t('projectManagement.close')}
            className="rounded-lg p-1 text-xs text-[var(--ink-muted)] hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
          >
            ✕
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto pr-0.5">
          {error && (
            <div className="rounded-lg border border-[color-mix(in_srgb,var(--error)_40%,transparent)] bg-[var(--error-bg)] px-3 py-2 text-xs text-[var(--error)]">
              {error}
            </div>
          )}

        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-[var(--ink-secondary)]">{t('projectManagement.itemTitle')}</span>
          <input
            type="text"
            required
            placeholder={t('projectManagement.example')}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="h-9 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 text-xs text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none"
          />
        </label>

        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-[var(--ink-secondary)]">{t('projectManagement.team')}</span>
            {teams.length > 0 ? (
              <CustomSelect
                value={selectedTeamId || teams[0].id}
                options={teams.map((team) => ({ value: team.id, label: team.name }))}
                onChange={(val) => setSelectedTeamId(val)}
                size="sm"
              />
            ) : (
              <input
                type="text"
                placeholder={t('projectManagement.teamName')}
                value={customTeamName}
                onChange={(e) => setCustomTeamName(e.target.value)}
                className="h-9 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 text-xs text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none"
              />
            )}
          </div>

          <div className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-[var(--ink-secondary)]">{t('projectManagement.initial')}</span>
            <CustomSelect
              value={status}
              options={STATUS_SELECT_OPTIONS}
              onChange={(val) => setStatus(val as ProjectItemStatus)}
              size="sm"
            />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-[var(--ink-secondary)]">{t('projectManagement.start')}</span>
            <input
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="h-9 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 text-xs text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-[var(--ink-secondary)]">{t('projectManagement.deadline')}</span>
            <input
              type="date"
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
              className="h-9 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 text-xs text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none"
            />
          </label>
        </div>

        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-[var(--ink-secondary)]">{t('projectManagement.notes')}</span>
          <textarea
            rows={2}
            placeholder={t('projectManagement.notesHint')}
            value={blockerNote}
            onChange={(e) => setBlockerNote(e.target.value)}
            className="rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-xs text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none"
          />
        </label>

        <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--line-subtle)] bg-[var(--paper)] px-3 py-2 text-xs">
          <label className="flex items-center gap-2 font-medium text-[var(--ink)]">
            <input
              type="checkbox"
              checked={reminderEnabled}
              onChange={(e) => setReminderEnabled(e.target.checked)}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            {t('projectManagement.enable')}
          </label>
          <div className="flex items-center gap-1.5 text-xs text-[var(--ink-secondary)]">
            <span>{t('projectManagement.after')}</span>
            <input
              type="number"
              min={1}
              max={72}
              value={remindAfterHours}
              onChange={(e) => setRemindAfterHours(Number(e.target.value) || 2)}
              className="h-7 w-14 rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] px-2 text-center text-xs text-[var(--ink)]"
            />
            <span>{t('projectManagement.hours')}</span>
          </div>
        </div>

        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-[var(--ink-secondary)]">{t('projectManagement.path')}</span>
          <input
            type="text"
            placeholder={t('projectManagement.pathHint')}
            value={artifactPath}
            onChange={(e) => setArtifactPath(e.target.value)}
            className="h-8 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 text-xs text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none"
          />
        </label>

        </div>

        <div className="mt-4 flex shrink-0 items-center justify-end gap-2">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="h-8 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3.5 text-xs font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)]"
          >
            {t('projectManagement.cancel')}
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="h-8 rounded-lg bg-[var(--ink)] px-4 text-xs font-medium text-[var(--paper)] hover:opacity-90 disabled:opacity-50"
          >
            {submitting ? t('projectManagement.creating') : t('projectManagement.create')}
          </button>
        </div>
      </form>
    </div>
  );
}
