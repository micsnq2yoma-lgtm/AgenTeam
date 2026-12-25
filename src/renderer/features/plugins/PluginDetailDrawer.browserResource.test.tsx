// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  MANAGED_BROWSER_MCP_ID,
  type BrowserResourceStatus,
} from '../../../shared/browserTools';
import {
  OFFICIAL_BROWSER_PLUGIN_ID,
  type UnifiedPluginView,
} from '../../../shared/unifiedPlugin';
import { PluginDetailDrawer } from './PluginDetailDrawer';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      const map: Record<string, string> = {
        'plugins.hub.status.ready': '已就绪',
        'plugins.hub.status.disabled': '已停用',
        'plugins.hub.drawer.close': '关闭',
        'plugins.hub.drawer.configSection': '配置与连接',
        'plugins.hub.browser.ready': '浏览器已就绪',
        'plugins.hub.browser.downloading': '正在下载浏览器…',
        'plugins.hub.browser.notInstalled': '未安装浏览器内核',
        'plugins.hub.browser.install': '一键安装',
        'toolbox.browserResource.retry': '重试安装',
        'toolbox.browserResource.retryUpdate': '重试更新',
        'toolbox.browserResource.states.downloading': '正在下载 Chromium…',
        'toolbox.browserResource.states.install_failed': '浏览器资源安装失败',
        'toolbox.browserResource.states.update_failed': '浏览器资源更新失败',
        'toolbox.browserResource.errors.BROWSER_RESOURCE_DOWNLOAD_FAILED':
          '无法下载浏览器资源，请检查网络连接或代理设置后重试。',
        'toolbox.browserResource.errors.BROWSER_RESOURCE_VERIFY_FAILED':
          '浏览器资源完整性校验失败，已阻止安装。',
        'toolbox.browserResource.errors.default':
          '浏览器资源操作未完成，请稍后重试。',
      };
      if (key === 'plugins.hub.togglePluginAria') {
        return `切换 ${String(params?.name ?? '')}`;
      }
      return map[key] ?? key;
    },
  }),
}));

vi.mock('@/hooks/useCloseLayer', () => ({
  useCloseLayer: () => {},
}));

afterEach(() => {
  cleanup();
});

function makeBrowserPlugin(): UnifiedPluginView {
  return {
    id: OFFICIAL_BROWSER_PLUGIN_ID,
    name: '浏览器',
    description: '内置托管浏览器',
    category: 'official',
    origin: 'official',
    enabled: false,
    effectiveEnabled: false,
    protected: true,
    capabilities: {
      skills: [],
      commands: [],
      mcpServers: [MANAGED_BROWSER_MCP_ID],
      cliTools: [],
      hooks: [],
    },
    status: 'disabled',
    developerMeta: {
      wrapperKind: 'mcp-service',
    },
  };
}

function makeStatus(overrides: Partial<BrowserResourceStatus> = {}): BrowserResourceStatus {
  return {
    platform: 'win32-x64',
    requiredRevision: 'playwright-1.59.0-chromium-1228',
    installAuthorized: false,
    state: 'never_installed',
    retryable: true,
    automaticRetryCount: 0,
    statusRevision: 1,
    updatedAt: '2026-12-25T00:00:00.000Z',
    ...overrides,
  };
}

describe('PluginDetailDrawer browser resource failure and downloading UI', () => {
  it('shows the failure reason, error state label, and retry install button on install_failed', () => {
    const onInstall = vi.fn();
    render(
      <PluginDetailDrawer
        plugin={makeBrowserPlugin()}
        workspaces={[]}
        mcpServers={[]}
        browserResourceStatus={makeStatus({
          state: 'install_failed',
          errorCode: 'BROWSER_RESOURCE_DOWNLOAD_FAILED',
          installAuthorized: false,
        })}
        onInstallBrowserResource={onInstall}
        onClose={vi.fn()}
        onToggleGlobal={vi.fn()}
        onToggleFeature={vi.fn()}
        onConfigureFeature={vi.fn()}
        onSetWorkspaceOverride={vi.fn()}
      />,
    );

    expect(screen.getByText('浏览器资源安装失败')).toBeTruthy();
    expect(
      screen.getByText('无法下载浏览器资源，请检查网络连接或代理设置后重试。'),
    ).toBeTruthy();
    expect(screen.queryByText('未安装浏览器内核')).toBeNull();

    const retryBtn = screen.getByRole('button', { name: '重试安装' });
    fireEvent.click(retryBtn);
    expect(onInstall).toHaveBeenCalledTimes(1);
  });

  it('shows retry update button and verification error on update_failed', () => {
    render(
      <PluginDetailDrawer
        plugin={makeBrowserPlugin()}
        workspaces={[]}
        mcpServers={[]}
        browserResourceStatus={makeStatus({
          state: 'update_failed',
          errorCode: 'BROWSER_RESOURCE_VERIFY_FAILED',
          installAuthorized: true,
          retryable: false,
        })}
        onInstallBrowserResource={vi.fn()}
        onClose={vi.fn()}
        onToggleGlobal={vi.fn()}
        onToggleFeature={vi.fn()}
        onConfigureFeature={vi.fn()}
        onSetWorkspaceOverride={vi.fn()}
      />,
    );

    expect(screen.getByText('浏览器资源更新失败')).toBeTruthy();
    expect(screen.getByText('浏览器资源完整性校验失败，已阻止安装。')).toBeTruthy();
    expect(screen.getByRole('button', { name: '重试更新' })).toBeTruthy();
  });

  it('does not show the idle install CTA label while downloading', () => {
    render(
      <PluginDetailDrawer
        plugin={makeBrowserPlugin()}
        workspaces={[]}
        mcpServers={[]}
        browserResourceStatus={makeStatus({
          state: 'downloading',
          progressPercent: 42,
        })}
        onInstallBrowserResource={vi.fn()}
        onClose={vi.fn()}
        onToggleGlobal={vi.fn()}
        onToggleFeature={vi.fn()}
        onConfigureFeature={vi.fn()}
        onSetWorkspaceOverride={vi.fn()}
      />,
    );

    expect(screen.getByText('正在下载 Chromium…')).toBeTruthy();
    expect(screen.getByText('42%')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '一键安装' })).toBeNull();
    const busyButton = document.querySelector('button[aria-busy="true"]');
    expect(busyButton).toBeTruthy();
    expect((busyButton as HTMLButtonElement).disabled).toBe(true);
  });
});
