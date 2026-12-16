import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
vi.mock('@/components/Markdown', () => ({
  default: ({ children, compact }: { children: string; compact?: boolean }) => (
    <div data-testid="about-release-notes" data-compact={String(Boolean(compact))}>
      {children}
    </div>
  ),
}));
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

function renderAbout(props: React.ComponentProps<typeof Settings> = {}) {
  return render(
    <ThemeRuntimeProvider selection={null}>
      <ToastProvider>
        <Settings initialSection="about" {...props} />
      </ToastProvider>
    </ThemeRuntimeProvider>,
  );
}

describe('Settings About updater notes, skip version, and auto-check', () => {
  beforeEach(async () => {
    settingsMocks.config = { ...DEFAULT_CONFIG };
    settingsMocks.invoke.mockResolvedValue(null);
    await i18n.changeLanguage('zh-CN');
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('renders release notes card with Download & Update and Skip this version in available phase', () => {
    const onDownloadAvailable = vi.fn();
    const onSkipVersion = vi.fn();

    renderAbout({
      updateAvailable: true,
      updatePhase: 'available',
      updateVersion: '0.8.20',
      updateNotes: '### 更新内容\n- 支持版本说明',
      onDownloadAvailable,
      onSkipVersion,
    });

    const notes = screen.getByTestId('about-release-notes');
    expect(notes).toHaveAttribute('data-compact', 'true');
    expect(notes).toHaveTextContent('支持版本说明');

    fireEvent.click(screen.getByRole('button', { name: '下载并更新' }));
    expect(onDownloadAvailable).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '跳过此版本' }));
    expect(onSkipVersion).toHaveBeenCalledWith('0.8.20');
  });

  it('toggles autoCheckEnabled via minimalist switch without explanatory subtitle', () => {
    const onSetAutoCheck = vi.fn();

    renderAbout({
      autoCheckEnabled: true,
      onSetAutoCheck,
    });

    const toggle = screen.getByRole('switch', { name: '自动检查更新' });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(toggle);
    expect(onSetAutoCheck).toHaveBeenCalledWith(false);
  });

  it('renders skipped version row when idle and invokes onClearSkippedVersion on Update anyway', () => {
    const onClearSkippedVersion = vi.fn();

    renderAbout({
      updatePhase: 'idle',
      skippedVersion: '0.8.20',
      onClearSkippedVersion,
    });

    expect(screen.getByText('已跳过 v0.8.20')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '仍要更新' }));
    expect(onClearSkippedVersion).toHaveBeenCalledTimes(1);
  });
});
