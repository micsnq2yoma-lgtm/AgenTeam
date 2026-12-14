import type { QueuedWorkSnapshot } from '../session-core/turn-queue';
import { isManagementHostAvailable, managementApi } from '../utils/management-api-client';

/**
 * Persist the runtime's full pending queue snapshot into the Rust work ledger
 * (fsync'd WAL) before a queued input is acknowledged to its caller. Missing a
 * Session activity credential while a Rust host is present is a fail-closed
 * error: without it Rust cannot bind the snapshot to the owning Session, so
 * admitting queued work would make recovery impossible. Processes with no Rust
 * management host (standalone Node, pure unit tests) have no ledger to persist.
 */
export async function persistQueuedWorkSnapshot(
  items: QueuedWorkSnapshot[],
  token: string | undefined,
): Promise<boolean> {
  if (!token) {
    if (!isManagementHostAvailable()) return true;
    console.warn('[work-ledger] Missing Session activity token; refusing queued-work snapshot');
    return false;
  }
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
