/**
 * Shared reasoning-effort capability resolver for model picker menus
 * (chat input, new-team template config, team employee config, etc.).
 *
 * Keeps every configuration entry point aligned with SimpleChatInput's
 * runtime/provider/model capability rules so the exact same model always
 * exposes the exact same reasoning-effort choices across the entire UI.
 */

import type { ModelEntity, Provider } from '@/config/types';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
} from '../../shared/executionTarget';
import { isRuntimeBackedProvider } from '../../shared/providerExecution';
import {
  REASONING_EFFORT_DEFAULT,
  REASONING_EFFORT_DESCRIPTIONS,
  reasoningEffortChoices,
} from '../../shared/reasoningEffort';
import type { RuntimeModelInfo, RuntimeType } from '../../shared/types/runtime';
import {
  antigravityEffortChoicesForModel,
  findAntigravityRuntimeModel,
} from './antigravityCatalog';
import { findRuntimeModel } from './modelDisplayName';

export interface ResolvedModelEffortConfig {
  /** Supported non-default reasoning effort levels, or `null` when unsupported. */
  effortChoices: readonly string[] | null;
  /** Runtime/provider-reported default effort tier, if any. */
  defaultReasoningEffort?: string;
  /** Tooltip descriptions keyed by effort level. */
  effortDescriptions: Record<string, string>;
}

/**
 * Convert runtime-reported `supportedReasoningEfforts` metadata into the
 * description map expected by `ChatModelPickerPopover`.
 */
export function toEffortDescriptionMap(
  options?: readonly { reasoningEffort: string; description?: string }[],
): Record<string, string> {
  const map: Record<string, string> = { ...REASONING_EFFORT_DESCRIPTIONS };
  for (const option of options ?? []) {
    if (option.description) {
      map[option.reasoningEffort] = option.description;
    }
  }
  return map;
}

/**
 * Resolve reasoning-effort choices for a Provider model (either a builtin API
 * provider like DeepSeek/Anthropic/OpenAI or a runtime-backed managed provider
 * like Codex Subscription).
 */
export function resolveProviderModelEffortConfig(
  provider: Provider,
  model: Pick<
    ModelEntity,
    'model' | 'supportsThinking' | 'hideReasoningEffort' | 'supportedReasoningEfforts' | 'defaultReasoningEffort'
  >,
): ResolvedModelEffortConfig {
  if (model.hideReasoningEffort === true || model.supportsThinking === false) {
    return {
      effortChoices: null,
      defaultReasoningEffort: undefined,
      effortDescriptions: REASONING_EFFORT_DESCRIPTIONS,
    };
  }
  if (isRuntimeBackedProvider(provider)) {
    return {
      effortChoices: model.supportedReasoningEfforts?.map((option) => option.reasoningEffort) ?? [],
      defaultReasoningEffort: model.defaultReasoningEffort,
      effortDescriptions: toEffortDescriptionMap(model.supportedReasoningEfforts),
    };
  }

  if (model.supportedReasoningEfforts !== undefined) {
    const choices = model.supportedReasoningEfforts
      .map((option) => option.reasoningEffort.trim())
      .filter(Boolean);
    const trimmedDefault = model.defaultReasoningEffort?.trim();
    const validDefault =
      choices.length === 0
        ? undefined
        : trimmedDefault && choices.includes(trimmedDefault)
          ? trimmedDefault
          : trimmedDefault
            ? choices[0]
            : undefined;
    return {
      effortChoices: choices.length > 0 ? choices : null,
      defaultReasoningEffort: validDefault,
      effortDescriptions: toEffortDescriptionMap(model.supportedReasoningEfforts),
    };
  }

  return {
    effortChoices: reasoningEffortChoices(
      'builtin',
      provider.apiProtocol,
      provider.id,
      model.model,
      provider.config?.baseUrl,
    ),
    defaultReasoningEffort: model.defaultReasoningEffort,
    effortDescriptions: REASONING_EFFORT_DESCRIPTIONS,
  };
}

/**
 * Resolve reasoning-effort choices for an external CLI runtime model
 * (`antigravity`, `claude-code`, `codex`).
 */
export function resolveRuntimeModelEffortConfig(
  runtime: RuntimeType,
  model: RuntimeModelInfo,
  normalizedAntigravityModels?: readonly RuntimeModelInfo[],
): ResolvedModelEffortConfig {
  if (runtime === 'antigravity') {
    const catalog = normalizedAntigravityModels ?? [model];
    return {
      effortChoices: antigravityEffortChoicesForModel(catalog, model.value),
      defaultReasoningEffort: model.currentReasoningEffort ?? model.defaultReasoningEffort,
      effortDescriptions: toEffortDescriptionMap(model.supportedReasoningEfforts),
    };
  }

  const effortChoices = model.supportedReasoningEfforts?.length
    ? model.supportedReasoningEfforts.map((option) => option.reasoningEffort)
    : reasoningEffortChoices(runtime, undefined, undefined, model.value);

  return {
    effortChoices,
    defaultReasoningEffort: model.currentReasoningEffort ?? model.defaultReasoningEffort,
    effortDescriptions: model.supportedReasoningEfforts?.length
      ? toEffortDescriptionMap(model.supportedReasoningEfforts)
      : REASONING_EFFORT_DESCRIPTIONS,
  };
}

export interface ResolveSelectedModelEffortParams {
  runtime?: string;
  providerId?: string;
  model?: string;
  availableProviders: readonly Provider[];
  normalizedAgyModels?: readonly RuntimeModelInfo[];
  claudeCodeModels?: readonly RuntimeModelInfo[];
  codexCliModels?: readonly RuntimeModelInfo[];
}

/**
 * Resolve the active reasoning-effort config for a currently selected
 * `(runtime, providerId, model)` tuple.
 */
export function resolveSelectedModelEffortConfig({
  runtime,
  providerId,
  model,
  availableProviders,
  normalizedAgyModels = [],
  claudeCodeModels = [],
  codexCliModels = [],
}: ResolveSelectedModelEffortParams): ResolvedModelEffortConfig {
  const trimmedModel = model?.trim() ?? '';
  const trimmedProviderId = providerId?.trim() ?? '';
  const trimmedRuntime = runtime?.trim() ?? '';

  if (!trimmedModel && !trimmedProviderId) {
    return {
      effortChoices: null,
      effortDescriptions: REASONING_EFFORT_DESCRIPTIONS,
    };
  }

  const isAntigravity =
    trimmedRuntime === 'antigravity' || trimmedProviderId === ANTIGRAVITY_CLI_PROVIDER_ID;
  if (isAntigravity) {
    const matched = findAntigravityRuntimeModel(normalizedAgyModels, trimmedModel);
    if (matched) {
      return resolveRuntimeModelEffortConfig('antigravity', matched, normalizedAgyModels);
    }
    return {
      effortChoices: antigravityEffortChoicesForModel(normalizedAgyModels, trimmedModel || undefined),
      effortDescriptions: REASONING_EFFORT_DESCRIPTIONS,
    };
  }

  const isClaudeCode =
    trimmedRuntime === 'claude-code' || trimmedProviderId === CLAUDE_CODE_CLI_PROVIDER_ID;
  if (isClaudeCode) {
    const matched = findRuntimeModel(claudeCodeModels, trimmedModel, 'claude-code');
    if (matched) {
      return resolveRuntimeModelEffortConfig('claude-code', matched);
    }
    return {
      effortChoices: reasoningEffortChoices('claude-code', undefined, undefined, trimmedModel || undefined),
      effortDescriptions: REASONING_EFFORT_DESCRIPTIONS,
    };
  }

  const selectedProvider = availableProviders.find((p) => p.id === trimmedProviderId);
  const isSystemCodex =
    trimmedProviderId === SYSTEM_CODEX_PROVIDER_ID
    || (trimmedRuntime === 'codex' && !selectedProvider);
  if (isSystemCodex) {
    const matched = findRuntimeModel(codexCliModels, trimmedModel, 'codex');
    if (matched) {
      return resolveRuntimeModelEffortConfig('codex', matched);
    }
    return {
      effortChoices: reasoningEffortChoices('codex', undefined, undefined, trimmedModel || undefined),
      effortDescriptions: REASONING_EFFORT_DESCRIPTIONS,
    };
  }

  if (selectedProvider) {
    const matched = selectedProvider.models.find((m) => m.model === trimmedModel);
    if (matched) {
      return resolveProviderModelEffortConfig(selectedProvider, matched);
    }
    return resolveProviderModelEffortConfig(selectedProvider, { model: trimmedModel });
  }

  return {
    effortChoices: null,
    effortDescriptions: REASONING_EFFORT_DESCRIPTIONS,
  };
}

/**
 * Reconcile an existing `reasoningEffort` value when switching to a model with
 * `nextChoices`:
 * - If the new model does not support reasoning effort (`null` or empty), reset
 *   to `emptyValue` (`'default'` by default, or `''` for inherit-default forms).
 * - If the current effort is empty/`'default'`, preserve `emptyValue`.
 * - If the current effort is still supported by `nextChoices`, keep it.
 * - Otherwise fall back smoothly to `defaultReasoningEffort` (if supported) or
 *   `emptyValue`.
 */
export function reconcileReasoningEffortForChoices(
  currentEffort: string | undefined,
  nextChoices: readonly string[] | null,
  options?: {
    defaultReasoningEffort?: string;
    emptyValue?: string;
  },
): string {
  const emptyValue = options?.emptyValue ?? REASONING_EFFORT_DEFAULT;
  const trimmed = currentEffort?.trim() ?? '';

  if (!nextChoices || nextChoices.length === 0) {
    return emptyValue;
  }

  if (!trimmed || trimmed === REASONING_EFFORT_DEFAULT) {
    return emptyValue;
  }

  if (nextChoices.includes(trimmed)) {
    return trimmed;
  }

  const fallback = options?.defaultReasoningEffort?.trim();
  if (fallback && nextChoices.includes(fallback)) {
    return fallback;
  }

  return emptyValue;
}
