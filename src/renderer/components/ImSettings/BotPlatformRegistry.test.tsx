import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { InstalledPlugin } from '../../../shared/types/im';
import type { Project } from '@/config/types';
import BotPlatformRegistry from './BotPlatformRegistry';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('@/utils/browserMock', () => ({
  isTauriEnvironment: () => true,
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function plugin(pluginId: string, npmSpec: string): InstalledPlugin {
  return {
    pluginId,
    npmSpec,
    installDir: `/tmp/${pluginId}`,
    manifest: { name: pluginId, description: pluginId },
    packageVersion: '1.0.0',
  };
}

function promotedCard(name: string): HTMLElement {
  const image = screen.getByAltText(name);
  const card = image.closest('.group');
  if (!(card instanceof HTMLElement)) {
    throw new Error(`Card not found for ${name}`);
  }
  return card;
}

describe('BotPlatformRegistry', () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it('keeps promoted install state isolated when installs start concurrently', async () => {
    const wecomInstall = deferred<InstalledPlugin>();
    const weixinInstall = deferred<InstalledPlugin>();

    invokeMock.mockImplementation((command: string, args?: { npmSpec?: string }) => {
      if (command === 'cmd_list_openclaw_plugins') return Promise.resolve([]);
      if (command === 'cmd_install_openclaw_plugin' && args?.npmSpec === '@wecom/wecom-openclaw-plugin') {
        return wecomInstall.promise;
      }
      if (command === 'cmd_install_openclaw_plugin' && args?.npmSpec === '@tencent-weixin/openclaw-weixin') {
        return weixinInstall.promise;
      }
      return Promise.reject(new Error(`Unexpected invoke: ${command}`));
    });

    render(<BotPlatformRegistry projects={[]} onAddToWorkspace={vi.fn()} />);

    await waitFor(() => {
      expect(within(promotedCard('企业微信')).getByRole('button', { name: '安装' })).toBeEnabled();
      expect(within(promotedCard('微信')).getByRole('button', { name: '安装' })).toBeEnabled();
    });

    fireEvent.click(within(promotedCard('企业微信')).getByRole('button', { name: '安装' }));
    await waitFor(() => {
      expect(within(promotedCard('企业微信')).getByRole('button', { name: '安装中' })).toBeDisabled();
    });

    fireEvent.click(within(promotedCard('微信')).getByRole('button', { name: '安装' }));

    await waitFor(() => {
      expect(within(promotedCard('企业微信')).getByRole('button', { name: '安装中' })).toBeDisabled();
      expect(within(promotedCard('微信')).getByRole('button', { name: '安装中' })).toBeDisabled();
    });

    weixinInstall.resolve(plugin('openclaw-weixin', '@tencent-weixin/openclaw-weixin'));

    await waitFor(() => {
      expect(within(promotedCard('企业微信')).getByRole('button', { name: '安装中' })).toBeDisabled();
      expect(within(promotedCard('微信')).getByText('v1.0.0')).toBeInTheDocument();
      expect(within(promotedCard('微信')).getByRole('button', { name: '添加到团队' })).toBeEnabled();
      expect(screen.queryByRole('heading', { name: '选择团队' })).not.toBeInTheDocument();
    });

    wecomInstall.resolve(plugin('wecom-openclaw-plugin', '@wecom/wecom-openclaw-plugin'));

    await waitFor(() => {
      expect(within(promotedCard('企业微信')).getByText('v1.0.0')).toBeInTheDocument();
      expect(within(promotedCard('微信')).getByText('v1.0.0')).toBeInTheDocument();
    });
  });

  it('opens the workspace picker from an available bot and returns the chosen project and platform', async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === 'cmd_list_openclaw_plugins') return Promise.resolve([]);
      return Promise.reject(new Error(`Unexpected invoke: ${command}`));
    });
    const project: Project = {
      id: 'atmer',
      name: 'atmer',
      path: '/workspace/atmer',
      providerId: null,
      permissionMode: null,
    };
    const onAddToWorkspace = vi.fn();

    render(
      <BotPlatformRegistry
        projects={[project]}
        onAddToWorkspace={onAddToWorkspace}
      />,
    );

    await waitFor(() => expect(within(promotedCard('Telegram')).getByRole('button', { name: '添加到团队' })).toBeEnabled());
    fireEvent.click(within(promotedCard('Telegram')).getByRole('button', { name: '添加到团队' }));
    expect(screen.getByRole('heading', { name: '选择团队' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /atmer/u }));

    expect(onAddToWorkspace).toHaveBeenCalledWith('telegram', project);
  });

  it('renders 6 compact 3-column IM platform cards with binding counts and installs on Configure click', async () => {
    invokeMock.mockImplementation((command: string, args?: { npmSpec?: string }) => {
      if (command === 'cmd_list_openclaw_plugins') {
        return Promise.resolve([plugin('openclaw-weixin', '@tencent-weixin/openclaw-weixin')]);
      }
      if (command === 'cmd_install_openclaw_plugin' && args?.npmSpec === '@larksuite/openclaw-lark') {
        return Promise.resolve(plugin('openclaw-lark', '@larksuite/openclaw-lark'));
      }
      return Promise.reject(new Error(`Unexpected invoke: ${command}`));
    });

    const project: Project = {
      id: 'atmer',
      name: 'atmer',
      path: '/workspace/atmer',
      providerId: null,
      permissionMode: null,
    };
    const onAddToWorkspace = vi.fn();

    render(
      <BotPlatformRegistry
        compactGrid
        hideTitle
        projects={[project]}
        agents={[
          {
            id: 'agent-1',
            name: 'Team A',
            enabled: true,
            channels: [
              { id: 'ch-1', type: 'openclaw:openclaw-weixin', enabled: true },
            ],
          },
        ]}
        onAddToWorkspace={onAddToWorkspace}
      />,
    );

    await waitFor(() => {
      expect(document.querySelectorAll('[data-bot-card]')).toHaveLength(6);
    });
    expect(screen.queryByRole('button', { name: '安装社区插件' })).not.toBeInTheDocument();

    const weixinCard = document.querySelector('[data-bot-card="openclaw-weixin"]') as HTMLElement;
    expect(within(weixinCard).getByText('微信')).toBeInTheDocument();
    expect(within(weixinCard).getByText('1 个在线')).toBeInTheDocument();

    const feishuCard = document.querySelector('[data-bot-card="openclaw-lark"]') as HTMLElement;
    expect(within(feishuCard).getByText('未绑定')).toBeInTheDocument();

    // Clicking Configure on uninstalled Feishu auto-installs then opens workspace picker
    fireEvent.click(within(feishuCard).getByRole('button', { name: '配置' }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '选择团队' })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /atmer/u }));
    expect(onAddToWorkspace).toHaveBeenCalledWith('openclaw:openclaw-lark', project);
  });

  it('omits the community plugin install trigger while preserving already-installed community bot cards', async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === 'cmd_list_openclaw_plugins') {
        return Promise.resolve([plugin('custom-im', '@community/custom-im')]);
      }
      return Promise.reject(new Error(`Unexpected invoke: ${command}`));
    });
    const project: Project = {
      id: 'atmer',
      name: 'atmer',
      path: '/workspace/atmer',
      providerId: null,
      permissionMode: null,
    };
    const onAddToWorkspace = vi.fn();

    render(
      <BotPlatformRegistry
        compactGrid
        hideTitle
        projects={[project]}
        onAddToWorkspace={onAddToWorkspace}
      />,
    );

    await waitFor(() => {
      expect(document.querySelectorAll('[data-bot-card]')).toHaveLength(7);
    });
    expect(screen.queryByRole('button', { name: '安装社区插件' })).not.toBeInTheDocument();

    const customCard = document.querySelector('[data-bot-card="openclaw:custom-im"]') as HTMLElement;
    expect(within(customCard).getByText('custom-im')).toBeInTheDocument();
    fireEvent.click(within(customCard).getByRole('button', { name: '配置' }));
    expect(screen.getByRole('heading', { name: '选择团队' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /atmer/u }));
    expect(onAddToWorkspace).toHaveBeenCalledWith('openclaw:custom-im', project);
  });
});
