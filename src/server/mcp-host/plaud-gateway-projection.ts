/**
 * Unified 4-runtime loopback projection helpers for controlled OAuth Streamable
 * HTTP MCP servers (Plaud `plaud` / `plaud-cn`, ISS-019 Phase 1).
 *
 * Security invariant:
 * - `builtin`, `antigravity`, `claude-code`, and `codex` ONLY ever receive the
 *   host-owned `http://127.0.0.1:<port>/mcp` loopback URL + per-session short-lived
 *   `gateway.token`.
 * - Real Plaud OAuth access/refresh tokens stay exclusively in the host vault and
 *   NEVER appear in child process argv, env, `.mcp.json`, or logs.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpServerDefinition } from '../../shared/config-types';
import { isReservedPlaudServerId } from '../../shared/plaudConnector';
import { getImCronContext } from '../tools/im-cron-tool';
import {
  createLoopbackHttpMcpGateway,
  type AcpHttpMcpServerConfig,
  type LoopbackHttpMcpGateway,
  type LoopbackHttpMcpGatewayOptions,
} from './loopback-http-gateway';

/**
 * Determine whether an InteractionScenario represents an external IM group chat
 * turn where Plaud connector calls must be hard-blocked.
 */
export function isExternalImGroupScenario(
  scenario: { type?: string; sourceType?: string } | undefined | null,
): boolean {
  return (
    (scenario?.type === 'im' || scenario?.type === 'agent-channel') &&
    scenario.sourceType === 'group'
  );
}

/**
 * Unified runtime check for external IM group chats across all external runtimes
 * (`antigravity`, `claude-code`, `codex`): combines the session InteractionScenario
 * with the live `ImCronContext` fallback.
 */
export function resolveExternalImGroupChat(
  scenario: { type?: string; sourceType?: string } | undefined | null,
): boolean {
  return isExternalImGroupScenario(scenario) || getImCronContext()?.sourceType === 'group';
}

/**
 * Determine whether a remote MCP server must be proxied behind a controlled
 * host-owned `LoopbackHttpMcpGateway`.
 */
export function shouldProxyServerThroughLoopbackGateway(
  server: Pick<McpServerDefinition, 'id' | 'type' | 'url'>,
): boolean {
  return server.type === 'http' && Boolean(server.url) && isReservedPlaudServerId(server.id);
}

/**
 * Start a dedicated loopback HTTP MCP gateway for a single controlled server
 * (e.g. `plaud` or `plaud-cn`) preserving native tool names while enforcing
 * dynamic OAuth refresh, per-hop egress admission, and Plaud's two security gates.
 */
export async function createControlledHttpMcpGatewayForServer(
  server: McpServerDefinition,
  options: Omit<
    LoopbackHttpMcpGatewayOptions,
    'serverName' | 'mcpServers' | 'attachHostTools' | 'proxyStreamableHttp' | 'proxyLegacySse'
  >,
): Promise<LoopbackHttpMcpGateway> {
  return await createLoopbackHttpMcpGateway({
    ...options,
    serverName: server.id,
    mcpServers: [server],
    attachHostTools: false,
    proxyLegacySse: false,
    proxyStreamableHttp: true,
    proxyStreamableHttpServerIds: [server.id],
  });
}

/** Builtin (Claude Agent SDK) HTTP MCP config pointing strictly to loopback gateway. */
export function projectGatewayAsBuiltinSdkConfig(gateway: LoopbackHttpMcpGateway): {
  type: 'http';
  url: string;
  headers: Record<string, string>;
} {
  return {
    type: 'http',
    url: gateway.url,
    headers: { Authorization: `Bearer ${gateway.token}` },
  };
}

/** Antigravity ACP HTTP MCP server config pointing strictly to loopback gateway. */
export function projectGatewayAsAntigravityAcpConfig(
  gateway: LoopbackHttpMcpGateway,
): AcpHttpMcpServerConfig {
  return gateway.acpServerConfig;
}

/** Claude Code `--mcp-config` JSON entry pointing strictly to loopback gateway. */
export function projectGatewayAsClaudeCodeMcpConfigEntry(gateway: LoopbackHttpMcpGateway): {
  type: 'http';
  url: string;
  headers: Record<string, string>;
} {
  return {
    type: 'http',
    url: gateway.url,
    headers: { Authorization: `Bearer ${gateway.token}` },
  };
}

/**
 * Materialize an ephemeral session-scoped `--mcp-config` JSON file for Claude Code
 * CLI containing ONLY loopback gateway URLs and short-lived gateway tokens.
 * Never touches project `.mcp.json` and never writes real OAuth tokens.
 */
export function writeClaudeCodeGatewayMcpConfigFile(
  gateways: readonly LoopbackHttpMcpGateway[],
): { configPath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'agenteam-claude-mcp-'));
  const configPath = join(dir, 'mcp-config.json');
  const mcpServers: Record<string, ReturnType<typeof projectGatewayAsClaudeCodeMcpConfigEntry>> = {};
  for (const gw of gateways) {
    mcpServers[gw.serverName] = projectGatewayAsClaudeCodeMcpConfigEntry(gw);
  }
  writeFileSync(configPath, JSON.stringify({ mcpServers }, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  return {
    configPath,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of ephemeral config dir.
      }
    },
  };
}

/**
 * Rewrite a controlled `McpServerDefinition` into a loopback-targeted definition
 * for Managed Codex (`projectManagedCodexMcpLaunchConfig`), ensuring only the
 * short-lived `gateway.token` is projected via `env_http_headers`.
 */
export function projectGatewayAsManagedCodexDefinition(
  server: McpServerDefinition,
  gateway: LoopbackHttpMcpGateway,
): McpServerDefinition {
  return {
    ...server,
    type: 'http',
    url: gateway.url,
    headers: { Authorization: `Bearer ${gateway.token}` },
  };
}
