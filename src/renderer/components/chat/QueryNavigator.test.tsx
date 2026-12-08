import { useState } from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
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
  beforeEach(async () => {
    vi.stubGlobal('IntersectionObserver', IntersectionObserverMock);
    vi.stubGlobal('MutationObserver', MutationObserverMock);
    await i18n.changeLanguage('zh-CN');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('caps compact resting ticks and bounds mounted rows while scrolling through 5000 questions', () => {
    const navigate = vi.fn();
    const { container } = render(<QueryNavigator
      messages={Array.from({ length: 5000 }, (_, index) => userMessage(String(index), 'Question ' + index))}
      scrollContainerRef={{ current: document.createElement('div') }}
      pauseAutoScroll={vi.fn()} onNavigateToQuery={navigate} />);

    // Resting state shows a bounded compact micro-tick cluster (<= 16 ticks, 0 mounted buttons).
    expect(container.querySelectorAll('[data-compact-tick]').length).toBe(16);
    expect(container.querySelectorAll('button').length).toBe(0);

    const rail = container.querySelector<HTMLElement>('[data-query-navigator-rail]')!;
    fireEvent.mouseEnter(rail);
    const list = container.querySelector<HTMLElement>('.overflow-y-auto')!;
    fireEvent.scroll(list, { target: { scrollTop: 32000 } });
    expect(container.querySelectorAll('button[data-query-index]').length).toBeLessThan(40);
    const target = Array.from(container.querySelectorAll('button[data-query-index]')).find(
      row => row.querySelector('[data-query-brief]')?.textContent === 'Question 1000',
    );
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

    fireEvent.mouseEnter(container.querySelector<HTMLElement>('[data-query-navigator-rail]')!);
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

    fireEvent.mouseEnter(container.querySelector<HTMLElement>('[data-query-navigator-rail]')!);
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

    fireEvent.mouseEnter(container.querySelector<HTMLElement>('[data-query-navigator-rail]')!);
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

    fireEvent.mouseEnter(container.querySelector<HTMLElement>('[data-query-navigator-rail]')!);
    expect(container).toHaveTextContent('Visible follow-up');
    expect(container).not.toHaveTextContent('hidden schedule state');
  });

  it('unfolds a single-layer white outline card with compact aligned single-line rows, jump buttons, and no secondary preview popover', () => {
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
    // Collapsed by default: compact ticks only, no outline card.
    expect(container.querySelector('[data-query-compact-ticks]')).not.toBeNull();
    expect(container.querySelector('[data-query-outline-card]')).toBeNull();

    // Hover rail -> single-layer white outline card unfolds with compact aligned single-line rows.
    fireEvent.mouseEnter(rail);
    const card = container.querySelector('[data-query-outline-card]');
    expect(card).not.toBeNull();
    expect(card).toHaveTextContent('对话目录');
    expect(card).toHaveTextContent('3 / 3');
    // No secondary floating preview card.
    expect(container.querySelector('[data-query-preview-card]')).toBeNull();

    const buttons = container.querySelectorAll<HTMLButtonElement>('button[data-query-index]');
    expect(buttons).toHaveLength(3);
    expect(buttons[0]).toHaveClass('items-center', 'gap-1.5');
    expect(buttons[0].style.height).toBe('30px');
    expect(buttons[1].style.top).toBe('32px');
    const firstNumber = buttons[0].querySelector('[data-query-number]');
    const firstBrief = buttons[0].querySelector('[data-query-brief]');
    expect(firstNumber).toHaveClass('text-right', 'text-xs', 'leading-[18px]');
    expect(firstNumber).not.toHaveClass('pt-0.5');
    expect(firstBrief).toHaveClass('truncate', 'text-xs', 'leading-[18px]');
    expect(buttons[1].querySelector('[data-query-brief]')?.textContent).toBe(
      '第二条提问：请对比 React 19 和 React 18 在 useSyncExternalStore 行为上的差异。 并列出常见的坑。',
    );
    expect(buttons[1]).toHaveAttribute(
      'title',
      '第二条提问：请对比 React 19 和 React 18 在 useSyncExternalStore 行为上的差异。 并列出常见的坑。',
    );

    // Clicking a row navigates via onNavigateToQuery.
    fireEvent.click(buttons[1]);
    expect(navigate).toHaveBeenCalledWith('u2');

    // Jump to top / jump to latest work directly.
    fireEvent.click(Array.from(container.querySelectorAll('button')).find(b => b.textContent === '↑ 回到顶部')!);
    expect(navigate).toHaveBeenCalledWith('u1');
    fireEvent.click(Array.from(container.querySelectorAll('button')).find(b => b.textContent === '↓ 跳到最新')!);
    expect(navigate).toHaveBeenCalledWith('u3');

    // Mouse leave collapses back to compact ticks.
    fireEvent.mouseLeave(rail);
    expect(container.querySelector('[data-query-outline-card]')).toBeNull();
    expect(container.querySelector('[data-query-compact-ticks]')).not.toBeNull();
  });

  it('caps the expanded list viewport to ~16 rows with scrolling while keeping resting ticks capped at 16', () => {
    const navigate = vi.fn();
    const messages = Array.from({ length: 30 }, (_, index) =>
      userMessage(`q-${index + 1}`, `Question ${index + 1}`),
    );

    const { container } = render(
      <QueryNavigator
        messages={messages}
        scrollContainerRef={{ current: document.createElement('div') }}
        pauseAutoScroll={vi.fn()}
        onNavigateToQuery={navigate}
      />,
    );

    // Resting state remains capped at 16 micro-ticks.
    expect(container.querySelectorAll('[data-compact-tick]')).toHaveLength(16);

    fireEvent.mouseEnter(container.querySelector<HTMLElement>('[data-query-navigator-rail]')!);
    const list = container.querySelector<HTMLElement>('[data-query-outline-list]')!;
    expect(list).toHaveClass('overflow-y-auto');
    // 16 rows * 32px stride - 2px gap + 8px vertical padding = 518px.
    expect(list.style.maxHeight).toBe('518px');

    // Scroll to bottom and click the 30th query.
    fireEvent.scroll(list, { target: { scrollTop: 600 } });
    const lastRow = container.querySelector<HTMLButtonElement>('button[data-query-index="29"]')!;
    expect(lastRow.querySelector('[data-query-brief]')?.textContent).toBe('Question 30');
    fireEvent.click(lastRow);
    expect(navigate).toHaveBeenCalledWith('q-30');
  });

  it('automatically loads all earlier history pages when expanded and navigates to loaded earlier queries', async () => {
    const navigate = vi.fn();
    const page1 = Array.from({ length: 10 }, (_, i) => userMessage(`u-${i + 1}`, `Early question ${i + 1}`));
    const page2 = Array.from({ length: 10 }, (_, i) => userMessage(`u-${i + 11}`, `Middle question ${i + 11}`));
    const page3 = Array.from({ length: 10 }, (_, i) => userMessage(`u-${i + 21}`, `Recent question ${i + 21}`));
    const loadOlderSpy = vi.fn();

    function PaginatedHarness() {
      const [pageIndex, setPageIndex] = useState(2);
      const loadedMessages =
        pageIndex === 2
          ? page3
          : pageIndex === 1
            ? [...page2, ...page3]
            : [...page1, ...page2, ...page3];
      const hasMoreBefore = pageIndex > 0;

      const handleLoadOlder = async () => {
        loadOlderSpy();
        await Promise.resolve();
        setPageIndex(prev => Math.max(0, prev - 1));
      };

      return (
        <QueryNavigator
          sessionId="session-long"
          messages={loadedMessages}
          scrollContainerRef={{ current: document.createElement('div') }}
          pauseAutoScroll={vi.fn()}
          onNavigateToQuery={navigate}
          hasMoreBefore={hasMoreBefore}
          onLoadOlder={hasMoreBefore ? handleLoadOlder : undefined}
        />
      );
    }

    const { container } = render(<PaginatedHarness />);

    // Collapsed by default: should not eagerly fetch older pages before expanding.
    expect(loadOlderSpy).not.toHaveBeenCalled();

    // Expanding the outline triggers sequential loading of all older pages.
    fireEvent.mouseEnter(container.querySelector<HTMLElement>('[data-query-navigator-rail]')!);

    await waitFor(() => {
      expect(container.querySelector('[data-query-outline-card]')).toHaveTextContent('30 / 30');
    });
    expect(loadOlderSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-query-loading-older]')).toBeNull();

    // Clicking an earlier query that was not initially loaded navigates directly to it.
    const earliestRow = container.querySelector<HTMLButtonElement>('button[data-query-index="0"]')!;
    expect(earliestRow.querySelector('[data-query-brief]')?.textContent).toBe('Early question 1');
    fireEvent.click(earliestRow);
    expect(navigate).toHaveBeenCalledWith('u-1');
  });

  it('defers jump-to-top until earlier pages finish loading and then navigates to the true first query', async () => {
    const navigate = vi.fn();
    let resolveOlderPage: (() => void) | null = null;
    const earlier = [userMessage('u-1', 'Very first question'), userMessage('u-2', 'Second question')];
    const recent = [userMessage('u-3', 'Third question'), userMessage('u-4', 'Fourth question'), userMessage('u-5', 'Fifth question')];

    function DeferredHarness() {
      const [messages, setMessages] = useState<Message[]>(recent);
      const [hasMoreBefore, setHasMoreBefore] = useState(true);

      const handleLoadOlder = () =>
        new Promise<void>(resolve => {
          resolveOlderPage = () => {
            setMessages([...earlier, ...recent]);
            setHasMoreBefore(false);
            resolve();
          };
        });

      return (
        <QueryNavigator
          sessionId="session-jump-top"
          messages={messages}
          scrollContainerRef={{ current: document.createElement('div') }}
          pauseAutoScroll={vi.fn()}
          onNavigateToQuery={navigate}
          hasMoreBefore={hasMoreBefore}
          onLoadOlder={hasMoreBefore ? handleLoadOlder : undefined}
        />
      );
    }

    const { container } = render(<DeferredHarness />);
    fireEvent.mouseEnter(container.querySelector<HTMLElement>('[data-query-navigator-rail]')!);

    // Loading indicator is visible while older page is in flight.
    expect(container.querySelector('[data-query-loading-older]')).not.toBeNull();

    // Click "↑ 回到顶部" before older page finishes: should wait instead of jumping to u-3.
    const jumpTopBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent === '↑ 回到顶部')!;
    fireEvent.click(jumpTopBtn);
    expect(navigate).not.toHaveBeenCalled();

    // Once the earliest page finishes loading, it automatically jumps to u-1.
    resolveOlderPage!();
    await waitFor(() => {
      expect(navigate).toHaveBeenCalledWith('u-1');
    });
  });

  it('stops automatic loading on failure and allows manual retry, and shows the rail when hasMoreBefore is true with <3 loaded queries', () => {
    const onLoadOlder = vi.fn();
    const { container } = render(
      <QueryNavigator
        sessionId="session-failed"
        messages={[userMessage('u-recent', 'Only visible recent query')]}
        scrollContainerRef={{ current: document.createElement('div') }}
        pauseAutoScroll={vi.fn()}
        hasMoreBefore={true}
        olderPageFailed={true}
        onLoadOlder={onLoadOlder}
      />,
    );

    // Rail renders even with 1 loaded query when earlier history exists.
    const rail = container.querySelector<HTMLElement>('[data-query-navigator-rail]');
    expect(rail).not.toBeNull();

    fireEvent.mouseEnter(rail!);
    expect(onLoadOlder).not.toHaveBeenCalled();

    const retryBtn = container.querySelector<HTMLButtonElement>('[data-query-retry-older]')!;
    expect(retryBtn).toHaveTextContent('加载失败，点击重试');
    fireEvent.click(retryBtn);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
  });
});
