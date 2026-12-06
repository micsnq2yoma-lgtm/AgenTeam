import type { RuntimeSource, RuntimeType } from './types/runtime';
import type { RuntimeBackedProviderIdentity } from './providerExecution';
import type { OfficialToolId } from './official-tools';

/**
 * Legacy per-peer execution profile shape retained solely for untouched
 * `src/server/` modules (`routes/team-session-config.ts`, `utils/peer-profile.ts`).
 */
export interface TeamPeerProfile {
  runtime: RuntimeType;
  runtimeSource?: RuntimeSource;
  providerExecutionIdentity?: RuntimeBackedProviderIdentity;
  providerId?: string;
  model?: string;
  reasoningEffort?: string;
  mcpEnabledServers?: string[];
  enabledPluginIds?: string[];
  enabledOfficialToolIds?: OfficialToolId[];
}

/** Native CLI MCP/plugins belong to CLI config; integrated/managed runtimes expose Product controls. */
export function canManageSessionExtensions(runtime: string | undefined, source: string | undefined): boolean {
  return runtime === 'builtin' || source === 'managed-provider';
}
