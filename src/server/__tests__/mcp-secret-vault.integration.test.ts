import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createServer, type IncomingMessage, type Server } from 'http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  CREDENTIAL_CAPABILITY_HEADER,
  getSecretVault,
  initCredentialCapability,
  resetCredentialCapabilityForTests,
  setSecretVaultForTests,
  VaultUnavailableError,
  type SecretDocument,
  type SecretVault,
} from '../mcp-oauth/secret-vault';
import {
  clearServerToken,
  getServerState,
  hydrateServerState,
  resetStateStoreCacheForTests,
  setServerToken,
  updateServerState,
} from '../mcp-oauth/state-store';
import { authorizeServer, getOAuthStatus } from '../mcp-oauth';
import { cancelFlow } from '../mcp-oauth/authorization';
import { _resetProxyStateForTests } from '../proxy-state';
import { INTERNAL_CLI_TOKEN_ENV, INTERNAL_CLI_TOKEN_HEADER } from '../../shared/externalCliCapabilities';

const CAPABILITY = 'a'.repeat(64);
const originalConfigDir = process.env.AGENTEAM_CONFIG_DIR;
const originalPort = process.env.AGENTEAM_MANAGEMENT_PORT;

let configDir: string;

class MemoryVault implements SecretVault {
  readonly kind = 'file' as const;
  entries = new Map<string, SecretDocument>();
  failing = false;
  async get(key: string) {
    if (this.failing) throw new VaultUnavailableError('down');
    return this.entries.get(key) ?? null;
  }
  async put(key: string, secrets: SecretDocument) {
    if (this.failing) throw new VaultUnavailableError('down');
    if (Object.keys(secrets).length === 0) this.entries.delete(key);
    else this.entries.set(key, { ...secrets });
  }
  async delete(key: string) {
    if (this.failing) throw new VaultUnavailableError('down');
    this.entries.delete(key);
  }
}

function stateText(): string {
  return readFileSync(join(configDir, 'mcp_oauth_state.json'), 'utf-8');
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'agenteam-vault-test-'));
  process.env.AGENTEAM_CONFIG_DIR = configDir;
  delete process.env.AGENTEAM_MANAGEMENT_PORT;
  resetStateStoreCacheForTests();
  resetCredentialCapabilityForTests();
  _resetProxyStateForTests(null, {});
});

afterEach(() => {
  setSecretVaultForTests(null);
  resetCredentialCapabilityForTests();
  resetStateStoreCacheForTests();
  delete process.env.AGENTEAM_CREDENTIAL_CAPABILITY_STDIN;
  if (originalConfigDir === undefined) delete process.env.AGENTEAM_CONFIG_DIR;
  else process.env.AGENTEAM_CONFIG_DIR = originalConfigDir;
  if (originalPort === undefined) delete process.env.AGENTEAM_MANAGEMENT_PORT;
  else process.env.AGENTEAM_MANAGEMENT_PORT = originalPort;
  rmSync(configDir, { recursive: true, force: true });
});

describe('credential capability', () => {
  test('stdin is only read when Rust set the flag, and the flag is not inherited', () => {
    let reads = 0;
    initCredentialCapability(() => { reads++; return `${CAPABILITY}\n`; });
    expect(reads).toBe(0);

    process.env.AGENTEAM_CREDENTIAL_CAPABILITY_STDIN = '1';
    initCredentialCapability(() => { reads++; return 'not-a-capability\n'; });
    expect(reads).toBe(1);
    expect(process.env.AGENTEAM_CREDENTIAL_CAPABILITY_STDIN).toBeUndefined();
  });
});

describe('Rust secret vault client', () => {
  let server: Server;
  let requests: Array<{ path: string; capability: string | undefined; internal: string | undefined; body: unknown }>;
  let docs: Map<string, SecretDocument>;

  beforeEach(async () => {
    requests = [];
    docs = new Map();
    server = createServer((req: IncomingMessage, res) => {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { key: string; secrets?: SecretDocument };
        const capability = req.headers[CREDENTIAL_CAPABILITY_HEADER.toLowerCase()] as string | undefined;
        requests.push({ path: req.url ?? '', capability, internal: req.headers[INTERNAL_CLI_TOKEN_HEADER] as string | undefined, body });
        res.setHeader('Content-Type', 'application/json');
        if (capability !== CAPABILITY) {
          res.statusCode = 403;
          res.end(JSON.stringify({ ok: false, code: 'forbidden' }));
          return;
        }
        if (req.url?.endsWith('/put')) docs.set(body.key, body.secrets ?? {});
        if (req.url?.endsWith('/delete')) docs.delete(body.key);
        res.end(JSON.stringify({ ok: true, secrets: docs.get(body.key) ?? null }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    process.env.AGENTEAM_MANAGEMENT_PORT = String((server.address() as AddressInfo).port);
    process.env[INTERNAL_CLI_TOKEN_ENV] = 'internal-caller';
  });

  afterEach(async () => {
    delete process.env[INTERNAL_CLI_TOKEN_ENV];
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  test('uses the capability header and fails closed without it', async () => {
    const vault = getSecretVault(configDir);
    expect(vault.kind).toBe('rust');
    await expect(vault.get('mcp-oauth:notion')).rejects.toBeInstanceOf(VaultUnavailableError);
    expect(requests).toHaveLength(0);

    process.env.AGENTEAM_CREDENTIAL_CAPABILITY_STDIN = '1';
    initCredentialCapability(() => `${CAPABILITY}\n`);
    await vault.put('mcp-oauth:notion', { accessToken: 'secret' });
    expect(await vault.get('mcp-oauth:notion')).toEqual({ accessToken: 'secret' });
    await vault.delete('mcp-oauth:notion');
    expect(await vault.get('mcp-oauth:notion')).toBeNull();
    expect(requests.map(r => r.path)).toEqual([
      '/api/credentials/mcp/put',
      '/api/credentials/mcp/get',
      '/api/credentials/mcp/delete',
      '/api/credentials/mcp/get',
    ]);
    expect(requests.every(r => r.capability === CAPABILITY && r.internal === 'internal-caller')).toBe(true);
  });

  test('a rejected capability surfaces as vault unavailable', async () => {
    resetCredentialCapabilityForTests('b'.repeat(64));
    await expect(getSecretVault(configDir).get('mcp-oauth:notion')).rejects.toBeInstanceOf(VaultUnavailableError);
  });
});

describe('OAuth state store with a secret vault', () => {
  let vault: MemoryVault;
  beforeEach(() => {
    vault = new MemoryVault();
    setSecretVaultForTests(vault);
  });

  test('token secrets live only in the vault; the state file keeps metadata', async () => {
    await setServerToken('notion', {
      accessToken: 'live-access',
      refreshToken: 'live-refresh',
      tokenType: 'Bearer',
      expiresAt: Date.now() + 3600_000,
    });
    expect(stateText()).not.toContain('live-access');
    expect(stateText()).not.toContain('live-refresh');
    expect(getServerState('notion')?.token?.hasRefreshToken).toBe(true);
    expect(vault.entries.get('mcp-oauth:notion')).toEqual({ accessToken: 'live-access', refreshToken: 'live-refresh' });
    expect((await hydrateServerState('notion'))?.token?.accessToken).toBe('live-access');

    await clearServerToken('notion');
    expect(vault.entries.has('mcp-oauth:notion')).toBe(false);
    expect((await hydrateServerState('notion'))?.token).toBeUndefined();
  });

  test('client secrets move to the vault and are dropped when the config loses them', async () => {
    await updateServerState('notion', {
      manualConfig: { clientId: 'cid', clientSecret: 'manual-secret' },
    });
    expect(stateText()).not.toContain('manual-secret');
    expect((await hydrateServerState('notion'))?.manualConfig?.clientSecret).toBe('manual-secret');

    await updateServerState('notion', { manualConfig: { clientId: 'cid' } });
    expect((await hydrateServerState('notion'))?.manualConfig?.clientSecret).toBeUndefined();
  });

  test('a vault outage never writes a token to the state file', async () => {
    vault.failing = true;
    await expect(setServerToken('notion', {
      accessToken: 'unsaved-access',
      tokenType: 'Bearer',
    })).rejects.toThrow();
    let text = '';
    try { text = stateText(); } catch { /* no state file written */ }
    expect(text).not.toContain('unsaved-access');
  });

  test('legacy plaintext migrates into the vault and wins over an older vault copy', async () => {
    vault.entries.set('mcp-oauth:notion', { accessToken: 'older-vault-access', clientSecret: 'kept-client' });
    writeFileSync(join(configDir, 'mcp_oauth_state.json'), JSON.stringify({
      notion: {
        token: { accessToken: 'legacy-access', refreshToken: 'legacy-refresh', tokenType: 'Bearer' },
        registration: { clientId: 'cid', registeredAt: 1 },
      },
    }), { mode: 0o600 });
    resetStateStoreCacheForTests();

    const hydrated = await hydrateServerState('notion');
    expect(stateText()).not.toContain('legacy-access');
    expect(stateText()).not.toContain('legacy-refresh');
    expect(vault.entries.get('mcp-oauth:notion')).toEqual({
      accessToken: 'legacy-access',
      refreshToken: 'legacy-refresh',
      clientSecret: 'kept-client',
    });
    expect(hydrated?.token?.refreshToken).toBe('legacy-refresh');
    expect(hydrated?.registration?.clientSecret).toBe('kept-client');
  });
});

describe('connectors authorized with the user\'s own OAuth app (C4)', () => {
  const discovery = {
    authServerUrl: 'https://auth.example.com',
    authorizationEndpoint: 'https://auth.example.com/authorize',
    tokenEndpoint: 'https://auth.example.com/token',
    discoveredAt: Date.now(),
  };
  let vault: MemoryVault;
  beforeEach(() => {
    vault = new MemoryVault();
    setSecretVaultForTests(vault);
  });
  afterEach(async () => { await cancelFlow('plugin-slack'); });

  test('reconnect reuses the stored Client ID and keychain secret without asking again', async () => {
    await updateServerState('plugin-slack', {
      discovery,
      manualConfig: { clientId: 'my-client', clientSecret: 'my-secret', scopes: ['channels:read'], callbackPort: 0 },
    });
    expect(stateText()).not.toContain('my-secret');
    expect(getOAuthStatus('plugin-slack')).toMatchObject({ status: 'disconnected', hasManualConfig: true });

    const { authUrl } = await authorizeServer('plugin-slack', 'https://mcp.slack.com/mcp');
    const url = new URL(authUrl);
    expect(url.searchParams.get('client_id')).toBe('my-client');
    expect(url.searchParams.get('scope')).toBe('channels:read');
  });

  test('without a stored app and without dynamic registration the user is asked for credentials', async () => {
    await updateServerState('plugin-slack', { discovery });
    expect(getOAuthStatus('plugin-slack').hasManualConfig).toBe(false);
    await expect(authorizeServer('plugin-slack', 'https://mcp.slack.com/mcp'))
      .rejects.toThrow(/manually|Client ID/i);
  });
});
