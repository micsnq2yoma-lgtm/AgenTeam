import { useRef, useState } from 'react';
import { render, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { ToastProvider } from '@/components/Toast';
import type { UnifiedPluginView } from '../../../shared/unifiedPlugin';
import {
  ComposerPluginPickerPopover,
  type ComposerPluginPickerPopoverProps,
} from './ComposerPluginPickerPopover';

const mocks = vi.hoisted(() => ({
  fetchUnifiedPlugins: vi.fn(),
}));

vi.mock('@/features/account/useAccount', () => ({
  useAccount: () => ({ status: { state: 'signedIn', teams: [{ slug: 'eent' }] } }),
}));

vi.mock('@/api/unifiedPlugins', () => ({
  fetchUnifiedPlugins: mocks.fetchUnifiedPlugins,
}));

function plugin(overrides: Partial<UnifiedPluginView> & Pick<UnifiedPluginView, 'id' | 'name'>): UnifiedPluginView {
  return {
    description: overrides.name,
    category: 'community',
    origin: 'custom',
    enabled: true,
    effectiveEnabled: true,
    protected: false,
    capabilities: { skills: [], commands: [], mcpServers: [], cliTools: [], hooks: [] },
    status: 'ready',
    developerMeta: { wrapperKind: 'single-skill' },
    ...overrides,
  };
}

const PLUGINS: UnifiedPluginView[] = [
  plugin({
    id: 'agenteam',
    name: 'AgenTeam',
    category: 'system',
    origin: 'system-core',
    protected: true,
    developerMeta: { wrapperKind: 'system' },
  }),
  plugin({
    id: 'office',
    name: 'Office 文档生成',
    category: 'official',
    origin: 'official',
    capabilities: { skills: ['officecli'], commands: [], mcpServers: [], cliTools: ['officecli'], hooks: [] },
    developerMeta: { wrapperKind: 'bundle' },
  }),
  plugin({
    id: 'skill:literature',
    name: '论文下载器',
    capabilities: { skills: ['literature'], commands: [], mcpServers: [], cliTools: [], hooks: [] },
    origin: 'official',
    category: 'official',
    status: 'needs_config',
  }),
  plugin({
    id: 'skill:eent-schedule',
    name: '麻醉科排班系统',
    origin: 'organization',
    developerMeta: { wrapperKind: 'single-skill', source: 'hub-org', teamSlug: 'eent' },
    projectOverrides: { state: 'enabled' },
  }),
  plugin({
    id: 'skill:departed',
    name: 'Departed organization',
    origin: 'organization',
    developerMeta: { wrapperKind: 'single-skill', source: 'hub-org', teamSlug: 'other' },
  }),
  plugin({
    id: 'mcp:feishu',
    name: '飞书',
    origin: 'marketplace',
    capabilities: { skills: [], commands: [], mcpServers: ['feishu'], cliTools: [], hooks: [] },
    developerMeta: { wrapperKind: 'mcp-service' },
  }),
  plugin({
    id: 'mcp:github',
    name: 'GitHub',
    origin: 'marketplace',
    enabled: false,
    effectiveEnabled: false,
    status: 'disabled',
    capabilities: { skills: [], commands: [], mcpServers: ['github'], cliTools: [], hooks: [] },
    developerMeta: { wrapperKind: 'mcp-service' },
  }),
];

function Harness(
  props: Omit<ComposerPluginPickerPopoverProps, 'open' | 'onClose' | 'anchorRef'> & {
    initialOpen?: boolean;
  },
) {
  const { initialOpen = true, ...rest } = props;
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(initialOpen);
  return (
    <div>
      <button ref={anchorRef} type="button" onClick={() => setOpen((value) => !value)}>
        Trigger
      </button>
      <ComposerPluginPickerPopover
        {...rest}
        open={open}
        anchorRef={anchorRef}
        onClose={() => setOpen(false)}
      />
    </div>
  );
}

function renderPicker(props: Omit<ComposerPluginPickerPopoverProps, 'open' | 'onClose' | 'anchorRef'>) {
  return render(
    <ToastProvider>
      <Harness {...props} />
    </ToastProvider>,
  );
}

describe('ComposerPluginPickerPopover', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('zh-CN');
    mocks.fetchUnifiedPlugins.mockResolvedValue({ success: true, plugins: PLUGINS });
  });

  it('renders unified category rail, counts, official stamps, and session-effective rows', async () => {
    renderPicker({
      config: {
        mode: 'session',
        agentId: 'agent-1',
        workspacePath: '/work',
        sessionSelections: {
          enabledPluginIds: [],
          mcpEnabledServers: ['feishu'],
          enabledOfficialToolIds: [],
        },
        onToggle: vi.fn(async () => ({ ok: true })),
        onReset: vi.fn(async () => ({ ok: true })),
      },
    });

    const panel = await waitFor(() => {
      const node = document.querySelector('[data-plugin-picker-panel]');
      expect(node).toBeTruthy();
      return node as HTMLElement;
    });
    await waitFor(() => expect(within(panel).getByText('Office 文档生成')).toBeVisible());
    expect(within(panel).getByText('插件（当前会话）')).toBeVisible();

    const count = within(panel).getByText(/^\d+ 已启用$/);
    expect(count).toHaveClass('bg-[var(--paper-elevated)]', 'border', 'border-[var(--line)]', 'text-[var(--ink-secondary)]');
    expect(count.className).not.toContain('success');
    expect(count.querySelector('i')).toHaveClass('bg-[var(--success)]');
    const rail = within(panel).getByRole('toolbar', { name: '插件分类' });
    expect(within(rail).getByRole('button', { name: /全部/ })).toHaveTextContent('5');
    expect(within(rail).getByRole('button', { name: /官方插件/ })).toHaveTextContent('2');
    expect(within(rail).getByRole('button', { name: /组织插件/ })).toHaveTextContent('1');
    expect(within(rail).getByRole('button', { name: /MCP 工具/ })).toHaveTextContent('2');
    expect(within(rail).getByRole('button', { name: /社区插件/ })).toHaveTextContent('0');

    const official = within(rail).getByRole('button', { name: /官方插件/ });
    expect(within(official).getByText('2')).toHaveClass('text-[var(--ink-muted)]');

    expect(within(panel).queryByText('Departed organization')).toBeNull();
    // System plugin is protected and never listed.
    expect(within(panel).queryByText('AgenTeam')).not.toBeInTheDocument();
    // Session snapshot disables GitHub (team enabled it by default).
    const github = panel.querySelector('[data-plugin-row="mcp:github"]') as HTMLElement;
    expect(within(github).getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    // Session snapshot keeps Feishu enabled.
    const feishu = panel.querySelector('[data-plugin-row="mcp:feishu"]') as HTMLElement;
    expect(within(feishu).getByRole('switch')).toHaveAttribute('aria-checked', 'true');
    // Needs-config status wins over plain enabled copy.
    expect(within(panel).getAllByText('需配置').length).toBeGreaterThan(0);
  });

  it('filters by category and search, and writes a session override on toggle', async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn(async () => ({
      ok: true,
      overrides: { enabled: ['mcp:github'] },
    }));
    renderPicker({
      config: {
        mode: 'session',
        agentId: 'agent-1',
        workspacePath: '/work',
        sessionSelections: {
          enabledPluginIds: [],
          mcpEnabledServers: ['feishu'],
          enabledOfficialToolIds: [],
        },
        onToggle,
        onReset: vi.fn(async () => ({ ok: true })),
      },
    });

    const panel = await waitFor(() => {
      const node = document.querySelector('[data-plugin-picker-panel]');
      expect(node).toBeTruthy();
      return node as HTMLElement;
    });
    await waitFor(() => expect(within(panel).getByText('飞书')).toBeVisible());

    await user.click(within(panel).getByRole('button', { name: /MCP 工具/ }));
    expect(within(panel).getByText('飞书')).toBeVisible();
    expect(within(panel).getByText('GitHub')).toBeVisible();
    expect(within(panel).queryByText('论文下载器')).not.toBeInTheDocument();

    const search = within(panel).getByPlaceholderText('搜索插件');
    await user.type(search, 'git');
    expect(within(panel).queryByText('飞书')).not.toBeInTheDocument();
    expect(within(panel).getByText('GitHub')).toBeVisible();

    const github = panel.querySelector('[data-plugin-row="mcp:github"]') as HTMLElement;
    await user.click(within(github).getByRole('switch'));
    await waitFor(() => expect(onToggle).toHaveBeenCalledWith('mcp:github', true));
    await waitFor(() => expect(within(github).getByText('会话覆盖')).toBeVisible());
  });

  it('restores the team configuration and keeps CLI-managed runtimes read-only', async () => {
    const user = userEvent.setup();
    const onReset = vi.fn(async () => ({ ok: true, overrides: {} }));
    renderPicker({
      config: {
        mode: 'session',
        agentId: 'agent-1',
        workspacePath: '/work',
        canManageExtensions: false,
        sessionOverrides: { disabled: ['mcp:feishu'] },
        onToggle: vi.fn(async () => ({ ok: true })),
        onReset,
      },
    });

    const panel = await waitFor(() => {
      const node = document.querySelector('[data-plugin-picker-panel]');
      expect(node).toBeTruthy();
      return node as HTMLElement;
    });
    await waitFor(() => expect(within(panel).getByText('飞书')).toBeVisible());

    const feishu = panel.querySelector('[data-plugin-row="mcp:feishu"]') as HTMLElement;
    expect(within(feishu).getByRole('switch')).toBeDisabled();

    await user.click(within(panel).getByRole('button', { name: '恢复团队配置' }));
    await waitFor(() => expect(onReset).toHaveBeenCalledOnce());
  });

  it('shares readiness status across entries, excludes needs_config from the enabled count, and keeps its switch off', async () => {
    const officialBase = {
      category: 'official' as const,
      origin: 'official' as const,
      protected: false,
    };
    const crossEntryPlugins: UnifiedPluginView[] = [
      plugin({
        ...officialBase,
        id: 'browser',
        name: '浏览器自动化',
        status: 'ready',
        setup: { authKind: 'binary_download' },
        capabilities: {
          skills: [],
          commands: [],
          mcpServers: ['agenteam-browser', 'playwright'],
          cliTools: [],
          hooks: [],
        },
        developerMeta: { wrapperKind: 'mcp-service' },
      }),
      plugin({
        ...officialBase,
        id: 'mail',
        name: '邮箱连接器',
        status: 'needs_config',
        setup: { authKind: 'mail_accounts' },
        capabilities: { skills: ['agenteam-mail'], commands: [], mcpServers: [], cliTools: [], hooks: [] },
        developerMeta: { wrapperKind: 'bundle' },
      }),
      plugin({
        ...officialBase,
        id: 'office',
        name: 'Office 文档生成',
        status: 'ready',
        capabilities: { skills: ['officecli'], commands: [], mcpServers: [], cliTools: ['officecli'], hooks: [] },
        developerMeta: { wrapperKind: 'bundle' },
      }),
      plugin({
        ...officialBase,
        id: 'plaud',
        name: 'Plaud 录音连接器',
        status: 'ready',
        capabilities: { skills: [], commands: [], mcpServers: [], cliTools: [], hooks: [] },
        developerMeta: { wrapperKind: 'bundle' },
      }),
      plugin({
        id: 'mcp:github',
        name: 'GitHub',
        origin: 'marketplace',
        enabled: false,
        effectiveEnabled: false,
        status: 'disabled',
        capabilities: { skills: [], commands: [], mcpServers: ['github'], cliTools: [], hooks: [] },
        developerMeta: { wrapperKind: 'mcp-service' },
      }),
    ];
    mocks.fetchUnifiedPlugins.mockResolvedValue({
      success: true,
      plugins: crossEntryPlugins,
    });

    renderPicker({
      config: {
        mode: 'session',
        agentId: 'agent-1',
        workspacePath: '/work',
        sessionSelections: {
          enabledPluginIds: [],
          mcpEnabledServers: [],
          enabledOfficialToolIds: [],
        },
        onToggle: vi.fn(async () => ({ ok: true })),
        onReset: vi.fn(async () => ({ ok: true })),
      },
    });

    const panel = await waitFor(() => {
      const node = document.querySelector('[data-plugin-picker-panel]');
      expect(node).toBeTruthy();
      return node as HTMLElement;
    });
    await waitFor(() => expect(within(panel).getByText('浏览器自动化')).toBeVisible());

    // Browser is ready on the server and has no local contradicting resource status.
    const browser = panel.querySelector('[data-plugin-row="browser"]') as HTMLElement;
    expect(within(browser).getByText('已启用')).toBeVisible();
    expect(within(browser).queryByText('需配置')).not.toBeInTheDocument();
    expect(within(browser).getByRole('switch')).toHaveAttribute('aria-checked', 'true');

    const mail = panel.querySelector('[data-plugin-row="mail"]') as HTMLElement;
    expect(within(mail).getByText('需配置')).toBeVisible();
    const mailSwitch = within(mail).getByRole('switch');
    expect(mailSwitch).toHaveAttribute('aria-checked', 'false');
    expect(mailSwitch).toBeDisabled();

    const plaud = panel.querySelector('[data-plugin-row="plaud"]') as HTMLElement;
    expect(within(plaud).getByRole('switch')).toHaveAttribute('aria-checked', 'true');

    // 5 listed (all categories visible), 3 actually ready and enabled: browser, office, plaud.
    expect(within(panel).getByText('5 个')).toBeVisible();
    expect(within(panel).getByText('3 已启用')).toBeVisible();
  });
});
