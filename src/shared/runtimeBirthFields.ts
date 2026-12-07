import { DEFAULT_CONFIG } from './config-types';
import {
  ANTIGRAVITY_FULL_ACCESS,
  coercePermissionModeForRuntime,
  getDefaultRuntimePermissionMode,
  getRuntimePermissionModes,
  type RuntimeType,
} from './types/runtime';
import {
  REASONING_EFFORT_DEFAULT,
  coerceReasoningEffortSettingForRuntime,
} from './reasoningEffort';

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

export function coerceRuntimeBirthPermissionMode(
  value: string | null | undefined,
  runtime: RuntimeType,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  return coercePermissionModeForRuntime(value, runtime)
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
