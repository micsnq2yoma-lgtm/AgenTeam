import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

import {
  BUILTIN_MARKETPLACE_PLUGINS,
  BUILTIN_MARKETPLACE_SOURCE_NAMES,
  MarketplaceCatalogError,
  marketplaceMcpServerId,
  marketplaceText,
  ownOAuthRedirectUri,
  parseMarketplacePlugin,
  toMcpServerDefinition,
} from './catalog';

const ROOT = join(__dirname);

function entry(name: string) {
  return {
    name,
    source: { source: 'local', path: `./plugins/${name}` },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    category: 'Productivity',
  };
}

function source(url: string, server: Record<string, unknown> = {}) {
  return {
    manifest: {
      name: 'demo',
      version: '1.0.0',
      interface: {
        displayName: 'Demo',
        developerName: 'Demo Inc.',
        shortDescription: 'short',
        longDescription: 'long',
        localizations: { 'zh-CN': { shortDescription: '简短' } },
      },
    },
    mcp: { mcpServers: { demo: { type: 'http', url, ...server } } },
    logoUrl: '/logo.svg',
  };
}

describe('builtin plugin marketplace data', () => {
  it('wires every plugin directory on disk and every marketplace entry', () => {
    const onDisk = readdirSync(join(ROOT, 'plugins')).sort();
    const marketplace = JSON.parse(
      readFileSync(join(ROOT, '.agents/plugins/marketplace.json'), 'utf8'),
    ) as { plugins: Array<{ name: string }> };
    const listed = marketplace.plugins.map(p => p.name).sort();
    expect([...BUILTIN_MARKETPLACE_SOURCE_NAMES].sort()).toEqual(onDisk);
    expect(listed).toEqual(onDisk);
    expect(BUILTIN_MARKETPLACE_PLUGINS.map(p => p.name).sort()).toEqual(onDisk);
  });

  it('keeps each plugin in the Codex layout with a logo', () => {
    for (const name of BUILTIN_MARKETPLACE_SOURCE_NAMES) {
      const dir = join(ROOT, 'plugins', name);
      expect(existsSync(join(dir, '.codex-plugin/plugin.json')), name).toBe(true);
      expect(existsSync(join(dir, '.mcp.json')), name).toBe(true);
      const assets = readdirSync(join(dir, 'assets'));
      expect(assets.some(f => /^logo\.(svg|png)$/.test(f)), name).toBe(true);
    }
  });

  it('ships only https remote MCP urls with no credentials', () => {
    for (const plugin of BUILTIN_MARKETPLACE_PLUGINS) {
      const url = new URL(plugin.mcp.url);
      expect(url.protocol).toBe('https:');
      expect(url.username + url.password + url.search).toBe('');
    }
    // No bundled file may carry header/env/secret-shaped fields.
    for (const name of BUILTIN_MARKETPLACE_SOURCE_NAMES) {
      const raw = readFileSync(join(ROOT, 'plugins', name, '.mcp.json'), 'utf8');
      expect(raw, name).not.toMatch(/headers|env|secret|token|client_id/i);
    }
  });

  it('provides Chinese text for every plugin', () => {
    for (const plugin of BUILTIN_MARKETPLACE_PLUGINS) {
      expect(plugin.text['zh-CN']?.shortDescription, plugin.name).toBeTruthy();
    }
  });
});

describe('parseMarketplacePlugin', () => {
  it('parses a valid connector and falls back to English text', () => {
    const plugin = parseMarketplacePlugin(entry('demo'), source('https://mcp.example.com/mcp'));
    expect(plugin.mcp).toEqual({ key: 'demo', type: 'http', url: 'https://mcp.example.com/mcp' });
    expect(marketplaceText(plugin, 'zh-CN').shortDescription).toBe('简短');
    expect(marketplaceText(plugin, 'zh-CN').longDescription).toBe('long');
    expect(marketplaceText(plugin, 'fr').shortDescription).toBe('short');
  });

  it.each([
    ['http://mcp.example.com/mcp', 'https'],
    ['https://user:pw@mcp.example.com/mcp', 'credentials'],
    ['https://mcp.example.com/mcp?key=abc', 'credentials'],
  ])('rejects unsafe url %s', (url, message) => {
    expect(() => parseMarketplacePlugin(entry('demo'), source(url))).toThrow(message);
  });

  it('rejects bundled headers and non-http transports', () => {
    expect(() => parseMarketplacePlugin(
      entry('demo'),
      source('https://mcp.example.com/mcp', { headers: { Authorization: 'x' } }),
    )).toThrow(MarketplaceCatalogError);
    expect(() => parseMarketplacePlugin(
      entry('demo'),
      source('https://mcp.example.com/mcp', { type: 'stdio' }),
    )).toThrow('only http');
  });

  it('rejects a manifest whose name does not match the marketplace entry', () => {
    expect(() => parseMarketplacePlugin(entry('other'), source('https://mcp.example.com/mcp')))
      .toThrow('name mismatch');
  });

  it('projects into a header-free AgenTeam MCP definition', () => {
    const plugin = parseMarketplacePlugin(entry('demo'), source('https://mcp.example.com/mcp'));
    const def = toMcpServerDefinition(plugin, 'zh-CN');
    expect(def).toMatchObject({
      id: marketplaceMcpServerId('demo'),
      type: 'http',
      url: 'https://mcp.example.com/mcp',
      isBuiltin: false,
      marketplacePlugin: 'demo',
      description: '简短',
    });
    expect(def.headers).toBeUndefined();
    expect(def.env).toBeUndefined();
  });
});

describe('own OAuth app connectors (C4)', () => {
  function withOwnApp(ownOAuthApp: unknown) {
    const base = source('https://mcp.example.com/mcp');
    return { ...base, manifest: { ...(base.manifest as object), 'x-agenteam': { ownOAuthApp } } };
  }
  const valid = { consoleURL: 'https://console.example.com/apps', callbackPort: 53682, clientSecretRequired: true, scopes: ['read'] };

  it('parses the spec and derives the exact loopback redirect URI providers must register', () => {
    const plugin = parseMarketplacePlugin(entry('demo'), withOwnApp(valid));
    expect(plugin.ownOAuthApp).toEqual({ consoleUrl: valid.consoleURL, callbackPort: 53682, clientSecretRequired: true, scopes: ['read'] });
    expect(ownOAuthRedirectUri(plugin.ownOAuthApp!)).toBe('http://127.0.0.1:53682/callback');
  });

  it('rejects unsafe or incomplete specs', () => {
    expect(() => parseMarketplacePlugin(entry('demo'), withOwnApp({ ...valid, callbackPort: 80 }))).toThrow('callbackPort');
    expect(() => parseMarketplacePlugin(entry('demo'), withOwnApp({ ...valid, scopes: [] }))).toThrow('scopes');
    expect(() => parseMarketplacePlugin(entry('demo'), withOwnApp({ ...valid, consoleURL: 'http://x.example.com' }))).toThrow('https');
  });

  it('ships Slack and Google connectors that require the user to bring an OAuth app', () => {
    const byName = new Map(BUILTIN_MARKETPLACE_PLUGINS.map(p => [p.name, p]));
    for (const name of ['slack', 'google-gmail', 'google-drive', 'google-calendar']) {
      const plugin = byName.get(name);
      expect(plugin?.ownOAuthApp, name).toBeTruthy();
      // Default scopes stay read-only: writes are opted into by the user.
      expect(plugin!.ownOAuthApp!.scopes.some(s => /write|send|modify|delete|compose|chat:write/.test(s)), name).toBe(false);
    }
    expect(byName.get('notion')?.ownOAuthApp).toBeUndefined();
  });
});
