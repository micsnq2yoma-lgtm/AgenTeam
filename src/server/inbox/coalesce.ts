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
import policy from '../../shared/wake-policy.v1.json';
import { evaluate } from '../../shared/wakePolicy';

const { inbox } = policy;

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
  return !message.replyBack && !message.networkReturn && !message.attachments?.length
    && isPassiveInboxResult(message);
}

// Keep passive results on independent turns even when attachments forbid batching.
export function isPassiveInboxResult(message: PendingInboxMessage): boolean {
  const event = message.sessionEvent;
  if (!event) return message.kind === 'reply'; // legacy send.result
  if (event.targetSessionId !== message.toSessionId) return false;
  return (message.kind === 'event' || message.kind === 'reply') && COALESCABLE_EVENT_TYPES.has(event.type);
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
  started: number;
  deadline: number;
  busy: boolean;
  items: CoalescedInboxAdmission[];
  settle: Array<(response: DrainResponse) => void>;
  timer?: ReturnType<typeof setTimeout>;
};

type AdmissionOptions = {
  busy?: boolean;
  hasInboxMeta?: boolean;
  hasDispatchGuard?: boolean;
  hasDedicatedDisplay?: boolean;
  hasChannelHandoff?: boolean;
  /** Monotonic deadline for the drain HTTP response. */
  deadline?: number;
};

function readNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(Math.floor(parsed)) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

export function resolveInboxCoalesceOptions(
  env: Record<string, string | undefined> = process.env,
): Required<InboxCoalesceOptions> {
  return {
    quietMs: readNonNegativeInt(env.AGENTEAM_INBOX_COALESCE_QUIET_MS, inbox.idle.quietMs),
    maxWaitMs: readNonNegativeInt(env.AGENTEAM_INBOX_COALESCE_MAX_WAIT_MS, inbox.idle.maxWaitMs),
    busyQuietMs: readNonNegativeInt(env.AGENTEAM_INBOX_COALESCE_BUSY_QUIET_MS, inbox.busy.quietMs),
    busyMaxWaitMs: readNonNegativeInt(env.AGENTEAM_INBOX_COALESCE_BUSY_MAX_WAIT_MS, inbox.busy.maxWaitMs),
    maxBatchSize: Math.max(1, readNonNegativeInt(env.AGENTEAM_INBOX_COALESCE_MAX_BATCH, inbox.maxBatch)),
  };
}

export class InboxEventCoalescer {
  private readonly config: Required<InboxCoalesceOptions>;
  private readonly batches = new Map<string, PendingBatch>();
  private readonly tails = new Map<string, Promise<void>>();

  constructor(options: InboxCoalesceOptions = {}) {
    this.config = {
      quietMs: options.quietMs ?? inbox.idle.quietMs,
      maxWaitMs: options.maxWaitMs ?? inbox.idle.maxWaitMs,
      busyQuietMs: options.busyQuietMs ?? inbox.busy.quietMs,
      busyMaxWaitMs: options.busyMaxWaitMs ?? inbox.busy.maxWaitMs,
      maxBatchSize: Math.max(1, options.maxBatchSize ?? inbox.maxBatch),
    };
  }

  get enabled(): boolean {
    return this.config.quietMs > 0;
  }

  admit(admission: CoalescedInboxAdmission, options: AdmissionOptions = {}): Promise<DrainResponse> {
    const { message } = admission;
    const key = message.toSessionId;
    let batch = this.batches.get(key);
    // Only the first queue ID runs. Never lend its receipt authority across domains.
    if (batch && Boolean(batch.items[0].message.matterReceipt) !== Boolean(message.matterReceipt)) {
      void this.flush(key);
      batch = undefined;
    }

    const now = performance.now();
    const deadline = Math.min(batch?.deadline ?? Infinity, options.deadline ?? Infinity);
    const busy = batch?.busy ?? options.busy ?? false;
    const passive = isCoalescableInboxMessage(message) && !options.hasDispatchGuard
      && !options.hasDedicatedDisplay && !options.hasChannelHandoff;
    const decision = evaluate({
      kind: 'reply',
      nowMs: Date.now(),
      replyType: passive ? 'passive' : 'protected',
      hasInboxMeta: options.hasInboxMeta === true,
      busy,
      pendingCount: batch?.items.length ?? 0,
      windowAgeMs: batch ? Math.floor(now - batch.started) : 0,
      remainingMs: Number.isFinite(deadline) ? Math.max(0, Math.floor(deadline - now)) : undefined,
      reserveMs: 5_000, // leave time for injection and the HTTP response
      maxWaitMs: this.enabled ? (busy ? this.config.busyMaxWaitMs : this.config.maxWaitMs) : 0,
      quietMs: busy ? this.config.busyQuietMs : this.config.quietMs,
    });
    if (decision.action === 'direct') {
      if (decision.flushPendingBefore) void this.flush(key);
      return new Promise(resolve => {
        void this.enqueue(key, [admission], [resolve]);
      });
    }
    if (decision.action !== 'batch' && decision.action !== 'flush') {
      throw new Error('Unexpected Inbox reply decision');
    }

    const current: PendingBatch = batch ?? { started: now, deadline, busy, items: [], settle: [] };
    current.deadline = deadline;
    current.items.push(admission);
    const promise = new Promise<DrainResponse>(resolve => current.settle.push(resolve));
    this.batches.set(key, current);
    if (current.timer) clearTimeout(current.timer);
    // A local operator may impose a smaller cap, never raise the policy limit.
    if (decision.action === 'flush' || current.items.length >= this.config.maxBatchSize) {
      void this.flush(key);
    } else {
      current.timer = setTimeout(() => { void this.flush(key); }, decision.waitMs);
      current.timer.unref?.();
    }
    return promise;
  }

  flush(key: string): Promise<void> {
    const batch = this.batches.get(key);
    if (!batch) return this.tails.get(key) ?? Promise.resolve();
    this.batches.delete(key);
    if (batch.timer) clearTimeout(batch.timer);
    return this.enqueue(key, batch.items, batch.settle);
  }

  // Publish the tail before calling any injector, including reentrant ones.
  private enqueue(key: string, items: PendingBatch['items'], settle: PendingBatch['settle']): Promise<void> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const tail = previous.then(() => this.inject(key, items, settle)).finally(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    this.tails.set(key, tail);
    return tail;
  }

  private async inject(key: string, items: PendingBatch['items'], settle: PendingBatch['settle']): Promise<void> {
    let response: DrainResponse;
    try {
      const prompt = mergeCoalescedPrompts(items.map(item => item.prompt));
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
    settle.forEach((settle, index) => {
      settle(index > 0 && items[index].message.matterReceipt && response.accepted
        ? { ...response, mergedReceipt: true } : response);
    });
  }

  /// Flush every open batch. Used on shutdown and by tests.
  async flushAll(): Promise<void> {
    await Promise.all(Array.from(new Set([...this.batches.keys(), ...this.tails.keys()])).map((key) => this.flush(key)));
  }

  pendingCount(key?: string): number {
    if (key !== undefined) return this.batches.get(key)?.items.length ?? 0;
    let total = 0;
    for (const batch of this.batches.values()) total += batch.items.length;
    return total;
  }
}
