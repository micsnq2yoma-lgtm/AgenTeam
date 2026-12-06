import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ActiveSessionData } from '@/hooks/useAgentStatuses';
import type { SessionMetadata } from '@/api/sessionClient';
import { ChannelSessionBindings, DefaultSessionSelector } from './ChannelSessionBindings';

vi.mock('@/hooks/useTaskCenterData', () => ({
  usePassiveSessionMetadata: (_ws: string, id: string | null) =>
    id === 'sess-1' ? { id: 'sess-1', title: '管家负责人' } : { id: 'sess-2', title: '研发总控' },
}));

const makeSession = (id: string, title: string): SessionMetadata => ({
  id,
  agentDir: '/workspace/a',
  title,
  createdAt: '2026-12-06T00:00:00Z',
  lastActiveAt: '2026-12-06T02:00:00Z',
});

const peer: ActiveSessionData = {
  sessionKey: 'agent:a:feishu:private:u1',
  sessionId: 'sess-1',
  sourceType: 'private',
  sourceId: 'u1',
  sourceDisplayName: '鲁杰',
  workspacePath: '/workspace/a',
  messageCount: 2,
  lastActive: '2026-12-06T02:00:00Z',
};

describe('ChannelSessionBindings & DefaultSessionSelector', () => {
  it('switches a bound peer session without propagating clicks to parent cards', async () => {
    const parentClick = vi.fn();
    const rebind = vi.fn().mockResolvedValue(undefined);
    const sessions = [makeSession('sess-1', '管家负责人'), makeSession('sess-2', '研发总控')];

    render(
      <div onClick={parentClick}>
        <ChannelSessionBindings
          variant="compact"
          peers={[peer]}
          availableSessions={sessions}
          rebind={rebind}
        />
      </div>,
    );

    const trigger = screen.getByRole('button', { name: /切换绑定对话|Switch bound conversation/ });
    fireEvent.click(trigger);
    expect(parentClick).not.toHaveBeenCalled();

    const option = await screen.findByRole('button', { name: '研发总控' });
    fireEvent.click(option);
    await waitFor(() => expect(rebind).toHaveBeenCalledWith(peer, 'sess-2'));
  });

  it('allows choosing an existing session or reverting to new conversation as default', async () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    const sessions = [makeSession('sess-1', '管家负责人'), makeSession('sess-2', '研发总控')];

    const { rerender } = render(
      <DefaultSessionSelector
        value={undefined}
        sessions={sessions}
        onChange={onChange}
      />,
    );

    const trigger = screen.getByRole('button', { name: /默认绑定对话|Default conversation/ });
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole('button', { name: '管家负责人' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('sess-1'));

    rerender(
      <DefaultSessionSelector
        value="sess-1"
        sessions={sessions}
        onChange={onChange}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /默认绑定对话|Default conversation/ }));
    fireEvent.click(await screen.findByRole('button', { name: /新建对话|New conversation/ }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(undefined));
  });
});
