import { globalSidecarFetch, hasSessionSidecar, isTauri } from '@/api/tauriClient';
import { isPendingSessionId } from '../../shared/constants';
import { perfMark } from '@/utils/perfMark';

export interface ColdHistoryFastPathDecisionInput {
  isTauriRuntime: boolean;
  sessionId: string | null | undefined;
  hasActiveSessionSidecar: boolean;
}

/**
 * Decide whether a persisted Session may read its initial history page through
 * the already-warm Global Node Sidecar instead of blocking on spawning a
 * dedicated Session Sidecar (ISS-016 P1-1 / A1).
 *
 * Hard safety invariant (4-advisor consensus):
 * Whenever a Session already has an active Session Sidecar (`hasActiveSessionSidecar === true`),
 * callers MUST keep using the Session Sidecar overlay + `liveRevisionFence` path so in-flight
 * streaming messages, queued turns, and pending interactive prompts never flash back or drop.
 */
export function shouldUseColdHistoryGlobalFastPath({
  isTauriRuntime,
  sessionId,
  hasActiveSessionSidecar,
}: ColdHistoryFastPathDecisionInput): boolean {
  if (!isTauriRuntime) return false;
  if (!sessionId || isPendingSessionId(sessionId)) return false;
  if (hasActiveSessionSidecar) return false;
  return true;
}

/**
 * Probe whether a persisted Session is currently cold (no active Session Sidecar).
 * Fails closed to `false` (meaning "treat as active, use normal Session Sidecar path")
 * if the probe is unavailable or throws.
 */
export async function probeColdHistoryFastPathEligible(
  sessionId: string | null | undefined,
): Promise<boolean> {
  if (!isTauri() || !sessionId || isPendingSessionId(sessionId)) {
    return false;
  }
  try {
    const active = await hasSessionSidecar(sessionId);
    return shouldUseColdHistoryGlobalFastPath({
      isTauriRuntime: true,
      sessionId,
      hasActiveSessionSidecar: active,
    });
  } catch {
    return false;
  }
}

/**
 * Lightweight read-only probe used when a cold/hibernated Tab becomes active:
 * returns `true` ONLY when Rust confirms a live Session Sidecar already exists
 * for `sessionId`. Fails safe to `false` so transient IPC errors never spawn
 * Sidecars for idle cold-history browsing (preserving PR #213).
 */
export async function probeSessionHasActiveSidecar(
  sessionId: string | null | undefined,
): Promise<boolean> {
  if (!isTauri() || !sessionId || isPendingSessionId(sessionId)) {
    return false;
  }
  try {
    return Boolean(await hasSessionSidecar(sessionId));
  } catch {
    return false;
  }
}

/**
 * Detect Rust SidecarManager frontend ownership rejection
 * (`session hint <sid> is not owned by Tab("<tabId>")` or recovering variant).
 */
export function isTabSidecarOwnershipError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return message.includes('is not owned by Tab(');
}

export interface FetchColdHistoryPageOptions<T> {
  tabId: string;
  sessionId: string;
  path: string;
  headers: Record<string, string>;
  historyTrace?: string;
  signal?: AbortSignal;
  parseResponse: (response: Response) => Promise<T>;
}

/**
 * Fetch a read-only history page for a cold persisted Session via the already-running
 * Global Node Sidecar, reusing the exact same `/sessions/:id` TS pagination & merge logic.
 */
export async function fetchColdHistoryPageFromGlobal<T>({
  tabId,
  path,
  headers,
  historyTrace,
  signal,
  parseResponse,
}: FetchColdHistoryPageOptions<T>): Promise<T> {
  const start = historyTrace ? performance.now() : 0;
  const response = await globalSidecarFetch(path, {
    headers: {
      ...headers,
      ...(historyTrace ? { 'X-AgenTeam-Request-Id': historyTrace } : {}),
    },
    signal,
  });
  if (!historyTrace) {
    return parseResponse(response);
  }
  const received = performance.now();
  const data = await parseResponse(response);
  perfMark('history_response_decoded', {
    tabId,
    requestId: historyTrace,
    source: 'global',
    transportMs: received - start,
    decodeMs: performance.now() - received,
  });
  return data;
}
