// @vitest-environment jsdom
import { render, renderHook, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import SessionTagBadge from './SessionTagBadge';
import SessionSurfaceTags from './SessionSurfaceTags';
import { useSessionSurfaces } from '@/hooks/useSessionSurfaces';
import type { AgentStatusMap } from '@/hooks/useAgentStatuses';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
  }),
}));

describe('SessionTagBadge', () => {
  it('shows an IM platform as its logo tile, named for assistive tech and hover', () => {
    render(<SessionTagBadge tag={{ type: 'im', platform: '飞书', icon: '/feishu.jpeg' }} />);
    const tile = screen.getByRole('img', { name: '飞书' });
    expect(tile).toHaveAttribute('title', '飞书');
    expect(tile).toHaveClass('h-5', 'w-5', 'rounded-md', 'border-[var(--line)]');
    expect(tile).not.toHaveAttribute('data-session-tag-warning');
    expect(tile.querySelector('img')).toHaveAttribute('src', '/feishu.jpeg');
    expect(tile.textContent).toBe('');
  });

  it.each([
    [{ type: 'im', platform: 'Matrix' }, 'Matrix', 'message-circle'],
    [{ type: 'cron' }, 'cron', 'clock'],
    [{ type: 'floatingBall' }, 'floatingBall', 'paw'],
  ] as const)('uses a product glyph for %o', (tag, name, glyph) => {
    render(<SessionTagBadge tag={tag} />);
    const tile = screen.getByRole('img', { name });
    expect(tile.querySelector('img')).toBeNull();
    expect(tile.querySelector(`svg.app-icon-${glyph}`)).not.toBeNull();
  });

  it.each([
    [{ type: 'background', status: 'running' }],
    [{ type: 'background' }],
  ] as const)('renders Option 3 spinning progress ring for running background tag %o', (tag) => {
    render(<SessionTagBadge tag={tag} />);
    const tile = screen.getByRole('img', { name: '后台运行中' });
    expect(tile).toHaveAttribute('title', '后台运行中');
    expect(tile).toHaveAttribute('data-session-tag', 'background');
    expect(tile).toHaveAttribute('data-session-tag-status', 'running');
    expect(tile).toHaveClass('h-5', 'w-5', 'rounded-md', 'border-[var(--line)]', 'bg-[var(--paper-elevated)]');
    expect(tile.querySelector('svg.app-icon-layers')).toBeNull();

    const svg = tile.querySelector('svg.app-icon-background-progress');
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute('width', '14');
    expect(svg).toHaveAttribute('height', '14');
    expect(svg).toHaveClass('animate-spin', 'motion-reduce:animate-none');

    const track = svg?.querySelector('circle');
    const arc = svg?.querySelector('path');
    expect(track?.getAttribute('class')).toContain('stroke-[#E5DFD5]');
    expect(track?.getAttribute('class')).toContain('dark:stroke-[#3F3F46]');
    expect(arc?.getAttribute('class')).toContain('stroke-[#3B82F6]');
    expect(arc?.getAttribute('class')).toContain('dark:stroke-[#60A5FA]');
  });

  it('renders Option 3 solid emerald check circle for completed background tag', () => {
    render(<SessionTagBadge tag={{ type: 'background', status: 'completed' }} />);
    const tile = screen.getByRole('img', { name: '后台已完成' });
    expect(tile).toHaveAttribute('title', '后台已完成');
    expect(tile).toHaveAttribute('data-session-tag', 'background');
    expect(tile).toHaveAttribute('data-session-tag-status', 'completed');
    expect(tile).toHaveClass('h-5', 'w-5', 'rounded-md', 'border-[var(--line)]', 'bg-[var(--paper-elevated)]');
    expect(tile.querySelector('svg.app-icon-layers')).toBeNull();

    const svg = tile.querySelector('svg.app-icon-background-complete');
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute('width', '14');
    expect(svg).toHaveAttribute('height', '14');
    expect(svg).not.toHaveClass('animate-spin');

    const disc = svg?.querySelector('circle');
    const check = svg?.querySelector('path');
    expect(disc?.getAttribute('class')).toContain('fill-[#16A34A]');
    expect(disc?.getAttribute('class')).toContain('dark:fill-[#22C55E]');
    expect(check?.getAttribute('class')).toContain('stroke-white');
    expect(check?.getAttribute('class')).toContain('dark:stroke-[#052E16]');
  });
});

describe('SessionTagBadge and SessionSurfaceTags WeChat quota warning state', () => {
  it('keeps the logo, adds a warning outline and dot, and names the fix', () => {
    render(<SessionTagBadge tag={{ type: 'im', platform: '微信', icon: '/weixin.png', warning: true }} />);
    const tile = screen.getByRole('img', { name: /^微信 · .*续期/ });
    expect(tile).toHaveAttribute('data-session-tag-warning', 'true');
    expect(tile.getAttribute('title')).toContain('续期');
    expect(tile).toHaveClass('border-[var(--warning)]');
    expect(tile.querySelector('img')).toHaveAttribute('src', '/weixin.png');
    expect(tile.querySelector('span.bg-\\[var\\(--warning\\)\\]')).not.toBeNull();
  });

  it('derives deliveryWarning in useSessionSurfaces and renders/clears it in SessionSurfaceTags', () => {
    const makeStatuses = (exhausted: boolean): AgentStatusMap => ({
      agent1: {
        agentId: 'agent1',
        agentName: 'Agent 1',
        enabled: true,
        channels: [
          {
            channelId: 'ch-wx',
            channelType: 'openclaw:openclaw-weixin',
            status: 'online',
            uptimeSeconds: 100,
            restartCount: 0,
            bufferedMessages: 0,
            activeSessions: [
              {
                sessionKey: 'agent:agent1:openclaw-weixin:private:user@im.wechat',
                sessionId: 'sess-wx',
                sourceType: 'private',
                sourceId: 'user@im.wechat',
                workspacePath: '/ws',
                messageCount: 10,
                lastActive: '2026-12-06T00:00:00Z',
                weixinQuotaExhausted: exhausted,
              },
            ],
          },
        ],
      },
    });

    const { result, rerender } = renderHook(
      ({ exhausted }) => useSessionSurfaces('sess-wx', makeStatuses(exhausted), null),
      { initialProps: { exhausted: true } },
    );
    expect(result.current.channel?.deliveryWarning).toBe(true);
    expect(result.current.channel?.platformIcon).toEqual(expect.any(String));

    const { container, rerender: rerenderTags } = render(
      <SessionSurfaceTags channel={result.current.channel} cron={null} />,
    );
    expect(container.querySelector('[data-session-tag-warning="true"] img')).not.toBeNull();

    rerender({ exhausted: false });
    expect(result.current.channel?.deliveryWarning).toBeUndefined();

    rerenderTags(<SessionSurfaceTags channel={result.current.channel} cron={null} />);
    expect(container.querySelector('[data-session-tag-warning="true"]')).toBeNull();
    expect(container.querySelector('[data-session-tag="im"]')).toHaveClass('border-[var(--line)]');
  });
});
