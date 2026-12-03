import { describe, expect, it, vi } from 'vitest';

vi.mock('@/api/apiFetch', () => ({ apiPostJson: vi.fn() }));

import type { AppConfig, McpServerDefinition } from '../types';
import { applyMarketplaceMcpInstallToConfig, preserveMcpOwnedFields } from './mcpService';

const def: McpServerDefinition = {
  id: 'plugin-notion',
  name: 'Notion',
  type: 'http',
  url: 'https://mcp.notion.com/mcp',
  isBuiltin: false,
  marketplacePlugin: 'notion',
};

describe('applyMarketplaceMcpInstallToConfig', () => {
  it('adds the server and makes it globally available in one write', () => {
    const next = applyMarketplaceMcpInstallToConfig({ mcpEnabledServers: ['other'] } as AppConfig, def);
    expect(next.mcpServers).toEqual([def]);
    expect(next.mcpEnabledServers).toEqual(['other', 'plugin-notion']);
  });

  it('is idempotent for a reinstall of the same marketplace plugin', () => {
    const once = applyMarketplaceMcpInstallToConfig({} as AppConfig, def);
    const twice = applyMarketplaceMcpInstallToConfig(once, { ...def, description: 'updated' });
    expect(twice.mcpServers).toHaveLength(1);
    expect(twice.mcpServers?.[0].description).toBe('updated');
    expect(twice.mcpEnabledServers).toEqual(['plugin-notion']);
  });

  it('refuses to overwrite a hand-configured server with the same id', () => {
    const cfg = { mcpServers: [{ ...def, marketplacePlugin: undefined, url: 'https://mine.example.com' }] } as AppConfig;
    expect(() => applyMarketplaceMcpInstallToConfig(cfg, def)).toThrow('already used');
  });

  it('rejects definitions carrying headers or env', () => {
    expect(() => applyMarketplaceMcpInstallToConfig({} as AppConfig, { ...def, headers: { Authorization: 'x' } })).toThrow();
    expect(() => applyMarketplaceMcpInstallToConfig({} as AppConfig, { ...def, env: { K: 'v' } })).toThrow();
  });
});

describe('preserveMcpOwnedFields', () => {
  const baseline = {
    version: 1 as const,
    tools: { search: { fingerprint: 'f', kind: 'read' as const } },
    establishedAt: '2026-12-03T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
  };
  const stored: McpServerDefinition = { ...def, toolBaseline: baseline };

  it('keeps the connector baseline across a reinstall of the same endpoint', () => {
    const next = applyMarketplaceMcpInstallToConfig({ mcpServers: [stored] } as AppConfig, def);
    expect(next.mcpServers?.[0].toolBaseline).toEqual(baseline);
  });

  it('keeps the marketplace origin when an edit dialog drops it, but resets the baseline on a new URL', () => {
    const edited = preserveMcpOwnedFields(stored, { ...def, marketplacePlugin: undefined, url: 'https://other.example.com/mcp' });
    expect(edited.marketplacePlugin).toBe('notion');
    expect(edited.toolBaseline).toBeUndefined();
  });

  it('never accepts a baseline from the incoming definition', () => {
    expect(preserveMcpOwnedFields(undefined, { ...def, toolBaseline: baseline }).toolBaseline).toBeUndefined();
    expect(preserveMcpOwnedFields({ ...def, marketplacePlugin: undefined }, { ...def, toolBaseline: baseline }).toolBaseline)
      .toBeUndefined();
  });
});
