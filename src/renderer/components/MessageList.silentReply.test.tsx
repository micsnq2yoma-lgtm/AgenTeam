/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { Message as MessageType } from '@/types/chat';
import {
  isVisibleChatTimelineRow,
  shiftFirstItemIndexForVisiblePrepend,
  projectVisibleChatTimelineRows,
} from '@/utils/chatTimelineRows';
import { useChatScrollModel } from '@/hooks/useChatScrollModel';
import { copyPlainText } from '@/utils/clipboard';
import { i18n } from '@/i18n';
import { ChatRowLayoutProvider } from '@/context/ChatRowLayoutContext';
import Message from './Message';
import { readFileSync } from 'node:fs';
import { estimateMessageRowHeight } from '@/utils/chatRowLayout';
import { StreamingMessageRow } from './MessageList';
import { createTabStreamingStore } from '@/context/tabStreamingStore';

vi.mock('@/context/ImagePreviewContext', () => ({ useImagePreview: () => ({ openPreview: vi.fn() }) }));
vi.mock('@/utils/clipboard', () => ({ copyPlainText: vi.fn() }));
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
  it.each(['<NO_REPLY>', 'NO_REPLY', '<NO_'])('hides appended %s in the same block', suffix => {
    const message = makeAssistantMessage('tail', [{ type: 'text', text: 'report body\n\n' + suffix }]);
    const { container } = render(<Message message={message} isLoading={suffix === '<NO_'} />);
    expect(container.textContent).toContain('report body');
    expect(container.textContent).not.toContain(suffix);
  });

  it.each(['string', 'blocks'])('copies only the visible report from %s', async kind => {
    const text = 'report body\nNO_REPLY\n\n<NO_REPLY>';
    const message = makeAssistantMessage('copy', kind === 'string' ? text : [{ type: 'text', text }]);
    const { container } = render(<Message message={message} />);
    expect(container.textContent).not.toContain('NO_REPLY');
    vi.mocked(copyPlainText).mockClear();
    await act(async () => {
      fireEvent.click(container.querySelector('.group\\/actions button')!);
    });
    expect(copyPlainText).toHaveBeenCalledWith('report body');
  });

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

  const turn = (id: string) => ({ ...withTool('<NO_REPLY>'), id });
  const user = (content: string) => makeAssistantMessage('control', content, { role: 'user' });
  const hidden = user('<system-reminder><agenteam-session-event type="send.result">callback</agenteam-session-event></system-reminder>');

  const request = (id: string) => ({
    ...user('<system-reminder><agenteam-session-event type="send.request" source_label="研发"><payload>**请核对**\n清单。第二句</payload></agenteam-session-event></system-reminder>'),
    id,
  });

  it('keeps answered requests compact, accessible and separate from human bubbles', () => {
    const rows = projectVisibleChatTimelineRows([request('a'), makeAssistantMessage('b', '收到'), user('本人消息')]);
    expect(rows).toHaveLength(3);
    const { container } = render(<>{rows.map(message => <Message key={message.id} message={message} />)}</>);
    expect(container.querySelectorAll('.user-message-bubble')).toHaveLength(1);
    const button = screen.getByRole('button', { name: /跨会话/, expanded: false });
    expect(button).toHaveClass('cross-session-bar');
    const requestStyles = readFileSync('src/renderer/components/CrossSessionRequest.css', 'utf8');
    expect(requestStyles).toMatch(/\.cross-session-bar\s*\{[^}]*height: 30px/);
    expect(requestStyles).toMatch(/\.cs-excerpt, \.cs-label\s*\{[^}]*text-overflow: ellipsis;\s*white-space: nowrap/);
    expect(button).toHaveTextContent('请核对 清单。');
    expect(button).not.toHaveTextContent('第二句');
    fireEvent.click(button);
    expect(container.querySelector('.cross-session-card')).toHaveTextContent('**请核对** 清单。第二句');
    fireEvent.click(screen.getByRole('button', { name: /收起/, expanded: true }));
    expect(container.querySelector('.cross-session-card')).toBeNull();
  });

  it('groups only consecutive silent requests, retaining nested messages and prepend anchors', () => {
    const pair = [request('a'), turn('b')];
    expect(projectVisibleChatTimelineRows(pair)).toHaveLength(1);
    const next = [request('c'), makeAssistantMessage('d', [tool('one'), tool('two'), marker])];
    expect(shiftFirstItemIndexForVisiblePrepend(100, pair, next)).toBe(100);
    const rows = projectVisibleChatTimelineRows([...pair, ...next, user('正常消息'), turn('other')]);
    expect(rows).toHaveLength(3);
    const { container } = render(<Message message={rows[0]} />);
    const group = screen.getByRole('button', { expanded: false });
    expect(group).toHaveTextContent('静默处理 · 收到 2 条跨会话消息 · 3 项操作');
    fireEvent.click(group);
    const bars = container.querySelectorAll('.cross-session-bar');
    expect(bars).toHaveLength(2);
    fireEvent.click(bars[1]);
    expect(container.querySelector('.cross-session-card')).toHaveTextContent('第二句');
    expect(container).not.toHaveTextContent('NO_REPLY');
  });

  it('does not absorb a live reply or an ordinary silent run into a request', () => {
    const first = request('first');
    expect(projectVisibleChatTimelineRows([first], turn('live'))).toHaveLength(2);
    const rows = projectVisibleChatTimelineRows([first, turn('a'), user('正常'), turn('b'), turn('c')]);
    expect(rows).toHaveLength(3);
    const { container } = render(<Message message={rows[2]} />);
    expect(container).toHaveTextContent('静默处理 · 2 轮 · 2 项操作');
    expect(container.querySelector('.silent-merged-row')).toBeNull();
  });

  it('folds eight turns across hidden callbacks and keeps nested controls and layout events', async () => {
    const turns = Array.from({ length: 8 }, (_, i) => makeAssistantMessage(String(i), [
      tool(String(i)), tool(i + '-b'), ...(i ? [] : [tool('extra')]), marker,
    ]));
    const notice = { ...user('<task-notification>{"taskId":"bg","status":"completed"}</task-notification>'), id: 'task-notification-bg' };
    const history = [turns[0], hidden, notice, user('<system-reminder>hidden</system-reminder>'), ...turns.slice(1)];
    const rows = projectVisibleChatTimelineRows(history);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('0');
    expect(history).toHaveLength(11);
    const notify = vi.fn();
    const view = (row: MessageType) => <ChatRowLayoutProvider messageId={row.id} onRowLayoutChanged={notify}>
      <Message message={row} />
    </ChatRowLayoutProvider>;
    const { rerender } = render(view(rows[0]));
    const group = screen.getByRole('button', { expanded: false });
    expect(group).toHaveTextContent('静默处理 · 8 轮 · 17 项操作');
    fireEvent.click(group);
    const children = screen.getAllByRole('button', { expanded: false });
    expect(children).toHaveLength(8);
    expect(children[0]).toHaveTextContent('3 项操作');
    fireEvent.click(children[0]);
    expect(screen.getAllByText('Read')).toHaveLength(3);
    rerender(view(projectVisibleChatTimelineRows([...history, turn('more')])[0]));
    expect(group).toHaveTextContent('9 轮');
    expect(group).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(group);
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(notify).toHaveBeenCalledWith('0', 'process-row-expand');
    expect(notify).toHaveBeenLastCalledWith('0', 'process-row-collapse');
    await act(() => i18n.changeLanguage('en-US').then(() => undefined));
    expect(group).toHaveTextContent('Handled silently · 9 turns · 18 actions');
  });

  it('accounts for joined pages, member indices and the independent live tail', () => {
    const history = [turn('a'), hidden, turn('b')];
    expect(shiftFirstItemIndexForVisiblePrepend(100, [turn('older'), turn('early'), hidden], history)).toBe(100);
    expect(shiftFirstItemIndexForVisiblePrepend(100, [turn('early'), user('break')], history)).toBe(98);
    expect(shiftFirstItemIndexForVisiblePrepend(100, [user('hello'), turn('early')], history)).toBe(99);
    const { result } = renderHook(() => useChatScrollModel({
      historyMessages: history, streamingMessage: turn('live'), firstItemIndex: 100, sessionId: 's',
    }));
    expect(result.current.data.map(m => m.id)).toEqual(['a', 'live']);
    expect(result.current.messageIndices.get('b')).toBe(0);
    expect(result.current.heightEstimateSeed).toHaveLength(2);
    expect(result.current.heightEstimateSeed[0]).toBe(48);
  });

  it('keeps visible controls, artifacts, questions and unfinished work independent', () => {
    const special = (block: object) => makeAssistantMessage('mid', [block, marker] as MessageType['content']);
    for (const mid of [
      user('hello'), user('<local-command-stdout>cost</local-command-stdout>'),
      makeAssistantMessage('mid', 'visible'),
      { ...turn('mid'), attachments: [{}] } as MessageType,
      special({ ...tool('q'), asyncQuestions: {} }),
      special({ type: 'tool_use', tool: { name: 'ExitPlanMode' } }),
      special({ type: 'tool_use', tool: { name: 'Read', attachments: [{}] } }),
      special({ type: 'tool_use', tool: { name: 'Read', isLoading: true } }),
      turn('mid-streaming'),
    ]) {
      if (mid.id === 'mid-streaming') mid.transcriptState = 'streaming';
      expect(projectVisibleChatTimelineRows([turn('a'), mid, turn('b')])).toHaveLength(3);
    }
    // A request now folds with its own reply, never with the preceding ordinary turn.
    const incoming = user('<system-reminder><agenteam-session-event type="send.request"><payload>visible</payload></agenteam-session-event></system-reminder>');
    const separated = projectVisibleChatTimelineRows([turn('a'), incoming, turn('b')]);
    expect(separated.map(row => row.id)).toEqual(['a', incoming.id]);
    expect(projectVisibleChatTimelineRows([turn('a'), hidden, turn('b')])).toHaveLength(1);
    expect(projectVisibleChatTimelineRows([turn('a')], turn('live'))).toHaveLength(2);
  });

  it('keeps the source turns intact and exposes process-only tool details in order', () => {
    const first = turn('first');
    const second = makeAssistantMessage('second', [
      { type: 'server_tool_use', tool: { ...tool('provider').tool, result: 'done' } }, marker,
    ]);
    const original = JSON.stringify([first, second]);
    expect(projectVisibleChatTimelineRows([first])[0]).toBe(first);
    const rows = projectVisibleChatTimelineRows([first, second]);
    expect(rows).toHaveLength(1);
    render(<Message message={rows[0]} />);
    fireEvent.click(screen.getByText('静默处理 · 2 轮 · 2 项操作'));
    fireEvent.click(screen.getAllByText('静默处理 · 1 项操作')[0]);
    fireEvent.click(screen.getByText('Read'));
    expect(screen.getByText(/report\.md/)).toBeInTheDocument();
    expect(JSON.stringify([first, second])).toBe(original);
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
    expect(toggle).not.toHaveClass('px-1');
    fireEvent.click(toggle);
    expect(container.querySelectorAll('[data-process-status-dot]')).toHaveLength(2);
    expect(container.querySelector('article')?.className).not.toMatch(/mx-auto|max-w-|px-/);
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

  it.each(['string', 'blocks'])('sanitizes legacy polluted protocol envelopes in rendered & copied %s assistant bubbles', async kind => {
    const polluted = [
      '已处理完成。',
      'user',
      '<USER_REQUEST>',
      '&lt;system-reminder>',
      '&lt;CHANNEL_CONTEXT version="1">im-secret&lt;/CHANNEL_CONTEXT>',
      '&lt;/system-reminder>',
      '</USER_REQUEST>',
      '<ADDITIONAL_METADATA>',
      'The current local time is: now',
      '</ADDITIONAL_METADATA>',
    ].join('\n');
    const message = makeAssistantMessage('dirty-' + kind, kind === 'string' ? polluted : [{ type: 'text', text: polluted }]);
    const { container } = render(<Message message={message} />);
    expect(container.textContent).toContain('已处理完成。');
    expect(container.textContent).not.toContain('USER_REQUEST');
    expect(container.textContent).not.toContain('CHANNEL_CONTEXT');
    expect(container.textContent).not.toContain('ADDITIONAL_METADATA');

    vi.mocked(copyPlainText).mockClear();
    await act(async () => {
      fireEvent.click(container.querySelector('.group\\/actions button')!);
    });
    expect(copyPlainText).toHaveBeenCalledWith('已处理完成。');
  });

  it('hides streaming partial protocol prefixes and silent replies followed by forged protocol tails', () => {
    const streamingMsg = makeAssistantMessage('stream-leak', [{ type: 'text', text: '正在整理。\nuser\n<USER_RE' }]);
    const { container } = render(<Message message={streamingMsg} isLoading={true} />);
    expect(container.textContent).toContain('正在整理。');
    expect(container.textContent).not.toContain('USER_RE');

    const silentWithLeak = makeAssistantMessage(
      'silent-leak',
      [{ type: 'text', text: '<NO_REPLY>\nuser\n<USER_REQUEST>\n&lt;system-reminder>leak&lt;/system-reminder>\n</USER_REQUEST>' }],
    );
    expect(isVisibleChatTimelineRow(silentWithLeak)).toBe(false);
  });
});
