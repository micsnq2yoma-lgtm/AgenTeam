import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const routes = vi.hoisted(() => new Map<string, () => Response>());
const calls = vi.hoisted(() => [] as Array<{ url: string; method: string }>);

vi.mock('../utils/cancellation', () => ({
  fetchWithGeneralProxy: async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? 'GET' });
    const route = routes.get(`${init?.method ?? 'GET'} ${url}`);
    return route ? route() : new Response('not found', { status: 404 });
  },
}));

import {
  authServerMetadataUrls,
  discoverOAuth,
  parseResourceMetadataUrl,
  protectedResourceMetadataUrls,
} from './discovery';
import { McpEgressBlockedError, setMcpEgressAdmitterForTest } from './egress-guard';

const json = (body: unknown) => () => new Response(JSON.stringify(body), {
  status: 200,
  headers: { 'Content-Type': 'application/json' },
});
const challenge = (header: string) => () => new Response('unauthorized', {
  status: 401,
  headers: { 'WWW-Authenticate': header },
});
const asMetadata = (base: string) => ({
  issuer: base,
  authorization_endpoint: `${base}/authorize`,
  token_endpoint: `${base}/token`,
  registration_endpoint: `${base}/register`,
});

beforeEach(() => {
  routes.clear();
  calls.length = 0;
  setMcpEgressAdmitterForTest(async () => {});
});

afterEach(() => {
  setMcpEgressAdmitterForTest(null);
});

describe('discovery URL candidates', () => {
  it('orders PRM candidates: challenge, path-suffixed, root', () => {
    expect(protectedResourceMetadataUrls(
      'https://mcp.example.com/v1/mcp/',
      'https://mcp.example.com/meta',
    )).toEqual([
      'https://mcp.example.com/meta',
      'https://mcp.example.com/.well-known/oauth-protected-resource/v1/mcp',
      'https://mcp.example.com/.well-known/oauth-protected-resource',
    ]);
    expect(protectedResourceMetadataUrls('https://mcp.example.com/')).toEqual([
      'https://mcp.example.com/.well-known/oauth-protected-resource',
    ]);
  });

  it('inserts the issuer path per RFC 8414 and tries OIDC fallbacks', () => {
    expect(authServerMetadataUrls('https://auth.example.com/tenant1')).toEqual([
      'https://auth.example.com/.well-known/oauth-authorization-server/tenant1',
      'https://auth.example.com/.well-known/openid-configuration/tenant1',
      'https://auth.example.com/tenant1/.well-known/openid-configuration',
    ]);
    expect(authServerMetadataUrls('https://auth.example.com')).toEqual([
      'https://auth.example.com/.well-known/oauth-authorization-server',
      'https://auth.example.com/.well-known/openid-configuration',
    ]);
  });

  it('parses resource_metadata from the challenge and refuses unsafe targets', () => {
    expect(parseResourceMetadataUrl(
      'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp", error="invalid_token"',
    )).toBe('https://mcp.example.com/.well-known/oauth-protected-resource/mcp');
    expect(parseResourceMetadataUrl('Bearer resource_metadata=https://a.example.com/m')).toBe('https://a.example.com/m');
    expect(parseResourceMetadataUrl('Bearer resource_metadata="http://evil.example.com/m"')).toBeUndefined();
    expect(parseResourceMetadataUrl('Bearer resource_metadata="https://169.254.169.254/latest"')).toBeUndefined();
    expect(parseResourceMetadataUrl('Bearer realm="x"')).toBeUndefined();
    expect(parseResourceMetadataUrl(null)).toBeUndefined();
  });
});

describe('discoverOAuth', () => {
  it('follows the 401 challenge when PRM lives only at a path-suffixed URL (Supabase shape)', async () => {
    const mcp = 'https://mcp.example.com/mcp';
    const prm = 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp';
    routes.set(`POST ${mcp}`, challenge(`Bearer resource_metadata="${prm}"`));
    routes.set(`GET ${prm}`, json({
      resource: mcp,
      authorization_servers: ['https://api.example.com'],
      scopes_supported: ['projects:read'],
    }));
    routes.set('GET https://api.example.com/.well-known/oauth-authorization-server', json(asMetadata('https://api.example.com')));

    const result = await discoverOAuth(mcp);
    expect(result).toMatchObject({
      authServerUrl: 'https://api.example.com',
      authorizationEndpoint: 'https://api.example.com/authorize',
      registrationEndpoint: 'https://api.example.com/register',
      scopesSupported: ['projects:read'],
      resource: mcp,
    });
  });

  it('finds metadata for an issuer with a path (Atlassian shape)', async () => {
    const mcp = 'https://mcp.example.com/v1/mcp';
    routes.set('GET https://mcp.example.com/.well-known/oauth-protected-resource/v1/mcp', json({
      resource: mcp,
      authorization_servers: ['https://auth.example.com/tenant1'],
    }));
    // Root metadata exists but has no registration endpoint; the path-inserted
    // document is the one for this issuer and must win.
    routes.set('GET https://auth.example.com/.well-known/oauth-authorization-server', json({
      authorization_endpoint: 'https://auth.example.com/authorize',
      token_endpoint: 'https://auth.example.com/token',
    }));
    routes.set('GET https://auth.example.com/.well-known/oauth-authorization-server/tenant1', json({
      ...asMetadata('https://auth.example.com'),
      registration_endpoint: 'https://auth.example.com/tenant1/dcr/register',
      revocation_endpoint: 'https://auth.example.com/oauth/revoke',
    }));

    const result = await discoverOAuth(mcp);
    expect(result?.registrationEndpoint).toBe('https://auth.example.com/tenant1/dcr/register');
    expect(result?.authServerUrl).toBe('https://auth.example.com/tenant1');
    expect(result?.revocationEndpoint).toBe('https://auth.example.com/oauth/revoke');
  });

  it('keeps working for root-only servers and legacy servers without PRM', async () => {
    routes.set('GET https://root.example.com/.well-known/oauth-protected-resource', json({
      authorization_servers: ['https://root.example.com'],
    }));
    routes.set('GET https://root.example.com/.well-known/oauth-authorization-server', json(asMetadata('https://root.example.com')));
    expect((await discoverOAuth('https://root.example.com/mcp'))?.tokenEndpoint).toBe('https://root.example.com/token');

    routes.set('GET https://legacy.example.com/.well-known/oauth-authorization-server', json(asMetadata('https://legacy.example.com')));
    const legacy = await discoverOAuth('https://legacy.example.com/mcp');
    expect(legacy?.authServerUrl).toBe('https://legacy.example.com/mcp');
    expect(legacy?.resource).toBeUndefined();
  });

  it('returns null for a server with no OAuth metadata', async () => {
    expect(await discoverOAuth('https://open.example.com/mcp')).toBeNull();
  });

  it('ignores authorization servers that are not https', async () => {
    routes.set('GET https://bad.example.com/.well-known/oauth-protected-resource', json({
      authorization_servers: ['http://bad.example.com'],
    }));
    expect(await discoverOAuth('https://bad.example.com/')).toBeNull();
    expect(calls.some(c => c.url.startsWith('http://bad.example.com'))).toBe(false);
  });

  it('aborts discovery with McpEgressBlockedError and zero outbound calls when egress_restriction is locked', async () => {
    setMcpEgressAdmitterForTest(async () => {
      throw new McpEgressBlockedError('egress_restriction_locked');
    });
    await expect(discoverOAuth('https://mcp.plaud.ai/mcp')).rejects.toBeInstanceOf(McpEgressBlockedError);
    expect(calls.length).toBe(0);
  });
});
