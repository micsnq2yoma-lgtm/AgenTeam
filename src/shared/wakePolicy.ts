import policy from './wake-policy.v1.json';

export type WakeTarget = 'FixedSession' | 'FollowActiveEmployee';
export type Signal = keyof typeof policy.priority;
export function priority(kind: Signal): number {
  return policy.priority[kind];
}

interface EventIdentity {
  teamId: string;
  workspaceId: string;
  accountScope: string;
  sourceNamespace: string;
  ruleId: string;
  authVersion: string;
  target: string;
  occurrence: string;
  eventKey: string;
  foldKey?: string;
  source: 'poll' | 'manual' | 'brief' | 'result' | 'recovery' | 'protected';
  dispatched: boolean;
}

// Host supplies nonnegative safe integers. Window age is monotonic, deadlines UTC.
export interface WakeInput {
  kind: Signal;
  nowMs: number;
  busy?: boolean;
  blocked?: boolean;
  replyType?: string;
  hasInboxMeta?: boolean;
  pendingCount?: number;
  windowAgeMs?: number;
  maxWaitMs?: number;
  quietMs?: number;
  remainingMs?: number;
  reserveMs?: number;
  remainingWaits?: number;
  notBeforeMs?: number;
  expiresAtMs?: number;
  cooldownUntilMs?: number;
  quietUntilMs?: number;
  queueFull?: boolean;
  budget?: number;
  discardable?: boolean;
  current?: EventIdentity;
  previous?: EventIdentity;
}

function reply(i: WakeInput) {
  const { inbox } = policy;
  const defaults = i.busy ? inbox.busy : inbox.idle;
  const max = Math.min(i.maxWaitMs ?? defaults.maxWaitMs, inbox.hardLimitMs, 15000);
  const left = Math.max(0, max - (i.windowAgeMs ?? 0));
  const pending = i.pendingCount ?? 0;
  if (i.hasInboxMeta || i.replyType !== 'passive' || max === 0 ||
      (i.remainingMs !== undefined && i.remainingMs - (i.reserveMs ?? 0) < left)) {
    return { action: 'direct', flushPendingBefore: pending > 0 } as const;
  }
  const waitMs = Math.min(left, i.quietMs ?? defaults.quietMs);
  if (pending >= inbox.maxBatch - 1 || waitMs === 0) {
    return { action: 'flush', flushPendingBefore: false } as const;
  }
  return { action: 'batch', waitMs, flushPendingBefore: false } as const;
}

function matchEvent(a: EventIdentity, b: EventIdentity) {
  if (a.teamId !== b.teamId || a.workspaceId !== b.workspaceId ||
      a.accountScope !== b.accountScope || a.sourceNamespace !== b.sourceNamespace ||
      a.ruleId !== b.ruleId || a.authVersion !== b.authVersion ||
      a.target !== b.target || a.occurrence !== b.occurrence || a.source !== b.source) return;
  if (a.eventKey && a.eventKey === b.eventKey) return { action: 'duplicate' } as const;
  if (a.source === 'poll' && !a.dispatched && !b.dispatched && a.foldKey && a.foldKey === b.foldKey) {
    return { action: 'fold', countDelta: 1 } as const;
  }
}

export function evaluate(i: WakeInput) {
  if (i.kind === 'human') return { action: 'deliver' } as const;
  if (i.kind === 'reply') return reply(i);
  const blocked = i.blocked ? 'blocked' : i.busy ? 'busy' : undefined;
  if (i.kind === 'trigger') {
    if (i.remainingWaits !== undefined) {
      return { action: 'resolveWait', emitContinue: i.remainingWaits === 0 } as const;
    }
    const start = i.notBeforeMs ?? 0;
    if (i.expiresAtMs !== undefined && i.expiresAtMs < start) {
      return { action: 'reject', reason: 'invalidInterval' } as const;
    }
    const canDrop = i.discardable === true && (!i.current || i.current.source === 'poll');
    if (i.expiresAtMs !== undefined && i.nowMs >= i.expiresAtMs) {
      return { action: canDrop ? 'drop' : 'reject', reason: 'expired' } as const;
    }
    const matched = i.current && i.previous && matchEvent(i.current, i.previous);
    if (matched) return matched;
    const untilMs = Math.max(start, i.cooldownUntilMs ?? 0, i.quietUntilMs ?? 0);
    if (untilMs > i.nowMs) return { action: 'defer', untilMs } as const;
    const reason = i.queueFull ? 'queueFull' : i.budget === 0 ? 'budget' : undefined;
    if (reason) return { action: canDrop ? 'drop' : 'park', reason } as const;
  }
  if (blocked) return { action: 'park', reason: blocked } as const;
  return { action: 'deliver' } as const;
}
