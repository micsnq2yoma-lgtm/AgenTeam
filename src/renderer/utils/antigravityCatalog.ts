import {
  antigravityFamiliesToRuntimeModels,
  foldAntigravityModels,
  resolveAcpModelSelection,
  splitAntigravityModelSlug,
  type AntigravityModelFamily,
  type AntigravityReadinessState,
} from '../../shared/antigravityModels';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
  runtimeSourceForExecutor,
  type ExecutionTarget,
  type ExecutorKind,
} from '../../shared/executionTarget';
import {
  CODEX_SUBSCRIPTION_PROVIDER_ID,
  type Provider,
} from '../../shared/config-types';
import { ALWAYS_HIDDEN_PROVIDER_IDS } from '../../shared/runtimeProviderProjection';
import type { RuntimeModelInfo, RuntimeType } from '../../shared/types/runtime';
import { REASONING_EFFORT_DEFAULT } from '../../shared/reasoningEffort';

const HIDDEN_PROVIDER_ID_SET: ReadonlySet<string> = new Set(ALWAYS_HIDDEN_PROVIDER_IDS);

export interface AntigravityCatalogView {
  readiness: AntigravityReadinessState;
  models: RuntimeModelInfo[];
  families?: AntigravityModelFamily[];
  version?: string;
  loading?: boolean;
  error?: boolean;
  onRetry?: () => void;
  onLogin?: () => void;
  onUpdate?: () => void;
}

/**
 * Permanently strips risk-blocked providers (e.g. `antigravity-sub`) before
 * any provider list enters a model menu or Settings surface.
 */
export function filterVisibleProvidersForModelMenu(
  providers: readonly Provider[],
): Provider[] {
  return providers.filter((provider) => !HIDDEN_PROVIDER_ID_SET.has(provider.id));
}

/**
 * Normalize an Antigravity `RuntimeModelInfo[]` catalogue into deduplicated
 * model families with exact per-family `supportedReasoningEfforts`.
 *
 * - If the input contains un-folded cold slugs (`<family>-<effort>`), folds
 *   them via `foldAntigravityModels()` so the UI shows the 8 canonical families
 *   (4-tier, 3-tier, and 0-tier Orchestrator models).
 * - If the input is already folded (e.g. from hot ACP `configOptions` or
 *   cached Rust families), preserves live metadata (`isCurrent`,
 *   `currentReasoningEffort`, `defaultReasoningEffort`, and exact
 *   `supportedReasoningEfforts`).
 */
export function normalizeAntigravityRuntimeModels(
  models: readonly RuntimeModelInfo[] | null | undefined,
): RuntimeModelInfo[] {
  if (!models || models.length === 0) return [];

  const needsFold = models.some((model) => {
    const split = splitAntigravityModelSlug(model.value);
    return split.effort !== undefined;
  });

  if (!needsFold) {
    return models.map((model) => ({
      ...model,
      supportedReasoningEfforts: model.supportedReasoningEfforts ?? [],
    }));
  }

  const folded = foldAntigravityModels(
    models.map((model) => ({
      slug: model.value,
      displayName: model.displayName,
    })),
  );
  const projected = antigravityFamiliesToRuntimeModels(folded);
  const metaByFamily = new Map<string, RuntimeModelInfo>();
  for (const model of models) {
    const { familyId } = splitAntigravityModelSlug(model.value);
    const existing = metaByFamily.get(familyId);
    if (!existing || model.isCurrent) {
      metaByFamily.set(familyId, model);
    }
  }

  return projected.map((item) => {
    const meta = metaByFamily.get(item.value);
    if (!meta) return item;
    return {
      ...item,
      ...(meta.isCurrent ? { isCurrent: true } : {}),
      ...(meta.currentReasoningEffort
        ? { currentReasoningEffort: meta.currentReasoningEffort }
        : {}),
      ...(meta.description ? { description: meta.description } : {}),
    };
  });
}

/**
 * Merge a primary (typically hot ACP) Antigravity catalog with a fallback
 * (cached cold catalog or previous valid snapshot) so families whose
 * `supportedReasoningEfforts` were omitted or temporarily empty during a
 * process startup/restart retain their real effort tiers.
 *
 * Native 0-tier families (e.g. Orchestrator) have empty tiers in both catalogs
 * and stay empty (`[]`) — efforts are never fabricated.
 */
export function mergeAntigravityCatalogModels(
  primary: readonly RuntimeModelInfo[] | null | undefined,
  fallback: readonly RuntimeModelInfo[] | null | undefined,
): RuntimeModelInfo[] {
  const normalizedPrimary = normalizeAntigravityRuntimeModels(primary);
  if (normalizedPrimary.length === 0) return [];
  const normalizedFallback = normalizeAntigravityRuntimeModels(fallback);
  if (normalizedFallback.length === 0) return normalizedPrimary;

  const fallbackByFamily = new Map<string, RuntimeModelInfo>();
  for (const item of normalizedFallback) {
    const key = splitAntigravityModelSlug(item.value).familyId.toLowerCase();
    if (!key) continue;
    const existing = fallbackByFamily.get(key);
    const hasEfforts = (item.supportedReasoningEfforts?.length ?? 0) > 0;
    const existingHasEfforts = (existing?.supportedReasoningEfforts?.length ?? 0) > 0;
    if (!existing || (hasEfforts && !existingHasEfforts)) {
      fallbackByFamily.set(key, item);
    }
  }

  return normalizedPrimary.map((model) => {
    if ((model.supportedReasoningEfforts?.length ?? 0) > 0) {
      return model;
    }
    const key = splitAntigravityModelSlug(model.value).familyId.toLowerCase();
    const fb = fallbackByFamily.get(key);
    if (!fb || !fb.supportedReasoningEfforts || fb.supportedReasoningEfforts.length === 0) {
      return model;
    }
    return {
      ...model,
      supportedReasoningEfforts: fb.supportedReasoningEfforts,
      ...(model.defaultReasoningEffort
        ? {}
        : fb.defaultReasoningEffort
          ? { defaultReasoningEffort: fb.defaultReasoningEffort }
          : {}),
    };
  });
}

/**
 * Look up a folded Antigravity family model by either family ID or cold slug,
 * matching exact value first, then case-insensitively, then by effort-stripped
 * family ID (exact and case-insensitive).
 */
export function findAntigravityRuntimeModel(
  models: readonly RuntimeModelInfo[] | null | undefined,
  selectedModel: string | null | undefined,
): RuntimeModelInfo | undefined {
  if (!models || models.length === 0) return undefined;
  const trimmed = selectedModel?.trim();
  if (!trimmed) {
    return models.find((m) => m.isCurrent) ?? models.find((m) => m.isDefault);
  }
  const exact = models.find((m) => m.value === trimmed);
  if (exact) return exact;

  const lower = trimmed.toLowerCase();
  const caseInsensitive = models.find((m) => m.value.toLowerCase() === lower);
  if (caseInsensitive) return caseInsensitive;

  const { familyId } = splitAntigravityModelSlug(trimmed);
  const exactFamily = models.find((m) => m.value === familyId);
  if (exactFamily) return exactFamily;

  const lowerFamily = familyId.toLowerCase();
  return models.find((m) => {
    const candidateFamily = splitAntigravityModelSlug(m.value).familyId.toLowerCase();
    return m.value.toLowerCase() === lowerFamily || candidateFamily === lowerFamily;
  });
}

/**
 * Resolve the exact reasoning-effort choices for an Antigravity model family.
 * Returns `null` when the family has 0 supported tiers (e.g. Orchestrator
 * models) so the UI hides the reasoning effort selector completely.
 */
export function antigravityEffortChoicesForModel(
  models: readonly RuntimeModelInfo[] | null | undefined,
  selectedModel: string | null | undefined,
): string[] | null {
  const family = findAntigravityRuntimeModel(models, selectedModel);
  if (!family) return null;
  const efforts = (family.supportedReasoningEfforts ?? [])
    .map((option) => option.reasoningEffort)
    .filter((effort) => effort.trim().length > 0);
  return efforts.length > 0 ? efforts : null;
}

/**
 * Resolve the effective reasoning effort after switching to an Antigravity
 * model family (downgrades unsupported tiers, clears to `'default'` for
 * 0-tier Orchestrator families).
 */
export function resolveAntigravityEffortForSwitch(input: {
  model: string;
  currentEffort?: string | null;
  models?: readonly RuntimeModelInfo[] | null;
}): string {
  const normalized = normalizeAntigravityRuntimeModels(input.models);
  const families: AntigravityModelFamily[] = normalized.map((item) => ({
    id: item.value,
    displayName: item.displayName,
    supportedReasoningEfforts: (item.supportedReasoningEfforts ?? [])
      .map((e) => e.reasoningEffort)
      .filter(
        (effort): effort is AntigravityModelFamily['supportedReasoningEfforts'][number] =>
          effort === 'low' ||
          effort === 'medium' ||
          effort === 'high' ||
          effort === 'xhigh' ||
          effort === 'max',
      ),
    ...(item.defaultReasoningEffort &&
    (item.defaultReasoningEffort === 'low' ||
      item.defaultReasoningEffort === 'medium' ||
      item.defaultReasoningEffort === 'high' ||
      item.defaultReasoningEffort === 'xhigh' ||
      item.defaultReasoningEffort === 'max')
      ? { defaultReasoningEffort: item.defaultReasoningEffort }
      : {}),
    rawSlugs: [item.value],
  }));

  const resolved = resolveAcpModelSelection({
    model: input.model,
    requestedEffort:
      input.currentEffort && input.currentEffort !== REASONING_EFFORT_DEFAULT
        ? input.currentEffort
        : undefined,
    families: families.length > 0 ? families : undefined,
  });

  return resolved.thoughtLevel ?? REASONING_EFFORT_DEFAULT;
}

/**
 * Determine the canonical `ExecutorKind` for a unified model menu selection.
 */
export function executorKindForModelMenuGroup(
  groupId: string,
  fallbackRuntime?: RuntimeType,
): ExecutorKind {
  if (groupId === ANTIGRAVITY_CLI_PROVIDER_ID) return 'agy-acp';
  if (groupId === CODEX_SUBSCRIPTION_PROVIDER_ID) return 'managed-codex';
  if (groupId === SYSTEM_CODEX_PROVIDER_ID) return 'system-codex';
  if (groupId === CLAUDE_CODE_CLI_PROVIDER_ID) return 'claude-code';
  if (fallbackRuntime === 'antigravity') return 'agy-acp';
  return 'claude-sdk';
}

/**
 * Build a canonical `ExecutionTarget` for an in-place desktop model switch.
 */
export function buildExecutionTargetFromModelSelection(input: {
  providerId: string;
  model: string;
  reasoningEffort?: string | null;
}): ExecutionTarget {
  const executor = executorKindForModelMenuGroup(input.providerId);
  const runtimeSource = runtimeSourceForExecutor(executor);
  const modelId =
    executor === 'agy-acp'
      ? splitAntigravityModelSlug(input.model).familyId
      : input.model.trim();
  const normalizedEffort =
    input.reasoningEffort &&
    input.reasoningEffort.trim().length > 0 &&
    input.reasoningEffort !== REASONING_EFFORT_DEFAULT
      ? input.reasoningEffort.trim()
      : undefined;

  return {
    executor,
    providerId: input.providerId,
    modelId,
    ...(normalizedEffort ? { reasoningEffort: normalizedEffort } : {}),
    ...(runtimeSource ? { runtimeSource } : {}),
  };
}

const QUOTA_EXHAUSTED_RE =
  /(?:\b429\b|resource_exhausted|quota\s*(?:exceeded|exhausted|limit|depleted)|rate[\s_-]*limit|too many requests|额度已用尽|额度用尽|配额已用尽)/i;

const ANTIGRAVITY_CONTEXT_RE = /\b(antigravity|agy|gemini)\b/i;

/**
 * Detect whether a turn error represents an Antigravity 429 / quota exhaustion
 * condition so Chat can show the minimal one-line error + one-click switch CTA.
 */
export function isAntigravityQuotaExhaustedError(
  errorText: string | null | undefined,
  isAntigravityActive: boolean,
): boolean {
  if (!errorText || !QUOTA_EXHAUSTED_RE.test(errorText)) return false;
  return isAntigravityActive || ANTIGRAVITY_CONTEXT_RE.test(errorText);
}

/**
 * Official install docs URL for the compliant local `agy` CLI.
 */
export const ANTIGRAVITY_INSTALL_DOCS_URL = 'https://antigravity.google/docs/cli/tutorial';

/**
 * Commands dispatched to the embedded terminal for one-click Antigravity recovery.
 */
export const ANTIGRAVITY_TERMINAL_COMMANDS = {
  login: 'agy acp --login',
  update: 'agy update',
} as const;
