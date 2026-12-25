import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import QueuedMessagesPanel from './QueuedMessageBubble';

describe('QueuedMessagesPanel', () => {
  it('uses the same card radius as the adjacent Agents panel', () => {
    const { container } = render(
      <QueuedMessagesPanel
        messages={[{ queueId: 'q', text: 'Waiting', timestamp: 1 }]}
        onCancel={vi.fn()}
        onForceExecute={vi.fn()}
      />,
    );
    expect(container.firstElementChild).toHaveClass('rounded-[var(--radius-card)]');
  });

  it('keeps the cancel button available for the in-flight head item', async () => {
    const onCancel = vi.fn();
    const onForceExecute = vi.fn();

    render(
      <QueuedMessagesPanel
        messages={[{
          queueId: 'q-1',
          text: '检查一下排队消息',
          timestamp: Date.now(),
          isInFlight: true,
        }]}
        onCancel={onCancel}
        onForceExecute={onForceExecute}
      />,
    );

    await userEvent.click(screen.getByTitle('撤回发送'));
    expect(onCancel).toHaveBeenCalledWith('q-1');
  });

  it('does not render delivery-state tags next to queued messages', () => {
    render(
      <QueuedMessagesPanel
        messages={[
          {
            queueId: 'q-2',
            text: '第二条消息',
            timestamp: Date.now(),
            deliveryMode: 'turn',
          },
          {
            queueId: 'q-3',
            text: '第三条消息',
            timestamp: Date.now(),
            isInFlight: true,
            deliveryMode: 'realtime',
          },
        ]}
        onCancel={vi.fn()}
        onForceExecute={vi.fn()}
      />,
    );

    expect(screen.getByText('第二条消息')).toBeInTheDocument();
    expect(screen.getByText('第三条消息')).toBeInTheDocument();
    expect(screen.queryByText('下一轮')).not.toBeInTheDocument();
    expect(screen.queryByText('已发送')).not.toBeInTheDocument();
    expect(screen.queryByText('排队')).not.toBeInTheDocument();
  });

  it('hides queue action buttons when runtime queue controls are unavailable', () => {
    render(
      <QueuedMessagesPanel
        messages={[{
          queueId: 'xq-codex-steer',
          text: '继续输入会咋样',
          timestamp: Date.now(),
          isInFlight: true,
          deliveryMode: 'realtime',
          canCancel: false,
          canForceExecute: false,
        }]}
        onCancel={vi.fn()}
        onForceExecute={vi.fn()}
      />,
    );

    expect(screen.getByText('继续输入会咋样')).toBeInTheDocument();
    expect(screen.queryByTitle('立即发送')).not.toBeInTheDocument();
    expect(screen.queryByTitle('撤回发送')).not.toBeInTheDocument();
    expect(screen.queryByTitle('取消排队')).not.toBeInTheDocument();
  });

  it('renders queued image thumbnails, safe placeholders, and image-only summaries', () => {
    render(
      <QueuedMessagesPanel
        messages={[
          {
            queueId: 'q-img-with-text',
            text: '帮忙看下这张图',
            timestamp: Date.now(),
            images: [{
              id: 'img-1',
              name: 'screenshot.png',
              mimeType: 'image/png',
              preview: 'http://localhost:31415/api/attachment?path=attachments%2Fscreenshot.png',
            }],
          },
          {
            queueId: 'q-img-only',
            text: '',
            timestamp: Date.now(),
            images: [{
              id: 'img-2',
              name: 'only-photo.jpg',
              mimeType: 'image/jpeg',
              preview: '',
            }],
          },
        ]}
        onCancel={vi.fn()}
        onForceExecute={vi.fn()}
      />,
    );

    const thumbnail = screen.getByAltText('screenshot.png') as HTMLImageElement;
    expect(thumbnail).toBeInTheDocument();
    expect(thumbnail.src).toContain('screenshot.png');
    expect(screen.getByText('帮忙看下这张图')).toBeInTheDocument();
    expect(screen.getByText('only-photo.jpg')).toBeInTheDocument();
    expect(screen.queryByAltText('only-photo.jpg')).not.toBeInTheDocument();
  });

  it('never renders a blank row when text is empty and no images are attached', () => {
    render(
      <QueuedMessagesPanel
        messages={[
          {
            queueId: 'q-empty-array',
            text: '',
            images: [],
            timestamp: Date.now(),
          },
          {
            queueId: 'q-whitespace',
            text: '   ',
            timestamp: Date.now(),
          },
          {
            queueId: 'q-with-image',
            text: '',
            images: [{
              id: 'img-keep',
              name: 'diagram.png',
              mimeType: 'image/png',
              preview: '',
            }],
            timestamp: Date.now(),
          },
        ]}
        onCancel={vi.fn()}
        onForceExecute={vi.fn()}
      />,
    );

    expect(screen.getAllByText('系统消息')).toHaveLength(2);
    expect(screen.getByText('diagram.png')).toBeInTheDocument();
  });

  it('caps the queued message list height with vertical scrolling when many items are queued', () => {
    const { container } = render(
      <QueuedMessagesPanel
        messages={Array.from({ length: 12 }, (_, index) => ({
          queueId: `q-${index + 1}`,
          text: `排队任务 ${index + 1}`,
          timestamp: Date.now() + index,
        }))}
        onCancel={vi.fn()}
        onForceExecute={vi.fn()}
      />,
    );

    const list = container.querySelector('[data-queued-messages-list]');
    expect(list).not.toBeNull();
    expect(list?.className).toContain('max-h-40');
    expect(list?.className).toContain('overflow-y-auto');
    expect(list?.className).toContain('overscroll-contain');
    expect(screen.getByText('排队任务 12')).toBeInTheDocument();
  });
});
