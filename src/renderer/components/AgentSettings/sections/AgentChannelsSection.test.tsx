import { act, fireEvent, render, screen } from '@testing-library/react';
import { useEffect, useState, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { AgentConfig, ChannelType } from '../../../../shared/types/agent';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { dismissTopmost } from '@/utils/closeLayer';
import AgentChannelsSection from './AgentChannelsSection';
import { startAndEnableAgentChannel, stopAndDisableAgentChannel } from '@/config/services/agentConfigService';

vi.mock('@/hooks/useTaskCenterData', () => ({
  usePassiveSessionMetadata: () => ({ title: '同名对话' }),
  usePassiveWorkspaceSessions: () => ({ sessions: [] }),
}));
const toastError = vi.hoisted(() => vi.fn());
vi.mock('@/components/Toast', () => ({ useToast: () => ({ error: toastError }) }));

vi.mock('@/components/OverlayBackdrop', () => ({
  default: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div data-testid="overlay" className={className}>{children}</div>
  ),
}));

vi.mock('../channels/ChannelPlatformSelect', () => ({
  default: ({ onSelect }: { onSelect: (platform: ChannelType) => void }) => (
    <div>
      <span>platform-picker</span>
      <button type="button" onClick={() => onSelect('dingtalk')}>pick-dingtalk</button>
    </div>
  ),
}));

vi.mock('../channels/ChannelWizard', () => ({
  default: ({ platform, onCancel, onComplete }: {
    platform: ChannelType;
    onCancel: () => void;
    onComplete: (channelId: string) => void;
  }) => (
    <div>
      <span>wizard-{platform}</span>
      <button type="button" onClick={onCancel}>wizard-cancel</button>
      <button type="button" onClick={() => onComplete('channel-1')}>wizard-complete</button>
    </div>
  ),
}));

vi.mock('../channels/ChannelDetailView', () => ({ default: () => null }));

vi.mock('@/config/services/agentConfigService', () => ({
  patchAgentChannelConfig: vi.fn(),
  startAndEnableAgentChannel: vi.fn(),
  stopAndDisableAgentChannel: vi.fn(),
}));

const agent: AgentConfig = {
  id: 'agent-1',
  name: 'Agent',
  enabled: false,
  permissionMode: 'auto',
  channels: [],
};

function ParentOverlayHarness({ initialAddPlatform }: { initialAddPlatform?: ChannelType }) {
  const [open, setOpen] = useState(true);
  useCloseLayer(() => false, 300);
  useCloseLayer(() => {
    setOpen(false);
    return true;
  }, 200);
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !dismissTopmost()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, []);

  if (!open) return null;
  return (
    <div data-testid="parent-overlay">
      <AgentChannelsSection
        agent={agent}
        onAgentChanged={vi.fn()}
        initialAddPlatform={initialAddPlatform}
        onInitialAddPlatformConsumed={vi.fn()}
      />
    </div>
  );
}

describe('AgentChannelsSection direct entry', () => {
  it('returns a registry deep link to Channels but keeps normal Add navigation intact', () => {
    const onConsumed = vi.fn();
    render(
      <AgentChannelsSection
        agent={agent}
        onAgentChanged={vi.fn()}
        initialAddPlatform="telegram"
        onInitialAddPlatformConsumed={onConsumed}
      />,
    );

    expect(screen.getByText('wizard-telegram')).toBeInTheDocument();
    expect(screen.getByTestId('overlay')).toHaveClass('z-[210]');
    expect(onConsumed).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('platform-picker')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'wizard-cancel' }));
    expect(screen.queryByText('wizard-telegram')).not.toBeInTheDocument();
    expect(screen.queryByText('platform-picker')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /添加|Add/u }));
    expect(screen.getByText('platform-picker')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'pick-dingtalk' }));
    expect(screen.getByText('wizard-dingtalk')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'wizard-cancel' }));
    expect(screen.getByText('platform-picker')).toBeInTheDocument();
  });

  it('does not reopen a consumed registry intent after the section remounts', () => {
    const first = render(
      <AgentChannelsSection
        agent={agent}
        onAgentChanged={vi.fn()}
        initialAddPlatform="telegram"
        onInitialAddPlatformConsumed={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'wizard-cancel' }));
    first.unmount();

    render(
      <AgentChannelsSection
        agent={agent}
        onAgentChanged={vi.fn()}
      />,
    );

    expect(screen.queryByText('wizard-telegram')).not.toBeInTheDocument();
    expect(screen.queryByText('platform-picker')).not.toBeInTheDocument();
  });

  it('owns a higher close layer than its parent overlay', () => {
    render(<ParentOverlayHarness initialAddPlatform="telegram" />);

    act(() => {
      expect(dismissTopmost()).toBe(true);
    });

    expect(screen.getByTestId('parent-overlay')).toBeInTheDocument();
    expect(screen.queryByText('wizard-telegram')).not.toBeInTheDocument();

    act(() => {
      expect(dismissTopmost()).toBe(true);
    });
    expect(screen.queryByTestId('parent-overlay')).not.toBeInTheDocument();
  });

  it('lets Escape close the channel overlay before its parent', () => {
    render(<ParentOverlayHarness initialAddPlatform="telegram" />);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByTestId('parent-overlay')).toBeInTheDocument();
    expect(screen.queryByText('wizard-telegram')).not.toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('parent-overlay')).not.toBeInTheDocument();
  });
});


describe('AgentChannelsSection lifecycle intent', () => {
  it('offers stop for enabled but disconnected channels and refreshes even when stop rejects', async () => {
    const onAgentChanged = vi.fn();
    vi.mocked(stopAndDisableAgentChannel).mockRejectedValueOnce('shutdown failed');
    render(<AgentChannelsSection agent={{ ...agent, channels: [
      { id: 'failed-channel', type: 'telegram', enabled: true },
    ] }} onAgentChanged={onAgentChanged} />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /停止|Stop/u })));
    expect(stopAndDisableAgentChannel).toHaveBeenCalledWith('agent-1', 'failed-channel');
    expect(onAgentChanged).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining('shutdown failed'));
  });

  it('refreshes persisted intent and shows startup failure instead of silently leaving Start', async () => {
    function Harness() {
      const [enabled, setEnabled] = useState(false);
      return <AgentChannelsSection agent={{ ...agent, channels: [
        { id: 'failed-start', type: 'telegram', enabled },
      ] }} onAgentChanged={() => setEnabled(true)} />;
    }
    vi.mocked(startAndEnableAgentChannel).mockRejectedValueOnce('invalid test credentials');
    render(<Harness />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /启动|Start/u })));
    expect(startAndEnableAgentChannel).toHaveBeenCalledWith('agent-1', 'failed-start');
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining('invalid test credentials'));
    expect(screen.getByRole('button', { name: /停止|Stop/u })).toBeEnabled();
  });
});

it('distinguishes identical titles, updates the binding and labels a QR-only bridge', () => {
  const channel = { id: 'wx', type: 'openclaw:weixin' as const, enabled: true };
  const peer = (id: string) => ({ sessionKey: id, sessionId: id, workspacePath: '/fixture', sourceType: 'private' as const, messageCount: 0, lastActive: '' });
  const renderBindings = (...ids: string[]) => <AgentChannelsSection agent={{ ...agent, channels: [channel] }} onAgentChanged={vi.fn()}
    status={{ agentId: agent.id, agentName: agent.name, enabled: true, channels: [{
      channelId: channel.id, channelType: channel.type, status: 'awaiting-qr', activeSessions: ids.map(peer),
      uptimeSeconds: 0, restartCount: 0, bufferedMessages: 0,
    }] }} />;
  const view = render(renderBindings('one', 'two'));
  expect(screen.getAllByText(/同名对话/)).toHaveLength(2);
  expect(screen.getByText('one')).toBeVisible();
  expect(screen.getByText('two')).toBeVisible();
  expect(screen.getByText('待扫码登录')).toBeVisible();
  view.rerender(renderBindings('new'));
  expect(screen.queryByText('one')).toBeNull();
  expect(screen.getByText('new')).toBeVisible();
  view.rerender(renderBindings());
  expect(screen.queryByText('new')).toBeNull();
});

it('marks unfinished setup channels as incomplete even when stopped or connecting', () => {
  const channel = { id: 'wx-draft', type: 'openclaw:weixin' as const, enabled: true, setupCompleted: false };
  render(
    <AgentChannelsSection
      agent={{ ...agent, channels: [channel] }}
      onAgentChanged={vi.fn()}
      status={{
        agentId: agent.id,
        agentName: agent.name,
        enabled: true,
        channels: [{
          channelId: channel.id,
          channelType: channel.type,
          status: 'stopped',
          activeSessions: [],
          uptimeSeconds: 0,
          restartCount: 0,
          bufferedMessages: 0,
        }],
      }}
    />,
  );
  expect(screen.getByText('未完成绑定')).toBeVisible();
  expect(screen.queryByText('已停止')).toBeNull();
  expect(screen.queryByText('运行中')).toBeNull();
});
