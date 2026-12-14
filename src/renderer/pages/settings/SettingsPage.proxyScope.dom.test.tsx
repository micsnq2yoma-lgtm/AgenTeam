import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n";

import { ToastProvider } from "@/components/Toast";
import { EgressRestrictionGate } from '@/components/EgressRestriction';
import { DEFAULT_CONFIG, PROXY_DEFAULTS, type AppConfig, type Provider, type Project } from "@/config/types";
import Settings from "./SettingsPage";

const settingsMocks = vi.hoisted(() => ({
  linux: false,
  statusChanged: undefined as (() => void) | undefined,
  config: {} as AppConfig,
  spaceAvailable: true,
  apiKeys: { "vision-provider": "configured-key" } as Record<string, string>,
  providerVerifyStatus: {} as Record<string, { status: 'valid' | 'invalid'; verifiedAt: string }>,
  deleteApiKey: vi.fn(),
  updateConfig: vi.fn(),
  atomicModifyConfig: vi.fn(),
  patchProxySettings: vi.fn(),
  refreshConfig: vi.fn(),
  apiPostJson: vi.fn(),
  invoke: vi.fn(),
}));

const visionProvider = {
  id: "vision-provider",
  name: "Vision Provider",
  vendor: "Test",
  cloudProvider: "模型官方",
  type: "api",
  primaryModel: "vision-model",
  isBuiltin: false,
  config: { baseUrl: "https://example.invalid" },
  models: [
    {
      model: "vision-model",
      modelName: "Vision Model",
      modelSeries: "test",
      inputModalities: ["text", "image"],
    },
  ],
} as Provider;
const stableProviders = [visionProvider,
  { ...visionProvider, id: 'codex-sub', name: 'Codex' },
  { ...visionProvider, id: 'antigravity-sub', name: 'Antigravity' },
];
const stableProjects: Project[] = [];
const configNoop = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({ invoke: settingsMocks.invoke }));
vi.mock("@/components/MonacoEditor", () => ({ default: () => null }));
vi.mock("@/components/SettingsHelperInbox", () => ({ default: () => null }));
vi.mock("@/components/UnifiedLogsPanel", () => ({
  UnifiedLogsPanel: () => null,
}));
vi.mock("@/components/WorkspaceConfigPanel", () => ({ default: () => null }));
vi.mock("@/components/GlobalPluginsPanel", () => ({ default: () => null }));
vi.mock("@/components/dev/CronTaskDebugPanel", () => ({ default: () => null }));
vi.mock("@/components/ImSettings", () => ({ BotPlatformRegistry: () => null }));
vi.mock("@/utils/debug", async () => {
  const actual = await vi.importActual<typeof import("@/utils/debug")>("@/utils/debug");
  return {
    ...actual,
    getBuildVersions: () => ({ claudeAgentSdk: "test", node: "test", tauri: "test" }),
  };
});

vi.mock("@/hooks/useConfig", () => ({
  useConfig: () => ({
    apiKeys: settingsMocks.apiKeys,
    saveApiKey: configNoop,
    deleteApiKey: settingsMocks.deleteApiKey,
    providerVerifyStatus: settingsMocks.providerVerifyStatus,
    saveProviderVerifyStatus: configNoop,
    config: settingsMocks.config,
    updateConfig: settingsMocks.updateConfig,
    patchProxySettings: settingsMocks.patchProxySettings,
    providers: stableProviders,
    projects: stableProjects,
    addProject: configNoop,
    updateProject: configNoop,
    addCustomProvider: configNoop,
    updateCustomProvider: configNoop,
    deleteCustomProvider: configNoop,
    refreshProviders: configNoop,
    savePresetCustomModels: configNoop,
    removePresetCustomModel: configNoop,
    savePrimaryModel: configNoop,
    saveProviderModelAliases: configNoop,
    refreshConfig: settingsMocks.refreshConfig,
    managedCodexRuntimeUpdateInFlight: false,
    requestManagedCodexRuntimeUpdate: configNoop,
  }),
}));

vi.mock("@/config/configService", async () => {
  const actual = await vi.importActual<typeof import("@/config/configService")>(
    "@/config/configService",
  );
  return {
    ...actual,
    atomicModifyConfig: settingsMocks.atomicModifyConfig,
    getAllMcpServers: vi.fn().mockResolvedValue([]),
    getEnabledMcpServerIds: vi.fn().mockResolvedValue([]),
  };
});

vi.mock("@/api/apiFetch", () => ({
  apiFetch: vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }),
  apiGetJson: vi.fn().mockResolvedValue({ success: true, data: {} }),
  apiPostJson: settingsMocks.apiPostJson,
}));

vi.mock("@/hooks/useSpaceBuildCapability", () => ({
  useSpaceBuildCapability: () => ({
    available: settingsMocks.spaceAvailable,
    isLoading: false,
    activeEnvironment: "production",
    environments: ["production"],
  }),
}));

vi.mock("@/hooks/useAutostart", () => ({
  useAutostart: () => ({
    isEnabled: false,
    isLoading: false,
    setAutostart: vi.fn(),
  }),
}));

vi.mock("@/hooks/useHelperAgentModelDefaults", () => ({
  useHelperAgentModelDefaults: () => ({}),
}));

vi.mock("@/theme", async () => {
  const actual = await vi.importActual<typeof import("@/theme")>("@/theme");
  return { ...actual, useResolvedTheme: () => ({ id: "warm-paper" }) };
});

vi.mock("@/api/recording", () => ({
}));


vi.mock('@/utils/desktopPlatform', () => ({
  isLinuxDesktop: () => settingsMocks.linux,
  getPlatformHiddenProviderIds: () => settingsMocks.linux ? ['codex-sub', 'antigravity-sub'] : [],
}));
vi.mock('@/utils/tauriListen', () => ({ listenWithCleanup: vi.fn(async (event, listener) => {
  if (event === 'cliproxy:changed') settingsMocks.statusChanged = listener;
}) }));


const healthyStatus = {
  policy: { mode: 'enabled', usable: true, revision: 1 },
  component: { version: '8.0.13', phase: 'installed', source: 'updated' },
  update: { phase: 'idle' },
  active: { generation: 'account-1', status: 'connected' }, candidate: null,
  instances: { active: 'running', candidate: 'stopped' }, cleanup: null,
  models: [], modelsStale: false,
};

describe('proxy scope remains user configuration', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    settingsMocks.statusChanged = undefined;
    settingsMocks.config = { ...DEFAULT_CONFIG, agents: [],
      proxySettings: { ...PROXY_DEFAULTS, enabled: true, scope: {
        mode: 'custom', generalRequests: true,
        providerIds: ['codex-sub', 'vision-provider', 'antigravity-sub', 'temporarily-unloaded'],
      } },
    };
    settingsMocks.apiPostJson.mockResolvedValue({ success: true, data: { models: [] } });
    settingsMocks.invoke.mockImplementation(async (command) => {
      if (command === 'cmd_cliproxy_status') return healthyStatus;
      if (command === 'cmd_detect_runtimes') return {
        builtin: { installed: true }, dsh: { installed: true },
        antigravity: { installed: false },
        'claude-code': { installed: false }, codex: { installed: false },
      };
      return undefined;
    });
    await i18n.changeLanguage('en-US');
  });

  it.each(['settings', 'capabilities'] as const)(
    '%s keeps selections while hidden and while CLIProxy status loads, disappears and recovers',
    async (mode) => {
      let resolveStatus!: (value: typeof healthyStatus) => void;
      const pending = new Promise<typeof healthyStatus>(resolve => { resolveStatus = resolve; });
      settingsMocks.invoke.mockImplementation(async command => command === 'cmd_cliproxy_status' ? pending : undefined);
      const view = render(<ToastProvider><Settings mode={mode} initialSection={mode === 'settings' ? 'about' : 'mcp'} isActive={false} /></ToastProvider>);
      expect(settingsMocks.patchProxySettings).not.toHaveBeenCalled();
      await act(async () => { resolveStatus(healthyStatus); });
      expect(settingsMocks.patchProxySettings).not.toHaveBeenCalled();
      settingsMocks.invoke.mockResolvedValue({ ...healthyStatus, policy: { ...healthyStatus.policy, usable: false }, active: null });
      await act(async () => { settingsMocks.statusChanged?.(); });
      expect(settingsMocks.patchProxySettings).not.toHaveBeenCalled();
      settingsMocks.invoke.mockResolvedValue(healthyStatus);
      await act(async () => { settingsMocks.statusChanged?.(); });
      view.rerender(<ToastProvider><Settings mode={mode} initialSection={mode === 'settings' ? 'about' : 'mcp'} isActive /></ToastProvider>);
      expect(settingsMocks.patchProxySettings).not.toHaveBeenCalled();
    },
  );

  it('does not rewrite a legacy provider-only scope as all while its provider is hidden', async () => {
    settingsMocks.config.proxySettings!.scope = { mode: 'custom', providerIds: ['antigravity-sub'] };
    render(<ToastProvider><Settings mode="settings" initialSection="about" isActive /></ToastProvider>);
    await act(async () => { await Promise.resolve(); });
    expect(settingsMocks.patchProxySettings).not.toHaveBeenCalled();
  });

  it('uses the configured catalog for the dialog and saves a custom selection without dropping unseen IDs', async () => {
    settingsMocks.invoke.mockImplementation(() => new Promise(() => {}));
    settingsMocks.config.proxySettings!.scope = { mode: 'custom', generalRequests: false,
      providerIds: ['antigravity-sub', 'codex-sub', 'temporarily-unloaded'] };
    render(<ToastProvider><Settings mode="settings" initialSection="proxy" isActive /></ToastProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
    expect(screen.getByRole('checkbox', { name: /antigravity-sub/ })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('checkbox', { name: /Vision Provider/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /General network requests/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(settingsMocks.patchProxySettings).toHaveBeenCalledWith({ scope: {
      mode: 'custom', generalRequests: true,
      providerIds: ['antigravity-sub', 'codex-sub', 'temporarily-unloaded', 'vision-provider'], runtimeIds: [],
    } }, ['vision-provider', 'codex-sub', 'antigravity-sub']));
  });
  it('keeps an unchanged All scope and honors explicit provider deselection', async () => {
    settingsMocks.config.proxySettings!.scope = { mode: 'all' };
    render(<ToastProvider><Settings mode="settings" initialSection="proxy" isActive /></ToastProvider>);
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(settingsMocks.patchProxySettings).toHaveBeenCalledWith({ scope: { mode: 'all' } },
      ['vision-provider', 'codex-sub', 'antigravity-sub']);
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /antigravity-sub/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(settingsMocks.patchProxySettings).toHaveBeenCalledWith({ scope: {
      mode: 'custom', generalRequests: true, providerIds: ['vision-provider', 'codex-sub'], runtimeIds: ['claude-code', 'codex', 'antigravity'],
    } }, ['vision-provider', 'codex-sub', 'antigravity-sub']);
  });

  it('uses the authenticated provider transport without a separate unverified probe in restricted mode', async () => {
    const existing = settingsMocks.invoke.getMockImplementation()!;
    settingsMocks.invoke.mockImplementation(async (command, ...args) => command === 'cmd_get_egress_restriction'
      ? { enabled: true, expectedIp: '203.0.113.4', observedIp: '203.0.113.4', state: 'matched' }
      : existing(command, ...args));
    render(<EgressRestrictionGate><ToastProvider><Settings mode="settings" initialSection="providers" isActive /></ToastProvider></EgressRestrictionGate>);
    fireEvent.click(await screen.findByTitle('Verify again'));
    await waitFor(() => expect(settingsMocks.apiPostJson).toHaveBeenCalledWith('/api/provider/verify',
      expect.objectContaining({ providerId: visionProvider.id })));
    expect(settingsMocks.invoke).not.toHaveBeenCalledWith('cmd_probe_provider_network', expect.anything());
  });

  it('does not fall back to the unverified probe while the initial restriction read is pending', async () => {
    let finishRestrictionRead!: (value: { enabled: boolean; expectedIp: string; observedIp: string; state: string }) => void;
    const existing = settingsMocks.invoke.getMockImplementation()!;
    settingsMocks.invoke.mockImplementation((command, ...args) => command === 'cmd_get_egress_restriction'
      ? new Promise(resolve => { finishRestrictionRead = resolve; })
      : existing(command, ...args));
    render(<EgressRestrictionGate><ToastProvider><Settings mode="settings" initialSection="providers" isActive /></ToastProvider></EgressRestrictionGate>);
    fireEvent.click(await screen.findByTitle('Verify again'));
    await waitFor(() => expect(settingsMocks.apiPostJson).toHaveBeenCalledWith('/api/provider/verify',
      expect.objectContaining({ providerId: visionProvider.id })));
    expect(settingsMocks.invoke).not.toHaveBeenCalledWith('cmd_probe_provider_network', expect.anything());
    await act(async () => {
      finishRestrictionRead({ enabled: true, expectedIp: '203.0.113.4', observedIp: '203.0.113.4', state: 'matched' });
    });
  });

  it('keeps the Configure proxy button outside line-clamp-2 and navigates to proxy settings on click', async () => {
    const existing = settingsMocks.invoke.getMockImplementation()!;
    settingsMocks.invoke.mockImplementation(async (command, ...args) =>
      command === 'cmd_get_egress_restriction'
        ? { enabled: false, expectedIp: '', observedIp: null, state: 'disabled' }
        : command === 'cmd_probe_provider_network'
        ? {
            ok: false,
            stage: 'network',
            kind: 'network',
            message: 'unreachable',
            detail: 'ECONNREFUSED',
            url: 'https://example.invalid',
          }
        : existing(command, ...args),
    );
    const { container } = render(
      <EgressRestrictionGate>
        <ToastProvider>
          <Settings mode="settings" initialSection="providers" isActive />
        </ToastProvider>
      </EgressRestrictionGate>,
    );
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    const visionCard = container.querySelector('[data-provider-card="vision-provider"]') as HTMLElement;
    expect(visionCard).not.toBeNull();
    const verifyBtn = visionCard.querySelector('button[title="Verify again"]') as HTMLButtonElement;
    expect(verifyBtn).not.toBeNull();
    fireEvent.click(verifyBtn);

    const proxyBtn = await screen.findByRole('button', { name: /Configure proxy|配置代理/ });
    expect(proxyBtn.closest('.line-clamp-2')).toBeNull();
    const detailBtn = visionCard.querySelector(
      'button[aria-label="Error details"], button[aria-label="错误详情"]',
    ) as HTMLButtonElement;
    expect(detailBtn).not.toBeNull();
    fireEvent.click(detailBtn);
    expect(await screen.findByText(/ECONNREFUSED/)).toBeVisible();
    fireEvent.click(proxyBtn);

    expect(await screen.findByRole('button', { name: 'Custom' })).toBeVisible();
  });

  it('never shows a green verified dot when an API key is empty despite stale valid cache, and clears via deleteApiKey on empty input', async () => {
    settingsMocks.apiKeys = { 'vision-provider': '' };
    settingsMocks.providerVerifyStatus = {
      'vision-provider': { status: 'valid', verifiedAt: '2026-12-13T00:00:00Z' },
    };
    settingsMocks.deleteApiKey.mockClear();

    const { container, rerender } = render(
      <ToastProvider>
        <Settings mode="settings" initialSection="providers" isActive />
      </ToastProvider>,
    );

    const visionCard = container.querySelector('[data-provider-card="vision-provider"]') as HTMLElement;
    expect(visionCard).not.toBeNull();
    const statusDot = visionCard.querySelector('[role="img"]') as HTMLElement;
    expect(statusDot).not.toBeNull();
    expect(statusDot.className).not.toContain('bg-[var(--success)]');
    expect(statusDot.className).toContain('bg-[var(--ink-subtle)]');
    expect(statusDot.getAttribute('aria-label')).not.toMatch(/Verified|已验证/);

    // Clearing a non-empty key delegates to deleteApiKey so stale verify status is purged
    settingsMocks.apiKeys = { 'vision-provider': 'sk-old-key' };
    rerender(
      <ToastProvider>
        <Settings mode="settings" initialSection="providers" isActive />
      </ToastProvider>,
    );
    const keyInput = visionCard.querySelector('input[type="password"]') as HTMLInputElement;
    expect(keyInput).not.toBeNull();
    fireEvent.change(keyInput, { target: { value: '' } });
    await waitFor(() => expect(settingsMocks.deleteApiKey).toHaveBeenCalledWith('vision-provider'));

    // Restore defaults for any subsequent tests
    settingsMocks.apiKeys = { 'vision-provider': 'configured-key' };
    settingsMocks.providerVerifyStatus = {};
  });
});
