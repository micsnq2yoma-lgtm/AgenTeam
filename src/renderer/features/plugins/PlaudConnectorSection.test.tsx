import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { PlaudStatus } from '@/config/services/plaudConnectorService';
import { OFFICIAL_PLUGIN_SPECS, type UnifiedPluginView } from '../../../shared/unifiedPlugin';
import { PluginDetailDrawer } from './PluginDetailDrawer';

const mocks = vi.hoisted(() => ({
  getPlaudStatus: vi.fn(),
  beginPlaudConnect: vi.fn(),
  completePlaudConnect: vi.fn(),
  cancelPlaudConnect: vi.fn(),
  syncPlaudNow: vi.fn(),
  disconnectPlaud: vi.fn(),
  onPlaudStatusChanged: vi.fn(),
  openExternal: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  cnPreview: false,
}));

vi.mock('@/config/services/plaudConnectorService', () => ({
  isPlaudError: (err: unknown) => typeof err === 'object' && err !== null && 'code' in err,
  getPlaudStatus: () => mocks.getPlaudStatus(),
  beginPlaudConnect: (region: string) => mocks.beginPlaudConnect(region),
  completePlaudConnect: () => mocks.completePlaudConnect(),
  cancelPlaudConnect: () => mocks.cancelPlaudConnect(),
  syncPlaudNow: () => mocks.syncPlaudNow(),
  disconnectPlaud: () => mocks.disconnectPlaud(),
  onPlaudStatusChanged: (handler: () => void) => mocks.onPlaudStatusChanged(handler),
}));

vi.mock('@/utils/openExternal', () => ({
  openExternal: (url: string) => mocks.openExternal(url),
}));

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({ config: { enablePlaudCnPreview: mocks.cnPreview } }),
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

const spec = OFFICIAL_PLUGIN_SPECS.find((s) => s.id === 'plaud')!;

const PLAUD_PLUGIN: UnifiedPluginView = {
  id: spec.id,
  name: spec.name,
  description: spec.description,
  category: 'official',
  origin: 'official',
  enabled: true,
  effectiveEnabled: true,
  protected: true,
  status: 'ready',
  capabilities: { skills: [], commands: [], mcpServers: [], cliTools: [], hooks: [] },
  developerMeta: { wrapperKind: 'bundle' },
};

const DISCONNECTED: PlaudStatus = {
  connected: false,
  region: null,
  connectedAtMs: null,
  reauthorizationRequired: false,
  syncing: false,
  lastSyncAtMs: null,
  lastError: null,
  importedCount: 0,
};

const CONNECTED: PlaudStatus = {
  ...DISCONNECTED,
  connected: true,
  region: 'ai',
  connectedAtMs: 1,
  lastSyncAtMs: Date.UTC(2026, 11, 1),
  importedCount: 3,
};

function renderDrawer() {
  return render(
    <PluginDetailDrawer
      plugin={PLAUD_PLUGIN}
      workspaces={[{ agentId: 'a1', name: 'A', pluginOverrides: undefined } as never]}
      mcpServers={[]}
      onClose={vi.fn()}
      onToggleGlobal={vi.fn()}
      onToggleFeature={vi.fn()}
      onConfigureFeature={vi.fn()}
      onSetWorkspaceOverride={vi.fn()}
    />,
  );
}

describe('Plaud recording connector', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.cnPreview = false;
    await i18n.changeLanguage('zh-CN');
    mocks.onPlaudStatusChanged.mockResolvedValue(undefined);
    mocks.openExternal.mockResolvedValue(undefined);
  });

  it('is a switchable connector card: no Agent capability, shared enable switch and per-Agent override', async () => {
    expect(spec).not.toHaveProperty('connectorOnly');
    expect(spec.skills).toEqual([]);
    expect(spec.mcpServerIds).toEqual([]);

    mocks.getPlaudStatus.mockResolvedValue(DISCONNECTED);
    renderDrawer();
    await screen.findByText('未连接');
    const toggle = screen.getByRole('switch', { name: /Plaud 录音连接器/ });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(document.body.querySelector('[data-plugin-scope-section]')).toBeInTheDocument();
    // Global region only unless the CN preview gate is on.
    expect(document.body.querySelector('[data-plaud-region]')).not.toBeInTheDocument();
  });

  it('connects through Rust: begin → open browser → complete', async () => {
    mocks.getPlaudStatus.mockResolvedValueOnce(DISCONNECTED).mockResolvedValue(CONNECTED);
    mocks.beginPlaudConnect.mockResolvedValue({ authorizationUrl: 'https://mcp.plaud.ai/authorize?x=1' });
    mocks.completePlaudConnect.mockResolvedValue(CONNECTED);

    renderDrawer();
    fireEvent.click(await screen.findByRole('button', { name: '连接' }));

    await waitFor(() => expect(mocks.completePlaudConnect).toHaveBeenCalled());
    expect(mocks.beginPlaudConnect).toHaveBeenCalledWith('ai');
    expect(mocks.openExternal).toHaveBeenCalledWith('https://mcp.plaud.ai/authorize?x=1');
    expect(await screen.findByText('已连接')).toBeInTheDocument();
    expect(screen.getByText('3 条录音')).toBeInTheDocument();
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Plaud 已连接');
  });

  it('offers the China mainland region only behind the preview gate', async () => {
    mocks.cnPreview = true;
    mocks.getPlaudStatus.mockResolvedValue(DISCONNECTED);
    mocks.beginPlaudConnect.mockRejectedValue({ code: 'cancelled', detail: '' });

    renderDrawer();
    fireEvent.click(await screen.findByRole('radio', { name: '中国大陆' }));
    fireEvent.click(screen.getByRole('button', { name: '连接' }));

    await waitFor(() => expect(mocks.beginPlaudConnect).toHaveBeenCalledWith('cn'));
    // A cancelled sign-in is not an error.
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('syncs on demand and reports the result', async () => {
    mocks.getPlaudStatus.mockResolvedValue(CONNECTED);
    mocks.syncPlaudNow.mockResolvedValue({ imported: 2, updated: 1, failed: 0 });

    renderDrawer();
    fireEvent.click(await screen.findByRole('button', { name: '立即同步' }));

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('新增 2 条，更新 1 条'));
  });

  it('asks for a reconnect when the authorization expired, without opening a browser on its own', async () => {
    mocks.getPlaudStatus.mockResolvedValue({
      ...CONNECTED,
      reauthorizationRequired: true,
      lastError: 'auth_required',
    });

    renderDrawer();
    expect(await screen.findByText('授权已过期')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新连接' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '立即同步' })).not.toBeInTheDocument();
    expect(mocks.beginPlaudConnect).not.toHaveBeenCalled();
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it('shows a failed background sync and refreshes on the Rust change event', async () => {
    let notify: () => void = () => undefined;
    mocks.onPlaudStatusChanged.mockImplementation(async (handler: () => void) => {
      notify = handler;
    });
    mocks.getPlaudStatus.mockResolvedValueOnce(CONNECTED).mockResolvedValue({
      ...CONNECTED,
      lastError: 'network_unreachable',
    });

    renderDrawer();
    await screen.findByText('3 条录音');
    notify();
    expect(await screen.findByText('无法连接 Plaud')).toBeInTheDocument();
  });

  it('disconnects', async () => {
    mocks.getPlaudStatus.mockResolvedValueOnce(CONNECTED).mockResolvedValue(DISCONNECTED);
    mocks.disconnectPlaud.mockResolvedValue(DISCONNECTED);

    renderDrawer();
    fireEvent.click(await screen.findByRole('button', { name: '断开' }));
    expect(await screen.findByText('未连接')).toBeInTheDocument();
  });
});
