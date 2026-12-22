import { useState } from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import QueryNavigator from './QueryNavigator';
import type { Message } from '../../types/chat';
import { SPACE_ISSUE_CONTEXT_TAG, buildFloatingBallContextReminder } from '../../../shared/systemReminder';
import { channelPrefix } from '../../../shared/__fixtures__/channelQuote';
import { buildQuotedMessageEnvelope } from '../../../shared/quotedMessage';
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

  it('includes send.request dispatch messages (with and without source_label) in the outline and navigates on click', () => {
    const navigate = vi.fn();
    const reqWithSource = [
      '<system-reminder>',
      '<agenteam-session-event version="1" type="send.request" source_label="前端体验助理">',
      '<payload>修复 QueryNavigator 左侧大纲条\n并补齐单测</payload>',
      '</agenteam-session-event>',
      '</system-reminder>',
    ].join('\n');
    const reqWithoutSource = [
      '<system-reminder>',
      '<agenteam-session-event version="1" type="send.request">',
      '<payload>核查附件预览逻辑</payload>',
      '</agenteam-session-event>',
      '</system-reminder>',
    ].join('\n');

    const { container } = render(
      <QueryNavigator
        messages={[
          userMessage('req-1', reqWithSource),
          userMessage('req-2', reqWithoutSource),
          userMessage('u-3', '手工确认消息'),
        ]}
        scrollContainerRef={{ current: document.createElement('div') }}
        pauseAutoScroll={vi.fn()}
        onNavigateToQuery={navigate}
      />,
    );

    const rail = container.querySelector<HTMLElement>('[data-query-navigator-rail]');
    expect(rail).not.toBeNull();
    fireEvent.mouseEnter(rail!);

    const rows = container.querySelectorAll<HTMLButtonElement>('button[data-query-index]');
    expect(rows).toHaveLength(3);
    expect(rows[0].querySelector('[data-query-brief]')?.textContent).toBe(
      '[前端体验助理] 修复 QueryNavigator 左侧大纲条 并补齐单测',
    );
    expect(rows[1].querySelector('[data-query-brief]')?.textContent).toBe('核查附件预览逻辑');
    expect(rows[2].querySelector('[data-query-brief]')?.textContent).toBe('手工确认消息');

    fireEvent.click(rows[0]);
    expect(navigate).toHaveBeenCalledWith('req-1');
  });

  it('keeps filtering send.result callbacks, pure hidden system-reminders, local-command-stdout, and task notifications', () => {
    const sendResult = [
      '<system-reminder>',
      '<agenteam-session-event version="1" type="send.result" source_label="执行员工">',
      '<payload>任务已完成</payload>',
      '</agenteam-session-event>',
      '</system-reminder>',
    ].join('\n');
    const hiddenReminder = '<system-reminder><HEARTBEAT>ping</HEARTBEAT></system-reminder>';
    const localCmd = '<local-command-stdout>Cost: $0.01</local-command-stdout>';
    const bgTaskNotif = '<task-notification>{"taskId":"bg-1","status":"completed"}</task-notification>';

    const { container } = render(
      <QueryNavigator
        messages={[
          userMessage('u-1', '真实问题 1'),
          userMessage('res-1', sendResult),
          userMessage('hid-1', hiddenReminder),
          userMessage('cmd-1', localCmd),
          userMessage('bg-1', bgTaskNotif),
          userMessage('u-2', '真实问题 2'),
          userMessage('u-3', '真实问题 3'),
        ]}
        scrollContainerRef={{ current: document.createElement('div') }}
        pauseAutoScroll={vi.fn()}
      />,
    );

    fireEvent.mouseEnter(container.querySelector<HTMLElement>('[data-query-navigator-rail]')!);
    const rows = container.querySelectorAll<HTMLButtonElement>('button[data-query-index]');
    expect(rows).toHaveLength(3);
    expect(rows[0].querySelector('[data-query-brief]')?.textContent).toBe('真实问题 1');
    expect(rows[1].querySelector('[data-query-brief]')?.textContent).toBe('真实问题 2');
    expect(rows[2].querySelector('[data-query-brief]')?.textContent).toBe('真实问题 3');
    expect(container).not.toHaveTextContent('任务已完成');
    expect(container).not.toHaveTextContent('Cost: $0.01');
  });

  it('includes attachment-only user messages in the outline with compact attachment previews', () => {
    const navigate = vi.fn();
    const singleAttachmentMsg: Message = {
      id: 'att-1',
      role: 'user',
      content: '',
      timestamp: new Date('2026-05-26T00:00:00Z'),
      attachments: [{ id: 'a1', name: '设计稿.png', mimeType: 'image/png', size: 1024 }],
    };
    const multiAttachmentMsg: Message = {
      id: 'att-2',
      role: 'user',
      content: '   ',
      timestamp: new Date('2026-05-26T00:01:00Z'),
      attachments: [
        { id: 'a2', name: 'report.pdf', mimeType: 'application/pdf', size: 2048 },
        { id: 'a3', name: 'data.csv', mimeType: 'text/csv', size: 512 },
        { id: 'a4', name: 'notes.md', mimeType: 'text/markdown', size: 256 },
      ],
    };

    const { container } = render(
      <QueryNavigator
        messages={[singleAttachmentMsg, multiAttachmentMsg, userMessage('u-3', '请分析附件')]}
        scrollContainerRef={{ current: document.createElement('div') }}
        pauseAutoScroll={vi.fn()}
        onNavigateToQuery={navigate}
      />,
    );

    const rail = container.querySelector<HTMLElement>('[data-query-navigator-rail]');
    expect(rail).not.toBeNull();
    fireEvent.mouseEnter(rail!);

    const rows = container.querySelectorAll<HTMLButtonElement>('button[data-query-index]');
    expect(rows).toHaveLength(3);
    expect(rows[0].querySelector('[data-query-brief]')?.textContent).toBe('设计稿.png');
    expect(rows[1].querySelector('[data-query-brief]')?.textContent).toBe('report.pdf (+2)');
    expect(rows[2].querySelector('[data-query-brief]')?.textContent).toBe('请分析附件');

    fireEvent.click(rows[0]);
    expect(navigate).toHaveBeenCalledWith('att-1');
  });

  it('keeps the rail visible when queries.length === 0 and hasMoreBefore === true, stays null-safe on expand/clicks, and populates after loading older pages', async () => {
    const navigate = vi.fn();
    const loadOlderSpy = vi.fn();
    const sendResultOnly = [
      '<system-reminder>',
      '<agenteam-session-event version="1" type="send.result" source_label="员工">',
      '<payload>回调结果</payload>',
      '</agenteam-session-event>',
      '</system-reminder>',
    ].join('\n');

    function ZeroVisibleHarness() {
      const [messages, setMessages] = useState<Message[]>([
        userMessage('res-1', sendResultOnly),
        userMessage('res-2', sendResultOnly),
      ]);
      const [hasMoreBefore, setHasMoreBefore] = useState(true);

      const handleLoadOlder = async () => {
        loadOlderSpy();
        await Promise.resolve();
        setMessages(prev => [
          userMessage('old-1', '更早历史提问 1'),
          userMessage('old-2', '更早历史提问 2'),
          userMessage('old-3', '更早历史提问 3'),
          ...prev,
        ]);
        setHasMoreBefore(false);
      };

      return (
        <QueryNavigator
          sessionId="session-zero-visible"
          messages={messages}
          scrollContainerRef={{ current: document.createElement('div') }}
          pauseAutoScroll={vi.fn()}
          onNavigateToQuery={navigate}
          hasMoreBefore={hasMoreBefore}
          onLoadOlder={hasMoreBefore ? handleLoadOlder : undefined}
        />
      );
    }

    const { container } = render(<ZeroVisibleHarness />);

    // Resting state shows at least 1 micro-tick instead of vanishing.
    const rail = container.querySelector<HTMLElement>('[data-query-navigator-rail]');
    expect(rail).not.toBeNull();
    expect(container.querySelectorAll('[data-compact-tick]').length).toBeGreaterThanOrEqual(1);

    // Expanding while queries.length === 0 must not crash, must not show "0 / 0" or "1 / 0",
    // and clicking footer buttons while empty must stay null-safe.
    fireEvent.mouseEnter(rail!);
    const card = container.querySelector('[data-query-outline-card]');
    expect(card).not.toBeNull();
    expect(card).not.toHaveTextContent('0 / 0');
    expect(card).not.toHaveTextContent('1 / 0');

    const jumpTopBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent === '↑ 回到顶部');
    const jumpLatestBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent === '↓ 跳到最新');
    if (jumpTopBtn) fireEvent.click(jumpTopBtn);
    if (jumpLatestBtn) fireEvent.click(jumpLatestBtn);

    await waitFor(() => {
      expect(loadOlderSpy).toHaveBeenCalledTimes(1);
      expect(container.querySelectorAll('button[data-query-index]')).toHaveLength(3);
    });

    const firstLoaded = container.querySelector<HTMLButtonElement>('button[data-query-index="0"]')!;
    expect(firstLoaded.querySelector('[data-query-brief]')?.textContent).toBe('更早历史提问 1');
    fireEvent.click(firstLoaded);
    expect(navigate).toHaveBeenCalledWith('old-1');
  });

  it('stays hidden when queries.length === 0 and hasMoreBefore === false', () => {
    const sendResultOnly = [
      '<system-reminder>',
      '<agenteam-session-event version="1" type="send.result" source_label="员工">',
      '<payload>回调结果</payload>',
      '</agenteam-session-event>',
      '</system-reminder>',
    ].join('\n');

    const { container } = render(
      <QueryNavigator
        messages={[userMessage('res-1', sendResultOnly)]}
        scrollContainerRef={{ current: document.createElement('div') }}
        pauseAutoScroll={vi.fn()}
        hasMoreBefore={false}
      />,
    );

    expect(container.firstElementChild).toBeNull();
  });

  it('B1: preserves whitespace-only attachment names via id/fallback and keeps accurate (+N) counts', () => {
    const navigate = vi.fn();
    const blankNameOnly: Message = {
      id: 'att-blank-only',
      role: 'user',
      content: '',
      timestamp: new Date('2026-05-26T00:00:00Z'),
      attachments: [{ id: 'att-fallback-id', name: '   ', mimeType: 'application/octet-stream', size: 10 }],
    };
    const mixedWithBlank: Message = {
      id: 'att-mixed-blank',
      role: 'user',
      content: '',
      timestamp: new Date('2026-05-26T00:01:00Z'),
      attachments: [
        { id: 'a1', name: 'report.pdf', mimeType: 'application/pdf', size: 100 },
        { id: 'a2', name: '   ', mimeType: 'text/plain', size: 20 },
      ],
    };
    const emptyNameAndId: Message = {
      id: 'att-both-empty',
      role: 'user',
      content: '',
      timestamp: new Date('2026-05-26T00:02:00Z'),
      attachments: [{ id: '  ', name: '  ', mimeType: 'application/octet-stream', size: 5 }],
    };

    const { container } = render(
      <QueryNavigator
        messages={[blankNameOnly, mixedWithBlank, emptyNameAndId]}
        scrollContainerRef={{ current: document.createElement('div') }}
        pauseAutoScroll={vi.fn()}
        onNavigateToQuery={navigate}
      />,
    );

    const rail = container.querySelector<HTMLElement>('[data-query-navigator-rail]');
    expect(rail).not.toBeNull();
    fireEvent.mouseEnter(rail!);

    const rows = container.querySelectorAll<HTMLButtonElement>('button[data-query-index]');
    expect(rows).toHaveLength(3);
    expect(rows[0].querySelector('[data-query-brief]')?.textContent).toBe('att-fallback-id');
    expect(rows[1].querySelector('[data-query-brief]')?.textContent).toBe('report.pdf (+1)');
    expect(rows[2].querySelector('[data-query-brief]')?.textContent).toBeTruthy();
  });

  it('B2: filters send.request payloads containing task-notification or local-command-stdout and prefixed local-command-stdout', () => {
    const sendReqTaskNotif = [
      '<system-reminder>',
      '<agenteam-session-event version="1" type="send.request" source_label="助理">',
      '<payload><task-notification>{"taskId":"bg-2","status":"completed"}</task-notification></payload>',
      '</agenteam-session-event>',
      '</system-reminder>',
    ].join('\n');
    const sendReqLocalCmd = [
      '<system-reminder>',
      '<agenteam-session-event version="1" type="send.request" source_label="助理">',
      '<payload><local-command-stdout>Cost: $0.02</local-command-stdout></payload>',
      '</agenteam-session-event>',
      '</system-reminder>',
    ].join('\n');
    const prefixedLocalCmd = 'prefix text <local-command-stdout>Context usage</local-command-stdout>';

    const { container } = render(
      <QueryNavigator
        messages={[
          userMessage('u-1', '有效提问 1'),
          userMessage('ghost-1', sendReqTaskNotif),
          userMessage('ghost-2', sendReqLocalCmd),
          userMessage('ghost-3', prefixedLocalCmd),
          userMessage('u-2', '有效提问 2'),
          userMessage('u-3', '有效提问 3'),
        ]}
        scrollContainerRef={{ current: document.createElement('div') }}
        pauseAutoScroll={vi.fn()}
      />,
    );

    fireEvent.mouseEnter(container.querySelector<HTMLElement>('[data-query-navigator-rail]')!);
    const rows = container.querySelectorAll<HTMLButtonElement>('button[data-query-index]');
    expect(rows).toHaveLength(3);
    expect(rows[0].querySelector('[data-query-brief]')?.textContent).toBe('有效提问 1');
    expect(rows[1].querySelector('[data-query-brief]')?.textContent).toBe('有效提问 2');
    expect(rows[2].querySelector('[data-query-brief]')?.textContent).toBe('有效提问 3');
  });

  it('shows only the desktop reply in the channel outline', () => {
    const raw = channelPrefix() + buildQuotedMessageEnvelope(
      { messageId: 'm', role: 'assistant', preview: 'earlier' }, 'reply',
    );
    const { container } = render(<QueryNavigator
      messages={[userMessage('a', raw), userMessage('b', 'next'), userMessage('c', 'last')]}
      scrollContainerRef={{ current: document.createElement('div') }}
      pauseAutoScroll={vi.fn()}
      onNavigateToQuery={vi.fn()}
    />);
    fireEvent.mouseEnter(container.querySelector('[data-query-navigator-rail]')!);
    expect(container.querySelector('[data-query-brief]')?.textContent).toBe('reply');
  });

  it('B3: includes quote-only user bubbles produced by buildQuotedMessageEnvelope(quote, "")', () => {
    const navigate = vi.fn();
    const quoteOnly = buildQuotedMessageEnvelope(
      {
        messageId: 'm-prev',
        role: 'assistant',
        author: '架构师',
        preview: '这是被引用的关键结论\n第二行补充',
      },
      '',
    );
    const quoteImageOnly = buildQuotedMessageEnvelope(
      {
        messageId: 'm-img',
        role: 'user',
        preview: '',
        hasImage: true,
      },
      '',
    );

    const { container } = render(
      <QueryNavigator
        messages={[
          userMessage('q-only-1', quoteOnly),
          userMessage('q-only-2', quoteImageOnly),
          userMessage('u-3', '普通后续提问'),
        ]}
        scrollContainerRef={{ current: document.createElement('div') }}
        pauseAutoScroll={vi.fn()}
        onNavigateToQuery={navigate}
      />,
    );

    const rail = container.querySelector<HTMLElement>('[data-query-navigator-rail]');
    expect(rail).not.toBeNull();
    fireEvent.mouseEnter(rail!);

    const rows = container.querySelectorAll<HTMLButtonElement>('button[data-query-index]');
    expect(rows).toHaveLength(3);
    expect(rows[0].querySelector('[data-query-brief]')?.textContent).toBe(
      '这是被引用的关键结论 第二行补充',
    );
    expect(rows[1].querySelector('[data-query-brief]')?.textContent).toBeTruthy();

    fireEvent.click(rows[0]);
    expect(navigate).toHaveBeenCalledWith('q-only-1');
  });
});
