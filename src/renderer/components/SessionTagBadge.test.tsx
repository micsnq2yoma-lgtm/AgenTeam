import { describe, expect, it, vi } from 'vitest';
import { render, renderHook } from '@testing-library/react';
import SessionTagBadge from './SessionTagBadge';
import SessionSurfaceTags from './SessionSurfaceTags';
import { useSessionSurfaces } from '@/hooks/useSessionSurfaces';
import type { AgentStatusMap } from '@/hooks/useAgentStatuses';

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
    }),
}));

describe('SessionTagBadge and SessionSurfaceTags WeChat quota warning state', () => {
    it('renders success dot by default and switches to var(--warning) dot with tooltip on warning', () => {
        const { container: normal } = render(
            <SessionTagBadge tag={{ type: 'im', platform: '微信' }} />,
        );
        const normalBadge = normal.querySelector('span');
        const normalDot = normalBadge?.querySelector('span');
        expect(normalBadge?.getAttribute('data-session-tag-warning')).toBeNull();
        expect(normalBadge?.getAttribute('title')).toBeNull();
        expect(normalDot?.className).toContain('bg-[var(--success)]');

        const { container: warning } = render(
            <SessionTagBadge tag={{ type: 'im', platform: '微信', warning: true }} />,
        );
        const warnBadge = warning.querySelector('span');
        const warnDot = warnBadge?.querySelector('span');
        expect(warnBadge?.getAttribute('data-session-tag-warning')).toBe('true');
        expect(warnBadge?.getAttribute('title')).toContain('续期');
        expect(warnDot?.className).toContain('bg-[var(--warning)]');
        expect(warnBadge?.className).toContain('text-[var(--warning)]');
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

        const { container, rerender: rerenderTags } = render(
            <SessionSurfaceTags channel={result.current.channel} cron={null} />,
        );
        expect(container.querySelector('[data-session-tag-warning="true"]')).not.toBeNull();

        rerender({ exhausted: false });
        expect(result.current.channel?.deliveryWarning).toBeUndefined();

        rerenderTags(<SessionSurfaceTags channel={result.current.channel} cron={null} />);
        expect(container.querySelector('[data-session-tag-warning="true"]')).toBeNull();
        expect(container.querySelector('span span')?.className).toContain('bg-[var(--success)]');
    });
});
