import {
  normalizeAntigravityReasoningEffort,
  resolveAcpModelSelection,
  splitAntigravityModelSlug,
} from '../../shared/antigravityModels';
import {
  canonicalToRuntimePermissionMode,
  isCanonicalPermissionMode,
} from '../../shared/canonicalPermission';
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
import {
  coerceModelForRuntime,
  getRuntimePermissionModes,
  projectPermissionModeForRuntime,
  VALID_RUNTIMES,
  type RuntimeType,
} from '../../shared/types/runtime';
import { isSafeEmployeeIdentifier } from '../employees/employee-store';

export const SESSION_TITLE_MAX_LENGTH = 120;
export const SESSION_PROVIDER_ID_MAX_LENGTH = 128;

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
 * `session start` or `session update`.
 *
 * ISS-005 unlocks heterogeneous employee creation by allowing validated
 * `runtime`, `providerId`, `model`, `reasoningEffort`, and `permissionMode`
 * overrides while continuing to block privilege/boundary-breaking fields
 * (credentials, raw CLI config, workspace escape, MCP/tools/plugins/KB).
 */
export const FORBIDDEN_SESSION_OVERRIDE_FIELDS = [
  'runtimeSource',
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

const SAFE_PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

const KNOWN_PERMISSION_MODES = new Set<string>([
  'plan',
  'ask',
  'auto',
  'smartAuto',
  'full_access',
  'suggest',
  'default',
  'custom',
  'fullAgency',
  'acceptEdits',
  'bypassPermissions',
  'accept-edits',
  'auto-edit',
  'full-auto',
  'no-restrictions',
  'dangerously-skip-permissions',
  ...VALID_RUNTIMES.flatMap((rt) => getRuntimePermissionModes(rt).map((mode) => mode.value)),
]);

export interface ParsedSessionOverrides {
  title?: string;
  runtime?: RuntimeType;
  providerId?: string;
  model?: string;
  reasoningEffort?: SessionReasoningEffortInput;
  permissionMode?: string;
  employeeId?: string;
}

export type ParseSessionOverridesResult =
  | { ok: true; overrides: ParsedSessionOverrides }
  | { ok: false; code: string; message: string };

export function findForbiddenSessionOverrideField(
  body: Record<string, unknown>,
): string | undefined {
  return FORBIDDEN_SESSION_OVERRIDE_FIELDS.find(field => body[field] !== undefined);
}

export function normalizeSessionRuntimeInput(value: unknown): RuntimeType | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase();
  return (VALID_RUNTIMES as readonly string[]).includes(trimmed)
    ? (trimmed as RuntimeType)
    : undefined;
}

export function normalizeSessionPermissionModeInput(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return KNOWN_PERMISSION_MODES.has(trimmed) ? trimmed : undefined;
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

export function resolvePermissionModeForRuntimeOverride(
  mode: string,
  runtime: RuntimeType,
): string | undefined {
  const trimmed = mode.trim();
  if (!trimmed) return undefined;
  if (isCanonicalPermissionMode(trimmed)) {
    return canonicalToRuntimePermissionMode(runtime, trimmed);
  }
  const direct = projectPermissionModeForRuntime(trimmed, runtime);
  if (direct) return direct;
  if (runtime === 'codex' && trimmed === 'suggest') return 'suggest';
  return undefined;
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

  if (body.runtime !== undefined) {
    const normalized = normalizeSessionRuntimeInput(body.runtime);
    if (!normalized) {
      return {
        ok: false,
        code: 'invalid_runtime',
        message: `runtime must be one of: ${VALID_RUNTIMES.join(', ')}`,
      };
    }
    overrides.runtime = normalized;
  }

  if (body.providerId !== undefined) {
    if (typeof body.providerId !== 'string') {
      return {
        ok: false,
        code: 'invalid_provider_id',
        message: 'providerId must be a non-empty string',
      };
    }
    const trimmed = body.providerId.trim();
    if (
      !trimmed
      || trimmed.length > SESSION_PROVIDER_ID_MAX_LENGTH
      || !SAFE_PROVIDER_ID_PATTERN.test(trimmed)
    ) {
      return {
        ok: false,
        code: 'invalid_provider_id',
        message: 'providerId must be a valid non-empty identifier without whitespace',
      };
    }
    overrides.providerId = trimmed;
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

  if (body.permissionMode !== undefined) {
    const normalized = normalizeSessionPermissionModeInput(body.permissionMode);
    if (!normalized) {
      return {
        ok: false,
        code: 'invalid_permission_mode',
        message: `permissionMode '${String(body.permissionMode)}' is not a supported permission mode`,
      };
    }
    overrides.permissionMode = normalized;
  }

  if (body.employeeId !== undefined) {
    const trimmed = typeof body.employeeId === 'string' ? body.employeeId.trim() : '';
    if (!isSafeEmployeeIdentifier(trimmed)) {
      return {
        ok: false,
        code: 'invalid_employee_id',
        message: 'employeeId must be a safe identifier (letters, digits, ., _, -)',
      };
    }
    overrides.employeeId = trimmed;
  }

  if (
    overrides.runtime !== undefined
    && overrides.permissionMode !== undefined
    && !resolvePermissionModeForRuntimeOverride(overrides.permissionMode, overrides.runtime)
  ) {
    return {
      ok: false,
      code: 'invalid_permission_mode',
      message: `Runtime '${overrides.runtime}' does not support permissionMode '${overrides.permissionMode}'`,
    };
  }

  if (
    options?.requireAtLeastOne
    && overrides.title === undefined
    && overrides.runtime === undefined
    && overrides.providerId === undefined
    && overrides.model === undefined
    && overrides.reasoningEffort === undefined
    && overrides.permissionMode === undefined
  ) {
    return {
      ok: false,
      code: 'invalid_args',
      message: 'At least one of title, runtime, providerId, model, reasoningEffort, or permissionMode is required',
    };
  }

  return { ok: true, overrides };
}

export interface ResolvedRuntimeSessionOverrides {
  runtime: RuntimeType;
  providerId?: string;
  model?: string;
  reasoningEffort?: string;
  permissionMode?: string;
  providerRoute?: ProviderRoute;
  providerExecutionIdentity?: RuntimeBackedProviderIdentity;
  runtimeChanged: boolean;
  providerIdChanged: boolean;
  modelChanged: boolean;
  reasoningEffortChanged: boolean;
  permissionModeChanged: boolean;
}

export type ResolveRuntimeOverridesResult =
  | { ok: true; resolved: ResolvedRuntimeSessionOverrides }
  | { ok: false; code: string; message: string };

/**
 * Resolve optional `runtime`, `providerId`, `model`, `reasoningEffort`, and
 * `permissionMode` overrides consistently across all four runtimes
 * (`builtin`, `antigravity`, `codex`, `claude-code`).
 */
export function resolveRuntimeSessionOverrides(params: {
  runtime: RuntimeType;
  currentModel?: string;
  currentReasoningEffort?: string;
  currentPermissionMode?: string;
  providerId?: string;
  providerExecutionIdentity?: RuntimeBackedProviderIdentity;
  runtimeOverride?: RuntimeType;
  providerIdOverride?: string;
  modelOverride?: string;
  reasoningEffortOverride?: SessionReasoningEffortInput;
  permissionModeOverride?: string;
}): ResolveRuntimeOverridesResult {
  const {
    runtime,
    currentModel,
    currentReasoningEffort,
    currentPermissionMode,
    providerId,
    providerExecutionIdentity,
    runtimeOverride,
    providerIdOverride,
    modelOverride,
    reasoningEffortOverride,
    permissionModeOverride,
  } = params;

  const effectiveRuntime: RuntimeType = runtimeOverride ?? runtime;
  const runtimeChanged = runtimeOverride !== undefined && runtimeOverride !== runtime;

  // Validate providerId compatibility with effectiveRuntime.
  if (
    providerIdOverride !== undefined
    && effectiveRuntime !== 'builtin'
    && !(effectiveRuntime === 'codex' && providerIdOverride === CODEX_SUBSCRIPTION_PROVIDER_ID)
  ) {
    return {
      ok: false,
      code: 'invalid_provider_id',
      message: `providerId '${providerIdOverride}' is only supported with runtime 'builtin' (or '${CODEX_SUBSCRIPTION_PROVIDER_ID}' with 'codex')`,
    };
  }

  // Validate and project permissionMode override (if supplied).
  let nextPermissionMode = currentPermissionMode;
  let permissionModeChanged = false;
  if (permissionModeOverride !== undefined) {
    const projected = resolvePermissionModeForRuntimeOverride(permissionModeOverride, effectiveRuntime);
    if (!projected) {
      return {
        ok: false,
        code: 'invalid_permission_mode',
        message: `Runtime '${effectiveRuntime}' does not support permissionMode '${permissionModeOverride}'`,
      };
    }
    nextPermissionMode = projected;
    permissionModeChanged = projected !== currentPermissionMode;
  } else if (runtimeChanged && currentPermissionMode) {
    const projectedExisting = projectPermissionModeForRuntime(currentPermissionMode, effectiveRuntime);
    if (projectedExisting !== currentPermissionMode) {
      nextPermissionMode = projectedExisting;
      permissionModeChanged = true;
    }
  }

  // Reject explicit cross-family model override (e.g. claude-* on codex).
  if (modelOverride !== undefined && effectiveRuntime !== 'builtin') {
    const coerced = coerceModelForRuntime(modelOverride, effectiveRuntime);
    if (coerced === undefined) {
      return {
        ok: false,
        code: 'invalid_model',
        message: `Model '${modelOverride}' is incompatible with runtime '${effectiveRuntime}'`,
      };
    }
  }

  // When switching runtimes without an explicit modelOverride, drop obviously foreign models.
  const inheritedModel = runtimeChanged
    ? coerceModelForRuntime(currentModel, effectiveRuntime)
    : currentModel;

  const effectiveProviderId = effectiveRuntime === 'builtin'
    ? (providerIdOverride ?? providerId)
    : (effectiveRuntime === 'codex' && providerIdOverride === CODEX_SUBSCRIPTION_PROVIDER_ID
        ? providerIdOverride
        : undefined);
  const providerIdChanged = effectiveProviderId !== providerId && (
    providerIdOverride !== undefined || runtimeChanged
  );

  if (
    !runtimeChanged
    && providerIdOverride === undefined
    && modelOverride === undefined
    && reasoningEffortOverride === undefined
    && permissionModeOverride === undefined
  ) {
    return {
      ok: true,
      resolved: {
        runtime: effectiveRuntime,
        providerId: effectiveProviderId,
        model: currentModel,
        reasoningEffort: currentReasoningEffort,
        permissionMode: nextPermissionMode,
        runtimeChanged: false,
        providerIdChanged: false,
        modelChanged: false,
        reasoningEffortChanged: false,
        permissionModeChanged: false,
      },
    };
  }

  if (effectiveRuntime === 'antigravity') {
    const requestedModel = modelOverride?.trim() || undefined;
    const baseModel = requestedModel ?? inheritedModel?.trim() ?? undefined;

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
            runtime: effectiveRuntime,
            providerId: undefined,
            model: inheritedModel,
            reasoningEffort: agyEffort,
            permissionMode: nextPermissionMode,
            runtimeChanged,
            providerIdChanged,
            modelChanged: inheritedModel !== currentModel,
            reasoningEffortChanged: true,
            permissionModeChanged,
          },
        };
      }
      const split = splitAntigravityModelSlug(baseModel);
      const selection = resolveAcpModelSelection({
        model: baseModel,
        requestedEffort: agyEffort,
      });
      const nextModel = split.effort ? selection.coldSlug : selection.modelId;
      return {
        ok: true,
        resolved: {
          runtime: effectiveRuntime,
          providerId: undefined,
          model: nextModel,
          reasoningEffort: selection.thoughtLevel ?? agyEffort,
          permissionMode: nextPermissionMode,
          runtimeChanged,
          providerIdChanged,
          modelChanged: nextModel !== currentModel,
          reasoningEffortChanged: true,
          permissionModeChanged,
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
          runtime: effectiveRuntime,
          providerId: undefined,
          model: nextModel,
          reasoningEffort: REASONING_EFFORT_DEFAULT,
          permissionMode: nextPermissionMode,
          runtimeChanged,
          providerIdChanged,
          modelChanged: nextModel !== currentModel,
          reasoningEffortChanged: true,
          permissionModeChanged,
        },
      };
    }

    const split = requestedModel ? splitAntigravityModelSlug(requestedModel) : undefined;
    const nextModel = requestedModel ?? inheritedModel;
    const nextReasoningEffort = split?.effort ?? currentReasoningEffort;
    return {
      ok: true,
      resolved: {
        runtime: effectiveRuntime,
        providerId: undefined,
        model: nextModel,
        reasoningEffort: nextReasoningEffort,
        permissionMode: nextPermissionMode,
        runtimeChanged,
        providerIdChanged,
        modelChanged: nextModel !== currentModel,
        reasoningEffortChanged: split?.effort !== undefined && split.effort !== currentReasoningEffort,
        permissionModeChanged,
      },
    };
  }

  if (effectiveRuntime === 'claude-code') {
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
    const nextModel = modelOverride ?? inheritedModel;
    return {
      ok: true,
      resolved: {
        runtime: effectiveRuntime,
        providerId: undefined,
        model: nextModel,
        reasoningEffort: nextReasoningEffort,
        permissionMode: nextPermissionMode,
        runtimeChanged,
        providerIdChanged,
        modelChanged: nextModel !== currentModel,
        reasoningEffortChanged: reasoningEffortOverride !== undefined,
        permissionModeChanged,
      },
    };
  }

  if (effectiveRuntime === 'codex') {
    const nextModel = modelOverride ?? inheritedModel;
    const nextReasoningEffort = reasoningEffortOverride !== undefined
      ? (reasoningEffortOverride === REASONING_EFFORT_DEFAULT
          ? REASONING_EFFORT_DEFAULT
          : coerceReasoningEffortSettingForRuntime(reasoningEffortOverride, 'codex'))
      : currentReasoningEffort;
    const codexProviderId =
      providerIdOverride === CODEX_SUBSCRIPTION_PROVIDER_ID
        ? providerIdOverride
        : providerExecutionIdentity?.providerId;
    const nextIdentity = nextModel && codexProviderId && (modelOverride !== undefined || providerIdOverride !== undefined)
      ? createRuntimeBackedProviderIdentity({
          providerId: codexProviderId,
          model: nextModel,
        })
      : undefined;
    return {
      ok: true,
      resolved: {
        runtime: effectiveRuntime,
        providerId: effectiveProviderId,
        model: nextModel,
        reasoningEffort: nextReasoningEffort,
        permissionMode: nextPermissionMode,
        ...(nextIdentity ? { providerExecutionIdentity: nextIdentity } : {}),
        runtimeChanged,
        providerIdChanged,
        modelChanged: nextModel !== currentModel,
        reasoningEffortChanged: reasoningEffortOverride !== undefined,
        permissionModeChanged,
      },
    };
  }

  // Builtin runtime (Anthropic & OpenAI-compatible providers).
  const nextModel = modelOverride ?? inheritedModel;
  const nextReasoningEffort = reasoningEffortOverride !== undefined
    ? reasoningEffortOverride
    : currentReasoningEffort;
  const concreteProviderId =
    effectiveProviderId && effectiveProviderId !== CODEX_SUBSCRIPTION_PROVIDER_ID
      ? effectiveProviderId
      : undefined;
  const nextProviderRoute =
    nextModel !== undefined
    && concreteProviderId
    && (modelOverride !== undefined || providerIdOverride !== undefined || runtimeChanged)
      ? createConcreteProviderRoute(concreteProviderId, nextModel)
      : undefined;
  return {
    ok: true,
    resolved: {
      runtime: effectiveRuntime,
      providerId: concreteProviderId,
      model: nextModel,
      reasoningEffort: nextReasoningEffort,
      permissionMode: nextPermissionMode,
      ...(nextProviderRoute ? { providerRoute: nextProviderRoute } : {}),
      runtimeChanged,
      providerIdChanged,
      modelChanged: nextModel !== currentModel,
      reasoningEffortChanged: reasoningEffortOverride !== undefined,
      permissionModeChanged,
    },
  };
}
