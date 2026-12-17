import {
  CLAUDE_CODE_CLI_PROVIDER_ID, SYSTEM_CODEX_PROVIDER_ID, executionTargetFromLegacyMetadata, isExecutorKind,
  legacyRuntimeForExecutor, type ExecutionTarget,
} from '../../shared/executionTarget';
import { legacyProjectionForBinding, resolvePersistedRuntimeBinding } from '../../shared/integrated-runtimes/identity';
import { coerceReasoningEffortSettingForRuntime } from '../../shared/reasoningEffort';
import { coerceModelForRuntime, isRuntimePermissionMode } from '../../shared/types/runtime';
import { parseSessionOverrideFields, resolvePermissionModeForRuntimeOverride } from '../inbox/session-overrides';
import type { SessionMetadata } from '../types/session';
import type { EmployeeRecord } from './employee-store';

function invalid(field: string): never {
  throw new Error('Cannot safely reset employee: missing, conflicting or invalid ' + field + '.');
}

function consistent(field: string, ...values: unknown[]) {
  const defined = values.filter(value => value !== undefined);
  if (defined.some(value => value !== defined[0])) invalid(field);
  return defined[0];
}

// Reset is a fresh birth. Never carry native thread IDs or use a team default
// to complete an ambiguous target. Rust may retain both model and modelId.
export function resolveResetTarget(employee: Pick<EmployeeRecord, 'defaultTarget' | 'permissionMode'>, previous: Partial<SessionMetadata>) {
  const defaults = employee.defaultTarget as (ExecutionTarget & { runtime?: string; model?: string }) | undefined;
  const legacy = defaults ?? previous;
  const target = defaults ?? previous.activeTarget;
  if (target !== undefined && (!target || typeof target !== 'object' || Array.isArray(target))) invalid('target');
  if (target?.executor !== undefined && !isExecutorKind(target.executor)) invalid('executor');
  if (!defaults && target !== undefined && (!target.executor || !target.providerId || !target.modelId)) invalid('activeTarget');
  const projection = target?.executor ? legacyRuntimeForExecutor(target.executor) : undefined;
  const parsed = parseSessionOverrideFields({
    runtime: consistent('runtime', legacy.runtime, projection?.runtime),
    providerId: consistent('providerId', legacy.providerId, target?.providerId),
    model: consistent('model', legacy.model, target?.modelId),
    reasoningEffort: consistent('reasoningEffort', legacy.reasoningEffort, target?.reasoningEffort),
    permissionMode: defaults ? employee.permissionMode ?? previous.permissionMode : previous.permissionMode,
  });
  if (!parsed.ok) invalid(parsed.code);
  const { runtime, providerId, model, reasoningEffort, permissionMode } = parsed.overrides;
  if (!runtime || !providerId || !model || !reasoningEffort || !permissionMode) invalid('execution settings');
  if (!coerceModelForRuntime(model, runtime)) invalid('model');
  if (!coerceReasoningEffortSettingForRuntime(reasoningEffort, runtime)) invalid('reasoningEffort');
  const mode = isRuntimePermissionMode(permissionMode, runtime)
    ? permissionMode : resolvePermissionModeForRuntimeOverride(permissionMode, runtime);
  if (!mode) invalid('permissionMode');
  const runtimeSource = legacy.runtimeSource ?? target?.runtimeSource;
  const activeTarget = executionTargetFromLegacyMetadata({ runtime, runtimeSource, providerId, model, reasoningEffort });
  const canonical = legacyRuntimeForExecutor(activeTarget.executor);
  consistent('runtime', runtime, canonical.runtime);
  consistent('executor', target?.executor, activeTarget.executor);
  if (legacy.runtimeSource !== undefined && legacy.runtimeSource !== canonical.runtimeSource) invalid('runtimeSource');
  if (target?.runtimeSource !== undefined && target.runtimeSource !== canonical.runtimeSource) invalid('runtimeSource');
  if (providerId !== activeTarget.providerId || (runtime === 'builtin' &&
    [SYSTEM_CODEX_PROVIDER_ID, CLAUDE_CODE_CLI_PROVIDER_ID].includes(providerId))) {
    invalid('providerId');
  }
  if (!defaults && previous.providerRoute !== undefined) {
    const route = previous.providerRoute;
    if (runtime !== 'builtin' || route.kind === 'unknown-legacy' || route.providerId !== providerId
      || route.model !== model) invalid('providerRoute');
  }
  if (!defaults && previous.providerExecutionIdentity !== undefined) {
    const identity = previous.providerExecutionIdentity;
    if (identity.runtime !== runtime || identity.runtimeSource !== canonical.runtimeSource
      || identity.providerId !== providerId || identity.model !== model) invalid('providerExecutionIdentity');
  }
  if (!defaults && previous.runtimeBinding !== undefined) {
    const binding = resolvePersistedRuntimeBinding(previous);
    if (binding.status !== 'resolved') invalid('runtimeBinding');
    const bound = legacyProjectionForBinding(binding.binding);
    if (bound.runtime !== runtime || bound.runtimeSource !== canonical.runtimeSource) invalid('runtimeBinding');
  }
  return { runtime, runtimeSource: canonical.runtimeSource, providerId, model, reasoningEffort, permissionMode: mode, activeTarget };
}
