import { act, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Message as MessageType } from '@/types/chat';

type VirtuosoMockProps = {
  context?: unknown;
  components?: {
    Footer?: React.ComponentType<{ context?: unknown }>;
  };
};

vi.mock('react-virtuoso', () => ({
  Virtuoso: (props: VirtuosoMockProps) => {
    const Footer = props.components?.Footer;
    return (
      <div data-testid="virtuoso">
        {Footer ? <Footer context={props.context} /> : null}
      </div>
    );
  },
}));

vi.mock('@/components/Message', () => ({
  default: () => <div data-testid="msg" />,
}));
vi.mock('@/components/PermissionPrompt', async () => {
  const { useState } = await import('react');
  return {
    PermissionPrompt: () => {
      const [responding, setResponding] = useState(false);
      return (
        <button
          data-testid="permission-choice"
          disabled={responding}
          onClick={() => setResponding(true)}
        >
          permission
        </button>
      );
    },
  };
});
vi.mock('@/components/AskUserQuestionPrompt', async () => {
  const { useState } = await import('react');
  return {
    AskUserQuestionPrompt: () => {
      const [selected, setSelected] = useState(false);
      return (
        <button
          data-testid="ask-choice"
          aria-pressed={selected}
          onClick={() => setSelected(true)}
        >
          answer
        </button>
      );
    },
  };
});
vi.mock('@/components/ExitPlanModePrompt', () => ({
  ExitPlanModePrompt: () => null,
}));

import MessageList from './MessageList';
import { createTabStreamingStore } from '@/context/tabStreamingStore';
import { useQueryElapsedClock } from '@/hooks/useQueryElapsedClock';

function msg(
  id: string,
  content: string,
  role: 'user' | 'assistant' = 'assistant',
): MessageType {
  return { id, role, content, timestamp: new Date() } as MessageType;
}

function createBaseProps(
  overrides: Partial<React.ComponentProps<typeof MessageList>> = {},
) {
  return {
    messages: [msg('h1', 'hello', 'user')],
    streamingMessage: null,
    isLoading: false,
    sessionId: 's1',
    isActive: true,
    firstItemIndex: 1_000_000,
    virtuosoRef: { current: null },
    followEnabledRef: { current: true } as React.MutableRefObject<
      boolean | 'force'
    >,
    scrollToBottom: vi.fn(),
    handleAtBottomChange: vi.fn(),
    ...overrides,
  };
}

function renderList(
  overrides: Partial<React.ComponentProps<typeof MessageList>> = {},
) {
  const props: React.ComponentProps<typeof MessageList> =
    createBaseProps(overrides);
  return render(<MessageList {...props} />);
}

function ClockOwner({
  props,
  mounted = true,
  waiting = false,
}: {
  props: React.ComponentProps<typeof MessageList>;
  mounted?: boolean;
  waiting?: boolean;
}) {
  const { getElapsedSeconds: getQueryElapsedSeconds } = useQueryElapsedClock(
    props.isLoading,
    waiting,
    props.sessionId ?? null,
  );
  return mounted ? (
    <MessageList {...props} getQueryElapsedSeconds={getQueryElapsedSeconds} />
  ) : null;
}

describe('MessageList footer status positioning', () => {
  it('uses compact units in the running status', () => {
    renderList({ isLoading: true, getQueryElapsedSeconds: () => 45 });
    expect(document.querySelector('[data-chat-status-row]')).toHaveTextContent('(45s)');
  });

  afterEach(() => vi.useRealTimers());

  it.each(['tab', 'window'])('stops footer polling while the %s is hidden, even when the query ends there', (surface) => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const elapsed = vi.fn(() => Math.floor((Date.now() - startedAt) / 1000));
    const props = createBaseProps({ isLoading: true, getQueryElapsedSeconds: elapsed });
    const { rerender } = render(<MessageList {...props} />);
    act(() => vi.advanceTimersByTime(1000));
    const hidden = surface === 'tab'
      ? { isActive: false }
      : { windowPresentation: { surfaceAvailable: false, generation: 1 } };
    rerender(<MessageList {...props} {...hidden} />);
    expect(document.querySelector('[data-chat-status-row] svg')).toBeNull();
    elapsed.mockClear();
    act(() => vi.advanceTimersByTime(5000));
    expect(elapsed).not.toHaveBeenCalled();

    rerender(<MessageList {...props} {...hidden} isLoading={false} />);
    act(() => vi.advanceTimersByTime(5000));
    expect(elapsed).not.toHaveBeenCalled();
  });

  it('resamples the Tab clock immediately when a running query becomes visible again', () => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const props = createBaseProps({
      isLoading: true,
      getQueryElapsedSeconds: () => Math.floor((Date.now() - startedAt) / 1000),
    });
    const { rerender } = render(<MessageList {...props} />);
    act(() => vi.advanceTimersByTime(1000));
    const row = document.querySelector('[data-chat-status-row]');
    expect(row).not.toHaveClass('px-3');
    expect(row?.parentElement).toHaveClass('mx-auto', 'w-full', 'max-w-3xl');
    expect(row?.parentElement).not.toHaveClass('px-3');
    rerender(<MessageList {...props} isActive={false} />);
    act(() => vi.advanceTimersByTime(30000));
    rerender(<MessageList {...props} />);
    expect(document.querySelector('[data-chat-status-row]')).toBe(row);
    expect(row).toHaveTextContent('31s');
    const brandMark = row?.querySelector('[data-testid="animated-brand-mark"]');
    expect(brandMark).toHaveAttribute('data-size', 'sm');
    expect(brandMark).toHaveAttribute('data-animated', 'true');
    expect(brandMark?.querySelector('svg')).toHaveAttribute('width', '24');
  });

  it('keeps query elapsed time and the status row across footer content/layout changes', () => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const props = createBaseProps({
      isLoading: true,
      getQueryElapsedSeconds: () => Math.floor((Date.now() - startedAt) / 1000),
    });
    const { rerender } = render(<MessageList {...props} />);
    act(() => vi.advanceTimersByTime(3000));
    const row = document.querySelector('[data-chat-status-row]');
    expect(row?.textContent).toMatch(/3/);
    rerender(
      <MessageList {...props} systemStatus="compacting" bottomSpacerPx={300} />,
    );
    expect(document.querySelector('[data-chat-status-row]')).toBe(row);
    act(() => vi.advanceTimersByTime(2000));
    expect(row?.textContent).toMatch(/5/);
  });

  it('keeps Tab-owned time while the list is hidden or remounted, including human waits while hidden', () => {
    vi.useFakeTimers();
    const props = createBaseProps({ isLoading: true });
    const { rerender } = render(<ClockOwner props={props} />);
    act(() => vi.advanceTimersByTime(3000));
    expect(
      document.querySelector('[data-chat-status-row]')?.textContent,
    ).toMatch(/3/);
    rerender(<ClockOwner props={{ ...props, isActive: false }} waiting />);
    act(() => vi.advanceTimersByTime(30000));
    rerender(<ClockOwner props={props} waiting />);
    expect(
      document.querySelector('[data-chat-status-row]')?.textContent,
    ).toMatch(/3/);
    rerender(<ClockOwner props={props} mounted={false} />);
    act(() => vi.advanceTimersByTime(5000));
    rerender(<ClockOwner props={props} />);
    expect(
      document.querySelector('[data-chat-status-row]')?.textContent,
    ).toMatch(/8/);
    rerender(<ClockOwner props={{ ...props, isLoading: false }} />);
    expect(document.querySelector('[data-chat-status-row]')).toBeNull();
    act(() => vi.advanceTimersByTime(20000));
    rerender(<ClockOwner props={props} />);
    act(() => vi.advanceTimersByTime(2000));
    expect(
      document.querySelector('[data-chat-status-row]')?.textContent,
    ).toMatch(/2/);
  });

  it('keeps loading status in the Virtuoso footer flow above the measured spacer', () => {
    renderList({
      isLoading: true,
      bottomSpacerPx: 152.2,
    });

    expect(
      document.querySelector('[data-chat-status-overlay]'),
    ).not.toBeInTheDocument();
    expect(
      document.querySelector('[data-chat-footer-status-placeholder]'),
    ).not.toBeInTheDocument();

    const row = document.querySelector<HTMLElement>('[data-chat-status-row]');
    expect(row).toBeInTheDocument();
    if (!row) throw new Error('expected status row');
    expect(row).toHaveStyle({ height: '30px' });
    expect(row).not.toHaveClass('absolute');
    expect(row).not.toHaveClass('sticky');

    const spacer = document.querySelector<HTMLElement>(
      '[data-chat-footer-spacer]',
    );
    expect(spacer).toBeInTheDocument();
    if (!spacer) throw new Error('expected footer spacer');
    expect(spacer).toHaveStyle({ height: '193px' });
    expect(
      row.compareDocumentPosition(spacer) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('shows one plain thinking label instead of injected flavour text', () => {
    const { rerender } = renderList({ isLoading: true });
    const label = () => document.querySelector('[data-chat-status-row]')?.textContent ?? '';
    expect(label()).toMatch(/思考中…|Thinking…/);
    const first = label();
    // A new turn (more messages) keeps the same label rather than picking another line.
    rerender(
      <MessageList
        {...createBaseProps({ isLoading: true })}
        messages={[msg('h1', 'hello', 'user'), msg('h2', 'again', 'user')]}
      />,
    );
    expect(label()).toBe(first);
  });

  it('uses the same footer slot for idle system notices', () => {
    renderList({
      systemNotice: { kind: 'compact', level: 'success', message: 'Saved' },
    });

    expect(
      document.querySelector('[data-chat-status-row]'),
    ).not.toBeInTheDocument();
    expect(
      document.querySelector('[data-chat-footer-spacer]'),
    ).toBeInTheDocument();
    expect(document.body).toHaveTextContent('Saved');
  });

  it('preserves interaction-card state while volatile loading footer values change', () => {
    const pendingAskUserQuestion = {
      requestId: 'ask-1',
      questions: [
        {
          question: 'Choose',
          header: 'Choice',
          options: [
            { label: 'One', description: 'First' },
            { label: 'Two', description: 'Second' },
          ],
          multiSelect: false,
        },
      ],
    };
    const pendingPermission = {
      requestId: 'permission-1',
      toolName: 'Bash',
      input: '{}',
    };
    const first = createBaseProps({
      isLoading: true,
      pendingAskUserQuestion,
      onAskUserQuestionSubmit: vi.fn(),
      onAskUserQuestionCancel: vi.fn(),
      pendingPermission,
      onPermissionDecision: vi.fn(),
      bottomSpacerPx: 152,
    });
    const view = render(<MessageList {...first} />);

    fireEvent.click(screen.getByTestId('ask-choice'));
    fireEvent.click(screen.getByTestId('permission-choice'));
    expect(screen.getByTestId('ask-choice')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByTestId('permission-choice')).toBeDisabled();

    view.rerender(
      <MessageList
        {...createBaseProps({
          ...first,
          systemStatus: 'api_retry:2:3',
          bottomSpacerPx: 168,
        })}
      />,
    );

    expect(screen.getByTestId('ask-choice')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByTestId('permission-choice')).toBeDisabled();
  });

  it('projects interaction waiting as a static status instead of a reasoning timer', () => {
    renderList({
      isLoading: true,
      pendingAskUserQuestion: {
        requestId: 'ask-static',
        questions: [
          {
            question: 'Choose',
            header: 'Choice',
            options: [
              { label: 'One', description: 'First' },
              { label: 'Two', description: 'Second' },
            ],
            multiSelect: false,
          },
        ],
      },
      onAskUserQuestionSubmit: vi.fn(),
      onAskUserQuestionCancel: vi.fn(),
    });

    const status = document.querySelector(
      '[data-chat-waiting-for-interaction]',
    );
    expect(status).toBeInTheDocument();
    expect(status).toHaveTextContent('等待你的选择');
    expect(status?.querySelector('.animate-spin')).not.toBeInTheDocument();
  });

  it('returns to execution status after a plan response is accepted', () => {
    renderList({
      isLoading: true,
      pendingExitPlanMode: {
        requestId: 'plan-accepted',
        resolved: 'approved',
      },
      onExitPlanModeApprove: vi.fn(),
      onExitPlanModeReject: vi.fn(),
    });

    expect(
      document.querySelector('[data-chat-waiting-for-interaction]'),
    ).not.toBeInTheDocument();
    expect(
      document.querySelector('[data-chat-status-row]'),
    ).toBeInTheDocument();
  });

  it('hides bottom StatusTimer when streamingMessage prop already has TurnProcessHeader blocks, but keeps waitingForInteraction and systemStatus', () => {
    const thinkingMsg: MessageType = {
      id: 'stream-1',
      role: 'assistant',
      content: [{ type: 'thinking', thinking: '分析问题中', isComplete: false }],
      timestamp: new Date(),
    };
    const toolMsg: MessageType = {
      id: 'stream-2',
      role: 'assistant',
      content: [{
        type: 'tool_use',
        tool: { id: 't1', name: 'Read', input: { file_path: 'a.ts' }, isLoading: true, streamIndex: 0 },
      }],
      timestamp: new Date(),
    };

    const { rerender } = renderList({
      isLoading: true,
      streamingMessage: thinkingMsg,
      getQueryElapsedSeconds: () => 12,
    });
    expect(document.querySelector('[data-chat-status-row]')).toBeNull();

    rerender(<MessageList {...createBaseProps({ isLoading: true, streamingMessage: toolMsg })} />);
    expect(document.querySelector('[data-chat-status-row]')).toBeNull();

    // systemStatus must still force the footer status row to show
    rerender(<MessageList {...createBaseProps({
      isLoading: true,
      streamingMessage: thinkingMsg,
      systemStatus: 'compacting',
    })} />);
    expect(document.querySelector('[data-chat-status-row]')).toBeInTheDocument();

    // waitingForInteraction must still force the footer status row to show
    rerender(<MessageList {...createBaseProps({
      isLoading: true,
      streamingMessage: toolMsg,
      pendingPermission: { requestId: 'perm-1', toolName: 'Bash', input: '{}' },
      onPermissionDecision: vi.fn(),
    })} />);
    expect(document.querySelector('[data-chat-waiting-for-interaction]')).toBeInTheDocument();
  });

  it('hides bottom StatusTimer via TabStreamingStore boolean selector when process blocks arrive and keeps pure waiting / starting aligned with 24px AnimatedBrandMark', () => {
    const store = createTabStreamingStore({ initialActive: true });
    const base = createBaseProps({
      isLoading: true,
      streamingMessage: null,
      streamingMessageId: 'stream-store-1',
      streamingStore: store,
      sessionState: 'starting',
    });

    const { rerender } = render(<MessageList {...base} />);
    const startingRow = document.querySelector<HTMLElement>('[data-chat-status-row]');
    expect(startingRow).toBeInTheDocument();
    expect(startingRow).toHaveClass('text-sm');
    expect(startingRow?.querySelector('[data-testid="animated-brand-mark"]')).toHaveAttribute('data-size', 'sm');

    // Empty / text-only streaming snapshot still keeps bottom StatusTimer
    act(() => {
      store.setSnapshot({
        id: 'stream-store-1',
        role: 'assistant',
        content: [{ type: 'text', text: '' }],
        timestamp: new Date(),
      });
    });
    expect(document.querySelector('[data-chat-status-row]')).toBeInTheDocument();

    // As soon as a thinking block arrives in TabStreamingStore, bottom StatusTimer hides
    act(() => {
      store.setSnapshot({
        id: 'stream-store-1',
        role: 'assistant',
        content: [{ type: 'thinking', thinking: '思考中', isComplete: false }],
        timestamp: new Date(),
      });
    });
    expect(document.querySelector('[data-chat-status-row]')).toBeNull();

    // Subsequent deltas keep it hidden
    act(() => {
      store.setSnapshot({
        id: 'stream-store-1',
        role: 'assistant',
        content: [{ type: 'thinking', thinking: '思考中……更多内容', isComplete: false }],
        timestamp: new Date(),
      });
    });
    expect(document.querySelector('[data-chat-status-row]')).toBeNull();

    // Clearing store snapshot while still loading restores single waiting row
    rerender(<MessageList {...createBaseProps({
      isLoading: true,
      streamingMessage: null,
      streamingMessageId: 'stream-store-2',
      streamingStore: store,
    })} />);
    expect(document.querySelector('[data-chat-status-row]')).toBeInTheDocument();

    // P2-3: Transition window where fallback streamingMessage is an empty placeholder
    // for the new id while TabStreamingStore still holds a renderable process snapshot
    // (retained by createRetainedStreamingSelector): bottom StatusTimer must stay hidden.
    const emptyPlaceholder: MessageType = {
      id: 'stream-store-2',
      role: 'assistant',
      content: [],
      timestamp: new Date(),
    };
    rerender(<MessageList {...createBaseProps({
      isLoading: true,
      streamingMessage: emptyPlaceholder,
      streamingMessageId: 'stream-store-2',
      streamingStore: store,
    })} />);
    expect(document.querySelector('[data-chat-status-row]')).toBeNull();
    store.dispose();
  });
});
