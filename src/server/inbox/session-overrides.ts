import {
  normalizeAntigravityReasoningEffort,
  resolveAcpModelSelection,
  splitAntigravityModelSlug,
} from '../../shared/antigravityModels';
import { CODEX_SUBSCRIPTION_PROVIDER_ID } from '../../shared/config-types';
import {
  createRuntimeBackedProviderIdentity,
  type RuntimeBackedProviderIdentity,
} from '../../shared/providerExecution';
import {
  createConcreteProviderRoute,
  type ProviderRoute,
} from '../../shared/providerRoute';
import {
  coerceReasoningEffortSettingForRuntime,
  isSdkEffortLevel,
  REASONING_EFFORT_DEFAULT,
} from '../../shared/reasoningEffort';
import type { RuntimeType } from '../../shared/types/runtime';

export const SESSION_TITLE_MAX_LENGTH = 120;

export const SESSION_REASONING_EFFORT_VALUES = [
  'default',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type SessionReasoningEffortInput = (typeof SESSION_REASONING_EFFORT_VALUES)[number];

/**
 * High-risk Session/Agent fields that callers must never override through
 * `session start` or `session update`. The owning Agent/Session keeps full
 * authority over runtime, permissions, providers, MCP, plugins, tools, and workspace.
 */
export const FORBIDDEN_SESSION_OVERRIDE_FIELDS = [
  'runtime',
  'runtimeSource',
  'permissionMode',
  'providerId',
  'providerRoute',
  'providerExecutionIdentity',
  'providerEnvJson',
  'runtimeConfig',
  'mcp',
  'mcpEnabledServers',
  'tools',
  'enabledOfficialToolIds',
  'plugins',
  'enabledPluginIds',
  'knowledgeBaseIds',
  'workspacePath',
] as const;

export interface ParsedSessionOverrides {
  title?: string;
  model?: string;
  reasoningEffort?: SessionReasoningEffortInput;
}

export type ParseSessionOverridesResult =
  | { ok: true; overrides: ParsedSessionOverrides }
  | { ok: false; code: string; message: string };

export function findForbiddenSessionOverrideField(
  body: Record<string, unknown>,
): string | undefined {
  return FORBIDDEN_SESSION_OVERRIDE_FIELDS.find(field => body[field] !== undefined);
}

export function normalizeSessionReasoningEffortInput(
  value: unknown,
): SessionReasoningEffortInput | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  const canonical = normalized === 'extra' ? 'xhigh' : normalized;
  return (SESSION_REASONING_EFFORT_VALUES as readonly string[]).includes(canonical)
    ? (canonical as SessionReasoningEffortInput)
    : undefined;
}

export function parseSessionOverrideFields(
  body: Record<string, unknown>,
  options?: { requireAtLeastOne?: boolean },
): ParseSessionOverridesResult {
  const overrides: ParsedSessionOverrides = {};

  if (body.title !== undefined) {
    if (typeof body.title !== 'string') {
      return {
        ok: false,
        code: 'invalid_title',
        message: 'title must be a non-empty string',
      };
    }
    const trimmed = body.title.trim();
    if (!trimmed) {
      return {
        ok: false,
        code: 'invalid_title',
        message: 'title must not be empty',
      };
    }
    if (trimmed.length > SESSION_TITLE_MAX_LENGTH) {
      return {
        ok: false,
        code: 'invalid_title',
        message: `title must be at most ${SESSION_TITLE_MAX_LENGTH} characters`,
      };
    }
    overrides.title = trimmed;
  }

  if (body.model !== undefined) {
    if (typeof body.model !== 'string' || !body.model.trim()) {
      return {
        ok: false,
        code: 'invalid_model',
        message: 'model must be a non-empty string',
      };
    }
    overrides.model = body.model.trim();
  }

  if (body.reasoningEffort !== undefined) {
    const normalized = normalizeSessionReasoningEffortInput(body.reasoningEffort);
    if (!normalized) {
      return {
        ok: false,
        code: 'invalid_reasoning_effort',
        message: `reasoningEffort must be one of: ${SESSION_REASONING_EFFORT_VALUES.join(', ')}`,
      };
    }
    overrides.reasoningEffort = normalized;
  }

  if (
    options?.requireAtLeastOne
    && overrides.title === undefined
    && overrides.model === undefined
    && overrides.reasoningEffort === undefined
  ) {
    return {
      ok: false,
      code: 'invalid_args',
      message: 'At least one of title, model, or reasoningEffort is required',
    };
  }

  return { ok: true, overrides };
}

export interface ResolvedRuntimeSessionOverrides {
  model?: string;
  reasoningEffort?: string;
  providerRoute?: ProviderRoute;
  providerExecutionIdentity?: RuntimeBackedProviderIdentity;
  modelChanged: boolean;
  reasoningEffortChanged: boolean;
}

export type ResolveRuntimeOverridesResult =
  | { ok: true; resolved: ResolvedRuntimeSessionOverrides }
  | { ok: false; code: string; message: string };

/**
 * Resolve optional `model` and `reasoningEffort` overrides consistently across
 * all four runtimes (builtin, antigravity, codex, claude-code).
 */
export function resolveRuntimeSessionOverrides(params: {
  runtime: RuntimeType;
  currentModel?: string;
  currentReasoningEffort?: string;
  providerId?: string;
  providerExecutionIdentity?: RuntimeBackedProviderIdentity;
  modelOverride?: string;
  reasoningEffortOverride?: SessionReasoningEffortInput;
}): ResolveRuntimeOverridesResult {
  const {
    runtime,
    currentModel,
    currentReasoningEffort,
    providerId,
    providerExecutionIdentity,
    modelOverride,
    reasoningEffortOverride,
  } = params;

  if (modelOverride === undefined && reasoningEffortOverride === undefined) {
    return {
      ok: true,
      resolved: {
        model: currentModel,
        reasoningEffort: currentReasoningEffort,
        modelChanged: false,
        reasoningEffortChanged: false,
      },
    };
  }

  if (runtime === 'antigravity') {
    const requestedModel = modelOverride?.trim() || undefined;
    const baseModel = requestedModel ?? currentModel?.trim() ?? undefined;

    if (reasoningEffortOverride !== undefined && reasoningEffortOverride !== REASONING_EFFORT_DEFAULT) {
      const agyEffort = normalizeAntigravityReasoningEffort(reasoningEffortOverride);
      if (!agyEffort) {
        return {
          ok: false,
          code: 'invalid_reasoning_effort',
          message: `Antigravity does not support reasoningEffort '${reasoningEffortOverride}'. Supported values: default, low, medium, high, xhigh, max.`,
        };
      }
      if (!baseModel) {
        return {
          ok: true,
          resolved: {
            model: currentModel,
            reasoningEffort: agyEffort,
            modelChanged: false,
            reasoningEffortChanged: true,
          },
        };
      }
      const split = splitAntigravityModelSlug(baseModel);
      const selection = resolveAcpModelSelection({
        model: baseModel,
        requestedEffort: agyEffort,
      });
      // When the base/requested model is a cold slug carrying an effort suffix
      // (e.g. `gemini-4-neon-medium`), upgrade the persisted slug to match the
      // requested effort (`gemini-4-neon-high`). When the caller supplied a
      // folded family id (`gemini-4-neon`), keep the family id for hot ACP
      // model selection and persist `reasoningEffort` for `thought_level`.
      const nextModel = split.effort ? selection.coldSlug : selection.modelId;
      return {
        ok: true,
        resolved: {
          model: nextModel,
          reasoningEffort: selection.thoughtLevel ?? agyEffort,
          modelChanged: nextModel !== currentModel,
          reasoningEffortChanged: true,
        },
      };
    }

    if (reasoningEffortOverride === REASONING_EFFORT_DEFAULT) {
      let nextModel = baseModel;
      if (baseModel) {
        const split = splitAntigravityModelSlug(baseModel);
        if (split.effort) {
          nextModel = split.familyId;
        }
      }
      return {
        ok: true,
        resolved: {
          model: nextModel,
          reasoningEffort: REASONING_EFFORT_DEFAULT,
          modelChanged: nextModel !== currentModel,
          reasoningEffortChanged: true,
        },
      };
    }

    // Only `modelOverride` was provided (no explicit `reasoningEffortOverride`).
    const split = requestedModel ? splitAntigravityModelSlug(requestedModel) : undefined;
    const nextReasoningEffort = split?.effort ?? currentReasoningEffort;
    return {
      ok: true,
      resolved: {
        model: requestedModel,
        reasoningEffort: nextReasoningEffort,
        modelChanged: requestedModel !== currentModel,
        reasoningEffortChanged: split?.effort !== undefined && split.effort !== currentReasoningEffort,
      },
    };
  }

  if (runtime === 'claude-code') {
    let nextReasoningEffort = currentReasoningEffort;
    if (reasoningEffortOverride !== undefined) {
      if (reasoningEffortOverride === REASONING_EFFORT_DEFAULT) {
        nextReasoningEffort = REASONING_EFFORT_DEFAULT;
      } else if (!isSdkEffortLevel(reasoningEffortOverride)) {
        return {
          ok: false,
          code: 'invalid_reasoning_effort',
          message: `Claude Code does not support reasoningEffort '${reasoningEffortOverride}'. Supported values: default, low, medium, high, xhigh, max.`,
        };
      } else {
        nextReasoningEffort = reasoningEffortOverride;
      }
    }
    const nextModel = modelOverride ?? currentModel;
    return {
      ok: true,
      resolved: {
        model: nextModel,
        reasoningEffort: nextReasoningEffort,
        modelChanged: modelOverride !== undefined && nextModel !== currentModel,
        reasoningEffortChanged: reasoningEffortOverride !== undefined,
      },
    };
  }

  if (runtime === 'codex') {
    const nextModel = modelOverride ?? currentModel;
    const nextReasoningEffort = reasoningEffortOverride !== undefined
      ? (reasoningEffortOverride === REASONING_EFFORT_DEFAULT
          ? REASONING_EFFORT_DEFAULT
          : coerceReasoningEffortSettingForRuntime(reasoningEffortOverride, 'codex'))
      : currentReasoningEffort;
    const nextIdentity = modelOverride !== undefined && providerExecutionIdentity
      ? createRuntimeBackedProviderIdentity({
          providerId: providerExecutionIdentity.providerId,
          model: modelOverride,
        })
      : undefined;
    return {
      ok: true,
      resolved: {
        model: nextModel,
        reasoningEffort: nextReasoningEffort,
        ...(nextIdentity ? { providerExecutionIdentity: nextIdentity } : {}),
        modelChanged: modelOverride !== undefined && nextModel !== currentModel,
        reasoningEffortChanged: reasoningEffortOverride !== undefined,
      },
    };
  }

  // Builtin runtime (Anthropic & OpenAI-compatible providers).
  const nextModel = modelOverride ?? currentModel;
  const nextReasoningEffort = reasoningEffortOverride !== undefined
    ? reasoningEffortOverride
    : currentReasoningEffort;
  const effectiveProviderId =
    providerId && providerId !== CODEX_SUBSCRIPTION_PROVIDER_ID
      ? providerId
      : undefined;
  const nextProviderRoute =
    modelOverride !== undefined && effectiveProviderId
      ? createConcreteProviderRoute(effectiveProviderId, modelOverride)
      : undefined;
  return {
    ok: true,
    resolved: {
      model: nextModel,
      reasoningEffort: nextReasoningEffort,
      ...(nextProviderRoute ? { providerRoute: nextProviderRoute } : {}),
      modelChanged: modelOverride !== undefined && nextModel !== currentModel,
      reasoningEffortChanged: reasoningEffortOverride !== undefined,
    },
  };
}
