/**
 * MCP OAuth Discovery
 *
 * Implements the MCP authorization spec's discovery order:
 * - RFC 9728 Protected Resource Metadata (PRM), located by, in order:
 *     1. the `resource_metadata` URL in the 401 `WWW-Authenticate` challenge
 *        returned by the MCP endpoint itself;
 *     2. `{origin}/.well-known/oauth-protected-resource{path}` (path-suffixed);
 *     3. `{origin}/.well-known/oauth-protected-resource` (root).
 * - RFC 8414 / OIDC Authorization Server Metadata for the PRM's issuer:
 *     with an issuer path: `/.well-known/oauth-authorization-server{path}`,
 *     `/.well-known/openid-configuration{path}`, `{issuer}/.well-known/openid-configuration`;
 *     without a path: `/.well-known/oauth-authorization-server`,
 *     `/.well-known/openid-configuration`.
 *
 * Fallback (pre-PRM servers): Authorization Server Metadata on the MCP origin.
 *
 * Real servers depend on each branch: Supabase publishes PRM only at the
 * path-suffixed URL / challenge, Atlassian's issuer carries a path.
 */

import type { OAuthServerMetadata, DiscoveryCache } from './types';
import { fetchWithGeneralProxy } from '../utils/cancellation';
import { ensureMcpEgressAllowed, McpEgressBlockedError } from './egress-guard';

const TIMEOUT_MS = 10000;

interface ProtectedResourceMetadata {
  resource?: string;
  authorizationServers: string[];
  scopes?: string[];
}

/**
 * Metadata URLs come from remote servers; only follow https (or loopback for
 * local dev servers) so a hostile challenge cannot steer us at plain-http or
 * link-local targets.
 */
export function isFollowableMetadataUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (url.protocol === 'https:') {
    return !/^169\.254\.|^\[?fe80:/i.test(url.hostname);
  }
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

/** Extract `resource_metadata` from a `WWW-Authenticate: Bearer ...` header. */
export function parseResourceMetadataUrl(header: string | null): string | undefined {
  if (!header) return undefined;
  const match = /resource_metadata\s*=\s*"([^"]+)"|resource_metadata\s*=\s*([^\s,]+)/i.exec(header);
  const value = match?.[1] ?? match?.[2];
  return value && isFollowableMetadataUrl(value) ? value : undefined;
}

/** Candidate PRM URLs for an MCP endpoint, most specific first, de-duplicated. */
export function protectedResourceMetadataUrls(mcpUrl: string, challengeUrl?: string): string[] {
  const url = new URL(mcpUrl);
  const origin = `${url.protocol}//${url.host}`;
  const path = url.pathname.replace(/\/+$/, '');
  const candidates = [
    challengeUrl,
    path ? `${origin}/.well-known/oauth-protected-resource${path}` : undefined,
    `${origin}/.well-known/oauth-protected-resource`,
  ].filter((c): c is string => !!c);
  return [...new Set(candidates)];
}

/** Candidate Authorization Server Metadata URLs for an issuer (MCP spec order). */
export function authServerMetadataUrls(issuer: string): string[] {
  const url = new URL(issuer);
  const origin = `${url.protocol}//${url.host}`;
  const path = url.pathname.replace(/\/+$/, '');
  const candidates = path
    ? [
        `${origin}/.well-known/oauth-authorization-server${path}`,
        `${origin}/.well-known/openid-configuration${path}`,
        `${origin}${path}/.well-known/openid-configuration`,
      ]
    : [
        `${origin}/.well-known/oauth-authorization-server`,
        `${origin}/.well-known/openid-configuration`,
      ];
  return [...new Set(candidates)];
}

async function fetchJson(url: string): Promise<unknown> {
  await ensureMcpEgressAllowed(undefined, url);
  try {
    const res = await fetchWithGeneralProxy(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (error) {
    if (error instanceof McpEgressBlockedError) throw error;
    return null;
  }
}

/**
 * Ask the MCP endpoint for its auth challenge. An unauthenticated MCP request
 * to a protected server returns 401 with `WWW-Authenticate`; any other
 * outcome simply yields no hint.
 */
async function fetchChallengeMetadataUrl(mcpUrl: string): Promise<string | undefined> {
  await ensureMcpEgressAllowed(undefined, mcpUrl);
  try {
    const res = await fetchWithGeneralProxy(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'AgenTeam', version: '1' },
        },
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // Never read a 2xx body here: an unprotected server would start a session.
    try { await res.body?.cancel(); } catch { /* noop */ }
    if (res.status !== 401) return undefined;
    return parseResourceMetadataUrl(res.headers.get('www-authenticate'));
  } catch (error) {
    if (error instanceof McpEgressBlockedError) throw error;
    return undefined;
  }
}

async function discoverProtectedResource(mcpUrl: string): Promise<ProtectedResourceMetadata | null> {
  const challengeUrl = await fetchChallengeMetadataUrl(mcpUrl);
  for (const candidate of protectedResourceMetadataUrls(mcpUrl, challengeUrl)) {
    const data = await fetchJson(candidate) as {
      resource?: unknown;
      authorization_servers?: unknown;
      scopes_supported?: unknown;
    } | null;
    const servers = Array.isArray(data?.authorization_servers)
      ? data.authorization_servers.filter((s): s is string => typeof s === 'string' && isFollowableMetadataUrl(s))
      : [];
    if (servers.length) {
      console.log(`[mcp-oauth] Protected Resource Metadata found at ${candidate}: auth servers = ${servers.join(', ')}`);
      return {
        resource: typeof data?.resource === 'string' ? data.resource : undefined,
        authorizationServers: servers,
        scopes: Array.isArray(data?.scopes_supported)
          ? data.scopes_supported.filter((s): s is string => typeof s === 'string')
          : undefined,
      };
    }
  }
  return null;
}

async function discoverAuthServerMetadata(issuer: string): Promise<OAuthServerMetadata | null> {
  for (const candidate of authServerMetadataUrls(issuer)) {
    const metadata = await fetchJson(candidate) as OAuthServerMetadata | null;
    if (metadata?.authorization_endpoint && metadata.token_endpoint) {
      console.log(`[mcp-oauth] Auth Server Metadata found at ${candidate}`);
      return metadata;
    }
  }
  return null;
}

/**
 * Full OAuth discovery flow for an MCP server.
 * Returns null if the server does not expose OAuth metadata.
 */
export async function discoverOAuth(mcpUrl: string): Promise<DiscoveryCache | null> {
  const prm = await discoverProtectedResource(mcpUrl);
  const authServerUrl = prm?.authorizationServers[0];

  // Pre-PRM servers (MCP spec 2025-03-26) serve metadata at the MCP origin root.
  const mcpOrigin = new URL(mcpUrl).origin;
  let issuer = authServerUrl ?? mcpUrl;
  let metadata = await discoverAuthServerMetadata(authServerUrl ?? mcpOrigin);
  if (!metadata && authServerUrl) {
    metadata = await discoverAuthServerMetadata(mcpOrigin);
    if (metadata) issuer = mcpUrl;
  }
  if (!metadata) return null;

  return {
    authServerUrl: issuer,
    issuer: typeof metadata.issuer === 'string' && metadata.issuer.trim()
      ? metadata.issuer.trim()
      : (authServerUrl ?? mcpOrigin),
    authorizationEndpoint: metadata.authorization_endpoint,
    tokenEndpoint: metadata.token_endpoint,
    registrationEndpoint: metadata.registration_endpoint,
    ...(metadata.revocation_endpoint && isFollowableMetadataUrl(metadata.revocation_endpoint)
      ? { revocationEndpoint: metadata.revocation_endpoint }
      : {}),
    scopesSupported: prm?.scopes ?? metadata.scopes_supported,
    ...(prm?.resource ? { resource: prm.resource } : {}),
    discoveredAt: Date.now(),
  };
}
