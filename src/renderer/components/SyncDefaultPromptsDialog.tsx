import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { CloseIcon, LoaderIcon, RefreshIcon } from '@/components/icons';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import type {
  TeamTemplateId,
  TemplateDomainMode,
} from '@/features/team-templates/builtinTemplates';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { Z_CLASS, Z_LAYER } from '@/utils/zLayers';

export interface SyncDefaultPromptsConfirmPayload {
  templateId: TeamTemplateId;
  domainMode: TemplateDomainMode;
  syncTeamMd: boolean;
  syncIdentities: boolean;
}

interface SyncDefaultPromptsDialogProps {
  detectedTemplateId: TeamTemplateId | null;
  detectedDomainMode: TemplateDomainMode;
  hasLinkedWorkDir: boolean;
  employeeCount: number;
  submitting: boolean;
  onConfirm: (payload: SyncDefaultPromptsConfirmPayload) => void;
  onCancel: () => void;
}

const TEMPLATE_OPTIONS: readonly { id: TeamTemplateId; labelKey: string }[] = [
  { id: 'project-execution', labelKey: 'agentSettings.teamSoul.syncDialog.templates.projectExecution' },
  { id: 'advisory-team', labelKey: 'agentSettings.teamSoul.syncDialog.templates.advisoryTeam' },
];

const MODE_OPTIONS: readonly { id: TemplateDomainMode; labelKey: string }[] = [
  { id: 'general', labelKey: 'agentSettings.teamSoul.syncDialog.modes.general' },
  { id: 'coding', labelKey: 'agentSettings.teamSoul.syncDialog.modes.coding' },
];

export default function SyncDefaultPromptsDialog({
  detectedTemplateId,
  detectedDomainMode,
  hasLinkedWorkDir,
  employeeCount,
  submitting,
  onConfirm,
  onCancel,
}: SyncDefaultPromptsDialogProps) {
  const { t } = useTranslation('settings');

  const [selectedTemplateId, setSelectedTemplateId] = useState<TeamTemplateId | null>(
    detectedTemplateId,
  );
  const [selectedMode, setSelectedMode] = useState<TemplateDomainMode>(detectedDomainMode);
  const [syncTeamMd, setSyncTeamMd] = useState(true);
  const [syncIdentities, setSyncIdentities] = useState(employeeCount > 0);

  useCloseLayer(() => {
    if (!submitting) onCancel();
    return true;
  }, Z_LAYER.confirmDialog);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (isImeComposingEvent(e)) return;
      if (e.key === 'Escape' && !submitting) {
        onCancel();
      }
    },
    [onCancel, submitting],
  );

  useEffect(() => {
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleKeyDown]);

  const canConfirm =
    !submitting &&
    selectedTemplateId !== null &&
    (syncTeamMd || (syncIdentities && employeeCount > 0));

  const handleSubmit = () => {
    if (!canConfirm || !selectedTemplateId) return;
    onConfirm({
      templateId: selectedTemplateId,
      domainMode: selectedMode,
      syncTeamMd,
      syncIdentities: syncIdentities && employeeCount > 0,
    });
  };

  return (
    <OverlayBackdrop
      className={`${Z_CLASS.confirmDialog} flex items-center justify-center p-4`}
      onClose={submitting ? undefined : onCancel}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="sync-default-prompts-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--line)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <RefreshIcon className="h-4 w-4 shrink-0 text-[var(--accent-warm)]" />
            <h3
              id="sync-default-prompts-title"
              className="text-sm font-semibold text-[var(--ink)]"
            >
              {t('agentSettings.teamSoul.syncDialog.title')}
            </h3>
          </div>
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            aria-label={t('agentSettings.common.cancel')}
            className="rounded-md p-1 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:opacity-50"
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="space-y-4 px-5 py-4">
          {/* Template selector */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-[var(--ink-secondary)]">
                {t('agentSettings.teamSoul.syncDialog.templateLabel')}
              </span>
              {detectedTemplateId ? (
                <span className="rounded-md bg-[var(--accent-warm-subtle)] px-1.5 py-0.5 text-xs font-medium text-[var(--accent-warm)]">
                  {t('agentSettings.teamSoul.syncDialog.autoDetected')}
                </span>
              ) : (
                <span className="text-xs text-[var(--ink-muted)]">
                  {t('agentSettings.teamSoul.syncDialog.selectTemplateRequired')}
                </span>
              )}
            </div>
            <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label={t('agentSettings.teamSoul.syncDialog.templateLabel')}>
              {TEMPLATE_OPTIONS.map((opt) => {
                const selected = selectedTemplateId === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={submitting}
                    onClick={() => setSelectedTemplateId(opt.id)}
                    className={`rounded-lg border px-3 py-2 text-center text-xs font-medium transition-colors disabled:opacity-50 ${
                      selected
                        ? 'border-[var(--accent)] bg-[var(--accent-warm-subtle)] text-[var(--accent)]'
                        : 'border-[var(--line)] bg-[var(--paper)] text-[var(--ink-secondary)] hover:border-[var(--line-strong)] hover:text-[var(--ink)]'
                    }`}
                  >
                    {t(opt.labelKey)}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Domain mode selector */}
          <div className="space-y-1.5">
            <span className="block text-xs font-medium text-[var(--ink-secondary)]">
              {t('agentSettings.teamSoul.syncDialog.modeLabel')}
            </span>
            <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label={t('agentSettings.teamSoul.syncDialog.modeLabel')}>
              {MODE_OPTIONS.map((opt) => {
                const selected = selectedMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={submitting}
                    onClick={() => setSelectedMode(opt.id)}
                    className={`rounded-lg border px-3 py-2 text-center text-xs font-medium transition-colors disabled:opacity-50 ${
                      selected
                        ? 'border-[var(--accent)] bg-[var(--accent-warm-subtle)] text-[var(--accent)]'
                        : 'border-[var(--line)] bg-[var(--paper)] text-[var(--ink-secondary)] hover:border-[var(--line-strong)] hover:text-[var(--ink)]'
                    }`}
                  >
                    {t(opt.labelKey)}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Sync scope checkboxes */}
          <div className="space-y-2">
            <span className="block text-xs font-medium text-[var(--ink-secondary)]">
              {t('agentSettings.teamSoul.syncDialog.scopeLabel')}
            </span>
            <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-xs text-[var(--ink)]">
              <span className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={syncTeamMd}
                  disabled={submitting}
                  onChange={(e) => setSyncTeamMd(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-[var(--line-strong)] accent-[var(--accent)]"
                />
                <span>{t('agentSettings.teamSoul.syncDialog.scopeTeamMd')}</span>
              </span>
              {hasLinkedWorkDir && (
                <span className="shrink-0 whitespace-nowrap rounded-md bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs text-[var(--ink-muted)]">
                  {t('agentSettings.teamSoul.syncDialog.preserveWorkDir')}
                </span>
              )}
            </label>

            <label
              className={`flex items-center justify-between gap-2 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-xs ${
                employeeCount > 0
                  ? 'cursor-pointer text-[var(--ink)]'
                  : 'cursor-not-allowed text-[var(--ink-subtle)] opacity-60'
              }`}
            >
              <span className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={syncIdentities && employeeCount > 0}
                  disabled={submitting || employeeCount === 0}
                  onChange={(e) => setSyncIdentities(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-[var(--line-strong)] accent-[var(--accent)]"
                />
                <span>{t('agentSettings.teamSoul.syncDialog.scopeIdentities')}</span>
              </span>
              <span className="shrink-0 whitespace-nowrap tabular-nums text-xs text-[var(--ink-muted)]">
                {employeeCount}
              </span>
            </label>
          </div>

          {/* Concise safety line */}
          <p className="text-xs text-[var(--ink-muted)]">
            {t('agentSettings.teamSoul.syncDialog.safetyNote')}
          </p>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-[var(--line)] px-5 py-3">
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            className="rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:text-[var(--ink)] disabled:opacity-50"
          >
            {t('agentSettings.common.cancel')}
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={!canConfirm}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting && <LoaderIcon className="h-3.5 w-3.5 animate-spin" />}
            <span>{t('agentSettings.teamSoul.syncDialog.confirm')}</span>
          </button>
        </div>
      </div>
    </OverlayBackdrop>
  );
}
