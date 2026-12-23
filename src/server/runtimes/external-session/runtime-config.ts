import { projectRestrictedPermission } from '../../../shared/runtimeBirthFields';
import { coerceReasoningEffortForRuntime, normalizeReasoningEffort } from '../../../shared/reasoningEffort';
import {
  coerceModelForRuntime,
  projectPermissionModeForRuntime,
  type RuntimeSource,
  type RuntimeType,
} from '../../../shared/types/runtime';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
} from '../../../shared/executionTarget';
import { CODEX_SUBSCRIPTION_PROVIDER_ID } from '../../../shared/config-types';
import { splitAntigravityModelSlug } from '../../../shared/antigravityModels';
import type { ExternalRuntimeConfigPatch } from '../types';
import { getSessionMetadata } from '../../SessionStore';
import {
  isRuntimeConfigPatchNoopAgainstDesired,
  runtimeConfigPatchKeys,
} from '../../session-core/runtime-config-policy';
import type { ExternalConfigSource } from './types';

/**
 * Known retired Antigravity internal placeholder keys that upstream CLI
 * servers no longer accept (e.g. `unknown model key MODEL_PLACEHOLDER_M533`).
 */
const RETIRED_ANTIGRAVITY_MODEL_KEYS = new Set(['model_placeholder_m533']);
const MODEL_PLACEHOLDER_RE = /^model_placeholder_/i;
const PREFERRED_ANTIGRAVITY_FAMILY_ID = 'gemini-4-neon';

export function isRetiredExternalRuntimeModelKey(
  model: string | null | undefined,
  runtime: RuntimeType,
  catalogModels?: readonly unknown[] | null,
): boolean {
  const trimmed = typeof model === 'string' ? model.trim() : '';
  if (!trimmed) return false;
  if (runtime !== 'antigravity') return false;
  const lower = trimmed.toLowerCase();
  if (RETIRED_ANTIGRAVITY_MODEL_KEYS.has(lower)) return true;
  if (!MODEL_PLACEHOLDER_RE.test(trimmed)) return false;
  if (!Array.isArray(catalogModels) || catalogModels.length === 0) return false;
  const knownLower = new Set<string>();
  for (const entry of catalogModels) {
    if (!entry || typeof entry !== 'object') continue;
    const rawValue = (entry as { value?: unknown }).value;
    if (typeof rawValue !== 'string' || !rawValue.trim()) continue;
    const v = rawValue.trim();
    knownLower.add(v.toLowerCase());
    knownLower.add(splitAntigravityModelSlug(v).familyId.toLowerCase());
  }
  if (knownLower.size === 0) return false;
  const familyLower = splitAntigravityModelSlug(trimmed).familyId.toLowerCase();
  return !knownLower.has(lower) && !knownLower.has(familyLower);
}

let desiredModel = '';
let liveReportedModel = '';
let desiredPermissionMode = '';
let desiredReasoningEffort = '';

export function resetExternalRuntimeConfigState(): void {
  desiredModel = '';
  liveReportedModel = '';
  desiredPermissionMode = '';
  desiredReasoningEffort = '';
}

export function getExternalRuntimeDesiredModel(): string {
  return desiredModel;
}

export function getExternalRuntimeLiveReportedModel(): string {
  return liveReportedModel;
}

export function getExternalRuntimeDesiredPermissionMode(): string {
  return desiredPermissionMode;
}

export function getExternalRuntimeDesiredReasoningEffort(): string {
  return desiredReasoningEffort;
}

export function getExternalRuntimeDisplayModel(): string | null {
  return liveReportedModel || desiredModel || null;
}

export function getExternalRuntimeDisplayPermissionMode(): string | null {
  return desiredPermissionMode || null;
}

export function getExternalRuntimeDisplayReasoningEffort(): string | undefined {
  return desiredReasoningEffort || undefined;
}

export function setExternalRuntimeLiveReportedModel(model: string | null | undefined): void {
  liveReportedModel = typeof model === 'string' ? model : '';
}

export function coerceExternalRuntimeModel(
  model: string | null | undefined,
  runtime: RuntimeType,
  source: string,
  sessionId = '',
): string | undefined {
  const trimmed = typeof model === 'string' ? model.trim() : '';
  if (!trimmed) return undefined;
  if (isRetiredExternalRuntimeModelKey(trimmed, runtime)) {
    console.warn(
      `[runtime-coerce] dropping retired external runtime model='${trimmed}' on runtime='${runtime}' source=${source}; falling back to default model. sessionId=${sessionId || '(none)'}`,
    );
    return undefined;
  }
  const coerced = coerceModelForRuntime(trimmed, runtime);
  if (coerced === undefined) {
    console.warn(
      `[runtime-coerce] dropping stale external runtime model='${trimmed}' on runtime='${runtime}' source=${source}; falling back to runtime default. sessionId=${sessionId || '(none)'}`,
    );
  }
  return coerced;
}

export function coerceExternalRuntimePermissionMode(
  mode: string | null | undefined,
  runtime: RuntimeType,
  source: string,
  sessionId = '',
): string | undefined {
  const trimmed = typeof mode === 'string' ? mode.trim() : '';
  if (!trimmed) return undefined;
  const coerced = projectPermissionModeForRuntime(trimmed, runtime) ?? projectRestrictedPermission(trimmed, runtime);
  if (coerced === undefined) {
    console.warn(
      `[runtime-coerce] dropping stale external runtime permissionMode='${trimmed}' on runtime='${runtime}' source=${source}; falling back to runtime default. sessionId=${sessionId || '(none)'}`,
    );
  }
  return coerced;
}

export function coerceExternalRuntimeReasoningEffort(
  effort: string | null | undefined,
  runtime: RuntimeType,
  source: string,
  sessionId = '',
): string | undefined {
  const normalized = normalizeReasoningEffort(effort);
  if (!normalized) return undefined;
  const coerced = coerceReasoningEffortForRuntime(normalized, runtime);
  if (coerced === undefined) {
    console.warn(
      `[runtime-coerce] dropping stale external runtime reasoningEffort='${normalized}' on runtime='${runtime}' source=${source}; falling back to runtime default. sessionId=${sessionId || '(none)'}`,
    );
  }
  return coerced;
}

export function normalizeExternalRuntimeConfigPatch(
  patch: ExternalRuntimeConfigPatch,
  source: ExternalConfigSource,
  runtime: RuntimeType,
  sessionId = '',
): ExternalRuntimeConfigPatch {
  const normalized: ExternalRuntimeConfigPatch = {};
  if (patch.model !== undefined) {
    normalized.model = coerceExternalRuntimeModel(
      patch.model,
      runtime,
      source,
      sessionId,
    ) ?? '';
  }
  if (patch.permissionMode !== undefined) {
    normalized.permissionMode = coerceExternalRuntimePermissionMode(
      patch.permissionMode,
      runtime,
      source,
      sessionId,
    ) ?? '';
  }
  if (patch.reasoningEffort !== undefined) {
    normalized.reasoningEffort = coerceExternalRuntimeReasoningEffort(
      patch.reasoningEffort,
      runtime,
      source,
      sessionId,
    ) ?? '';
  }
  return normalized;
}

export function applyDesiredExternalRuntimeConfigPatch(patch: ExternalRuntimeConfigPatch): void {
  if (patch.model !== undefined) desiredModel = patch.model;
  if (patch.permissionMode !== undefined) desiredPermissionMode = patch.permissionMode;
  if (patch.reasoningEffort !== undefined) desiredReasoningEffort = patch.reasoningEffort;
}

export function isCurrentExternalSessionSnapshotted(sessionId: string): boolean {
  if (!sessionId) return false;
  const meta = getSessionMetadata(sessionId);
  return Boolean(meta?.configSnapshotAt);
}

export function isExternalRuntimeConfigPatchNoopAgainstDesired(
  patch: ExternalRuntimeConfigPatch,
  options: { allowLiveReportedModel: boolean },
): boolean {
  return isRuntimeConfigPatchNoopAgainstDesired(
    patch,
    {
      desiredModel,
      liveReportedModel,
      desiredPermissionMode,
      desiredReasoningEffort,
    },
    options,
  );
}

export function restoreExternalRuntimeConfigFromMetadata(params: {
  model?: string | null;
  permissionMode?: string | null;
  reasoningEffort?: string | null;
  runtimeReportedModel?: string | null;
  runtime: RuntimeType;
  sessionId: string;
}): void {
  liveReportedModel = params.runtimeReportedModel || '';
  if (params.model) {
    const restoredModel = coerceExternalRuntimeModel(
      params.model,
      params.runtime,
      'restore-metadata',
      params.sessionId,
    );
    if (restoredModel !== undefined) desiredModel = restoredModel;
  }
  if (params.permissionMode) {
    const restoredPermissionMode = coerceExternalRuntimePermissionMode(
      params.permissionMode,
      params.runtime,
      'restore-metadata',
      params.sessionId,
    );
    if (restoredPermissionMode !== undefined) desiredPermissionMode = restoredPermissionMode;
  }
  desiredReasoningEffort = coerceExternalRuntimeReasoningEffort(
    params.reasoningEffort ?? undefined,
    params.runtime,
    'restore-metadata',
    params.sessionId,
  ) ?? '';
}

export function runtimeConfigPatchHasKeys(patch: ExternalRuntimeConfigPatch): boolean {
  return runtimeConfigPatchKeys(patch).length > 0;
}

export type ExternalRuntimeModelResolutionSource =
  | 'explicit'
  | 'team-default'
  | 'global-default'
  | 'catalog-default';

export interface ResolvedExternalRuntimeModel {
  model: string;
  source: ExternalRuntimeModelResolutionSource;
}

interface CatalogModelCandidate {
  value: string;
  isDefault?: boolean;
  isCurrent?: boolean;
}

function extractCatalogModelCandidates(
  catalogModels: readonly unknown[] | null | undefined,
  runtime: RuntimeType,
): CatalogModelCandidate[] {
  if (!Array.isArray(catalogModels) || catalogModels.length === 0) return [];
  const candidates: CatalogModelCandidate[] = [];
  for (const entry of catalogModels) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as { value?: unknown; isDefault?: unknown; isCurrent?: unknown };
    const rawValue = typeof record.value === 'string' ? record.value.trim() : '';
    if (!rawValue) continue;
    if (isRetiredExternalRuntimeModelKey(rawValue, runtime)) continue;
    const coerced = coerceModelForRuntime(rawValue, runtime);
    if (!coerced) continue;
    candidates.push({
      value: coerced,
      isDefault: record.isDefault === true,
      isCurrent: record.isCurrent === true,
    });
  }
  return candidates;
}

export function pickPreferredCatalogModelForRuntime(
  catalogModels: readonly unknown[] | null | undefined,
  runtime: RuntimeType,
): string | undefined {
  const candidates = extractCatalogModelCandidates(catalogModels, runtime);
  if (candidates.length === 0) return undefined;

  const explicitDefault = candidates.find(
    (item) => item.isDefault && !MODEL_PLACEHOLDER_RE.test(item.value),
  );
  if (explicitDefault) {
    return runtime === 'antigravity'
      ? splitAntigravityModelSlug(explicitDefault.value).familyId
      : explicitDefault.value;
  }

  const explicitCurrent = candidates.find(
    (item) => item.isCurrent && !MODEL_PLACEHOLDER_RE.test(item.value),
  );
  if (explicitCurrent) {
    return runtime === 'antigravity'
      ? splitAntigravityModelSlug(explicitCurrent.value).familyId
      : explicitCurrent.value;
  }

  if (runtime === 'antigravity') {
    const preferredFamily = candidates.find(
      (item) =>
        splitAntigravityModelSlug(item.value).familyId.toLowerCase() ===
        PREFERRED_ANTIGRAVITY_FAMILY_ID,
    );
    if (preferredFamily) {
      return splitAntigravityModelSlug(preferredFamily.value).familyId;
    }
    const firstNonPlaceholder = candidates.find(
      (item) => !MODEL_PLACEHOLDER_RE.test(item.value),
    );
    if (firstNonPlaceholder) {
      return splitAntigravityModelSlug(firstNonPlaceholder.value).familyId;
    }
    return splitAntigravityModelSlug(candidates[0]!.value).familyId;
  }

  return candidates[0]?.value;
}

function providerIdForExternalRuntime(
  runtime: RuntimeType,
  runtimeSource?: RuntimeSource,
): string | undefined {
  switch (runtime) {
    case 'antigravity':
      return ANTIGRAVITY_CLI_PROVIDER_ID;
    case 'claude-code':
      return CLAUDE_CODE_CLI_PROVIDER_ID;
    case 'codex':
      return runtimeSource === 'managed-provider'
        ? CODEX_SUBSCRIPTION_PROVIDER_ID
        : SYSTEM_CODEX_PROVIDER_ID;
    default:
      return undefined;
  }
}

export interface ResolveExternalRuntimeFallbackModelParams {
  runtime: RuntimeType;
  runtimeSource?: RuntimeSource;
  explicitModel?: string | null;
  agent?: {
    runtime?: string | null;
    providerId?: string | null;
    model?: string | null;
    runtimeConfig?: { source?: string; model?: string } | null;
  } | null;
  project?: {
    runtime?: string | null;
    runtimeConfig?: { source?: string; model?: string } | null;
  } | null;
  globalConfig?: {
    defaultModelSelection?: { providerId?: string; model?: string } | null;
    providerPrimaryModels?: Record<string, string> | null;
  } | null;
  catalogModels?: readonly unknown[] | null;
  sessionId?: string;
}

/**
 * Resolve the effective model for an external runtime session when the session
 * metadata or start options leave `model` empty (`(default)`) or carry a
 * retired placeholder key.
 *
 * Fallback order (strictly same-runtime):
 *   1. Explicit session/start model
 *   2. Team / Agent default model (matching runtime)
 *   3. Global default model (matching runtime)
 *   4. Runtime catalog default / preferred available model
 */
export function resolveExternalRuntimeFallbackModel(
  params: ResolveExternalRuntimeFallbackModelParams,
): ResolvedExternalRuntimeModel | undefined {
  const { runtime, runtimeSource, sessionId = '' } = params;
  if (runtime === 'builtin') return undefined;

  const tryCandidate = (
    raw: string | null | undefined,
    sourceLabel: string,
  ): string | undefined => {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) return undefined;
    if (isRetiredExternalRuntimeModelKey(trimmed, runtime, params.catalogModels)) {
      console.warn(
        `[runtime-coerce] dropping retired/stale placeholder model='${trimmed}' on runtime='${runtime}' source=${sourceLabel}; falling back to default model. sessionId=${sessionId || '(none)'}`,
      );
      return undefined;
    }
    return coerceExternalRuntimeModel(trimmed, runtime, sourceLabel, sessionId);
  };

  // 1. Explicit model
  const explicit = tryCandidate(params.explicitModel, 'start-explicit');
  if (explicit) return { model: explicit, source: 'explicit' };

  // 2. Team / Agent default model (same runtime)
  if (runtime === 'codex' && runtimeSource === 'managed-provider') {
    if (params.agent?.providerId === CODEX_SUBSCRIPTION_PROVIDER_ID) {
      const managedAgentModel = tryCandidate(params.agent.model, 'team-default');
      if (managedAgentModel) return { model: managedAgentModel, source: 'team-default' };
    }
  }
  if (params.agent?.runtime === runtime) {
    const agentRuntimeModel = tryCandidate(params.agent.runtimeConfig?.model, 'team-default');
    if (agentRuntimeModel) return { model: agentRuntimeModel, source: 'team-default' };
  }
  if (params.project?.runtime === runtime) {
    const projectRuntimeModel = tryCandidate(params.project.runtimeConfig?.model, 'team-default');
    if (projectRuntimeModel) return { model: projectRuntimeModel, source: 'team-default' };
  }

  // 3. Global default model (same runtime)
  const expectedProviderId = providerIdForExternalRuntime(runtime, runtimeSource);
  if (
    expectedProviderId &&
    params.globalConfig?.defaultModelSelection?.providerId === expectedProviderId
  ) {
    const globalSelectedModel = tryCandidate(
      params.globalConfig.defaultModelSelection.model,
      'global-default',
    );
    if (globalSelectedModel) return { model: globalSelectedModel, source: 'global-default' };
  }
  if (runtime === 'codex' && runtimeSource === 'managed-provider') {
    const managedGlobalPrimary = tryCandidate(
      params.globalConfig?.providerPrimaryModels?.[CODEX_SUBSCRIPTION_PROVIDER_ID],
      'global-default',
    );
    if (managedGlobalPrimary) return { model: managedGlobalPrimary, source: 'global-default' };
  }

  // 4. Current runtime model catalog default / preferred available model
  const catalogModel = pickPreferredCatalogModelForRuntime(params.catalogModels, runtime);
  if (catalogModel) return { model: catalogModel, source: 'catalog-default' };

  return undefined;
}
