import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { renderWithTheme } from '@/test/renderWithTheme';
import { ToastProvider } from '@/components/Toast';
import {
  DEFAULT_CONFIG,
  PRESET_PROVIDERS,
  type AppConfig,
  type Project,
  type Provider,
  type ProviderVerifyStatus,
} from '@/config/types';
import { ImagePreviewProvider } from '@/context/ImagePreviewContext';
import { clearLauncherSelectionDraft } from '@/utils/launcherSelectionDraft';
import Launcher from './Launcher';

// Launcher-level regression: the quota ring must always match the model/provider
// actually shown and used, including when the saved provider is unavailable and
// the selection falls back to another provider.

const mocks = vi.hoisted(() => ({
  config: {} as AppConfig,
  projects: [] as Project[],
  providers: [] as Provider[],
  apiKeys: {} as Record<string, string>,
  providerVerifyStatus: {} as Record<string, ProviderVerifyStatus>,
  invoke: vi.fn(),
  patchProject: vi.fn(),
  patchAgentConfig: vi.fn(),
  patchAgentProjectConfig: vi.fn(),
  apiFetch: vi.fn(),
  apiGetJson: vi.fn(),
  persist: vi.fn(),
}));

const detections = {
  builtin: { installed: true },
  dsh: { installed: true, readiness: 'ready' },
  antigravity: { installed: false },
  'claude-code': { installed: true },
  codex: { installed: true },
};

function quotaReadings() {
  const now = Date.now();
  return {
    readings: [
      {
        provider: 'claude',
        windowKey: 'five_hour',
        utilization: 60,
        resetsAt: now + 3_600_000,
        status: 'allowed',
        windowMinutes: 300,
        observedAt: now,
        source: 'claude-sdk',
      },
      {
        provider: 'codex',
        windowKey: 'codex:primary',
        utilization: 25,
        resetsAt: now + 3_600_000,
        status: null,
        windowMinutes: 300,
        observedAt: now,
        source: 'codex',
      },
      {
        provider: 'antigravity',
        windowKey: 'gemini-5h',
        utilization: 85,
        resetsAt: now + 3_600_000,
        status: 'allowed',
        windowMinutes: 300,
        observedAt: now,
        source: 'antigravity-cli',
      },
    ],
  };
}

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn() }));
vi.mock('@/utils/tauriListen', () => ({ listenWithCleanup: vi.fn(async () => {}) }));
vi.mock('@/hooks/useBrowserResourceReady', () => ({ useBrowserResourceReady: () => true }));
vi.mock('@/api/persistInputOption', () => ({ persistInputOptionChange: mocks.persist }));
vi.mock('@/config/services/agentConfigService', async importOriginal => ({
  ...(await importOriginal<typeof import('@/config/services/agentConfigService')>()),
  patchAgentConfig: mocks.patchAgentConfig,
}));
vi.mock('@/api/apiFetch', () => ({
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
  apiGetJson: mocks.apiGetJson,
  apiPostJson: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => ({ config: mocks.config, projects: mocks.projects, providers: mocks.providers, apiKeys: mocks.apiKeys, isLoading: false }),
}));
vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: mocks.config,
    projects: mocks.projects,
    providers: mocks.providers,
    isLoading: false,
    error: null,
    patchProject: mocks.patchProject,
    patchAgentConfig: mocks.patchAgentConfig,
    patchAgentProjectConfig: mocks.patchAgentProjectConfig,
    touchProject: vi.fn().mockResolvedValue(undefined),
    apiKeys: mocks.apiKeys,
    providerVerifyStatus: mocks.providerVerifyStatus,
    refreshProviders: vi.fn(),
    updateConfig: vi.fn().mockResolvedValue(undefined),
  }),
}));

const workspace = '/work/alpha';

function setup(options: {
  deepseekAvailable?: boolean;
  anthropicAvailable?: boolean;
  agentExtra?: Record<string, unknown>;
} = {}) {
  const deepseek = { ...PRESET_PROVIDERS.find(p => p.id === 'deepseek')!, enabled: true } as Provider;
  const anthropic = { ...PRESET_PROVIDERS.find(p => p.id === 'anthropic-sub')!, enabled: true } as Provider;
  mocks.providers = [deepseek, anthropic];
  mocks.projects = [{
    id: 'alpha', name: 'alpha', displayName: 'Alpha', path: workspace, agentId: 'agent-1',
    lastOpened: '2026-11-23T00:00:00Z', providerId: null, permissionMode: null,
  } as unknown as Project];
  mocks.apiKeys = options.deepseekAvailable ? { deepseek: 'test-key' } : {};
  mocks.providerVerifyStatus = options.anthropicAvailable
    ? { 'anthropic-sub': { status: 'valid', verifiedAt: '2026-12-20T00:00:00.000Z' } }
    : {};
  mocks.config = {
    ...DEFAULT_CONFIG,
    defaultWorkspacePath: workspace,
    agents: [{
      id: 'agent-1', name: 'Alpha', workspacePath: workspace,
      runtime: 'builtin', runtimePreference: { family: 'integrated', id: 'claude-agent-sdk' },
      providerId: 'deepseek', model: 'deepseek-flash',
      ...options.agentExtra,
    }],
  } as unknown as AppConfig;
}

function renderLauncher() {
  return renderWithTheme(
    <ToastProvider><ImagePreviewProvider>
      <Launcher onLaunchProject={vi.fn()} isStarting={false} isActive onOpenNewAgentPanel={vi.fn()} />
    </ImagePreviewProvider></ToastProvider>,
  );
}

function quotaRingButton(): HTMLElement | null {
  return screen.queryByRole('button', { name: /Show all subscription limits/ });
}

describe('Launcher quota panel matches the displayed provider', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    clearLauncherSelectionDraft();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_detect_runtimes') return detections;
      if (command === 'cmd_kb_list') return [];
      if (command === 'cmd_subscription_quota_state') return quotaReadings();
      return undefined;
    });
    mocks.apiFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    mocks.apiGetJson.mockResolvedValue({ success: true, models: [], data: {} });
    mocks.persist.mockResolvedValue(undefined);
    await i18n.changeLanguage('en-US');
  });

  it('pairs the displayed model with the fallback provider so DeepSeek is never shown with Claude quota', async () => {
    setup({ deepseekAvailable: false, anthropicAvailable: true });
    renderLauncher();

    const modelTrigger = await screen.findByTitle('Switch model');
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('cmd_subscription_quota_state'));

    // The saved DeepSeek provider has no key, so Launcher falls back to the
    // available Claude subscription. Both the displayed model and the quota
    // must reflect that actual provider.
    await waitFor(() => expect(modelTrigger.textContent).not.toContain('DeepSeek'));
    expect(modelTrigger.textContent).toContain('Claude Sonnet 5.6');
    const ring = await screen.findByRole('button', { name: /Show all subscription limits/ });
    expect(ring.getAttribute('aria-label')).toContain('Claude');
    expect(ring.getAttribute('aria-label')).not.toContain('Codex');
    expect(ring.getAttribute('aria-label')).not.toContain('Antigravity');
  });

  it('shows no subscription quota ring when the selected DeepSeek provider is available', async () => {
    setup({ deepseekAvailable: true, anthropicAvailable: false });
    renderLauncher();

    const modelTrigger = await screen.findByTitle('Switch model');
    expect(modelTrigger.textContent).toContain('DeepSeek');
    // No subscription quota provider means the quota state is never even requested.
    expect(mocks.invoke).not.toHaveBeenCalledWith('cmd_subscription_quota_state');
    expect(quotaRingButton()).toBeNull();
  });

  it('hides the Claude quota ring in real time after switching the Launcher from Claude to DeepSeek', async () => {
    setup({ deepseekAvailable: true, anthropicAvailable: true, agentExtra: { providerId: 'anthropic-sub', model: 'claude-sonnet-5-5' } });
    renderLauncher();

    const claudeRing = await screen.findByRole('button', { name: /Show all subscription limits/ });
    expect(claudeRing.getAttribute('aria-label')).toContain('Claude');

    const modelTrigger = await screen.findByTitle('Switch model');
    expect(modelTrigger.textContent).toContain('Claude Sonnet 5.5');
    fireEvent.click(modelTrigger);
    fireEvent.click(await screen.findByRole('button', { name: 'DeepSeek' }));
    fireEvent.click(await screen.findByText('DeepSeek V4 Pro'));
    const effortBtn = document.querySelector<HTMLButtonElement>(
      '[data-reasoning-column][data-reasoning-staged="true"] button[data-effort="default"]',
    );
    if (effortBtn) fireEvent.click(effortBtn);

    await waitFor(() => expect(quotaRingButton()).toBeNull());
    expect(screen.queryByText(/Claude quota/i)).toBeNull();
  });
});
