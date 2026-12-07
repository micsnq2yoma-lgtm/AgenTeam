import type { ExecutorKind } from './executionTarget';
import type { RuntimeType } from './types/runtime';

/**
 * Unified 4-level permission model shared across all AgenTeam execution engines.
 *
 * UI labels align with PR #41:
 *   - `plan`        → 规划模式
 *   - `ask`         → 请求批准
 *   - `auto`        → 智能批准
 *   - `full_access` → 完全自主
 */
export const CANONICAL_PERMISSION_MODES = [
  'plan',
  'ask',
  'auto',
  'full_access',
] as const;

export type CanonicalPermissionMode = (typeof CANONICAL_PERMISSION_MODES)[number];

export const CANONICAL_PERMISSION_LABELS: Record<CanonicalPermissionMode, string> = {
  plan: '规划模式',
  ask: '请求批准',
  auto: '智能批准',
  full_access: '完全自主',
};

export const ANTIGRAVITY_NATIVE_FULL_ACCESS = 'dangerously-skip-permissions';

/**
 * Runtime execution policy for `agy acp` (verified by Phase 0 PoC-3):
 *
 * `agy acp` is always started WITHOUT `--dangerously-skip-permissions`, enabling
 * zero-restart hot switching across all 4 permission levels:
 *   - `plan`        → ACP `mode="plan"` + host enforces read-only gate (`reject_once`)
 *   - `ask`         → ACP `mode="accept-edits"` (workspace edits auto-approved; commands ask)
 *   - `auto`        → ACP `mode="auto"` (sandbox + auto-review)
 *   - `full_access` → ACP `mode="accept-edits"` + host auto-approves `session/request_permission` (`allow_once`)
 */
export interface AgyAcpPermissionPolicy {
  acpMode: 'plan' | 'accept-edits' | 'auto';
  hostAutoAllow: boolean;
  hostEnforceReadOnly: boolean;
}

export function isCanonicalPermissionMode(value: unknown): value is CanonicalPermissionMode {
  return typeof value === 'string'
    && (CANONICAL_PERMISSION_MODES as readonly string[]).includes(value);
}

export function canonicalPermissionLabel(mode: CanonicalPermissionMode): string {
  return CANONICAL_PERMISSION_LABELS[mode];
}

export function getMaxCanonicalPermissionMode(): CanonicalPermissionMode {
  return 'full_access';
}

export function getAgyAcpPermissionPolicy(mode: CanonicalPermissionMode): AgyAcpPermissionPolicy {
  switch (mode) {
    case 'plan':
      return { acpMode: 'plan', hostAutoAllow: false, hostEnforceReadOnly: true };
    case 'ask':
      return { acpMode: 'accept-edits', hostAutoAllow: false, hostEnforceReadOnly: false };
    case 'auto':
      return { acpMode: 'auto', hostAutoAllow: false, hostEnforceReadOnly: false };
    case 'full_access':
      return { acpMode: 'accept-edits', hostAutoAllow: true, hostEnforceReadOnly: false };
  }
}

const CANONICAL_TO_NATIVE: Record<ExecutorKind, Record<CanonicalPermissionMode, string>> = {
  'claude-sdk': {
    plan: 'plan',
    ask: 'auto',
    auto: 'smartAuto',
    full_access: 'fullAgency',
  },
  'agy-acp': {
    plan: 'plan',
    ask: 'accept-edits',
    auto: 'auto',
    full_access: ANTIGRAVITY_NATIVE_FULL_ACCESS,
  },
  'managed-codex': {
    plan: 'suggest',
    ask: 'auto-edit',
    auto: 'full-auto',
    full_access: 'no-restrictions',
  },
  'system-codex': {
    plan: 'suggest',
    ask: 'auto-edit',
    auto: 'full-auto',
    full_access: 'no-restrictions',
  },
  'claude-code': {
    plan: 'plan',
    ask: 'acceptEdits',
    auto: 'auto',
    full_access: 'bypassPermissions',
  },
};

const NATIVE_TO_CANONICAL: Record<ExecutorKind, Readonly<Record<string, CanonicalPermissionMode>>> = {
  'claude-sdk': {
    plan: 'plan',
    auto: 'ask',
    ask: 'ask',
    smartAuto: 'auto',
    acceptEdits: 'ask',
    default: 'ask',
    custom: 'ask',
    fullAgency: 'full_access',
    bypassPermissions: 'full_access',
    full_access: 'full_access',
  },
  'agy-acp': {
    plan: 'plan',
    'accept-edits': 'ask',
    default: 'ask',
    ask: 'ask',
    auto: 'auto',
    [ANTIGRAVITY_NATIVE_FULL_ACCESS]: 'full_access',
    full_access: 'full_access',
  },
  'managed-codex': {
    suggest: 'plan',
    plan: 'plan',
    'auto-edit': 'ask',
    ask: 'ask',
    'full-auto': 'auto',
    auto: 'auto',
    'no-restrictions': 'full_access',
    full_access: 'full_access',
  },
  'system-codex': {
    suggest: 'plan',
    plan: 'plan',
    'auto-edit': 'ask',
    ask: 'ask',
    'full-auto': 'auto',
    auto: 'auto',
    'no-restrictions': 'full_access',
    full_access: 'full_access',
  },
  'claude-code': {
    plan: 'plan',
    acceptEdits: 'ask',
    manual: 'ask',
    dontAsk: 'ask',
    default: 'ask',
    ask: 'ask',
    auto: 'auto',
    bypassPermissions: 'full_access',
    full_access: 'full_access',
  },
};

/**
 * Convert a `CanonicalPermissionMode` to an executor's native permission string.
 */
export function canonicalToNativePermissionMode(
  executor: ExecutorKind,
  mode: CanonicalPermissionMode,
): string {
  return CANONICAL_TO_NATIVE[executor][mode];
}

/**
 * Convert an executor's native permission string to `CanonicalPermissionMode`.
 * Returns `undefined` when unrecognized or empty.
 */
export function tryNativeToCanonicalPermissionMode(
  executor: ExecutorKind,
  nativeMode: string | null | undefined,
): CanonicalPermissionMode | undefined {
  const trimmed = typeof nativeMode === 'string' ? nativeMode.trim() : '';
  if (!trimmed) return undefined;
  return NATIVE_TO_CANONICAL[executor][trimmed];
}

/**
 * Convert an executor's native permission string to `CanonicalPermissionMode`,
 * falling back to `fallback` (default `'ask'`) when empty or unknown.
 */
export function nativeToCanonicalPermissionMode(
  executor: ExecutorKind,
  nativeMode: string | null | undefined,
  fallback: CanonicalPermissionMode = 'ask',
): CanonicalPermissionMode {
  return tryNativeToCanonicalPermissionMode(executor, nativeMode) ?? fallback;
}

/**
 * Convenience bridge for callers still holding a legacy `RuntimeType`.
 */
export function executorForPermissionRuntime(runtime: RuntimeType): ExecutorKind {
  switch (runtime) {
    case 'builtin':
      return 'claude-sdk';
    case 'antigravity':
      return 'agy-acp';
    case 'codex':
      return 'system-codex';
    case 'claude-code':
      return 'claude-code';
  }
}

export function canonicalToRuntimePermissionMode(
  runtime: RuntimeType,
  mode: CanonicalPermissionMode,
): string {
  return canonicalToNativePermissionMode(executorForPermissionRuntime(runtime), mode);
}

export function runtimeToCanonicalPermissionMode(
  runtime: RuntimeType,
  nativeMode: string | null | undefined,
  fallback: CanonicalPermissionMode = 'ask',
): CanonicalPermissionMode {
  return nativeToCanonicalPermissionMode(executorForPermissionRuntime(runtime), nativeMode, fallback);
}
