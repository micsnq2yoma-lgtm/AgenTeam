import { splitAntigravityModelSlug } from './antigravityModels';
import {
  PEER_REVIEW_HETEROGENEOUS_LABEL,
  PEER_REVIEW_HOMOGENEOUS_LABEL,
  isModeratorSeat,
} from './advisoryTeamPolicy';
import { CODEX_SUBSCRIPTION_PROVIDER_ID } from './config-types';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
  type ExecutionTarget,
} from './executionTarget';
import type { EmployeeDefaultTarget, EmployeeRecord } from './types/employee';
import type { PeerReviewSeatSpec } from './types/peer-review';
import type { RuntimeType } from './types/runtime';

export interface SessionTargetSource {
  runtime?: string;
  runtimeSource?: string;
  providerId?: string;
  model?: string;
  reasoningEffort?: string;
  activeTarget?: ExecutionTarget;
  providerExecutionIdentity?: {
    runtime?: string;
    runtimeSource?: string;
    providerId?: string;
    model?: string;
  };
}

function trimNonEmpty(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeEffort(value: string | null | undefined): string | undefined {
  const trimmed = trimNonEmpty(value);
  if (!trimmed || trimmed === 'default') return undefined;
  return trimmed;
}

function runtimeFromExecutor(executor: string | undefined): RuntimeType | undefined {
  switch (executor) {
    case 'agy-acp':
      return 'antigravity';
    case 'claude-code':
      return 'claude-code';
    case 'managed-codex':
    case 'system-codex':
      return 'codex';
    case 'claude-sdk':
      return 'builtin';
    default:
      return undefined;
  }
}

function normalizeTargetFields(
  target: EmployeeDefaultTarget | undefined,
): EmployeeDefaultTarget | undefined {
  if (!target) return undefined;
  const executor = trimNonEmpty(target.executor);
  const runtime = trimNonEmpty(target.runtime) ?? runtimeFromExecutor(executor);
  const providerId =
    trimNonEmpty(target.providerId) ??
    (executor === 'agy-acp'
      ? ANTIGRAVITY_CLI_PROVIDER_ID
      : executor === 'claude-code'
        ? CLAUDE_CODE_CLI_PROVIDER_ID
        : executor === 'managed-codex'
          ? CODEX_SUBSCRIPTION_PROVIDER_ID
          : executor === 'system-codex'
            ? SYSTEM_CODEX_PROVIDER_ID
            : undefined);
  const model = trimNonEmpty(target.model) ?? trimNonEmpty(target.modelId);
  let reasoningEffort = normalizeEffort(target.reasoningEffort);

  if (
    !reasoningEffort &&
    model &&
    (runtime === 'antigravity' || providerId === ANTIGRAVITY_CLI_PROVIDER_ID)
  ) {
    reasoningEffort = normalizeEffort(splitAntigravityModelSlug(model).effort);
  }

  const normalized: EmployeeDefaultTarget = {};
  if (runtime) normalized.runtime = runtime;
  if (providerId) normalized.providerId = providerId;
  if (model) normalized.model = model;
  if (reasoningEffort) normalized.reasoningEffort = reasoningEffort;
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/**
 * Extract the actual active execution target from a session's persisted metadata.
 *
 * Returns `undefined` when the session has no explicit model/provider/effort
 * override and its runtime simply matches the default carrier (`builtin` or the
 * team's default runtime), allowing callers to fall back cleanly to
 * `employee.defaultTarget` or the team default model.
 */
export function extractTargetFromSession(
  session: SessionTargetSource | undefined,
  teamDefaultRuntime?: RuntimeType | null,
): EmployeeDefaultTarget | undefined {
  if (!session) return undefined;

  const active = session.activeTarget;
  if (active && trimNonEmpty(active.modelId)) {
    const model = trimNonEmpty(active.modelId)!;
    let runtime: RuntimeType;
    let providerId: string | undefined;

    switch (active.executor) {
      case 'agy-acp':
        runtime = 'antigravity';
        providerId = trimNonEmpty(active.providerId) ?? ANTIGRAVITY_CLI_PROVIDER_ID;
        break;
      case 'claude-code':
        runtime = 'claude-code';
        providerId = trimNonEmpty(active.providerId) ?? CLAUDE_CODE_CLI_PROVIDER_ID;
        break;
      case 'managed-codex':
        runtime = 'codex';
        providerId = CODEX_SUBSCRIPTION_PROVIDER_ID;
        break;
      case 'system-codex':
        runtime = 'codex';
        providerId = SYSTEM_CODEX_PROVIDER_ID;
        break;
      case 'claude-sdk':
      default:
        runtime = 'builtin';
        providerId = trimNonEmpty(active.providerId);
        break;
    }

    const effort =
      normalizeEffort(active.reasoningEffort) ??
      normalizeEffort(session.reasoningEffort) ??
      (runtime === 'antigravity'
        ? normalizeEffort(splitAntigravityModelSlug(model).effort)
        : undefined);

    return normalizeTargetFields({
      runtime,
      providerId,
      model,
      reasoningEffort: effort,
    });
  }

  const execIdentity = session.providerExecutionIdentity;
  const rawRuntime = trimNonEmpty(session.runtime) ?? trimNonEmpty(execIdentity?.runtime);
  const rawProviderId =
    trimNonEmpty(session.providerId) ?? trimNonEmpty(execIdentity?.providerId);
  const model = trimNonEmpty(session.model) ?? trimNonEmpty(execIdentity?.model);
  const rawEffort = normalizeEffort(session.reasoningEffort);
  const runtimeSource =
    trimNonEmpty(session.runtimeSource) ?? trimNonEmpty(execIdentity?.runtimeSource);

  const hasExplicitModelOrProvider = Boolean(model || rawProviderId || rawEffort);
  if (!hasExplicitModelOrProvider) {
    if (
      !rawRuntime ||
      rawRuntime === 'builtin' ||
      (teamDefaultRuntime && rawRuntime === teamDefaultRuntime)
    ) {
      return undefined;
    }
    return { runtime: rawRuntime };
  }

  let runtime: RuntimeType;
  let providerId: string | undefined;

  if (rawRuntime === 'antigravity' || rawProviderId === ANTIGRAVITY_CLI_PROVIDER_ID) {
    runtime = 'antigravity';
    providerId = ANTIGRAVITY_CLI_PROVIDER_ID;
  } else if (rawRuntime === 'claude-code' || rawProviderId === CLAUDE_CODE_CLI_PROVIDER_ID) {
    runtime = 'claude-code';
    providerId = CLAUDE_CODE_CLI_PROVIDER_ID;
  } else if (
    rawProviderId === CODEX_SUBSCRIPTION_PROVIDER_ID ||
    runtimeSource === 'managed-provider'
  ) {
    runtime = 'codex';
    providerId = CODEX_SUBSCRIPTION_PROVIDER_ID;
  } else if (rawRuntime === 'codex' || rawProviderId === SYSTEM_CODEX_PROVIDER_ID) {
    runtime = 'codex';
    providerId = SYSTEM_CODEX_PROVIDER_ID;
  } else {
    runtime = 'builtin';
    providerId = rawProviderId;
  }

  const reasoningEffort =
    rawEffort ??
    (runtime === 'antigravity' && model
      ? normalizeEffort(splitAntigravityModelSlug(model).effort)
      : undefined);

  return normalizeTargetFields({
    runtime,
    providerId,
    model,
    reasoningEffort,
  });
}

/**
 * Resolve the single source of truth for an employee's effective model target:
 * 1. Explicit target from the employee's `activeSessionId` session metadata.
 * 2. Fallback to `employee.defaultTarget`.
 * 3. `undefined` when inheriting the team default model.
 */
export function resolveEffectiveEmployeeTarget(
  employee: Pick<EmployeeRecord, 'defaultTarget'>,
  activeSession: SessionTargetSource | undefined,
  teamDefaultRuntime?: RuntimeType | null,
): EmployeeDefaultTarget | undefined {
  const fromSession = extractTargetFromSession(activeSession, teamDefaultRuntime);
  if (fromSession) {
    return fromSession;
  }
  return normalizeTargetFields(employee.defaultTarget);
}

export type PeerReviewPanelDiversity =
  | 'heterogeneous_multi_model'
  | 'homogeneous_multi_angle';

export interface PeerReviewSeatSnapshotResult {
  seats: PeerReviewSeatSpec[];
  excludedModeratorIds: string[];
  panelDiversity: PeerReviewPanelDiversity;
  diversityLabel: string;
  distinctSources: string[];
}

function classifyProviderOrigin(seat: PeerReviewSeatSpec): string {
  const provider = (seat.providerId ?? '').trim().toLowerCase();
  const model = (seat.modelId ?? '').trim().toLowerCase();
  const runtime = seat.runtime.trim().toLowerCase();

  if (provider === ANTIGRAVITY_CLI_PROVIDER_ID || runtime === 'antigravity' || model.includes('gemini')) {
    return 'google-gemini';
  }
  if (
    provider === CODEX_SUBSCRIPTION_PROVIDER_ID ||
    provider === SYSTEM_CODEX_PROVIDER_ID ||
    runtime === 'codex' ||
    /\b(?:gpt|o1|o3|o4|codex)\b/.test(model)
  ) {
    return 'openai-codex';
  }
  if (
    provider === CLAUDE_CODE_CLI_PROVIDER_ID ||
    provider === 'anthropic-sub' ||
    provider.includes('anthropic') ||
    model.includes('claude')
  ) {
    return 'anthropic-claude';
  }
  if (provider.includes('deepseek') || model.includes('deepseek')) {
    return 'deepseek';
  }
  if (provider) return `provider:${provider}`;
  if (model) return `model:${model}`;
  return `runtime:${runtime}`;
}

export interface BuildPeerReviewSeatSpecsInput {
  employees: ReadonlyArray<
    Pick<EmployeeRecord, 'id' | 'name' | 'roleTitle' | 'defaultTarget'> & {
      activeSessionId?: string;
      status?: string;
      roleId?: string;
      isCoordinator?: boolean;
    }
  >;
  activeSessionsById?: ReadonlyMap<string, SessionTargetSource> | Record<string, SessionTargetSource>;
  teamDefaultRuntime?: RuntimeType | null;
  teamDefaultProviderId?: string | null;
  teamDefaultModel?: string | null;
  /** Optional explicit participating employee IDs (takes precedence over `explicitEmployeeIds`; empty array yields 0 seats without falling back to all). */
  selectedSeatEmployeeIds?: readonly string[];
  /** When explicitly supplied, only these employee IDs are included (even if named moderator). */
  explicitEmployeeIds?: readonly string[];
}

/**
 * Snapshot participating peer-review seat specs from live `activeSession` metadata
 * (falling back to `employee.defaultTarget`, then team default), excluding non-voting
 * moderator/lead seats by default, and honestly classifying panel diversity.
 */
export function buildPeerReviewSeatSpecs(
  input: BuildPeerReviewSeatSpecsInput,
): PeerReviewSeatSnapshotResult {
  const hasSelectedSeatIds = input.selectedSeatEmployeeIds !== undefined;
  const normalizedSelectedIds: string[] = [];
  if (hasSelectedSeatIds) {
    const seen = new Set<string>();
    for (const rawId of input.selectedSeatEmployeeIds ?? []) {
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      normalizedSelectedIds.push(id);
    }
  }
  const explicitSet =
    !hasSelectedSeatIds && input.explicitEmployeeIds && input.explicitEmployeeIds.length > 0
      ? new Set(input.explicitEmployeeIds)
      : null;

  const lookupSession = (sessionId: string | undefined): SessionTargetSource | undefined => {
    if (!sessionId || !input.activeSessionsById) return undefined;
    if (input.activeSessionsById instanceof Map) {
      return input.activeSessionsById.get(sessionId);
    }
    return (input.activeSessionsById as Record<string, SessionTargetSource>)[sessionId];
  };

  const toSeatSpec = (
    emp: BuildPeerReviewSeatSpecsInput['employees'][number],
  ): PeerReviewSeatSpec => {
    const activeSession = lookupSession(emp.activeSessionId);
    const resolved = resolveEffectiveEmployeeTarget(emp, activeSession, input.teamDefaultRuntime);
    const runtime = resolved?.runtime ?? input.teamDefaultRuntime ?? 'builtin';
    const providerId = resolved?.providerId ?? input.teamDefaultProviderId ?? null;
    const modelId = resolved?.model ?? input.teamDefaultModel ?? null;

    return {
      seatId: emp.id,
      employeeId: emp.id,
      displayName: emp.name,
      runtime,
      providerId,
      modelId,
      votingEnabled: true,
      roleLabel: emp.roleTitle ?? null,
    };
  };

  const seats: PeerReviewSeatSpec[] = [];
  const excludedModeratorIds: string[] = [];

  if (hasSelectedSeatIds) {
    const selectedSet = new Set(normalizedSelectedIds);
    const activeById = new Map<string, BuildPeerReviewSeatSpecsInput['employees'][number]>();
    for (const emp of input.employees) {
      if (emp.status && emp.status !== 'active') continue;
      activeById.set(emp.id, emp);
      if (!selectedSet.has(emp.id) && isModeratorSeat(emp)) {
        excludedModeratorIds.push(emp.id);
      }
    }
    for (const id of normalizedSelectedIds) {
      const emp = activeById.get(id);
      if (!emp) continue;
      seats.push(toSeatSpec(emp));
    }
  } else {
    for (const emp of input.employees) {
      if (emp.status && emp.status !== 'active') continue;
      if (explicitSet) {
        if (!explicitSet.has(emp.id)) continue;
      } else if (isModeratorSeat(emp)) {
        excludedModeratorIds.push(emp.id);
        continue;
      }
      seats.push(toSeatSpec(emp));
    }
  }

  const distinctSources = Array.from(new Set(seats.map(classifyProviderOrigin)));
  const panelDiversity: PeerReviewPanelDiversity =
    distinctSources.length >= 2 ? 'heterogeneous_multi_model' : 'homogeneous_multi_angle';
  const diversityLabel =
    panelDiversity === 'heterogeneous_multi_model'
      ? PEER_REVIEW_HETEROGENEOUS_LABEL
      : PEER_REVIEW_HOMOGENEOUS_LABEL;

  return {
    seats,
    excludedModeratorIds,
    panelDiversity,
    diversityLabel,
    distinctSources,
  };
}
