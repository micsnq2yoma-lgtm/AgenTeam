import type { QueuedWorkSnapshot } from '../session-core/turn-queue';
import { managementApi } from '../utils/management-api-client';

/**
 * Persist the runtime's full pending queue snapshot into the Rust work ledger
 * (fsync'd WAL) before a queued input is acknowledged to its caller. Returns
 * true when no Session activity credential is bound (Global Sidecar) or Rust
 * confirmed the durable write.
 */
export async function persistQueuedWorkSnapshot(
  items: QueuedWorkSnapshot[],
  token: string | undefined,
): Promise<boolean> {
  if (!token) return true;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const result = await managementApi('/api/session/queued-messages', 'POST', {
        queuedMessages: items,
      }, {
        timeoutMs: 1_500,
        sessionActivityToken: token,
      });
      if (result.ok === true) return true;
    } catch {
      // retry below
    }
  }
  console.warn('[work-ledger] Rust did not accept queued-work snapshot');
  return false;
}

/**
 * Acknowledge a queued admission only after its full snapshot is durable in
 * the Rust work ledger. On failure roll back the just-queued runtime item so
 * the caller never sees a queued ACK for work that cannot be recovered.
 */
export async function persistQueuedAdmissionOrRollback(
  queued: boolean | undefined,
  queueId: string | undefined,
  snapshot: () => QueuedWorkSnapshot[],
  token: string | undefined,
  cancel: (queueId: string) => Promise<unknown> | unknown,
): Promise<boolean> {
  if (!queued) return true;
  if (await persistQueuedWorkSnapshot(snapshot(), token)) return true;
  if (queueId) {
    try {
      await cancel(queueId);
    } catch (error) {
      console.warn(`[work-ledger] Failed to roll back unpersisted queued item ${queueId}`, error);
    }
  }
  return false;
}
