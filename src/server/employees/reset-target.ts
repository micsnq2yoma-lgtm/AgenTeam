import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
  executionTargetFromLegacyMetadata,
  isExecutorKind,
  legacyRuntimeForExecutor,
  type ExecutionTarget,
} from '../../shared/executionTarget';
import { legacyProjectionForBinding, resolvePersistedRuntimeBinding } from '../../shared/integrated-runtimes/identity';
import { coerceReasoningEffortSettingForRuntime } from '../../shared/reasoningEffort';
import { coerceModelForRuntime, isRuntimePermissionMode, type RuntimeSource, type RuntimeType } from '../../shared/types/runtime';
import { parseSessionOverrideFields, resolvePermissionModeForRuntimeOverride } from '../inbox/session-overrides';
import { resolveAgenteamDataDir } from '../utils/data-root';
import type { SessionMetadata } from '../types/session';
import { resolveAgenTeamHomeDir, type EmployeeRecord } from './employee-store';

/**
 * Exact lookup table for known composite model identifiers that encode a base
 * model and a concrete reasoning effort suffix (ISS-045 Wave 1).
 * Never guess arbitrary suffixes; only exact known composite keys are split.
 */
const KNOWN_COMPOSITE_MODEL_EFFORT_MAP: Readonly<Record<string, { model: string; reasoningEffort: string }>> = {
  'gemini-4-neon-low': { model: 'gemini-4-neon', reasoningEffort: 'low' },
  'gemini-4-neon-medium': { model: 'gemini-4-neon', reasoningEffort: 'medium' },
  'gemini-4-neon-high': { model: 'gemini-4-neon', reasoningEffort: 'high' },
  'gemini-4-neon-xhigh': { model: 'gemini-4-neon', reasoningEffort: 'xhigh' },
  'gemini-4-carbon-low': { model: 'gemini-4-carbon', reasoningEffort: 'low' },
  'gemini-4-carbon-medium': { model: 'gemini-4-carbon', reasoningEffort: 'medium' },
  'gemini-4-carbon-high': { model: 'gemini-4-carbon', reasoningEffort: 'high' },
  'gemini-4-helium-low': { model: 'gemini-4-helium', reasoningEffort: 'low' },
  'gemini-4-helium-medium': { model: 'gemini-4-helium', reasoningEffort: 'medium' },
  'gemini-4-helium-high': { model: 'gemini-4-helium', reasoningEffort: 'high' },
  'gemini-4-helium-xhigh': { model: 'gemini-4-helium', reasoningEffort: 'xhigh' },
  'gemini-4-hydrogen-low': { model: 'gemini-4-hydrogen', reasoningEffort: 'low' },
  'gemini-4-hydrogen-medium': { model: 'gemini-4-hydrogen', reasoningEffort: 'medium' },
  'gemini-4-hydrogen-high': { model: 'gemini-4-hydrogen', reasoningEffort: 'high' },
  'gemini-4-hydrogen-xhigh': { model: 'gemini-4-hydrogen', reasoningEffort: 'xhigh' },
  'gemini-3-pro-low': { model: 'gemini-3-pro', reasoningEffort: 'low' },
  'gemini-3-pro-medium': { model: 'gemini-3-pro', reasoningEffort: 'medium' },
  'gemini-3-pro-high': { model: 'gemini-3-pro', reasoningEffort: 'high' },
};

export class ResetTargetResolutionError extends Error {
  readonly missingFields: string[];
  readonly repairCommand?: string;

  constructor(message: string, missingFields: string[] = [], repairCommand?: string) {
    super(message);
    this.name = 'ResetTargetResolutionError';
    this.missingFields = missingFields;
    this.repairCommand = repairCommand;
  }
}

export interface ResolveResetTargetOptions {
  employeeId?: string;
  homeDir?: string;
}

export function buildEmployeeRepairCommand(
  employeeId: string | undefined,
  hints: {
    runtime?: string;
    providerId?: string;
    model?: string;
    reasoningEffort?: string;
    permissionMode?: string;
  },
): string {
  const id = employeeId?.trim() || '<employeeId>';
  const parts = [`agenteam employee update ${id}`];
  parts.push(`--runtime ${hints.runtime || '<runtime>'}`);
  parts.push(`--providerId ${hints.providerId || '<providerId>'}`);
  parts.push(`--model ${hints.model || '<model>'}`);
  parts.push(`--reasoningEffort ${hints.reasoningEffort || '<low|medium|high>'}`);
  parts.push(`--permissionMode ${hints.permissionMode || '<permissionMode>'}`);
  return parts.join(' ');
}

function invalid(
  field: string,
  missingFields: string[] = [],
  repairCommand?: string,
): never {
  const suffix = repairCommand ? ` Repair with: ${repairCommand}` : '';
  throw new ResetTargetResolutionError(
    `Cannot safely reset employee: missing, conflicting or invalid ${field}.${suffix}`,
    missingFields,
    repairCommand,
  );
}

function consistent(field: string, ...values: unknown[]) {
  const defined = values.filter(value => value !== undefined);
  if (defined.some(value => value !== defined[0])) invalid(field);
  return defined[0];
}

function isConcreteReasoningEffort(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 && trimmed !== 'default';
}

/**
 * Only infer `providerId` for external CLIs whose provider is 1:1 unambiguous.
 * `builtin` and non-`system-cli` `codex` MUST NEVER be inferred.
 */
export function inferUnambiguousExternalProviderId(
  runtime: RuntimeType | undefined,
  runtimeSource: RuntimeSource | string | undefined,
): string | undefined {
  if (runtime === 'antigravity') return ANTIGRAVITY_CLI_PROVIDER_ID;
  if (runtime === 'claude-code') return CLAUDE_CODE_CLI_PROVIDER_ID;
  if (runtime === 'codex' && runtimeSource === 'system-cli') return SYSTEM_CODEX_PROVIDER_ID;
  return undefined;
}

export function splitKnownCompositeModel(
  model: string | undefined,
): { model: string; reasoningEffort: string } | null {
  if (!model) return null;
  const normalized = model.trim().toLowerCase();
  return KNOWN_COMPOSITE_MODEL_EFFORT_MAP[normalized] ?? null;
}

/**
 * Read actual executed `reasoningEffort` from this session's persisted
 * transcript or session record on disk (never guesses `'medium'`).
 */
export function readActualSessionReasoningEffortFromDisk(
  sessionId: string | undefined,
  runtime: RuntimeType,
  homeDir?: string,
): string | undefined {
  const sid = sessionId?.trim();
  if (!sid) return undefined;
  const candidateDataDirs = Array.from(new Set(
    homeDir
      ? [resolveAgenTeamHomeDir(homeDir), join(homeDir, '.agenteam')]
      : [resolveAgenteamDataDir()],
  ));

  const extractValidEffort = (candidate: unknown): string | undefined => {
    if (!isConcreteReasoningEffort(candidate)) return undefined;
    return coerceReasoningEffortSettingForRuntime(candidate, runtime) ?? undefined;
  };

  // 1. Check V2 transcript delta/baseline lines for persisted turn target effort.
  for (const dataDir of candidateDataDirs) {
    const v2Path = join(dataDir, 'sessions-v2', `${sid}.jsonl`);
    if (existsSync(v2Path)) {
      try {
        const lines = readFileSync(v2Path, 'utf8').split(/\r?\n/).filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            const parsed = JSON.parse(lines[i]!) as Record<string, unknown>;
            const batch = parsed.batch as { operations?: Array<Record<string, unknown>> } | undefined;
            const ops = batch?.operations;
            if (!Array.isArray(ops)) continue;
            for (let j = ops.length - 1; j >= 0; j--) {
              const op = ops[j]!;
              const msg = op.message as Record<string, unknown> | undefined;
              const details = op.details as Record<string, unknown> | undefined;
              const candidates = [
                (msg?.activeTarget as Record<string, unknown> | undefined)?.reasoningEffort,
                msg?.reasoningEffort,
                (details?.activeTarget as Record<string, unknown> | undefined)?.reasoningEffort,
                details?.reasoningEffort,
                (details?.metadata as Record<string, unknown> | undefined)?.reasoningEffort,
              ];
              for (const c of candidates) {
                const valid = extractValidEffort(c);
                if (valid) return valid;
              }
            }
          } catch {
            // ignore malformed line
          }
        }
      } catch {
        // ignore read failure
      }
    }
  }

  // 2. Check legacy per-session JSON file if present.
  for (const dataDir of candidateDataDirs) {
    const v1Path = join(dataDir, 'sessions', `${sid}.json`);
    if (existsSync(v1Path)) {
      try {
        const parsed = JSON.parse(readFileSync(v1Path, 'utf8')) as Record<string, unknown>;
        const direct = extractValidEffort(
          (parsed.activeTarget as Record<string, unknown> | undefined)?.reasoningEffort
          ?? parsed.reasoningEffort,
        );
        if (direct) return direct;
        const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
        for (let i = messages.length - 1; i >= 0; i--) {
          const msg = messages[i] as Record<string, unknown> | undefined;
          const valid = extractValidEffort(
            (msg?.activeTarget as Record<string, unknown> | undefined)?.reasoningEffort
            ?? msg?.reasoningEffort,
          );
          if (valid) return valid;
        }
      } catch {
        // ignore read failure
      }
    }
  }

  return undefined;
}

// Reset is a fresh birth. Never carry native thread IDs or use a team default
// to complete an ambiguous target. Rust may retain both model and modelId.
export function resolveResetTarget(
  employee: Pick<EmployeeRecord, 'defaultTarget' | 'permissionMode'>,
  previous: Partial<SessionMetadata>,
  options?: ResolveResetTargetOptions,
) {
  const defaults = employee.defaultTarget as (ExecutionTarget & { runtime?: string; model?: string }) | undefined;
  const legacy = defaults ?? previous;
  const target = defaults ?? previous.activeTarget;
  if (target !== undefined && (!target || typeof target !== 'object' || Array.isArray(target))) invalid('target');
  if (target?.executor !== undefined && !isExecutorKind(target.executor)) invalid('executor');
  if (!defaults && target !== undefined && (!target.executor || !target.providerId || !target.modelId)) invalid('activeTarget');
  const projection = target?.executor ? legacyRuntimeForExecutor(target.executor) : undefined;

  const rawRuntime = consistent('runtime', legacy.runtime, projection?.runtime) as RuntimeType | undefined;
  const rawRuntimeSource = (legacy.runtimeSource ?? target?.runtimeSource ?? projection?.runtimeSource) as
    | RuntimeSource
    | undefined;

  // ISS-045 Wave 1: only infer providerId for 1:1 unambiguous external CLIs when legacy defaultTarget is absent.
  const explicitProviderId = consistent('providerId', legacy.providerId, target?.providerId) as string | undefined;
  const effectiveProviderId =
    explicitProviderId
    ?? (!defaults ? inferUnambiguousExternalProviderId(rawRuntime, rawRuntimeSource) : undefined);

  const rawModel = consistent('model', legacy.model, target?.modelId) as string | undefined;
  const rawLegacyEffort = isConcreteReasoningEffort(legacy.reasoningEffort)
    ? legacy.reasoningEffort.trim()
    : undefined;
  const rawTargetEffort = isConcreteReasoningEffort(target?.reasoningEffort)
    ? target?.reasoningEffort.trim()
    : undefined;
  const explicitEffort = consistent('reasoningEffort', rawLegacyEffort, rawTargetEffort) as string | undefined;

  // Check exact composite model table: conflict with an explicit effort MUST fail closed.
  const composite = splitKnownCompositeModel(rawModel);
  if (composite && explicitEffort && explicitEffort.toLowerCase() !== composite.reasoningEffort.toLowerCase()) {
    invalid('reasoningEffort', ['reasoningEffort']);
  }

  let effectiveModel = rawModel;
  let effectiveEffort = explicitEffort;
  if (!effectiveEffort && rawRuntime) {
    // 2. Read actual executed reasoningEffort from this session's disk record.
    effectiveEffort = readActualSessionReasoningEffortFromDisk(previous.id, rawRuntime, options?.homeDir);
  }
  if (!effectiveEffort && composite) {
    // 3. Exact known composite model name split.
    effectiveEffort = composite.reasoningEffort;
    // Keep base model if runtime accepts it; otherwise retain rawModel.
    if (rawRuntime && coerceModelForRuntime(composite.model, rawRuntime)) {
      effectiveModel = composite.model;
    }
  } else if (composite && rawRuntime && coerceModelForRuntime(composite.model, rawRuntime)) {
    effectiveModel = composite.model;
  }

  const rawPermissionMode = defaults
    ? employee.permissionMode ?? previous.permissionMode
    : previous.permissionMode;

  const parsed = parseSessionOverrideFields({
    runtime: rawRuntime,
    providerId: effectiveProviderId,
    model: effectiveModel,
    reasoningEffort: effectiveEffort,
    permissionMode: rawPermissionMode,
  });
  if (!parsed.ok) invalid(parsed.code);

  const { runtime, providerId, model, reasoningEffort, permissionMode } = parsed.overrides;
  const missingFields: string[] = [];
  if (!runtime) missingFields.push('runtime');
  if (!providerId) missingFields.push('providerId');
  if (!model) missingFields.push('model');
  if (!reasoningEffort || !isConcreteReasoningEffort(reasoningEffort)) missingFields.push('reasoningEffort');
  if (!permissionMode) missingFields.push('permissionMode');

  if (missingFields.length > 0) {
    const repairCommand = buildEmployeeRepairCommand(options?.employeeId, {
      runtime,
      providerId,
      model,
      reasoningEffort: isConcreteReasoningEffort(reasoningEffort) ? reasoningEffort : undefined,
      permissionMode,
    });
    invalid('execution settings', missingFields, repairCommand);
  }

  if (!coerceModelForRuntime(model!, runtime!)) invalid('model', ['model']);
  if (!coerceReasoningEffortSettingForRuntime(reasoningEffort!, runtime!)) {
    invalid('reasoningEffort', ['reasoningEffort']);
  }
  const mode = isRuntimePermissionMode(permissionMode!, runtime!)
    ? permissionMode!
    : resolvePermissionModeForRuntimeOverride(permissionMode!, runtime!);
  if (!mode) invalid('permissionMode', ['permissionMode']);

  const runtimeSource = legacy.runtimeSource ?? target?.runtimeSource;
  const activeTarget = executionTargetFromLegacyMetadata({
    runtime: runtime!,
    runtimeSource,
    providerId: providerId!,
    model: model!,
    reasoningEffort: reasoningEffort!,
  });
  const canonical = legacyRuntimeForExecutor(activeTarget.executor);
  consistent('runtime', runtime, canonical.runtime);
  consistent('executor', target?.executor, activeTarget.executor);
  if (legacy.runtimeSource !== undefined && legacy.runtimeSource !== canonical.runtimeSource) invalid('runtimeSource');
  if (target?.runtimeSource !== undefined && target.runtimeSource !== canonical.runtimeSource) invalid('runtimeSource');
  if (providerId !== activeTarget.providerId || (runtime === 'builtin' &&
    [SYSTEM_CODEX_PROVIDER_ID, CLAUDE_CODE_CLI_PROVIDER_ID, ANTIGRAVITY_CLI_PROVIDER_ID].includes(providerId!))) {
    invalid('providerId', ['providerId']);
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
  return {
    runtime: runtime!,
    runtimeSource: canonical.runtimeSource,
    providerId: providerId!,
    model: model!,
    reasoningEffort: reasoningEffort!,
    permissionMode: mode,
    activeTarget,
  };
}
