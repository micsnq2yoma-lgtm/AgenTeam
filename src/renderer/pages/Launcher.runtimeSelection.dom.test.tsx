import { resetPeerReviewPreferencesForTest } from '@/features/peer-review/peerReviewConfig';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { renderWithTheme } from '@/test/renderWithTheme';
import { ThemeRuntimeProvider } from '@/theme';
import { ToastProvider } from '@/components/Toast';
import { DEFAULT_CONFIG, MANAGED_CODEX_PROVIDER, PRESET_PROVIDERS, type AppConfig, type Project, type Provider } from '@/config/types';
import { ImagePreviewProvider } from '@/context/ImagePreviewContext';
import { clearLauncherSelectionDraft } from '@/utils/launcherSelectionDraft';
import Launcher from './Launcher';

// Page-level check of the launcher's runtime display: the saved preference versus the runtime that
// really executes the chosen model (specs/handoff/launcher-runtime-selection-design.md).

const mocks = vi.hoisted(() => ({
  config: {} as AppConfig,
  projects: [] as Project[],
  providers: [] as Provider[],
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

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn() }));
vi.mock('@/utils/tauriListen', () => ({ listenWithCleanup: vi.fn(async () => {}) }));
vi.mock('@/hooks/useBrowserResourceReady', () => ({ useBrowserResourceReady: () => true }));
vi.mock('@/api/persistInputOption', () => ({ persistInputOptionChange: mocks.persist }));
// The Runtime selector writes through the Agent service directly (not the
// useConfig hook), so the spy has to sit on the service module.
vi.mock('@/config/services/agentConfigService', async importOriginal => ({
  ...(await importOriginal<typeof import('@/config/services/agentConfigService')>()),
  patchAgentConfig: mocks.patchAgentConfig,
}));
vi.mock('@/api/apiFetch', () => ({
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
  apiGetJson: mocks.apiGetJson,
  apiPostJson: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock('@/config/services/employeeService', async importOriginal => ({
  ...(await importOriginal<typeof import('@/config/services/employeeService')>()),
  listEmployees: async () => [{
    id: 'advisor', name: 'Advisor', teamAgentId: 'agent-1', activeSessionId: 'advisor-session',
    coordinatorGuardrails: { forbidDirectCodeWrites: true },
    defaultTarget: { runtime: 'builtin', model: 'deepseek-chat', providerId: 'deepseek' },
  }, {
    id: 'advisor-2', name: 'Advisor Two', teamAgentId: 'agent-1', activeSessionId: 'advisor-session-2',
    defaultTarget: { runtime: 'builtin', model: 'deepseek-chat', providerId: 'deepseek' },
  }],
}));
vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => ({ config: mocks.config, projects: mocks.projects, providers: mocks.providers, apiKeys: { deepseek: 'key' }, isLoading: false }),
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
    apiKeys: { deepseek: 'key' },
    providerVerifyStatus: {},
    refreshProviders: vi.fn(),
    updateConfig: vi.fn().mockResolvedValue(undefined),
  }),
}));

const workspace = '/work/alpha';
function setup(agentExtra: Record<string, unknown> = {}, configExtra: Partial<AppConfig> = {}) {
  const deepseek = { ...PRESET_PROVIDERS.find(p => p.id === 'deepseek')!, enabled: true } as Provider;
  const codex = {
    ...MANAGED_CODEX_PROVIDER,
    runtimeReady: true,
    primaryModel: 'gpt-codex-1',
    models: [
      { model: 'gpt-codex-1', modelName: 'Codex One', modelSeries: 'codex' },
      { model: 'gpt-6-astra', modelName: 'GPT 6 Astra', modelSeries: 'codex' },
    ],
  } as Provider;
  mocks.providers = [deepseek, codex];
  mocks.projects = [{
    id: 'alpha', name: 'alpha', displayName: 'Alpha', path: workspace, agentId: 'agent-1',
    lastOpened: '2026-11-23T00:00:00Z', providerId: null, permissionMode: null,
  } as unknown as Project];
  mocks.config = {
    ...DEFAULT_CONFIG,
    defaultWorkspacePath: workspace,
    agents: [{
      id: 'agent-1', name: 'Alpha', workspacePath: workspace,
      runtime: 'builtin', runtimePreference: { family: 'integrated', id: 'claude-agent-sdk' },
      providerId: 'deepseek', model: 'deepseek-chat', ...agentExtra,
    }],
    ...configExtra,
  } as unknown as AppConfig;
}

function renderLauncher() {
  return renderWithTheme(
    <ToastProvider><ImagePreviewProvider>
      <Launcher onLaunchProject={vi.fn()} isStarting={false} isActive onOpenNewAgentPanel={vi.fn()} />
    </ImagePreviewProvider></ToastProvider>,
  );
}

describe('Launcher runtime display', () => {
  it('keeps the launcher review draft after rejection and retries with the same team and rounds', async () => {
    await i18n.changeLanguage('zh-CN');
    const launch = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    render(<ThemeRuntimeProvider selection={{ themeId: 'agenteam-warm', appearanceMode: 'light' }}>
      <ToastProvider><ImagePreviewProvider>
        <Launcher onLaunchProject={launch} isStarting={false} isActive onOpenNewAgentPanel={vi.fn()} />
      </ImagePreviewProvider></ToastProvider>
    </ThemeRuntimeProvider>);
    fireEvent.click(await screen.findByText('多模型评审'));
    await screen.findByTestId('peer-review-setup-card', {}, { timeout: 5000 });
    const link = screen.queryByText('关联已有顾问团队');
    if (link) fireEvent.click(link);
    fireEvent.click(await screen.findByText('关联并开启'));
    const textarea = screen.getByRole('textbox');
    fireEvent.change(textarea, { target: { value: 'review first prompt' } });
    await act(async () => {
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });
    });
    expect(launch).toHaveBeenCalledOnce();
    expect(textarea).toHaveValue('review first prompt');
    expect(screen.getByRole('button', { name: '多模型评审 · 本轮', pressed: true })).toBeVisible();

    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(2));
    for (const [, message] of launch.mock.calls) {
      expect(message).toMatchObject({
        text: 'review first prompt',
        peerReview: { teamId: 'agent-1', roundMode: 'two_round' },
      });
    }
  });
  beforeEach(async () => {
    resetPeerReviewPreferencesForTest();
    vi.clearAllMocks();
    clearLauncherSelectionDraft();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_detect_runtimes') return detections;
      if (command === 'cmd_kb_list') return [];
      return undefined;
    });
    mocks.apiFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    mocks.apiGetJson.mockResolvedValue({ success: true, models: [], data: {} });
    mocks.persist.mockResolvedValue(undefined);
    await i18n.changeLanguage('en-US');
    setup();
  });

  async function openModelPickerIfClosed() {
    if (!document.querySelector('[data-model-picker-panel]')) {
      fireEvent.click(await screen.findByTitle('Switch model'));
    }
  }
  async function findRuntimeTriggerInPicker(pattern: RegExp) {
    await openModelPickerIfClosed();
    return screen.findByTitle(pattern);
  }
  function confirmReasoningEffortIfStaged() {
    const effortBtn = document.querySelector<HTMLButtonElement>(
      '[data-reasoning-column][data-reasoning-staged="true"] button[data-effort="default"]',
    );
    if (effortBtn) {
      fireEvent.click(effortBtn);
    }
  }
  async function pickCodexModel() {
    await openModelPickerIfClosed();
    fireEvent.click(await screen.findByRole('button', { name: 'Codex (订阅)' }));
    fireEvent.click(await screen.findByText('Codex One'));
    confirmReasoningEffortIfStaged();
  }
  async function pickDeepseekModel() {
    await openModelPickerIfClosed();
    const group = screen.queryByText('DeepSeek V4 Pro') ?? (fireEvent.click(await screen.findByRole('button', { name: 'DeepSeek' })), await screen.findByText('DeepSeek V4 Pro'));
    fireEvent.click(group);
    confirmReasoningEffortIfStaged();
  }

  it('L1/L2: a Codex model shows the real executor with a single toast, persists the switch atomically, and returns on an ordinary model', async () => {
    renderLauncher();
    await findRuntimeTriggerInPicker(/Runtime: .*Claude Agent SDK/);
    await pickCodexModel();
    expect(await findRuntimeTriggerInPicker(/Runtime: .*Codex/)).toBeInTheDocument();
    expect(await screen.findByText(/runs on .*Codex/)).toBeInTheDocument();
    expect(screen.queryByTestId('launcher-runtime-execution-note')).not.toBeInTheDocument(); // no persistent label: the selector itself shows the executor
    expect(mocks.patchAgentConfig).not.toHaveBeenCalled();
    expect(mocks.patchAgentProjectConfig).not.toHaveBeenCalled();
    // The pick owns the executor: the Agent write carries the Managed Codex
    // selection so a later read cannot fall back to the previous Runtime.
    expect(mocks.persist.mock.calls.map(([args]) => args.fields)).toContainEqual(expect.objectContaining({
      runtimeBackedProviderSelection: expect.objectContaining({ providerId: 'codex-sub', model: 'gpt-codex-1' }),
    }));

    await pickDeepseekModel();
    expect(await findRuntimeTriggerInPicker(/Runtime: .*Claude Agent SDK/)).toBeInTheDocument();
    expect(await screen.findByText(/Back to .*your saved Runtime/)).toBeInTheDocument();
    expect(screen.queryByTestId('launcher-runtime-execution-note')).not.toBeInTheDocument();
    expect(mocks.patchAgentConfig).not.toHaveBeenCalled();
    // Returning to an ordinary Provider switches the saved Runtime back to the
    // Integrated one in the same atomic write.
    expect(mocks.persist.mock.calls.map(([args]) => args.fields)).toContainEqual(expect.objectContaining({
      executionRuntime: { runtime: 'builtin' },
      builtinSelection: { providerId: 'deepseek', model: expect.any(String) },
    }));
  });

  it('the runtime menu keeps marking the SAVED runtime while a Codex model shows Managed Codex on the button', async () => {
    renderLauncher();
    await findRuntimeTriggerInPicker(/Runtime: .*Claude Agent SDK/);
    await pickCodexModel();
    fireEvent.click(await findRuntimeTriggerInPicker(/Runtime: .*Codex/));
    const runtimeMenu = document.querySelector('[data-runtime-selector-menu]') as HTMLElement;
    const rows = within(runtimeMenu).getAllByRole('button').filter(b => b.hasAttribute('aria-pressed'));
    const marked = rows.filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.textContent);
    expect(marked).toHaveLength(1);
    expect(marked[0]).toMatch(/Claude Agent SDK/);
    expect(marked[0]).not.toMatch(/Codex/);
  });

  it('L4: the Runtime selector is authoritative — choosing the saved Runtime clears the model that chose another executor', async () => {
    renderLauncher();
    await findRuntimeTriggerInPicker(/Runtime: .*Claude Agent SDK/);
    await pickCodexModel();
    await screen.findByText(/runs on .*Codex/);
    mocks.persist.mockClear();
    fireEvent.click(await findRuntimeTriggerInPicker(/Runtime: .*Codex/));
    const runtimeMenu = document.querySelector('[data-runtime-selector-menu]') as HTMLElement;
    fireEvent.click(within(runtimeMenu).getByRole('button', { name: /Claude Agent SDK/ }));
    await vi.waitFor(() => expect(mocks.patchAgentConfig).toHaveBeenCalledWith('agent-1', { runtime: 'builtin' }));
    // The Managed Codex model is dropped, so the picker re-seeds from the chosen Runtime.
    expect(await findRuntimeTriggerInPicker(/Runtime: .*Claude Agent SDK/)).toBeInTheDocument();
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it('L8: an external CLI preference is displayed as saved', async () => {
    setup({ runtime: 'claude-code', runtimePreference: { family: 'external', id: 'claude-code' }, providerId: undefined, model: undefined });
    renderLauncher();
    expect(await findRuntimeTriggerInPicker(/Runtime: .*Claude/)).toBeInTheDocument();
    expect(screen.queryByTestId('launcher-runtime-execution-note')).not.toBeInTheDocument();
  });

  it('L6: an inherited default Codex model shows the executor in the selector without any toast or label', async () => {
    setup({ providerId: 'codex-sub', model: 'gpt-codex-1' });
    renderLauncher();
    expect(await findRuntimeTriggerInPicker(/Runtime: .*Codex/)).toBeInTheDocument();
    expect(screen.queryByTestId('launcher-runtime-execution-note')).not.toBeInTheDocument();
    expect(screen.queryByText(/only runs on/)).not.toBeInTheDocument();
  });

  function launcherPage(props: { initialMode?: 'chat' | 'knowledge'; knowledgeModeNonce?: number; chatModeNonce?: number }) {
    return (
      <ThemeRuntimeProvider selection={{ themeId: 'agenteam-warm', appearanceMode: 'light' }}>
        <ToastProvider><ImagePreviewProvider>
          <Launcher onLaunchProject={vi.fn()} isStarting={false} isActive onOpenNewAgentPanel={vi.fn()} {...props} />
        </ImagePreviewProvider></ToastProvider>
      </ThemeRuntimeProvider>
    );
  }

  it.each(['chat', 'knowledge'] as const)('renders %s without the top mode switch', async (mode) => {
    render(launcherPage(mode === 'chat' ? {} : { initialMode: mode }));
    if (mode === 'knowledge') {
      expect(await screen.findByTestId('knowledge-home')).toBeInTheDocument();
    } else {
      expect(await screen.findByTitle('Switch model')).toBeInTheDocument();
      expect(screen.queryByTestId('knowledge-home')).toBeNull();
    }
    expect(screen.queryByTestId('mode-chat')).toBeNull();
    expect(screen.queryByTestId('mode-knowledge')).toBeNull();
    expect(screen.queryByTestId('launcher-mode-switch')).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Knowledge' })).toBeNull();
  });

  it('follows tab mode changes and gives sidebar intents priority without remounting the composer', async () => {
    const view = render(launcherPage({}));
    const composer = await screen.findByTitle('Switch model');
    view.rerender(launcherPage({ initialMode: 'knowledge' }));
    expect(await screen.findByTestId('knowledge-home')).toBeInTheDocument();
    view.rerender(launcherPage({ initialMode: 'chat' }));
    expect(screen.queryByTestId('knowledge-home')).toBeNull();
    view.rerender(launcherPage({ initialMode: 'chat', knowledgeModeNonce: 1 }));
    expect(await screen.findByTestId('knowledge-home')).toBeInTheDocument();
    expect(screen.getByTitle('Switch model')).toBe(composer);
    view.rerender(launcherPage({ initialMode: 'knowledge', chatModeNonce: 2 }));
    expect(screen.queryByTestId('knowledge-home')).toBeNull();
    expect(screen.getByTitle('Switch model')).toBe(composer);
  });

  it('renders the saved Integrated preference', async () => {
    renderLauncher();
    expect(await findRuntimeTriggerInPicker(/Runtime: .*Claude Agent SDK/)).toBeInTheDocument();
    expect(screen.queryByTestId('launcher-runtime-execution-note')).not.toBeInTheDocument();
  });

  it.each([
    ['codex', 'no-restrictions'],
    ['antigravity', 'dangerously-skip-permissions'],
    ['claude-code', 'bypassPermissions'],
  ] as const)('keeps full-autonomy equivalent when switching a new task to %s with global default fullAgency', async (targetRuntime, expectedPermissionMode) => {
    const onLaunchProject = vi.fn();
    setup(
      { runtime: 'builtin', runtimePreference: { family: 'integrated', id: 'claude-agent-sdk' } },
      { defaultPermissionMode: 'fullAgency' },
    );
    const { rerender } = renderWithTheme(
      <ToastProvider><ImagePreviewProvider>
        <Launcher onLaunchProject={onLaunchProject} isStarting={false} isActive onOpenNewAgentPanel={vi.fn()} />
      </ImagePreviewProvider></ToastProvider>,
    );
    await findRuntimeTriggerInPicker(/Runtime: .*Claude Agent SDK/);

    // Simulate switching the workspace runtime (which scrubs per-runtime runtimeConfig fields).
    setup(
      {
        runtime: targetRuntime,
        runtimePreference: { family: 'external', id: targetRuntime },
        runtimeConfig: undefined,
        providerId: undefined,
        model: undefined,
      },
      { defaultPermissionMode: 'fullAgency' },
    );
    rerender(
      <ThemeRuntimeProvider selection={{ themeId: 'agenteam-warm', appearanceMode: 'light' }}>
        <ToastProvider><ImagePreviewProvider>
          <Launcher onLaunchProject={onLaunchProject} isStarting={false} isActive onOpenNewAgentPanel={vi.fn()} />
        </ImagePreviewProvider></ToastProvider>
      </ThemeRuntimeProvider>,
    );

    const textarea = await screen.findByRole('textbox');
    fireEvent.change(textarea, { target: { value: 'run task in new runtime' } });
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

    await vi.waitFor(() => expect(onLaunchProject).toHaveBeenCalledTimes(1));
    const initialMessage = onLaunchProject.mock.calls[0]?.[1];
    expect(initialMessage?.permissionMode).toBe(expectedPermissionMode);
  });

  it('inherits an Antigravity defaultModelSelection on Launcher and sends with systemCliRuntime + runtimeModel', async () => {
    const onLaunchProject = vi.fn();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_detect_runtimes') {
        return { ...detections, antigravity: { installed: true, version: '1.0.0' } };
      }
      if (command === 'cmd_kb_list') return [];
      return undefined;
    });
    setup(
      { runtime: 'builtin', model: undefined, providerId: undefined },
      {
        defaultModelSelection: {
          providerId: 'antigravity-cli',
          model: 'gemini-4-neon-medium',
          reasoningEffort: 'high',
        },
      },
    );

    renderWithTheme(
      <ToastProvider><ImagePreviewProvider>
        <Launcher onLaunchProject={onLaunchProject} isStarting={false} isActive onOpenNewAgentPanel={vi.fn()} />
      </ImagePreviewProvider></ToastProvider>,
    );

    expect(await screen.findByText('Gemini 4 Neon')).toBeInTheDocument();
    const textarea = await screen.findByRole('textbox');
    fireEvent.change(textarea, { target: { value: 'hello antigravity default' } });
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

    await vi.waitFor(() => expect(onLaunchProject).toHaveBeenCalledTimes(1));
    const initialMessage = onLaunchProject.mock.calls[0]?.[1];
    expect(initialMessage?.systemCliRuntime).toBe('antigravity');
    expect(initialMessage?.runtimeModel).toBe('gemini-4-neon-medium');
    expect(initialMessage?.reasoningEffort).toBe('high');
  });

  it('a global default model owns the executor when the Agent declares no Runtime, even if the default environment is an external CLI', async () => {
    const onLaunchProject = vi.fn();
    setup(
      { runtime: undefined, runtimePreference: undefined, runtimeConfig: undefined, model: undefined, providerId: undefined },
      {
        defaultIntegratedRuntime: 'codex',
        defaultProviderId: 'anthropic',
        defaultModelSelection: {
          providerId: 'deepseek',
          model: 'deepseek-v4-pro',
          reasoningEffort: 'high',
        },
      },
    );

    renderWithTheme(
      <ToastProvider><ImagePreviewProvider>
        <Launcher onLaunchProject={onLaunchProject} isStarting={false} isActive onOpenNewAgentPanel={vi.fn()} />
      </ImagePreviewProvider></ToastProvider>,
    );

    // The saved preference says Codex, but the inherited default selection is
    // a builtin Provider, so the selector must show the real executor.
    expect(await findRuntimeTriggerInPicker(/Runtime: .*Claude Agent SDK/)).toBeInTheDocument();
    const modelTrigger = await screen.findByTitle('Switch model');
    expect(modelTrigger).toHaveTextContent('DeepSeek V4 Pro');
    expect(modelTrigger).toHaveTextContent('High');

    const textarea = await screen.findByRole('textbox');
    fireEvent.change(textarea, { target: { value: 'use the new global default' } });
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

    await vi.waitFor(() => expect(onLaunchProject).toHaveBeenCalledTimes(1));
    const initialMessage = onLaunchProject.mock.calls[0]?.[1];
    expect(initialMessage?.systemCliRuntime).toBeUndefined();
    expect(initialMessage?.builtinSelection).toMatchObject({
      providerId: 'deepseek',
      model: 'deepseek-v4-pro',
    });
    expect(initialMessage?.reasoningEffort).toBe('high');
  });

  it('a global Antigravity default model owns the executor even when the default environment is an external CLI', async () => {
    const onLaunchProject = vi.fn();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_detect_runtimes') {
        return { ...detections, antigravity: { installed: true, version: '1.0.0' } };
      }
      if (command === 'cmd_kb_list') return [];
      return undefined;
    });
    setup(
      { runtime: undefined, runtimePreference: undefined, runtimeConfig: undefined, model: undefined, providerId: undefined },
      {
        defaultIntegratedRuntime: 'codex',
        defaultProviderId: 'anthropic',
        defaultModelSelection: {
          providerId: 'antigravity-cli',
          model: 'gemini-4-neon-medium',
          reasoningEffort: 'high',
        },
      },
    );

    renderWithTheme(
      <ToastProvider><ImagePreviewProvider>
        <Launcher onLaunchProject={onLaunchProject} isStarting={false} isActive onOpenNewAgentPanel={vi.fn()} />
      </ImagePreviewProvider></ToastProvider>,
    );

    expect(await findRuntimeTriggerInPicker(/Runtime: .*Antigravity/)).toBeInTheDocument();
    const textarea = await screen.findByRole('textbox');
    fireEvent.change(textarea, { target: { value: 'run with the antigravity default' } });
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

    await vi.waitFor(() => expect(onLaunchProject).toHaveBeenCalledTimes(1));
    const initialMessage = onLaunchProject.mock.calls[0]?.[1];
    expect(initialMessage?.systemCliRuntime).toBe('antigravity');
    expect(initialMessage?.runtimeModel).toBe('gemini-4-neon-medium');
    expect(initialMessage?.reasoningEffort).toBe('high');
  });

  it('preserves manually selected Antigravity model and high reasoning effort across isActive toggles and unmount/remount, then clears after send commit', async () => {
    const onLaunchProject = vi.fn().mockResolvedValue(true);
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_detect_runtimes') {
        return { ...detections, antigravity: { installed: true, version: '2.4.0' } };
      }
      if (command === 'cmd_kb_list') return [];
      return undefined;
    });
    mocks.apiFetch.mockImplementation(async (url: string) => {
      if (String(url).includes('type=antigravity')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            models: [
              { value: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)', isDefault: true },
              { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
            ],
          }),
          text: async () => '',
        };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    });
    mocks.apiGetJson.mockImplementation(async (url: string) => {
      if (url.includes('type=antigravity')) {
        return {
          success: true,
          models: [
            { value: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)', isDefault: true },
            { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
          ],
        };
      }
      return { success: true, models: [], data: {} };
    });

    setup({ providerId: 'deepseek', model: 'deepseek-chat' });

    const firstView = renderWithTheme(
      <ToastProvider><ImagePreviewProvider>
        <Launcher onLaunchProject={onLaunchProject} isStarting={false} isActive onOpenNewAgentPanel={vi.fn()} />
      </ImagePreviewProvider></ToastProvider>,
    );

    // Manually switch from DeepSeek to Antigravity Gemini 4 Neon.
    await openModelPickerIfClosed();
    fireEvent.click(await screen.findByRole('button', { name: 'Antigravity' }));
    fireEvent.click(await screen.findByText('Gemini 4 Neon'));
    expect(await screen.findByText('Gemini 4 Neon')).toBeInTheDocument();

    // Switch reasoning effort to High inside the model picker.
    await openModelPickerIfClosed();
    fireEvent.click(await screen.findByRole('button', { name: /^High$|^高$/i }));

    // 1. Toggle isActive: true -> false -> true (switching to another Chat tab and back).
    firstView.rerender(
      <ThemeRuntimeProvider selection={{ themeId: 'agenteam-warm', appearanceMode: 'light' }}>
        <ToastProvider><ImagePreviewProvider>
          <Launcher onLaunchProject={onLaunchProject} isStarting={false} isActive={false} onOpenNewAgentPanel={vi.fn()} />
        </ImagePreviewProvider></ToastProvider>
      </ThemeRuntimeProvider>,
    );
    firstView.rerender(
      <ThemeRuntimeProvider selection={{ themeId: 'agenteam-warm', appearanceMode: 'light' }}>
        <ToastProvider><ImagePreviewProvider>
          <Launcher onLaunchProject={onLaunchProject} isStarting={false} isActive onOpenNewAgentPanel={vi.fn()} />
        </ImagePreviewProvider></ToastProvider>
      </ThemeRuntimeProvider>,
    );
    expect(await screen.findByText('Gemini 4 Neon')).toBeInTheDocument();

    // 2. Full unmount -> remount (switching away and reopening Launcher).
    firstView.unmount();
    const secondView = renderWithTheme(
      <ToastProvider><ImagePreviewProvider>
        <Launcher onLaunchProject={onLaunchProject} isStarting={false} isActive onOpenNewAgentPanel={vi.fn()} />
      </ImagePreviewProvider></ToastProvider>,
    );
    expect(await screen.findByText('Gemini 4 Neon')).toBeInTheDocument();

    // Send message and verify Antigravity + Gemini 4 Neon + high reasoning effort are carried.
    const textarea = await screen.findByRole('textbox');
    fireEvent.change(textarea, { target: { value: 'keep my antigravity pick' } });
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

    await vi.waitFor(() => expect(onLaunchProject).toHaveBeenCalledTimes(1));
    const initialMessage = onLaunchProject.mock.calls[0]?.[1];
    expect(initialMessage?.systemCliRuntime).toBe('antigravity');
    expect(initialMessage?.runtimeModel).toBe('gemini-4-neon');
    expect(initialMessage?.reasoningEffort).toBe('high');

    // Commit clears draft override so a subsequent remount falls back to workspace default (DeepSeek).
    const launchOptions = onLaunchProject.mock.calls[0]?.[4];
    launchOptions?.onInitialMessageCommitted?.();
    secondView.unmount();

    renderWithTheme(
      <ToastProvider><ImagePreviewProvider>
        <Launcher onLaunchProject={onLaunchProject} isStarting={false} isActive onOpenNewAgentPanel={vi.fn()} />
      </ImagePreviewProvider></ToastProvider>,
    );
    expect(await screen.findByText(/DeepSeek/)).toBeInTheDocument();
  });

  it('preserves Codex model across remount for the same workspace and resets to the new workspace default when switching workspaces', async () => {
    const betaWorkspace = '/work/beta';
    setup({ providerId: 'deepseek', model: 'deepseek-chat' });
    mocks.projects.push({
      id: 'beta',
      name: 'beta',
      displayName: 'Beta',
      path: betaWorkspace,
      agentId: 'agent-2',
      lastOpened: '2026-11-22T00:00:00Z',
      providerId: null,
      permissionMode: null,
    } as unknown as Project);
    mocks.config.agents = [
      ...(mocks.config.agents ?? []),
      {
        id: 'agent-2',
        name: 'Beta',
        workspacePath: betaWorkspace,
        runtime: 'builtin',
        runtimePreference: { family: 'integrated', id: 'claude-agent-sdk' },
        providerId: 'deepseek',
        model: 'deepseek-chat',
      } as unknown as NonNullable<AppConfig['agents']>[number],
    ];

    const firstView = renderWithTheme(
      <ToastProvider><ImagePreviewProvider>
        <Launcher
          selectedWorkspacePath={workspace}
          onLaunchProject={vi.fn()}
          isStarting={false}
          isActive
          onOpenNewAgentPanel={vi.fn()}
        />
      </ImagePreviewProvider></ToastProvider>,
    );

    await pickCodexModel();
    expect(await screen.findByText('Codex One')).toBeInTheDocument();

    // Remount on same workspace keeps Codex One.
    firstView.unmount();
    const secondView = renderWithTheme(
      <ToastProvider><ImagePreviewProvider>
        <Launcher
          selectedWorkspacePath={workspace}
          onLaunchProject={vi.fn()}
          isStarting={false}
          isActive
          onOpenNewAgentPanel={vi.fn()}
        />
      </ImagePreviewProvider></ToastProvider>,
    );
    expect(await screen.findByText('Codex One')).toBeInTheDocument();

    // Switching to another workspace initializes with Beta's default model (DeepSeek).
    secondView.rerender(
      <ThemeRuntimeProvider selection={{ themeId: 'agenteam-warm', appearanceMode: 'light' }}>
        <ToastProvider><ImagePreviewProvider>
          <Launcher
            selectedWorkspacePath={betaWorkspace}
            onLaunchProject={vi.fn()}
            isStarting={false}
            isActive
            onOpenNewAgentPanel={vi.fn()}
          />
        </ImagePreviewProvider></ToastProvider>
      </ThemeRuntimeProvider>,
    );
    expect(await screen.findByText(/DeepSeek/)).toBeInTheDocument();
  });

  it('syncs the header runtime selector across Codex -> Antigravity Gemini -> DeepSeek switches', async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_detect_runtimes') {
        return { ...detections, antigravity: { installed: true, version: '1.0.0' } };
      }
      if (command === 'cmd_kb_list') return [];
      return undefined;
    });
    mocks.apiFetch.mockImplementation(async (url: string) => {
      if (String(url).includes('type=antigravity')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            models: [
              { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon', isDefault: true },
            ],
          }),
          text: async () => '',
        };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    });
    mocks.apiGetJson.mockImplementation(async (url: string) => {
      if (String(url).includes('type=antigravity')) {
        return {
          success: true,
          models: [
            { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon', isDefault: true },
          ],
        };
      }
      return { success: true, models: [], data: {} };
    });

    renderLauncher();
    await findRuntimeTriggerInPicker(/Runtime: .*Claude Agent SDK/);

    // 1. Pick Codex model -> header shows Managed Codex
    await pickCodexModel();
    expect(await findRuntimeTriggerInPicker(/Runtime: Managed Codex/)).toBeInTheDocument();

    // 2. Switch to Antigravity Gemini 4 Neon -> header must switch to Antigravity CLI (never stale Managed Codex)
    await openModelPickerIfClosed();
    fireEvent.click(await screen.findByRole('button', { name: /Antigravity/ }));
    fireEvent.click(await screen.findByText('Gemini 4 Neon'));
    confirmReasoningEffortIfStaged();
    const agyTrigger = await findRuntimeTriggerInPicker(/Runtime: Antigravity CLI/);
    expect(agyTrigger).toBeInTheDocument();
    expect(agyTrigger.getAttribute('title')).not.toMatch(/Managed Codex/);

    // 3. Switch to DeepSeek -> header returns to AgenTeam (Claude Agent SDK)
    await pickDeepseekModel();
    expect(await findRuntimeTriggerInPicker(/Runtime: .*Claude Agent SDK/)).toBeInTheDocument();
  });

  // Production regression: an Agent saved on Antigravity picked `Codex (订阅) →
  // GPT-6-Astra`; the button showed `GPT 6 Astra` but the launch still sent
  // `runtimeModel: 'gpt-6-astra'` to Antigravity (ACP -32602 Unknown model ID).
  it('default Antigravity empty session → pick Codex (订阅) GPT-6-Astra → the message is born on Managed Codex, never Antigravity', async () => {
    const onLaunchProject = vi.fn();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_detect_runtimes') {
        return { ...detections, antigravity: { installed: true, version: '1.0.0' } };
      }
      if (command === 'cmd_kb_list') return [];
      return undefined;
    });
    setup({
      runtime: 'antigravity',
      runtimePreference: { family: 'external', id: 'antigravity' },
      providerId: undefined,
      model: undefined,
    });

    renderWithTheme(
      <ToastProvider><ImagePreviewProvider>
        <Launcher onLaunchProject={onLaunchProject} isStarting={false} isActive onOpenNewAgentPanel={vi.fn()} />
      </ImagePreviewProvider></ToastProvider>,
    );
    expect(await findRuntimeTriggerInPicker(/Runtime: Antigravity CLI/)).toBeInTheDocument();

    await openModelPickerIfClosed();
    fireEvent.click(await screen.findByRole('button', { name: 'Codex (订阅)' }));
    fireEvent.click(await screen.findByText('GPT 6 Astra'));
    confirmReasoningEffortIfStaged();
    expect(await screen.findByText('GPT 6 Astra')).toBeInTheDocument();

    const textarea = await screen.findByRole('textbox');
    fireEvent.change(textarea, { target: { value: 'run astra' } });
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });

    await vi.waitFor(() => expect(onLaunchProject).toHaveBeenCalledTimes(1));
    const initialMessage = onLaunchProject.mock.calls[0]?.[1];
    // The split state must be impossible: no systemCliRuntime (Antigravity) may
    // ride along with a Codex model id.
    expect(initialMessage?.systemCliRuntime).toBeUndefined();
    expect(initialMessage?.providerExecutionIdentity).toEqual(expect.objectContaining({
      kind: 'runtime-backed-provider',
      providerId: 'codex-sub',
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      model: 'gpt-6-astra',
    }));
    expect(initialMessage?.runtimeModel).toBe('gpt-6-astra');
    expect(initialMessage?.builtinSelection).toBeUndefined();

    // The pick also rewrote the Agent defaults atomically, so the next empty
    // session cannot fall back to Antigravity.
    expect(mocks.persist.mock.calls.map(([args]) => args.fields)).toContainEqual(expect.objectContaining({
      runtimeBackedProviderSelection: expect.objectContaining({ providerId: 'codex-sub', model: 'gpt-6-astra' }),
    }));
  });

  it('lets an Antigravity-saved Agent switch Runtime through the picker-header selector', async () => {
    setup({
      runtime: 'antigravity',
      runtimePreference: { family: 'external', id: 'antigravity' },
      providerId: undefined,
      model: undefined,
    });
    renderLauncher();
    fireEvent.click(await findRuntimeTriggerInPicker(/Runtime: Antigravity CLI/));
    const runtimeMenu = document.querySelector('[data-runtime-selector-menu]') as HTMLElement;
    fireEvent.click(within(runtimeMenu).getByRole('button', { name: /Claude Code/ }));
    await vi.waitFor(() => expect(mocks.patchAgentConfig).toHaveBeenCalledWith('agent-1', { runtime: 'claude-code' }));
  });

  it('clamps stale reasoningEffort during workspace-sync restore and initialMessage creation for hidden and restricted org models', async () => {
    const orgProvider: Provider = {
      id: 'org:eentmzk',
      name: 'EENT 麻醉科',
      vendor: 'DeepSeek',
      cloudProvider: '组织',
      type: 'api',
      isBuiltin: false,
      apiProtocol: 'anthropic',
      primaryModel: 'org-hidden',
      config: { baseUrl: 'http://127.0.0.1:43123/api/hub/llm/eentmzk' },
      models: [
        {
          model: 'org-hidden',
          modelName: '内部推理模型',
          modelSeries: 'deepseek',
          supportsThinking: true,
          hideReasoningEffort: true,
          supportedReasoningEfforts: [],
        },
        {
          model: 'org-restricted',
          modelName: '临床推理模型',
          modelSeries: 'claude',
          supportsThinking: true,
          hideReasoningEffort: false,
          supportedReasoningEfforts: [
            { reasoningEffort: 'low' },
            { reasoningEffort: 'medium' },
          ],
          defaultReasoningEffort: 'medium',
        },
      ],
    };

    // Case 1: hidden org model with stale agent/provider effort 'high' must omit reasoningEffort in initialMessage
    setup(
      {
        runtime: 'builtin',
        providerId: 'org:eentmzk',
        model: 'org-hidden',
        reasoningEffort: 'high',
      },
      {
        providerDefaultReasoningEfforts: { 'org:eentmzk': 'high' },
      },
    );
    mocks.providers = [orgProvider, ...mocks.providers];
    const onLaunchHidden = vi.fn().mockResolvedValue(undefined);
    const hiddenView = renderWithTheme(
      <ToastProvider><ImagePreviewProvider>
        <Launcher onLaunchProject={onLaunchHidden} isStarting={false} isActive onOpenNewAgentPanel={vi.fn()} />
      </ImagePreviewProvider></ToastProvider>,
    );
    const hiddenTextarea = await screen.findByRole('textbox');
    fireEvent.change(hiddenTextarea, { target: { value: 'hello hidden' } });
    fireEvent.keyDown(hiddenTextarea, { key: 'Enter', code: 'Enter' });
    await vi.waitFor(() => expect(onLaunchHidden).toHaveBeenCalledTimes(1));
    expect(onLaunchHidden.mock.calls[0]?.[1]?.reasoningEffort).toBeUndefined();
    hiddenView.unmount();

    // Case 2: restricted org model with stale effort 'high' must clamp to 'medium' in initialMessage
    setup(
      {
        runtime: 'builtin',
        providerId: 'org:eentmzk',
        model: 'org-restricted',
        reasoningEffort: 'high',
      },
      {
        providerDefaultReasoningEfforts: { 'org:eentmzk': 'high' },
      },
    );
    mocks.providers = [orgProvider, ...mocks.providers];
    const onLaunchRestricted = vi.fn().mockResolvedValue(undefined);
    const restrictedView = renderWithTheme(
      <ToastProvider><ImagePreviewProvider>
        <Launcher onLaunchProject={onLaunchRestricted} isStarting={false} isActive onOpenNewAgentPanel={vi.fn()} />
      </ImagePreviewProvider></ToastProvider>,
    );
    const restrictedTextarea = await screen.findByRole('textbox');
    fireEvent.change(restrictedTextarea, { target: { value: 'hello restricted' } });
    fireEvent.keyDown(restrictedTextarea, { key: 'Enter', code: 'Enter' });
    await vi.waitFor(() => expect(onLaunchRestricted).toHaveBeenCalledTimes(1));
    expect(onLaunchRestricted.mock.calls[0]?.[1]?.reasoningEffort).toBe('medium');
    restrictedView.unmount();
  });

  it('BUG-005: inherits the selected team default Antigravity model instead of stale launcherLastUsed or legacy providerId', async () => {
    setup(
      {
        runtime: 'antigravity',
        runtimePreference: { family: 'external', id: 'antigravity' },
        // Legacy/stale builtin providerId left over from an earlier team configuration
        providerId: 'codex-sub',
        runtimeConfig: {
          model: 'gemini-4-neon',
          reasoningEffort: 'high',
        },
      },
      {
        defaultProviderId: 'codex-sub',
        launcherLastUsed: {
          providerId: 'codex-sub',
          model: 'gpt-6-astra',
        },
      },
    );
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_detect_runtimes') {
        return { ...detections, antigravity: { installed: true, version: '1.0.0' } };
      }
      if (command === 'cmd_kb_list') return [];
      return null;
    });

    const onLaunch = vi.fn().mockResolvedValue(undefined);
    const view = renderWithTheme(
      <ToastProvider><ImagePreviewProvider>
        <Launcher onLaunchProject={onLaunch} isStarting={false} isActive onOpenNewAgentPanel={vi.fn()} />
      </ImagePreviewProvider></ToastProvider>,
    );

    const textarea = await screen.findByRole('textbox');
    await vi.waitFor(() => {
      // Model picker trigger must display the team's Antigravity model, never stale GPT-6-Astra
      expect(screen.queryByText(/GPT-6-Astra/i)).toBeNull();
      expect(screen.getByText('Gemini 4 Neon')).toBeInTheDocument();
    });

    fireEvent.change(textarea, { target: { value: 'hello team default' } });
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });
    await vi.waitFor(() => expect(onLaunch).toHaveBeenCalledTimes(1));
    expect(onLaunch.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        systemCliRuntime: 'antigravity',
        runtimeModel: 'gemini-4-neon',
        reasoningEffort: 'high',
      }),
    );
    view.unmount();
  });

  it('BUG-005 R1: external CLI with runtimeConfig.model=undefined falls back to CLI default instead of stale builtin agent.model', async () => {
    setup(
      {
        runtime: 'antigravity',
        runtimePreference: { family: 'external', id: 'antigravity' },
        // Stale builtin model left over on the agent after switching to Antigravity default
        model: 'claude-sonnet-4-5',
        providerId: 'anthropic',
        runtimeConfig: {
          model: undefined,
        },
      },
      {
        defaultProviderId: 'anthropic',
      },
    );
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_detect_runtimes') {
        return { ...detections, antigravity: { installed: true, version: '1.0.0' } };
      }
      if (command === 'cmd_kb_list') return [];
      return null;
    });

    const onLaunch = vi.fn().mockResolvedValue(undefined);
    const view = renderWithTheme(
      <ToastProvider><ImagePreviewProvider>
        <Launcher onLaunchProject={onLaunch} isStarting={false} isActive onOpenNewAgentPanel={vi.fn()} />
      </ImagePreviewProvider></ToastProvider>,
    );

    const textarea = await screen.findByRole('textbox');
    await vi.waitFor(() => {
      expect(screen.queryByText(/claude-sonnet-4-5/i)).toBeNull();
    });

    fireEvent.change(textarea, { target: { value: 'hello antigravity cli default' } });
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });
    await vi.waitFor(() => expect(onLaunch).toHaveBeenCalledTimes(1));
    const initialMessage = onLaunch.mock.calls[0]?.[1];
    expect(initialMessage?.systemCliRuntime).toBe('antigravity');
    expect(initialMessage?.runtimeModel).toBeUndefined();
    view.unmount();
  });
});
