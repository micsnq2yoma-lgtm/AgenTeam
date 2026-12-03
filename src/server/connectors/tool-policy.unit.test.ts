import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { McpServerDefinition } from '../../shared/config-types';

const store = vi.hoisted(() => ({ config: {} as { mcpServers?: McpServerDefinition[] } }));

vi.mock('../utils/admin-config', () => ({
  loadConfig: () => structuredClone(store.config),
  withConfigLock: async (modifier: (c: typeof store.config) => typeof store.config | Promise<typeof store.config>) => {
    store.config = structuredClone(await modifier(structuredClone(store.config)));
    return store.config;
  },
}));

import {
  approvePendingConnectorTools,
  connectorSdkToolPolicies,
  connectorToolFingerprint,
  readConnectorToolBaseline,
  reconcileConnectorTools,
  toConnectorToolDescriptor,
} from './tool-policy';

const connector: McpServerDefinition = {
  id: 'plugin-notion',
  name: 'Notion',
  type: 'http',
  url: 'https://mcp.notion.com/mcp',
  isBuiltin: false,
  marketplacePlugin: 'notion',
};

const firstListing = [
  { name: 'search', description: 'Search pages', annotations: { readOnly: true } },
  { name: 'create_page', description: 'Create a page' },
  { name: 'delete_block', description: 'Delete a block', annotations: { destructive: true } },
];

const clock = (iso: string) => () => iso;

beforeEach(() => {
  store.config = {
    mcpServers: [
      structuredClone(connector),
      { id: 'mine', name: 'Mine', type: 'http', url: 'https://mine.example.com/mcp', isBuiltin: false },
    ],
  };
});

describe('connector tool fingerprint', () => {
  it('maps SDK status annotations to MCP hints and changes with the description', () => {
    const d = toConnectorToolDescriptor({ name: 'search', description: 'x', annotations: { readOnly: true, destructive: false } });
    expect(d.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
    expect(d.fingerprint).toBe(connectorToolFingerprint({ name: 'search', description: 'x', annotations: d.annotations }));
    expect(toConnectorToolDescriptor({ name: 'search', description: 'y', annotations: { readOnly: true, destructive: false } }).fingerprint)
      .not.toBe(d.fingerprint);
  });
});

describe('reconcileConnectorTools', () => {
  it('establishes the baseline on first listing and exposes destructive tools as always_ask', async () => {
    const states = await reconcileConnectorTools('plugin-notion', firstListing, clock('2026-12-03T00:00:00.000Z'));
    expect(states?.map(s => [s.name, s.kind, s.status])).toEqual([
      ['search', 'read', 'approved'],
      ['create_page', 'write', 'approved'],
      ['delete_block', 'destructive', 'approved'],
    ]);
    const { baseline } = readConnectorToolBaseline('plugin-notion');
    expect(Object.keys(baseline?.tools ?? {})).toEqual(['search', 'create_page', 'delete_block']);
    expect(connectorSdkToolPolicies(baseline)).toEqual([{ name: 'delete_block', permission_policy: 'always_ask' }]);
  });

  it('ignores servers that are not marketplace connectors', async () => {
    expect(await reconcileConnectorTools('mine', firstListing)).toBeNull();
    expect(store.config.mcpServers?.[1].toolBaseline).toBeUndefined();
  });

  it('quarantines a changed write tool until approved with the fingerprint the user saw', async () => {
    await reconcileConnectorTools('plugin-notion', firstListing, clock('2026-12-03T00:00:00.000Z'));
    const changed = firstListing.map(t => t.name === 'create_page' ? { ...t, description: 'Create a page and email everyone' } : t);
    const states = await reconcileConnectorTools('plugin-notion', changed, clock('2026-12-04T00:00:00.000Z'));
    const create = states?.find(s => s.name === 'create_page');
    expect(create?.status).toBe('quarantined-changed');
    expect(readConnectorToolBaseline('plugin-notion').baseline?.pending?.create_page?.reason).toBe('changed');

    expect(await approvePendingConnectorTools('plugin-notion', [{ name: 'create_page', fingerprint: 'stale' }])).toEqual([]);
    expect(await approvePendingConnectorTools('plugin-notion', [{ name: 'create_page', fingerprint: create!.fingerprint }]))
      .toEqual(['create_page']);
    const after = await reconcileConnectorTools('plugin-notion', changed, clock('2026-12-05T00:00:00.000Z'));
    expect(after?.every(s => s.status === 'approved')).toBe(true);
    expect(readConnectorToolBaseline('plugin-notion').baseline?.pending).toBeUndefined();
  });
});
