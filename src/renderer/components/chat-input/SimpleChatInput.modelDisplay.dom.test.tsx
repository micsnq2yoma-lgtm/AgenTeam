import { CUSTOM_EVENTS } from '../../../shared/constants';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ImagePreviewProvider } from '@/context/ImagePreviewContext';
import {
  DEFAULT_APPEARANCE_MODE,
  DEFAULT_THEME_ID,
  ThemeRuntimeProvider,
} from '@/theme';
import type { Provider } from '@/config/types';
import { i18n } from '@/i18n';
import { ANTIGRAVITY_CLI_PROVIDER_ID } from '../../../shared/executionTarget';
import { CC_MODELS } from '../../../shared/types/runtime';
import SimpleChatInput from '../SimpleChatInput';
import BrandSection from '../launcher/BrandSection';
import { ToastProvider } from '../Toast';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  fetchUnifiedPlugins: vi.fn(),
  service: {
    isAvailable: true,
    importBase64Files: vi.fn(),
    copyPaths: vi.fn(),
    addGitignore: vi.fn(),
    prepareUserImageAttachments: vi.fn(),
    searchFiles: vi.fn(),
    searchFilesPage: vi.fn(),
    listSlashCommands: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock('@/api/unifiedPlugins', () => ({ fetchUnifiedPlugins: mocks.fetchUnifiedPlugins }));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));

vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => ({
    config: { chatSendShortcut: 'enter' },
    projects: [],
    managedCodexModelCatalogStatus: 'ready',
  }),
}));

vi.mock('@/hooks/useWorkspaceFileService', () => ({
  useWorkspaceFileService: () => mocks.service,
}));

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: { chatSendShortcut: 'enter' },
    projects: [],
    providers: [],
    apiKeys: {},
    providerVerifyStatus: {},
    refreshConfig: vi.fn(),
    patchProject: vi.fn(),
  }),
}));

const builtinProvider = {
  id: 'anthropic-sub',
  name: 'Anthropic',
  vendor: 'Anthropic',
  cloudProvider: '官方',
  type: 'subscription',
  primaryModel: 'claude-sonnet-4-6',
  isBuiltin: true,
  config: {},
  models: [
    { model: 'claude-sonnet-4-6', modelName: 'Claude Sonnet 4.6' },
    { model: 'claude-opus-4-6', modelName: 'Claude Opus 4.6' },
  ],
} as Provider;

const antigravityColdCatalog = [
  { value: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)' },
  { value: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)' },
  { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
  { value: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)' },
  { value: 'claude-opus-5-5-high', displayName: 'Claude Opus 5.5 (High)' },
];

function renderChatInput(props: Partial<React.ComponentProps<typeof SimpleChatInput>>) {
  return render(
    <ToastProvider>
      <ImagePreviewProvider>
        <SimpleChatInput
          isLoading={false}
          onSend={vi.fn()}
          {...props}
        />
      </ImagePreviewProvider>
    </ToastProvider>,
  );
}

describe('Model trigger button display name consistency', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('zh-CN');
  });

  it.each([undefined, 'claude-sonnet-4-6'])('uses the Codex vendor despite builtin model %s', selectedModel => {
    renderChatInput({
      runtime: 'codex', usesExternalRuntimeControls: true, provider: builtinProvider, selectedModel,
      runtimeModels: [{ value: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', isDefault: true }],
      onModelChange: vi.fn(),
    });
    const trigger = screen.getByTitle('切换模型');
    expect(trigger.querySelector('[data-vendor]')).toHaveAttribute('data-vendor', 'openai');
    expect(trigger).toHaveTextContent('GPT-6.3-Astra');
  });

  it.each([
    ['codex', 'Codex CLI', 'Codex subscription', 'Anthropic', 'openai'],
    ['claude-code', 'Claude Code', 'Anthropic', 'Codex subscription', 'claude'],
  ] as const)('keeps only the active %s CLI and unrelated subscriptions', (runtime, cli, duplicate, other, vendor) => {
    const codex = {
      ...builtinProvider, id: 'codex-sub', name: 'Codex subscription', vendor: 'OpenAI',
      runtimeReady: true, primaryModel: 'gpt-6.1-sol', models: [{ model: 'gpt-6.1-sol', modelName: 'GPT-6.1-Sol', modelSeries: 'codex' }],
    };
    const onBuiltinModelSelect = vi.fn();
    renderChatInput({
      runtime, usesExternalRuntimeControls: true, providers: [builtinProvider, codex],
      providerVerifyStatus: { 'anthropic-sub': { status: 'valid', verifiedAt: '2026-01-01' } },
      runtimeModels: runtime === 'codex'
        ? [{ value: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', isDefault: true }]
        : CC_MODELS,
      onModelChange: vi.fn(), onBuiltinModelSelect,
    });
    const trigger = screen.getByTitle('切换模型');
    expect(trigger.querySelector('[data-vendor]')).toHaveAttribute('data-vendor', vendor);
    fireEvent.click(trigger);
    expect(screen.getByTitle(cli)).toBeInTheDocument();
    expect(screen.getByTitle(other)).toBeInTheDocument();
    expect(screen.queryByTitle(duplicate)).toBeNull();
    fireEvent.click(screen.getByTitle(cli));
    if (runtime === 'codex') {
      fireEvent.click(within(document.querySelector<HTMLElement>('[data-model-list]')!).getByText('GPT-6.3-Astra'));
      expect(onBuiltinModelSelect).toHaveBeenCalledWith({ providerId: 'codex-cli', model: 'gpt-6.3-astra' });
    }
  });

  it('closes the mode menu and navigates to the default mode without an agent settings callback', () => {
    const open = vi.fn();
    window.addEventListener(CUSTOM_EVENTS.OPEN_SETTINGS, open);
    try {
      renderChatInput({ permissionMode: 'auto', onPermissionModeChange: vi.fn() });
      fireEvent.click(screen.getByTitle('切换执行模式'));
      const action = screen.getByRole('button', { name: '默认设置' });
      expect(action).toHaveAttribute('title', '默认设置');
      fireEvent.click(action);
      expect(screen.queryByTitle('默认设置')).toBeNull();
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ detail: { section: 'default-session-mode' } }));
    } finally {
      window.removeEventListener(CUSTOM_EVENTS.OPEN_SETTINGS, open);
    }
  });

  it('formats cold Antigravity slug `gemini-4-neon-medium` as `Gemini 4 Neon` before catalog loads', () => {
    renderChatInput({
      runtime: 'antigravity',
      usesExternalRuntimeControls: true,
      activeProviderGroupId: ANTIGRAVITY_CLI_PROVIDER_ID,
      selectedModel: 'gemini-4-neon-medium',
      antigravityCatalog: {
        readiness: 'ready',
        models: [],
        loading: true,
      },
      onModelChange: vi.fn(),
    });

    expect(screen.getByText('Gemini 4 Neon')).toBeInTheDocument();
    expect(screen.getByTitle('切换模型').querySelector('[data-vendor]')).toHaveAttribute('data-vendor', 'gemini');
    expect(screen.queryByText(/gemini-4-neon/i)).not.toBeInTheDocument();
  });

  it('keeps Antigravity button text 100% identical to the dropdown list item after catalog loads (case-insensitive)', async () => {
    const user = userEvent.setup();
    renderChatInput({
      runtime: 'antigravity',
      usesExternalRuntimeControls: true,
      activeProviderGroupId: ANTIGRAVITY_CLI_PROVIDER_ID,
      selectedModel: 'GEMINI-4-NEON-MEDIUM',
      antigravityCatalog: {
        readiness: 'ready',
        models: antigravityColdCatalog,
      },
      onModelChange: vi.fn(),
    });

    const trigger = screen.getByRole('button', { name: 'Gemini 4 Neon' });
    expect(trigger).toBeInTheDocument();

    await user.click(trigger);
    const selectedRow = document.querySelector('[data-selected-model-row]') as HTMLElement;
    expect(selectedRow).toBeInTheDocument();
    expect(selectedRow).toHaveTextContent('Gemini 4 Neon');
  });

  it('renders Orchestrator, Codex, Claude Code, and Builtin model labels matching their catalog display names', () => {
    const { unmount } = renderChatInput({
      runtime: 'antigravity',
      usesExternalRuntimeControls: true,
      activeProviderGroupId: ANTIGRAVITY_CLI_PROVIDER_ID,
      selectedModel: 'gemini-pro-orchestrator-neon',
      antigravityCatalog: { readiness: 'ready', models: [] },
      onModelChange: vi.fn(),
    });
    expect(screen.getByText('Orchestrator (Neon)')).toBeInTheDocument();
    unmount();

    const codexRender = renderChatInput({
      runtime: 'codex',
      usesExternalRuntimeControls: true,
      selectedModel: 'GPT-5.3-CODEX',
      runtimeModels: [{ value: 'gpt-5.3-codex', displayName: 'GPT-5.3-Codex', isDefault: true }],
      onModelChange: vi.fn(),
    });
    expect(screen.getByText('GPT-5.3-Codex')).toBeInTheDocument();
    codexRender.unmount();

    const ccRender = renderChatInput({
      runtime: 'claude-code',
      usesExternalRuntimeControls: true,
      selectedModel: 'SONNET',
      runtimeModels: CC_MODELS,
      onModelChange: vi.fn(),
    });
    expect(screen.getByText('Sonnet')).toBeInTheDocument();
    ccRender.unmount();

    renderChatInput({
      runtime: 'builtin',
      usesExternalRuntimeControls: false,
      provider: builtinProvider,
      providers: [builtinProvider],
      selectedModel: 'CLAUDE-SONNET-4-6',
      onModelChange: vi.fn(),
    });
    expect(screen.getByText('Claude Sonnet 4.6')).toBeInTheDocument();
  });

  it('renders formatted Antigravity model display name on Launcher BrandSection before catalog resolves', () => {
    render(
      <ThemeRuntimeProvider
        selection={{ themeId: DEFAULT_THEME_ID, appearanceMode: DEFAULT_APPEARANCE_MODE }}
      >
        <ToastProvider>
          <ImagePreviewProvider>
            <BrandSection
              isActive
              projects={[]}
              selectedProject={null}
              onSelectWorkspace={vi.fn()}
              onAddFolder={vi.fn()}
              onSend={vi.fn()}
              runtime="antigravity"
              usesExternalRuntimeControls
              activeProviderGroupId={ANTIGRAVITY_CLI_PROVIDER_ID}
              selectedModel="gemini-4-neon-medium"
              antigravityCatalog={{ readiness: 'ready', models: [], loading: true }}
              onModelChange={vi.fn()}
            />
          </ImagePreviewProvider>
        </ToastProvider>
      </ThemeRuntimeProvider>,
    );

    expect(screen.getByText('Gemini 4 Neon')).toBeInTheDocument();
    expect(screen.queryByText(/gemini-4-neon/i)).not.toBeInTheDocument();
  });

  it('renders official ModelVendorIcon beside the composer model trigger and shows compact effort without divider', () => {
    const { unmount } = renderChatInput({
      runtime: 'builtin',
      usesExternalRuntimeControls: false,
      provider: builtinProvider,
      providers: [builtinProvider],
      selectedModel: 'claude-opus-4-6',
      reasoningEffort: 'high',
      onReasoningEffortChange: vi.fn(),
      onModelChange: vi.fn(),
    });
    const trigger = screen.getByTitle('切换模型');
    expect(trigger.querySelector('[data-vendor="claude"]')).toBeInTheDocument();
    expect(trigger.querySelector('[data-vendor]')).toHaveClass('translate-y-0.5');
    expect(trigger).toHaveTextContent('Claude Opus 4.6');
    const labels = within(trigger).getByText('Claude Opus 4.6').parentElement;
    expect(labels).toBe(within(trigger).getByText('High').parentElement);
    expect(labels).toHaveClass('items-baseline', 'translate-y-px');
    expect(trigger.parentElement).toHaveClass('[&_[data-gauge=speedometer]]:translate-y-[2.5px]');
    const mode = screen.getByTitle('切换执行模式');
    expect(mode).toHaveClass('items-center');
    expect(mode.querySelector('.app-icon-chevron-up')).toBeNull();
    expect(trigger).toHaveClass('items-center');
    const chevron = trigger.querySelector('.app-icon-chevron-up');
    expect(chevron).toHaveClass('h-3.5', 'w-3.5', 'shrink-0');
    expect(chevron).toHaveAttribute('stroke-width', '1.8');
    expect(trigger.querySelector('.border-l')).toBeNull();
    unmount();

    // External runtime fallback without explicit model still renders official runtime brand icon.
    renderChatInput({
      runtime: 'codex',
      usesExternalRuntimeControls: true,
      selectedModel: undefined,
      runtimeModels: [],
      onModelChange: vi.fn(),
    });
    expect(screen.getByTitle('切换模型').querySelector('[data-vendor="openai"]')).toBeInTheDocument();
  });

  it.each([
    ['send', { isLoading: false }],
    ['stop', { isLoading: true }],
    ['stopping', { isLoading: true, sessionState: 'stopping' }],
    ['systemBusy', { isLoading: true, systemStatus: 'compacting' }],
  ] as const)('keeps the %s control at 28px with 8px corners', (state, props) => {
    const { container } = renderChatInput({ ...props, providerAvailable: true, onStop: vi.fn() });
    const button = state === 'send'
      ? container.querySelector('.composer-send')
      : screen.getByTitle(i18n.t(`chat:input.${state}`));
    expect(button).toHaveClass('size-7', 'shrink-0', 'rounded-[8px]');
    expect(button?.className).not.toMatch(/translate-y/);
    if (state === 'send' || state === 'systemBusy') {
      expect(button?.querySelector('svg')).toHaveClass('translate-y-[0.75px]');
    }
    expect(button?.closest('.toolbar-menus')).toHaveClass('py-2');
    expect(button).not.toHaveClass('rounded-full');
  });

  it('uses 3-row chat height, unified 30px borderless ghost toolbar buttons without inline plugin count, and send/stop controls', () => {
    const { rerender } = render(
      <ToastProvider>
        <ImagePreviewProvider>
          <SimpleChatInput
            mode="chat"
            isLoading={false}
            providerAvailable
            onSend={vi.fn()}
            onStop={vi.fn()}
            provider={builtinProvider}
            providers={[builtinProvider]}
            selectedModel="claude-opus-4-6"
            mcpServers={[{ id: 'mcp-a', name: 'MCP A' } as never, { id: 'mcp-b', name: 'MCP B' } as never]}
            globalMcpEnabled={['mcp-a', 'mcp-b']}
            workspaceMcpEnabled={['mcp-a', 'mcp-b']}
          />
        </ImagePreviewProvider>
      </ToastProvider>,
    );

    const textarea = screen.getByRole('textbox');
    expect(textarea).toHaveAttribute('rows', '3');

    const plusBtn = screen.getByTitle('添加上下文');
    const modeBtn = screen.getByTitle('切换执行模式');
    const toolBtn = screen.getByTitle('使用插件');
    expect(toolBtn).toHaveTextContent('插件');
    expect(toolBtn).not.toHaveTextContent('工具');
    expect(toolBtn.querySelector('.app-icon-plugin')).toBeInTheDocument();
    expect(toolBtn.querySelector('.app-icon-wrench')).not.toBeInTheDocument();
    expect(plusBtn.parentElement?.className).toContain('gap-1');
    expect(plusBtn.parentElement?.className).not.toContain('gap-1.5');

    for (const btn of [plusBtn, modeBtn, toolBtn]) {
      expect(btn.className).toContain('h-[30px]');
      expect(btn.className).toContain('rounded-[8px]');
      expect(btn.className).not.toContain('border-[var(--line-strong)]');
      expect(btn.className).not.toContain('bg-[var(--paper)]');
      expect(btn.className).toContain('text-[var(--ink-muted)]');
      expect(btn.className).toContain('hover:bg-[var(--hover-bg)]');
      expect(btn.className).toContain('hover:text-[var(--ink)]');
    }
    expect(modeBtn.className).toContain('px-2');
    expect(toolBtn.className).toContain('px-2');

    // Expanding each left toolbar button uses the same hover/open highlight as Runtime & Model buttons.
    for (const btn of [plusBtn, modeBtn, toolBtn]) {
      fireEvent.click(btn);
      expect(btn.className).toContain('bg-[var(--hover-bg)]');
      expect(btn.className).toContain('text-[var(--ink)]');
      fireEvent.click(btn);
    }

    expect(toolBtn.querySelector('[data-tool-count-badge]')).toBeNull();
    expect(toolBtn).toHaveTextContent(/^插件$/);

    const sendBtn = screen.getByTitle(/发送/);
    expect(sendBtn.querySelector('.app-icon-arrow-up')).toBeInTheDocument();

    rerender(
      <ToastProvider>
        <ImagePreviewProvider>
          <SimpleChatInput
            mode="chat"
            isLoading
            providerAvailable
            onSend={vi.fn()}
            onStop={vi.fn()}
            provider={builtinProvider}
            providers={[builtinProvider]}
            selectedModel="claude-opus-4-6"
            composerConfigLockedReason="配置已锁定"
          />
        </ImagePreviewProvider>
      </ToastProvider>,
    );
    const lockedButtons = screen.getAllByTitle('配置已锁定');
    expect(lockedButtons.length).toBeGreaterThanOrEqual(2);
    for (const lockedBtn of lockedButtons) {
      expect(lockedBtn.className).not.toContain('border-[var(--line-strong)]');
      expect(lockedBtn.className).not.toContain('bg-[var(--paper)]');
      expect(lockedBtn.className).toContain('cursor-not-allowed');
      expect(lockedBtn.className).toContain('hover:bg-transparent');
    }
    const stopBtn = screen.getByTitle('停止');
    expect(stopBtn.querySelector('[data-stop-square]')).toBeInTheDocument();
  });

  it('hosts the Launcher runtime switcher inside the model picker header and keeps the bottom bar free of a standalone runtime button', async () => {
    const user = userEvent.setup();
    const onRuntimeChange = vi.fn();
    const onRuntimeDetectAgain = vi.fn();

    render(
      <ThemeRuntimeProvider
        selection={{ themeId: DEFAULT_THEME_ID, appearanceMode: DEFAULT_APPEARANCE_MODE }}
      >
        <ToastProvider>
          <ImagePreviewProvider>
            <BrandSection
              isActive
              projects={[]}
              selectedProject={null}
              onSelectWorkspace={vi.fn()}
              onAddFolder={vi.fn()}
              onSend={vi.fn()}
              provider={builtinProvider}
              providers={[builtinProvider]}
              selectedModel="claude-sonnet-4-6"
              onModelChange={vi.fn()}
              runtimeSelectorAvailable
              activeRuntime="builtin"
              savedRuntime="builtin"
              runtimeDetections={{
                builtin: { installed: true },
                antigravity: { installed: true },
                'claude-code': { installed: true, version: '1.0.0' },
                codex: { installed: true, version: '1.0.0' },
              }}
              onRuntimeDetectAgain={onRuntimeDetectAgain}
              onRuntimeChange={onRuntimeChange}
            />
          </ImagePreviewProvider>
        </ToastProvider>
      </ThemeRuntimeProvider>,
    );

    // Bottom toolbar has no standalone runtime button
    expect(screen.queryByTitle('Runtime: AgenTeam (Claude Agent SDK)')).not.toBeInTheDocument();

    // Opening the model picker reveals the runtime switcher in place of the removed search box
    await user.click(screen.getByTitle('切换模型'));
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();

    const runtimeTrigger = screen.getByTitle('Runtime: AgenTeam (Claude Agent SDK)');
    expect(runtimeTrigger).toBeVisible();

    await user.click(runtimeTrigger);
    await user.click(screen.getByRole('button', { name: 'Codex CLI' }));
    expect(onRuntimeChange).toHaveBeenCalledExactlyOnceWith('codex');
    // Outer model picker remains open after switching runtime
    expect(document.querySelector('[data-model-picker-panel]')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '重新检测' }));
    expect(onRuntimeDetectAgain).toHaveBeenCalledOnce();
  });

  it('renders Plugins label with puzzle icon and unified plugin popover copy in zh-CN and en-US', async () => {
    const user = userEvent.setup();
    await i18n.changeLanguage('zh-CN');
    const { rerender } = render(
      <ThemeRuntimeProvider
        selection={{ themeId: DEFAULT_THEME_ID, appearanceMode: DEFAULT_APPEARANCE_MODE }}
      >
        <ToastProvider>
          <ImagePreviewProvider>
            <SimpleChatInput
              mode="chat"
              isLoading={false}
              providerAvailable
              onSend={vi.fn()}
              provider={builtinProvider}
              providers={[builtinProvider]}
              availableProviderIds={['deepseek']}
              selectedModel="deepseek-chat"
              runtime="builtin"
            />
          </ImagePreviewProvider>
        </ToastProvider>
      </ThemeRuntimeProvider>,
    );

    const zhPluginBtn = screen.getByTitle('使用插件');
    expect(zhPluginBtn).toHaveTextContent('插件');
    expect(zhPluginBtn.querySelector('.app-icon-plugin')).toBeInTheDocument();
    expect(zhPluginBtn.querySelector('.app-icon-wrench')).not.toBeInTheDocument();

    await user.click(zhPluginBtn);
    const zhPanel = document.querySelector('[data-plugin-picker-panel]') as HTMLElement;
    expect(zhPanel).toBeTruthy();
    expect(within(zhPanel).getByText('插件')).toBeVisible();
    expect(within(zhPanel).getByText('暂无插件')).toBeVisible();
    expect(within(zhPanel).getByRole('toolbar', { name: '插件分类' })).toBeVisible();
    expect(within(zhPanel).getByRole('button', { name: '管理插件' })).toBeVisible();
    await user.click(zhPluginBtn);

    await i18n.changeLanguage('en-US');
    rerender(
      <ThemeRuntimeProvider
        selection={{ themeId: DEFAULT_THEME_ID, appearanceMode: DEFAULT_APPEARANCE_MODE }}
      >
        <ToastProvider>
          <ImagePreviewProvider>
            <SimpleChatInput
              mode="launcher"
              isLoading={false}
              providerAvailable
              onSend={vi.fn()}
              provider={builtinProvider}
              providers={[builtinProvider]}
              availableProviderIds={['deepseek']}
              selectedModel="deepseek-chat"
              runtime="builtin"
            />
          </ImagePreviewProvider>
        </ToastProvider>
      </ThemeRuntimeProvider>,
    );

    const enPluginBtn = screen.getByTitle('Use plugins');
    expect(enPluginBtn).toHaveTextContent('Plugins');
    expect(enPluginBtn.querySelector('.app-icon-plugin')).toBeInTheDocument();
    await user.click(enPluginBtn);
    const enPanel = document.querySelector('[data-plugin-picker-panel]') as HTMLElement;
    expect(enPanel).toBeTruthy();
    expect(within(enPanel).getByText('Plugins')).toBeVisible();
    expect(within(enPanel).getByText('No plugins')).toBeVisible();
    expect(within(enPanel).getByRole('toolbar', { name: 'Plugin categories' })).toBeVisible();
    expect(within(enPanel).getByRole('button', { name: 'Manage plugins' })).toBeVisible();
  });
});

describe('composer popovers', () => {
  const onToggle = vi.fn(async () => ({ ok: true }));
  const onReset = vi.fn(async () => ({ ok: true }));
  const onKnowledgeToggle = vi.fn();

  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
    vi.clearAllMocks();
    mocks.fetchUnifiedPlugins.mockResolvedValue({ success: true, plugins: [{
      id: 'office', name: 'Office', description: 'Office', category: 'official', origin: 'official',
      enabled: true, effectiveEnabled: true, protected: false, status: 'ready',
      capabilities: { skills: ['officecli'], commands: [], mcpServers: [], cliTools: [], hooks: [] },
      developerMeta: { wrapperKind: 'bundle' },
    }] });
    renderChatInput({
      pluginPicker: { mode: 'session', agentId: 'agent', workspacePath: '/work', onToggle, onReset },
      knowledgeBases: [{ id: 'kb', name: '测试库' }],
      onSessionKnowledgeBaseToggle: onKnowledgeToggle,
      mode: 'chat', runtime: 'builtin', providerAvailable: true,
      provider: builtinProvider, providers: [builtinProvider],
      selectedModel: builtinProvider.primaryModel, onModelChange: vi.fn(),
    });
  });

  it('keeps category and search clicks inside the plugin picker and dismisses outside or on manage', async () => {
    const user = userEvent.setup();
    const trigger = screen.getByTitle('使用插件');
    await user.click(trigger);
    const rail = screen.getByRole('toolbar', { name: '插件分类' });
    await user.click(await screen.findByRole('switch', { name: 'Office' }));
    expect(onToggle).toHaveBeenCalledOnce();
    await user.click(screen.getByRole('switch', { name: '测试库' }));
    expect(onKnowledgeToggle).toHaveBeenCalledWith('kb', true);
    await user.click(screen.getByRole('button', { name: '恢复团队配置' }));
    expect(onReset).toHaveBeenCalledOnce();
    for (const name of [/官方插件/, /组织插件/, /MCP 工具/, /社区插件/]) {
      const category = within(rail).getByRole('button', { name });
      await user.click(category);
      expect(rail).toBeVisible();
      expect(category).toHaveAttribute('aria-pressed', 'true');
    }
    const search = screen.getByPlaceholderText('搜索插件');
    await user.type(search, 'abc');
    expect(search).toHaveValue('abc');
    await user.click(rail);
    expect(rail).toBeVisible();
    await user.click(document.body);
    expect(rail).not.toBeInTheDocument();
    await user.click(trigger);
    const manage = vi.fn();
    window.addEventListener(CUSTOM_EVENTS.OPEN_SETTINGS, manage, { once: true });
    await user.click(screen.getByRole('button', { name: '管理插件' }));
    expect(manage).toHaveBeenCalledWith(expect.objectContaining({ detail: { section: 'plugins' } }));
    expect(screen.queryByPlaceholderText('搜索插件')).toBeNull();
  });

  it('switches toolbar menus exclusively and dismisses each outside or with Escape', async () => {
    const user = userEvent.setup();
    const menus = [
      [i18n.t('chat:input.addContext'), i18n.t('chat:input.uploadFile')],
      [i18n.t('chat:input.permissionModeTitle'), i18n.t('chat:input.permissionModeHeader')],
      ['切换模型', null],
      ['使用插件', '管理插件'],
    ] as const;
    let previous: HTMLElement | undefined;
    for (const [title, content] of menus) {
      const button = screen.getByTitle(title);
      await user.click(button);
      if (previous) expect(previous).not.toBeInTheDocument();
      const findItem = () => content ? screen.queryByText(content) : document.querySelector<HTMLElement>('[data-model-picker-panel]');
      const item = findItem();
      expect(item).toBeVisible();
      await user.click(document.body);
      expect(item).not.toBeInTheDocument();
      await user.click(button);
      await user.keyboard('{Escape}');
      expect(findItem()).toBeNull();
      await user.click(button);
      previous = findItem() ?? undefined;
      expect(previous).toBeVisible();
    }
  });

  it('dismisses empty slash results and starts a fresh search at the next slash', async ({ onTestFinished }) => {
    const user = userEvent.setup();
    const input = screen.getByRole('textbox');
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    onTestFinished(() => {
      if (original) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', original);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    const empty = i18n.t('chat:input.slashCommands.noResults');
    await user.type(input, '/zzzzzz');
    expect(screen.getByText(empty)).toBeVisible();
    await user.click(document.body);
    expect(screen.queryByText(empty)).toBeNull();
    await user.type(input, ' more');
    expect(screen.queryByText(empty)).toBeNull();
    await user.type(input, ' /zzzzzz');
    expect(screen.getByText(empty)).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByText(empty)).toBeNull();
    expect(input).toHaveValue('/zzzzzz more /zzzzzz');
  });
});
