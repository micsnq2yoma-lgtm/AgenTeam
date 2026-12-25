import { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ChatModelPickerPopover,
  formatReasoningEffortLabel,
  type ModelPickerGroup,
} from '@/components/chat-input/ChatModelPickerPopover';
import { ChevronDownIcon, LoaderIcon, ZapIcon } from '@/components/icons';
import { ModelVendorIcon, resolveProviderIconHint } from '@/components/ModelVendorIcon';
import { useToast } from '@/components/Toast';
import type { AppConfig } from '@/config/types';
import { useAntigravityCatalog } from '@/hooks/useAntigravityCatalog';
import { useAvailableProviders } from '@/hooks/useAvailableProviders';
import {
  filterVisibleProvidersForModelMenu,
  findAntigravityRuntimeModel,
  normalizeAntigravityRuntimeModels,
} from '@/utils/antigravityCatalog';
import {
  reconcileReasoningEffortForChoices,
  resolveProviderModelEffortConfig,
  resolveRuntimeModelEffortConfig,
  resolveSelectedModelEffortConfig,
} from '@/utils/modelPickerEffort';
import {
  resolveAntigravityModelDisplayName,
  resolveProviderModelDisplayName,
} from '@/utils/modelDisplayName';
import { openExternal } from '@/utils/openExternal';
import {
  isProviderModelCompatibleWithRuntime,
  resolveModelPickerRuntimeIdentity,
} from '@/utils/runtimeProviderProjection';
import { clampEffortForProviderModel } from '@/utils/reasoningEffortClamp';
import { ANTIGRAVITY_CLI_PROVIDER_ID } from '../../../../shared/executionTarget';
import { isRuntimeBackedProvider } from '../../../../shared/providerExecution';
import { REASONING_EFFORT_DEFAULT } from '../../../../shared/reasoningEffort';
import type { RuntimeDetection, RuntimeType } from '../../../../shared/types/runtime';

const ANTIGRAVITY_INSTALL_DOCS_URL = 'https://antigravity.google/docs/cli/tutorial';

type DefaultModelSelection = AppConfig['defaultModelSelection'];

interface DefaultModelSettingProps {
  selection: DefaultModelSelection;
  runtime: RuntimeType;
  antigravityDetection?: RuntimeDetection;
  onRedetectAntigravity?: () => void;
  updateConfig: (patch: Partial<AppConfig>) => Promise<void>;
  /** Compact inline bar presentation for the top of the Models settings page. */
  compact?: boolean;
}

function normalizeEffort(effort: string | undefined): string | undefined {
  const trimmed = effort?.trim();
  return trimmed && trimmed !== REASONING_EFFORT_DEFAULT ? trimmed : undefined;
}

function buildSelection(
  providerId: string,
  model: string,
  effort: string | undefined,
): { providerId: string; model: string; reasoningEffort?: string } {
  const reasoningEffort = normalizeEffort(effort);
  return {
    providerId,
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

function isSameSelection(a: DefaultModelSelection, b: DefaultModelSelection): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.providerId === b.providerId
    && (a.model === b.model || a.model.toLowerCase() === b.model.toLowerCase())
    && normalizeEffort(a.reasoningEffort) === normalizeEffort(b.reasoningEffort);
}

export function DefaultModelSetting({
  selection,
  runtime,
  antigravityDetection,
  onRedetectAntigravity,
  updateConfig,
  compact = false,
}: DefaultModelSettingProps) {
  const { t } = useTranslation('settings');
  const { t: tChat } = useTranslation('chat');
  const toast = useToast();
  const providers = useAvailableProviders();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const antigravityCatalog = useAntigravityCatalog({
    detection: antigravityDetection,
    enabled: antigravityDetection?.installed === true,
    onRedetect: onRedetectAntigravity,
  });

  const antigravityModels = useMemo(
    () => normalizeAntigravityRuntimeModels(antigravityCatalog.models),
    [antigravityCatalog.models],
  );

  const visibleProviders = useMemo(
    () => filterVisibleProvidersForModelMenu(providers),
    [providers],
  );

  // A model row with reasoning-effort tiers is committed by the popover only
  // after the person clicks a tier: it calls `select()` and then
  // `onReasoningEffortChange(level)`. Remember the pending model here so both
  // values are written in one config update instead of racing two saves.
  const pendingSelectionRef = useRef<{ providerId: string; model: string } | null>(null);

  const save = useCallback(async (next: DefaultModelSelection) => {
    if (isSameSelection(next, selection)) return;
    setSaving(true);
    try {
      const patch: Partial<AppConfig> = { defaultModelSelection: next };
      // Keep the legacy provider default in lockstep. Every fallback path
      // (launcher, server-side session birth, helper models) still reads
      // `defaultProviderId`; leaving it behind is what made the first open
      // after a Settings change resurrect the previous model.
      if (next?.providerId && providers.some(provider => provider.id === next.providerId)) {
        patch.defaultProviderId = next.providerId;
      }
      await updateConfig(patch);
    } catch {
      toast.error(t('general.saveFailedRetry'));
    } finally {
      setSaving(false);
    }
  }, [providers, selection, t, toast, updateConfig]);

  const selectModel = useCallback((
    providerId: string,
    model: string,
    effortConfig: ReturnType<typeof resolveProviderModelEffortConfig>,
  ) => {
    if (effortConfig.effortChoices && effortConfig.effortChoices.length > 0) {
      // Wait for the tier click; closing here would strand the picker.
      pendingSelectionRef.current = { providerId, model };
      return;
    }
    pendingSelectionRef.current = null;
    // The new model has no tiers, so any saved tier is no longer valid.
    // Reconcile anyway for models whose tiers merely load later.
    const effort = reconcileReasoningEffortForChoices(
      selection?.reasoningEffort,
      effortConfig.effortChoices ?? [],
      { defaultReasoningEffort: effortConfig.defaultReasoningEffort },
    );
    setOpen(false);
    void save(buildSelection(providerId, model, effort));
  }, [save, selection?.reasoningEffort]);

  const handleEffortChange = useCallback((level: string) => {
    const base = pendingSelectionRef.current ?? selection;
    pendingSelectionRef.current = null;
    if (!base) return;
    void save(buildSelection(base.providerId, base.model, level));
  }, [save, selection]);

  const groups = useMemo<ModelPickerGroup[]>(() => {
    const result: ModelPickerGroup[] = [];

    for (const provider of visibleProviders) {
      const compatibleModels = provider.models.filter(model =>
        isProviderModelCompatibleWithRuntime(runtime, provider, model.model),
      );
      if (compatibleModels.length === 0) continue;
      const vendorHint = resolveProviderIconHint(provider);
      result.push({
        id: provider.id,
        name: provider.name,
        iconVendorHint: vendorHint,
        iconVendorName: provider.vendor || provider.name,
        models: compatibleModels.map(model => {
          const effortConfig = resolveProviderModelEffortConfig(provider, model);
          return {
            id: model.model,
            name: model.modelName || model.model,
            groupId: provider.id,
            groupName: provider.name,
            modalities: model.inputModalities,
            hideReasoningEffort: model.hideReasoningEffort === true,
            effortChoices: effortConfig.effortChoices,
            defaultReasoningEffort: effortConfig.defaultReasoningEffort,
            effortDescriptions: effortConfig.effortDescriptions,
            select: () => selectModel(provider.id, model.model, effortConfig),
          };
        }),
      });
    }

    const shouldShowAntigravity =
      antigravityCatalog.readiness !== 'not_installed'
      || selection?.providerId === ANTIGRAVITY_CLI_PROVIDER_ID;

    if (shouldShowAntigravity) {
      if (antigravityCatalog.readiness === 'protocol_outdated') {
        const outdatedNotice = (
          <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs" role="status">
            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--ink)]">
              <span>Antigravity</span>
              <span className="inline-flex items-center gap-1 text-[var(--warning)]">
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--warning)]" aria-hidden="true" />
                {tChat('input.antigravityStatus.needsUpdate')}
              </span>
            </span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setOpen(false);
                void openExternal(ANTIGRAVITY_INSTALL_DOCS_URL);
              }}
              className="shrink-0 rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] px-2 py-0.5 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)]"
            >
              {tChat('input.antigravityStatus.updateAction')}
            </button>
          </div>
        );
        result.push({
          id: ANTIGRAVITY_CLI_PROVIDER_ID,
          name: 'Antigravity',
          iconVendorHint: 'antigravity',
          hasWarning: true,
          notice: outdatedNotice,
          models: [],
        });
      } else if (antigravityCatalog.readiness === 'auth_required') {
        result.push({
          id: ANTIGRAVITY_CLI_PROVIDER_ID,
          name: 'Antigravity',
          iconVendorHint: 'antigravity',
          hasWarning: true,
          notice: (
            <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs" role="status">
              <span className="inline-flex items-center gap-1.5 text-[var(--ink-muted)]">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warning)]" aria-hidden="true" />
                {tChat('input.antigravityStatus.notLoggedIn')}
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setOpen(false);
                  void openExternal(ANTIGRAVITY_INSTALL_DOCS_URL);
                }}
                className="shrink-0 rounded-md bg-[var(--button-primary-bg)] px-2.5 py-0.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)]"
              >
                {tChat('input.antigravityStatus.loginAction')}
              </button>
            </div>
          ),
          models: [],
        });
      } else if (antigravityCatalog.readiness === 'unavailable') {
        // The CLI is installed (and may be signed in) but the catalogue could
        // not be read. Offer a retry instead of a misleading Login action.
        result.push({
          id: ANTIGRAVITY_CLI_PROVIDER_ID,
          name: 'Antigravity',
          iconVendorHint: 'antigravity',
          hasWarning: true,
          notice: (
            <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs text-[var(--ink-muted)]" role="status">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warning)]" aria-hidden="true" />
                {tChat('input.runtimeModelCatalogFailed')}
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  antigravityCatalog.refresh();
                }}
                className="shrink-0 text-[var(--accent)] hover:underline"
              >
                {tChat('input.refreshModelCatalog')}
              </button>
            </div>
          ),
          models: [],
        });
      } else if (antigravityCatalog.readiness === 'ready') {
        const agyLoading = antigravityCatalog.loading && antigravityModels.length === 0;
        const agyError = antigravityCatalog.error && antigravityModels.length === 0;
        result.push({
          id: ANTIGRAVITY_CLI_PROVIDER_ID,
          name: 'Antigravity',
          iconVendorHint: 'antigravity',
          hasWarning: Boolean(agyError),
          notice: agyError ? (
            <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs text-[var(--ink-muted)]" role="status">
              <span>{tChat('input.runtimeModelCatalogFailed')}</span>
              <button
                type="button"
                className="shrink-0 text-[var(--accent)] hover:underline"
                onClick={(e) => {
                  e.stopPropagation();
                  antigravityCatalog.refresh();
                }}
              >
                {tChat('input.refreshModelCatalog')}
              </button>
            </div>
          ) : agyLoading ? (
            <div role="status" className="flex items-center gap-2 px-2 py-1.5 text-xs text-[var(--ink-muted)]">
              <LoaderIcon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
              {tChat('input.modelCatalogLoading')}
            </div>
          ) : undefined,
          models: antigravityModels.map(model => {
            const effortConfig = resolveRuntimeModelEffortConfig(
              'antigravity',
              model,
              antigravityModels,
            );
            return {
              id: model.value,
              name: model.displayName,
              groupId: ANTIGRAVITY_CLI_PROVIDER_ID,
              groupName: 'Antigravity',
              effortChoices: effortConfig.effortChoices,
              defaultReasoningEffort: effortConfig.defaultReasoningEffort,
              effortDescriptions: effortConfig.effortDescriptions,
              select: () => selectModel(ANTIGRAVITY_CLI_PROVIDER_ID, model.value, effortConfig),
            };
          }),
        });
      }
    }

    return result;
  }, [
    antigravityCatalog,
    antigravityModels,
    runtime,
    selectModel,
    selection?.providerId,
    tChat,
    visibleProviders,
  ]);

  const resolvedSelection = useMemo(() => {
    if (!selection) {
      return {
        isAuto: true,
        available: true,
        groupId: undefined,
        modelId: undefined,
        displayLabel: t('general.defaultModelAutomatic'),
        fullTitle: t('general.defaultModelAutomatic'),
        iconVendorHint: undefined,
        iconModelName: undefined,
      };
    }

    if (selection.providerId === ANTIGRAVITY_CLI_PROVIDER_ID) {
      const matched = findAntigravityRuntimeModel(antigravityModels, selection.model);
      const displayName = resolveAntigravityModelDisplayName(
        antigravityModels,
        selection.model,
        selection.model,
      );
      const available = antigravityCatalog.readiness === 'ready'
        && (Boolean(matched) || antigravityCatalog.loading);
      return {
        isAuto: false,
        available,
        groupId: ANTIGRAVITY_CLI_PROVIDER_ID,
        modelId: matched?.value ?? selection.model,
        displayLabel: displayName,
        fullTitle: `Antigravity · ${displayName}`,
        iconVendorHint: selection.model || 'antigravity',
        iconModelName: displayName,
      };
    }

    const matchedProvider = visibleProviders.find(p => p.id === selection.providerId);
    const matchedModel = matchedProvider?.models.find(
      m => isProviderModelCompatibleWithRuntime(runtime, matchedProvider, m.model)
        && (m.model === selection.model || m.model.toLowerCase() === selection.model.toLowerCase()),
    );
    if (matchedProvider && matchedModel) {
      const displayName = resolveProviderModelDisplayName(
        matchedProvider,
        matchedModel.model,
        matchedModel.modelName || matchedModel.model,
      );
      return {
        isAuto: false,
        available: true,
        groupId: matchedProvider.id,
        modelId: matchedModel.model,
        displayLabel: displayName,
        fullTitle: `${matchedProvider.name} · ${displayName}`,
        iconVendorHint: matchedModel.model,
        iconModelName: displayName,
      };
    }

    return {
      isAuto: false,
      available: false,
      groupId: selection.providerId.startsWith('org:') ? selection.providerId : undefined,
      modelId: undefined,
      displayLabel: t('general.defaultModelUnavailable'),
      fullTitle: t('general.defaultModelUnavailable'),
      iconVendorHint: selection.model,
      iconModelName: selection.model,
    };
  }, [
    antigravityCatalog.loading,
    antigravityCatalog.readiness,
    antigravityModels,
    runtime,
    selection,
    t,
    visibleProviders,
  ]);

  // Capability of the model the global default currently points at. Resolved
  // from the provider itself (builtin API vs. managed Codex) or the
  // Antigravity catalogue, so every Runtime reports its real tier list.
  const selectedEffortConfig = useMemo(() => {
    const selectedProvider = providers.find(provider => provider.id === selection?.providerId);
    const identity = resolveModelPickerRuntimeIdentity(selection?.providerId, selectedProvider);
    return resolveSelectedModelEffortConfig({
      runtime: identity?.runtime,
      providerId: selection?.providerId,
      model: selection?.model,
      availableProviders: providers,
      normalizedAgyModels: antigravityModels,
    });
  }, [antigravityModels, providers, selection?.model, selection?.providerId]);

  const displayedEffort = useMemo(() => {
    const selectedProvider = providers.find(provider => provider.id === selection?.providerId);
    const selectedModelEntity = selectedProvider?.models.find(
      model => model.model === (selection?.model ?? selectedProvider.primaryModel),
    );
    if (selectedModelEntity?.hideReasoningEffort === true || selectedEffortConfig.effortChoices === null) {
      return undefined;
    }
    const configured = normalizeEffort(selection?.reasoningEffort) ?? REASONING_EFFORT_DEFAULT;
    if (configured === REASONING_EFFORT_DEFAULT) {
      return configured;
    }
    if (selectedProvider && !isRuntimeBackedProvider(selectedProvider)) {
      return clampEffortForProviderModel({
        effort: configured,
        provider: selectedProvider,
        model: selection?.model,
      });
    }
    // A tier saved before the model/catalogue changed may no longer exist;
    // show the same fallback the picker would persist.
    return reconcileReasoningEffortForChoices(
      configured,
      selectedEffortConfig.effortChoices,
      { defaultReasoningEffort: selectedEffortConfig.defaultReasoningEffort },
    );
  }, [providers, selectedEffortConfig, selection?.model, selection?.providerId, selection?.reasoningEffort]);

  const title = t('general.defaultModelTitle');
  const hasSelectableChoices = groups.some(g => g.models.length > 0) || antigravityCatalog.loading;

  return (
    <div
      className={
        compact
          ? 'flex min-w-0 flex-1 items-center gap-3'
          : 'mt-4 flex items-center justify-between gap-4 border-t border-[var(--line)] pt-4'
      }
    >
      <div className={compact ? 'shrink-0' : 'min-w-0 flex-1'}>
        <p className={compact ? 'text-xs font-medium text-[var(--ink-muted)]' : 'text-sm font-medium text-[var(--ink)]'}>
          {title}
        </p>
        {!compact && !hasSelectableChoices && groups.length === 0 && (
          <p className="text-xs text-[var(--ink-muted)]">
            {t('general.defaultModelNoProviders')}
          </p>
        )}
      </div>

      <button
        ref={triggerRef}
        type="button"
        aria-label={title}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={resolvedSelection.fullTitle}
        disabled={saving || (!selection && groups.length === 0)}
        onClick={() => setOpen(v => !v)}
        className={`flex items-center justify-between gap-2 rounded-lg border border-[var(--line)] px-3 text-left text-sm transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50 ${
          compact ? 'h-8 min-w-0 max-w-xs flex-1' : 'h-9 w-72 max-w-[45%] shrink-0'
        } ${
          open
            ? 'bg-[var(--hover-bg)] text-[var(--ink)]'
            : 'bg-transparent text-[var(--ink)] hover:bg-[var(--hover-bg)]'
        }`}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2">
          {resolvedSelection.isAuto ? (
            <ZapIcon aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
          ) : (
            <ModelVendorIcon
              modelId={resolvedSelection.iconVendorHint ?? ''}
              modelName={resolvedSelection.iconModelName}
              className={`h-4 w-4 shrink-0 ${resolvedSelection.available ? '' : 'opacity-60'}`}
            />
          )}
          <span className="inline-flex min-w-0 items-baseline flex-1 gap-2">
            <span
              className={`min-w-0 flex-1 truncate ${
                resolvedSelection.available ? 'text-[var(--ink)]' : 'text-[var(--ink-muted)]'
              }`}
            >
              {resolvedSelection.displayLabel}
            </span>
            {displayedEffort && displayedEffort !== REASONING_EFFORT_DEFAULT && (
              <span
                data-default-effort={displayedEffort}
                className="shrink-0 rounded-md bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs font-medium text-[var(--ink-muted)]"
              >
                {formatReasoningEffortLabel(displayedEffort, tChat)}
              </span>
            )}
          </span>
        </span>
        <ChevronDownIcon
          aria-hidden="true"
          className={`h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)] transition-transform ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      <ChatModelPickerPopover
        open={open}
        onClose={() => {
          pendingSelectionRef.current = null;
          setOpen(false);
        }}
        anchorRef={triggerRef}
        placement="bottom-end"
        groups={groups}
        selectedGroupId={resolvedSelection.groupId}
        selectedModelId={resolvedSelection.modelId}
        reasoningEffort={displayedEffort ?? REASONING_EFFORT_DEFAULT}
        onReasoningEffortChange={handleEffortChange}
        activeEffortChoices={selectedEffortConfig.effortChoices}
        activeDefaultReasoningEffort={selectedEffortConfig.defaultReasoningEffort}
        activeEffortDescriptions={selectedEffortConfig.effortDescriptions}
        activeModelDisplayName={resolvedSelection.displayLabel}
        topAction={{
          label: t('general.defaultModelAutomatic'),
          icon: <ZapIcon aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />,
          selected: resolvedSelection.isAuto,
          onSelect: () => {
            pendingSelectionRef.current = null;
            void save(undefined);
          },
        }}
      />
    </div>
  );
}
