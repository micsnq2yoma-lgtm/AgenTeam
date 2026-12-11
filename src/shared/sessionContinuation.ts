/**
 * Cross-Runtime continuation chain.
 *
 * A Session's Runtime identity is frozen at birth, so switching to another
 * Runtime with "keep context" births a new Session. `continuationOf` is a
 * read-only birth fact on that new Session pointing at the Session it
 * continues. The predecessor is never written to; every chain projection
 * (sidebar folding, read-only predecessor history, chain delete, search
 * jump) is derived from this one field.
 *
 * See specs/tech_docs/session_architecture.md — 跨 Runtime 接续.
 */

export interface SessionContinuationOf {
  /** The Session this one continues. */
  sessionId: string;
  /** Birth time of the continuation (ISO). */
  at: string;
}

/** Upper bound on predecessor segments rendered above a continuation. */
export const MAX_CONTINUATION_SEGMENTS = 10;

export function normalizeContinuationOf(value: unknown): SessionContinuationOf | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId.trim() : '';
  const at = typeof record.at === 'string' ? record.at.trim() : '';
  if (!sessionId || !at || Number.isNaN(Date.parse(at))) return undefined;
  return { sessionId, at };
}

interface ChainNode {
  id: string;
  continuationOf?: SessionContinuationOf;
}

/** Ids of Sessions that some other listed Session continues (folded in lists). */
export function collectContinuedSessionIds(sessions: readonly ChainNode[]): Set<string> {
  const ids = new Set<string>();
  for (const session of sessions) {
    const predecessor = session.continuationOf?.sessionId;
    if (predecessor && predecessor !== session.id) ids.add(predecessor);
  }
  return ids;
}

/**
 * Predecessors of `tailId`, nearest first, bounded and cycle-safe.
 * A predecessor missing from `byId` ends the walk and is reported as `missing`
 * so the UI can show that the earlier segment was deleted.
 */
export function resolveContinuationPredecessors<T extends ChainNode>(
  byId: ReadonlyMap<string, T>,
  tailId: string,
  max = MAX_CONTINUATION_SEGMENTS,
): { predecessors: T[]; missing: string | null; truncated: boolean } {
  const predecessors: T[] = [];
  const seen = new Set<string>([tailId]);
  let next = byId.get(tailId)?.continuationOf?.sessionId;
  while (next && !seen.has(next)) {
    if (predecessors.length >= max) return { predecessors, missing: null, truncated: true };
    const node = byId.get(next);
    if (!node) return { predecessors, missing: next, truncated: false };
    seen.add(next);
    predecessors.push(node);
    next = node.continuationOf?.sessionId;
  }
  return { predecessors, missing: null, truncated: false };
}

/** The newest Session of the chain containing `sessionId` (itself when none continues it). */
export function resolveContinuationTail(sessions: readonly ChainNode[], sessionId: string): string {
  const successorOf = new Map<string, string>();
  for (const session of sessions) {
    const predecessor = session.continuationOf?.sessionId;
    // First writer wins; a Session is continued at most once by product flow.
    if (predecessor && !successorOf.has(predecessor)) successorOf.set(predecessor, session.id);
  }
  const seen = new Set<string>([sessionId]);
  let current = sessionId;
  for (let next = successorOf.get(current); next && !seen.has(next); next = successorOf.get(current)) {
    seen.add(next);
    current = next;
  }
  return current;
}

/** Every Session id in the chain ending at `tailId` (tail first). */
export function collectContinuationChainIds<T extends ChainNode>(
  byId: ReadonlyMap<string, T>,
  tailId: string,
): string[] {
  const { predecessors } = resolveContinuationPredecessors(byId, tailId, Number.MAX_SAFE_INTEGER);
  return [tailId, ...predecessors.map((node) => node.id)];
}

/** Character budget for the predecessor excerpt carried by the handoff reminder. */
export const CONTINUATION_EXCERPT_MAX_CHARS = 24_000;
const EXCERPT_MESSAGE_MAX_CHARS = 4_000;

function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${text.slice(0, head)}\n…\n${text.slice(text.length - tail)}`;
}

/**
 * Most recent visible turns of the predecessor, oldest first, within budget.
 * Tool calls and results are not included: the projection keeps only visible
 * user text and assistant text.
 */
export function buildContinuationExcerpt(
  messages: readonly { role: 'user' | 'assistant'; content: string }[],
  maxChars = CONTINUATION_EXCERPT_MAX_CHARS,
): { text: string; omittedEarlier: boolean } {
  const parts: string[] = [];
  let used = 0;
  let index = messages.length - 1;
  for (; index >= 0; index -= 1) {
    const message = messages[index];
    const body = clipMiddle(message.content.trim(), EXCERPT_MESSAGE_MAX_CHARS);
    if (!body) continue;
    const entry = `${message.role === 'user' ? 'User' : 'Assistant'}: ${body}`;
    if (used + entry.length > maxChars && parts.length > 0) break;
    parts.unshift(entry.length > maxChars ? entry.slice(entry.length - maxChars) : entry);
    used += entry.length + 2;
  }
  return { text: parts.join('\n\n'), omittedEarlier: index >= 0 };
}
