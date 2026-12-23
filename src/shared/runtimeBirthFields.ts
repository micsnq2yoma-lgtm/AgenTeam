import { DEFAULT_CONFIG } from './config-types';
import {
  ANTIGRAVITY_FULL_ACCESS,
  coercePermissionModeForRuntime,
  getDefaultRuntimePermissionMode,
  getRuntimePermissionModes,
  isRuntimePermissionMode,
  type RuntimeType,
} from './types/runtime';
import {
  REASONING_EFFORT_DEFAULT,
  coerceReasoningEffortSettingForRuntime,
} from './reasoningEffort';
import {
  canonicalToRuntimePermissionMode,
  executorForPermissionRuntime,
  tryNativeToCanonicalPermissionMode,
} from './canonicalPermission';

/** App-wide preferences use the Claude Agent SDK labels and storage keys. */
export function normalizeDefaultSessionPermissionMode(
  mode: unknown,
): 'plan' | 'auto' | 'smartAuto' | 'fullAgency' {
  if (mode === 'plan') return 'plan';
  if (mode === 'smartAuto') return 'smartAuto';
  return mode === undefined || mode === 'fullAgency' ? 'fullAgency' : 'auto';
}

function fullAutonomyModeForRuntime(runtime: RuntimeType): string {
  switch (runtime) {
    case 'builtin': return 'fullAgency';
    case 'claude-code': return 'bypassPermissions';
    case 'codex': return 'no-restrictions';
    case 'antigravity': return ANTIGRAVITY_FULL_ACCESS;
    default: return getDefaultRuntimePermissionMode(runtime);
  }
}

function planModeForRuntime(runtime: RuntimeType): string {
  switch (runtime) {
    case 'builtin': return 'plan';
    case 'claude-code': return 'plan';
    case 'codex': return 'suggest';
    case 'antigravity': return 'plan';
    default: return getDefaultRuntimePermissionMode(runtime);
  }
}

function askApprovalModeForRuntime(runtime: RuntimeType): string {
  switch (runtime) {
    case 'builtin': return 'auto';
    case 'claude-code': return 'acceptEdits';
    case 'codex': return 'auto-edit';
    case 'antigravity': return 'accept-edits';
    default: return getDefaultRuntimePermissionMode(runtime);
  }
}

function autoApproveModeForRuntime(runtime: RuntimeType): string {
  switch (runtime) {
    case 'builtin': return 'smartAuto';
    case 'claude-code': return 'auto';
    case 'codex': return 'full-auto';
    case 'antigravity': return 'auto';
    default: return getDefaultRuntimePermissionMode(runtime);
  }
}

/**
 * Translate a permission mode from another runtime into the closest semantic
 * equivalent in `targetRuntime` (used when switching runtimes on a new task).
 *
 * Returns `undefined` for empty or unrecognized strings so callers can fall
 * back to `getDefaultNewSessionPermissionMode`.
 */
export function mapPermissionModeAcrossRuntimes(
  mode: string | null | undefined,
  targetRuntime: RuntimeType,
): string | undefined {
  const trimmed = typeof mode === 'string' ? mode.trim() : '';
  if (!trimmed) return undefined;

  const visibleOwnMode = getRuntimePermissionModes(targetRuntime).find(
    (candidate) => !candidate.hidden && candidate.value === trimmed,
  );
  if (visibleOwnMode) return visibleOwnMode.value;

  switch (trimmed) {
    case 'fullAgency':
    case 'bypassPermissions':
    case 'no-restrictions':
    case ANTIGRAVITY_FULL_ACCESS:
      return fullAutonomyModeForRuntime(targetRuntime);
    case 'plan':
    case 'suggest':
      return planModeForRuntime(targetRuntime);
    case 'ask':
    case 'auto-edit':
    case 'accept-edits':
    case 'acceptEdits':
    case 'manual':
    case 'default':
    case 'dontAsk':
      return askApprovalModeForRuntime(targetRuntime);
    case 'smartAuto':
    case 'auto':
    case 'full-auto':
      return autoApproveModeForRuntime(targetRuntime);
    default:
      return undefined;
  }
}

/** The app-wide default session permission preference applies to new sessions across all runtimes. */
export function getDefaultNewSessionPermissionMode(
  runtime: RuntimeType,
  preference: unknown = DEFAULT_CONFIG.defaultPermissionMode,
): string {
  const normalized = normalizeDefaultSessionPermissionMode(preference);
  if (runtime === 'builtin') return normalized;
  if (normalized === 'fullAgency') return fullAutonomyModeForRuntime(runtime);
  if (normalized === 'smartAuto') return autoApproveModeForRuntime(runtime);
  if (normalized === 'plan') return planModeForRuntime(runtime);
  return getDefaultRuntimePermissionMode(runtime);
}

// Restricted foreign modes must never fall through to a more permissive runtime default.
export function projectRestrictedPermission(value: string, runtime: RuntimeType): string | undefined {
  const mode = value.trim();
  if (mode === 'plan' || mode === 'suggest') return planModeForRuntime(runtime);
  if (['accept-edits', 'acceptEdits', 'auto-edit', 'manual', 'default', 'dontAsk', 'ask'].includes(mode)) {
    return mapPermissionModeAcrossRuntimes(mode, runtime);
  }
  return undefined;
}

export function coerceRuntimeBirthPermissionMode(
  value: string | null | undefined,
  runtime: RuntimeType,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  return projectRestrictedPermission(value, runtime)
    ?? coercePermissionModeForRuntime(value, runtime)
    ?? getDefaultRuntimePermissionMode(runtime);
}

export function coerceRuntimeBirthReasoningEffort(
  value: string | null | undefined,
  runtime: RuntimeType,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  return coerceReasoningEffortSettingForRuntime(value, runtime)
    ?? REASONING_EFFORT_DEFAULT;
}

/**
 * Detect the known legacy dirty configuration where `agent.runtimeConfig.permissionMode`
 * still holds a stale `'auto'` while the team's canonical `agent.permissionMode` is
 * `'fullAgency'`, or while `agent.permissionMode` is unset and the system-wide
 * `defaultPermissionMode` resolves to `'fullAgency'`.
 */
export function isLegacyDirtyRuntimeAutoUnderFullAgency(
  agent: {
    permissionMode?: string;
    runtimeConfig?: { permissionMode?: string };
  } | null | undefined,
  options?: { defaultPermissionMode?: unknown },
): boolean {
  if (!agent) return false;
  const rawAgentPerm = typeof agent.permissionMode === 'string' ? agent.permissionMode.trim() : '';
  const rawRuntimePerm =
    typeof agent.runtimeConfig?.permissionMode === 'string'
      ? agent.runtimeConfig.permissionMode.trim()
      : '';
  if (rawRuntimePerm !== 'auto') return false;
  if (rawAgentPerm === 'fullAgency') return true;
  if (!rawAgentPerm && options !== undefined) {
    return normalizeDefaultSessionPermissionMode(options.defaultPermissionMode) === 'fullAgency';
  }
  return false;
}

/**
 * Translate a permission mode from `sourceRuntime`'s vocabulary into `targetRuntime`'s
 * vocabulary via the canonical 4-level permission layer (`plan` / `ask` / `auto` / `full_access`),
 * avoiding collisions like builtin `'auto'` (= ask) vs external `'auto'` (= smart auto-approve).
 */
export function translatePermissionModeBetweenRuntimes(
  mode: string | null | undefined,
  sourceRuntime: RuntimeType,
  targetRuntime: RuntimeType,
): string | undefined {
  const trimmed = typeof mode === 'string' ? mode.trim() : '';
  if (!trimmed) return undefined;
  const canonical = tryNativeToCanonicalPermissionMode(
    executorForPermissionRuntime(sourceRuntime),
    trimmed,
  );
  if (canonical) {
    return canonicalToRuntimePermissionMode(targetRuntime, canonical);
  }
  return mapPermissionModeAcrossRuntimes(trimmed, targetRuntime);
}

export interface ResolveInheritedAgentPermissionModeOptions {
  /** System-wide `config.defaultPermissionMode` fallback when the team did not pin a mode. */
  defaultPermissionMode?: unknown;
  /**
   * When `false`, still ignores legacy dirty `runtimeConfig.permissionMode='auto'`
   * under global `fullAgency`, but returns `undefined` instead of applying the
   * global fallback directly so callers can insert intermediate layers (e.g. project policy).
   */
  fallbackToDefault?: boolean;
}

/**
 * Resolve an Agent's inherited permission mode for `targetRuntime`, guarding
 * against stale cross-runtime values lingering in `agent.runtimeConfig.permissionMode`
 * (e.g. legacy `'auto'` left inside an Antigravity `runtimeConfig` while the
 * team's canonical `agent.permissionMode` is `'fullAgency'` or unset under a
 * global `'fullAgency'` default).
 */
export function resolveInheritedAgentPermissionMode(
  agent: {
    runtime?: RuntimeType;
    permissionMode?: string;
    runtimeConfig?: { permissionMode?: string };
  } | null | undefined,
  targetRuntime: RuntimeType,
  options?: ResolveInheritedAgentPermissionModeOptions,
): string | undefined {
  const globalFallback =
    options !== undefined && options.fallbackToDefault !== false
      ? getDefaultNewSessionPermissionMode(targetRuntime, options.defaultPermissionMode)
      : undefined;
  if (!agent) return globalFallback;
  const agentRuntime: RuntimeType = (agent.runtime ?? 'builtin') as RuntimeType;
  const rawAgentPerm = typeof agent.permissionMode === 'string' ? agent.permissionMode.trim() : '';
  const rawRuntimePerm =
    typeof agent.runtimeConfig?.permissionMode === 'string'
      ? agent.runtimeConfig.permissionMode.trim()
      : '';
  const isLegacyDirtyAutoUnderFullAgency = isLegacyDirtyRuntimeAutoUnderFullAgency(agent, options);

  if (targetRuntime === 'builtin') {
    if (rawAgentPerm && isRuntimePermissionMode(rawAgentPerm, 'builtin')) {
      return rawAgentPerm;
    }
    if (
      rawRuntimePerm &&
      !isLegacyDirtyAutoUnderFullAgency &&
      isRuntimePermissionMode(rawRuntimePerm, agentRuntime)
    ) {
      return translatePermissionModeBetweenRuntimes(rawRuntimePerm, agentRuntime, 'builtin');
    }
    if (rawAgentPerm) {
      return translatePermissionModeBetweenRuntimes(rawAgentPerm, 'builtin', 'builtin') ?? globalFallback;
    }
    return globalFallback;
  }

  // External target runtime:
  // 1) Explicit team-level `agent.permissionMode` takes precedence over any
  //    per-runtime or legacy dirty `runtimeConfig.permissionMode` (e.g. stale `'auto'`).
  if (rawAgentPerm) {
    const mappedFromAgent = translatePermissionModeBetweenRuntimes(
      rawAgentPerm,
      'builtin',
      targetRuntime,
    );
    if (mappedFromAgent) return mappedFromAgent;
  }

  // 2) Fall back to `runtimeConfig.permissionMode` unless it is a legacy dirty `'auto'`
  //    under a global `'fullAgency'` default.
  if (
    rawRuntimePerm &&
    !isLegacyDirtyAutoUnderFullAgency &&
    targetRuntime === agentRuntime &&
    isRuntimePermissionMode(rawRuntimePerm, targetRuntime)
  ) {
    return rawRuntimePerm;
  }

  if (
    rawRuntimePerm &&
    !isLegacyDirtyAutoUnderFullAgency &&
    isRuntimePermissionMode(rawRuntimePerm, targetRuntime)
  ) {
    return rawRuntimePerm;
  }
  if (
    rawRuntimePerm &&
    !isLegacyDirtyAutoUnderFullAgency &&
    isRuntimePermissionMode(rawRuntimePerm, agentRuntime)
  ) {
    return translatePermissionModeBetweenRuntimes(rawRuntimePerm, agentRuntime, targetRuntime);
  }
  return globalFallback;
}
