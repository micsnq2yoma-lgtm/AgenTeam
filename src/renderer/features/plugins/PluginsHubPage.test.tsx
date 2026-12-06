import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { UnifiedPluginView } from '../../../shared/unifiedPlugin';
import { PluginsHubPage } from './PluginsHubPage';

const mocks = vi.hoisted(() => ({
  fetchUnifiedPlugins: vi.fn(),
  toggleUnifiedPlugin: vi.fn(),
  clearProjectPluginOverride: vi.fn(),
  refreshConfig: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  toastWarning: vi.fn(),
  agents: [
    {
      id: 'agent-alpha',
      name: 'Alpha Project',
      enabled: true,
      workspacePath: '/work/alpha',
      pluginOverrides: {
        disabled: ['browser'],
      },
    },
    {
      id: 'agent-beta',
      name: 'Beta Project',
      enabled: true,
      workspacePath: '/work/beta',
    },
  ],
  projects: [
    {
      id: 'proj-alpha',
      name: 'Alpha Project',
      displayName: 'Alpha Project',
      path: '/work/alpha',
      agentId: 'agent-alpha',
      isAgent: true,
      isHidden: false,
    },
    {
      id: 'proj-beta',
      name: 'Beta Project',
      displayName: 'Beta Project',
      path: '/work/beta',
      agentId: 'agent-beta',
      isAgent: true,
      isHidden: false,
    },
  ],
}));

vi.mock('@/features/bots/BotsPage', () => ({
  BotsManagementSection: ({ embedded }: { embedded?: boolean }) => (
    <div data-testid="bots-management-section" data-embedded={String(Boolean(embedded))} />
  ),
}));

vi.mock('./OrgPluginsSection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./OrgPluginsSection')>();
  return {
    ...actual,
    OrgPluginsSection: ({
      searchQuery,
      onOrgPluginCountChange,
    }: {
      searchQuery?: string;
      onOrgPluginCountChange?: (count: number | null) => void;
    }) => (
      <div data-testid="mock-org-plugins-section">
        <span>OrgPlugins:{searchQuery ?? ''}</span>
        <button type="button" onClick={() => onOrgPluginCountChange?.(2)}>
          report-org-count
        </button>
      </div>
    ),
  };
});

vi.mock('@/api/unifiedPlugins', () => ({
  fetchUnifiedPlugins: (...args: unknown[]) => mocks.fetchUnifiedPlugins(...args),
  toggleUnifiedPlugin: (...args: unknown[]) => mocks.toggleUnifiedPlugin(...args),
  clearProjectPluginOverride: (...args: unknown[]) => mocks.clearProjectPluginOverride(...args),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    success: (...args: unknown[]) => mocks.toastSuccess(...args),
    error: (...args: unknown[]) => mocks.toastError(...args),
    info: (...args: unknown[]) => mocks.toastInfo(...args),
    warning: (...args: unknown[]) => mocks.toastWarning(...args),
  }),
}));

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: {
      agents: mocks.agents,
      mcpEnabledServers: ['playwright'],
    },
    projects: mocks.projects,
    refreshConfig: mocks.refreshConfig,
  }),
}));

vi.mock('@/components/PluginMarketplaceSection', () => ({
  default: ({ searchQuery, compact }: { searchQuery?: string; compact?: boolean }) => (
    <div data-testid="mock-marketplace" data-compact={String(Boolean(compact))}>
      Marketplace:{searchQuery ?? ''}
    </div>
  ),
}));

vi.mock('@/components/GlobalPluginsPanel', () => ({
  PluginInstallDialog: ({
    titleOverride,
    onClose,
  }: {
    titleOverride?: string;
    onClose: () => void;
  }) => (
    <div data-testid="mock-install-dialog">
      <span>{titleOverride ?? 'install'}</span>
      <button type="button" onClick={onClose}>
        close-install
      </button>
    </div>
  ),
}));

function buildSamplePlugins(): UnifiedPluginView[] {
  return [
    {
      id: 'agenteam',
      name: 'AgenTeam',
      description: '记忆 · 自动化 · 文档解析 · 视觉 · 语音 · 知识库 · 邮件',
      category: 'system',
      origin: 'system-core',
      enabled: true,
      effectiveEnabled: true,
      protected: true,
      status: 'ready',
      capabilities: {
        skills: ['memory', 'automation', 'document-parse'],
        commands: [],
        mcpServers: [],
        cliTools: [],
        hooks: [],
      },
      features: [
        {
          id: 'memory',
          name: '记忆系统',
          description: '跨会话长期记忆',
          locked: true,
          enabled: true,
          status: 'ready',
          skills: ['memory'],
        },
        {
          id: 'vision',
          name: '视觉理解',
          description: '图片分析与识图',
          locked: false,
          enabled: false,
          status: 'disabled',
          configKind: 'vision-model',
          officialToolId: 'image-understanding',
          skills: [],
        },
        {
          id: 'speech',
          name: '语音识别',
          description: '语音转文字',
          locked: false,
          enabled: true,
          status: 'ready',
          officialToolId: 'speech-recognition',
          skills: [],
        },
        {
          id: 'knowledge',
          name: '知识库',
          description: '本地向量检索',
          locked: false,
          enabled: true,
          status: 'ready',
          skills: ['knowledge'],
        },
        {
          id: 'mail',
          name: '邮件',
          description: '收发与整理邮件',
          locked: false,
          enabled: true,
          status: 'needs_config',
          configKind: 'mail-accounts',
          skills: ['mail'],
        },
      ],
      developerMeta: { wrapperKind: 'system' },
    },
    {
      id: 'browser',
      name: '浏览器自动化',
      description: '网页抓取、表单填写与端到端验证',
      category: 'official',
      origin: 'official',
      enabled: true,
      effectiveEnabled: true,
      protected: false,
      status: 'ready',
      capabilities: {
        skills: ['browser-use'],
        commands: [],
        mcpServers: ['playwright'],
        cliTools: [],
        hooks: [],
      },
      developerMeta: { wrapperKind: 'bundle' },
    },
    {
      id: 'mail',
      name: '邮箱连接器',
      description: 'IMAP/SMTP · 抽屉内管理多账号',
      category: 'official',
      origin: 'official',
      enabled: true,
      effectiveEnabled: true,
      protected: false,
      status: 'ready',
      capabilities: {
        skills: ['mail'],
        commands: [],
        mcpServers: [],
        cliTools: [],
        hooks: [],
      },
      developerMeta: { wrapperKind: 'bundle' },
    },
    {
      id: 'feishu',
      name: '飞书',
      description: '文档、日历与消息协作',
      category: 'community',
      origin: 'marketplace',
      enabled: true,
      effectiveEnabled: true,
      protected: false,
      status: 'needs_config',
      capabilities: {
        skills: ['feishu-doc'],
        commands: [],
        mcpServers: ['feishu-mcp'],
        cliTools: [],
        hooks: [],
      },
      developerMeta: { wrapperKind: 'bundle', installPath: '/plugins/feishu' },
    },
    {
      id: 'broken-plugin',
      name: 'Broken Connector',
      description: '异常连接器测试',
      category: 'custom',
      origin: 'custom',
      enabled: true,
      effectiveEnabled: true,
      protected: false,
      status: 'error',
      capabilities: {
        skills: [],
        commands: [],
        mcpServers: ['broken-mcp'],
        cliTools: [],
        hooks: [],
      },
      developerMeta: { wrapperKind: 'mcp-service' },
    },
    {
      id: 'paused-plugin',
      name: 'Paused Tool',
      description: '已停用插件测试',
      category: 'custom',
      origin: 'custom',
      enabled: false,
      effectiveEnabled: false,
      protected: false,
      status: 'disabled',
      capabilities: {
        skills: ['paused'],
        commands: [],
        mcpServers: [],
        cliTools: [],
        hooks: [],
      },
      developerMeta: { wrapperKind: 'single-skill' },
    },
  ];
}

describe('PluginsHubPage', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('zh-CN');
    mocks.fetchUnifiedPlugins.mockResolvedValue({
      success: true,
      plugins: buildSamplePlugins(),
    });
    mocks.toggleUnifiedPlugin.mockResolvedValue({ success: true });
    mocks.clearProjectPluginOverride.mockResolvedValue(undefined);
    mocks.refreshConfig.mockResolvedValue(undefined);
  });

  it('renders pinned AgenTeam system card with optional sub-modules, semantic status dots, and compact marketplace cards', async () => {
    const onToggleOfficialTool = vi.fn();
    render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={['speech-recognition']}
        officialToolNeedsConfig={{ 'image-understanding': true }}
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
        onToggleOfficialTool={onToggleOfficialTool}
        onOpenOfficialToolSettings={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('浏览器自动化')).toBeInTheDocument();
    });

    // Sticky topbar + two-tier segmented switch: 团队插件 | 组织插件
    expect(document.querySelector('[data-plugins-hub-topbar]')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /团队插件/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: /组织插件/ })).toHaveAttribute('aria-selected', 'false');

    // Official plugins section includes official badge (including future standalone mail plugin)
    const officialSection = document.querySelector('[data-plugins-official-section]') as HTMLElement;
    expect(officialSection).toBeInTheDocument();
    expect(within(officialSection).getByText('浏览器自动化')).toBeInTheDocument();
    expect(within(officialSection).getByText('邮箱连接器')).toBeInTheDocument();
    expect(within(officialSection).getAllByText('官方').length).toBe(2);

    // Pinned AgenTeam system card + vision deep-link anchor
    const systemCard = document.querySelector('[data-plugin-card="agenteam"]') as HTMLElement;
    expect(systemCard).toBeInTheDocument();
    expect(within(systemCard).getByText('系统底座')).toBeInTheDocument();
    const visionRow = document.getElementById('official-tool-image-understanding') as HTMLElement;
    expect(visionRow).toBeInTheDocument();
    const visionSwitch = within(visionRow).getByRole('switch');
    await userEvent.click(visionSwitch);
    expect(onToggleOfficialTool).toHaveBeenCalledWith('image-understanding', true);

    // Semantic status dots across all 4 states
    expect(document.querySelector('[data-plugin-card="browser"] .bg-\\[var\\(--success\\)\\]')).toBeInTheDocument();
    expect(document.querySelector('[data-plugin-card="feishu"] .bg-\\[var\\(--warning\\)\\]')).toBeInTheDocument();
    expect(document.querySelector('[data-plugin-card="broken-plugin"] .bg-\\[var\\(--error\\)\\]')).toBeInTheDocument();
    expect(document.querySelector('[data-plugin-card="paused-plugin"] .bg-\\[var\\(--ink-subtle\\)\\]')).toBeInTheDocument();
  });

  it('switches between Team Plugins and Org Plugins tabs, hides + Add in Org view, and filters search independently', async () => {
    const user = userEvent.setup();
    render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={[]}
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('飞书')).toBeInTheDocument();
    });

    const teamSearchInput = screen.getByRole('searchbox', { name: '搜索团队插件...' });
    await user.type(teamSearchInput, '飞书');
    expect(screen.getByText('飞书')).toBeInTheDocument();
    expect(screen.queryByText('浏览器自动化')).not.toBeInTheDocument();

    // Secondary pill "发现市场" embeds compact PluginMarketplaceSection with team search query
    await user.click(document.querySelector('[data-plugins-category="discover"]') as HTMLElement);
    const marketplace = screen.getByTestId('mock-marketplace');
    expect(marketplace).toHaveAttribute('data-compact', 'true');
    expect(marketplace).toHaveTextContent('Marketplace:飞书');

    // Switching to top-level "组织插件" hides "+ 添加", switches search placeholder, and shows OrgPluginsSection
    await user.click(screen.getByRole('tab', { name: /组织插件/ }));
    expect(screen.queryByRole('button', { name: '添加' })).not.toBeInTheDocument();
    const orgSearchInput = screen.getByRole('searchbox', { name: '搜索组织插件...' });
    await user.type(orgSearchInput, '麻醉');
    expect(screen.getByTestId('mock-org-plugins-section')).toHaveTextContent('OrgPlugins:麻醉');

    // Reporting org plugin count displays count badge on top-level "组织插件" tab
    await user.click(screen.getByRole('button', { name: 'report-org-count' }));
    expect(screen.getByRole('tab', { name: /组织插件/ })).toHaveTextContent('2');
  });

  it('opens the + Add dropdown with 3 entries and dispatches custom service callback', async () => {
    const user = userEvent.setup();
    const onAddCustomMcp = vi.fn();
    render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={[]}
        onAddCustomMcp={onAddCustomMcp}
        onEditMcp={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: '添加' }));
    expect(screen.getByRole('menuitem', { name: '从链接或 GitHub 安装' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: '导入本地文件夹或压缩包' })).toBeInTheDocument();
    const customItem = screen.getByRole('menuitem', { name: '自定义服务 (高级)' });
    expect(customItem).toBeInTheDocument();

    await user.click(customItem);
    expect(onAddCustomMcp).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: '添加' }));
    await user.click(screen.getByRole('menuitem', { name: '从链接或 GitHub 安装' }));
    expect(screen.getByTestId('mock-install-dialog')).toBeInTheDocument();
  });

  it('opens PluginDetailDrawer with per-project scope override and collapsed advanced components', async () => {
    const user = userEvent.setup();
    render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={[]}
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('浏览器自动化')).toBeInTheDocument();
    });

    await user.click(document.querySelector('[data-plugin-card="browser"]') as HTMLElement);
    const drawer = screen.getByRole('dialog');
    expect(drawer).toBeInTheDocument();

    // Advanced components collapsed by default
    expect(within(drawer).queryByText('browser-use')).not.toBeInTheDocument();
    await user.click(within(drawer).getByRole('button', { name: /高级组件/ }));
    expect(within(drawer).getByText('browser-use')).toBeInTheDocument();

    // Per-project scope override: Beta -> Enable (calls project-scoped toggle)
    const betaRow = drawer.querySelector('[data-scope-workspace="agent-beta"]') as HTMLElement;
    await user.click(within(betaRow).getByRole('button', { name: '开启' }));
    expect(mocks.toggleUnifiedPlugin).toHaveBeenCalledWith({
      pluginId: 'browser',
      enabled: true,
      scope: 'project',
      agentId: 'agent-beta',
    });

    // Alpha currently disabled override -> Inherit (clears project override)
    const alphaRow = drawer.querySelector('[data-scope-workspace="agent-alpha"]') as HTMLElement;
    await user.click(within(alphaRow).getByRole('button', { name: '跟随全局' }));
    expect(mocks.clearProjectPluginOverride).toHaveBeenCalledWith('agent-alpha', 'browser');
  });

  it('protects AgenTeam system plugin from uninstall inside detail drawer', async () => {
    const user = userEvent.setup();
    render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={[]}
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('[data-plugin-card="agenteam"]')).toBeInTheDocument();
    });

    await user.click(document.querySelector('[data-plugin-card="agenteam"]') as HTMLElement);
    const drawer = screen.getByRole('dialog');
    expect(within(drawer).getByText('可选功能模块')).toBeInTheDocument();
    expect(within(drawer).queryByRole('button', { name: '卸载插件' })).not.toBeInTheDocument();
  });

  it('supports all 6 Team Plugin secondary category filters and initialCategory="bots" navigation', async () => {
    const user = userEvent.setup();
    render(
      <PluginsHubPage
        initialCategory="bots"
        navigationNonce={1}
        mcpServers={[]}
        officialEnabledIds={[]}
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('bots-management-section')).toBeInTheDocument();
    });
    expect(screen.getByRole('tab', { name: /团队插件/ })).toHaveAttribute('aria-selected', 'true');
    expect(document.querySelector('[data-plugins-category="bots"]')).toHaveAttribute('aria-selected', 'true');
    expect(document.querySelector('[data-plugin-card="agenteam"]')).not.toBeInTheDocument();
    expect(document.querySelector('[data-plugins-official-section]')).not.toBeInTheDocument();
    expect(document.querySelector('[data-plugins-extensions-section]')).not.toBeInTheDocument();

    // Switching to "全部" displays system card, chat bots, official plugins, and extensions sections together.
    await user.click(document.querySelector('[data-plugins-category="all"]') as HTMLElement);
    expect(document.querySelector('[data-plugin-card="agenteam"]')).toBeInTheDocument();
    expect(screen.getByTestId('bots-management-section')).toBeInTheDocument();
    expect(document.querySelector('[data-plugins-official-section]')).toBeInTheDocument();
    expect(document.querySelector('[data-plugins-extensions-section]')).toBeInTheDocument();

    // Switching to "系统内置" shows only AgenTeam system card.
    await user.click(document.querySelector('[data-plugins-category="system"]') as HTMLElement);
    expect(document.querySelector('[data-plugin-card="agenteam"]')).toBeInTheDocument();
    expect(screen.queryByTestId('bots-management-section')).not.toBeInTheDocument();
    expect(document.querySelector('[data-plugins-official-section]')).not.toBeInTheDocument();

    // Switching to "官方插件" shows only category === 'official' plugins.
    await user.click(document.querySelector('[data-plugins-category="official"]') as HTMLElement);
    expect(document.querySelector('[data-plugins-official-section]')).toBeInTheDocument();
    expect(screen.getByText('浏览器自动化')).toBeInTheDocument();
    expect(screen.getByText('邮箱连接器')).toBeInTheDocument();
    expect(screen.queryByText('飞书')).not.toBeInTheDocument();
    expect(document.querySelector('[data-plugin-card="agenteam"]')).not.toBeInTheDocument();

    // Switching to "扩展与社区" shows only community/custom plugins.
    await user.click(document.querySelector('[data-plugins-category="extensions"]') as HTMLElement);
    expect(document.querySelector('[data-plugins-extensions-section]')).toBeInTheDocument();
    expect(screen.getByText('飞书')).toBeInTheDocument();
    expect(screen.getByText('Broken Connector')).toBeInTheDocument();
    expect(screen.queryByText('浏览器自动化')).not.toBeInTheDocument();

    // Switching to "发现市场" shows compact marketplace.
    await user.click(document.querySelector('[data-plugins-category="discover"]') as HTMLElement);
    expect(screen.getByTestId('mock-marketplace')).toHaveAttribute('data-compact', 'true');
  });
});
