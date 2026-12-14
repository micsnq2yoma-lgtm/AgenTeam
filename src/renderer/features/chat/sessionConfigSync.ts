import type { SessionMetadata, updateSession } from '@/api/sessionClient';
import type { RuntimeSource, RuntimeType } from '../../../shared/types/runtime';

export interface SessionConfigChangedEventDetail {
  sessionId?: string;
  metadata?: SessionMetadata | null;
  patch?: Parameters<typeof updateSession>[1];
  source?: string;
}

export interface HandleExternalSessionConfigChangeArgs {
  detail: SessionConfigChangedEventDetail | undefined;
  sessionId: string;
  tabId?: string;
  isConnected: boolean;
  currentRuntime: RuntimeType;
  currentRuntimeSource?: RuntimeSource;
  setSessionMeta: (meta: SessionMetadata) => void;
  patchSessionMetadata: typeof updateSession;
  refreshEmployees: () => void;
  onCrossRuntimeNotice?: () => void;
  onSyncError?: (error: unknown) => void;
}

function deriveRuntimeIdentityFromPatch(
  patch: NonNullable<SessionConfigChangedEventDetail['patch']>,
): { runtime?: RuntimeType; runtimeSource?: RuntimeSource } {
  const executor = patch.activeTarget?.executor;
  const targetRuntime: RuntimeType | undefined =
    executor === 'agy-acp'
      ? 'antigravity'
      : executor === 'claude-code'
        ? 'claude-code'
        : executor === 'system-codex' || executor === 'managed-codex'
          ? 'codex'
          : executor === 'claude-sdk'
            ? 'builtin'
            : undefined;
  const targetSource: RuntimeSource | undefined =
    executor === 'managed-codex'
      ? 'managed-provider'
      : executor === 'agy-acp' || executor === 'claude-code' || executor === 'system-codex'
        ? 'system-cli'
        : undefined;

  const runtime = (
    (typeof patch.runtime === 'string' && patch.runtime.trim() ? patch.runtime.trim() : undefined) ??
    targetRuntime
  ) as RuntimeType | undefined;

  const runtimeSource = (
    runtime === 'builtin'
      ? undefined
      : (typeof patch.runtimeSource === 'string' && patch.runtimeSource.trim()
          ? patch.runtimeSource.trim()
          : undefined) ??
        targetSource ??
        patch.providerExecutionIdentity?.runtimeSource
  ) as RuntimeSource | undefined;

  return { runtime, runtimeSource };
}

/**
 * Apply an external `SESSION_CONFIG_CHANGED` event (e.g. from TeamEmployeesTab)
 * onto an open Chat Tab:
 * - Always updates local `sessionMeta` and refreshes employee roster state.
 * - Skips owner-routed Session Sidecar PATCH when `!isConnected` (cold preview
 *   tabs without a materialized sidecar) to avoid ~33s dispatch wait loops.
 * - Notifies instead of issuing an incompatible owner PATCH when the target
 *   runtime or runtimeSource differs from the live sidecar's frozen identity
 *   (including codex `system-cli` vs `managed-provider`).
 * - Logs / surfaces owner PATCH failures instead of silently swallowing them.
 */
export async function handleExternalSessionConfigChange(
  args: HandleExternalSessionConfigChangeArgs,
): Promise<'ignored' | 'cold-skipped' | 'cross-runtime-deferred' | 'synced' | 'sync-failed'> {
  const { detail, sessionId, tabId, isConnected, currentRuntime, currentRuntimeSource } = args;
  if (!detail || detail.sessionId !== sessionId || detail.source === 'chat-tab') {
    return 'ignored';
  }
  if (detail.metadata) {
    args.setSessionMeta(detail.metadata);
  }
  args.refreshEmployees();

  if (!isConnected || !tabId || !detail.patch) {
    return 'cold-skipped';
  }

  const nextIdentity = deriveRuntimeIdentityFromPatch(detail.patch);
  const effectiveNextRuntime = nextIdentity.runtime ?? currentRuntime;
  const runtimeMismatch = Boolean(nextIdentity.runtime && nextIdentity.runtime !== currentRuntime);
  const runtimeSourceMismatch = Boolean(
    effectiveNextRuntime !== 'builtin' &&
    nextIdentity.runtimeSource &&
    currentRuntimeSource &&
    nextIdentity.runtimeSource !== currentRuntimeSource,
  );
  if (runtimeMismatch || runtimeSourceMismatch) {
    args.onCrossRuntimeNotice?.();
    return 'cross-runtime-deferred';
  }

  try {
    const updated = await args.patchSessionMetadata(sessionId, detail.patch, {
      type: 'tab',
      id: tabId,
    });
    if (updated) {
      args.setSessionMeta(updated);
    }
    return 'synced';
  } catch (err) {
    console.warn('[Chat] Failed to sync external session config to active sidecar:', err);
    args.onSyncError?.(err);
    return 'sync-failed';
  }
}
