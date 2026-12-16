import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import WorkspaceConfigPanel from './WorkspaceConfigPanel';

const mocks = vi.hoisted(() => ({
  refreshConfig: vi.fn(),
  patchProject: vi.fn(),
  useAgentStatuses: vi.fn(),
  invoke: vi.fn(),
  getAllMcpServers: vi.fn(),
  getEnabledMcpServerIds: vi.fn(),
  getWorkspaceCronTasks: vi.fn(),
  useCloseLayer: vi.fn(),
  toastWarning: vi.fn(),
  systemPromptsEditing: false,
  agentRuntime: 'codex',
  agentPermissionMode: 'plan',
}));

vi.mock('@/hooks/useCloseLayer', () => ({
  useCloseLayer: (...args: unknown[]) => mocks.useCloseLayer(...args),
}));

vi.mock('@/components/OverlayBackdrop', () => ({
  default: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    warning: (...args: unknown[]) => mocks.toastWarning(...args),
  }),
}));

vi.mock('./TeamSoulPanel', async () => {
  const React = await import('react');
  const MockTeamSoulPanel = React.forwardRef(function MockTeamSoulPanel(_, ref) {
    React.useImperativeHandle(ref, () => ({ isEditing: () => mocks.systemPromptsEditing }));
    return React.createElement('div', { 'data-testid': 'team-soul-panel' });
  });
  return {
    default: MockTeamSoulPanel,
  };
});

vi.mock('./AgentSettings/TeamEmployeesTab', () => ({
  default: () => <div data-testid="team-employees-tab" />,
}));

vi.mock('./SkillDetailPanel', async () => {
  const React = await import('react');
  const MockSkillDetailPanel = React.forwardRef(function MockSkillDetailPanel(_, ref) {
    React.useImperativeHandle(ref, () => ({ isEditing: () => false }));
    return React.createElement('div', null);
  });
  return {
    default: MockSkillDetailPanel,
  };
});

vi.mock('./CommandDetailPanel', async () => {
  const React = await import('react');
  const MockCommandDetailPanel = React.forwardRef(function MockCommandDetailPanel(_, ref) {
    React.useImperativeHandle(ref, () => ({ isEditing: () => false }));
    return React.createElement('div', null);
  });
  return {
    default: MockCommandDetailPanel,
  };
});

vi.mock('./AgentDetailPanel', async () => {
  const React = await import('react');
  const MockAgentDetailPanel = React.forwardRef(function MockAgentDetailPanel(_, ref) {
    React.useImperativeHandle(ref, () => ({ isEditing: () => false }));
    return React.createElement('div', null);
  });
  return {
    default: MockAgentDetailPanel,
  };
});

vi.mock('@/features/plugins/WorkspacePluginsTab', () => ({
  WorkspacePluginsTab: () => <div data-testid="workspace-plugins-tab" />,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}));

vi.mock('@/hooks/useAgentStatuses', () => ({
  useAgentStatuses: (...args: unknown[]) => mocks.useAgentStatuses(...args),
}));

vi.mock('@/config/configService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config/configService')>();
  return {
    ...actual,
    getAllMcpServers: (...args: unknown[]) => mocks.getAllMcpServers(...args),
    getEnabledMcpServerIds: (...args: unknown[]) => mocks.getEnabledMcpServerIds(...args),
  };
});

vi.mock('@/api/cronTaskClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/cronTaskClient')>();
  return {
    ...actual,
    getWorkspaceCronTasks: (...args: unknown[]) => mocks.getWorkspaceCronTasks(...args),
  };
});

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    apiKeys: {},
    config: {
      agents: [{
        id: 'agent-1',
        name: 'atmer',
        enabled: true,
        workspacePath: '/Users/me/atmer',
        runtime: mocks.agentRuntime,
        permissionMode: mocks.agentPermissionMode,
        runtimeConfig: { envPolicy: { proxy: 'agenteam' } },
        channels: [],
        mcpEnabledServers: [],
      }],
      defaultPermissionMode: 'plan',
      enabledPlugins: {},
      plugins: [],
    },
    patchProject: mocks.patchProject,
    projects: [{
      id: 'workspace-1',
      agentId: 'agent-1',
      displayName: 'atmer',
      icon: 'bolt',
      isAgent: true,
      isHidden: false,
      name: 'atmer',
      path: '/Users/me/atmer',
    }],
    providerVerifyStatus: {},
    providers: [],
    refreshConfig: mocks.refreshConfig,
  }),
}));

describe('WorkspaceConfigPanel i18n', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.agentRuntime = 'codex';
    mocks.agentPermissionMode = 'plan';
    mocks.systemPromptsEditing = false;
    await i18n.changeLanguage('en-US');
    mocks.invoke.mockResolvedValue({
      builtin: { installed: true },
      antigravity: { installed: true },
      'claude-code': { installed: true },
      codex: { installed: true },
    });
    mocks.useAgentStatuses.mockReturnValue({
      refresh: vi.fn(),
      statuses: { 'agent-1': { agentId: 'agent-1', agentName: 'atmer', channels: [], enabled: true } },
    });
    mocks.getAllMcpServers.mockResolvedValue([]);
    mocks.getEnabledMcpServerIds.mockResolvedValue([]);
    mocks.getWorkspaceCronTasks.mockResolvedValue([]);
  });

  it('renders the Team settings shell and Overview tab chrome in English', async () => {
    render(<WorkspaceConfigPanel agentDir="/Users/me/atmer" onClose={vi.fn()} />);

    expect(screen.getByRole('heading', { name: 'Team Settings' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Overview & Directory' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Team Soul' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Agents' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Team Plugins' })).toBeInTheDocument();

    expect(screen.getByRole('heading', { name: 'Overview & Directory' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Default configuration' })).toBeVisible();
    expect(screen.getByText('Model')).toBeVisible();
    expect(screen.getByRole('button', { name: /Codex CLI/ })).toBeVisible();
    expect(screen.queryByText('Runtime')).not.toBeInTheDocument();
    expect(screen.getByText('Network proxy')).toBeInTheDocument();
    expect(screen.getByText('AgenTeam proxy')).toBeInTheDocument();
    expect(screen.getByText('Follow terminal')).toBeInTheDocument();
    expect(screen.getByText('Heartbeat & Memory Evolution')).toBeInTheDocument();

    await waitFor(() => expect(mocks.getWorkspaceCronTasks).toHaveBeenCalledWith('/Users/me/atmer'));
    expect(screen.queryByText('团队设置')).not.toBeInTheDocument();
    expect(screen.queryByText('基础设置')).not.toBeInTheDocument();
  });

  it('uses the conversation permission menu style in Agent settings', async () => {
    mocks.agentRuntime = 'builtin';
    const user = userEvent.setup();
    render(<WorkspaceConfigPanel agentDir="/Users/me/atmer" onClose={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: 'Plan' }));

    expect(screen.getByText('Session mode')).toBeInTheDocument();
    expect(document.querySelector('.composer-toolbar-menu-enter')).toBeInTheDocument();
    expect(document.querySelector('.app-icon-clipboard-list')).toBeInTheDocument();
    expect(document.querySelector('.app-icon-hand')).toBeInTheDocument();
    expect(document.querySelector('.app-icon-shield-check')).toBeInTheDocument();
    expect(document.querySelector('.app-icon-zap')).toBeInTheDocument();
    expect(screen.queryByText(/⚡|📋|🚀/u)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /PlanAgent only researches information/ })).toHaveAttribute('aria-current', 'true');
  });

  it('routes the close layer through the unsaved-edit guard', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<WorkspaceConfigPanel agentDir="/Users/me/atmer" onClose={onClose} />);

    await user.click(screen.getByRole('button', { name: 'Team Soul' }));
    mocks.systemPromptsEditing = true;
    const closeLayerHandler = mocks.useCloseLayer.mock.calls
      .filter(([, zIndex]) => zIndex === 200)
      .at(-1)?.[0] as (() => boolean) | undefined;
    expect(closeLayerHandler).toBeTypeOf('function');

    act(() => {
      expect(closeLayerHandler?.()).toBe(true);
    });

    expect(mocks.toastWarning).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('does not render the Sub-Agents section in the Team Plugins tab', async () => {
    const user = userEvent.setup();
    render(<WorkspaceConfigPanel agentDir="/Users/me/atmer" onClose={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: 'Team Plugins' }));

    expect(screen.getByTestId('workspace-plugins-tab')).toBeInTheDocument();
    expect(screen.queryByText('Sub-Agents')).not.toBeInTheDocument();
    expect(screen.queryByText(/Import Global Agent|引入全局 Agent/)).not.toBeInTheDocument();
  });
});
