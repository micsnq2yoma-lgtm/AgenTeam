import { describe, expect, it } from 'vitest';

import {
  buildContinuationExcerpt,
  collectContinuationChainIds,
  collectContinuedSessionIds,
  normalizeContinuationOf,
  resolveContinuationPredecessors,
  resolveContinuationTail,
} from './sessionContinuation';

const at = '2026-12-10T00:00:00.000Z';
const node = (id: string, prev?: string) => ({ id, ...(prev ? { continuationOf: { sessionId: prev, at } } : {}) });

describe('sessionContinuation', () => {
  it('normalizes only complete birth facts', () => {
    expect(normalizeContinuationOf({ sessionId: ' a ', at })).toEqual({ sessionId: 'a', at });
    expect(normalizeContinuationOf({ sessionId: 'a' })).toBeUndefined();
    expect(normalizeContinuationOf({ sessionId: 'a', at: 'not-a-date' })).toBeUndefined();
    expect(normalizeContinuationOf('a')).toBeUndefined();
  });

  it('folds continued Sessions and resolves the chain tail', () => {
    const sessions = [node('a'), node('b', 'a'), node('c', 'b'), node('x')];
    expect([...collectContinuedSessionIds(sessions)].sort()).toEqual(['a', 'b']);
    expect(resolveContinuationTail(sessions, 'a')).toBe('c');
    expect(resolveContinuationTail(sessions, 'c')).toBe('c');
    expect(resolveContinuationTail(sessions, 'x')).toBe('x');
  });

  it('walks predecessors nearest first and reports a deleted segment', () => {
    const byId = new Map([node('b', 'a'), node('c', 'b')].map((n) => [n.id, n]));
    const result = resolveContinuationPredecessors(byId, 'c');
    expect(result.predecessors.map((n) => n.id)).toEqual(['b']);
    expect(result.missing).toBe('a');
    expect(collectContinuationChainIds(byId, 'c')).toEqual(['c', 'b']);
  });

  it('is bounded and cycle-safe', () => {
    const cyclic = new Map([node('a', 'b'), node('b', 'a')].map((n) => [n.id, n]));
    expect(resolveContinuationPredecessors(cyclic, 'a').predecessors.map((n) => n.id)).toEqual(['b']);
    expect(resolveContinuationTail([node('a', 'b'), node('b', 'a')], 'a')).toBe('b');
    const long = new Map(Array.from({ length: 15 }, (_, i) => node(`s${i}`, i ? `s${i - 1}` : undefined)).map((n) => [n.id, n]));
    const bounded = resolveContinuationPredecessors(long, 's14', 3);
    expect(bounded.predecessors).toHaveLength(3);
    expect(bounded.truncated).toBe(true);
  });

  it('keeps the most recent turns within budget, oldest first', () => {
    const messages = Array.from({ length: 10 }, (_, i) => ({
      role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant',
      content: `m${i} ${'x'.repeat(90)}`,
    }));
    const excerpt = buildContinuationExcerpt(messages, 350);
    expect(excerpt.omittedEarlier).toBe(true);
    expect(excerpt.text.endsWith(`m9 ${'x'.repeat(90)}`)).toBe(true);
    expect(excerpt.text.indexOf('m8')).toBeLessThan(excerpt.text.indexOf('m9'));
    expect(excerpt.text).not.toContain('m0 ');
    expect(buildContinuationExcerpt(messages.slice(-2)).omittedEarlier).toBe(false);
  });

  it('clips one huge message instead of dropping it', () => {
    const excerpt = buildContinuationExcerpt([{ role: 'assistant', content: 'y'.repeat(50_000) }]);
    expect(excerpt.text.length).toBeLessThan(5_000);
    expect(excerpt.text.startsWith('Assistant: ')).toBe(true);
  });
});
