import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { ToastProvider } from '@/components/Toast';
import { ThemeRuntimeProvider } from '@/theme/ThemeRuntime';
import { DEFAULT_CONFIG, type AppConfig, type Project, type Provider } from '@/config/types';
import { accountActions, __resetAccountStoreForTest } from '@/features/account/accountStore';
import type { UpdaterEligibilityResult } from '@/hooks/useUpdater';
import { createInitialUpdaterSnapshot, useUpdater, type UpdaterSnapshot } from '@/hooks/useUpdater';
import * as platform from '@/utils/desktopPlatform';
import * as browser from '@/utils/browserMock';
import * as events from '@/utils/tauriListen';
import Settings from './SettingsPage';

const settingsMocks = vi.hoisted(() => ({
  config: {} as AppConfig,
  updateConfig: vi.fn(),
  invoke: vi.fn(),
}));

const stableProviders: Provider[] = [];
const stableProjects: Project[] = [];
const stableApiKeys = {};
const stableVerification = {};
const configNoop = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({ invoke: settingsMocks.invoke }));
vi.mock('@/hooks/useAutostart', () => ({
  useAutostart: () => ({ isEnabled: false, isLoading: false, setAutostart: vi.fn() }),
}));
vi.mock('@/components/MonacoEditor', () => ({ default: () => null }));
vi.mock('@/components/SettingsHelperInbox', () => ({ default: () => null }));
vi.mock('@/components/UnifiedLogsPanel', () => ({ UnifiedLogsPanel: () => null }));
vi.mock('@/components/WorkspaceConfigPanel', () => ({ default: () => null }));
vi.mock('@/components/GlobalPluginsPanel', () => ({ default: () => null }));
vi.mock('@/components/dev/CronTaskDebugPanel', () => ({ default: () => null }));
vi.mock('@/components/ImSettings', () => ({ BotPlatformRegistry: () => null }));
vi.mock('./sections/AgentFunctionSettings', () => ({ default: () => null }));
vi.mock('@/utils/debug', async () => {
  const actual = await vi.importActual<typeof import('@/utils/debug')>('@/utils/debug');
  return {
    ...actual,
    getBuildVersions: () => ({ claudeAgentSdk: 'test', node: 'test', tauri: 'test' }),
  };
});
vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    apiKeys: stableApiKeys,
    saveApiKey: configNoop,
    deleteApiKey: configNoop,
    providerVerifyStatus: stableVerification,
    saveProviderVerifyStatus: configNoop,
    config: settingsMocks.config,
    updateConfig: settingsMocks.updateConfig,
    patchProxySettings: configNoop,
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
    refreshConfig: configNoop,
    managedCodexRuntimeUpdateInFlight: false,
    requestManagedCodexRuntimeUpdate: configNoop,
  }),
}));
vi.mock('@/config/configService', async () => {
  const actual = await vi.importActual<typeof import('@/config/configService')>(
    '@/config/configService',
  );
  return {
    ...actual,
    getAllMcpServers: vi.fn().mockResolvedValue([]),
    getEnabledMcpServerIds: vi.fn().mockResolvedValue([]),
  };
});
vi.mock('@/api/apiFetch', () => ({
  apiFetch: vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }),
  apiGetJson: vi.fn().mockResolvedValue({ success: true, data: {} }),
  apiPostJson: vi.fn().mockResolvedValue({ success: true, data: { models: [] } }),
}));

type ExtraSettingsProps = {
  updateChannel?: 'stable' | 'beta';
  updateSelectedChannel?: 'stable' | 'beta';
  updateBetaAllowed?: boolean;
  updateErrorCode?:
    | 'REVOKED'
    | 'INTEGRITY_ERROR'
    | 'OFFLINE'
    | 'SERVER_ERROR'
    | 'BETA_NOT_ELIGIBLE'
    | 'UNAUTHORIZED'
    | 'EGRESS_BLOCKED'
    | 'VERSION_MISMATCH'
    | null;
  updateProgress?: number | null;
  onUpdateChannelChange?: (channel: 'stable' | 'beta') => void;
  onCheckUpdaterEligibility?: () => Promise<UpdaterEligibilityResult | null>;
  onCheckForUpdate?: () => Promise<
    'up-to-date' | 'available' | 'downloading' | 'error' | 'revoked' | 'integrity' | 'transient' | 'silent' | 'ahead'
  >;
};

type RenderSettingsProps = React.ComponentProps<typeof Settings> & ExtraSettingsProps;

function renderSettings(props: RenderSettingsProps = {}) {
  return render(
    <ThemeRuntimeProvider selection={null}>
      <ToastProvider>
        <Settings initialSection="about" {...props} />
      </ToastProvider>
    </ThemeRuntimeProvider>,
  );
}

function signIn(generation = 1) {
  act(() => {
    accountActions.apply({
      baseUrl: 'https://api.agenteamhub.com',
      state: 'signedIn',
      userId: 'user-1',
      deviceId: 'device-1',
      identities: [],
      displayName: 'Dev',
      avatarSha256: null,
      generation,
    });
  });
}

describe('SettingsPage About beta channel controls', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    __resetAccountStoreForTest();
    await i18n.changeLanguage('zh-CN');
    settingsMocks.config = {
      ...DEFAULT_CONFIG,
      showFloatingAssistant: false,
      chatSendShortcut: 'enter',
    };
    settingsMocks.updateConfig.mockResolvedValue(undefined);
    settingsMocks.invoke.mockResolvedValue(undefined);
  });
  afterEach(() => {
    __resetAccountStoreForTest();
  });

  it('exposes zero beta-channel DOM and makes zero beta requests for normal users and signed-out About', async () => {
    const onCheckUpdaterEligibility = vi.fn(async () => null);
    const { container } = renderSettings({ onCheckUpdaterEligibility });

    await waitFor(() => {
      expect(screen.getByText(/Version\s+dev/i)).toBeInTheDocument();
    });
    expect(onCheckUpdaterEligibility).not.toHaveBeenCalled();
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(screen.queryByText('稳定版')).not.toBeInTheDocument();
    expect(screen.queryByText('内测版')).not.toBeInTheDocument();
    expect(screen.queryByText('此版本已撤回')).not.toBeInTheDocument();
    expect(container.querySelector('[data-update-channel-control]')).toBeNull();
  });

  it.each(['event', 'reply', 'manual-download'] as const)('keeps About truthful through a real check (%s)', async path => {
    const english = path === 'reply';
    if (english) await i18n.changeLanguage('en-US');
    const idle = createInitialUpdaterSnapshot({ sequence: 1, runningVersion: '0.8.19' });
    let settle!: (snapshot: UpdaterSnapshot) => void;
    const response = new Promise<UpdaterSnapshot>(resolve => { settle = resolve; });
    let emit!: (snapshot: UpdaterSnapshot) => void;
    const listener = vi.spyOn(events, 'listenWithCleanup').mockImplementation(async (name, callback) => {
      if (name === 'updater:state-changed') {
        emit = payload => callback({ payload });
      }
      return { unlisten: vi.fn(), isRegistered: () => true };
    });
    const linux = vi.spyOn(platform, 'isLinuxDesktop').mockReturnValue(false);
    const desktop = vi.spyOn(browser, 'isTauriEnvironment').mockReturnValue(true);
    settingsMocks.invoke.mockImplementation(async (name: string) => {
      if (name === 'updater_get_state') return idle;
      if (name === 'updater_check_for_update') return response;
      if (name === 'updater_download_available') return {
        ...idle, sequence: 4, phase: 'downloading', version: '0.8.20',
        progress: { downloadedBytes: 40, totalBytes: 100 },
      };
      if (name === 'updater_install_ready') return { started: true };
      return null;
    });
    function About() {
      const updater = useUpdater();
      return <Settings initialSection="about" updateVersion={updater.updateVersion}
        updateReady={updater.updateReady} updateNotes={updater.updateNotes}
        updatePhase={updater.updatePhase} updateAvailable={updater.updateAvailable}
        updateProgress={updater.updateProgress} onDownloadAvailable={updater.downloadAvailableUpdate}
        updateDownloading={updater.updateDownloading} updateChecking={updater.updateChecking}
        onCheckForUpdate={updater.checkForUpdate} onRestartAndUpdate={updater.restartAndUpdate} />;
    }
    try {
      render(<ThemeRuntimeProvider selection={null}><ToastProvider><About /></ToastProvider></ThemeRuntimeProvider>);
      const button = await screen.findByRole('button', { name: english ? 'Check for Updates' : '检查更新' });
      fireEvent.click(button);
      await waitFor(() => expect(settingsMocks.invoke).toHaveBeenCalledWith('updater_check_for_update', { auto: false }));
      const count = (command: string) => settingsMocks.invoke.mock.calls.filter(([name]) => name === command).length;
      const ready: UpdaterSnapshot = { ...idle, sequence: 5, phase: 'ready', releaseId: 'stable-20',
        generation: 0, version: '0.8.20', notes: 'Signed release notes' };
      if (path === 'event') {
        act(() => emit(ready));
        await act(async () => { settle({ ...idle, sequence: 2, phase: 'checking' }); await response; });
      } else if (path === 'reply') {
        await act(async () => { settle(ready); await response; });
      } else {
        await act(async () => {
          settle({ ...idle, sequence: 3, phase: 'available', version: ready.version, notes: ready.notes });
          await response;
        });
        expect(count('updater_download_available')).toBe(0);
        expect(screen.getByText('Signed release notes')).toBeInTheDocument();
        const download = screen.getByRole('button', { name: '下载并更新' });
        fireEvent.click(download);
        fireEvent.click(download);
        expect(await screen.findByText(/40%/)).toBeInTheDocument();
        act(() => emit(ready));
      }
      expect(screen.queryByText(/发现新版本，正在下载|New version found. Downloading/)).toBeNull();
      expect(screen.getByText('Signed release notes')).toBeInTheDocument();
      expect(screen.queryByText(/内测版|Beta/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: english ? 'Restart to Install' : '重启安装' }));
      await waitFor(() => expect(settingsMocks.invoke).toHaveBeenCalledWith('updater_install_ready'));
      expect(count('updater_check_for_update')).toBe(1);
      expect(count('updater_download_available')).toBe(path === 'manual-download' ? 1 : 0);
      expect(count('check_and_download_update')).toBe(0);
    } finally {
      linux.mockRestore();
      desktop.mockRestore();
      listener.mockRestore();
    }
  });

  it('keeps signed-in checks independent of obsolete eligibility and control props', async () => {
    const onCheckUpdaterEligibility = vi.fn(async () => null);
    const onCheckForUpdate = vi.fn(async () => 'up-to-date' as const);
    renderSettings({ updateBetaAllowed: true, onCheckUpdaterEligibility, onCheckForUpdate });
    signIn();
    fireEvent.click(await screen.findByRole('button', { name: '检查更新' }));
    await waitFor(() => expect(onCheckForUpdate).toHaveBeenCalledTimes(1));
    expect(onCheckUpdaterEligibility).not.toHaveBeenCalled();
    expect(screen.queryByRole('radiogroup', { name: '更新通道' })).toBeNull();
  });

  it('only offers installation for a restored ready package and retains its notes', async () => {
    const onRestartAndUpdate = vi.fn();
    const onDownloadAvailable = vi.fn();
    renderSettings({ updateReady: true, updateVersion: '0.8.20', updateNotes: 'Ready notes',
      onRestartAndUpdate, onDownloadAvailable });
    fireEvent.click(await screen.findByRole('button', { name: '重启安装' }));
    expect(screen.getByText('Ready notes')).toBeInTheDocument();
    expect(onRestartAndUpdate).toHaveBeenCalledTimes(1);
    expect(onDownloadAvailable).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '检查更新' })).toBeNull();
  });

  it('queries eligibility on demand when a signed-in user opens About and renders capsule only after eligible', async () => {
    const onCheckUpdaterEligibility = vi.fn(async () => ({
      eligible: true,
      orgSlug: 'agenteam-dev',
      defaultChannel: 'stable' as const,
    }));
    const props = {
      updateBetaAllowed: false,
      onCheckUpdaterEligibility,
    };
    const view = renderSettings(props);
    await waitFor(() => expect(screen.getByText(/Version\s+dev/i)).toBeInTheDocument());
    expect(onCheckUpdaterEligibility).not.toHaveBeenCalled();

    signIn();
    await waitFor(() => expect(onCheckUpdaterEligibility).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();

    view.rerender(
      <ThemeRuntimeProvider selection={null}>
        <ToastProvider>
          <Settings initialSection="about" {...props} updateBetaAllowed />
        </ToastProvider>
      </ThemeRuntimeProvider>,
    );
    expect(screen.getByRole('radiogroup', { name: '更新通道' })).toBeInTheDocument();
    expect(onCheckUpdaterEligibility).toHaveBeenCalledTimes(1);
  });

  it('stays empty for signed-in ineligible users with zero beta DOM and silent eligibility error codes', async () => {
    const onCheckUpdaterEligibility = vi.fn(async () => ({
      eligible: false,
      orgSlug: 'agenteam-dev',
      defaultChannel: 'stable' as const,
    }));
    const view = renderSettings({ onCheckUpdaterEligibility });
    signIn();
    await waitFor(() => expect(onCheckUpdaterEligibility).toHaveBeenCalled());
    expect(onCheckUpdaterEligibility).toHaveBeenCalledTimes(1);

    view.rerender(
      <ThemeRuntimeProvider selection={null}>
        <ToastProvider>
          <Settings
            initialSection="about"
            updateBetaAllowed
            updateErrorCode="BETA_NOT_ELIGIBLE"
            onCheckUpdaterEligibility={onCheckUpdaterEligibility}
          />
        </ToastProvider>
      </ThemeRuntimeProvider>,
    );
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByText('此版本已撤回')).not.toBeInTheDocument();

    view.rerender(
      <ThemeRuntimeProvider selection={null}>
        <ToastProvider>
          <Settings
            initialSection="about"
            updateBetaAllowed
            updateErrorCode="UNAUTHORIZED"
            onCheckUpdaterEligibility={onCheckUpdaterEligibility}
          />
        </ToastProvider>
      </ThemeRuntimeProvider>,
    );
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('lets eligible developers switch channels by click and keyboard without a confirmation modal', async () => {
    const onChange = vi.fn();
    const { container } = renderSettings({
      updateBetaAllowed: true,
      updateChannel: 'stable',
      updateSelectedChannel: 'stable',
      onUpdateChannelChange: onChange,
    });

    await waitFor(() => {
      expect(screen.getByText(/Version\s+dev/i)).toBeInTheDocument();
    });
    const group = screen.getByRole('radiogroup', { name: '更新通道' });
    expect(container.querySelector('[data-update-channel-control]')).not.toBeNull();
    const stable = within(group).getByRole('radio', { name: '稳定版' });
    const beta = within(group).getByRole('radio', { name: '内测版' });
    expect(stable).toBeChecked();
    expect(beta).not.toBeChecked();

    fireEvent.click(beta);
    expect(onChange).toHaveBeenCalledWith('beta');
    onChange.mockClear();

    fireEvent.keyDown(stable, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenCalledWith('beta');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps the channel capsule switchable while beta update is ready and requires no confirmation to return to stable', async () => {
    const onChange = vi.fn();
    renderSettings({
      updateBetaAllowed: true,
      updateChannel: 'beta',
      updateSelectedChannel: 'beta',
      updateReady: true,
      updateVersion: '0.8.16',
      onUpdateChannelChange: onChange,
    });

    await waitFor(() => {
      expect(screen.getByText('内测版 v0.8.16')).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: '重启安装' })).toBeInTheDocument();
    const group = screen.getByRole('radiogroup', { name: '更新通道' });
    const beta = within(group).getByRole('radio', { name: '内测版' });
    expect(beta).toBeChecked();

    fireEvent.click(within(group).getByRole('radio', { name: '稳定版' }));
    expect(onChange).toHaveBeenCalledWith('stable');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('shows progress from the snapshot while downloading and still allows channel switch', async () => {
    renderSettings({
      updateBetaAllowed: true,
      updateChannel: 'beta',
      updateSelectedChannel: 'beta',
      updateDownloading: true,
      updateVersion: '0.8.16',
      updateProgress: 42,
      onUpdateChannelChange: vi.fn(),
    });
    await waitFor(() => {
      expect(screen.getByText(/42%/)).toBeInTheDocument();
    });
    expect(screen.getByText(/内测版 v0\.8\.16/)).toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: '更新通道' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '检查更新' })).not.toBeInTheDocument();
  });

  it.each([
    ['REVOKED', '此版本已撤回'],
    ['INTEGRITY_ERROR', '更新文件无效'],
    ['OFFLINE', '稍后重试'],
    ['SERVER_ERROR', '稍后重试'],
    ['EGRESS_BLOCKED', '稍后重试'],
    ['VERSION_MISMATCH', '稍后重试'],
  ] as const)('renders single-line short copy for %s', async (updateErrorCode, copy) => {
    renderSettings({
      updateBetaAllowed: true,
      updateChannel: 'stable',
      updateErrorCode,
    });

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(copy);
    });
    expect(screen.getByText(copy)).toBeInTheDocument();
  });

  it('queries eligibility before a manual check for signed-in users and uses short toast copy only', async () => {
    const order: string[] = [];
    const onCheckUpdaterEligibility = vi.fn(async () => {
      order.push('eligibility');
      return { eligible: true, orgSlug: 'agenteam-dev', defaultChannel: 'stable' as const };
    });
    const onCheckForUpdate = vi.fn(async () => {
      order.push('check');
      return 'revoked' as const;
    });
    renderSettings({ onCheckUpdaterEligibility, onCheckForUpdate });
    signIn();
    await waitFor(() => expect(onCheckUpdaterEligibility).toHaveBeenCalled());
    order.length = 0;
    onCheckUpdaterEligibility.mockClear();

    fireEvent.click(screen.getByRole('button', { name: '检查更新' }));
    await waitFor(() => expect(onCheckForUpdate).toHaveBeenCalled());
    expect(order).toEqual(['eligibility', 'check']);
    expect(screen.queryByText(/REVOKED/)).not.toBeInTheDocument();
  });

  it('keeps the installed version row truthful after switching back to stable', async () => {
    const { rerender } = render(
      <ThemeRuntimeProvider selection={null}>
        <ToastProvider>
          <Settings
            initialSection="about"
            updateBetaAllowed
            updateChannel="beta"
            updateSelectedChannel="beta"
            updateErrorCode={null}
          />
        </ToastProvider>
      </ThemeRuntimeProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/Version\s+dev/i)).toBeInTheDocument();
    });
    rerender(
      <ThemeRuntimeProvider selection={null}>
        <ToastProvider>
          <Settings
            initialSection="about"
            updateBetaAllowed
            updateChannel="stable"
            updateSelectedChannel="stable"
            updateErrorCode={null}
          />
        </ToastProvider>
      </ThemeRuntimeProvider>,
    );

    expect(screen.getByText(/Version\s+dev/i)).toBeInTheDocument();
    expect(screen.queryByText(/内测版 v/)).not.toBeInTheDocument();
    expect(screen.queryByText(/已是最新稳定版/)).not.toBeInTheDocument();
  });
});
