import { render } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';

import type { Message as MessageType } from '@/types/chat';

type VirtuosoMockProps = {
  data?: MessageType[];
  context?: unknown;
  style?: React.CSSProperties;
  components?: {
    Header?: React.ComponentType<{ context?: unknown }>;
    Footer?: React.ComponentType<{ context?: unknown }>;
    Scroller?: unknown;
    List?: unknown;
  };
  itemContent?: (index: number, item: MessageType, context: unknown) => React.ReactNode;
};

let lastVirtuosoProps: VirtuosoMockProps | null = null;

vi.mock('react-virtuoso', () => ({
  Virtuoso: (props: VirtuosoMockProps) => {
    lastVirtuosoProps = props;
    const Header = props.components?.Header;
    const Footer = props.components?.Footer;
    return (
      <div data-testid="virtuoso" style={props.style}>
        {Header ? (
          <div data-testid="virtuoso-header">
            <Header context={props.context} />
          </div>
        ) : null}
        <div data-testid="virtuoso-items">
          {(props.data ?? []).map((item, index) => (
            <React.Fragment key={item.id}>
              {props.itemContent?.(index, item, props.context)}
            </React.Fragment>
          ))}
        </div>
        {Footer ? (
          <div data-testid="virtuoso-footer">
            <Footer context={props.context} />
          </div>
        ) : null}
      </div>
    );
  },
}));

vi.mock('@/components/Message', () => ({
  default: ({ message }: { message: MessageType }) => (
    <div data-testid={`mock-msg-${message.id}`}>{String(message.content)}</div>
  ),
}));
vi.mock('@/components/PermissionPrompt', () => ({
  PermissionPrompt: () => null,
}));
vi.mock('@/components/AskUserQuestionPrompt', () => ({
  AskUserQuestionPrompt: () => null,
}));
vi.mock('@/components/ExitPlanModePrompt', () => ({
  ExitPlanModePrompt: () => null,
}));

import MessageList from './MessageList';

function msg(id: string, content: string, role: 'user' | 'assistant' = 'assistant'): MessageType {
  return { id, role, content, timestamp: new Date() } as MessageType;
}

describe('MessageList horizontal padding alignment for narrow popout windows (#62)', () => {
  it('wraps Header, item rows, and Footer in w-full px-4 around mx-auto w-full max-w-3xl without customizing Virtuoso Scroller/List', () => {
    const { container } = render(
      <MessageList
        headerSlot={<div data-testid="header-content">header</div>}
        messages={[msg('m1', '硬阻塞：窄窗左缘不应贴边裁切')]}
        streamingMessage={null}
        isLoading={false}
        sessionId="s-popout"
        isActive
        firstItemIndex={1_000_000}
        virtuosoRef={{ current: null }}
        followEnabledRef={{ current: true } as React.MutableRefObject<boolean | 'force'>}
        scrollToBottom={vi.fn()}
        handleAtBottomChange={vi.fn()}
      />,
    );

    // Preserve Virtuoso centering and measurement invariants
    expect(lastVirtuosoProps?.style?.scrollbarGutter).toBe('stable both-edges');
    expect(lastVirtuosoProps?.components?.Scroller).toBeUndefined();
    expect(lastVirtuosoProps?.components?.List).toBeUndefined();

    // 1. Header wrapper
    const headerOuter = container.querySelector('[data-testid="virtuoso-header"] > div');
    expect(headerOuter).not.toBeNull();
    expect(headerOuter).toHaveClass('w-full', 'px-4');
    const headerInner = headerOuter?.firstElementChild;
    expect(headerInner).toHaveClass('mx-auto', 'w-full', 'max-w-3xl');

    // 2. Message row wrapper (matches SimpleChatInput px-4 + max-w-3xl)
    const rowInner = container.querySelector('[data-message-id="m1"]');
    expect(rowInner).not.toBeNull();
    expect(rowInner).toHaveClass('mx-auto', 'w-full', 'max-w-3xl', 'flow-root');
    const rowOuter = rowInner?.parentElement;
    expect(rowOuter).toHaveClass('w-full', 'px-4');

    // 3. Footer wrapper
    const footerOuter = container.querySelector('[data-testid="virtuoso-footer"] > div');
    expect(footerOuter).not.toBeNull();
    expect(footerOuter).toHaveClass('w-full', 'px-4');
    const footerInner = footerOuter?.firstElementChild;
    expect(footerInner).toHaveClass('mx-auto', 'w-full', 'max-w-3xl');
  });
});
