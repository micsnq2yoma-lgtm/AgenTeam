// HelperModelPicker — model selector for MA helper invocation surfaces.
//
// Self-contained Ghost-style toolbar trigger + Popover menu, used by both
// BugReportOverlay (floating dialog) and SettingsHelperInbox (inline entry
// in the Providers settings page). Both surfaces share the same logical
// concern: pick a (providerId, model) tuple from the user's available
// providers, defaulting to the helper Agent's persisted choice.
//
// Why a single component instead of two: the menu visual (provider-grouped
// list, "请先配置模型 →" empty state, selection styling) is what users
// associate with "this is the same helper across the app". Diverging visuals
// would invite drift — keeping one component keeps both surfaces in lock
// step on the picker.

import { useCallback, useMemo, useRef, useState } from 'react';
import { ChevronUpIcon } from '@/components/icons';
import { useTranslation } from 'react-i18next';

import { CODEX_SUBSCRIPTION_PROVIDER_ID, type Provider, type ProviderVerifyStatus } from '@/config/types';
import { isProviderAvailable } from '@/config/configService';
import { isRuntimeBackedProvider } from '../../shared/providerExecution';
import { ANTIGRAVITY_CLI_PROVIDER_ID } from '../../shared/executionTarget';
import type { RuntimeModelInfo } from '../../shared/types/runtime';
import type { PopoverPlacement } from '@/components/ui/Popover';
import {
    ChatModelPickerPopover,
    type ModelPickerGroup,
} from '@/components/chat-input/ChatModelPickerPopover';
import { ModelVendorIcon } from '@/components/ModelVendorIcon';
import {
    filterVisibleProvidersForModelMenu,
    findAntigravityRuntimeModel,
    normalizeAntigravityRuntimeModels,
} from '@/utils/antigravityCatalog';
import {
    resolveAntigravityModelDisplayName,
    resolveProviderModelDisplayName,
} from '@/utils/modelDisplayName';

export interface HelperModelPickerValue {
    providerId: string;
    model: string;
}

export interface HelperModelPickerProps {
    providers: Provider[];
    apiKeys: Record<string, string>;
    verifyStatus: Record<string, ProviderVerifyStatus>;
    value: HelperModelPickerValue;
    onChange: (providerId: string, model: string) => void;
    /** Called when the user clicks the empty-state CTA (no provider configured). */
    onNavigateToProviders?: () => void;
    /** Popover placement. Default `'top-start'` (toolbar at bottom of card). */
    placement?: PopoverPlacement;
    /**
     * Notified when the picker menu opens or closes. Surfaces that need to
     * coordinate Esc behavior (e.g. dialog Esc-to-close should defer to
     * picker Esc-to-close-menu) read this to know whether the menu is open.
     */
    onOpenChange?: (open: boolean) => void;
    /** Override the trigger button class. Default = Ghost toolbar style. */
    triggerClassName?: string;
    /** Optional Antigravity CLI folded/raw models to surface as a dedicated group. */
    antigravityModels?: readonly RuntimeModelInfo[];
}

const DEFAULT_TRIGGER_CLASS =
    'flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-sm font-medium ' +
    'text-[var(--ink-muted)] transition-colors ' +
    'hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]';

/**
 * Resolve a sensible default `(providerId, model)` for surfaces that mount
 * with no prior selection: prefer the helper Agent's persisted defaults if
 * (a) the provider is still usable AND (b) the model still exists in
 * provider.models (managed runtime models are validated by the runtime) — falling back to first available provider's primaryModel
 * otherwise. The membership check matters when a user removes a model from
 * a provider while the helper Agent still references it: without it the
 * picker would show a stale name while App.tsx's handler silently rebases
 * to primaryModel.
 *
 * Exposed as a named export so callers can compute their initial state
 * synchronously without inlining the same precedence logic. Returns empty
 * strings (caller treats as "no selection yet") when nothing is available.
 */
export function resolveInitialHelperModel(
    providers: Provider[],
    apiKeys: Record<string, string>,
    verifyStatus: Record<string, ProviderVerifyStatus>,
    persisted?: { providerId?: string; model?: string },
    antigravityModels?: readonly RuntimeModelInfo[],
): HelperModelPickerValue {
    const visibleProviders = filterVisibleProvidersForModelMenu(providers);
    const normalizedAgy = normalizeAntigravityRuntimeModels(antigravityModels);

    if (persisted?.providerId && persisted?.model) {
        if (persisted.providerId === ANTIGRAVITY_CLI_PROVIDER_ID) {
            if (normalizedAgy.length > 0) {
                const matched = findAntigravityRuntimeModel(normalizedAgy, persisted.model);
                return {
                    providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
                    model: matched?.value ?? persisted.model,
                };
            }
        } else {
            const p = visibleProviders.find(x => x.id === persisted.providerId);
            if (
                p &&
                isProviderAvailable(p, apiKeys, verifyStatus) &&
                (isRuntimeBackedProvider(p) || p.models.some(m => m.model === persisted.model))
            ) {
                return { providerId: p.id, model: persisted.model };
            }
        }
    }
    const first = visibleProviders.find(p => isProviderAvailable(p, apiKeys, verifyStatus) && p.primaryModel);
    if (first?.primaryModel) {
        return { providerId: first.id, model: first.primaryModel };
    }
    if (normalizedAgy.length > 0) {
        const defaultAgy = findAntigravityRuntimeModel(normalizedAgy, undefined) ?? normalizedAgy[0];
        if (defaultAgy?.value) {
            return { providerId: ANTIGRAVITY_CLI_PROVIDER_ID, model: defaultAgy.value };
        }
    }
    return { providerId: '', model: '' };
}

export function HelperModelPicker({
    providers,
    apiKeys,
    verifyStatus,
    value,
    onChange,
    onNavigateToProviders,
    placement = 'top-start',
    onOpenChange,
    triggerClassName,
    antigravityModels,
}: HelperModelPickerProps) {
    const { t } = useTranslation('app');
    const [open, setOpenState] = useState(false);
    const btnRef = useRef<HTMLButtonElement>(null);

    const setOpen = useCallback((v: boolean) => {
        setOpenState(v);
        onOpenChange?.(v);
    }, [onOpenChange]);

    const normalizedAgyModels = useMemo(
        () => normalizeAntigravityRuntimeModels(antigravityModels),
        [antigravityModels],
    );

    const isAntigravitySelected = value.providerId === ANTIGRAVITY_CLI_PROVIDER_ID;
    const selectedProvider = isAntigravitySelected
        ? undefined
        : providers.find(p => p.id === value.providerId);
    const modelDisplayName = useMemo(() => {
        if (!value.model) return t('helperModelPicker.noModelSelected');
        if (isAntigravitySelected) {
            return resolveAntigravityModelDisplayName(
                normalizedAgyModels,
                value.model,
                t('helperModelPicker.noModelSelected'),
            );
        }
        if (!selectedProvider) return t('helperModelPicker.noModelSelected');
        return resolveProviderModelDisplayName(selectedProvider, value.model, t('helperModelPicker.noModelSelected'));
    }, [isAntigravitySelected, normalizedAgyModels, selectedProvider, value.model, t]);

    const groups = useMemo<ModelPickerGroup[]>(() => {
        const result: ModelPickerGroup[] = [];
        if (normalizedAgyModels.length > 0) {
            result.push({
                id: ANTIGRAVITY_CLI_PROVIDER_ID,
                name: 'Antigravity',
                iconVendorHint: 'antigravity',
                iconVendorName: 'Antigravity',
                models: normalizedAgyModels.map((m) => ({
                    id: m.value,
                    name: m.displayName || m.value,
                    groupId: ANTIGRAVITY_CLI_PROVIDER_ID,
                    groupName: 'Antigravity',
                    select: () => {
                        onChange(ANTIGRAVITY_CLI_PROVIDER_ID, m.value);
                        setOpen(false);
                    },
                })),
            });
        }
        const availableProviders = filterVisibleProvidersForModelMenu(providers)
            .filter(p => isProviderAvailable(p, apiKeys, verifyStatus));
        for (const provider of availableProviders) {
            const iconVendorHint =
                provider.id === CODEX_SUBSCRIPTION_PROVIDER_ID
                    ? 'openai'
                    : (provider.models[0]?.model || provider.vendor || provider.id);
            result.push({
                id: provider.id,
                name: provider.name,
                iconVendorHint,
                iconVendorName: provider.name,
                models: provider.models.map((m) => ({
                    id: m.model,
                    name: m.modelName || m.model,
                    groupId: provider.id,
                    groupName: provider.name,
                    modalities: m.inputModalities,
                    select: () => {
                        onChange(provider.id, m.model);
                        setOpen(false);
                    },
                })),
            });
        }
        return result;
    }, [apiKeys, normalizedAgyModels, onChange, providers, setOpen, verifyStatus]);

    const hasSelectedIcon = Boolean(value.model && (isAntigravitySelected || selectedProvider));

    return (
        <>
            <button
                ref={btnRef}
                type="button"
                aria-expanded={open}
                aria-haspopup="dialog"
                onClick={() => setOpen(!open)}
                className={triggerClassName ?? DEFAULT_TRIGGER_CLASS}
            >
                {hasSelectedIcon ? (
                    <ModelVendorIcon
                        modelId={isAntigravitySelected ? (value.model || 'antigravity') : value.model}
                        modelName={modelDisplayName}
                        className="h-3.5 w-3.5 shrink-0"
                    />
                ) : null}
                <span className="max-w-[180px] truncate">{modelDisplayName}</span>
                <ChevronUpIcon className="h-3 w-3" />
            </button>
            <ChatModelPickerPopover
                open={open}
                onClose={() => setOpen(false)}
                anchorRef={btnRef}
                placement={placement}
                groups={groups}
                selectedGroupId={value.providerId || undefined}
                selectedModelId={value.model || undefined}
                reasoningEffort="default"
                onSetupProvider={onNavigateToProviders ? () => {
                    setOpen(false);
                    onNavigateToProviders();
                } : undefined}
            />
        </>
    );
}

export default HelperModelPicker;
