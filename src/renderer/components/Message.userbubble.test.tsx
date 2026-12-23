import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { Message as MessageType } from '@/types/chat';

vi.mock('@/context/ImagePreviewContext', () => ({ useImagePreview: () => ({ openPreview: vi.fn() }) }));
vi.mock('@/analytics', () => ({ track: vi.fn() }));

import Message from './Message';
import { channelPrefix } from '../../shared/__fixtures__/channelQuote';

it.each(['desktop', 'weixin_private'] as const)('aligns the %s bubble flush with its row', source => {
  const { container } = render(<Message message={userMsg('Hello', { metadata: { source } })} />);
  const row = container.querySelector('[data-role="user"]');
  expect(row).toHaveClass('flex', 'justify-end');
  expect(row).not.toHaveClass('px-1');
  expect(row?.querySelector('.user-message-bubble')).toHaveClass('px-4', 'py-3');
});

describe('channel badges', () => {
  it.each([
    ['openclaw-weixin_private', 'weixin'], ['openclaw:openclaw-weixin_private', 'weixin'], ['wechat_group', 'weixin'],
    ['feishu_private', 'feishu'], ['lark_group', 'feishu'],
    ['wecom_group', 'wecom'], ['workwx_private', 'wecom'],
    ['unlisted_private', 'other'], ['desktop', 'weixin'],
  ] as const)('uses a platform dot for %s', (source, platform) => {
    const { container } = render(<Message message={userMsg(channelPrefix() + 'hello', { metadata: { source } })} />);
    expect(container.querySelector('.channel-badge [aria-hidden="true"]')).toHaveAttribute('data-platform', platform);
    if (source.endsWith('weixin_private')) expect(container).toHaveTextContent('via 微信私聊');
  });

  it.each(['HEARTBEAT', 'CRON_TASK'])('keeps %s on the standard badge', kind => {
    const content = '<system-reminder>\n<' + kind + '>hidden</' + kind + '>\n</system-reminder>\nhello';
    const { container } = render(<Message message={userMsg(content)} />);
    expect(container.querySelector('.channel-badge')).toBeNull();
    expect(container.querySelector('article span')).toHaveClass('bg-[var(--user-bubble-accent-bg)]');
  });
});

function userMsg(
  content: string,
  overrides: Partial<MessageType> = {}
): MessageType {
  return {
    id: 'u1',
    role: 'user',
    content,
    timestamp: new Date(),
    ...overrides,
  } as MessageType;
}

describe('Message — user bubble spacing', () => {
  it.each(['sending', 'failed'] as const)('keeps a %s user bubble visible without native rewind', status => {
    const onDeleteFailedMessage = vi.fn();
    const { container } = render(
      <Message
        message={userMsg('hello', { deliveryStatus: status })}
        onRewind={vi.fn()}
        onDeleteFailedMessage={onDeleteFailedMessage}
      />,
    );
    expect(container.querySelector('article')).toHaveTextContent('hello');
    expect(container.querySelector('[data-rewind-btn]')).toBeNull();
    if (status === 'failed') {
      expect(screen.getByText('发送失败')).toBeInTheDocument();
      const deleteBtn = container.querySelector<HTMLButtonElement>('[data-delete-failed-message="u1"]');
      expect(deleteBtn).not.toBeNull();
      expect(deleteBtn).toHaveClass('failed-message-delete-pill');
      expect(deleteBtn).toHaveTextContent('删除');
      fireEvent.click(deleteBtn!);
      expect(onDeleteFailedMessage).toHaveBeenCalledTimes(1);
      expect(onDeleteFailedMessage).toHaveBeenCalledWith('u1');
    } else {
      expect(container.querySelector('[data-delete-failed-message]')).toBeNull();
    }
  });

  it('never renders failed-message delete pill on normal user bubbles and styles pill with semantic error tokens', () => {
    const { container } = render(
      <Message message={userMsg('正常发送的消息')} onDeleteFailedMessage={vi.fn()} />,
    );
    expect(container.querySelector('[data-delete-failed-message]')).toBeNull();
    expect(container.querySelector('[data-send-failed-label]')).toBeNull();

    const indexCss = readFileSync(resolve(process.cwd(), 'src/renderer/index.css'), 'utf8');
    expect(indexCss).toMatch(/\.failed-message-delete-pill\s*\{[\s\S]*?color:\s*var\(--error\);[\s\S]*?background-color:\s*var\(--error-bg\);/);
  });

  it('keeps background task notifications hidden from the chat flow', () => {
    const { container } = render(
      <Message
        message={userMsg(
          '<task-notification>{"taskId":"bg-1","status":"completed","description":"Audit repo","summary":"Long completion summary that should stay out of chat."}</task-notification>',
          { id: 'task-notification-bg-1' },
        )}
      />
    );

    expect(container.firstChild).toBeNull();
    expect(container).not.toHaveTextContent('Long completion summary');
    expect(container).not.toHaveTextContent('Audit repo');
  });

  it('uses compact vertical bubble padding and scopes Markdown paragraph margins', () => {
    const { container } = render(<Message message={userMsg('你可以帮我写个 v3')} />);

    const bubble = container.querySelector('article');
    expect(bubble).toHaveClass('px-4', 'py-3');
    expect(bubble).not.toHaveClass('p-4');

    const content = container.querySelector('.user-message-content');
    expect(content).toBeInTheDocument();
    expect(content?.querySelector('p')).toHaveTextContent('你可以帮我写个 v3');
  });

  it('applies a soft neutral bubble with consistent corners and a matching collapse fade', () => {
    const { container } = render(
      <Message message={userMsg('长消息内容')} initialUserCollapsed />,
    );

    const bubble = container.querySelector('article');
    expect(bubble).toHaveClass('user-message-bubble', 'rounded-2xl', 'px-4', 'py-3');
    expect(container.querySelector('.user-message-content')).toHaveClass('text-[var(--user-bubble-ink)]');

    const expandButton = screen.getByRole('button', { name: '展开' });
    expect(expandButton).toHaveClass(
      'bg-[var(--user-bubble-bg)]',
      'text-[var(--user-bubble-ink-muted)]',
      'hover:text-[var(--user-bubble-ink)]',
    );
    const fadeOverlay = expandButton.previousElementSibling;
    expect(fadeOverlay).toHaveClass(
      'from-[var(--user-bubble-bg)]',
      'to-[var(--user-bubble-bg-a0)]',
    );

    const indexCss = readFileSync(resolve(process.cwd(), 'src/renderer/index.css'), 'utf8');
    expect(indexCss).toContain('--user-bubble-bg: color-mix(in srgb, var(--ink) 5%, var(--paper));');
    expect(indexCss).toContain('--user-bubble-bg: color-mix(in srgb, white 6%, var(--paper));');
    expect(indexCss).toMatch(/\.user-message-bubble\s+::selection\s*\{/);
    expect(indexCss).toMatch(/\.user-message-bubble\s+\.user-message-content\s*\{[\s\S]*?--ink:\s*var\(--user-bubble-ink\)/);
  });

  it('scopes timestamp and action visibility to the local user bubble group', () => {
    render(
      <Message
        message={userMsg('检查一下 hover 行为', {
          timestamp: new Date(2026, 5, 25, 22, 43, 15),
        })}
      />
    );

    const timestamp = screen.getByText('2026-06-25 22:43:15');
    const actionRow = timestamp.parentElement;
    expect(actionRow).toHaveClass(
      'opacity-0',
      'motion-reduce:transition-none',
      'group-hover/user-actions:opacity-100',
      'group-focus-within/user-actions:opacity-100',
    );

    const localHoverScope = actionRow?.parentElement;
    expect(localHoverScope).toHaveClass('group/user-actions', 'w-fit', 'max-w-[85%]');
  });

  it('renders sent image attachments as a fixed-height ratio-preserving strip', () => {
    const { container } = render(
      <Message
        message={userMsg('能看到我的屏幕嘛', {
          attachments: [
            {
              id: 'att-1',
              name: 'wide-terminal.png',
              size: 42_000,
              mimeType: 'image/png',
              previewUrl: 'data:image/png;base64,abc',
              isImage: true,
            },
            {
              id: 'att-2',
              name: 'portrait.png',
              size: 21_000,
              mimeType: 'image/png',
              previewUrl: 'data:image/png;base64,def',
              isImage: true,
            },
            {
              id: 'att-3',
              name: 'notes.txt',
              size: 128,
              mimeType: 'text/plain',
              relativePath: 'notes.txt',
              isImage: false,
            },
          ],
        })}
      />
    );

    const images = Array.from(container.querySelectorAll('img:not([data-file-icon-id])'));
    expect(images).toHaveLength(2);
    for (const image of images) {
      expect(image).toHaveClass('h-full', 'w-auto', 'max-w-none', 'object-contain');
      expect(image).not.toHaveClass('object-cover');

      const imageFrame = image.parentElement;
      expect(imageFrame).toHaveClass('h-24');
      expect(imageFrame).not.toHaveClass('max-w-full');

      const imageCard = imageFrame?.parentElement;
      expect(imageCard).toHaveClass('w-fit', 'shrink-0');
      expect(imageCard).not.toHaveClass('max-w-full');
    }

    const attachmentStrip = images[0]?.closest('.flex-nowrap');
    expect(attachmentStrip).toBeInTheDocument();
    expect(attachmentStrip).toHaveClass('overflow-x-auto');
    expect(attachmentStrip).not.toHaveClass('grid-cols-5');
    expect(attachmentStrip).toHaveTextContent('notes.txt');
  });
});

it('updates attachment-only changes while skipping an unchanged message row', () => {
  const before = userMsg('unchanged text');
  const formatTimestamp = vi.spyOn(before.timestamp, 'getFullYear');
  const { container, rerender } = render(<Message message={before} />);
  const renders = formatTimestamp.mock.calls.length;
  rerender(<Message message={before} />);
  expect(formatTimestamp).toHaveBeenCalledTimes(renders);
  const next = {
    ...before,
    attachments: [
      {
        id: 'new-image',
        name: 'receipt.png',
        size: 10,
        mimeType: 'image/png',
        previewUrl: 'data:image/png;base64,abc',
        isImage: true,
      },
    ],
  };
  rerender(<Message message={next} />);
  const image = container.querySelector('img:not([data-file-icon-id])');
  expect(image).not.toBeNull();
  expect(formatTimestamp.mock.calls.length).toBeGreaterThan(renders);
  const changed = {
    ...next,
    attachments: [{ ...next.attachments[0], previewUrl: 'data:image/png;base64,def' }],
  };
  rerender(<Message message={changed} />);
  expect(container.querySelector('img:not([data-file-icon-id])')).toHaveAttribute(
    'src',
    'data:image/png;base64,def',
  );
  rerender(<Message message={{ ...changed, attachments: [] }} />);
  expect(container.querySelector('img:not([data-file-icon-id])')).toBeNull();
});
