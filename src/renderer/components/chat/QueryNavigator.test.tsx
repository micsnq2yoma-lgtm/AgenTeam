import { fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import QueryNavigator from './QueryNavigator';
import type { Message } from '../../types/chat';
import { SPACE_ISSUE_CONTEXT_TAG, buildFloatingBallContextReminder } from '../../../shared/systemReminder';
import { projectVisibleChatTimelineRows } from '@/utils/chatTimelineRows';

class IntersectionObserverMock {
  observe() {}
  disconnect() {}
}

class MutationObserverMock {
  observe() {}
  disconnect() {}
}

function userMessage(id: string, content: string): Message {
  return {
    id,
    role: 'user',
    content,
    timestamp: new Date('2026-05-26T00:00:00Z'),
  };
}

describe('QueryNavigator', () => {
  beforeEach(() => {
    vi.stubGlobal('IntersectionObserver', IntersectionObserverMock);
    vi.stubGlobal('MutationObserver', MutationObserverMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('bounds the number of mounted controls while scrolling through 5000 questions', () => {
    const navigate = vi.fn();
    const { container } = render(<QueryNavigator
      messages={Array.from({ length: 5000 }, (_, index) => userMessage(String(index), 'Question ' + index))}
      scrollContainerRef={{ current: document.createElement('div') }}
      pauseAutoScroll={vi.fn()} onNavigateToQuery={navigate} />);
    expect(container.querySelectorAll('button').length).toBeLessThan(40);
    const rail = container.querySelector<HTMLElement>('[data-query-navigator-rail]')!;
    const list = container.querySelector<HTMLElement>('.overflow-y-auto')!;
    fireEvent.mouseEnter(rail);
    fireEvent.scroll(list, { target: { scrollTop: 34000 } });
    expect(container.querySelectorAll('button').length).toBeLessThan(40);
    const target = Array.from(container.querySelectorAll('button')).find(row => row.textContent === 'Question 1000');
    fireEvent.click(target!);
    expect(navigate).toHaveBeenCalledWith('1000');
  });

  it('anchors the tick rail to the left edge and hides via container query when the chat panel is narrow', () => {
    const scrollContainerRef = { current: document.createElement('div') };

    const { container } = render(
      <QueryNavigator
        messages={[
          userMessage('u1', 'First question'),
          userMessage('u2', 'Second question'),
          userMessage('u3', 'Third question'),
        ]}
        scrollContainerRef={scrollContainerRef}
        pauseAutoScroll={vi.fn()}
      />,
    );

    expect(container.firstElementChild).toHaveClass('left-4', 'hidden', '@[54rem]/chat-content:flex');
    expect(container.firstElementChild).not.toHaveClass('right-4');
    expect(container.firstElementChild).not.toHaveClass('md:flex');
  });

  it('does not count task notifications toward the navigator threshold', () => {
    const scrollContainerRef = { current: document.createElement('div') };

    const { container } = render(
      <QueryNavigator
        messages={projectVisibleChatTimelineRows([
          userMessage('u1', 'First question'),
          userMessage(
            'task-notification-bg-1',
            '<task-notification>{"taskId":"bg-1","status":"completed"}</task-notification>',
          ),
          userMessage('u2', 'Second question'),
        ])}
        scrollContainerRef={scrollContainerRef}
        pauseAutoScroll={vi.fn()}
      />,
    );

    expect(container.firstElementChild).toBeNull();
  });

  it('hides task notifications when real user queries are present', () => {
    const scrollContainerRef = { current: document.createElement('div') };

    const { container } = render(
      <QueryNavigator
        messages={projectVisibleChatTimelineRows([
          userMessage('u1', 'First question'),
          userMessage(
            'task-notification-bg-1',
            '<task-notification>{"taskId":"bg-1","status":"completed"}</task-notification>',
          ),
          userMessage('u2', 'Second question'),
          userMessage('u3', 'Third question'),
        ])}
        scrollContainerRef={scrollContainerRef}
        pauseAutoScroll={vi.fn()}
      />,
    );

    expect(container).toHaveTextContent('First question');
    expect(container).toHaveTextContent('Second question');
    expect(container).toHaveTextContent('Third question');
    expect(container).not.toHaveTextContent('task-notification');
    expect(container).not.toHaveTextContent('bg-1');
  });

  it('uses the visible user query after a floating-ball context reminder', () => {
    const scrollContainerRef = { current: document.createElement('div') };
    const mixed = `${buildFloatingBallContextReminder({
      appName: 'Safari',
      selectedText: 'selected text',
    })}\n\nExplain this`;

    const { container } = render(
      <QueryNavigator
        messages={[
          userMessage('u1', 'First question'),
          userMessage('u2', mixed),
          userMessage('u3', 'Third question'),
        ]}
        scrollContainerRef={scrollContainerRef}
        pauseAutoScroll={vi.fn()}
      />,
    );

    expect(container).toHaveTextContent('First question');
    expect(container).toHaveTextContent('Explain this');
    expect(container).toHaveTextContent('Third question');
    expect(container).not.toHaveTextContent('FLOATING_BALL_CONTEXT');
    expect(container).not.toHaveTextContent('selected text');
  });

  it('uses the visible Space issue status after a hidden delivery reminder', () => {
    const scrollContainerRef = { current: document.createElement('div') };
    const visible = 'AgenTeam Space 已投递一个 Issue 通知，Registered Agent 开始处理。';
    const mixed = [
      '<system-reminder>',
      `<${SPACE_ISSUE_CONTEXT_TAG}>`,
      '<issue-instruction>hidden issue instructions</issue-instruction>',
      `</${SPACE_ISSUE_CONTEXT_TAG}>`,
      '</system-reminder>',
      visible,
    ].join('\n');

    const { container } = render(
      <QueryNavigator
        messages={[
          userMessage('u1', 'First question'),
          userMessage('u2', mixed),
          userMessage('u3', 'Third question'),
        ]}
        scrollContainerRef={scrollContainerRef}
        pauseAutoScroll={vi.fn()}
      />,
    );

    expect(container).toHaveTextContent('First question');
    expect(container).toHaveTextContent(visible);
    expect(container).toHaveTextContent('Third question');
    expect(container).not.toHaveTextContent('hidden issue instructions');
  });

  it('navigates a visible turn even when its hidden reminder is maintenance-shaped', () => {
    const scrollContainerRef = { current: document.createElement('div') };
    const mixed = '<system-reminder><HEARTBEAT>hidden schedule state</HEARTBEAT></system-reminder>Visible follow-up';

    const { container } = render(
      <QueryNavigator
        messages={[
          userMessage('u1', 'First question'),
          userMessage('u2', mixed),
          userMessage('u3', 'Third question'),
        ]}
        scrollContainerRef={scrollContainerRef}
        pauseAutoScroll={vi.fn()}
      />,
    );

    expect(container).toHaveTextContent('Visible follow-up');
    expect(container).not.toHaveTextContent('hidden schedule state');
  });

  it('shows a floating multi-line preview card for the pointed item and switches smoothly between items', () => {
    const navigate = vi.fn();
    const q1 = '第一条提问：请帮我分析这份架构文档里的三个关键问题，并给出具体的修改建议。';
    const q2 = '第二条提问：请对比 React 19 和 React 18 在 useSyncExternalStore 行为上的差异。\n\n并列出常见的坑。';
    const q3 = '第三条提问：帮我总结今天的改动。';

    const { container } = render(
      <QueryNavigator
        messages={[userMessage('u1', q1), userMessage('u2', q2), userMessage('u3', q3)]}
        scrollContainerRef={{ current: document.createElement('div') }}
        pauseAutoScroll={vi.fn()}
        onNavigateToQuery={navigate}
      />,
    );

    const rail = container.querySelector<HTMLElement>('[data-query-navigator-rail]')!;
    // Collapsed by default: no floating preview card.
    expect(container.querySelector('[data-query-preview-card]')).toBeNull();

    // Hover rail and point at first item -> preview card displays first item's full text.
    fireEvent.mouseEnter(rail);
    const buttons = container.querySelectorAll<HTMLButtonElement>('button[data-query-index]');
    expect(buttons).toHaveLength(3);
    fireEvent.mouseEnter(buttons[0]);

    const card1 = container.querySelector('[data-query-preview-card]');
    expect(card1).not.toBeNull();
    expect(card1).toHaveAttribute('data-query-preview-id', 'u1');
    expect(card1).toHaveTextContent(q1);
    // Non-pointed rows only render single-line truncated brief spans.
    expect(buttons[1].querySelector('[data-query-brief]')).toHaveClass('truncate');

    // Slide pointer to second item -> preview card switches to normalized second item text.
    fireEvent.mouseEnter(buttons[1]);
    const card2 = container.querySelector('[data-query-preview-card]');
    expect(card2).toHaveAttribute('data-query-preview-id', 'u2');
    expect(card2?.textContent).toContain('第二条提问：请对比 React 19');
    expect(card2?.textContent).toContain('并列出常见的坑。');
    expect(card2?.textContent).not.toContain('\n\n');

    // Clicking a row navigates via onNavigateToQuery.
    fireEvent.click(buttons[1]);
    expect(navigate).toHaveBeenCalledWith('u2');

    // Mouse leave collapses rail and hides preview card.
    fireEvent.mouseLeave(rail);
    expect(container.querySelector('[data-query-preview-card]')).toBeNull();

    // Keyboard focus on a row also shows the preview card while expanded.
    fireEvent.mouseEnter(rail);
    fireEvent.focus(buttons[2]);
    const card3 = container.querySelector('[data-query-preview-card]');
    expect(card3).toHaveAttribute('data-query-preview-id', 'u3');
    expect(card3).toHaveTextContent(q3);
  });
});
