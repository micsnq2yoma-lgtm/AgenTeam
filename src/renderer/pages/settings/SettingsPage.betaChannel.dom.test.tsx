import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { ToastProvider } from '@/components/Toast';
import { ThemeRuntimeProvider } from '@/theme/ThemeRuntime';
import { DEFAULT_CONFIG, type AppConfig, type Project, type Provider } from '@/config/types';
import Settings from './SettingsPage';

const settingsMocks = vi.hoisted(() => ({
  config: {} as AppConfig,
  updateConfig: vi.fn(),
  invoke: vi.fn(),
}));

const stableProviders: Provider[] = [];
const stableProjects: Project[] = [];
const configNoop = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({ invoke: settingsMocks.invoke }));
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
    apiKeys: {},
    saveApiKey: configNoop,
    deleteApiKey: configNoop,
    providerVerifyStatus: {},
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
  apiPostJson: vi.fn().mockResolvedValue({ success: true }),
}));

type ExtraSettingsProps = {
  updateChannel?: 'stable' | 'beta';
  updateBetaAllowed?: boolean;
  updateIssue?: 'revoked' | 'integrity' | 'transient' | 'no-update' | null;
  onUpdateChannelChange?: (channel: 'stable' | 'beta') => void;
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

describe('SettingsPage About beta channel controls', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('zh-CN');
    settingsMocks.config = {
      ...DEFAULT_CONFIG,
      showFloatingAssistant: false,
      chatSendShortcut: 'enter',
    };
    settingsMocks.updateConfig.mockResolvedValue(undefined);
    settingsMocks.invoke.mockResolvedValue(undefined);
  });

  it('exposes zero beta-channel DOM to normal users', async () => {
    const { container } = renderSettings();

    await waitFor(() => {
      expect(screen.getByText(/Version\s+dev/i)).toBeInTheDocument();
    });
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(screen.queryByText('稳定版')).not.toBeInTheDocument();
    expect(screen.queryByText('内测版')).not.toBeInTheDocument();
    expect(screen.queryByText('此版本已撤回')).not.toBeInTheDocument();
    expect(container.querySelector('[data-update-channel-control]')).toBeNull();
  });

  it('lets eligible developers switch channels by click and keyboard without a confirmation modal', async () => {
    const onChange = vi.fn();
    const { container } = renderSettings({
      updateBetaAllowed: true,
      updateChannel: 'stable',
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

  it.each([
    ['revoked', '此版本已撤回'],
    ['integrity', '更新文件无效'],
    ['transient', '稍后重试'],
  ] as const)('renders single-line short copy for %s', async (updateIssue, copy) => {
    renderSettings({
      updateBetaAllowed: true,
      updateChannel: 'stable',
      updateIssue,
    });

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(copy);
    });
    expect(screen.getByText(copy)).toBeInTheDocument();
  });

  it('keeps the installed version row truthful after switching back to stable', async () => {
    const { rerender } = render(
      <ThemeRuntimeProvider selection={null}>
        <ToastProvider>
          <Settings
            initialSection="about"
            updateBetaAllowed
            updateChannel="beta"
            updateIssue={null}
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
            updateIssue={null}
          />
        </ToastProvider>
      </ThemeRuntimeProvider>,
    );

    expect(screen.getByText(/Version\s+dev/i)).toBeInTheDocument();
    expect(screen.queryByText(/内测版 v/)).not.toBeInTheDocument();
    expect(screen.queryByText(/已是最新稳定版/)).not.toBeInTheDocument();
  });
});
