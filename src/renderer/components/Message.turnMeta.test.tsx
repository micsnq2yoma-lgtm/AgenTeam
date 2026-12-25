import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { Message as MessageType, ToolUseSimple } from '@/types/chat';

vi.mock('@/context/ImagePreviewContext', () => ({ useImagePreview: () => ({ openPreview: vi.fn() }) }));
vi.mock('@/analytics', () => ({ track: vi.fn() }));
vi.mock('@/context/FileActionContext', () => ({
  useFileAction: () => ({ workspacePath: '/workspace', openFileTarget: vi.fn() }),
}));

import Message from './Message';

const TIMESTAMP = new Date('2026-06-27T08:00:00Z');

function assistantMsg(overrides: Partial<MessageType> = {}): MessageType {
  return {
    id: 'assistant-turn-meta',
    role: 'assistant',
    content: '这一轮已经完成。',
    timestamp: TIMESTAMP,
    ...overrides,
  };
}

function userMsg(): MessageType {
  return {
    id: 'user-rewind-anchor',
    role: 'user',
    content: '回到这里',
    timestamp: TIMESTAMP,
  };
}

describe('Message — assistant turn meta footer', () => {
  it('distinguishes unavailable token totals from measured zero', () => {
    const { rerender } = render(<Message message={assistantMsg({ usage: { outputTokens: 2 } })} />);
    expect(screen.getByText('NA tokens')).toBeInTheDocument();
    rerender(<Message message={assistantMsg({ usage: { inputTokens: 0, outputTokens: 0 } })} />);
    expect(screen.getByText('0 tokens')).toBeInTheDocument();
  });

  it('renders the successful completion instant in local time with duration and tokens', () => {
    const completed = new Date(2026, 2, 4, 12, 33, 10);
    render(<Message message={assistantMsg({ completedAt: completed.toISOString(), durationMs: 5_000,
      usage: { inputTokens: 157_000, outputTokens: 900 } })} />);
    expect(screen.getByText('本轮完成于 03-04 12:33 · 耗时 5.0s · 157.9k tokens'))
      .toHaveAttribute('title', '本轮完成于 03-04 12:33 · 耗时 5.0s · 157.9k tokens');
  });

  it('updates a completion-only footer and ignores invalid historical timestamps', () => {
    const { rerender } = render(<Message message={assistantMsg({ completedAt: 'invalid' })} />);
    expect(screen.queryByText(/完成于/)).not.toBeInTheDocument();
    rerender(<Message message={assistantMsg({ completedAt: new Date(2026, 2, 4, 12, 33).toISOString() })} />);
    expect(screen.getByText('本轮完成于 03-04 12:33')).toBeInTheDocument();
  });

  it('renders duration and total tokens in the hover-only action row', () => {
    render(
      <Message
        message={assistantMsg({
          durationMs: 134_000,
          usage: {
            inputTokens: 10_000,
            outputTokens: 2_400,
          },
        })}
      />
    );

    const meta = screen.getByText('本轮耗时 2m 14s · 12.4K tokens');
    expect(meta).toBeInTheDocument();
    expect(meta).toHaveClass('text-xs', 'opacity-0', 'group-hover/actions:opacity-100');
  });

  it('omits the meta label when both duration and token numbers are absent', () => {
    render(<Message message={assistantMsg()} />);

    expect(screen.queryByText(/本轮耗时|tokens/)).not.toBeInTheDocument();
  });

  it('re-renders when only completed turn metrics change', () => {
    const { rerender } = render(<Message message={assistantMsg()} />);
    expect(screen.queryByText(/tokens/)).not.toBeInTheDocument();

    rerender(
      <Message
        message={assistantMsg({
          durationMs: 1_500,
          usage: {
            inputTokens: 500,
            outputTokens: 20,
          },
        })}
      />
    );

    expect(screen.getByText('本轮耗时 1.5s · 520 tokens')).toBeInTheDocument();
  });

  it('offers fork for a Codex assistant anchor without a builtin SDK uuid', () => {
    render(
      <Message
        message={assistantMsg({
          runtimeTurnAnchor: { turnId: 'turn-1', rootUserMessageId: 'user-1' },
        })}
        onFork={vi.fn()}
      />
    );

    expect(screen.getByRole('button', { name: '分支' })).toBeInTheDocument();
  });

  it('re-renders the same user row when rewind becomes available', () => {
    const message = userMsg();
    const { rerender } = render(<Message message={message} />);
    expect(screen.queryByRole('button', { name: '时间回溯' })).not.toBeInTheDocument();

    rerender(<Message message={message} onRewind={vi.fn()} />);

    expect(screen.getByRole('button', { name: '时间回溯' })).toBeInTheDocument();
  });

  it('re-renders the same anchored assistant row when fork becomes unavailable', () => {
    const message = assistantMsg({
      runtimeTurnAnchor: { turnId: 'turn-stable', rootUserMessageId: 'user-stable' },
    });
    const { rerender } = render(<Message message={message} onFork={vi.fn()} />);
    expect(screen.getByRole('button', { name: '分支' })).toBeInTheDocument();

    rerender(<Message message={message} />);

    expect(screen.queryByRole('button', { name: '分支' })).not.toBeInTheDocument();
  });

  it('shows the Turn edit capsule only after the assistant message is terminal', () => {
    const message = assistantMsg({
      content: [{
        type: 'tool_use',
        tool: {
          id: 'edit-1',
          name: 'Edit',
          input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' },
          result: 'completed',
        } as unknown as ToolUseSimple,
      }],
    });
    const streaming = render(<Message message={message} isLoading />);
    expect(screen.queryByRole('button', { name: /本轮编辑 1 个文件/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId('turn-artifacts')).not.toBeInTheDocument();
    streaming.unmount();

    render(<Message message={message} />);
    expect(screen.getByRole('button', { name: /本轮编辑 1 个文件/ })).toBeInTheDocument();
    const cards = screen.getByTestId('turn-artifacts');
    expect(cards).toHaveTextContent('a.ts');
    expect(cards.previousElementSibling?.tagName).toBe('ARTICLE');
  });

  it('renders IM delivery receipts on user and assistant rows without noise on plain rows', () => {
    const uMsg = userMsg();
    const { container, rerender } = render(<Message message={uMsg} />);
    expect(container.querySelector('[data-im-delivery-status]')).toBeNull();

    rerender(
      <Message
        message={uMsg}
        imDeliveryReceipts={[
          {
            sessionId: 'sess-1',
            messageId: uMsg.id,
            channelId: 'ch-fs',
            platform: 'feishu',
            status: 'sent',
            updatedAt: new Date(2026, 11, 7, 10, 15, 0).toISOString(),
            canRetry: false,
          },
        ]}
      />,
    );
    expect(container.querySelector('[data-im-delivery-status="sent"]')).toBeInTheDocument();

    const aMsg = assistantMsg();
    const onRetryImDelivery = vi.fn();
    rerender(
      <Message
        message={aMsg}
        imDeliveryReceipts={[
          {
            sessionId: 'sess-1',
            messageId: aMsg.id,
            channelId: 'ch-wx',
            platform: 'openclaw:openclaw-weixin',
            status: 'failed',
            error: '网络超时',
            updatedAt: new Date(2026, 11, 7, 10, 16, 0).toISOString(),
            canRetry: true,
          },
        ]}
        onRetryImDelivery={onRetryImDelivery}
      />,
    );
    expect(container.querySelector('[data-im-delivery-status="failed"]')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重试发送' })).toBeInTheDocument();
  });
});
