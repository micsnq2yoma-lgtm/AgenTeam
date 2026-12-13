// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { createTabStreamingStore } from '@/context/tabStreamingStore';
import type { Message as MessageType } from '@/types/chat';
import type { CitationSources } from '@/utils/runtimeCitations';

const messageCapture = vi.hoisted(() => ({
  calls: [] as Array<{
    message: MessageType;
    citationSources: CitationSources | undefined;
  }>,
}));

vi.mock('@/components/Message', () => ({
  default: function MockMessage(props: {
    message: MessageType;
    citationSources?: CitationSources;
  }) {
    messageCapture.calls.push({
      message: props.message,
      citationSources: props.citationSources,
    });
    return (
      <div data-testid="mock-msg" data-id={props.message.id}>
        {typeof props.message.content === 'string'
          ? props.message.content
          : JSON.stringify(props.message.content)}
      </div>
    );
  },
}));

import { StreamingMessageRow } from './MessageList';

function makeMessage(id: string, content: MessageType['content']): MessageType {
  return {
    id,
    role: 'assistant',
    content,
    timestamp: new Date(1_700_000_000_000),
  };
}

describe('StreamingMessageRow stability & anti-flicker contracts (P0)', () => {
  it('retains non-empty streaming content across id transition windows and never leaks across sessions', () => {
    messageCapture.calls.length = 0;
    const store = createTabStreamingStore({ initialActive: true });
    const historyCitations = new Map<string, CitationSources>();
    const onRetryImDelivery = vi.fn(async () => {});

    act(() => {
      store.setSnapshot(makeMessage('stream-1', 'Rendered streaming output'));
    });

    const { rerender, getByTestId } = render(
      <StreamingMessageRow
        sessionId="session-A"
        fallbackMessage={makeMessage('stream-1', '')}
        streamingStore={store}
        historyCitationSources={historyCitations}
        isLoading={true}
        canRewind={false}
        canFork={false}
        onRetryImDelivery={onRetryImDelivery}
        hasPendingExitPlanMode={false}
        exitPlanModeAnchorId={null}
        exitPlanModeSlot={undefined}
        initialUserCollapsed={false}
      />,
    );

    expect(getByTestId('mock-msg').textContent).toBe('Rendered streaming output');

    // Simulate transition window: store updated to a new streaming segment id
    // before fallbackMessage.id caught up (or vice versa with empty placeholder).
    act(() => {
      store.setSnapshot(makeMessage('stream-2', 'Next segment output'));
    });
    expect(getByTestId('mock-msg').textContent).toBe('Next segment output');

    // Simulate new segment starting empty while previous non-empty content was shown
    act(() => {
      store.setSnapshot(makeMessage('stream-3', ''));
    });
    expect(getByTestId('mock-msg').textContent).toBe('Next segment output');

    // Switching to another session with no live stream must NOT leak session-A's content
    act(() => {
      store.setSnapshot(null);
    });
    rerender(
      <StreamingMessageRow
        sessionId="session-B"
        fallbackMessage={makeMessage('stream-b-1', '')}
        streamingStore={store}
        historyCitationSources={historyCitations}
        isLoading={false}
        canRewind={false}
        canFork={false}
        onRetryImDelivery={onRetryImDelivery}
        hasPendingExitPlanMode={false}
        exitPlanModeAnchorId={null}
        exitPlanModeSlot={undefined}
        initialUserCollapsed={false}
      />,
    );
    expect(getByTestId('mock-msg').textContent).toBe('');

    store.dispose();
  });

  it('keeps citationSources reference stable during pure-text 30Hz streaming appends', () => {
    messageCapture.calls.length = 0;
    const store = createTabStreamingStore({ initialActive: true });
    const historyCitations = new Map<string, CitationSources>();
    const onRetryImDelivery = vi.fn(async () => {});

    const toolBlock = {
      type: 'tool_use' as const,
      tool: {
        id: 'ws-1',
        name: 'WebSearch',
        streamIndex: 0,
        input: { query: 'test' },
        result: JSON.stringify([
          { title: 'Doc A', url: 'https://example.com/a' },
        ]),
      },
    };

    act(() => {
      store.setSnapshot(
        makeMessage('stream-cite-1', [
          toolBlock,
          { type: 'text', text: 'chunk 1' },
        ]),
      );
    });

    render(
      <StreamingMessageRow
        sessionId="session-cite"
        fallbackMessage={makeMessage('stream-cite-1', '')}
        streamingStore={store}
        historyCitationSources={historyCitations}
        isLoading={true}
        canRewind={false}
        canFork={false}
        onRetryImDelivery={onRetryImDelivery}
        hasPendingExitPlanMode={false}
        exitPlanModeAnchorId={null}
        exitPlanModeSlot={undefined}
        initialUserCollapsed={false}
      />,
    );

    const firstCitations = messageCapture.calls.at(-1)?.citationSources;

    // Push 10 pure-text streaming deltas while citations remain unchanged
    for (let i = 2; i <= 11; i++) {
      act(() => {
        store.setSnapshot(
          makeMessage('stream-cite-1', [
            toolBlock,
            { type: 'text', text: `chunk 1 + delta ${i}` },
          ]),
        );
      });
      const currentCitations = messageCapture.calls.at(-1)?.citationSources;
      expect(currentCitations).toBe(firstCitations);
    }

    store.dispose();
  });

  it('CSS & MessageList contracts: no persistent will-change on .composer-send-wave-card and no overflowAnchor: none', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8');
    // Base .composer-send-wave-card must NOT permanently promote a compositor layer
    expect(css).not.toMatch(/\.composer-send-wave-card\s*\{\s*[^}]*will-change\s*:/);
    // Firing state declares will-change: transform only for the duration of the animation
    expect(css).toMatch(/\.composer-send-wave-card\.composer-send-wave-firing\s*\{[^}]*will-change:\s*transform;/);

    const messageListSrc = readFileSync(resolve(import.meta.dirname, './MessageList.tsx'), 'utf8');
    expect(messageListSrc).not.toMatch(/overflowAnchor\s*:\s*['"]none['"]/);
  });
});
