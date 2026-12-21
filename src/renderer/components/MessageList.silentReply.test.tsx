/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { Message as MessageType } from '@/types/chat';
import {
  isVisibleChatTimelineRow,
  projectVisibleChatTimelineRows,
} from '@/utils/chatTimelineRows';
import { useChatScrollModel } from '@/hooks/useChatScrollModel';
import Message from './Message';
import { estimateMessageRowHeight } from '@/utils/chatRowLayout';
import { StreamingMessageRow } from './MessageList';
import { createTabStreamingStore } from '@/context/tabStreamingStore';

vi.mock('@/context/ImagePreviewContext', () => ({ useImagePreview: () => ({ openPreview: vi.fn() }) }));
vi.mock('@/analytics', () => ({ track: vi.fn() }));

function makeAssistantMessage(
  id: string,
  content: MessageType['content'],
  extra: Partial<MessageType> = {},
): MessageType {
  return {
    id,
    role: 'assistant',
    content,
    timestamp: new Date('2026-12-13T04:00:00.000Z'),
    ...extra,
  };
}

describe('silent <NO_REPLY> sentinel hiding (timeline & streaming)', () => {
  it('hides pure <NO_REPLY> and NO_REPLY assistant messages in history / cold replay', () => {
    const userMsg: MessageType = {
      id: 'u-1',
      role: 'user',
      content: '正常提问',
      timestamp: new Date('2026-12-13T04:00:00.000Z'),
    };
    const silentString = makeAssistantMessage('a-silent-str', ' <NO_REPLY> ');
    const silentPlain = makeAssistantMessage('a-silent-plain', 'NO_REPLY\n');
    const silentBlocks = makeAssistantMessage('a-silent-blocks', [
      { type: 'thinking', thinking: 'internal receipt, stay silent' },
      { type: 'text', text: '<NO_REPLY>' },
    ]);
    const normalReply = makeAssistantMessage('a-normal', '任务已完成');

    expect(isVisibleChatTimelineRow(silentString)).toBe(false);
    expect(isVisibleChatTimelineRow(silentPlain)).toBe(false);
    expect(isVisibleChatTimelineRow(silentBlocks)).toBe(false);

    const projected = projectVisibleChatTimelineRows([
      userMsg,
      silentString,
      silentPlain,
      silentBlocks,
      normalReply,
    ]);
    expect(projected.map((m) => m.id)).toEqual(['u-1', 'a-normal']);
  });

  it('never hides messages that discuss <NO_REPLY>, user messages, or assistant turns with tools/attachments', () => {
    const userDiscussing: MessageType = {
      id: 'u-disc',
      role: 'user',
      content: '<NO_REPLY>',
      timestamp: new Date('2026-12-13T04:00:00.000Z'),
    };
    const assistantDiscussing = makeAssistantMessage('a-disc', '不要显示 <NO_REPLY>');
    const assistantQuoting = makeAssistantMessage('a-quote', '输出 `<NO_REPLY>` 即可');
    const assistantWithTool = makeAssistantMessage('a-tool', [
      {
        type: 'tool_use',
        tool: { id: 't-1', name: 'Read', input: {}, streamIndex: 0 },
      },
      { type: 'text', text: '<NO_REPLY>' },
    ]);
    const assistantWithAttachment = makeAssistantMessage('a-att', '<NO_REPLY>', {
      attachments: [
        {
          id: 'att-1',
          name: 'report.png',
          size: 128,
          mimeType: 'image/png',
        },
      ],
    });

    expect(isVisibleChatTimelineRow(userDiscussing)).toBe(true);
    expect(isVisibleChatTimelineRow(assistantDiscussing)).toBe(true);
    expect(isVisibleChatTimelineRow(assistantQuoting)).toBe(true);
    expect(isVisibleChatTimelineRow(assistantWithTool)).toBe(true);
    expect(isVisibleChatTimelineRow(assistantWithAttachment)).toBe(true);
  });

  it('suppresses streaming <NO_REPLY> prefix and full sentinel without flashing, then reveals if real text follows', () => {
    const store = createTabStreamingStore();
    const fallback = makeAssistantMessage('stream-1', '');
    store.setSnapshot(makeAssistantMessage('stream-1', '<NO_'));

    const { rerender } = render(
      <StreamingMessageRow
        sessionId="sess-1"
        fallbackMessage={fallback}
        streamingStore={store}
        historyCitationSources={new Map()}
        isLoading={true}
        canRewind={false}
        canFork={false}
        hasPendingExitPlanMode={false}
        exitPlanModeAnchorId={null}
        exitPlanModeSlot={null}
        initialUserCollapsed={false}
      />,
    );

    // Prefix of <NO_REPLY> while streaming -> suppressed
    expect(document.querySelector('[data-message-id="stream-1"]')).toBeNull();

    // Complete <NO_REPLY> while still loading -> suppressed
    store.setSnapshot(makeAssistantMessage('stream-1', '<NO_REPLY>'));
    rerender(
      <StreamingMessageRow
        sessionId="sess-1"
        fallbackMessage={fallback}
        streamingStore={store}
        historyCitationSources={new Map()}
        isLoading={true}
        canRewind={false}
        canFork={false}
        hasPendingExitPlanMode={false}
        exitPlanModeAnchorId={null}
        exitPlanModeSlot={null}
        initialUserCollapsed={false}
      />,
    );
    expect(document.querySelector('[data-message-id="stream-1"]')).toBeNull();

    // Once real prose follows, it is no longer a sentinel -> immediately visible
    store.setSnapshot(makeAssistantMessage('stream-1', '<NO_REPLY> 是静默协议标签'));
    rerender(
      <StreamingMessageRow
        sessionId="sess-1"
        fallbackMessage={fallback}
        streamingStore={store}
        historyCitationSources={new Map()}
        isLoading={true}
        canRewind={false}
        canFork={false}
        hasPendingExitPlanMode={false}
        exitPlanModeAnchorId={null}
        exitPlanModeSlot={null}
        initialUserCollapsed={false}
      />,
    );
    expect(document.querySelector('[data-message-id="stream-1"]')).toHaveTextContent('<NO_REPLY> 是静默协议标签');
  });

  const marker = { type: 'text' as const, text: '<NO_REPLY>' };
  const tool = (id: string) => ({ type: 'tool_use' as const, tool: { id, name: 'Read', input: {}, streamIndex: 0 } });

  it('folds multiple silent tool phases together', () => {
    const { container } = render(<Message message={makeAssistantMessage('multi', [
      tool('a'), marker, { type: 'thinking', thinking: 'dispatch' }, tool('b'), marker,
    ])} />);
    expect(container).not.toHaveTextContent('NO_REPLY');
    expect(screen.getByRole('button', { expanded: false })).toHaveTextContent('2');
  });

  it.each(['<NO_REPLY>', '<NO_'])('hides a repeated or live suffix %s', text => {
    const { container } = render(<Message isLoading={text === '<NO_'} message={makeAssistantMessage('multi', [
      marker, { type: 'text', text },
    ])} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('preserves the report and inline discussion after a silent phase', () => {
    const report = '真正汇报正文，为什么我还是可以看到很多 <NO_REPLY>';
    const { container } = render(<Message message={makeAssistantMessage('multi', [
      tool('a'), marker, tool('b'), { type: 'text', text: report },
    ])} />);
    expect(container).toHaveTextContent(report);
    expect(container.textContent?.match(/NO_REPLY/g)).toHaveLength(1);
  });

  function withTool(text: string) {
    return makeAssistantMessage('tool-turn', [
      { type: 'thinking', thinking: 'dispatch', isComplete: true },
      { type: 'tool_use', tool: { id: 't1', name: 'Read', input: { file_path: '/tmp/report.md' }, streamIndex: 0, result: 'done' } },
      { type: 'text', text: text.slice(0, 2), isComplete: true },
      { type: 'text', text: text.slice(2) },
    ]);
  }

  it('folds silent work, preserving real process rows without reply actions', () => {
    const { container } = render(<Message message={withTool(' <NO_REPLY> ')} />);
    expect(container).not.toHaveTextContent('NO_REPLY');
    expect(container.querySelector('[class~="group/actions"]')).toBeNull();
    expect(container.querySelector('[data-process-status-dot]')).toBeNull();
    const toggle = screen.getByRole('button', { expanded: false });
    fireEvent.click(toggle);
    expect(container.querySelectorAll('[data-process-status-dot]')).toHaveLength(2);
    fireEvent.click(screen.getByText('Read'));
    expect(container).toHaveTextContent('report.md');
    fireEvent.click(toggle);
    expect(container.querySelector('[data-process-status-dot]')).toBeNull();
  });

  it('suppresses each streamed tool suffix and restores real discussion', () => {
    const store = createTabStreamingStore();
    const row = () => <StreamingMessageRow sessionId="sess" fallbackMessage={withTool('')}
      streamingStore={store} historyCitationSources={new Map()} isLoading canRewind={false}
      canFork={false} hasPendingExitPlanMode={false} exitPlanModeAnchorId={null}
      exitPlanModeSlot={null} initialUserCollapsed={false} />;
    const { container, rerender } = render(row());
    for (const token of ['<NO_REPLY>', 'NO_REPLY']) {
      for (let i = 1; i <= token.length; i++) {
        store.setSnapshot(withTool(token.slice(0, i)));
        rerender(row());
        expect(container.querySelector('.ai-message-content')).toBeNull();
      }
    }
    store.setSnapshot(withTool('NO_REPLY is a control token'));
    rerender(row());
    expect(container).toHaveTextContent('is a control token');
  });

  it('keeps the artifact and counts local and provider operations in one collapsed row', () => {
    const { container } = render(<Message message={makeAssistantMessage('mixed', [
      { type: 'server_tool_use', tool: { id: 'web', name: 'web_search', input: {}, streamIndex: 0 } },
      { type: 'text', text: 'NO_' },
      { type: 'tool_use', tool: { id: 'read', name: 'Read', input: {}, streamIndex: 1 } },
      { type: 'text', text: 'REPLY' },
    ], { attachments: [{ id: 'a', name: 'receipt.pdf', size: 12, mimeType: 'application/pdf' }] })} />);
    expect(screen.getByRole('button', { expanded: false })).toHaveTextContent('2');
    expect(container).toHaveTextContent('receipt.pdf');
    expect(container).not.toHaveTextContent('REPLY');
  });

  it('keeps attachments without sentinel prose or actions', () => {
    const { container } = render(<Message message={makeAssistantMessage('a', 'NO_REPLY', {
      attachments: [{ id: 'a', name: 'report.pdf', size: 12, mimeType: 'application/pdf' }],
    })} />);
    expect(container).toHaveTextContent('report.pdf');
    expect(container).not.toHaveTextContent('NO_REPLY');
    expect(container.querySelector('[class~="group/actions"]')).toBeNull();
  });

  it('removes silent streaming placeholders and restores the row when a prefix diverges', () => {
    const store = createTabStreamingStore();
    const historyMessages = [makeAssistantMessage('old', [
      { type: 'thinking', thinking: 'internal' }, { type: 'text', text: 'NO_REPLY' },
    ])];
    const { result } = renderHook(() => useChatScrollModel({
      historyMessages, streamingMessageId: 'live', streamingStore: store,
    }));
    act(() => store.setSnapshot(makeAssistantMessage('live', '<N')));
    expect(result.current.data).toHaveLength(0);
    expect(result.current.heightEstimateSeed).toHaveLength(0);
    act(() => store.setSnapshot(makeAssistantMessage('live', 'Normal answer')));
    expect(result.current.data.map(row => row.id)).toEqual(['live']);
  });

  it('hides thinking-only replies and keeps user text and completed partial matches', () => {
    const { container, rerender } = render(<Message message={makeAssistantMessage('a', [
      { type: 'thinking', thinking: 'internal' }, { type: 'text', text: 'NO_REPLY' },
    ])} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<Message message={makeAssistantMessage('u', 'NO_REPLY', { role: 'user' })} />);
    expect(container).toHaveTextContent('NO_REPLY');
    rerender(<Message message={makeAssistantMessage('a', 'NO')} />);
    expect(container).toHaveTextContent('NO');
  });

  it('distinguishes folded height from ordinary tool replies with the same text length', () => {
    const folded = estimateMessageRowHeight(withTool('NO_REPLY'), 800);
    const normal = estimateMessageRowHeight(withTool('finished'), 800);
    expect(folded.fingerprint).not.toEqual(normal.fingerprint);
    expect(folded.estimatedHeight).toBeLessThan(normal.estimatedHeight);
  });
});
