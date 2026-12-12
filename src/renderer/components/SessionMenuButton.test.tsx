import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { ToastProvider } from './Toast';

const mocks = vi.hoisted(() => ({
  deleteSession: vi.fn(),
  updateSession: vi.fn(),
  handoverSessionToChannel: vi.fn(),
  detachChannelSession: vi.fn(),
  exportSessionAsMarkdown: vi.fn(),
}));

vi.mock('@/api/sessionClient', () => ({
  updateSession: mocks.updateSession,
}));

vi.mock('@/context/SessionDeletionContext', () => ({
  useSessionDeletion: () => mocks.deleteSession,
}));

vi.mock('@/api/sessionHandoverClient', () => ({
  handoverSessionToChannel: mocks.handoverSessionToChannel,
  detachChannelSession: mocks.detachChannelSession,
}));

vi.mock('@/utils/sessionExport', () => ({
  exportSessionAsMarkdown: mocks.exportSessionAsMarkdown,
}));

import SessionMenuButton from './SessionMenuButton';
import type { BotChannelCandidate } from './SessionMenuButton';

const SESSION_ID = '642ea003-5219-4af7-a812-a9812d6e79de';

function renderMenu(overrides: Partial<ComponentProps<typeof SessionMenuButton>> = {}) {
  return render(
    <ToastProvider>
      <SessionMenuButton
        sessionId={SESSION_ID}
        runtime="claude-code"
        sessionTitle="Test session"
        workspacePath="/Users/zhihu/Documents/project/AgenTeam"
        boundChannel={null}
        availableChannels={[]}
        deleteProtected={false}
        favorite={false}
        canRename
        onOpenRename={vi.fn()}
        onFavoriteChanged={vi.fn()}
        onSessionMetadataMutationStart={vi.fn().mockReturnValue(1)}
        {...overrides}
      />
    </ToastProvider>,
  );
}

describe('SessionMenuButton', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  it('shows the frozen Runtime above the copyable SessionID without a switch action', () => {
    renderMenu();

    fireEvent.click(screen.getByRole('button', { name: '智能体操作' }));

    const runtimeName = screen.getByText('Claude Code CLI');
    const sessionIdLabel = screen.getByText('SessionID:');
    expect(runtimeName.compareDocumentPosition(sessionIdLabel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Claude Code CLI' })).not.toBeInTheDocument();
    expect(screen.getByText('SessionID:')).toBeInTheDocument();
    expect(screen.getByText(SESSION_ID)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '复制智能体 ID' })).toBeInTheDocument();
  });

  it('distinguishes a managed Codex Session from the external Codex CLI', () => {
    const view = renderMenu({ runtime: 'codex', runtimeSource: 'managed-provider' });
    fireEvent.click(screen.getByRole('button', { name: '智能体操作' }));
    expect(screen.getByText('Managed Codex')).toBeInTheDocument();

    view.rerender(
      <ToastProvider>
        <SessionMenuButton
          sessionId={SESSION_ID}
          runtime="codex"
          runtimeSource="system-cli"
          sessionTitle="Test session"
          workspacePath="/Users/zhihu/Documents/project/AgenTeam"
          boundChannel={null}
          availableChannels={[]}
          deleteProtected={false}
          favorite={false}
          canRename
          onOpenRename={vi.fn()}
          onSessionMetadataMutationStart={vi.fn().mockReturnValue(1)}
        />
      </ToastProvider>,
    );
    expect(screen.getByText('Codex CLI')).toBeInTheDocument();
    expect(screen.queryByText('Managed Codex')).not.toBeInTheDocument();
  });

  it('waits for the Session identity before naming its Runtime', () => {
    renderMenu({ runtime: null });
    fireEvent.click(screen.getByRole('button', { name: '智能体操作' }));

    expect(screen.getByText('运行环境加载中…')).toBeInTheDocument();
    expect(screen.queryByText('Claude Code CLI')).not.toBeInTheDocument();
  });

  it('hides the trigger tooltip while the session menu is open', () => {
    renderMenu();

    const trigger = screen.getByRole('button', { name: '智能体操作' });
    fireEvent.mouseEnter(trigger.parentElement!);
    expect(screen.getByRole('tooltip', { name: '智能体操作' })).toBeInTheDocument();

    fireEvent.click(trigger);

    expect(screen.queryByRole('tooltip', { name: '智能体操作' })).not.toBeInTheDocument();
    expect(screen.getByText('SessionID:')).toBeInTheDocument();
  });

  it('copies the AI-ready SessionID text', async () => {
    renderMenu();

    fireEvent.click(screen.getByRole('button', { name: '智能体操作' }));
    fireEvent.click(screen.getByRole('button', { name: '复制智能体 ID' }));

    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(`SessionID: ${SESSION_ID}`);
    });
  });

  it('copies an @Session-id reference that any composer can use', async () => {
    renderMenu();

    fireEvent.click(screen.getByRole('button', { name: '智能体操作' }));
    fireEvent.click(screen.getByRole('button', { name: '复制引用' }));

    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(`@Session-id:${SESSION_ID}`);
    });
  });

  it('offers to continue in a new conversation only when the caller supports it', () => {
    const onContinueInNewConversation = vi.fn();
    const { unmount } = renderMenu();
    fireEvent.click(screen.getByRole('button', { name: '智能体操作' }));
    expect(screen.queryByRole('button', { name: '在新对话中继续' })).not.toBeInTheDocument();
    unmount();

    renderMenu({ onContinueInNewConversation });
    fireEvent.click(screen.getByRole('button', { name: '智能体操作' }));
    fireEvent.click(screen.getByRole('button', { name: '在新对话中继续' }));
    expect(onContinueInNewConversation).toHaveBeenCalledOnce();
  });

  it('hands over to the selected peer session instead of only the channel', async () => {
    const privateTarget: BotChannelCandidate = {
      agentId: 'agent-1',
      agentName: 'Atmer',
      channelId: 'channel-1',
      channelType: 'openclaw:feishu',
      channelName: 'atmer-bot',
      platformLabel: '飞书',
      sessionKey: 'agent:agent-1:openclaw:feishu:private:ou_target',
      sessionId: 'old-im-session',
      sourceType: 'private',
      sourceId: 'ou_target',
      sourceDisplayName: 'Ethan',
    };
    const groupTarget: BotChannelCandidate = {
      ...privateTarget,
      sessionKey: 'agent:agent-1:openclaw:feishu:group:oc_target',
      sourceType: 'group',
      sourceId: 'oc_target',
      sourceDisplayName: 'Product Crew',
    };
    mocks.handoverSessionToChannel.mockResolvedValue({
      ok: true,
      sessionKey: groupTarget.sessionKey,
      notified: true,
    });
    renderMenu({ availableChannels: [privateTarget, groupTarget] });

    fireEvent.click(screen.getByRole('button', { name: '智能体操作' }));
    const continueInBot = screen.getByRole('button', { name: '在聊天机器人继续此智能体' });
    expect(continueInBot.querySelector('[data-session-menu-submenu-chevron]')).toHaveClass('h-4', 'w-4');
    fireEvent.click(continueInBot);
    fireEvent.click(screen.getByText('群聊 · Product Crew'));

    await waitFor(() => {
      expect(mocks.handoverSessionToChannel).toHaveBeenCalledWith({
        sessionId: SESSION_ID,
        agentId: groupTarget.agentId,
        channelId: groupTarget.channelId,
        sessionKey: groupTarget.sessionKey,
        workspacePath: '/Users/zhihu/Documents/project/AgenTeam',
      });
    });
  });

  it('allows unbinding the current bot directly from the bound submenu', async () => {
    mocks.detachChannelSession.mockResolvedValue(undefined);
    renderMenu({
      boundChannel: {
        agentId: 'agent-1',
        agentName: 'Atmer',
        channelId: 'channel-1',
        channelType: 'openclaw:openclaw-weixin',
        channelName: '微信',
        platformLabel: '微信',
        sessionKey: 'agent:agent-1:openclaw:openclaw-weixin:private:user-1',
        sourceType: 'private',
        sourceId: 'user-1',
        sourceDisplayName: 'Alice',
        status: 'online',
      },
    });

    fireEvent.click(screen.getByRole('button', { name: '智能体操作' }));
    fireEvent.click(screen.getByRole('button', { name: '在聊天机器人继续此智能体' }));
    fireEvent.click(screen.getByRole('button', { name: '解除机器人绑定' }));

    await waitFor(() => {
      expect(mocks.detachChannelSession).toHaveBeenCalledWith({
        agentId: 'agent-1',
        channelId: 'channel-1',
        sessionKey: 'agent:agent-1:openclaw:openclaw-weixin:private:user-1',
        sessionId: SESSION_ID,
      });
    });
  });

  it('renders English chrome without translating channel/platform data', async () => {
    await i18n.changeLanguage('en-US');
    const groupTarget: BotChannelCandidate = {
      agentId: 'agent-1',
      agentName: 'Atmer',
      channelId: 'channel-1',
      channelType: 'openclaw:feishu',
      channelName: 'atmer-bot',
      platformLabel: '飞书',
      sessionKey: 'agent:agent-1:openclaw:feishu:group:oc_target',
      sessionId: 'old-im-session',
      sourceType: 'group',
      sourceId: 'oc_target',
      sourceDisplayName: 'Product Crew',
    };

    renderMenu({ availableChannels: [groupTarget] });

    fireEvent.click(screen.getByRole('button', { name: 'Agent actions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue in chat bot' }));

    expect(screen.getByText('Group · Product Crew')).toBeInTheDocument();
    expect(screen.getByText('飞书')).toBeInTheDocument();
    expect(screen.getByText('atmer-bot')).toBeInTheDocument();
  });

  it('routes deletion through the App-owned Session lifecycle capability', async () => {
    mocks.deleteSession.mockResolvedValue({ deleted: true });
    renderMenu();

    fireEvent.click(screen.getByRole('button', { name: '智能体操作' }));
    fireEvent.click(screen.getByText('删除智能体'));
    fireEvent.click(screen.getByRole('button', { name: '删除' }));

    await waitFor(() => {
      expect(mocks.deleteSession).toHaveBeenCalledWith(SESSION_ID);
    });
  });

  it('lets the Rust authority decide a protected deletion and explains its refusal', async () => {
    mocks.deleteSession.mockResolvedValue({ deleted: false, reason: 'in-use' });
    renderMenu({ deleteProtected: true });

    fireEvent.click(screen.getByRole('button', { name: '智能体操作' }));
    fireEvent.click(screen.getByText('删除智能体'));
    fireEvent.click(screen.getByRole('button', { name: '删除' }));

    await waitFor(() => expect(mocks.deleteSession).toHaveBeenCalledWith(SESSION_ID));
    expect(await screen.findByText(/该智能体仍在使用中/)).toBeInTheDocument();
  });

  it('explains that an uncertain activity check kept the chat', async () => {
    mocks.deleteSession.mockResolvedValue({ deleted: false, reason: 'activity-unavailable' });
    renderMenu();

    fireEvent.click(screen.getByRole('button', { name: '智能体操作' }));
    fireEvent.click(screen.getByText('删除智能体'));
    fireEvent.click(screen.getByRole('button', { name: '删除' }));

    await waitFor(() => expect(mocks.deleteSession).toHaveBeenCalledWith(SESSION_ID));
    expect(await screen.findByText(/暂时无法确认该智能体是否仍在运行/)).toBeInTheDocument();
  });
});
