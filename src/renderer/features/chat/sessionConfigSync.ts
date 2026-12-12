import type { SessionMetadata, updateSession } from '@/api/sessionClient';
import type { RuntimeType } from '../../../shared/types/runtime';

export interface SessionConfigChangedEventDetail {
  sessionId?: string;
  metadata?: SessionMetadata | null;
  patch?: Parameters<typeof updateSession>[1];
}

export interface HandleExternalSessionConfigChangeArgs {
  detail: SessionConfigChangedEventDetail | undefined;
  sessionId: string;
  tabId?: string;
  isConnected: boolean;
  currentRuntime: RuntimeType;
  setSessionMeta: (meta: SessionMetadata) => void;
  patchSessionMetadata: typeof updateSession;
  refreshEmployees: () => void;
  onCrossRuntimeNotice?: () => void;
  onSyncError?: (error: unknown) => void;
}

/**
 * Apply an external `SESSION_CONFIG_CHANGED` event (e.g. from TeamEmployeesTab)
 * onto an open Chat Tab:
 * - Always updates local `sessionMeta` and refreshes employee roster state.
 * - Skips owner-routed Session Sidecar PATCH when `!isConnected` (cold preview
 *   tabs without a materialized sidecar) to avoid ~33s dispatch wait loops.
 * - Notifies instead of issuing an incompatible owner PATCH when the target
 *   runtime differs from the live sidecar's frozen `currentRuntime`.
 * - Logs / surfaces owner PATCH failures instead of silently swallowing them.
 */
export async function handleExternalSessionConfigChange(
  args: HandleExternalSessionConfigChangeArgs,
): Promise<'ignored' | 'cold-skipped' | 'cross-runtime-deferred' | 'synced' | 'sync-failed'> {
  const { detail, sessionId, tabId, isConnected, currentRuntime } = args;
  if (!detail || detail.sessionId !== sessionId) {
    return 'ignored';
  }
  if (detail.metadata) {
    args.setSessionMeta(detail.metadata);
  }
  args.refreshEmployees();

  if (!isConnected || !tabId || !detail.patch) {
    return 'cold-skipped';
  }

  const nextRuntime = typeof detail.patch.runtime === 'string' && detail.patch.runtime.trim()
    ? detail.patch.runtime.trim()
    : undefined;
  if (nextRuntime && nextRuntime !== currentRuntime) {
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
