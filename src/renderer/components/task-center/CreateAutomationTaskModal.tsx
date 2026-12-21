import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useMemo, useState } from 'react';
import CustomSelect, { type SelectOption } from '@/components/CustomSelect';
import { CloseIcon } from '@/components/icons';
import { useConfig } from '@/hooks/useConfig';
import {
  createIndependentAutomationTask,
  GLOBAL_DEFAULT_MODEL_VALUE,
  resolveAutomationModelOptions,
  type AutomationScheduleKind,
} from '@/features/task-center/automationTaskAgentService';
import type { Task } from '../../../shared/types/task';

export interface CreateAutomationTaskModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: (task: Task) => void;
}

const TRIGGER_OPTIONS = ['daily', 'interval', 'condition', 'once'] as const;

export function CreateAutomationTaskModal({
  open,
  onClose,
  onCreated,
}: CreateAutomationTaskModalProps) {
  const { t: mailLabel } = useTranslation('settings');
  const { t } = useTranslation('task');
  const { config, providers, apiKeys, providerVerifyStatus, addProject, patchProject } = useConfig();

  const [name, setName] = useState('');
  const [modelValue, setModelValue] = useState(GLOBAL_DEFAULT_MODEL_VALUE);
  const [scheduleKind, setScheduleKind] = useState<AutomationScheduleKind>('daily');
  const [dailyTime, setDailyTime] = useState('09:00');
  const [intervalMinutes, setIntervalMinutes] = useState(30);
  const [conditionCommand, setConditionCommand] = useState('');
  const [onceAt, setOnceAt] = useState('');
  const [instructions, setInstructions] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const { globalDefault, options: modelOptions } = useMemo(
    () =>
      resolveAutomationModelOptions({
        providers,
        apiKeys,
        providerVerifyStatus,
        config,
      }),
    [apiKeys, config, providerVerifyStatus, providers],
  );

  const selectOptions = useMemo<SelectOption[]>(
    () =>
      modelOptions.map((option) => ({
        value: option.value,
        label: option.label,
      })),
    [modelOptions],
  );

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose, open, submitting]);

  const handleSubmit = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      if (submitting) return;
      setErrorMessage(null);
      setSubmitting(true);
      try {
        const result = await createIndependentAutomationTask(
          {
            name,
            instructions,
            modelValue,
            schedule: {
              kind: scheduleKind,
              dailyTime,
              intervalMinutes,
              conditionCommand,
              onceAt,
            },
          },
          {
            config,
            providers,
            apiKeys,
            providerVerifyStatus,
            addProject,
            patchProject,
          },
        );
        // Reset form only after success so errors preserve user input.
        setName('');
        setModelValue(GLOBAL_DEFAULT_MODEL_VALUE);
        setScheduleKind('daily');
        setDailyTime('09:00');
        setIntervalMinutes(30);
        setConditionCommand('');
        setOnceAt('');
        setInstructions('');
        setErrorMessage(null);
        onCreated(result.task);
      } catch {
        setErrorMessage('automation.rules.error');
      } finally {
        setSubmitting(false);
      }
    },
    [
      addProject,
      apiKeys,
      conditionCommand,
      config,
      dailyTime,
      instructions,
      intervalMinutes,
      modelValue,
      name,
      onCreated,
      onceAt,
      patchProject,
      providerVerifyStatus,
      providers,
      scheduleKind,
      submitting,
    ],
  );

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-automation-task-title"
      data-create-automation-modal
      className="absolute inset-0 z-50 flex items-center justify-center bg-[var(--ink)]/35 p-4 backdrop-blur-[2px]"
      onClick={(event) => {
        if (event.target === event.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <div className="automation-modal-surface flex max-h-[90%] w-full max-w-[540px] flex-col overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)] shadow-2xl">
        <div className="flex items-start justify-between border-b border-[var(--line-subtle)] px-6 py-4">
          <div>
            <h2
              id="create-automation-task-title"
              className="text-base font-semibold text-[var(--ink)]"
            >
              {t('automation.editor.newRule')}
            </h2>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label={t('automation.editor.close')}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:opacity-50"
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(event) => void handleSubmit(event)} className="flex min-h-0 flex-1 flex-col">
          <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
            {errorMessage && (
              <div
                role="alert"
                data-create-automation-error
                className="rounded-lg border border-[var(--error)]/30 bg-[var(--error-bg)] px-3 py-2 text-xs text-[var(--error)]"
              >
                {t('automation.rules.error')}
              </div>
            )}

            {/* Task name */}
            <div>
              <label
                htmlFor="automation-task-name"
                className="block text-xs font-medium text-[var(--ink-secondary)]"
              >
                {t('automation.editor.name')} <span className="text-[var(--error)]">*</span>
              </label>
              <input
                id="automation-task-name"
                type="text"
                required
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  if (errorMessage) setErrorMessage(null);
                }}
                placeholder={t('automation.editor.example')}
                className="mt-1.5 w-full rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>

            {/* Model selector */}
            <div>
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="automation-task-model"
                  className="block text-xs font-medium text-[var(--ink-secondary)]"
                >
                  {t('automation.editor.model')}
                </label>
                {modelValue === GLOBAL_DEFAULT_MODEL_VALUE && (
                  <span className="rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs text-[var(--ink-muted)]">
                    {t('automation.editor.global')}
                  </span>
                )}
              </div>
              <div className="mt-1.5" data-automation-model-select>
                <CustomSelect
                  value={modelValue}
                  options={selectOptions}
                  onChange={(next) => {
                    setModelValue(next);
                    if (errorMessage) setErrorMessage(null);
                  }}
                  ariaLabel={t('automation.editor.model')}
                  size="md"
                  className="w-full"
                />
              </div>
              {modelOptions.length <= 1 && !globalDefault.model && (
                <p className="mt-1 text-xs text-[var(--ink-muted)]">
                  {t('automation.editor.defaultHint')}
                </p>
              )}
            </div>

            {/* Trigger mode */}
            <div>
              <span className="block text-xs font-medium text-[var(--ink-secondary)]">
                {t('automation.editor.trigger')}
              </span>
              <div className="mt-1.5 grid grid-cols-4 gap-1.5">
                {TRIGGER_OPTIONS.map((kind) => {
                  const selected = scheduleKind === kind;
                  return (
                    <button
                      key={kind}
                      type="button"
                      data-automation-trigger-mode={kind}
                      aria-pressed={selected}
                      onClick={() => {
                        setScheduleKind(kind);
                        if (errorMessage) setErrorMessage(null);
                      }}
                      className={`rounded-lg border px-2 py-1.5 text-xs font-medium transition-colors ${
                        selected
                          ? 'automation-segment-active'
                          : 'border-[var(--line)] bg-[var(--paper)] text-[var(--ink-secondary)] hover:bg-[var(--paper-inset)]'
                      }`}
                    >
                      {t(`automation.editor.${kind}`)}
                    </button>
                  );
                })}
              </div>

              <div className="mt-2.5">
                {scheduleKind === 'daily' && (
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-[var(--ink-muted)]">{t('automation.editor.time')}</span>
                    <input
                      type="time"
                      aria-label={t('automation.editor.time')}
                      value={dailyTime}
                      onChange={(event) => setDailyTime(event.target.value)}
                      className="rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-1.5 text-sm text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </div>
                )}

                {scheduleKind === 'interval' && (
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-[var(--ink-muted)]">{t('automation.editor.intervalLabel')}</span>
                    <input
                      type="number"
                      min={1}
                      max={10080}
                      aria-label={t('automation.editor.intervalMin')}
                      value={intervalMinutes}
                      onChange={(event) => setIntervalMinutes(Number(event.target.value))}
                      className="w-24 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-1.5 text-sm text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none"
                    />
                    <span className="text-xs text-[var(--ink-muted)]">{t('automation.editor.runEvery')}</span>
                  </div>
                )}

                {scheduleKind === 'condition' && (
                  <div className="space-y-2">
                    <input
                      type="text"
                      aria-label={t('automation.editor.conditionCmd')}
                      value={conditionCommand}
                      onChange={(event) => setConditionCommand(event.target.value)}
                      placeholder={t('automation.editor.command')}
                      className="w-full rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-1.5 text-sm text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:border-[var(--accent)] focus:outline-none"
                    />
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-[var(--ink-muted)]">{t('automation.editor.every')}</span>
                      <input
                        type="number"
                        min={1}
                        max={1440}
                        aria-label={t('automation.editor.conditionMin')}
                        value={intervalMinutes}
                        onChange={(event) => setIntervalMinutes(Number(event.target.value))}
                        className="w-20 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-1 text-sm text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none"
                      />
                      <span className="text-xs text-[var(--ink-muted)]">{t('automation.editor.checkEvery')}</span>
                    </div>
                  </div>
                )}

                {scheduleKind === 'once' && (
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-[var(--ink-muted)]">{t('automation.editor.onceTime')}</span>
                    <input
                      type="datetime-local"
                      aria-label={t('automation.editor.onceLabel')}
                      value={onceAt}
                      onChange={(event) => setOnceAt(event.target.value)}
                      className="rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-1 text-xs text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </div>
                )}
              </div>
            </div>

            {/* Instructions */}
            <div>
              {(config.enabledOfficialToolIds?.includes('mail') || /邮箱|邮件|读信|mail/i.test(instructions + name)) && <p className="text-xs text-[var(--ink-muted)]">{mailLabel('mailAccounts.accessPolicy.create')}</p>}
              <label
                htmlFor="automation-task-instructions"
                className="block text-xs font-medium text-[var(--ink-secondary)]"
              >
                {t('automation.editor.instructions')} <span className="text-[var(--error)]">*</span>
              </label>
              <textarea
                id="automation-task-instructions"
                required
                rows={4}
                value={instructions}
                onChange={(event) => {
                  setInstructions(event.target.value);
                  if (errorMessage) setErrorMessage(null);
                }}
                placeholder={t('automation.editor.describe')}
                className="mt-1.5 w-full resize-y rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm leading-relaxed text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
          </div>

          <div className="flex items-center justify-end gap-2.5 border-t border-[var(--line-subtle)] px-6 py-3.5">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="rounded-lg border border-[var(--line)] bg-[var(--paper)] px-4 py-1.5 text-sm font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--paper-inset)] disabled:opacity-50"
            >
              {t('automation.editor.cancel')}
            </button>
            <button
              type="submit"
              disabled={submitting}
              data-create-automation-submit
              className="automation-primary-btn rounded-lg px-4 py-1.5 text-sm font-medium transition-opacity disabled:cursor-not-allowed disabled:opacity-60"
            >
              {submitting ? t('automation.editor.creating') : t('automation.editor.start')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
