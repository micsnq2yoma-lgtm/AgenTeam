import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import ConfirmDialog from '@/components/ConfirmDialog';
import { HistoryIcon, RefreshIcon } from '@/components/icons';
import { Popover } from '@/components/ui/Popover';
import type { EmployeeRecord } from '@/config/services/employeeService';

interface EmployeeTurnControlsProps {
  employee: EmployeeRecord | null;
  compact?: boolean;
  disabled?: boolean;
  onResetTurn: (employee: EmployeeRecord) => Promise<void>;
  onOpenArchivedSession: (sessionId: string) => void;
}

export default function EmployeeTurnControls({
  employee,
  compact = false,
  disabled = false,
  onResetTurn,
  onOpenArchivedSession,
}: EmployeeTurnControlsProps) {
  const { t } = useTranslation('chat');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const archiveBtnRef = useRef<HTMLButtonElement | null>(null);

  const handleConfirmReset = useCallback(async () => {
    if (!employee || resetting) return;
    setResetting(true);
    try {
      await onResetTurn(employee);
      setConfirmOpen(false);
    } finally {
      setResetting(false);
    }
  }, [employee, onResetTurn, resetting]);

  if (!employee) return null;

  const archivedIds = employee.archivedSessionIds ?? [];

  return (
    <>
      <button
        type="button"
        disabled={disabled || resetting}
        onClick={() => setConfirmOpen(true)}
        data-employee-reset-turn-button
        className="flex items-center gap-1.5 whitespace-nowrap rounded-lg px-2 py-1.5 text-sm font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:cursor-not-allowed disabled:opacity-50"
        title={t('shell.header.newTurn')}
      >
        <RefreshIcon className={`h-3.5 w-3.5 flex-shrink-0 ${resetting ? 'animate-spin' : ''}`} />
        {!compact && <span>{t('shell.header.newTurn')}</span>}
      </button>

      {archivedIds.length > 0 && (
        <>
          <button
            ref={archiveBtnRef}
            type="button"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={() => setArchiveOpen((prev) => !prev)}
            data-employee-archived-turns-button
            aria-label={t('shell.header.archivedTurns')}
            aria-expanded={archiveOpen}
            className={`flex items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1.5 text-sm font-medium transition-colors ${
              archiveOpen
                ? 'bg-[var(--paper-inset)] text-[var(--ink)]'
                : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
            }`}
            title={t('shell.header.archivedTurns')}
          >
            <HistoryIcon className="h-3.5 w-3.5 flex-shrink-0" />
            <span className="text-xs tabular-nums">{archivedIds.length}</span>
          </button>
          <Popover
            open={archiveOpen}
            onClose={() => setArchiveOpen(false)}
            anchorRef={archiveBtnRef}
            placement="bottom-end"
            className="w-56 py-1"
          >
            <div className="px-2.5 py-1 text-xs font-medium text-[var(--ink-muted)]">
              {t('shell.header.archivedTurns')}
            </div>
            <div className="max-h-60 overflow-y-auto">
              {[...archivedIds].reverse().map((archivedId, idx) => {
                const turnNumber = archivedIds.length - idx;
                return (
                  <button
                    key={archivedId}
                    type="button"
                    data-employee-archived-turn-item={archivedId}
                    onClick={() => {
                      setArchiveOpen(false);
                      onOpenArchivedSession(archivedId);
                    }}
                    className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-sm text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)]"
                  >
                    <span className="truncate">
                      {t('shell.header.archivedTurnItem', { index: turnNumber })}
                    </span>
                    <span className="shrink-0 font-mono text-xs text-[var(--ink-muted)]">
                      {archivedId.slice(0, 8)}
                    </span>
                  </button>
                );
              })}
            </div>
          </Popover>
        </>
      )}

      {confirmOpen && (
        <ConfirmDialog
          title={t('shell.header.newTurnConfirmTitle')}
          message={t('shell.header.newTurnConfirmMessage')}
          confirmText={t('shell.header.newTurnConfirmAction')}
          onConfirm={() => { void handleConfirmReset(); }}
          onCancel={() => { if (!resetting) setConfirmOpen(false); }}
        />
      )}
    </>
  );
}
