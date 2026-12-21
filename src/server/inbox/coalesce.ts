// Session Inbox event coalescing.
//
// A parent Session can receive several passive `<agenteam-session-event>`
// notifications (child `send.result`s, watch completions) in a tight burst.
// Draining each one as its own Turn forces the parent to re-read its whole
// history N times for what is one unit of information. This module merges
// those passive events into a single aggregated Turn.
//
// Safety contract:
//   - Only passive notifications are eligible. Requests (`send.request`),
//     Task results (they own delivery/admission bookkeeping), Task comments,
//     network resume prompts and anything carrying `inboxMeta` stay 1:1.
//   - Every drain HTTP request waits for the aggregate injection to settle
//     before it is acknowledged, so a crash cannot silently swallow events —
//     the caller still sees an unacknowledged delivery.
//   - Each event keeps its own rendered `<agenteam-session-event>` block, so
//     `event_id`, `source_session_id`, status and terminal reason survive.
//   - A direct request for the same Session flushes the pending batch first,
//     preserving delivery order.

import { SYSTEM_REMINDER_CLOSE, SYSTEM_REMINDER_OPEN } from '../../shared/systemReminder';
import type { InboxAdmissionResult } from '../session-engine/types';
import type { DrainResponse, PendingInboxMessage } from './types';

export const DEFAULT_INBOX_COALESCE_QUIET_MS = 250;
export const DEFAULT_INBOX_COALESCE_MAX_WAIT_MS = 1500;
export const DEFAULT_INBOX_COALESCE_BUSY_QUIET_MS = 1000;
export const DEFAULT_INBOX_COALESCE_BUSY_MAX_WAIT_MS = 5000;
export const DEFAULT_INBOX_COALESCE_MAX_BATCH = 20;

const COALESCABLE_EVENT_TYPES = new Set([
  'send.result',
  'watch.already_idle',
  'watch.completed',
  'watch.error',
  'network.return_unavailable',
]);

/// Passive notifications only. Anything that owns per-event delivery
/// bookkeeping or must surface as its own user-visible turn stays direct.
export function isCoalescableInboxMessage(message: PendingInboxMessage): boolean {
  if (message.replyBack || message.networkReturn) return false;
  if (message.kind === 'reply') return true;
  if (message.kind !== 'event' || !message.sessionEvent) return false;
  return COALESCABLE_EVENT_TYPES.has(message.sessionEvent.type);
}

function unwrapSystemReminder(prompt: string): string | null {
  const trimmed = prompt.trim();
  if (!trimmed.startsWith(SYSTEM_REMINDER_OPEN) || !trimmed.endsWith(SYSTEM_REMINDER_CLOSE)) {
    return null;
  }
  return trimmed
    .slice(SYSTEM_REMINDER_OPEN.length, -SYSTEM_REMINDER_CLOSE.length)
    .trim();
}

/// Keep every rendered `<agenteam-session-event>` block and its attributes.
/// Rendered prompts each arrive in their own `<system-reminder>` envelope; the
/// aggregate uses ONE envelope with all blocks as siblings, so display-layer
/// nested-reminder stripping stays shallow no matter how large the batch is.
export function mergeCoalescedPrompts(prompts: readonly string[]): string {
  if (prompts.length <= 1) return prompts.join('');
  const bodies = prompts.map(unwrapSystemReminder);
  if (bodies.every((body): body is string => body !== null)) {
    return [SYSTEM_REMINDER_OPEN, bodies.join('\n\n'), SYSTEM_REMINDER_CLOSE].join('\n');
  }
  return prompts.join('\n\n');
}

export type CoalescedInboxAdmission = {
  message: PendingInboxMessage;
  prompt: string;
  /// Injects the (already rendered) aggregate prompt through the same injector
  /// the individual drain message would have used.
  inject: (prompt: string) => Promise<InboxAdmissionResult>;
};

export type InboxCoalesceOptions = {
  /// Debounce window after the last arrival. 0 disables coalescing.
  quietMs?: number;
  /// Hard cap from the first arrival, so a steady trickle still drains.
  maxWaitMs?: number;
  /// Wider windows while the target Session is mid-turn: results that finish
  /// during one long turn accumulate into a single follow-up turn instead of
  /// N separate history re-reads. Stays well below the 30s drain timeout.
  busyQuietMs?: number;
  busyMaxWaitMs?: number;
  /// Flush immediately once this many events are pending.
  maxBatchSize?: number;
};

type PendingBatch = {
  key: string;
  items: CoalescedInboxAdmission[];
  settle: Array<(response: DrainResponse) => void>;
  quietMs: number;
  maxWaitMs: number;
  quietTimer: ReturnType<typeof setTimeout> | null;
  maxTimer: ReturnType<typeof setTimeout> | null;
};

function readNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

export function resolveInboxCoalesceOptions(
  env: Record<string, string | undefined> = process.env,
): Required<InboxCoalesceOptions> {
  return {
    quietMs: readNonNegativeInt(env.AGENTEAM_INBOX_COALESCE_QUIET_MS, DEFAULT_INBOX_COALESCE_QUIET_MS),
    maxWaitMs: readNonNegativeInt(env.AGENTEAM_INBOX_COALESCE_MAX_WAIT_MS, DEFAULT_INBOX_COALESCE_MAX_WAIT_MS),
    busyQuietMs: readNonNegativeInt(env.AGENTEAM_INBOX_COALESCE_BUSY_QUIET_MS, DEFAULT_INBOX_COALESCE_BUSY_QUIET_MS),
    busyMaxWaitMs: readNonNegativeInt(env.AGENTEAM_INBOX_COALESCE_BUSY_MAX_WAIT_MS, DEFAULT_INBOX_COALESCE_BUSY_MAX_WAIT_MS),
    maxBatchSize: Math.max(1, readNonNegativeInt(env.AGENTEAM_INBOX_COALESCE_MAX_BATCH, DEFAULT_INBOX_COALESCE_MAX_BATCH)),
  };
}

export class InboxEventCoalescer {
  private readonly quietMs: number;
  private readonly maxWaitMs: number;
  private readonly busyQuietMs: number;
  private readonly busyMaxWaitMs: number;
  private readonly maxBatchSize: number;
  private readonly batches = new Map<string, PendingBatch>();

  constructor(options: InboxCoalesceOptions = {}) {
    this.quietMs = Math.max(0, options.quietMs ?? DEFAULT_INBOX_COALESCE_QUIET_MS);
    this.maxWaitMs = Math.max(0, options.maxWaitMs ?? DEFAULT_INBOX_COALESCE_MAX_WAIT_MS);
    this.busyQuietMs = Math.max(0, options.busyQuietMs ?? DEFAULT_INBOX_COALESCE_BUSY_QUIET_MS);
    this.busyMaxWaitMs = Math.max(0, options.busyMaxWaitMs ?? DEFAULT_INBOX_COALESCE_BUSY_MAX_WAIT_MS);
    this.maxBatchSize = Math.max(1, options.maxBatchSize ?? DEFAULT_INBOX_COALESCE_MAX_BATCH);
  }

  get enabled(): boolean {
    return this.quietMs > 0;
  }

  /// Queue one passive event. The returned promise resolves only after the
  /// aggregate injection has settled, so the HTTP drain stays unacknowledged
  /// until the events are actually admitted.
  ///
  /// `busy` selects the wider busy-window when the target Session is mid-turn.
  admit(admission: CoalescedInboxAdmission, options: { busy?: boolean } = {}): Promise<DrainResponse> {
    const key = admission.message.toSessionId;
    let batch = this.batches.get(key);
    // Only the first queue ID runs. Never lend its receipt authority to
    // an event whose sender the host did not verify.
    if (batch && Boolean(batch.items[0].message.matterReceipt) !== Boolean(admission.message.matterReceipt)) {
      void this.flush(key);
      batch = undefined;
    }
    if (!batch) {
      const busy = options.busy === true;
      batch = {
        key,
        items: [],
        settle: [],
        quietMs: busy ? this.busyQuietMs : this.quietMs,
        maxWaitMs: busy ? this.busyMaxWaitMs : this.maxWaitMs,
        quietTimer: null,
        maxTimer: null,
      };
      this.batches.set(key, batch);
    }

    const promise = new Promise<DrainResponse>((resolve) => batch!.settle.push(resolve));
    batch.items.push(admission);

    if (!batch.maxTimer) {
      batch.maxTimer = setTimeout(() => {
        void this.flush(key);
      }, batch.maxWaitMs);
      // The batch is owned by the live drain request, not a standalone timer.
      batch.maxTimer.unref?.();
    }
    if (batch.quietTimer) clearTimeout(batch.quietTimer);
    batch.quietTimer = setTimeout(() => {
      void this.flush(key);
    }, batch.quietMs);
    batch.quietTimer.unref?.();

    if (batch.items.length >= this.maxBatchSize) {
      void this.flush(key);
    }
    return promise;
  }

  /// Drain any pending batch for `key` now. Safe to call from the direct
  /// message path to preserve ordering.
  async flush(key: string): Promise<void> {
    const batch = this.batches.get(key);
    if (!batch) return;
    this.batches.delete(key);
    if (batch.quietTimer) clearTimeout(batch.quietTimer);
    if (batch.maxTimer) clearTimeout(batch.maxTimer);

    const items = batch.items;
    const prompt = mergeCoalescedPrompts(items.map((item) => item.prompt));
    let response: DrainResponse;
    try {
      const result = await items[0].inject(prompt);
      response = result.error ? { accepted: false, reason: result.error } : { accepted: true };
    } catch (error) {
      response = {
        accepted: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    const ids = items.map((item) => item.message.messageId).join(',');
    if (response.accepted) {
      console.log(
        `[inbox/coalesce] flushed ${items.length} event(s) to=${key} ids=[${ids}]`,
      );
    } else {
      console.warn(
        `[inbox/coalesce] aggregate injection failed to=${key} ids=[${ids}]: ${response.reason}`,
      );
    }
    batch.settle.forEach((settle, index) => {
      settle(index > 0 && items[index].message.matterReceipt && response.accepted
        ? { ...response, mergedReceipt: true } : response);
    });
  }

  /// Flush every open batch. Used on shutdown and by tests.
  async flushAll(): Promise<void> {
    await Promise.all([...this.batches.keys()].map((key) => this.flush(key)));
  }

  pendingCount(key?: string): number {
    if (key !== undefined) return this.batches.get(key)?.items.length ?? 0;
    let total = 0;
    for (const batch of this.batches.values()) total += batch.items.length;
    return total;
  }
}
