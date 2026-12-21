import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { HubAccountStatus, HubSkillsState } from '@/config/services/hubAccountService';
import type { UnifiedPluginView } from '../../../shared/unifiedPlugin';
import {
  filterOrgExclusiveSkills,
  OrgPluginsSection,
  type OrgHubSkill,
} from './OrgPluginsSection';

const mocks = vi.hoisted(() => ({
  getHubAccountStatus: vi.fn(),
  joinHubTeam: vi.fn(),
  getHubSkillsState: vi.fn(),
  syncHubSkills: vi.fn(),
  installHubSkill: vi.fn(),
  listenWithCleanup: vi.fn(),
  accountApply: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: (...args: unknown[]) => mocks.listenWithCleanup(...args),
}));

vi.mock('@/config/services/hubAccountService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config/services/hubAccountService')>();
  return {
    ...actual,
    getHubAccountStatus: (...args: unknown[]) => mocks.getHubAccountStatus(...args),
    joinHubTeam: (...args: unknown[]) => mocks.joinHubTeam(...args),
    getHubSkillsState: (...args: unknown[]) => mocks.getHubSkillsState(...args),
    syncHubSkills: (...args: unknown[]) => mocks.syncHubSkills(...args),
    installHubSkill: (...args: unknown[]) => mocks.installHubSkill(...args),
  };
});

vi.mock('@/features/account/accountStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/account/accountStore')>();
  return {
    ...actual,
    accountActions: {
      apply: (...args: unknown[]) => mocks.accountApply(...args),
      refresh: vi.fn(),
    },
  };
});

vi.mock('@/features/account/LoginDialog', () => ({
  LoginDialog: ({ needsRelogin, onClose }: { needsRelogin: boolean; onClose: () => void }) => (
    <div data-testid="mock-login-dialog" data-needs-relogin={String(needsRelogin)}>
      <button type="button" onClick={onClose}>
        close-login
      </button>
    </div>
  ),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    success: (...args: unknown[]) => mocks.toastSuccess(...args),
    error: (...args: unknown[]) => mocks.toastError(...args),
    info: vi.fn(),
    warning: vi.fn(),
  }),
}));

const SIGNED_OUT_STATUS: HubAccountStatus = {
  baseUrl: 'https://agenteamhub.com',
  state: 'signedOut',
  userId: null,
  deviceId: null,
  identities: [],
  displayName: null,
  avatarSha256: null,
  generation: 1,
  teams: [],
};

const SIGNED_IN_NO_TEAMS: HubAccountStatus = {
  baseUrl: 'https://agenteamhub.com',
  state: 'signedIn',
  userId: 'user-1',
  deviceId: 'dev-1',
  identities: [{ kind: 'sms', value: '13800138000' }],
  displayName: '测试用户',
  avatarSha256: null,
  generation: 2,
  teams: [],
};

const SIGNED_IN_MULTI_TEAMS: HubAccountStatus = {
  ...SIGNED_IN_NO_TEAMS,
  generation: 3,
  teams: [
    {
      id: 'team-eent',
      slug: 'eent-anesthesia',
      name: 'EENT 麻醉科',
      role: 'member',
      joinedAt: '2026-12-01T00:00:00Z',
    },
    {
      id: 'team-core',
      slug: 'core-team',
      name: '核心团队',
      role: 'admin',
      joinedAt: '2026-12-02T00:00:00Z',
    },
    {
      id: 'team-empty',
      slug: 'empty-org',
      name: '空组织',
      role: 'member',
      joinedAt: '2026-12-03T00:00:00Z',
    },
  ],
};

function buildCatalogWithPublicAndOrgSkills(): HubSkillsState {
  const skills: OrgHubSkill[] = [
    {
      name: 'public-free-skill',
      description: '公开技能不应出现在组织插件里',
      policy: 'optional',
      currentVersion: '1.0.0',
      installedVersion: null,
      status: 'notInstalled',
      error: null,
      team: null,
    },
    {
      name: '术前评估助手',
      description: '科室内部标准流程与检验解读',
      policy: 'required',
      currentVersion: '1.2.0',
      installedVersion: '1.2.0',
      status: 'installed',
      error: null,
      team: { id: 'team-eent', slug: 'eent-anesthesia', name: 'EENT 麻醉科' },
    },
    {
      name: '手术排班与交班摘要',
      description: '组织专属技能包',
      policy: 'optional',
      currentVersion: '1.0.4',
      installedVersion: null,
      status: 'notInstalled',
      error: null,
      team: { id: 'team-eent', slug: 'eent-anesthesia', name: 'EENT 麻醉科' },
    },
    {
      name: '内部发版巡检包',
      description: '核心团队专属工作流',
      policy: 'recommended',
      currentVersion: '2.2.0',
      installedVersion: '2.1.0',
      status: 'updateAvailable',
      error: null,
      team: { id: 'team-core', slug: 'core-team', name: '核心团队' },
    },
  ];
  return {
    trustedKeys: true,
    checkedAt: 1700000000,
    skills,
    lastError: null,
  };
}

describe('filterOrgExclusiveSkills', () => {
  it('excludes public skills (team: null) and returns empty when user joined no teams', () => {
    const catalog = buildCatalogWithPublicAndOrgSkills().skills as OrgHubSkill[];
    expect(filterOrgExclusiveSkills(catalog, [])).toEqual([]);

    const filtered = filterOrgExclusiveSkills(catalog, SIGNED_IN_MULTI_TEAMS.teams ?? []);
    expect(filtered.map((item) => item.skill.name)).toEqual([
      '术前评估助手',
      '手术排班与交班摘要',
      '内部发版巡检包',
    ]);
    expect(filtered.find((item) => item.skill.name === 'public-free-skill')).toBeUndefined();
  });

  it('never counts orphans or departed owners under the remaining team', () => {
    const team = SIGNED_IN_MULTI_TEAMS.teams![0];
    const base = { name: 'orphan', policy: 'required', status: 'notInCatalog', description: '' } as OrgHubSkill;
    expect(filterOrgExclusiveSkills([base, { ...base, name: 'a', team: { id: 'left', slug: 'left', name: team.name } }], [team])).toEqual([]);
  });

  it('uses Hub visibility to keep public plugins out and organization plugins in', () => {
    const catalog: OrgHubSkill[] = [
      {
        name: 'literature',
        displayName: '学术文献',
        description: '公开官方插件',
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
        description: '组织专属',
        policy: 'required',
        visibility: 'team',
        team: { id: 'team-eent', slug: 'eent-anesthesia', name: 'EENT 麻醉科' },
        currentVersion: '1.2.0',
        installedVersion: null,
        status: 'notInstalled',
        error: null,
      },
      {
        name: 'legacy-team-skill',
        description: '旧目录仅标明团队可见',
        policy: 'optional',
        visibility: 'team',
        currentVersion: '1.0.0',
        installedVersion: null,
        status: 'notInstalled',
        error: null,
      },
    ];

    const filtered = filterOrgExclusiveSkills(catalog, SIGNED_IN_MULTI_TEAMS.teams ?? []);
    expect(filtered.map((item) => item.skill.name)).toEqual([
      'eentmzk-pbs',
    ]);
    expect(filtered[0].teamId).toBe('team-eent');
    expect(filtered.some(item => item.skill.name === 'legacy-team-skill')).toBe(false);
  });
});

describe('OrgPluginsSection', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('zh-CN');
    mocks.listenWithCleanup.mockResolvedValue(() => {});
  });

  it('shows sign-in join card when signed out, never fetches skills, and opens LoginDialog on click', async () => {
    const user = userEvent.setup();
    const onCount = vi.fn();
    mocks.getHubAccountStatus.mockResolvedValue(SIGNED_OUT_STATUS);

    render(<OrgPluginsSection onOrgPluginCountChange={onCount} />);

    expect(await screen.findByText('输入组织码获取组织专属插件')).toBeInTheDocument();
    expect(screen.getByText('需登录账号')).toBeInTheDocument();
    expect(mocks.getHubSkillsState).not.toHaveBeenCalled();
    expect(onCount).toHaveBeenLastCalledWith(null);

    await user.click(screen.getByRole('button', { name: '登录账号' }));
    expect(screen.getByTestId('mock-login-dialog')).toHaveAttribute('data-needs-relogin', 'false');
  });

  it('handles join errors and unlocks org plugins after joining with a valid organization code', async () => {
    const user = userEvent.setup();
    const onCount = vi.fn();
    mocks.getHubAccountStatus.mockResolvedValue(SIGNED_IN_NO_TEAMS);
    mocks.syncHubSkills.mockResolvedValue(buildCatalogWithPublicAndOrgSkills());

    render(<OrgPluginsSection onOrgPluginCountChange={onCount} />);

    const input = await screen.findByRole('textbox', { name: '输入组织码' });
    const joinBtn = screen.getByRole('button', { name: '加入组织' });
    expect(joinBtn).toBeDisabled();
    expect(mocks.getHubSkillsState).not.toHaveBeenCalled();

    // Error mapping verification
    const errorCases: Array<[string, string]> = [
      ['invalid_team_code', '组织码无效或已过期'],
      ['already_team_member', '已在该组织中'],
      ['rate_limited', '操作太频繁，请稍后再试'],
      ['needs_relogin', '登录已失效，请重新登录'],
      ['network', '无法连接 AgenTeam 服务器，请检查网络或代理'],
    ];

    for (const [code, expectedMessage] of errorCases) {
      mocks.joinHubTeam.mockRejectedValueOnce({ code, message: code });
      await user.clear(input);
      await user.type(input, 'CODE-TEST-0001');
      await user.click(joinBtn);
      expect(await screen.findByRole('alert')).toHaveTextContent(expectedMessage);
      expect(mocks.toastError).toHaveBeenCalledWith(expectedMessage);
    }

    // Successful join transitions to State B and refreshes org skills
    mocks.joinHubTeam.mockResolvedValueOnce(SIGNED_IN_MULTI_TEAMS);
    await user.clear(input);
    await user.type(input, 'EENT-2026-8888');
    await user.click(joinBtn);

    await waitFor(() => {
      expect(mocks.joinHubTeam).toHaveBeenLastCalledWith('EENT-2026-8888');
      expect(mocks.syncHubSkills).toHaveBeenCalled();
    });
    expect(await screen.findByText('术前评估助手')).toBeInTheDocument();
    expect(screen.queryByText('public-free-skill')).not.toBeInTheDocument();
    expect(onCount).toHaveBeenLastCalledWith(3);
  });

  it('filters by org pills and search query, supports inline add-org-code, get/update, and local toggle', async () => {
    const user = userEvent.setup();
    const onTogglePlugin = vi.fn();
    const onCatalogChanged = vi.fn();
    const installedLocal: UnifiedPluginView[] = [
      {
        id: 'skill:术前评估助手',
        name: '术前评估助手',
        description: '科室内部标准流程与检验解读',
        category: 'custom',
        origin: 'custom',
        enabled: true,
        effectiveEnabled: true,
        protected: false,
        status: 'ready',
        capabilities: {
          skills: ['术前评估助手'],
          commands: [],
          mcpServers: [],
          cliTools: [],
          hooks: [],
        },
        developerMeta: { wrapperKind: 'single-skill' },
      },
    ];

    mocks.getHubAccountStatus.mockResolvedValue(SIGNED_IN_MULTI_TEAMS);
    mocks.getHubSkillsState.mockResolvedValue(buildCatalogWithPublicAndOrgSkills());
    mocks.installHubSkill.mockResolvedValue({
      ...buildCatalogWithPublicAndOrgSkills(),
      skills: (buildCatalogWithPublicAndOrgSkills().skills as OrgHubSkill[]).map((s) =>
        s.name === '手术排班与交班摘要'
          ? { ...s, status: 'installed' as const, installedVersion: '1.0.4' }
          : s,
      ),
    });

    const { rerender } = render(
      <OrgPluginsSection
        searchQuery=""
        installedPlugins={installedLocal}
        onTogglePlugin={onTogglePlugin}
        onPluginCatalogChanged={onCatalogChanged}
      />,
    );

    expect(await screen.findByText('术前评估助手')).toBeInTheDocument();
    expect(screen.getByText('手术排班与交班摘要')).toBeInTheDocument();
    expect(screen.getByText('内部发版巡检包')).toBeInTheDocument();
    expect(screen.queryByText('public-free-skill')).not.toBeInTheDocument();

    // Filter pills show per-org counts
    const pills = screen.getByRole('tablist', { name: '按所属组织筛选' });
    expect(within(pills).getByRole('tab', { name: '全部组织' })).toHaveAttribute('aria-selected', 'true');
    expect(within(pills).getByRole('tab', { name: 'EENT 麻醉科 · 2' })).toBeInTheDocument();
    expect(within(pills).getByRole('tab', { name: '核心团队 · 1' })).toBeInTheDocument();

    // Filter to 核心团队
    await user.click(within(pills).getByRole('tab', { name: '核心团队 · 1' }));
    expect(screen.getByText('内部发版巡检包')).toBeInTheDocument();
    expect(screen.queryByText('术前评估助手')).not.toBeInTheDocument();

    // Filter to 空组织 -> empty state
    await user.click(within(pills).getByRole('tab', { name: '空组织' }));
    expect(screen.getByText('当前组织暂无专属插件')).toBeInTheDocument();

    // Back to 全部组织 -> test Get button + toggle switch
    await user.click(within(pills).getByRole('tab', { name: '全部组织' }));
    await user.click(screen.getByRole('button', { name: '获取 手术排班与交班摘要' }));
    await waitFor(() => {
      expect(mocks.installHubSkill).toHaveBeenCalledWith('手术排班与交班摘要');
      expect(onCatalogChanged).toHaveBeenCalledTimes(1);
    });

    // Toggle installed local skill switch
    await user.click(screen.getByRole('switch', { name: '切换 术前评估助手' }));
    expect(onTogglePlugin).toHaveBeenCalledWith(installedLocal[0], false);

    // Inline "+ 输入组织码" joins another organization
    await user.click(screen.getByRole('button', { name: '输入组织码' }));
    const inlineJoin = document.querySelector('[data-org-inline-join]') as HTMLElement;
    expect(inlineJoin).toBeInTheDocument();
    mocks.joinHubTeam.mockResolvedValueOnce(SIGNED_IN_MULTI_TEAMS);
    mocks.syncHubSkills.mockResolvedValueOnce(buildCatalogWithPublicAndOrgSkills());
    await user.type(within(inlineJoin).getByRole('textbox', { name: '输入组织码' }), 'NEW-ORG-9999');
    await user.click(within(inlineJoin).getByRole('button', { name: '加入组织' }));
    await waitFor(() => {
      expect(mocks.joinHubTeam).toHaveBeenCalledWith('NEW-ORG-9999');
    });
    expect(document.querySelector('[data-org-inline-join]')).not.toBeInTheDocument();

    // Search query filtering
    rerender(
      <OrgPluginsSection
        searchQuery="发版"
        installedPlugins={installedLocal}
        onTogglePlugin={onTogglePlugin}
        onPluginCatalogChanged={onCatalogChanged}
      />,
    );
    expect(screen.getByText('内部发版巡检包')).toBeInTheDocument();
    expect(screen.queryByText('术前评估助手')).not.toBeInTheDocument();
  });

  it('renders displayName and safe iconUrl with fallback on load error, rejects unsafe schemes, and searches by displayName', async () => {
    const user = userEvent.setup();
    const richCatalog: HubSkillsState = {
      trustedKeys: true,
      checkedAt: 1_700_000_000_000,
      lastError: null,
      skills: [
        {
          name: 'eentmzk-pbs',
          displayName: '麻醉科排班系统',
          description: '排班查询与值班提醒',
          iconUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
          policy: 'optional',
          currentVersion: '1.0.0',
          installedVersion: null,
          status: 'notInstalled',
          error: null,
          teamId: 'team-eent',
        },
        {
          name: 'unsafe-icon-skill',
          displayName: '非法图标测试',
          description: 'desc',
          iconUrl: 'javascript:alert(1)',
          policy: 'optional',
          currentVersion: '1.0.0',
          installedVersion: null,
          status: 'notInstalled',
          error: null,
          teamId: 'team-eent',
        },
        {
          name: 'legacy-slug-skill',
          description: 'no displayName or iconUrl',
          policy: 'optional',
          currentVersion: '1.0.0',
          installedVersion: null,
          status: 'notInstalled',
          error: null,
          teamId: 'team-eent',
        },
      ] as OrgHubSkill[],
    };

    mocks.getHubAccountStatus.mockResolvedValue(SIGNED_IN_MULTI_TEAMS);
    mocks.getHubSkillsState.mockResolvedValue(richCatalog);
    mocks.installHubSkill.mockResolvedValue(richCatalog);

    const { rerender } = render(<OrgPluginsSection />);

    // 1. displayName is rendered instead of slug, and safe iconUrl renders an <img>
    expect(await screen.findByText('麻醉科排班系统')).toBeInTheDocument();
    const pbsCard = document.querySelector('[data-org-plugin-card="eentmzk-pbs"]') as HTMLElement;
    expect(pbsCard).toHaveClass('h-16', 'rounded-lg', 'shadow-xs');
    expect(pbsCard).not.toHaveClass('transition-all');
    const pbsImg = within(pbsCard).getByRole('img', { name: '麻醉科排班系统' });
    expect(pbsImg).toHaveAttribute('src', expect.stringMatching(/^data:image\/png;base64,/));

    // Clicking Get still invokes installHubSkill with canonical slug name
    await user.click(screen.getByRole('button', { name: '获取 麻醉科排班系统' }));
    await waitFor(() => expect(mocks.installHubSkill).toHaveBeenCalledWith('eentmzk-pbs'));

    // 2. Image error falls back cleanly to initial letter badge
    fireEvent.error(pbsImg);
    expect(within(pbsCard).queryByRole('img')).toBeNull();
    expect(pbsCard.querySelector('[data-org-plugin-badge="eentmzk-pbs"]')).toHaveTextContent('麻');

    // 3. Unsafe javascript: scheme is ignored and falls back to initial letter badge
    const unsafeCard = document.querySelector('[data-org-plugin-card="unsafe-icon-skill"]') as HTMLElement;
    expect(within(unsafeCard).queryByRole('img')).toBeNull();
    expect(unsafeCard.querySelector('[data-org-plugin-badge="unsafe-icon-skill"]')).toHaveTextContent('非');

    // 4. Legacy entry without displayName/iconUrl stays backward-compatible
    const legacyCard = document.querySelector('[data-org-plugin-card="legacy-slug-skill"]') as HTMLElement;
    expect(within(legacyCard).getByText('legacy-slug-skill')).toBeInTheDocument();
    expect(legacyCard.querySelector('[data-org-plugin-badge="legacy-slug-skill"]')).toHaveTextContent('L');

    // 5. Search matches displayName
    rerender(<OrgPluginsSection searchQuery="麻醉科排班" />);
    expect(screen.getByText('麻醉科排班系统')).toBeInTheDocument();
    expect(screen.queryByText('legacy-slug-skill')).not.toBeInTheDocument();
  });

  it('uses unified 3-column compact h-16 card layout without verbose description prose or redundant installed badge', async () => {
    const installedLocal: UnifiedPluginView[] = [
      {
        id: 'skill:术前评估助手',
        name: '术前评估助手',
        description: '科室内部标准流程与检验解读',
        category: 'custom',
        origin: 'organization',
        enabled: true,
        effectiveEnabled: true,
        protected: false,
        status: 'ready',
        capabilities: {
          skills: ['术前评估助手'],
          commands: [],
          mcpServers: [],
          cliTools: [],
          hooks: [],
        },
        developerMeta: { wrapperKind: 'single-skill', source: 'hub-org' },
      },
    ];

    mocks.getHubAccountStatus.mockResolvedValue(SIGNED_IN_MULTI_TEAMS);
    mocks.getHubSkillsState.mockResolvedValue(buildCatalogWithPublicAndOrgSkills());

    render(<OrgPluginsSection installedPlugins={installedLocal} onTogglePlugin={vi.fn()} />);

    expect(await screen.findByText('术前评估助手')).toBeInTheDocument();

    // 1. Unified 3-column responsive grid matching Team Plugins
    const list = document.querySelector('[data-org-plugins-list]') as HTMLElement;
    expect(list).toHaveClass('grid', 'grid-cols-1', 'md:grid-cols-2', 'lg:grid-cols-3');

    // 2. Unified h-16 card height, 36px icon slot, and hover title tooltip
    const installedCard = document.querySelector('[data-org-plugin-card="术前评估助手"]') as HTMLElement;
    expect(installedCard).toHaveClass('h-16');
    expect(installedCard).toHaveAttribute('title', '科室内部标准流程与检验解读');
    const iconSlot = installedCard.querySelector('[data-org-plugin-badge="术前评估助手"]') as HTMLElement;
    expect(iconSlot).toHaveClass('h-9', 'w-9');

    // 3. No verbose description / version prose plastered on card face, no redundant "已安装" badge
    expect(within(installedCard).queryByText(/科室内部标准流程与检验解读/)).toBeNull();
    expect(within(installedCard).queryByText(/v1\.2\.0/)).toBeNull();
    expect(within(installedCard).queryByText('已安装')).toBeNull();

    // 4. Unified semantic status dot + concise status word
    expect(installedCard.querySelector('[data-org-plugin-status-dot="ready"]')).toBeInTheDocument();
    expect(within(installedCard).getByText(/已启用/)).toBeInTheDocument();

    const notInstalledCard = document.querySelector('[data-org-plugin-card="手术排班与交班摘要"]') as HTMLElement;
    expect(within(notInstalledCard).queryByText(/组织专属技能包/)).toBeNull();
    expect(notInstalledCard.querySelector('[data-org-plugin-status-dot="disabled"]')).toBeInTheDocument();
    expect(within(notInstalledCard).getByText(/未安装/)).toBeInTheDocument();
  });

  it('opens detail drawer when clicking installed org card, without triggering when clicking switch or update button', async () => {
    const user = userEvent.setup();
    const onSelectPlugin = vi.fn();
    const onTogglePlugin = vi.fn();
    const installedLocal: UnifiedPluginView[] = [
      {
        id: 'skill:内部发版巡检包',
        name: '内部发版巡检包',
        description: '核心团队专属工作流',
        category: 'custom',
        origin: 'organization',
        enabled: true,
        effectiveEnabled: true,
        protected: false,
        status: 'ready',
        capabilities: {
          skills: ['内部发版巡检包'],
          commands: [],
          mcpServers: [],
          cliTools: [],
          hooks: [],
        },
        developerMeta: { wrapperKind: 'single-skill', source: 'hub-org' },
      },
    ];

    mocks.getHubAccountStatus.mockResolvedValue(SIGNED_IN_MULTI_TEAMS);
    mocks.getHubSkillsState.mockResolvedValue(buildCatalogWithPublicAndOrgSkills());
    mocks.installHubSkill.mockResolvedValue(buildCatalogWithPublicAndOrgSkills());

    render(
      <OrgPluginsSection
        installedPlugins={installedLocal}
        onTogglePlugin={onTogglePlugin}
        onSelectPlugin={onSelectPlugin}
      />,
    );

    const card = (await screen.findByText('内部发版巡检包')).closest('[data-org-plugin-card]') as HTMLElement;

    // Clicking switch or update button must NOT trigger card click (onSelectPlugin)
    await user.click(within(card).getByRole('switch', { name: '切换 内部发版巡检包' }));
    expect(onTogglePlugin).toHaveBeenCalledWith(installedLocal[0], false);
    expect(onSelectPlugin).not.toHaveBeenCalled();

    await user.click(within(card).getByRole('button', { name: '更新 内部发版巡检包' }));
    expect(mocks.installHubSkill).toHaveBeenCalledWith('内部发版巡检包');
    expect(onSelectPlugin).not.toHaveBeenCalled();

    // Clicking the card body opens detail drawer
    await user.click(card);
    expect(onSelectPlugin).toHaveBeenCalledTimes(1);
    expect(onSelectPlugin).toHaveBeenCalledWith(installedLocal[0]);
  });

  it('handles keyboard Enter/Space on card itself without intercepting inner switch or update button', async () => {
    const user = userEvent.setup();
    const onSelectPlugin = vi.fn();
    const onTogglePlugin = vi.fn();
    const installedLocal: UnifiedPluginView[] = [
      {
        id: 'skill:内部发版巡检包',
        name: '内部发版巡检包',
        description: '核心团队专属工作流',
        category: 'custom',
        origin: 'organization',
        enabled: true,
        effectiveEnabled: true,
        protected: false,
        status: 'ready',
        capabilities: {
          skills: ['内部发版巡检包'],
          commands: [],
          mcpServers: [],
          cliTools: [],
          hooks: [],
        },
        developerMeta: { wrapperKind: 'single-skill', source: 'hub-org' },
      },
    ];

    mocks.getHubAccountStatus.mockResolvedValue(SIGNED_IN_MULTI_TEAMS);
    mocks.getHubSkillsState.mockResolvedValue(buildCatalogWithPublicAndOrgSkills());
    mocks.installHubSkill.mockResolvedValue(buildCatalogWithPublicAndOrgSkills());

    render(
      <OrgPluginsSection
        installedPlugins={installedLocal}
        onTogglePlugin={onTogglePlugin}
        onSelectPlugin={onSelectPlugin}
      />,
    );

    const card = (await screen.findByText('内部发版巡检包')).closest('[data-org-plugin-card]') as HTMLElement;

    // 1. Focus on PluginSwitch -> Space toggles switch and does NOT open detail drawer
    const toggleSwitch = within(card).getByRole('switch', { name: '切换 内部发版巡检包' });
    toggleSwitch.focus();
    await user.keyboard(' ');
    expect(onTogglePlugin).toHaveBeenCalledWith(installedLocal[0], false);
    expect(onSelectPlugin).not.toHaveBeenCalled();

    // 2. Focus on Update button -> Enter triggers update and does NOT open detail drawer
    const updateBtn = within(card).getByRole('button', { name: '更新 内部发版巡检包' });
    updateBtn.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(mocks.installHubSkill).toHaveBeenCalledWith('内部发版巡检包'));
    expect(onSelectPlugin).not.toHaveBeenCalled();

    // 3. Focus on card itself -> Enter and Space open detail drawer
    card.focus();
    await user.keyboard('{Enter}');
    expect(onSelectPlugin).toHaveBeenCalledTimes(1);
    expect(onSelectPlugin).toHaveBeenLastCalledWith(installedLocal[0]);

    card.focus();
    await user.keyboard(' ');
    expect(onSelectPlugin).toHaveBeenCalledTimes(2);
  });
});
