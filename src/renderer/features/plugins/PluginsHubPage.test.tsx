import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { BrowserResourceStatus } from '../../../shared/browserTools';
import type { UnifiedPluginView } from '../../../shared/unifiedPlugin';
import { normalizePluginHubCategory, PluginsHubPage } from './PluginsHubPage';

const mocks = vi.hoisted(() => ({
  fetchUnifiedPlugins: vi.fn(),
  toggleUnifiedPlugin: vi.fn(),
  clearProjectPluginOverride: vi.fn(),
  refreshConfig: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  toastWarning: vi.fn(),
  marketplaceInstall: vi.fn(),
  marketplaceSetDetail: vi.fn(),
  isTauriEnvironment: vi.fn(() => false),
  getHubAccountStatus: vi.fn(),
  getHubSkillsState: vi.fn(),
  syncHubSkills: vi.fn(),
  installHubSkill: vi.fn(),
  listenWithCleanup: vi.fn().mockResolvedValue(undefined),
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
  BotsManagementSection: ({
    embedded,
    compactGrid,
    searchQuery,
  }: {
    embedded?: boolean;
    compactGrid?: boolean;
    searchQuery?: string;
  }) => (
    <div
      data-testid="bots-management-section"
      data-embedded={String(Boolean(embedded))}
      data-compact-grid={String(Boolean(compactGrid))}
      data-search-query={searchQuery ?? ''}
    />
  ),
}));

vi.mock('@/utils/browserMock', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/browserMock')>();
  return {
    ...actual,
    isTauriEnvironment: () => mocks.isTauriEnvironment(),
  };
});

vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: (...args: unknown[]) => mocks.listenWithCleanup(...args),
}));

vi.mock('@/config/services/hubAccountService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config/services/hubAccountService')>();
  return {
    ...actual,
    getHubAccountStatus: (...args: unknown[]) => mocks.getHubAccountStatus(...args),
    getHubSkillsState: (...args: unknown[]) => mocks.getHubSkillsState(...args),
    syncHubSkills: (...args: unknown[]) => mocks.syncHubSkills(...args),
    installHubSkill: (...args: unknown[]) => mocks.installHubSkill(...args),
  };
});

vi.mock('./OrgPluginsSection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./OrgPluginsSection')>();
  return {
    ...actual,
    OrgPluginsSection: ({
      searchQuery,
      installedPlugins,
      onOrgPluginCountChange,
    }: {
      searchQuery?: string;
      installedPlugins?: UnifiedPluginView[];
      onOrgPluginCountChange?: (count: number | null) => void;
    }) => (
      <div
        data-testid="mock-org-plugins-section"
        data-installed-plugin-ids={(installedPlugins ?? []).map((p) => p.id).join(',')}
      >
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

vi.mock('@/api/literatureConfig', () => ({
  fetchLiteratureConfig: vi.fn().mockResolvedValue({
    success: true,
    config: { defaultDiscipline: 'all' },
    configPath: '',
    browserSessionReady: false,
  }),
  saveLiteratureConfig: vi.fn(),
  testLiteratureConnectivity: vi.fn(),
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
      mcpServers: [],
    },
    projects: mocks.projects,
    refreshConfig: mocks.refreshConfig,
  }),
}));

vi.mock('@/components/PluginMarketplaceSection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PluginMarketplaceSection')>();
  const { BUILTIN_MARKETPLACE_PLUGINS } = await import('@/plugin-marketplace/catalog');
  return {
    ...actual,
    useMarketplaceCatalog: ({ searchQuery = '' }: { searchQuery?: string } = {}) => {
      const q = searchQuery.trim().toLowerCase();
      const visiblePlugins = q
        ? BUILTIN_MARKETPLACE_PLUGINS.filter(
            (p) =>
              p.displayName.toLowerCase().includes(q) ||
              p.name.toLowerCase().includes(q),
          )
        : BUILTIN_MARKETPLACE_PLUGINS;
      return {
        language: 'zh-CN',
        installedIds: new Set<string>(),
        baselines: {},
        connecting: null,
        busy: null,
        detail: null,
        setDetail: mocks.marketplaceSetDetail,
        confirmRemove: null,
        setConfirmRemove: vi.fn(),
        ownAppDialog: null,
        setOwnAppDialog: vi.fn(),
        visiblePlugins,
        allPlugins: BUILTIN_MARKETPLACE_PLUGINS,
        stateOf: () => 'not-installed' as const,
        startOAuth: vi.fn(),
        connect: vi.fn(),
        install: mocks.marketplaceInstall,
        uninstall: vi.fn(),
        approveTools: vi.fn(),
      };
    },
    MarketplaceDialogs: () => null,
  };
});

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
      description: '记忆 · 自动化 · 文档解析 · 视觉 · 语音 · 知识库',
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
          configKind: 'knowledge-bases',
          officialToolId: 'knowledge',
          skills: ['knowledge'],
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
      setup: { authKind: 'binary_download' },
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
      status: 'needs_config',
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
      id: 'mcp:plugin-notion',
      name: 'Notion',
      description: 'Notion 文档与知识库',
      category: 'community',
      origin: 'marketplace',
      enabled: true,
      effectiveEnabled: true,
      protected: false,
      status: 'ready',
      capabilities: {
        skills: [],
        commands: [],
        mcpServers: ['plugin-notion'],
        cliTools: [],
        hooks: [],
      },
      developerMeta: { wrapperKind: 'mcp-service' },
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

describe('PluginsHubPage (Scheme B)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('zh-CN');
    mocks.isTauriEnvironment.mockReturnValue(false);
    mocks.listenWithCleanup.mockResolvedValue(undefined);
    mocks.getHubAccountStatus.mockResolvedValue({
      baseUrl: null,
      state: 'signedOut',
      userId: null,
      deviceId: null,
      identities: [],
      displayName: null,
      avatarSha256: null,
      generation: 0,
      teams: [],
    });
    mocks.getHubSkillsState.mockResolvedValue({
      trustedKeys: true,
      checkedAt: null,
      skills: [],
      lastError: null,
    });
    mocks.syncHubSkills.mockResolvedValue({
      trustedKeys: true,
      checkedAt: null,
      skills: [],
      lastError: null,
    });
    mocks.installHubSkill.mockResolvedValue({
      trustedKeys: true,
      checkedAt: null,
      skills: [],
      lastError: null,
    });
    mocks.fetchUnifiedPlugins.mockResolvedValue({
      success: true,
      plugins: buildSamplePlugins(),
    });
    mocks.toggleUnifiedPlugin.mockResolvedValue({ success: true });
    mocks.clearProjectPluginOverride.mockResolvedValue(undefined);
    mocks.refreshConfig.mockResolvedValue(undefined);
  });

  it('normalizes legacy categories cleanly onto the 4-category Scheme B model', () => {
    expect(normalizePluginHubCategory(undefined)).toBe('all');
    expect(normalizePluginHubCategory('bots')).toBe('bots');
    expect(normalizePluginHubCategory('system')).toBe('official');
    expect(normalizePluginHubCategory('official')).toBe('official');
    expect(normalizePluginHubCategory('extensions')).toBe('community');
    expect(normalizePluginHubCategory('discover')).toBe('community');
    expect(normalizePluginHubCategory('community')).toBe('community');
  });

  it('renders 3 unified 3-column categories, folds AgenTeam Core into Official with family stamp icons, and deduplicates installed marketplace connectors', async () => {
    const user = userEvent.setup();
    render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={['speech-recognition']}
        officialToolNeedsConfig={{ 'image-understanding': true }}
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('浏览器自动化')).toBeInTheDocument();
    });

    // Sticky topbar + segmented switch: 团队插件 | 组织插件
    expect(document.querySelector('[data-plugins-hub-topbar]')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /团队插件/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: /组织插件/ })).toHaveAttribute('aria-selected', 'false');

    // Category 1: IM Chat Bots embedded in compactGrid mode
    const bots = screen.getByTestId('bots-management-section');
    expect(bots).toHaveAttribute('data-embedded', 'true');
    expect(bots).toHaveAttribute('data-compact-grid', 'true');

    // Category 2: AgenTeam Official Plugins includes AgenTeam Core + standalone official plugins in one 3-col grid
    const officialSection = document.querySelector('[data-plugins-official-section]') as HTMLElement;
    expect(officialSection).toBeInTheDocument();
    const coreCard = within(officialSection).getByText('AgenTeam 核心').closest('[data-plugin-card="agenteam"]') as HTMLElement;
    expect(coreCard).toBeInTheDocument();
    expect(within(coreCard).getByText('内置')).toBeInTheDocument();
    expect(within(coreCard).getByRole('button', { name: /配置/ })).toBeInTheDocument();
    expect(coreCard.querySelector('[data-official-plugin-icon="agenteam"]')).toBeInTheDocument();
    expect(coreCard.querySelector('[data-official-stamp]')).not.toBeInTheDocument();

    const browserCard = document.querySelector('[data-plugin-card="browser"]') as HTMLElement;
    expect(browserCard).toHaveClass('h-16', 'rounded-lg', 'shadow-xs');
    expect(browserCard).not.toHaveClass('transition-all');
    expect(browserCard.querySelector('[data-official-plugin-icon="browser"]')).toBeInTheDocument();
    expect(browserCard.querySelector('[data-official-stamp]')).toBeInTheDocument();
    expect(within(browserCard).getByRole('button', { name: /配置/ })).toBeInTheDocument();

    // Category 3: Community Plugins merges installed extensions + uninstalled marketplace connectors without duplicating Notion
    const communitySection = document.querySelector('[data-plugins-community-section]') as HTMLElement;
    expect(communitySection).toBeInTheDocument();
    expect(within(communitySection).getAllByText('Notion')).toHaveLength(1);
    expect(communitySection.querySelector('[data-plugin-card="mcp:plugin-notion"]')).toBeInTheDocument();
    expect(communitySection.querySelector('[data-marketplace-card="notion"]')).not.toBeInTheDocument();

    // Uninstalled marketplace connector renders Install action
    const slackCard = communitySection.querySelector('[data-marketplace-card="slack"]') as HTMLElement;
    expect(slackCard).toBeInTheDocument();
    await user.click(within(slackCard).getByRole('button', { name: '安装' }));
    expect(mocks.marketplaceInstall).toHaveBeenCalledTimes(1);

    // Semantic status dots across all 4 states
    expect(document.querySelector('[data-plugin-card="browser"] [data-plugin-status-dot="ready"]')).toBeInTheDocument();
    expect(document.querySelector('[data-plugin-card="feishu"] [data-plugin-status-dot="needs_config"]')).toBeInTheDocument();
    expect(document.querySelector('[data-plugin-card="broken-plugin"] [data-plugin-status-dot="error"]')).toBeInTheDocument();
    expect(document.querySelector('[data-plugin-card="paused-plugin"] [data-plugin-status-dot="disabled"]')).toBeInTheDocument();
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
    await user.type(teamSearchInput, 'Slack');
    expect(document.querySelector('[data-marketplace-card="slack"]')).toBeInTheDocument();
    expect(screen.queryByText('浏览器自动化')).not.toBeInTheDocument();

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

  it('opens PluginDetailDrawer from the Configure button with per-project scope override and collapsed advanced components', async () => {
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

    const browserCard = document.querySelector('[data-plugin-card="browser"]') as HTMLElement;
    await user.click(within(browserCard).getByRole('button', { name: /配置/ }));
    const drawer = screen.getByRole('dialog');
    expect(drawer).toBeInTheDocument();

    // Advanced components collapsed by default
    expect(within(drawer).queryByText('browser-use')).not.toBeInTheDocument();
    await user.click(within(drawer).getByRole('button', { name: /高级组件/ }));
    expect(within(drawer).getByText('browser-use')).toBeInTheDocument();

    // Per-project scope override: Beta -> Enable
    const betaRow = drawer.querySelector('[data-scope-workspace="agent-beta"]') as HTMLElement;
    await user.click(within(betaRow).getByRole('button', { name: '开启' }));
    expect(mocks.toggleUnifiedPlugin).toHaveBeenCalledWith({
      pluginId: 'browser',
      enabled: true,
      scope: 'project',
      agentId: 'agent-beta',
    });

    // Alpha currently disabled override -> Inherit
    const alphaRow = drawer.querySelector('[data-scope-workspace="agent-alpha"]') as HTMLElement;
    await user.click(within(alphaRow).getByRole('button', { name: '跟随全局' }));
    expect(mocks.clearProjectPluginOverride).toHaveBeenCalledWith('agent-alpha', 'browser');
  });

  it('opens AgenTeam Core detail drawer to manage optional features while protecting uninstall', async () => {
    const user = userEvent.setup();
    const onToggleOfficialTool = vi.fn();
    render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={['speech-recognition']}
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
        onToggleOfficialTool={onToggleOfficialTool}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('[data-plugin-card="agenteam"]')).toBeInTheDocument();
    });

    await user.click(document.querySelector('[data-plugin-card="agenteam"]') as HTMLElement);
    const drawer = screen.getByRole('dialog');
    expect(within(drawer).getByText('可选功能模块')).toBeInTheDocument();
    expect(within(drawer).queryByRole('button', { name: '卸载插件' })).not.toBeInTheDocument();

    // Toggle Vision optional feature inside drawer
    const visionSwitch = within(drawer).getByRole('switch', { name: '视觉理解' });
    await user.click(visionSwitch);
    expect(onToggleOfficialTool).toHaveBeenCalledWith('image-understanding', true);
  });

  it('renders exactly 4 Team Plugin secondary category filters and supports legacy initialCategory values', async () => {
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

    const filterBar = document.querySelector('[data-plugins-category-filter]') as HTMLElement;
    expect(within(filterBar).getAllByRole('tab')).toHaveLength(4);
    expect(document.querySelector('[data-plugins-category="bots"]')).toHaveAttribute('aria-selected', 'true');
    expect(document.querySelector('[data-plugins-official-section]')).not.toBeInTheDocument();
    expect(document.querySelector('[data-plugins-community-section]')).not.toBeInTheDocument();

    // All shows all 3 sections together
    await user.click(document.querySelector('[data-plugins-category="all"]') as HTMLElement);
    expect(document.querySelector('[data-plugins-bots-section]')).toBeInTheDocument();
    expect(document.querySelector('[data-plugins-official-section]')).toBeInTheDocument();
    expect(document.querySelector('[data-plugins-community-section]')).toBeInTheDocument();

    // Official shows AgenTeam Core + official plugins only
    await user.click(document.querySelector('[data-plugins-category="official"]') as HTMLElement);
    expect(document.querySelector('[data-plugins-official-section]')).toBeInTheDocument();
    expect(document.querySelector('[data-plugin-card="agenteam"]')).toBeInTheDocument();
    expect(screen.getByText('浏览器自动化')).toBeInTheDocument();
    expect(document.querySelector('[data-plugins-bots-section]')).not.toBeInTheDocument();
    expect(document.querySelector('[data-plugins-community-section]')).not.toBeInTheDocument();

    // Community shows installed extensions + uninstalled marketplace connectors only
    await user.click(document.querySelector('[data-plugins-category="community"]') as HTMLElement);
    expect(document.querySelector('[data-plugins-community-section]')).toBeInTheDocument();
    expect(screen.getByText('飞书')).toBeInTheDocument();
    expect(document.querySelector('[data-marketplace-card="slack"]')).toBeInTheDocument();
    expect(document.querySelector('[data-plugins-official-section]')).not.toBeInTheDocument();
    expect(document.querySelector('[data-plugins-bots-section]')).not.toBeInTheDocument();
  });

  it('excludes locally marked organization plugins from Community list and counts even offline, while preserving them for OrgPluginsSection', async () => {
    const user = userEvent.setup();
    const basePlugins = buildSamplePlugins();
    const ordinaryCommunitySkill: UnifiedPluginView = {
      id: 'skill:ordinary-community',
      name: 'ordinary-community',
      description: '普通社区插件',
      category: 'custom',
      origin: 'custom',
      enabled: true,
      effectiveEnabled: true,
      protected: false,
      status: 'ready',
      capabilities: {
        skills: ['ordinary-community'],
        commands: [],
        mcpServers: [],
        cliTools: [],
        hooks: [],
      },
      developerMeta: { wrapperKind: 'single-skill' },
    };
    const orgOfflineSkill: UnifiedPluginView = {
      id: 'skill:eentmzk-pbs',
      name: 'eentmzk-pbs',
      description: '麻醉科排班系统',
      category: 'custom',
      origin: 'organization',
      enabled: true,
      effectiveEnabled: true,
      protected: false,
      status: 'ready',
      capabilities: {
        skills: ['eentmzk-pbs'],
        commands: [],
        mcpServers: [],
        cliTools: [],
        hooks: [],
      },
      developerMeta: { wrapperKind: 'single-skill', source: 'hub-org', teamSlug: 'eentmzk' },
    };

    // Baseline without org plugin
    mocks.fetchUnifiedPlugins.mockResolvedValueOnce({
      success: true,
      plugins: [...basePlugins, ordinaryCommunitySkill],
    });
    const { unmount } = render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={[]}
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(document.querySelector('[data-plugin-card="skill:ordinary-community"]')).toBeInTheDocument();
    });
    const baselineTeamCount = screen.getByRole('tab', { name: /团队插件/ }).textContent;
    const baselineCommunityCount = (
      document.querySelector('[data-plugins-community-section]') as HTMLElement
    ).querySelector('span.tabular-nums')?.textContent;
    unmount();

    // Offline (isTauriEnvironment = false, no remote Hub catalog fetched) + installed org plugin
    mocks.fetchUnifiedPlugins.mockResolvedValue({
      success: true,
      plugins: [...basePlugins, ordinaryCommunitySkill, orgOfflineSkill],
    });
    render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={[]}
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('[data-plugin-card="skill:ordinary-community"]')).toBeInTheDocument();
    });

    const communitySection = document.querySelector('[data-plugins-community-section]') as HTMLElement;
    expect(communitySection.querySelector('[data-plugin-card="skill:ordinary-community"]')).toBeInTheDocument();
    expect(communitySection.querySelector('[data-plugin-card="skill:eentmzk-pbs"]')).not.toBeInTheDocument();
    expect(screen.queryByText('eentmzk-pbs')).not.toBeInTheDocument();

    // Both top-level Team tab badge and Community section badge remain identical to baseline
    expect(screen.getByRole('tab', { name: /团队插件/ }).textContent).toBe(baselineTeamCount);
    expect(communitySection.querySelector('span.tabular-nums')?.textContent).toBe(baselineCommunityCount);

    // Switching to Org Plugins still passes skill:eentmzk-pbs inside installedPlugins for toggling
    await user.click(screen.getByRole('tab', { name: /组织插件/ }));
    expect(screen.getByTestId('mock-org-plugins-section')).toHaveAttribute(
      'data-installed-plugin-ids',
      expect.stringContaining('skill:eentmzk-pbs'),
    );
  });

  it('excludes organization plugins identified via online Hub catalog even without local organization origin', async () => {
    mocks.isTauriEnvironment.mockReturnValue(true);
    mocks.getHubAccountStatus.mockResolvedValue({
      baseUrl: 'https://api.agenteamhub.com',
      state: 'signedIn',
      userId: 'user-1',
      deviceId: 'dev-1',
      identities: [{ kind: 'sms', value: '13800138000' }],
      displayName: '测试用户',
      avatarSha256: null,
      generation: 1,
      teams: [
        {
          id: 'team-eent',
          slug: 'eentmzk',
          name: 'EENT 麻醉科',
          role: 'member',
          joinedAt: '2026-12-06T00:00:00Z',
        },
      ],
    });
    mocks.getHubSkillsState.mockResolvedValue({
      trustedKeys: true,
      checkedAt: 1733600000000,
      skills: [
        {
          name: 'eentmzk-pbs',
          displayName: '麻醉科排班系统',
          description: '排班查询',
          policy: 'optional',
          currentVersion: '1.0.0',
          installedVersion: '1.0.0',
          status: 'installed',
          error: null,
          team: { id: 'team-eent', slug: 'eentmzk', name: 'EENT 麻醉科' },
        },
      ],
      lastError: null,
    });

    const basePlugins = buildSamplePlugins();
    const legacyUnmarkedOrgSkill: UnifiedPluginView = {
      id: 'skill:eentmzk-pbs',
      name: 'eentmzk-pbs',
      description: '麻醉科排班系统',
      category: 'custom',
      origin: 'custom',
      enabled: true,
      effectiveEnabled: true,
      protected: false,
      status: 'ready',
      capabilities: {
        skills: ['eentmzk-pbs'],
        commands: [],
        mcpServers: [],
        cliTools: [],
        hooks: [],
      },
      developerMeta: { wrapperKind: 'single-skill' },
    };
    const ordinaryCommunitySkill: UnifiedPluginView = {
      id: 'skill:ordinary-community',
      name: 'ordinary-community',
      description: '普通社区插件',
      category: 'custom',
      origin: 'custom',
      enabled: true,
      effectiveEnabled: true,
      protected: false,
      status: 'ready',
      capabilities: {
        skills: ['ordinary-community'],
        commands: [],
        mcpServers: [],
        cliTools: [],
        hooks: [],
      },
      developerMeta: { wrapperKind: 'single-skill' },
    };

    mocks.fetchUnifiedPlugins.mockResolvedValue({
      success: true,
      plugins: [...basePlugins, legacyUnmarkedOrgSkill, ordinaryCommunitySkill],
    });

    render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={[]}
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /组织插件/ })).toHaveTextContent('1');
    });

    const communitySection = document.querySelector('[data-plugins-community-section]') as HTMLElement;
    expect(communitySection.querySelector('[data-plugin-card="skill:ordinary-community"]')).toBeInTheDocument();
    expect(communitySection.querySelector('[data-plugin-card="skill:eentmzk-pbs"]')).not.toBeInTheDocument();
  });

  it('renders public Hub official plugins in the Team official grid while org-exclusive ones stay in the Org tab', async () => {
    mocks.isTauriEnvironment.mockReturnValue(true);
    mocks.getHubAccountStatus.mockResolvedValue({
      baseUrl: 'https://api.agenteamhub.com',
      state: 'signedIn',
      userId: 'user-1',
      deviceId: 'dev-1',
      identities: [{ kind: 'sms', value: '13800138000' }],
      displayName: '测试用户',
      avatarSha256: null,
      generation: 1,
      teams: [
        {
          id: 'team-eent',
          slug: 'eentmzk',
          name: 'EENT 麻醉科',
          role: 'member',
          joinedAt: '2026-12-06T00:00:00Z',
        },
      ],
    });
    mocks.getHubSkillsState.mockResolvedValue({
      trustedKeys: true,
      checkedAt: 1733600000000,
      skills: [
        {
          name: 'literature',
          displayName: '学术文献',
          description: '合规科研论文按学科检索',
          iconUrl: 'https://api.agenteamhub.com/assets/literature.png',
          policy: 'optional',
          visibility: 'public',
          team: null,
          currentVersion: '1.0.0',
          installedVersion: null,
          status: 'notInstalled',
          error: null,
        },
        {
          name: 'eentmzk-pbs',
          displayName: '麻醉科排班系统',
          description: '排班查询',
          policy: 'required',
          visibility: 'team',
          team: { id: 'team-eent', slug: 'eentmzk', name: 'EENT 麻醉科' },
          currentVersion: '1.2.0',
          installedVersion: null,
          status: 'notInstalled',
          error: null,
        },
        {
          name: 'mystery-skill',
          description: '目录未标明归属',
          policy: 'optional',
          currentVersion: '1.0.0',
          installedVersion: null,
          status: 'notInstalled',
          error: null,
        },
      ],
      lastError: null,
    });

    render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={[]}
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
      />,
    );

    const card = await waitFor(() => {
      const el = document.querySelector('[data-hub-public-plugin-card="literature"]');
      expect(el).toBeInTheDocument();
      return el as HTMLElement;
    });
    expect(within(card).getByText('学术文献')).toBeInTheDocument();
    expect(within(card).getByText('v1.0.0 · 未安装')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: '安装 学术文献' })).toBeInTheDocument();
    expect(card.querySelector('[data-hub-public-plugin-icon="literature"]')).toBeInTheDocument();
    // Public official Hub plugins use the AgenTeam family stamp, never the Hub logo asset.
    expect(
      card.querySelector('[data-official-plugin-icon="skill:literature"]'),
    ).toBeInTheDocument();
    expect(card.querySelector('[data-official-stamp]')).toBeInTheDocument();
    expect(card.querySelector('img')).not.toBeInTheDocument();

    // Org-exclusive and unknown-ownership entries never leak into the Team tab.
    expect(document.querySelector('[data-hub-public-plugin-card="eentmzk-pbs"]')).not.toBeInTheDocument();
    expect(document.querySelector('[data-hub-public-plugin-card="mystery-skill"]')).not.toBeInTheDocument();

    // Organization-exclusive plugins are still handed to the Org tab.
    await userEvent.setup().click(screen.getByRole('tab', { name: /组织插件/ }));
    expect(screen.getByTestId('mock-org-plugins-section')).toBeInTheDocument();
  });

  it('installs a public Hub plugin, then reuses the single merged card for toggling and configuration', async () => {
    const user = userEvent.setup();
    mocks.isTauriEnvironment.mockReturnValue(true);
    mocks.getHubAccountStatus.mockResolvedValue({
      baseUrl: 'https://api.agenteamhub.com',
      state: 'signedIn',
      userId: 'user-1',
      deviceId: 'dev-1',
      identities: [],
      displayName: '测试用户',
      avatarSha256: null,
      generation: 1,
      teams: [],
    });
    const publicCatalog = {
      trustedKeys: true,
      checkedAt: 1733600000000,
      skills: [
        {
          name: 'literature',
          displayName: '学术文献',
          description: '合规科研论文按学科检索',
          policy: 'optional',
          visibility: 'public' as const,
          team: null,
          currentVersion: '1.0.0',
          installedVersion: null,
          status: 'notInstalled' as const,
          error: null,
        },
      ],
      lastError: null,
    };
    mocks.getHubSkillsState.mockResolvedValue(publicCatalog);
    const localLiterature: UnifiedPluginView = {
      id: 'skill:literature',
      name: '论文下载器',
      version: '1.0.1',
      description: '合规科研论文按学科检索',
      category: 'custom',
      origin: 'custom',
      enabled: true,
      effectiveEnabled: true,
      protected: false,
      status: 'ready',
      capabilities: {
        skills: ['literature'],
        commands: [],
        mcpServers: [],
        cliTools: [],
        hooks: [],
      },
      developerMeta: { wrapperKind: 'single-skill' },
    };
    let literatureOnDisk = false;
    mocks.fetchUnifiedPlugins.mockImplementation(async () => ({
      success: true,
      plugins: literatureOnDisk
        ? [...buildSamplePlugins(), localLiterature]
        : buildSamplePlugins(),
    }));
    mocks.installHubSkill.mockImplementation(async () => {
      literatureOnDisk = true;
      return {
        ...publicCatalog,
        skills: [
          {
            ...publicCatalog.skills[0],
            installedVersion: '1.0.0',
            status: 'installed' as const,
          },
        ],
      };
    });

    render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={[]}
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
      />,
    );

    const card = await waitFor(() => {
      const el = document.querySelector('[data-hub-public-plugin-card="literature"]');
      expect(el).toBeInTheDocument();
      return el as HTMLElement;
    });
    await user.click(within(card).getByRole('button', { name: '安装 学术文献' }));

    await waitFor(() => {
      expect(mocks.installHubSkill).toHaveBeenCalledWith('literature');
    });
    expect(mocks.toastSuccess).toHaveBeenCalledWith('已安装 学术文献');

    const mergedCard = await waitFor(() => {
      const el = document.querySelector('[data-hub-public-plugin-card="literature"]');
      expect(el?.querySelector('[role="switch"]')).toHaveAttribute('aria-checked', 'true');
      return el as HTMLElement;
    });
    expect(document.querySelectorAll('[data-hub-public-plugin-card="literature"]').length).toBe(1);
    expect(document.querySelector('[data-plugin-card="skill:literature"]')).not.toBeInTheDocument();
    expect(
      document
        .querySelector('[data-plugins-grid="community"]')
        ?.querySelector('[data-plugin-card="skill:literature"]'),
    ).toBeNull();
    // The merged installed card also switches to the official family-stamp icon.
    expect(
      mergedCard.querySelector('[data-official-plugin-icon="skill:literature"]'),
    ).toBeInTheDocument();
    expect(mergedCard.querySelector('[data-official-stamp]')).toBeInTheDocument();

    // Toggling goes through the local plugin and the merged card opens its drawer.
    await user.click(mergedCard.querySelector('[role="switch"]') as HTMLElement);
    await waitFor(() => {
      expect(mocks.toggleUnifiedPlugin).toHaveBeenCalledWith({
        pluginId: 'skill:literature',
        enabled: false,
        scope: 'global',
      });
    });

    await user.click(document.querySelector('[data-hub-public-plugin-card="literature"]') as HTMLElement);
    const drawer = document.querySelector(
      '[data-plugin-detail-drawer="skill:literature"]',
    ) as HTMLElement;
    expect(drawer).toBeInTheDocument();
    // Header stays minimal: 48px stamp icon, name, status capsule — no long SKILL.md copy.
    expect(drawer.querySelector('[data-official-plugin-icon="skill:literature"]')).toBeInTheDocument();
    expect(drawer.querySelector('[data-plugin-status-pill="ready"]')).toHaveTextContent('已就绪');
    expect(within(drawer).getByRole('heading', { name: '论文下载器' })).toBeInTheDocument();
    expect(within(drawer).getByText('v1.0.1')).toBeInTheDocument();
    expect(within(drawer).queryByText('合规科研论文按学科检索')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(within(drawer).getByTestId('literature-school-status')).toBeInTheDocument();
      expect(within(drawer).getByRole('button', { name: '高级' })).toHaveAttribute(
        'aria-expanded',
        'false',
      );
    });
  });

  it('filters public Hub official plugins with the Team search box', async () => {
    mocks.isTauriEnvironment.mockReturnValue(true);
    mocks.getHubAccountStatus.mockResolvedValue({
      baseUrl: 'https://api.agenteamhub.com',
      state: 'signedIn',
      userId: 'user-1',
      deviceId: 'dev-1',
      identities: [],
      displayName: '测试用户',
      avatarSha256: null,
      generation: 1,
      teams: [],
    });
    mocks.getHubSkillsState.mockResolvedValue({
      trustedKeys: true,
      checkedAt: 1733600000000,
      skills: [
        {
          name: 'literature',
          displayName: '学术文献',
          description: '合规科研论文按学科检索',
          policy: 'optional',
          visibility: 'public',
          team: null,
          currentVersion: '1.0.0',
          installedVersion: null,
          status: 'notInstalled',
          error: null,
        },
      ],
      lastError: null,
    });

    const user = userEvent.setup();
    render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={[]}
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
      />,
    );

    expect(
      await screen.findByRole('button', { name: '安装 学术文献' }),
    ).toBeInTheDocument();

    await user.type(screen.getByRole('searchbox'), '不存在的插件');
    await waitFor(() => {
      expect(document.querySelector('[data-hub-public-plugin-card="literature"]')).not.toBeInTheDocument();
    });

    await user.clear(screen.getByRole('searchbox'));
    expect(
      await screen.findByRole('button', { name: '安装 学术文献' }),
    ).toBeInTheDocument();
  });

  it('enables the Knowledge optional feature through the unified toggle instead of the dead official-tool bridge', async () => {
    const user = userEvent.setup();
    const onToggleOfficialTool = vi.fn();
    const onNavigateSettingsSection = vi.fn();
    render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={[]}
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
        onToggleOfficialTool={onToggleOfficialTool}
        onNavigateSettingsSection={onNavigateSettingsSection}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('[data-plugin-card="agenteam"]')).toBeInTheDocument();
    });
    await user.click(document.querySelector('[data-plugin-card="agenteam"]') as HTMLElement);

    const drawer = screen.getByRole('dialog');
    const knowledgeRow = drawer.querySelector('[data-plugin-drawer-feature="knowledge"]') as HTMLElement;
    expect(knowledgeRow).toBeInTheDocument();

    // Knowledge is binding-controlled: it must never route through the
    // official-tool settings bridge, which excludes it from toggleable tools.
    await user.click(within(knowledgeRow).getByRole('switch', { name: '知识库' }));
    expect(onToggleOfficialTool).not.toHaveBeenCalled();
    expect(mocks.toggleUnifiedPlugin).toHaveBeenCalledWith({
      pluginId: 'agenteam',
      featureId: 'knowledge',
      enabled: true,
      scope: 'global',
    });

    // 配置 opens the real knowledge manager, not a non-existent settings section.
    await user.click(within(knowledgeRow).getByRole('button', { name: /配置/ }));
    expect(onNavigateSettingsSection).toHaveBeenCalledWith('knowledge');
  });

  it('opens the managed browser drawer and starts the kernel install when the switch is used before the resource is ready', async () => {
    const user = userEvent.setup();
    const onInstallBrowserResource = vi.fn();
    const notReady: BrowserResourceStatus = {
      requiredRevision: 'chromium-1200',
      installAuthorized: true,
      state: 'never_installed',
      retryable: true,
      automaticRetryCount: 0,
      statusRevision: 1,
      updatedAt: '2026-12-08T00:00:00.000Z',
    };
    mocks.fetchUnifiedPlugins.mockResolvedValue({
      success: true,
      plugins: buildSamplePlugins().map((plugin) =>
        plugin.id === 'browser'
          ? { ...plugin, enabled: false, effectiveEnabled: false, status: 'disabled' as const }
          : plugin,
      ),
    });
    render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={[]}
        browserResourceStatus={notReady}
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
        onInstallBrowserResource={onInstallBrowserResource}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('[data-plugin-card="browser"]')).toBeInTheDocument();
    });
    const browserCard = document.querySelector('[data-plugin-card="browser"]') as HTMLElement;
    await user.click(within(browserCard).getByRole('switch', { name: /浏览器自动化/ }));

    expect(onInstallBrowserResource).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog')).toHaveAttribute('data-plugin-detail-drawer', 'browser');
    // The install click must not persist an unusable enabled plugin: toggling
    // it would make the server defer an active-session restart mid-download.
    expect(mocks.toggleUnifiedPlugin).not.toHaveBeenCalled();
  });

  it('shows progress immediately while the kernel install is in flight, before any Rust status event', async () => {
    const user = userEvent.setup();
    const notReady: BrowserResourceStatus = {
      requiredRevision: 'chromium-1200',
      installAuthorized: false,
      state: 'never_installed',
      retryable: true,
      automaticRetryCount: 0,
      statusRevision: 1,
      updatedAt: '2026-12-08T00:00:00.000Z',
    };
    render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={[]}
        browserResourceStatus={notReady}
        browserResourceInstalling
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
        onInstallBrowserResource={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('[data-plugin-card="browser"]')).toBeInTheDocument();
    });
    await user.click(document.querySelector('[data-plugin-card="browser"]') as HTMLElement);

    const drawer = screen.getByRole('dialog');
    expect(within(drawer).getByText(/正在下载浏览器/)).toBeInTheDocument();
    expect(within(drawer).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
    expect(within(drawer).getByRole('button', { name: /正在下载浏览器/ })).toBeDisabled();
    expect(within(drawer).queryByRole('button', { name: /一键安装/ })).toBeNull();
  });

  it('renders the live download percentage and keeps the install action disabled', async () => {
    const user = userEvent.setup();
    const downloading: BrowserResourceStatus = {
      requiredRevision: 'chromium-1200',
      installAuthorized: false,
      state: 'downloading',
      downloadedBytes: 42,
      totalBytes: 100,
      progressPercent: 42,
      retryable: true,
      automaticRetryCount: 0,
      statusRevision: 2,
      updatedAt: '2026-12-08T00:00:00.000Z',
    };
    render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={[]}
        browserResourceStatus={downloading}
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
        onInstallBrowserResource={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('[data-plugin-card="browser"]')).toBeInTheDocument();
    });
    await user.click(document.querySelector('[data-plugin-card="browser"]') as HTMLElement);

    const drawer = screen.getByRole('dialog');
    expect(within(drawer).getByText('42%')).toBeInTheDocument();
    expect(within(drawer).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '42');
    expect(within(drawer).getByRole('button', { name: /正在下载浏览器/ })).toBeDisabled();
    expect(within(drawer).queryByRole('button', { name: /一键安装/ })).toBeNull();
  });

  it('toggles the managed browser directly once its Chromium resource is ready', async () => {
    const user = userEvent.setup();
    const onInstallBrowserResource = vi.fn();
    const ready: BrowserResourceStatus = {
      requiredRevision: 'chromium-1200',
      installedRevision: 'chromium-1200',
      installAuthorized: true,
      state: 'ready',
      retryable: false,
      automaticRetryCount: 0,
      statusRevision: 2,
      updatedAt: '2026-12-08T00:00:00.000Z',
    };
    render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={[]}
        browserResourceStatus={ready}
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
        onInstallBrowserResource={onInstallBrowserResource}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('[data-plugin-card="browser"]')).toBeInTheDocument();
    });
    const browserCard = document.querySelector('[data-plugin-card="browser"]') as HTMLElement;
    await user.click(within(browserCard).getByRole('switch', { name: /浏览器自动化/ }));

    expect(onInstallBrowserResource).not.toHaveBeenCalled();
    expect(mocks.toggleUnifiedPlugin).toHaveBeenCalledWith({
      pluginId: 'browser',
      enabled: false,
      scope: 'global',
    });
  });

  it('keeps the Team Plugins tab total invariant when a search has no matches', async () => {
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
      expect(document.querySelector('[data-plugin-card="browser"]')).toBeInTheDocument();
    });
    const teamTab = screen.getByRole('tab', { name: /团队插件/ });
    const baselineCount = teamTab.textContent?.match(/\d+/)?.[0];
    expect(baselineCount).toBeTruthy();

    await user.type(screen.getByRole('searchbox', { name: '搜索团队插件...' }), 'zzz_no_match_999');

    expect(screen.getByText('没有匹配的插件')).toBeInTheDocument();
    expect(document.querySelector('[data-plugin-card="browser"]')).not.toBeInTheDocument();
    expect(teamTab.textContent?.match(/\d+/)?.[0]).toBe(baselineCount);
  });

  it('renders browser as enabled from the shared status and keeps needs_config switches off in the hub', async () => {
    render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={[]}
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('[data-plugin-card="browser"]')).toBeInTheDocument();
    });

    const browserCard = document.querySelector('[data-plugin-card="browser"]') as HTMLElement;
    expect(within(browserCard).getByText('已启用')).toBeInTheDocument();
    expect(within(browserCard).queryByText('需配置')).not.toBeInTheDocument();

    const mailCard = document.querySelector('[data-plugin-card="mail"]') as HTMLElement;
    expect(within(mailCard).getByText('需配置')).toBeInTheDocument();
    expect(within(mailCard).getByRole('switch', { name: /邮箱连接器/ })).toHaveAttribute(
      'aria-checked',
      'false',
    );
  });

  it('routes a needs_config card switch click into configuration instead of persisting an enable toggle', async () => {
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
      expect(document.querySelector('[data-plugin-card="feishu"]')).toBeInTheDocument();
    });
    const feishuCard = document.querySelector('[data-plugin-card="feishu"]') as HTMLElement;
    const toggle = within(feishuCard).getByRole('switch', { name: /飞书/ });
    expect(toggle).toHaveAttribute('aria-checked', 'false');

    await user.click(toggle);

    expect(mocks.toggleUnifiedPlugin).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toHaveAttribute('data-plugin-detail-drawer', 'feishu');
  });

  it('renders a Toggle switch for the Plaud recording connector and toggles it globally', async () => {
    const user = userEvent.setup();
    const plaud: UnifiedPluginView = {
      id: 'plaud',
      name: 'Plaud 录音连接器',
      description: '同步 Plaud 录音的摘要与转写到记录',
      category: 'official',
      origin: 'official',
      enabled: true,
      effectiveEnabled: true,
      protected: true,
      status: 'ready',
      capabilities: { skills: [], commands: [], mcpServers: [], cliTools: [], hooks: [] },
      developerMeta: { wrapperKind: 'bundle' },
    };
    mocks.fetchUnifiedPlugins.mockResolvedValue({
      success: true,
      plugins: [...buildSamplePlugins(), plaud],
    });
    render(
      <PluginsHubPage
        mcpServers={[]}
        officialEnabledIds={[]}
        onAddCustomMcp={vi.fn()}
        onEditMcp={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('[data-plugin-card="plaud"]')).toBeInTheDocument();
    });
    const plaudCard = document.querySelector('[data-plugin-card="plaud"]') as HTMLElement;
    const toggle = within(plaudCard).getByRole('switch', { name: /Plaud 录音连接器/ });
    expect(toggle).toHaveAttribute('aria-checked', 'true');

    await user.click(toggle);

    await waitFor(() =>
      expect(mocks.toggleUnifiedPlugin).toHaveBeenCalledWith({
        pluginId: 'plaud',
        enabled: false,
        scope: 'global',
      }),
    );
  });
});
