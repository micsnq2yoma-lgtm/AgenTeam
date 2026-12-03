import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { McpServerDefinition } from '../../shared/config-types';
import PluginMarketplaceSection from './PluginMarketplaceSection';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  fetch: vi.fn(),
  install: vi.fn(),
  remove: vi.fn(),
  refresh: vi.fn(),
  openExternal: vi.fn(),
  servers: [] as McpServerDefinition[],
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/api/apiFetch', () => ({
  apiGetJson: (...args: unknown[]) => mocks.get(...args),
  apiPostJson: (...args: unknown[]) => mocks.post(...args),
  apiFetch: (...args: unknown[]) => mocks.fetch(...args),
}));
vi.mock('@/components/Toast', () => ({ useToast: () => mocks.toast }));
vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({ config: { mcpServers: mocks.servers }, refreshConfig: mocks.refresh }),
}));
vi.mock('@/config/services/mcpService', () => ({
  installMarketplaceMcpServer: (...args: unknown[]) => mocks.install(...args),
  deleteCustomMcpServer: (...args: unknown[]) => mocks.remove(...args),
}));
vi.mock('@/plugin-marketplace/catalog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/plugin-marketplace/catalog')>();
  return {
    ...actual,
    // Mark one entry unavailable to cover the "coming soon" state.
    BUILTIN_MARKETPLACE_PLUGINS: actual.BUILTIN_MARKETPLACE_PLUGINS.map(p =>
      p.name === 'miro' ? { ...p, installation: 'NOT_AVAILABLE' as const } : p),
  };
});
vi.mock('@/utils/openExternal', () => ({
  openExternal: (...args: unknown[]) => mocks.openExternal(...args),
}));

describe('PluginMarketplaceSection', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en-US');
    for (const fn of [mocks.get, mocks.post, mocks.fetch, mocks.install, mocks.remove, mocks.refresh, mocks.openExternal, mocks.toast.success, mocks.toast.error]) {
      fn.mockReset();
    }
    mocks.servers = [];
    mocks.get.mockResolvedValue({ success: true, status: 'disconnected' });
    mocks.post.mockResolvedValue({ success: true, authUrl: 'https://auth.example.com/authorize' });
  });

  it('lists every built-in connector with an install action', () => {
    render(<PluginMarketplaceSection />);
    const card = screen.getByTestId('marketplace-card-notion');
    expect(within(card).getByText('Notion')).toBeTruthy();
    expect(within(card).getByRole('button', { name: /install/i })).toBeTruthy();
    expect(screen.getByTestId('marketplace-card-linear')).toBeTruthy();
  });

  it('installs as a header-free http MCP and starts OAuth on install', async () => {
    const user = userEvent.setup();
    mocks.install.mockResolvedValue(undefined);
    render(<PluginMarketplaceSection />);
    await user.click(within(screen.getByTestId('marketplace-card-linear')).getByRole('button', { name: /install/i }));

    await waitFor(() => expect(mocks.install).toHaveBeenCalledTimes(1));
    const def = mocks.install.mock.calls[0][0] as McpServerDefinition;
    expect(def).toMatchObject({
      id: 'plugin-linear',
      type: 'http',
      url: 'https://mcp.linear.app/mcp',
      marketplacePlugin: 'linear',
    });
    expect(def.headers).toBeUndefined();
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/mcp/oauth/start', {
      serverId: 'plugin-linear',
      serverUrl: 'https://mcp.linear.app/mcp',
    }));
    expect(mocks.openExternal).toHaveBeenCalledWith('https://auth.example.com/authorize');
  });

  it('shows connect for an installed but unauthorized connector, connected once authorized', async () => {
    mocks.servers = [
      { id: 'plugin-notion', name: 'Notion', type: 'http', url: 'https://mcp.notion.com/mcp', isBuiltin: false, marketplacePlugin: 'notion' },
      { id: 'plugin-sentry', name: 'Sentry', type: 'http', url: 'https://mcp.sentry.dev/mcp', isBuiltin: false, marketplacePlugin: 'sentry' },
    ];
    mocks.get.mockImplementation(async (url: string) => ({
      success: true,
      status: url.endsWith('plugin-sentry') ? 'connected' : 'disconnected',
    }));
    render(<PluginMarketplaceSection />);
    expect(within(screen.getByTestId('marketplace-card-notion')).getByRole('button', { name: /connect/i })).toBeTruthy();
    await waitFor(() => expect(within(screen.getByTestId('marketplace-card-sentry')).getByText('Connected')).toBeTruthy());
  });

  it('asks for the user\'s own OAuth app on first connect and sends it as manual OAuth config', async () => {
    const user = userEvent.setup();
    mocks.servers = [
      { id: 'plugin-slack', name: 'Slack', type: 'http', url: 'https://mcp.slack.com/mcp', isBuiltin: false, marketplacePlugin: 'slack' },
    ];
    render(<PluginMarketplaceSection />);
    await user.click(within(screen.getByTestId('marketplace-card-slack')).getByRole('button', { name: /connect/i }));

    const dialog = await screen.findByRole('dialog', { name: /connect slack/i });
    expect(within(dialog).getByText('http://127.0.0.1:53682/callback')).toBeTruthy();
    expect(mocks.post).not.toHaveBeenCalled();
    const submit = within(dialog).getByRole('button', { name: /save and authorize/i });
    expect((submit as HTMLButtonElement).disabled).toBe(true);

    await user.type(within(dialog).getByLabelText('Client ID'), 'my-client-id');
    await user.type(within(dialog).getByLabelText(/Client Secret/), 'my-secret');
    await user.click(submit);

    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    const [url, body] = mocks.post.mock.calls[0] as [string, Record<string, unknown>];
    expect(url).toBe('/api/mcp/oauth/start');
    expect(body).toMatchObject({
      serverId: 'plugin-slack',
      serverUrl: 'https://mcp.slack.com/mcp',
      clientId: 'my-client-id',
      clientSecret: 'my-secret',
      callbackPort: 53682,
    });
    expect(body.scopes).toContain('channels:read');
  });

  it('reconnects without asking again once the user\'s OAuth app is stored', async () => {
    const user = userEvent.setup();
    mocks.servers = [
      { id: 'plugin-slack', name: 'Slack', type: 'http', url: 'https://mcp.slack.com/mcp', isBuiltin: false, marketplacePlugin: 'slack' },
    ];
    mocks.get.mockResolvedValue({ success: true, status: 'expired', hasManualConfig: true });
    render(<PluginMarketplaceSection />);
    await waitFor(() => expect(mocks.get).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 0));
    await user.click(within(screen.getByTestId('marketplace-card-slack')).getByRole('button', { name: /connect/i }));

    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/mcp/oauth/start', {
      serverId: 'plugin-slack',
      serverUrl: 'https://mcp.slack.com/mcp',
    }));
    expect(screen.queryByRole('dialog', { name: /connect slack/i })).toBeNull();
  });

  it('revokes the token before removing the server, and keeps it if revoke fails', async () => {
    const user = userEvent.setup();
    mocks.servers = [
      { id: 'plugin-notion', name: 'Notion', type: 'http', url: 'https://mcp.notion.com/mcp', isBuiltin: false, marketplacePlugin: 'notion' },
    ];
    mocks.fetch.mockResolvedValueOnce({ ok: false, status: 500 });
    render(<PluginMarketplaceSection />);

    await user.click(screen.getByTestId('marketplace-card-notion'));
    await user.click(screen.getByRole('button', { name: /disconnect and remove/i }));
    await user.click(screen.getByRole('button', { name: /^remove$/i }));
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());
    expect(mocks.remove).not.toHaveBeenCalled();

    mocks.fetch.mockResolvedValueOnce({ ok: true, status: 200 });
    await user.click(screen.getByRole('button', { name: /disconnect and remove/i }));
    await user.click(screen.getByRole('button', { name: /^remove$/i }));
    await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith('plugin-notion'));
    const [url, init] = mocks.fetch.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('/api/mcp/oauth/token');
    expect(init.method).toBe('DELETE');
  });

  it('shows an unavailable connector as coming soon without an install action', async () => {
    const user = userEvent.setup();
    render(<PluginMarketplaceSection />);
    const card = screen.getByTestId('marketplace-card-miro');
    expect(within(card).getByText('Coming soon')).toBeTruthy();
    expect(within(card).queryByRole('button', { name: /install/i })).toBeNull();
    await user.click(card);
    expect(screen.getByText(/still being verified/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /disconnect and remove/i })).toBeNull();
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it('shows pending connector tools and approves them with the fingerprint shown', async () => {
    const user = userEvent.setup();
    mocks.servers = [{
      id: 'plugin-notion', name: 'Notion', type: 'http', url: 'https://mcp.notion.com/mcp', isBuiltin: false, marketplacePlugin: 'notion',
      toolBaseline: {
        version: 1,
        establishedAt: '2026-12-03T00:00:00.000Z',
        updatedAt: '2026-12-04T00:00:00.000Z',
        tools: {
          search: { fingerprint: 's', kind: 'read' },
          delete_block: { fingerprint: 'd', kind: 'destructive' },
        },
        pending: {
          move_page: { fingerprint: 'm1', kind: 'write', reason: 'new', detectedAt: '2026-12-04T00:00:00.000Z', description: 'Move a page' },
        },
      },
    }];
    mocks.post.mockResolvedValue({ success: true, approved: ['move_page'] });
    render(<PluginMarketplaceSection />);

    const card = screen.getByTestId('marketplace-card-notion');
    expect(within(card).getByText('1 to review')).toBeTruthy();
    await user.click(card);
    const panel = screen.getByTestId('connector-tools');
    expect(within(panel).getByText('Read 1 · Write 0 · Destructive 1')).toBeTruthy();
    expect(within(panel).getByText('Move a page')).toBeTruthy();
    await user.click(within(panel).getByRole('button', { name: 'Allow' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/mcp/connector-tools/approve', {
      serverId: 'plugin-notion',
      tools: [{ name: 'move_page', fingerprint: 'm1' }],
    }));
    expect(mocks.refresh).toHaveBeenCalled();
  });
});
