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
vi.mock('./sections/DefaultModelSetting', () => ({ DefaultModelSetting: () => null }));
vi.mock('@/components/RuntimeSelector', () => ({ default: () => null }));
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

function renderSettings(
  initialSection?: string,
  onSectionChange?: () => void,
) {
  return render(
    <ThemeRuntimeProvider selection={null}>
      <ToastProvider>
        <Settings initialSection={initialSection} onSectionChange={onSectionChange} />
      </ToastProvider>
    </ThemeRuntimeProvider>,
  );
}

describe('SettingsPage About ATM Assistant removal & compact General shortcuts', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('zh-CN');
    settingsMocks.config = {
      ...DEFAULT_CONFIG,
      showFloatingAssistant: true,
      chatSendShortcut: 'enter',
    };
    settingsMocks.updateConfig.mockResolvedValue(undefined);
    settingsMocks.invoke.mockImplementation(async (command: string) => command === 'cmd_detect_runtimes' ? { antigravity: { installed: false } } : undefined);
  });

  it('removes the ATM Assistant and Lab cards from About while keeping the version section', async () => {
    renderSettings('about');

    await waitFor(() => {
      expect(screen.getByText(/Version\s+dev/i)).toBeInTheDocument();
    });
    expect(screen.queryByText('ATM 助理')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '问题反馈' })).not.toBeInTheDocument();
    expect(screen.queryByText('实验室')).not.toBeInTheDocument();
    expect(screen.queryByText('CLI 工具注册表')).not.toBeInTheDocument();
  });

  it('places compact shortcuts at the bottom of General, keeps showFloatingAssistant toggle, and hides standalone shortcuts nav', async () => {
    renderSettings('general');

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '通用设置' })).toBeInTheDocument();
    });

    // Standalone "快捷按键" sidebar nav item is removed
    const nav = screen.getByRole('navigation');
    expect(within(nav).queryByRole('button', { name: '快捷按键' })).not.toBeInTheDocument();

    // Floating ATM Assistant toggle in General is preserved
    expect(screen.getByRole('switch', { name: '显示悬浮 ATM 助理' })).toBeInTheDocument();

    // Compact shortcuts section lives at the bottom of General
    const shortcutsSection = document.getElementById('settings-general-shortcuts');
    expect(shortcutsSection).not.toBeNull();
    expect(within(shortcutsSection!).getByText('快捷按键')).toBeInTheDocument();

    // Sending shortcut toggle works end-to-end
    const modEnterBtn = within(shortcutsSection!).getByRole('button', { name: /Enter$/i, pressed: false });
    fireEvent.click(modEnterBtn);
    await waitFor(() => {
      expect(settingsMocks.updateConfig).toHaveBeenCalledWith({ chatSendShortcut: 'modEnter' });
    });
  });

  it('routes legacy initialSection="shortcuts" seamlessly to General with shortcuts section visible', async () => {
    renderSettings('shortcuts');

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '通用设置' })).toBeInTheDocument();
    });
    const shortcutsSection = document.getElementById('settings-general-shortcuts');
    expect(shortcutsSection).not.toBeNull();
    expect(within(shortcutsSection!).getByText('快捷按键')).toBeInTheDocument();
  });

  it('scrolls to the actual default session mode row in General', async () => {
    const original = HTMLElement.prototype.scrollIntoView;
    const scroll = vi.fn();
    HTMLElement.prototype.scrollIntoView = scroll;
    try {
      renderSettings('default-session-mode');
      await waitFor(() => expect(scroll).toHaveBeenCalledOnce());
      const row = document.getElementById('settings-general-default-session-mode');
      expect(row).toHaveTextContent('默认会话模式');
      expect(scroll.mock.contexts[0]).toBe(row);
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it('scrolls to #settings-general-shortcuts exactly once even when host clears initialSection on onSectionChange', async () => {
    const scrollIntoViewSpy = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy;

    try {
      let rerenderFn: ((ui: React.ReactElement) => void) | null = null;
      const handleSectionChange = vi.fn(() => {
        // Mirror App.tsx consuming navigationIntent by clearing initialSection to undefined
        rerenderFn?.(
          <ThemeRuntimeProvider selection={null}>
            <ToastProvider>
              <Settings initialSection={undefined} onSectionChange={handleSectionChange} />
            </ToastProvider>
          </ThemeRuntimeProvider>,
        );
      });

      const { rerender } = renderSettings('shortcuts', handleSectionChange);
      rerenderFn = rerender;

      await waitFor(() => {
        expect(handleSectionChange).toHaveBeenCalledTimes(1);
      });

      await waitFor(() => {
        expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
      });
      expect(scrollIntoViewSpy).toHaveBeenCalledWith({
        behavior: 'smooth',
        block: 'start',
      });

      // Ensure no duplicate scroll fires on a subsequent frame
      await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
      expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });
});
