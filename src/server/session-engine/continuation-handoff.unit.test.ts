import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../SessionStore', () => ({ getSessionData: vi.fn(), getSessionMetadata: vi.fn() }));
vi.mock('../session-text-message', () => ({
  projectSessionTextMessage: (message: { id: string; role: 'user' | 'assistant'; content: string; timestamp: string }) => ({
    id: message.id, role: message.role, content: message.content, timestamp: message.timestamp,
  }),
}));

import { attachContinuationHandoff, resetContinuationHandoffMemo } from './continuation-handoff';
import type { DesktopMessageRequest } from './types';

const request = (overrides: Partial<DesktopMessageRequest> = {}): DesktopMessageRequest => ({
  text: 'next step?',
  sessionId: 'tail',
  workspacePath: '/w',
  scenario: { type: 'desktop' },
  ...overrides,
} as DesktopMessageRequest);

const msg = (id: string, role: 'user' | 'assistant', content: string) => ({ id, role, content, timestamp: '2026-12-10T00:00:00Z' });

function deps(data: Record<string, unknown>, meta: Record<string, unknown>) {
  return {
    getMetadata: ((id: string) => meta[id]) as never,
    getData: (async (id: string) => data[id] ?? null) as never,
  };
}

describe('attachContinuationHandoff', () => {
  beforeEach(() => resetContinuationHandoffMemo());

  it('attaches the handoff with a predecessor excerpt to the first turn', async () => {
    const result = await attachContinuationHandoff(request(), deps(
      { tail: { messages: [] }, prev: { messages: [msg('1', 'user', 'build it'), msg('2', 'assistant', 'done <ok>')] } },
      { tail: { id: 'tail', continuationOf: { sessionId: 'prev', at: 'x' } }, prev: { id: 'prev', runtime: 'codex', model: 'gpt-5' } },
    ));
    expect(result.queryPrimaryContext).toEqual({
      kind: 'provider-handoff',
      input: {
        previousSessionId: 'prev',
        previousProviderName: 'codex',
        previousModel: 'gpt-5',
        excerpt: 'User: build it\n\nAssistant: done <ok>',
        visibleUserMessage: 'next step?',
      },
    });
  });

  it('stops once the continuation has a reply', async () => {
    const d = deps(
      { tail: { messages: [msg('1', 'user', 'q'), msg('2', 'assistant', 'a')] }, prev: { messages: [] } },
      { tail: { id: 'tail', continuationOf: { sessionId: 'prev', at: 'x' } }, prev: { id: 'prev' } },
    );
    expect((await attachContinuationHandoff(request(), d)).queryPrimaryContext).toBeUndefined();
  });

  it('leaves ordinary Sessions and existing product context alone', async () => {
    const d = deps({ tail: { messages: [] } }, { tail: { id: 'tail' } });
    expect(await attachContinuationHandoff(request(), d)).toEqual(request());
    const goal = { kind: 'floating-context', input: {} } as DesktopMessageRequest['queryPrimaryContext'];
    const withContext = request({ queryPrimaryContext: goal });
    expect(await attachContinuationHandoff(withContext, d)).toBe(withContext);
  });

  it('falls back to read-on-demand when the predecessor was deleted', async () => {
    const result = await attachContinuationHandoff(request(), deps(
      { tail: { messages: [] } },
      { tail: { id: 'tail', continuationOf: { sessionId: 'gone', at: 'x' } } },
    ));
    expect(result.queryPrimaryContext).toEqual({
      kind: 'provider-handoff',
      input: { previousSessionId: 'gone', visibleUserMessage: 'next step?' },
    });
  });
});
