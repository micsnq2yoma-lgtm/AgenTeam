import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { UnifiedPluginView } from '../../../shared/unifiedPlugin';
import { WorkspacePluginsTab } from './WorkspacePluginsTab';

const mocks = vi.hoisted(() => ({
  fetchUnifiedPlugins: vi.fn(),
  toggleUnifiedPlugin: vi.fn(),
  clearProjectPluginOverride: vi.fn(),
  refreshConfig: vi.fn(),
  apiPostJson: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@/api/apiFetch', () => ({
  apiPostJson: (...args: unknown[]) => mocks.apiPostJson(...args),
}));

vi.mock('@/api/unifiedPlugins', () => ({
  fetchUnifiedPlugins: (...args: unknown[]) => mocks.fetchUnifiedPlugins(...args),
  toggleUnifiedPlugin: (...args: unknown[]) => mocks.toggleUnifiedPlugin(...args),
  clearProjectPluginOverride: (...args: unknown[]) => mocks.clearProjectPluginOverride(...args),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    success: (...args: unknown[]) => mocks.toastSuccess(...args),
    error: (...args: unknown[]) => mocks.toastError(...args),
    info: vi.fn(),
    warning: vi.fn(),
  }),
}));

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: {
      agents: [
        {
          id: 'agent-1',
          name: 'Workspace One',
          enabled: true,
          workspacePath: '/work/one',
          pluginOverrides: {
            disabled: ['browser'],
          },
        },
      ],
    },
    projects: [
      {
        id: 'proj-1',
        name: 'Workspace One',
        path: '/work/one',
        agentId: 'agent-1',
        isAgent: true,
        isHidden: false,
      },
    ],
    refreshConfig: mocks.refreshConfig,
  }),
}));

const samplePlugins: UnifiedPluginView[] = [
  {
    id: 'agenteam',
    name: 'AgenTeam',
    description: '系统底座',
    category: 'system',
    origin: 'system-core',
    enabled: true,
    effectiveEnabled: true,
    protected: true,
    status: 'ready',
    capabilities: { skills: [], commands: [], mcpServers: [], cliTools: [], hooks: [] },
    developerMeta: { wrapperKind: 'system' },
  },
  {
    id: 'browser',
    name: '浏览器自动化',
    description: '网页操作',
    category: 'official',
    origin: 'official',
    enabled: true,
    effectiveEnabled: false,
    protected: false,
    status: 'disabled',
    capabilities: { skills: [], commands: [], mcpServers: ['playwright'], cliTools: [], hooks: [] },
    developerMeta: { wrapperKind: 'bundle' },
  },
  {
    id: 'feishu',
    name: '飞书',
    description: '文档协作',
    category: 'community',
    origin: 'marketplace',
    enabled: true,
    effectiveEnabled: true,
    protected: false,
    status: 'ready',
    capabilities: { skills: ['feishu'], commands: [], mcpServers: [], cliTools: [], hooks: [] },
    developerMeta: { wrapperKind: 'bundle' },
  },
  {
    id: 'project-skill:deploy-check',
    name: 'deploy-check',
    description: '项目部署自检',
    category: 'custom',
    origin: 'project-local',
    enabled: true,
    effectiveEnabled: true,
    protected: false,
    status: 'ready',
    capabilities: { skills: ['deploy-check'], commands: [], mcpServers: [], cliTools: [], hooks: [] },
    developerMeta: { wrapperKind: 'single-skill' },
  },
];

describe('WorkspacePluginsTab', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('zh-CN');
    mocks.fetchUnifiedPlugins.mockResolvedValue({
      success: true,
      plugins: samplePlugins,
    });
    mocks.toggleUnifiedPlugin.mockResolvedValue({ success: true });
    mocks.clearProjectPluginOverride.mockResolvedValue(undefined);
    mocks.refreshConfig.mockResolvedValue(undefined);
  });

  it('deduplicates global catalog and renders only project-local plugins and explicit project overrides', async () => {
    render(<WorkspacePluginsTab agentDir="/work/one" />);

    await waitFor(() => {
      expect(screen.getByText('deploy-check')).toBeInTheDocument();
    });

    // Project-local plugin is shown
    expect(screen.getByText('本团队本地插件')).toBeInTheDocument();
    // Explicitly overridden plugin (`browser`) is shown under overrides
    expect(screen.getByText('本团队特例覆写')).toBeInTheDocument();
    expect(screen.getByText('浏览器自动化')).toBeInTheDocument();
    // Inherited global plugin (`feishu`) is NOT duplicated into the project view
    expect(screen.queryByText('飞书')).not.toBeInTheDocument();
  });

  it('adds a new project override and resets an existing override back to global default', async () => {
    const user = userEvent.setup();
    render(<WorkspacePluginsTab agentDir="/work/one" />);

    await waitFor(() => {
      expect(screen.getByText('浏览器自动化')).toBeInTheDocument();
    });

    // Reset existing override (`browser`)
    await user.click(screen.getByRole('button', { name: '恢复默认' }));
    expect(mocks.clearProjectPluginOverride).toHaveBeenCalledWith('agent-1', 'browser');

    // Add override for inherited global plugin (`feishu`, globally enabled -> disable here)
    await user.click(screen.getByRole('button', { name: '添加特例' }));
    await user.click(screen.getByRole('menuitem', { name: /飞书/ }));
    expect(mocks.toggleUnifiedPlugin).toHaveBeenCalledWith({
      pluginId: 'feishu',
      enabled: false,
      scope: 'project',
      agentId: 'agent-1',
    });
  });

  it('creates a project-scoped local skill via POST /api/skill/create before opening detail view (never empty name)', async () => {
    const user = userEvent.setup();
    const onSelectLocalSkill = vi.fn();
    mocks.apiPostJson.mockResolvedValue({
      success: true,
      folderName: 'new-skill-1700000000000',
      path: '/work/one/.claude/skills/new-skill-1700000000000/SKILL.md',
    });

    render(
      <WorkspacePluginsTab
        agentDir="/work/one"
        onSelectLocalSkill={onSelectLocalSkill}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '新建本地技能' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: '新建本地技能' }));

    await waitFor(() => {
      expect(mocks.apiPostJson).toHaveBeenCalledWith(
        '/api/skill/create',
        expect.objectContaining({
          scope: 'project',
          agentDir: '/work/one',
          description: '',
          name: expect.stringMatching(/^new-skill-\d+$/),
        }),
      );
    });
    expect(onSelectLocalSkill).toHaveBeenCalledWith('new-skill-1700000000000', 'project', true);
    expect(onSelectLocalSkill).not.toHaveBeenCalledWith('', 'project', true);
  });

  it('shows error toast and does not open SkillDetailPanel when creating a local skill fails', async () => {
    const user = userEvent.setup();
    const onSelectLocalSkill = vi.fn();
    mocks.apiPostJson.mockResolvedValue({
      success: false,
      error: 'Workspace is unavailable',
    });

    render(
      <WorkspacePluginsTab
        agentDir="/work/one"
        onSelectLocalSkill={onSelectLocalSkill}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '新建本地技能' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: '新建本地技能' }));

    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith('Workspace is unavailable');
    });
    expect(onSelectLocalSkill).not.toHaveBeenCalled();
  });
});
