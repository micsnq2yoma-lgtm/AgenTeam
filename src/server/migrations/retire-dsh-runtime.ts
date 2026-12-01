// One-time migration: Integrated DSH was retired (owner decision, 2026-12-01).
//
// Desired-state configuration that still points at DSH is moved to the builtin
// Claude Agent SDK so new Sessions, IM conversations and Tasks keep working:
//   - config.defaultIntegratedRuntime 'dsh'         → 'claude-agent-sdk'
//   - Agent runtimePreference integrated/dsh         → integrated/claude-agent-sdk
//   - legacy Agent runtime 'dsh' (+ integrated runtimeConfig) → 'builtin'
//   - config.dshCollaboration (DSH-only model catalog) is dropped
//
// Frozen Session runtime bindings are history and are NOT rewritten; the
// distribution policy no longer admits DSH, so those Sessions are refused at
// the Rust SidecarManager ensure boundary instead of silently falling back.
// Task overrides are migrated by the Rust TaskStore at load.

import { atomicModifyConfig, type AgentConfigSlim } from '../utils/admin-config';

export interface RetireDshResult {
  defaultMigrated: boolean;
  collaborationDropped: boolean;
  migratedAgentIds: string[];
}

function isDshPreference(value: unknown): boolean {
  return typeof value === 'object'
    && value !== null
    && (value as { family?: unknown }).family === 'integrated'
    && (value as { id?: unknown }).id === 'dsh';
}

function isIntegratedRuntimeConfig(value: unknown): boolean {
  return typeof value === 'object'
    && value !== null
    && (value as { source?: unknown }).source === 'integrated';
}

type RuntimeFields = Record<string, unknown>;

/** Replace DSH runtime fields with the builtin SDK; null when nothing pointed at DSH. */
function retireDshFields<T extends RuntimeFields>(record: T): T | null {
  const preferenceIsDsh = isDshPreference(record.runtimePreference);
  const legacyIsDsh = record.runtime === 'dsh';
  if (!preferenceIsDsh && !legacyIsDsh) return null;
  const next: RuntimeFields = { ...record };
  if (preferenceIsDsh) next.runtimePreference = { family: 'integrated', id: 'claude-agent-sdk' };
  if (legacyIsDsh) next.runtime = 'builtin';
  // DSH-only execution settings (models, permission modes) do not apply to the SDK.
  if (legacyIsDsh || isIntegratedRuntimeConfig(next.runtimeConfig)) delete next.runtimeConfig;
  return next as T;
}

/** Return the Agent (and its IM channel overrides) without DSH, or null when untouched. */
export function retireDshForAgent(agent: AgentConfigSlim): AgentConfigSlim | null {
  const migratedAgent = retireDshFields(agent as RuntimeFields) as AgentConfigSlim | null;
  let changed = migratedAgent !== null;
  let next: AgentConfigSlim = migratedAgent ?? agent;
  const channels = Array.isArray(next.channels) ? next.channels as RuntimeFields[] : undefined;
  if (channels) {
    const nextChannels = channels.map((channel) => {
      const overrides = channel.overrides;
      if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return channel;
      const migrated = retireDshFields(overrides as RuntimeFields);
      return migrated ? { ...channel, overrides: migrated } : channel;
    });
    if (nextChannels.some((channel, index) => channel !== channels[index])) {
      next = { ...next, channels: nextChannels as AgentConfigSlim['channels'] };
      changed = true;
    }
  }
  return changed ? next : null;
}

/** Idempotent: a second run finds nothing to change and does not write. */
export async function retireDshRuntimeConfig(): Promise<RetireDshResult> {
  const result: RetireDshResult = { defaultMigrated: false, collaborationDropped: false, migratedAgentIds: [] };
  await atomicModifyConfig((cfg) => {
    const record = cfg as Record<string, unknown>;
    let mutated = false;
    if (record.defaultIntegratedRuntime === 'dsh') {
      record.defaultIntegratedRuntime = 'claude-agent-sdk';
      result.defaultMigrated = true;
      mutated = true;
    }
    if (record.dshCollaboration !== undefined) {
      delete record.dshCollaboration;
      result.collaborationDropped = true;
      mutated = true;
    }
    const agents = (cfg.agents ?? []) as AgentConfigSlim[];
    const nextAgents = agents.map((agent) => {
      const migrated = retireDshForAgent(agent);
      if (!migrated) return agent;
      result.migratedAgentIds.push(String(agent.id ?? ''));
      mutated = true;
      return migrated;
    });
    if (!mutated) return cfg;
    return { ...cfg, ...(agents.length > 0 ? { agents: nextAgents } : {}) };
  });
  return result;
}
