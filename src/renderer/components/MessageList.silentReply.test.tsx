/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { Message as MessageType } from '@/types/chat';
import {
  isVisibleChatTimelineRow,
  projectVisibleChatTimelineRows,
} from '@/utils/chatTimelineRows';
import { StreamingMessageRow } from './MessageList';
import { createTabStreamingStore } from '@/context/tabStreamingStore';

vi.mock('@/components/Message', () => ({
  default: ({
    message,
    imDeliveryReceipts,
  }: {
    message: MessageType;
    imDeliveryReceipts?: readonly { status: string }[];
  }) => {
    const text =
      typeof message.content === 'string'
        ? message.content
        : message.content
            .map((b) => (b.type === 'text' ? b.text ?? '' : b.type === 'tool_use' ? `[tool:${b.tool?.name ?? ''}]` : ''))
            .join('');
    return (
      <div data-testid={`msg-${message.id}`} data-role={message.role}>
        <span>{text}</span>
        {imDeliveryReceipts?.some((r) => r.status === 'failed') ? (
          <span data-testid={`failed-badge-${message.id}`}>delivery-failed</span>
        ) : null}
      </div>
    );
  },
}));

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
    expect(screen.queryByTestId('msg-stream-1')).toBeNull();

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
    expect(screen.queryByTestId('msg-stream-1')).toBeNull();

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
    expect(screen.getByTestId('msg-stream-1')).toHaveTextContent('<NO_REPLY> 是静默协议标签');
  });
});
