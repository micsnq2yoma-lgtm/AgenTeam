import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { CloseIcon, RefreshIcon } from '@/components/icons';
import { ModelVendorIcon } from '@/components/ModelVendorIcon';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import { useToast } from '@/components/Toast';
import type { AppConfig } from '@/config/types';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import {
  antigravityEffortChoicesForModel,
  findAntigravityRuntimeModel,
  normalizeAntigravityRuntimeModels,
  resolveAntigravityEffortForSwitch,
  type AntigravityCatalogView,
} from '@/utils/antigravityCatalog';
import { ANTIGRAVITY_CLI_PROVIDER_ID } from '../../../../shared/executionTarget';
import {
  REASONING_EFFORT_DEFAULT,
  REASONING_EFFORT_DESCRIPTIONS,
} from '../../../../shared/reasoningEffort';

interface AntigravityCliSettingsDialogProps {
  catalog: AntigravityCatalogView;
  config: Pick<
    AppConfig,
    | 'defaultProviderId'
    | 'defaultModelSelection'
    | 'providerPrimaryModels'
    | 'providerDefaultReasoningEfforts'
  >;
  updateConfig: (patch: Partial<AppConfig>) => Promise<void>;
  onRefresh: () => void;
  onClose: () => void;
}

function normalizeEffort(effort: string | undefined): string | undefined {
  const trimmed = effort?.trim();
  return trimmed && trimmed !== REASONING_EFFORT_DEFAULT ? trimmed : undefined;
}

export function AntigravityCliSettingsDialog({
  catalog,
  config,
  updateConfig,
  onRefresh,
  onClose,
}: AntigravityCliSettingsDialogProps) {
  const { t } = useTranslation('settings');
  const toast = useToast();

  useCloseLayer(() => {
    onClose();
    return true;
  }, 220);

  const models = useMemo(
    () => normalizeAntigravityRuntimeModels(catalog.models),
    [catalog.models],
  );

  const isGlobalDefault =
    config.defaultModelSelection?.providerId === ANTIGRAVITY_CLI_PROVIDER_ID ||
    config.defaultProviderId === ANTIGRAVITY_CLI_PROVIDER_ID;

  const persistedModel =
    (config.defaultModelSelection?.providerId === ANTIGRAVITY_CLI_PROVIDER_ID
      ? config.defaultModelSelection.model
      : undefined) ??
    config.providerPrimaryModels?.[ANTIGRAVITY_CLI_PROVIDER_ID];

  const resolvedModelEntity = useMemo(
    () => findAntigravityRuntimeModel(models, persistedModel) ?? models[0],
    [models, persistedModel],
  );
  const selectedModel = resolvedModelEntity?.value ?? persistedModel ?? '';

  const supportedEfforts = useMemo(
    () => antigravityEffortChoicesForModel(models, selectedModel),
    [models, selectedModel],
  );

  const persistedEffort =
    (config.defaultModelSelection?.providerId === ANTIGRAVITY_CLI_PROVIDER_ID
      ? config.defaultModelSelection.reasoningEffort
      : undefined) ??
    config.providerDefaultReasoningEfforts?.[ANTIGRAVITY_CLI_PROVIDER_ID];

  const activeEffort = useMemo(() => {
    const raw = normalizeEffort(persistedEffort);
    if (!raw || !supportedEfforts) return REASONING_EFFORT_DEFAULT;
    return supportedEfforts.includes(raw) ? raw : REASONING_EFFORT_DEFAULT;
  }, [persistedEffort, supportedEfforts]);

  const effortChoices = useMemo(
    () => (supportedEfforts && supportedEfforts.length > 0
      ? [REASONING_EFFORT_DEFAULT, ...supportedEfforts]
      : []),
    [supportedEfforts],
  );

  const buildGlobalSelection = (modelId: string, effort?: string) => {
    const cleanEffort = normalizeEffort(effort);
    return {
      providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
      model: modelId,
      ...(cleanEffort ? { reasoningEffort: cleanEffort } : {}),
    };
  };

  const handleToggleGlobalDefault = (nextDefault: boolean) => {
    if (nextDefault && !selectedModel) return;
    const patch: Partial<AppConfig> = nextDefault
      ? {
          defaultProviderId: ANTIGRAVITY_CLI_PROVIDER_ID,
          defaultModelSelection: buildGlobalSelection(selectedModel, activeEffort),
          providerPrimaryModels: {
            ...(config.providerPrimaryModels ?? {}),
            [ANTIGRAVITY_CLI_PROVIDER_ID]: selectedModel,
          },
        }
      : {
          ...(config.defaultProviderId === ANTIGRAVITY_CLI_PROVIDER_ID
            ? { defaultProviderId: undefined }
            : {}),
          ...(config.defaultModelSelection?.providerId === ANTIGRAVITY_CLI_PROVIDER_ID
            ? { defaultModelSelection: undefined }
            : {}),
        };
    void updateConfig(patch)
      .then(() => toast.success(t('providers.defaults.saved')))
      .catch(() => toast.error(t('providers.defaults.saveFailed')));
  };

  const handleSelectModel = (modelId: string) => {
    const reconciledEffort = resolveAntigravityEffortForSwitch({
      model: modelId,
      currentEffort: activeEffort,
      models,
    });
    const cleanEffort = normalizeEffort(reconciledEffort);
    const nextEfforts = { ...(config.providerDefaultReasoningEfforts ?? {}) };
    if (cleanEffort) {
      nextEfforts[ANTIGRAVITY_CLI_PROVIDER_ID] = cleanEffort;
    } else {
      delete nextEfforts[ANTIGRAVITY_CLI_PROVIDER_ID];
    }

    const patch: Partial<AppConfig> = {
      providerPrimaryModels: {
        ...(config.providerPrimaryModels ?? {}),
        [ANTIGRAVITY_CLI_PROVIDER_ID]: modelId,
      },
      providerDefaultReasoningEfforts: nextEfforts,
      ...(isGlobalDefault
        ? {
            defaultProviderId: ANTIGRAVITY_CLI_PROVIDER_ID,
            defaultModelSelection: buildGlobalSelection(modelId, cleanEffort),
          }
        : {}),
    };
    void updateConfig(patch)
      .then(() => toast.success(t('providers.defaults.saved')))
      .catch(() => toast.error(t('providers.defaults.saveFailed')));
  };

  const handleSelectEffort = (level: string) => {
    const cleanEffort = normalizeEffort(level);
    const nextEfforts = { ...(config.providerDefaultReasoningEfforts ?? {}) };
    if (cleanEffort) {
      nextEfforts[ANTIGRAVITY_CLI_PROVIDER_ID] = cleanEffort;
    } else {
      delete nextEfforts[ANTIGRAVITY_CLI_PROVIDER_ID];
    }

    const patch: Partial<AppConfig> = {
      providerDefaultReasoningEfforts: nextEfforts,
      ...(isGlobalDefault && selectedModel
        ? {
            defaultProviderId: ANTIGRAVITY_CLI_PROVIDER_ID,
            defaultModelSelection: buildGlobalSelection(selectedModel, cleanEffort),
          }
        : {}),
    };
    void updateConfig(patch)
      .then(() => toast.success(t('providers.defaults.saved')))
      .catch(() => toast.error(t('providers.defaults.saveFailed')));
  };

  const chip = (selected: boolean) =>
    `inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
      selected
        ? 'border-[var(--accent)] bg-[var(--accent)]/10 text-[var(--accent)]'
        : 'border-[var(--line)] text-[var(--ink-muted)] hover:border-[var(--line-strong)] hover:text-[var(--ink)]'
    }`;

  const emptyStatusLabel =
    catalog.readiness === 'not_installed'
      ? t('providers.antigravityCli.notInstalled')
      : catalog.readiness === 'protocol_outdated'
        ? t('providers.antigravityCli.needsUpdate')
        : catalog.readiness === 'auth_required'
          ? t('providers.antigravityCli.notLoggedIn')
          : t('providers.antigravityCli.unavailable');

  return (
    <OverlayBackdrop
      onClose={onClose}
      className="z-[220] px-4 py-6"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Antigravity CLI"
        data-antigravity-settings-dialog
        className="w-full max-w-lg overflow-hidden rounded-[var(--radius-xl)] border border-[var(--line)] bg-[var(--paper-elevated)] shadow-xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-[var(--line)] px-5 py-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--line)] bg-[var(--paper)]">
              <ModelVendorIcon modelId="antigravity" className="h-5 w-5" />
            </div>
            <div className="flex min-w-0 items-center gap-2">
              <h3 className="truncate text-base font-semibold text-[var(--ink)]">
                Antigravity CLI
              </h3>
              {catalog.version && catalog.readiness !== 'not_installed' && (
                <span className="shrink-0 rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
                  {catalog.version}
                </span>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={onRefresh}
              disabled={catalog.loading}
              aria-label={t('providers.antigravityCli.refresh')}
              title={t('providers.antigravityCli.refresh')}
              className="rounded-lg p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:opacity-50"
            >
              <RefreshIcon className={`h-4 w-4 ${catalog.loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label={t('common.close', { defaultValue: 'Close' })}
              className="rounded-lg p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
            >
              <CloseIcon className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="p-5">
          {models.length === 0 ? (
            <div className="flex items-center justify-between gap-3 rounded-xl border border-dashed border-[var(--line)] bg-[var(--paper)] px-4 py-5">
              <span className="text-sm text-[var(--ink-muted)]">
                {emptyStatusLabel}
              </span>
              <button
                type="button"
                onClick={onRefresh}
                disabled={catalog.loading}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)] disabled:opacity-50"
              >
                <RefreshIcon className={`h-3.5 w-3.5 ${catalog.loading ? 'animate-spin' : ''}`} />
                {t('providers.antigravityCli.refresh')}
              </button>
            </div>
          ) : (
            <section className="rounded-xl border border-[var(--line)] p-4" data-provider-defaults>
              <h4 className="text-sm font-semibold text-[var(--ink)]">
                {t('providers.defaults.title')}
              </h4>

              {/* Global default toggle */}
              <div className="mt-3 flex items-center justify-between gap-3">
                <span className="text-sm text-[var(--ink)]">
                  {t('providers.defaults.defaultProvider')}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={isGlobalDefault}
                  aria-label={t('providers.defaults.defaultProvider')}
                  disabled={!selectedModel}
                  onClick={() => handleToggleGlobalDefault(!isGlobalDefault)}
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border-2 border-transparent transition-colors disabled:opacity-50 ${
                    isGlobalDefault ? 'bg-[var(--accent)]' : 'bg-[var(--line-strong)]'
                  }`}
                >
                  <span
                    className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-[var(--paper-elevated)] shadow transition ${
                      isGlobalDefault ? 'translate-x-4' : 'translate-x-0'
                    }`}
                  />
                </button>
              </div>

              {/* Default model selection */}
              <div className="mt-3.5">
                <div className="mb-2 text-xs font-medium text-[var(--ink-muted)]">
                  {t('providers.defaults.defaultModel')}
                </div>
                <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={t('providers.defaults.defaultModel')}>
                  {models.map((m) => {
                    const selected = m.value === selectedModel;
                    return (
                      <button
                        key={m.value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => handleSelectModel(m.value)}
                        className={chip(selected)}
                      >
                        <ModelVendorIcon
                          modelId={m.value}
                          modelName={m.displayName}
                          className="h-3.5 w-3.5"
                        />
                        <span>{m.displayName || m.value}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Default reasoning effort */}
              {effortChoices.length > 0 && (
                <div className="mt-3.5">
                  <div className="mb-2 text-xs font-medium text-[var(--ink-muted)]">
                    {t('providers.defaults.defaultEffort')}
                  </div>
                  <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={t('providers.defaults.defaultEffort')}>
                    {effortChoices.map((level) => {
                      const selected = level === activeEffort;
                      const label =
                        level === REASONING_EFFORT_DEFAULT
                          ? t('providers.defaults.effortDefault')
                          : level.charAt(0).toUpperCase() + level.slice(1);
                      return (
                        <button
                          key={level}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          title={REASONING_EFFORT_DESCRIPTIONS[level]}
                          onClick={() => handleSelectEffort(level)}
                          className={chip(selected)}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      </div>
    </OverlayBackdrop>
  );
}

export default AntigravityCliSettingsDialog;
