import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  PLAUD_FORBIDDEN_SCOPES,
  PLAUD_READONLY_SCOPES,
  PLAUD_REGIONS,
  PLAUD_SERVER_IDS,
} from '../../../shared/plaudConnector';
import {
  OFFICIAL_PLAUD_PLUGIN_ID,
  type UnifiedPluginView,
} from '../../../shared/unifiedPlugin';
import { PluginDetailDrawer } from './PluginDetailDrawer';
import { maskPlaudAccount, PlaudPluginConfigSection } from './PlaudPluginConfigSection';

const mocks = vi.hoisted(() => ({
  apiGetJson: vi.fn(),
  apiPostJson: vi.fn(),
  apiFetch: vi.fn(),
  openExternal: vi.fn(),
  toggleMcpServerEnabled: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  config: { enablePlaudCnPreview: false } as { enablePlaudCnPreview?: boolean },
}));

vi.mock('@/api/apiFetch', () => ({
  apiGetJson: (...args: unknown[]) => mocks.apiGetJson(...args),
  apiPostJson: (...args: unknown[]) => mocks.apiPostJson(...args),
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
}));

vi.mock('@/utils/openExternal', () => ({
  openExternal: (...args: unknown[]) => mocks.openExternal(...args),
}));

vi.mock('@/config/services/mcpService', () => ({
  toggleMcpServerEnabled: (...args: unknown[]) => mocks.toggleMcpServerEnabled(...args),
}));

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: mocks.config,
    refreshConfig: vi.fn(),
  }),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    success: mocks.toastSuccess,
    error: mocks.toastError,
    warning: vi.fn(),
    info: vi.fn(),
  }),
}));

vi.mock('@/hooks/useCloseLayer', () => ({
  useCloseLayer: vi.fn(),
}));

const PLAUD_PLUGIN: UnifiedPluginView = {
  id: OFFICIAL_PLAUD_PLUGIN_ID,
  name: 'Plaud',
  description: '只读访问 Plaud 会议纪要与转写文本',
  category: 'official',
  origin: 'official',
  enabled: true,
  effectiveEnabled: true,
  protected: false,
  status: 'needs_config',
  setup: { authKind: 'oauth' },
  capabilities: {
    skills: ['agenteam-plaud'],
    commands: [],
    mcpServers: [PLAUD_SERVER_IDS.ai, PLAUD_SERVER_IDS.cn],
    cliTools: [],
    hooks: [],
  },
  developerMeta: { wrapperKind: 'mcp-service' },
};

describe('PlaudPluginConfigSection & PluginDetailDrawer', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.config = { enablePlaudCnPreview: false };
    await i18n.changeLanguage('zh-CN');
    mocks.openExternal.mockResolvedValue(undefined);
    mocks.toggleMcpServerEnabled.mockResolvedValue(undefined);
    mocks.apiFetch.mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
    mocks.apiGetJson.mockResolvedValue({
      success: true,
      status: 'disconnected',
      hasToken: false,
      storageBackend: 'keychain',
    });
    mocks.apiPostJson.mockResolvedValue({
      success: true,
      authUrl: 'https://mcp.plaud.ai/authorize?state=test',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('masks email, phone, and clientId identifiers without leaking raw values', () => {
    expect(maskPlaudAccount('alice@example.com')).toBe('al***@example.com');
    expect(maskPlaudAccount('13812345678')).toBe('138****5678');
    expect(maskPlaudAccount('client_99887766')).toBe('****7766');
    expect(maskPlaudAccount('****4321')).toBe('****4321');
    expect(maskPlaudAccount('')).toBeNull();
  });

  it('renders compliant PL text tile (no favicon.svg) and hides CN region by default even in zh-CN', async () => {
    const onPlaudConnectionChanged = vi.fn();
    render(
      <PluginDetailDrawer
        plugin={PLAUD_PLUGIN}
        workspaces={[]}
        mcpServers={[]}
        onClose={vi.fn()}
        onToggleGlobal={vi.fn()}
        onToggleFeature={vi.fn()}
        onConfigureFeature={vi.fn()}
        onSetWorkspaceOverride={vi.fn()}
        onPlaudConnectionChanged={onPlaudConnectionChanged}
      />,
    );

    const drawer = document.querySelector('[data-plugin-detail-drawer="plaud"]');
    expect(drawer).toBeInTheDocument();

    // Brand icon redline: neutral PL text tile, zero favicon.svg, zero custom Plaud SVG
    expect(drawer?.querySelector('[data-plaud-text-tile="PL"]')).toBeInTheDocument();
    expect(drawer?.innerHTML).not.toContain('favicon.svg');

    // Default: only Global (mcp.plaud.ai) is visible; CN is hidden even in zh-CN locale
    await waitFor(() => {
      expect(screen.getByRole('radio', { name: 'Global (mcp.plaud.ai)' })).toBeInTheDocument();
    });
    expect(screen.queryByRole('radio', { name: /mcp\.plaud\.cn/ })).not.toBeInTheDocument();
    expect(screen.getByText('只读 · 仅文字层')).toBeInTheDocument();
  });

  it('shows China Mainland region only when enablePlaudCnPreview is enabled', async () => {
    mocks.config = { enablePlaudCnPreview: true };

    render(<PlaudPluginConfigSection />);

    await waitFor(() => {
      expect(screen.getByRole('radio', { name: 'Global (mcp.plaud.ai)' })).toBeInTheDocument();
      expect(screen.getByRole('radio', { name: '中国大陆 (mcp.plaud.cn)' })).toBeInTheDocument();
    });

    const aiRadio = screen.getByRole('radio', { name: 'Global (mcp.plaud.ai)' });
    const cnRadio = screen.getByRole('radio', { name: '中国大陆 (mcp.plaud.cn)' });
    expect(aiRadio).toHaveAttribute('aria-checked', 'true');
    expect(cnRadio).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(cnRadio);
    expect(cnRadio).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(screen.getByRole('button', { name: '连接' }));
    await waitFor(() => {
      expect(mocks.apiPostJson).toHaveBeenCalledWith('/api/mcp/oauth/start', {
        serverId: PLAUD_REGIONS.cn.serverId,
        serverUrl: PLAUD_REGIONS.cn.mcpUrl,
        scopes: [...PLAUD_READONLY_SCOPES],
      });
    });
  });

  it('starts OAuth with read-only text scopes only and never requests forbidden scopes', async () => {
    vi.useFakeTimers();
    const onConnectionChanged = vi.fn();

    mocks.apiGetJson
      .mockResolvedValueOnce({
        success: true,
        status: 'disconnected',
        hasToken: false,
        storageBackend: 'keychain',
      })
      .mockResolvedValueOnce({
        success: true,
        status: 'connected',
        hasToken: true,
        storageBackend: 'keychain',
        clientIdHint: '****8899',
      });

    render(<PlaudPluginConfigSection onConnectionChanged={onConnectionChanged} />);
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByRole('button', { name: '连接' }));
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.apiPostJson).toHaveBeenCalledTimes(1);
    const [endpoint, body] = mocks.apiPostJson.mock.calls[0] as [
      string,
      { serverId: string; serverUrl: string; scopes: string[] },
    ];
    expect(endpoint).toBe('/api/mcp/oauth/start');
    expect(body.serverId).toBe(PLAUD_SERVER_IDS.ai);
    expect(body.serverUrl).toBe(PLAUD_REGIONS.ai.mcpUrl);
    expect(body.scopes).toEqual([...PLAUD_READONLY_SCOPES]);
    for (const forbidden of PLAUD_FORBIDDEN_SCOPES) {
      expect(body.scopes).not.toContain(forbidden);
    }
    expect(mocks.openExternal).toHaveBeenCalledWith('https://mcp.plaud.ai/authorize?state=test');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });

    expect(screen.getByText('已连接')).toBeInTheDocument();
    expect(screen.getByText('系统钥匙串')).toBeInTheDocument();
    expect(document.querySelector('[data-plaud-masked-account]')?.textContent).toBe('****8899');
    expect(document.querySelector('[data-plaud-pcs-hint]')?.textContent).toContain('云同步（PCS）');
    expect(onConnectionChanged).toHaveBeenCalled();
  });

  it('disconnects locally with honest notice and opens Plaud account settings on click', async () => {
    const onConnectionChanged = vi.fn();
    mocks.apiGetJson.mockResolvedValue({
      success: true,
      status: 'connected',
      hasToken: true,
      storageBackend: 'local_vault',
      accountLabel: 'alice@example.com',
    });

    render(<PlaudPluginConfigSection onConnectionChanged={onConnectionChanged} />);

    await waitFor(() => {
      expect(screen.getByText('已连接')).toBeInTheDocument();
    });
    expect(screen.getByText('本地加密库')).toBeInTheDocument();
    expect(document.querySelector('[data-plaud-masked-account]')?.textContent).toBe(
      'al***@example.com',
    );

    fireEvent.click(screen.getByRole('button', { name: '断开' }));

    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledWith('/api/mcp/oauth/token', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverId: PLAUD_SERVER_IDS.ai }),
      });
    });

    const notice = document.querySelector('[data-plaud-disconnect-notice]');
    expect(notice).toBeInTheDocument();
    expect(notice?.textContent).toContain('已移除本机授权；如需撤回云端授权请前往 Plaud 账号设置');
    expect(notice?.textContent).not.toContain('已在 Plaud 云端撤销');

    fireEvent.click(screen.getByRole('button', { name: 'Plaud 账号设置' }));
    expect(mocks.openExternal).toHaveBeenCalledWith('https://web.plaud.ai');
    expect(onConnectionChanged).toHaveBeenCalled();
  });

  it('requires disconnect confirmation when switching regions while connected', async () => {
    mocks.config = { enablePlaudCnPreview: true };
    mocks.apiGetJson.mockImplementation(async (url: string) => ({
      success: true,
      status: url.endsWith('/plaud') ? 'connected' : 'disconnected',
      hasToken: url.endsWith('/plaud'),
      storageBackend: 'keychain',
    }));

    render(<PlaudPluginConfigSection />);

    await waitFor(() => {
      expect(screen.getByText('已连接')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('radio', { name: '中国大陆 (mcp.plaud.cn)' }));
    expect(document.querySelector('[data-plaud-region-switch-notice]')).toBeInTheDocument();
    expect(screen.getByText('切换区服须断开当前授权并重新连接')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '断开并切换' }));
    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledWith('/api/mcp/oauth/token', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverId: PLAUD_SERVER_IDS.ai }),
      });
      expect(screen.getByRole('radio', { name: '中国大陆 (mcp.plaud.cn)' })).toHaveAttribute(
        'aria-checked',
        'true',
      );
    });
  });

  it('aborts region switch and preserves current region when disconnect fails', async () => {
    mocks.config = { enablePlaudCnPreview: true };
    mocks.apiGetJson.mockImplementation(async (url: string) => ({
      success: true,
      status: url.endsWith('/plaud') ? 'connected' : 'disconnected',
      hasToken: url.endsWith('/plaud'),
      storageBackend: 'keychain',
    }));
    mocks.apiFetch.mockResolvedValue({ ok: false, status: 500 });

    render(<PlaudPluginConfigSection />);

    await waitFor(() => {
      expect(screen.getByText('已连接')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('radio', { name: '中国大陆 (mcp.plaud.cn)' }));
    fireEvent.click(screen.getByRole('button', { name: '断开并切换' }));

    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith('断开 Plaud 授权失败');
    });
    expect(screen.getByRole('radio', { name: 'Global (mcp.plaud.ai)' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByRole('radio', { name: '中国大陆 (mcp.plaud.cn)' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
  });

  it('renders clean English copy under en-US locale', async () => {
    await i18n.changeLanguage('en-US');
    render(<PlaudPluginConfigSection />);

    await waitFor(() => {
      expect(screen.getByText('Read-only · Text only')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Connect' })).toBeInTheDocument();
    });
  });
});
