/**
 * Connector tool policy — Node owner (connector catalog C3).
 *
 * Owns `McpServerDefinition.toolBaseline` on marketplace connectors: the only
 * writer of that field, always under the config.json lock. The pure decision
 * table lives in `src/shared/connector-tool-policy.ts`.
 *
 * Tool metadata comes from the SDK's own MCP status (`query.mcpServerStatus()`
 * lists each connected server's tools with description and annotations), so
 * the policy adds no network round trip and sees exactly what the model sees.
 * The fingerprint covers name, description and annotations; the SDK status
 * does not expose input schemas.
 */
import { createHash } from 'node:crypto';

import type { McpServerStatus } from '@anthropic-ai/claude-agent-sdk';

import type { McpServerDefinition } from '../../shared/config-types';
import {
  approveConnectorTools,
  evaluateConnectorTools,
  nextConnectorToolBaseline,
  type ConnectorToolBaseline,
  type ConnectorToolDescriptor,
  type ConnectorToolState,
} from '../../shared/connector-tool-policy';
import { loadConfig, withConfigLock } from '../utils/admin-config';

type StatusTool = NonNullable<McpServerStatus['tools']>[number];

export function isMarketplaceConnector(server: Pick<McpServerDefinition, 'marketplacePlugin'> | undefined): boolean {
  return typeof server?.marketplacePlugin === 'string' && server.marketplacePlugin.length > 0;
}

/** Map SDK status annotations (readOnly/destructive) onto MCP hint names. */
export function toConnectorToolDescriptor(tool: StatusTool): ConnectorToolDescriptor & { fingerprint: string } {
  const annotations: NonNullable<ConnectorToolDescriptor['annotations']> = {};
  if (typeof tool.annotations?.readOnly === 'boolean') annotations.readOnlyHint = tool.annotations.readOnly;
  if (typeof tool.annotations?.destructive === 'boolean') annotations.destructiveHint = tool.annotations.destructive;
  if (typeof tool.annotations?.openWorld === 'boolean') annotations.openWorldHint = tool.annotations.openWorld;
  const description = typeof tool.description === 'string' ? tool.description : undefined;
  return {
    name: tool.name,
    ...(description ? { description } : {}),
    annotations,
    fingerprint: connectorToolFingerprint({ name: tool.name, description, annotations }),
  };
}

export function connectorToolFingerprint(tool: ConnectorToolDescriptor): string {
  const a = tool.annotations ?? {};
  const canonical = JSON.stringify([
    tool.name,
    tool.description ?? '',
    a.readOnlyHint ?? null,
    a.destructiveHint ?? null,
    a.openWorldHint ?? null,
  ]);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

/** Current approved baseline from disk (no cache: approvals apply live). */
export function readConnectorToolBaseline(serverId: string): {
  server: McpServerDefinition | undefined;
  baseline: ConnectorToolBaseline | undefined;
} {
  const server = (loadConfig().mcpServers ?? []).find(s => s.id === serverId);
  return { server, baseline: isMarketplaceConnector(server) ? server?.toolBaseline : undefined };
}

/**
 * Evaluate a connector's listed tools against its baseline and persist the
 * next baseline (TOFU on first listing, new read tools recorded, quarantined
 * tools listed as pending). States are evaluated against the baseline that was
 * on disk before this write, inside the same lock, so concurrent sidecars
 * cannot both "establish" different baselines.
 */
export async function reconcileConnectorTools(
  serverId: string,
  statusTools: readonly StatusTool[],
  now: () => string = () => new Date().toISOString(),
): Promise<ConnectorToolState[] | null> {
  const descriptors = statusTools.map(toConnectorToolDescriptor);
  let states: ConnectorToolState[] | null = null;
  await withConfigLock(config => {
    const servers = config.mcpServers ?? [];
    const index = servers.findIndex(s => s.id === serverId);
    const server = servers[index];
    if (index < 0 || !isMarketplaceConnector(server)) return config;
    states = evaluateConnectorTools(descriptors, server.toolBaseline);
    const next = nextConnectorToolBaseline(states, server.toolBaseline, now());
    if (!next) return config;
    const mcpServers = [...servers];
    mcpServers[index] = { ...server, toolBaseline: next };
    return { ...config, mcpServers };
  });
  return states;
}

export async function approvePendingConnectorTools(
  serverId: string,
  approvals: ReadonlyArray<{ name: string; fingerprint: string }>,
  now: () => string = () => new Date().toISOString(),
): Promise<string[]> {
  let approved: string[] = [];
  await withConfigLock(config => {
    const servers = config.mcpServers ?? [];
    const index = servers.findIndex(s => s.id === serverId);
    const server = servers[index];
    if (index < 0 || !isMarketplaceConnector(server) || !server.toolBaseline) return config;
    const result = approveConnectorTools(server.toolBaseline, approvals, now());
    approved = result.approved;
    if (approved.length === 0) return config;
    const mcpServers = [...servers];
    mcpServers[index] = { ...server, toolBaseline: result.baseline };
    return { ...config, mcpServers };
  });
  return approved;
}

/**
 * SDK per-tool policies for a connector's http config: approved destructive
 * tools are `always_ask`, so the CLI routes them through canUseTool even under
 * bypassPermissions. Tools unknown at build time are covered by the PreToolUse
 * gate, which reconciles live.
 */
export function connectorSdkToolPolicies(
  baseline: ConnectorToolBaseline | undefined,
): Array<{ name: string; permission_policy: 'always_ask' }> | undefined {
  if (!baseline) return undefined;
  const policies = Object.entries(baseline.tools)
    .filter(([, entry]) => entry.kind === 'destructive')
    .map(([name]) => ({ name, permission_policy: 'always_ask' as const }));
  return policies.length > 0 ? policies : undefined;
}
