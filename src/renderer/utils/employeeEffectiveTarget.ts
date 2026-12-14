import type { SessionMetadata } from '@/api/sessionClient';
import type { EmployeeDefaultTarget, EmployeeRecord } from '@/config/services/employeeService';
import { CODEX_SUBSCRIPTION_PROVIDER_ID } from '@/config/types';
import { splitAntigravityModelSlug } from '../../shared/antigravityModels';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
} from '../../shared/executionTarget';
import type { RuntimeType } from '../../shared/types/runtime';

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

function normalizeTargetFields(target: EmployeeDefaultTarget | undefined): EmployeeDefaultTarget | undefined {
  if (!target) return undefined;
  const runtime = trimNonEmpty(target.runtime);
  const providerId = trimNonEmpty(target.providerId);
  const model = trimNonEmpty(target.model);
  let reasoningEffort = normalizeEffort(target.reasoningEffort);

  if (
    !reasoningEffort
    && model
    && (runtime === 'antigravity' || providerId === ANTIGRAVITY_CLI_PROVIDER_ID)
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
  session: SessionMetadata | undefined,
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

    const effort = normalizeEffort(active.reasoningEffort)
      ?? normalizeEffort(session.reasoningEffort)
      ?? (runtime === 'antigravity' ? normalizeEffort(splitAntigravityModelSlug(model).effort) : undefined);

    return normalizeTargetFields({
      runtime,
      providerId,
      model,
      reasoningEffort: effort,
    });
  }

  const execIdentity = session.providerExecutionIdentity;
  const rawRuntime = trimNonEmpty(session.runtime) ?? trimNonEmpty(execIdentity?.runtime);
  const rawProviderId = trimNonEmpty(session.providerId) ?? trimNonEmpty(execIdentity?.providerId);
  const model = trimNonEmpty(session.model) ?? trimNonEmpty(execIdentity?.model);
  const rawEffort = normalizeEffort(session.reasoningEffort);
  const runtimeSource = trimNonEmpty(session.runtimeSource) ?? trimNonEmpty(execIdentity?.runtimeSource);

  const hasExplicitModelOrProvider = Boolean(model || rawProviderId || rawEffort);
  if (!hasExplicitModelOrProvider) {
    // Blank session with no model/provider/effort override: only treat as an
    // explicit runtime override when it differs from both the default builtin
    // carrier and the team's default runtime.
    if (!rawRuntime || rawRuntime === 'builtin' || (teamDefaultRuntime && rawRuntime === teamDefaultRuntime)) {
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
  } else if (rawProviderId === CODEX_SUBSCRIPTION_PROVIDER_ID || runtimeSource === 'managed-provider') {
    runtime = 'codex';
    providerId = CODEX_SUBSCRIPTION_PROVIDER_ID;
  } else if (rawRuntime === 'codex' || rawProviderId === SYSTEM_CODEX_PROVIDER_ID) {
    runtime = 'codex';
    providerId = SYSTEM_CODEX_PROVIDER_ID;
  } else {
    runtime = 'builtin';
    providerId = rawProviderId;
  }

  const reasoningEffort = rawEffort
    ?? (runtime === 'antigravity' && model ? normalizeEffort(splitAntigravityModelSlug(model).effort) : undefined);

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
  activeSession: SessionMetadata | undefined,
  teamDefaultRuntime?: RuntimeType | null,
): EmployeeDefaultTarget | undefined {
  const fromSession = extractTargetFromSession(activeSession, teamDefaultRuntime);
  if (fromSession) {
    return fromSession;
  }
  return normalizeTargetFields(employee.defaultTarget);
}
