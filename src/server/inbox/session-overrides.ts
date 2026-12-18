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
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
} from '../../shared/executionTarget';
import {
  resolvePersistedRuntimeBinding,
  runtimeSourceForBinding,
  runtimeTypeForBinding,
} from '../../shared/integrated-runtimes/identity';
import {
  createRuntimeBackedProviderIdentity,
  isPermissionModeForRuntimeIdentity,
  projectManagedCodexPermissionToRuntime,
  type RuntimeBackedProviderIdentity,
} from '../../shared/providerExecution';
import {
  createConcreteProviderRoute,
  type ProviderRoute,
} from '../../shared/providerRoute';
import {
  CODEX_EFFORT_LEVELS,
  isSdkEffortLevel,
  providerReasoningEffortChoices,
  REASONING_EFFORT_DEFAULT,
  SDK_EFFORT_LEVELS,
  OPENAI_EFFORT_LEVELS,
} from '../../shared/reasoningEffort';
import {
  mapPermissionModeAcrossRuntimes,
  translatePermissionModeBetweenRuntimes,
} from '../../shared/runtimeBirthFields';
import {
  coerceModelForRuntime,
  getRuntimePermissionModes,
  isRuntimePermissionMode,
  VALID_RUNTIMES,
  type RuntimeSource,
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

/**
 * Resolve an explicit `permissionMode` override onto `runtime` using the
 * desktop canonical/permission-translation tables. Visible native values on
 * the target runtime win; canonical names and known native names from other
 * runtimes are translated semantically (never treated as an exact string
 * match that can escalate privileges).
 */
export function resolvePermissionModeForRuntimeOverride(
  mode: string,
  runtime: RuntimeType,
): string | undefined {
  const trimmed = mode.trim();
  if (!trimmed) return undefined;
  if (isCanonicalPermissionMode(trimmed)) {
    return canonicalToRuntimePermissionMode(runtime, trimmed);
  }
  if (isRuntimePermissionMode(trimmed, runtime) || (runtime === 'codex' && trimmed === 'suggest')) {
    return trimmed;
  }
  return mapPermissionModeAcrossRuntimes(trimmed, runtime);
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
  runtimeSource?: RuntimeSource;
  providerId?: string;
  model?: string;
  reasoningEffort?: string;
  permissionMode?: string;
  providerRoute?: ProviderRoute;
  providerExecutionIdentity?: RuntimeBackedProviderIdentity;
  runtimeChanged: boolean;
  runtimeSourceChanged: boolean;
  providerIdChanged: boolean;
  modelChanged: boolean;
  reasoningEffortChanged: boolean;
  permissionModeChanged: boolean;
}

export type ResolveRuntimeOverridesResult =
  | { ok: true; resolved: ResolvedRuntimeSessionOverrides }
  | { ok: false; code: string; message: string };

export interface SessionRuntimeIdentityFacts {
  runtime?: RuntimeType | string | null;
  runtimeSource?: RuntimeSource | string | null;
  runtimeBinding?: unknown;
  providerId?: string | null;
  providerExecutionIdentity?: {
    kind?: unknown;
    providerId?: unknown;
    runtime?: unknown;
    runtimeSource?: unknown;
  } | null;
  activeTarget?: { executor?: unknown; runtimeSource?: unknown } | null;
}

export interface DerivedSessionRuntimeIdentity {
  runtime: RuntimeType;
  runtimeSource?: RuntimeSource;
}

function runtimeIdentityFromExecutor(executor: unknown): DerivedSessionRuntimeIdentity | undefined {
  switch (executor) {
    case 'claude-sdk':
      return { runtime: 'builtin' };
    case 'agy-acp':
      return { runtime: 'antigravity', runtimeSource: 'system-cli' };
    case 'managed-codex':
      return { runtime: 'codex', runtimeSource: 'managed-provider' };
    case 'system-codex':
      return { runtime: 'codex', runtimeSource: 'system-cli' };
    case 'claude-code':
      return { runtime: 'claude-code', runtimeSource: 'system-cli' };
    default:
      return undefined;
  }
}

/**
 * Derive the effective source runtime identity using the same precedence as
 * Rust `resolve_session_runtime_identity_full_from_json`:
 * 1. authoritative `runtimeBinding` / legacy proof facts (top-level runtime,
 *    runtimeSource, providerId, providerExecutionIdentity);
 * 2. non-quarantined `activeTarget.executor` override;
 * 3. legacy TS execution projection for builtin carriers of official CLI ids.
 */
export function deriveSessionRuntimeIdentity(
  facts: SessionRuntimeIdentityFacts,
): DerivedSessionRuntimeIdentity {
  const runtime = (
    typeof facts.runtime === 'string'
    && (VALID_RUNTIMES as readonly string[]).includes(facts.runtime)
  )
    ? facts.runtime as RuntimeType
    : 'builtin';
  const resolution = resolvePersistedRuntimeBinding({
    runtimeBinding: facts.runtimeBinding ?? undefined,
    runtime,
    runtimeSource: typeof facts.runtimeSource === 'string' ? facts.runtimeSource : undefined,
    providerId: typeof facts.providerId === 'string' ? facts.providerId : undefined,
    providerExecutionIdentity: facts.providerExecutionIdentity ?? undefined,
  });
  if (resolution.status === 'resolved') {
    const targetIdentity = runtimeIdentityFromExecutor(facts.activeTarget?.executor);
    if (targetIdentity) return targetIdentity;
    return {
      runtime: runtimeTypeForBinding(resolution.binding),
      runtimeSource: runtimeSourceForBinding(resolution.binding),
    };
  }
  // Incompatible/quarantined legacy facts: preserve the quarantine decision.
  // Rust refuses quarantined bindings even when a stray activeTarget exists,
  // so we do not consult activeTarget here. A legacy builtin carrier with
  // providerId 'codex-sub' was already resolved to managed-codex above by
  // `legacyHasManagedCodexProof`; builtin with other providerIds resolves to
  // claude-sdk by the shared policy (matching Rust).
  if (runtime === 'builtin') return { runtime: 'builtin' };
  const source = facts.runtimeSource === 'system-cli'
    || facts.runtimeSource === 'managed-provider'
    || facts.runtimeSource === 'integrated'
    ? facts.runtimeSource
    : undefined;
  return { runtime, runtimeSource: source ?? 'system-cli' };
}

function projectPermissionModeForTargetIdentity(
  mode: string | undefined,
  runtime: RuntimeType,
  runtimeSource?: RuntimeSource,
): string | undefined {
  if (!mode) return undefined;
  const trimmed = mode.trim();
  if (!trimmed) return undefined;
  if (runtime === 'codex' && runtimeSource === 'managed-provider') {
    // Managed Codex never accepts the system-only `full-auto`; fall back to
    // the stricter approval semantics instead of silently widening.
    return projectManagedCodexPermissionToRuntime(trimmed)
      ?? (trimmed === 'full-auto' ? 'auto-edit' : undefined);
  }
  if (runtime === 'codex' && trimmed === 'suggest') return 'suggest';
  return isRuntimePermissionMode(trimmed, runtime) ? trimmed : undefined;
}

function cleanCodexInheritedReasoningEffort(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return REASONING_EFFORT_DEFAULT;
  if (trimmed === REASONING_EFFORT_DEFAULT) return REASONING_EFFORT_DEFAULT;
  if (trimmed === 'max') return 'xhigh';
  if ((CODEX_EFFORT_LEVELS as readonly string[]).includes(trimmed)) return trimmed;
  // covers 'none' and any foreign level
  return REASONING_EFFORT_DEFAULT;
}

function validateExplicitCodexReasoningEffort(
  value: Exclude<SessionReasoningEffortInput, 'default'>,
): string | undefined {
  if (value === 'max') return 'xhigh';
  if ((CODEX_EFFORT_LEVELS as readonly string[]).includes(value)) return value;
  return undefined;
}

function builtinEffortChoices(
  providerId: string | undefined,
  model: string | undefined,
  apiProtocol?: 'anthropic' | 'openai',
): readonly string[] | null {
  const providerChoices = providerReasoningEffortChoices(providerId, model);
  if (providerChoices !== undefined) return providerChoices;
  return apiProtocol === 'openai' ? OPENAI_EFFORT_LEVELS : SDK_EFFORT_LEVELS;
}

function cleanBuiltinInheritedReasoningEffort(
  value: string | undefined,
  providerId: string | undefined,
  model: string | undefined,
  apiProtocol?: 'anthropic' | 'openai',
): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return REASONING_EFFORT_DEFAULT;
  if (trimmed === REASONING_EFFORT_DEFAULT) return REASONING_EFFORT_DEFAULT;
  const choices = builtinEffortChoices(providerId, model, apiProtocol);
  if (!choices) return REASONING_EFFORT_DEFAULT;
  return choices.includes(trimmed) ? trimmed : REASONING_EFFORT_DEFAULT;
}

/**
 * Resolve optional `runtime`, `providerId`, `model`, `reasoningEffort`, and
 * `permissionMode` overrides consistently across all four runtimes
 * (`builtin`, `antigravity`, `codex`, `claude-code`).
 *
 * Source identity is derived once (runtimeBinding/proof/activeTarget) and the
 * same values drive both `runtimeChanged` and `runtimeSourceChanged`, so a
 * legacy record missing top-level fields cannot spuriously enter the
 * cross-runtime path (e.g. title-only edits).
 */
export function resolveRuntimeSessionOverrides(params: {
  runtime: RuntimeType;
  currentRuntimeSource?: RuntimeSource;
  runtimeBinding?: unknown;
  activeTarget?: SessionRuntimeIdentityFacts['activeTarget'];
  currentModel?: string;
  currentReasoningEffort?: string;
  currentPermissionMode?: string;
  providerId?: string;
  providerExecutionIdentity?: RuntimeBackedProviderIdentity;
  providerApiProtocol?: 'anthropic' | 'openai';
  runtimeOverride?: RuntimeType;
  providerIdOverride?: string;
  modelOverride?: string;
  reasoningEffortOverride?: SessionReasoningEffortInput;
  permissionModeOverride?: string;
}): ResolveRuntimeOverridesResult {
  const {
    runtime,
    currentRuntimeSource,
    runtimeBinding,
    activeTarget,
    currentModel,
    currentReasoningEffort,
    currentPermissionMode,
    providerId,
    providerExecutionIdentity,
    providerApiProtocol,
    runtimeOverride,
    providerIdOverride,
    modelOverride,
    reasoningEffortOverride,
    permissionModeOverride,
  } = params;

  const sourceIdentity = deriveSessionRuntimeIdentity({
    runtime,
    runtimeSource: currentRuntimeSource,
    runtimeBinding,
    providerId,
    providerExecutionIdentity,
    activeTarget,
  });
  const sourceRuntime = sourceIdentity.runtime;
  const prevEffectiveRuntimeSource = sourceIdentity.runtimeSource;
  const effectiveRuntime: RuntimeType = runtimeOverride ?? sourceRuntime;
  const runtimeChanged = effectiveRuntime !== sourceRuntime;

  // Validate providerId compatibility with effectiveRuntime.
  if (providerIdOverride !== undefined) {
    if (effectiveRuntime === 'builtin') {
      if (
        providerIdOverride === CODEX_SUBSCRIPTION_PROVIDER_ID
        || providerIdOverride === SYSTEM_CODEX_PROVIDER_ID
      ) {
        return {
          ok: false,
          code: 'invalid_provider_id',
          message: `providerId '${providerIdOverride}' requires runtime 'codex', not 'builtin'`,
        };
      }
    } else if (effectiveRuntime === 'codex') {
      if (
        providerIdOverride !== CODEX_SUBSCRIPTION_PROVIDER_ID
        && providerIdOverride !== SYSTEM_CODEX_PROVIDER_ID
      ) {
        return {
          ok: false,
          code: 'invalid_provider_id',
          message: `providerId '${providerIdOverride}' is only supported with runtime 'codex' as '${CODEX_SUBSCRIPTION_PROVIDER_ID}' (managed-provider) or '${SYSTEM_CODEX_PROVIDER_ID}' (system-cli)`,
        };
      }
    } else if (
      !(effectiveRuntime === 'antigravity' && providerIdOverride === ANTIGRAVITY_CLI_PROVIDER_ID)
      && !(effectiveRuntime === 'claude-code' && providerIdOverride === CLAUDE_CODE_CLI_PROVIDER_ID)
    ) {
      return {
        ok: false,
        code: 'invalid_provider_id',
        message: `providerId '${providerIdOverride}' is only supported with runtime 'builtin' or 'codex'`,
      };
    }
  }

  let effectiveProviderId: string | undefined;
  if (effectiveRuntime === 'builtin') {
    effectiveProviderId = providerIdOverride ?? (runtimeChanged ? undefined : providerId);
    if (
      effectiveProviderId === CODEX_SUBSCRIPTION_PROVIDER_ID
      || effectiveProviderId === SYSTEM_CODEX_PROVIDER_ID
    ) {
      effectiveProviderId = undefined;
    }
  } else if (effectiveRuntime === 'codex') {
    if (providerIdOverride === CODEX_SUBSCRIPTION_PROVIDER_ID) {
      effectiveProviderId = CODEX_SUBSCRIPTION_PROVIDER_ID;
    } else if (providerIdOverride === SYSTEM_CODEX_PROVIDER_ID) {
      effectiveProviderId = undefined;
    } else if (!runtimeChanged && providerId === CODEX_SUBSCRIPTION_PROVIDER_ID) {
      effectiveProviderId = CODEX_SUBSCRIPTION_PROVIDER_ID;
    } else {
      effectiveProviderId = undefined;
    }
  } else {
    effectiveProviderId = undefined;
  }
  const normalizedCurrentProviderId =
    sourceRuntime === 'codex' && providerId === SYSTEM_CODEX_PROVIDER_ID
      ? undefined
      : providerId;
  const providerIdChanged = effectiveProviderId !== normalizedCurrentProviderId;

  const effectiveRuntimeSource: RuntimeSource | undefined =
    effectiveRuntime === 'builtin'
      ? undefined
      : (effectiveRuntime === 'codex'
          ? (providerIdOverride === SYSTEM_CODEX_PROVIDER_ID
              ? 'system-cli'
              : effectiveProviderId === CODEX_SUBSCRIPTION_PROVIDER_ID
                ? 'managed-provider'
                : (!runtimeChanged
                    && providerIdOverride === undefined
                    && prevEffectiveRuntimeSource === 'managed-provider'
                    ? 'managed-provider'
                    : 'system-cli'))
          : 'system-cli');
  const runtimeSourceChanged = effectiveRuntimeSource !== prevEffectiveRuntimeSource;

  // Same-runtime permission default: keep when nothing identity-affecting changes.
  let nextPermissionMode = currentPermissionMode;
  let permissionModeChanged = false;
  if (permissionModeOverride !== undefined) {
    // Cross-runtime explicit overrides are normalized in the source runtime's
    // vocabulary before translation so ambiguous labels such as builtin `auto`
    // (= ask) never become antigravity/codex `auto` (= smart approval).
    // Same-runtime overrides keep the target-native reading.
    const normalizedOverride = runtimeChanged
      ? translatePermissionModeBetweenRuntimes(
          permissionModeOverride,
          sourceRuntime,
          effectiveRuntime,
        ) ?? resolvePermissionModeForRuntimeOverride(permissionModeOverride, effectiveRuntime)
      : resolvePermissionModeForRuntimeOverride(permissionModeOverride, effectiveRuntime);
    const projected = projectPermissionModeForTargetIdentity(
      normalizedOverride,
      effectiveRuntime,
      effectiveRuntimeSource,
    );
    if (!projected) {
      return {
        ok: false,
        code: 'invalid_permission_mode',
        message: `Runtime '${effectiveRuntime}'${effectiveRuntimeSource === 'managed-provider' ? ' (managed-provider)' : ''} does not support permissionMode '${permissionModeOverride}'`,
      };
    }
    nextPermissionMode = projected;
    permissionModeChanged = projected !== currentPermissionMode;
  } else if ((runtimeChanged || runtimeSourceChanged) && currentPermissionMode) {
    const translated = translatePermissionModeBetweenRuntimes(
      currentPermissionMode,
      sourceRuntime,
      effectiveRuntime,
    );
    const projected = projectPermissionModeForTargetIdentity(
      translated,
      effectiveRuntime,
      effectiveRuntimeSource,
    );
    if (!projected) {
      return {
        ok: false,
        code: 'invalid_permission_mode',
        message: `permissionMode '${currentPermissionMode}' cannot be safely translated from runtime '${sourceRuntime}' to '${effectiveRuntime}'${effectiveRuntimeSource === 'managed-provider' ? ' (managed-provider)' : ''}`,
      };
    }
    if (projected !== currentPermissionMode) {
      nextPermissionMode = projected;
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

  const noOverrideRequested = !runtimeChanged
    && !runtimeSourceChanged
    && !providerIdChanged
    && modelOverride === undefined
    && reasoningEffortOverride === undefined
    && permissionModeOverride === undefined;

  if (noOverrideRequested) {
    return {
      ok: true,
      resolved: {
        runtime: effectiveRuntime,
        runtimeSource: effectiveRuntimeSource,
        providerId: effectiveProviderId,
        model: currentModel,
        reasoningEffort: currentReasoningEffort,
        permissionMode: nextPermissionMode,
        runtimeChanged: false,
        runtimeSourceChanged: false,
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
            runtimeSource: effectiveRuntimeSource,
            providerId: undefined,
            model: inheritedModel,
            reasoningEffort: agyEffort,
            permissionMode: nextPermissionMode,
            runtimeChanged,
            runtimeSourceChanged,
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
          runtimeSource: effectiveRuntimeSource,
          providerId: undefined,
          model: nextModel,
          reasoningEffort: selection.thoughtLevel ?? agyEffort,
          permissionMode: nextPermissionMode,
          runtimeChanged,
          runtimeSourceChanged,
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
          runtimeSource: effectiveRuntimeSource,
          providerId: undefined,
          model: nextModel,
          reasoningEffort: REASONING_EFFORT_DEFAULT,
          permissionMode: nextPermissionMode,
          runtimeChanged,
          runtimeSourceChanged,
          providerIdChanged,
          modelChanged: nextModel !== currentModel,
          reasoningEffortChanged: true,
          permissionModeChanged,
        },
      };
    }

    const split = requestedModel ? splitAntigravityModelSlug(requestedModel) : undefined;
    const nextModel = requestedModel ?? inheritedModel;
    const sanitizedInheritedEffort = (runtimeChanged || runtimeSourceChanged) && currentReasoningEffort !== undefined
      ? (normalizeAntigravityReasoningEffort(currentReasoningEffort) ?? REASONING_EFFORT_DEFAULT)
      : currentReasoningEffort;
    const nextReasoningEffort = split?.effort ?? sanitizedInheritedEffort;
    return {
      ok: true,
      resolved: {
        runtime: effectiveRuntime,
        runtimeSource: effectiveRuntimeSource,
        providerId: undefined,
        model: nextModel,
        reasoningEffort: nextReasoningEffort,
        permissionMode: nextPermissionMode,
        runtimeChanged,
        runtimeSourceChanged,
        providerIdChanged,
        modelChanged: nextModel !== currentModel,
        reasoningEffortChanged: reasoningEffortOverride !== undefined
          || nextReasoningEffort !== currentReasoningEffort,
        permissionModeChanged,
      },
    };
  }

  if (effectiveRuntime === 'claude-code') {
    let nextReasoningEffort = (runtimeChanged || runtimeSourceChanged) && currentReasoningEffort !== undefined
      ? (isSdkEffortLevel(currentReasoningEffort) ? currentReasoningEffort : REASONING_EFFORT_DEFAULT)
      : currentReasoningEffort;
    if (reasoningEffortOverride !== undefined) {
      if (reasoningEffortOverride === REASONING_EFFORT_DEFAULT) {
        nextReasoningEffort = REASONING_EFFORT_DEFAULT;
      } else if (!isSdkEffortLevel(reasoningEffortOverride)) {
        return {
          ok: false,
          code: 'invalid_reasoning_effort',
          message: `Claude Code does not support reasoningEffort '${reasoningEffortOverride}'. Supported values: default, ${SDK_EFFORT_LEVELS.join(', ')}.`,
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
        runtimeSource: effectiveRuntimeSource,
        providerId: undefined,
        model: nextModel,
        reasoningEffort: nextReasoningEffort,
        permissionMode: nextPermissionMode,
        runtimeChanged,
        runtimeSourceChanged,
        providerIdChanged,
        modelChanged: nextModel !== currentModel,
        reasoningEffortChanged: reasoningEffortOverride !== undefined
          || nextReasoningEffort !== currentReasoningEffort,
        permissionModeChanged,
      },
    };
  }

  if (effectiveRuntime === 'codex') {
    const nextModel = modelOverride ?? inheritedModel;
    let nextReasoningEffort = currentReasoningEffort;
    if (reasoningEffortOverride !== undefined) {
      if (reasoningEffortOverride === REASONING_EFFORT_DEFAULT) {
        nextReasoningEffort = REASONING_EFFORT_DEFAULT;
      } else {
        const validated = validateExplicitCodexReasoningEffort(reasoningEffortOverride);
        if (validated === undefined) {
          return {
            ok: false,
            code: 'invalid_reasoning_effort',
            message: `Codex does not support reasoningEffort '${reasoningEffortOverride}'. Supported values: default, ${CODEX_EFFORT_LEVELS.join(', ')}.`,
          };
        }
        nextReasoningEffort = validated;
      }
    } else if (runtimeChanged || runtimeSourceChanged) {
      nextReasoningEffort = cleanCodexInheritedReasoningEffort(currentReasoningEffort);
    }

    const managed = effectiveRuntimeSource === 'managed-provider';
    if (managed && nextModel === undefined) {
      return {
        ok: false,
        code: 'invalid_model',
        message: `Managed Codex (providerId '${CODEX_SUBSCRIPTION_PROVIDER_ID}') requires a model; provide --model.`,
      };
    }
    const existingIdentity = providerExecutionIdentity;
    const identityStillMatches = existingIdentity?.kind === 'runtime-backed-provider'
      && existingIdentity.providerId === CODEX_SUBSCRIPTION_PROVIDER_ID
      && existingIdentity.runtime === 'codex'
      && existingIdentity.runtimeSource === 'managed-provider'
      && existingIdentity.model === nextModel
      && !runtimeChanged
      && !runtimeSourceChanged
      && !providerIdChanged;
    const nextIdentity = managed && nextModel && !identityStillMatches
      ? createRuntimeBackedProviderIdentity({
          providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
          model: nextModel,
        })
      : undefined;

    return {
      ok: true,
      resolved: {
        runtime: effectiveRuntime,
        runtimeSource: effectiveRuntimeSource,
        providerId: effectiveProviderId,
        model: nextModel,
        reasoningEffort: nextReasoningEffort,
        permissionMode: nextPermissionMode,
        ...(nextIdentity ? { providerExecutionIdentity: nextIdentity } : {}),
        runtimeChanged,
        runtimeSourceChanged,
        providerIdChanged,
        modelChanged: nextModel !== currentModel,
        reasoningEffortChanged: reasoningEffortOverride !== undefined
          || nextReasoningEffort !== currentReasoningEffort,
        permissionModeChanged,
      },
    };
  }

  // Builtin runtime (Anthropic & OpenAI-compatible providers).
  const nextModel = modelOverride ?? inheritedModel;
  const concreteProviderId =
    effectiveProviderId
    && effectiveProviderId !== CODEX_SUBSCRIPTION_PROVIDER_ID
    && effectiveProviderId !== SYSTEM_CODEX_PROVIDER_ID
      ? effectiveProviderId
      : undefined;
  let nextReasoningEffort = currentReasoningEffort;
  if (reasoningEffortOverride !== undefined) {
    if (reasoningEffortOverride === REASONING_EFFORT_DEFAULT) {
      nextReasoningEffort = REASONING_EFFORT_DEFAULT;
    } else {
      const choices = builtinEffortChoices(concreteProviderId, nextModel, providerApiProtocol);
      if (!choices || !choices.includes(reasoningEffortOverride)) {
        return {
          ok: false,
          code: 'invalid_reasoning_effort',
          message: `Runtime 'builtin' provider '${concreteProviderId ?? 'default'}' does not support reasoningEffort '${reasoningEffortOverride}'. Supported values: default, ${choices ? choices.join(', ') : '(provider has no selectable effort levels)'}.`,
        };
      }
      nextReasoningEffort = reasoningEffortOverride;
    }
  } else if (runtimeChanged || runtimeSourceChanged) {
    nextReasoningEffort = cleanBuiltinInheritedReasoningEffort(
      currentReasoningEffort,
      concreteProviderId,
      nextModel,
      providerApiProtocol,
    );
  }
  const modelChanged = nextModel !== currentModel;
  const nextProviderRoute =
    nextModel !== undefined
    && concreteProviderId
    && (providerIdChanged || modelChanged || runtimeChanged || runtimeSourceChanged)
      ? createConcreteProviderRoute(concreteProviderId, nextModel)
      : undefined;
  return {
    ok: true,
    resolved: {
      runtime: effectiveRuntime,
      runtimeSource: effectiveRuntimeSource,
      providerId: concreteProviderId,
      model: nextModel,
      reasoningEffort: nextReasoningEffort,
      permissionMode: nextPermissionMode,
      ...(nextProviderRoute ? { providerRoute: nextProviderRoute } : {}),
      runtimeChanged,
      runtimeSourceChanged,
      providerIdChanged,
      modelChanged,
      reasoningEffortChanged: reasoningEffortOverride !== undefined
        || nextReasoningEffort !== currentReasoningEffort,
      permissionModeChanged,
    },
  };
}
