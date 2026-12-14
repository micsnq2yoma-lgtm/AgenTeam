/**
 * MCP OAuth Module — Public API
 *
 * This is the ONLY entry point for the mcp-oauth module.
 * Other modules should only import from here.
 *
 * Exports:
 *   probeOAuthRequirement()    — Detect if an MCP server needs OAuth
 *   authorizeServer()          — Start OAuth flow (auto or manual)
 *   resolveAuthHeaders()       — Get valid Authorization headers (single token entry)
 *   revokeAuthorization()      — Revoke token for a server
 *   onOAuthCredentialChange()  — Observe persisted, non-secret credential revisions
 *   startTokenRefreshScheduler() — Start background refresh
 *   getOAuthStatus()           — Get current OAuth status for UI
 */

import { discoverOAuth } from './discovery';
import { dynamicRegister } from './registration';
import {
  bindCallbackServer,
  cancelFlow,
  isFlowPending,
  startAuthorizationFlow,
} from './authorization';
import {
  refreshToken,
  startTokenRefreshScheduler,
  startTokenRevisionObserver,
} from './token-manager';
import {
  clearServerToken,
  getOAuthConfigDir,
  getServerState,
  hydrateServerState,
  updateServerState,
  isDiscoveryCacheValid,
  setServerToken,
} from './state-store';
import { getSecretVault } from './secret-vault';
import type { OAuthProbeResult, ManualOAuthConfig, OAuthTokenData } from './types';
import { fetchWithGeneralProxy } from '../utils/cancellation';
import type { SidecarRole } from '../sidecar-role';
import {
  PLAUD_READONLY_SCOPES,
  isReservedPlaudServerId,
  matchesPlaudIssuer,
  validatePlaudScopes,
} from '../../shared/plaudConnector';
import { ensureMcpEgressAllowed } from './egress-guard';

// Re-export key functions from sub-modules
export {
  forceRefreshAuthHeaders,
  onOAuthCredentialChange,
  resolveAuthHeaders,
  startTokenRefreshScheduler,
  startTokenRevisionObserver,
  stopTokenRefreshScheduler,
  stopTokenRevisionObserver,
} from './token-manager';
export {
  ensureMcpEgressAllowed,
  McpEgressBlockedError,
  setMcpEgressAdmitterForTest,
  type McpEgressAdmitter,
} from './egress-guard';
export type {
  ManualOAuthConfig,
  OAuthCredentialChange,
  OAuthProbeResult,
  RefreshTokenOutcome,
} from './types';

/** Apply the OAuth maintenance owner contract selected at the process boundary. */
export function startOAuthMaintenanceForSidecarRole(role: SidecarRole): void {
  if (role === 'global') {
    startTokenRefreshScheduler();
  } else {
    // Baseline the full credential store before initializeAgent() can build
    // any MCP connection. Later config pushes never advance this baseline.
    startTokenRevisionObserver();
  }
}

/**
 * Probe an MCP server to detect if it requires OAuth.
 *
 * Uses cached discovery results (24h TTL) when available.
 * Forces re-discovery if forceRefresh is true.
 */
export async function probeOAuthRequirement(
  serverId: string,
  mcpUrl: string,
  forceRefresh = false,
): Promise<OAuthProbeResult> {
  // Check cached discovery result
  const state = getServerState(serverId);
  if (!forceRefresh && state?.discovery && isDiscoveryCacheValid(state.discovery)) {
    return {
      required: true,
      supportsDynamicRegistration: !!state.discovery.registrationEndpoint,
      scopes: state.discovery.scopesSupported,
    };
  }

  // Fresh discovery
  const discovery = await discoverOAuth(mcpUrl);
  if (!discovery) {
    return { required: false };
  }

  if (isReservedPlaudServerId(serverId)) {
    const discoveredIssuer = discovery.issuer ?? discovery.authServerUrl;
    if (!matchesPlaudIssuer(serverId, discoveredIssuer)) {
      throw new Error(
        `PLAUD_ISSUER_MISMATCH: Discovery issuer '${discoveredIssuer ?? 'unknown'}' does not match reserved Plaud connector '${serverId}'.`,
      );
    }
  }

  // Cache the result
  await updateServerState(serverId, { discovery });

  return {
    required: true,
    supportsDynamicRegistration: !!discovery.registrationEndpoint,
    scopes: discovery.scopesSupported,
  };
}

/**
 * Start OAuth authorization flow for an MCP server.
 *
 * Auto mode (no manualConfig): uses discovery + dynamic registration.
 * Manual mode (with manualConfig): uses user-provided credentials.
 *
 * @returns authUrl to open in browser + waitForCompletion promise
 */
export async function authorizeServer(
  serverId: string,
  mcpUrl: string,
  requestedManualConfig?: ManualOAuthConfig,
): Promise<{ authUrl: string; waitForCompletion: Promise<boolean> }> {
  const state = getServerState(serverId);
  // Reconnecting a server that was authorized with the user's own OAuth app
  // (Google / Slack connectors): reuse the stored Client ID and the secret from
  // the vault instead of asking again, and never fall into dynamic registration.
  const manualConfig = requestedManualConfig?.clientId
    ? requestedManualConfig
    : (await hydrateServerState(serverId))?.manualConfig ?? requestedManualConfig;

  // Resolve discovery (from cache or fresh)
  let discovery = state?.discovery;
  if (!discovery || !isDiscoveryCacheValid(discovery)) {
    discovery = await discoverOAuth(mcpUrl) ?? undefined;
    if (discovery) {
      if (isReservedPlaudServerId(serverId)) {
        const discoveredIssuer = discovery.issuer ?? discovery.authServerUrl;
        if (!matchesPlaudIssuer(serverId, discoveredIssuer)) {
          throw new Error(
            `PLAUD_ISSUER_MISMATCH: Discovery issuer '${discoveredIssuer ?? 'unknown'}' does not match reserved Plaud connector '${serverId}'.`,
          );
        }
      }
      await updateServerState(serverId, { discovery });
    }
  } else if (isReservedPlaudServerId(serverId)) {
    const discoveredIssuer = discovery.issuer ?? discovery.authServerUrl;
    if (!matchesPlaudIssuer(serverId, discoveredIssuer)) {
      throw new Error(
        `PLAUD_ISSUER_MISMATCH: Cached discovery issuer '${discoveredIssuer ?? 'unknown'}' does not match reserved Plaud connector '${serverId}'.`,
      );
    }
  }

  let clientId: string;
  let clientSecret: string | undefined;
  let authorizationEndpoint: string;
  let tokenEndpoint: string;
  let scopes: string[] | undefined;
  let callbackPort: number | undefined;
  let existingServer: { server: import('http').Server; port: number } | undefined;

  if (manualConfig?.clientId) {
    // === Manual mode ===
    clientId = manualConfig.clientId;
    clientSecret = manualConfig.clientSecret;
    authorizationEndpoint = manualConfig.authorizationUrl ?? discovery?.authorizationEndpoint ?? '';
    tokenEndpoint = manualConfig.tokenUrl ?? discovery?.tokenEndpoint ?? '';
    scopes = manualConfig.scopes;
    callbackPort = manualConfig.callbackPort;

    if (isReservedPlaudServerId(serverId)) {
      const checkedScopes = validatePlaudScopes(scopes);
      if (!checkedScopes.ok) {
        throw new Error(`PLAUD_FORBIDDEN_SCOPE: ${checkedScopes.reason}`);
      }
      scopes = [...checkedScopes.scopes];
    }

    if (!authorizationEndpoint || !tokenEndpoint) {
      throw new Error('Cannot resolve authorization/token endpoints. Please provide them manually or check the MCP server URL.');
    }

    // Persist manual config
    await updateServerState(serverId, { manualConfig });
  } else {
    // === Auto mode ===
    if (!discovery) {
      throw new Error('OAuth metadata not found. Please provide client credentials manually.');
    }

    authorizationEndpoint = discovery.authorizationEndpoint;
    tokenEndpoint = discovery.tokenEndpoint;
    scopes = discovery.scopesSupported;

    if (isReservedPlaudServerId(serverId)) {
      if (requestedManualConfig?.scopes && requestedManualConfig.scopes.length > 0) {
        const checkedScopes = validatePlaudScopes(requestedManualConfig.scopes);
        if (!checkedScopes.ok) {
          throw new Error(`PLAUD_FORBIDDEN_SCOPE: ${checkedScopes.reason}`);
        }
        scopes = [...checkedScopes.scopes];
      } else {
        // Intersect server-advertised scopes with our read-only allowlist so servers
        // advertising write scopes (e.g. `files-write`) never block legitimate read-only auth.
        const advertised = new Set((scopes ?? []).map((s) => s.trim().toLowerCase()));
        const intersected = PLAUD_READONLY_SCOPES.filter((s) => advertised.has(s));
        scopes = intersected.length > 0 ? [...intersected] : [...PLAUD_READONLY_SCOPES];
      }
    }

    // Dynamic registration: bind callback server FIRST (keeps port alive),
    // then register with its actual port as redirect_uri.
    // This avoids the TOCTOU race of bind→close→register→rebind.
    if (discovery.registrationEndpoint) {
      const bound = await bindCallbackServer(0);
      const redirectUri = `http://127.0.0.1:${bound.port}/callback`;
      const registration = await dynamicRegister(
        discovery.registrationEndpoint,
        redirectUri,
        scopes,
      );
      await updateServerState(serverId, { registration });
      clientId = registration.clientId;
      clientSecret = registration.clientSecret;
      // Pass the already-bound server to startAuthorizationFlow (no re-bind needed)
      existingServer = bound;
    } else {
      throw new Error('Server does not support dynamic registration. Please provide Client ID manually.');
    }
  }

  // Start the authorization flow (reuse bound server if available)
  const { authUrl, waitForToken } = await startAuthorizationFlow(serverId, {
    clientId,
    clientSecret,
    authorizationEndpoint,
    tokenEndpoint,
    scopes,
    callbackPort,
    resource: discovery?.resource,
  }, async (token) => {
    await setServerToken(serverId, token);
  }, existingServer);

  // The callback response is emitted only after this durable write succeeds.
  // A failed/superseded code exchange does not prove discovery metadata is
  // stale. Clearing shared discovery here can race a replacement flow and
  // remove the token endpoint that its newly committed credential needs.
  const waitForCompletion = waitForToken.then((token: OAuthTokenData | null) => Boolean(token));

  return { authUrl, waitForCompletion };
}

/**
 * Revoke OAuth authorization for an MCP server.
 * Attempts server-side token revocation (best effort), then clears local state.
 * Preserves discovery and registration data for re-authorization.
 */
export async function revokeAuthorization(serverId: string): Promise<void> {
  // Linearize revoke after any authorization flow already committing, or
  // cancel it before commit. The tombstone must be the final credential write.
  await cancelFlow(serverId);

  const state = await hydrateServerState(serverId);
  const token = state?.token;
  const discovery = state?.discovery;

  // Best-effort server-side revocation (RFC 7009), only at the endpoint the
  // authorization server advertises. Guessing (e.g. /token → /revoke) posted
  // live tokens to the wrong URL for real servers (Notion revokes at /token,
  // Todoist's token path is /access_token). Revoke the refresh token first:
  // for most servers that ends the whole grant, not just the access token.
  const revocationEndpoint = discovery?.revocationEndpoint;
  if (token && revocationEndpoint) {
    const clientId = state?.registration?.clientId ?? state?.manualConfig?.clientId;
    const clientSecret = state?.registration?.clientSecret ?? state?.manualConfig?.clientSecret;
    const targets: Array<[string, 'refresh_token' | 'access_token']> = [];
    if (token.refreshToken) targets.push([token.refreshToken, 'refresh_token']);
    if (token.accessToken) targets.push([token.accessToken, 'access_token']);
    for (const [value, hint] of targets) {
      try {
        const body = new URLSearchParams({ token: value, token_type_hint: hint });
        if (clientId) body.set('client_id', clientId);
        if (clientSecret) body.set('client_secret', clientSecret);
        await ensureMcpEgressAllowed(undefined, revocationEndpoint);
        const res = await fetchWithGeneralProxy(revocationEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
          signal: AbortSignal.timeout(5000),
        });
        try { await res.body?.cancel(); } catch { /* noop */ }
        console.log(`[mcp-oauth] Server-side ${hint} revocation for ${serverId}: HTTP ${res.status}`);
      } catch (err) {
        // Best effort — local cleanup always happens below.
        console.warn(`[mcp-oauth] Server-side ${hint} revocation failed for ${serverId}:`, err instanceof Error ? err.message : err);
      }
    }
  } else if (token) {
    console.log(`[mcp-oauth] No revocation endpoint advertised for ${serverId}; clearing local credential only`);
  }

  await clearServerToken(serverId);
  console.log(`[mcp-oauth] Authorization revoked for ${serverId}`);
}

function maskClientIdHint(clientId: string | undefined): string | undefined {
  const trimmed = clientId?.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 4) return '****';
  return `****${trimmed.slice(-4)}`;
}

/**
 * Get the OAuth status for a server (for UI display).
 */
export function getOAuthStatus(
  serverId: string,
): {
  status: 'disconnected' | 'connecting' | 'connected' | 'expired';
  expiresAt?: number;
  scope?: string;
  hasManualConfig: boolean;
  storageBackend: 'keychain' | 'local_vault';
  clientIdHint?: string;
} {
  const state = getServerState(serverId);
  const hasManualConfig = Boolean(state?.manualConfig?.clientId);
  const storageBackend: 'keychain' | 'local_vault' =
    getSecretVault(getOAuthConfigDir()).kind === 'rust' ? 'keychain' : 'local_vault';
  const clientIdHint = maskClientIdHint(
    state?.registration?.clientId ?? state?.manualConfig?.clientId,
  );
  if (isFlowPending(serverId)) {
    return { status: 'connecting', hasManualConfig, storageBackend, clientIdHint };
  }

  if (!state?.token) {
    return { status: 'disconnected', hasManualConfig, storageBackend, clientIdHint };
  }

  if (state.token.expiresAt && state.token.expiresAt < Date.now()) {
    return {
      status: 'expired',
      expiresAt: state.token.expiresAt,
      scope: state.token.scope,
      hasManualConfig,
      storageBackend,
      clientIdHint,
    };
  }

  return {
    status: 'connected',
    expiresAt: state.token.expiresAt,
    scope: state.token.scope,
    hasManualConfig,
    storageBackend,
    clientIdHint,
  };
}

/**
 * Manually refresh token for a server (called from API endpoint).
 */
export async function manualRefreshToken(serverId: string): Promise<boolean> {
  const result = await refreshToken(serverId, 'manual');
  return result.kind === 'refreshed_by_self' || result.kind === 'observed_after_lock';
}
