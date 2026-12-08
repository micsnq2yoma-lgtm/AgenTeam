import { isOfficialToolId, type OfficialToolId } from '../../shared/official-tools';
import {
  AGENTEAM_OPTIONAL_FEATURE_SPECS,
  AGENTEAM_SYSTEM_PLUGIN_ID,
  OFFICIAL_MAIL_PLUGIN_ID,
  OFFICIAL_PLUGIN_SPECS,
  normalizeAgentPluginOverrides,
  type AgentPluginOverrides,
} from '../../shared/unifiedPlugin';

export interface AgentPluginOverrideDeltas {
  officialTools: {
    enabled: OfficialToolId[];
    disabled: OfficialToolId[];
  };
  mcpServers: {
    enabled: string[];
    disabled: string[];
  };
  plugins: {
    enabled: string[];
    disabled: string[];
  };
  skills: {
    enabled: string[];
    disabled: string[];
  };
}

/**
 * Translate workspace/agent-scoped `AgentConfig.pluginOverrides` written by the
 * unified Plugin Center into concrete per-category enable/disable deltas so
 * runtime resolvers and turn-boundary drift checks honor them consistently.
 */
export function extractAgentPluginOverrideDeltas(
  overrides?: AgentPluginOverrides | null,
): AgentPluginOverrideDeltas {
  const normalized = normalizeAgentPluginOverrides(overrides);
  const enabledOfficial = new Set<OfficialToolId>();
  const disabledOfficial = new Set<OfficialToolId>();
  const enabledMcp = new Set<string>();
  const disabledMcp = new Set<string>();
  const enabledPlugins = new Set<string>();
  const disabledPlugins = new Set<string>();
  const enabledSkills = new Set<string>();
  const disabledSkills = new Set<string>();

  const applyPluginId = (pluginId: string, enabled: boolean): void => {
    const officialSpec = OFFICIAL_PLUGIN_SPECS.find((spec) => spec.id === pluginId);
    if (officialSpec) {
      if (officialSpec.officialToolId && isOfficialToolId(officialSpec.officialToolId)) {
        if (enabled) {
          enabledOfficial.add(officialSpec.officialToolId);
          disabledOfficial.delete(officialSpec.officialToolId);
        } else {
          disabledOfficial.add(officialSpec.officialToolId);
          enabledOfficial.delete(officialSpec.officialToolId);
        }
      }
      if (officialSpec.mcpServerIds.length > 0) {
        if (enabled) {
          const primary = officialSpec.mcpServerIds[0];
          enabledMcp.add(primary);
          disabledMcp.delete(primary);
        } else {
          for (const mcpId of officialSpec.mcpServerIds) {
            disabledMcp.add(mcpId);
            enabledMcp.delete(mcpId);
          }
        }
      }
      for (const skillName of officialSpec.skills) {
        if (enabled) {
          enabledSkills.add(skillName);
          disabledSkills.delete(skillName);
        } else {
          disabledSkills.add(skillName);
          enabledSkills.delete(skillName);
        }
      }
      return;
    }

    if (pluginId.startsWith('mcp:')) {
      const mcpId = pluginId.slice('mcp:'.length).trim();
      if (!mcpId) return;
      if (enabled) {
        enabledMcp.add(mcpId);
        disabledMcp.delete(mcpId);
      } else {
        disabledMcp.add(mcpId);
        enabledMcp.delete(mcpId);
      }
      return;
    }

    if (pluginId.startsWith('plugin:')) {
      const rawId = pluginId.slice('plugin:'.length).trim();
      if (!rawId) return;
      if (enabled) {
        enabledPlugins.add(rawId);
        disabledPlugins.delete(rawId);
      } else {
        disabledPlugins.add(rawId);
        enabledPlugins.delete(rawId);
      }
      return;
    }

    if (pluginId.startsWith('skill:')) {
      const skillName = pluginId.slice('skill:'.length).trim();
      if (!skillName) return;
      if (enabled) {
        enabledSkills.add(skillName);
        disabledSkills.delete(skillName);
      } else {
        disabledSkills.add(skillName);
        enabledSkills.delete(skillName);
      }
    }
  };

  for (const id of normalized.enabled ?? []) {
    applyPluginId(id, true);
  }
  for (const id of normalized.disabled ?? []) {
    applyPluginId(id, false);
  }

  for (const [rawKey, value] of Object.entries(normalized.features ?? {})) {
    if (typeof value !== 'boolean') continue;
    const key = rawKey.startsWith(`${AGENTEAM_SYSTEM_PLUGIN_ID}.`)
      ? rawKey.slice(`${AGENTEAM_SYSTEM_PLUGIN_ID}.`.length)
      : rawKey;

    if (key === OFFICIAL_MAIL_PLUGIN_ID) {
      applyPluginId(OFFICIAL_MAIL_PLUGIN_ID, value);
      continue;
    }

    const optionalSpec = AGENTEAM_OPTIONAL_FEATURE_SPECS.find((spec) => spec.id === key);
    if (!optionalSpec) continue;
    if (optionalSpec.officialToolId && isOfficialToolId(optionalSpec.officialToolId)) {
      if (value) {
        enabledOfficial.add(optionalSpec.officialToolId);
        disabledOfficial.delete(optionalSpec.officialToolId);
      } else {
        disabledOfficial.add(optionalSpec.officialToolId);
        enabledOfficial.delete(optionalSpec.officialToolId);
      }
    }
    for (const skillName of optionalSpec.skills) {
      if (value) {
        enabledSkills.add(skillName);
        disabledSkills.delete(skillName);
      } else {
        disabledSkills.add(skillName);
        enabledSkills.delete(skillName);
      }
    }
  }

  return {
    officialTools: {
      enabled: [...enabledOfficial],
      disabled: [...disabledOfficial],
    },
    mcpServers: {
      enabled: [...enabledMcp],
      disabled: [...disabledMcp],
    },
    plugins: {
      enabled: [...enabledPlugins],
      disabled: [...disabledPlugins],
    },
    skills: {
      enabled: [...enabledSkills],
      disabled: [...disabledSkills],
    },
  };
}

/**
 * Apply workspace/agent-level pluginOverrides onto a base selection list.
 */
export function applyWorkspacePluginOverrideDelta<T extends string>(
  baseIds: readonly T[] | undefined | null,
  delta: { enabled: readonly T[]; disabled: readonly T[] },
): T[] {
  const result = new Set<T>(baseIds ?? []);
  for (const id of delta.enabled) {
    result.add(id);
  }
  for (const id of delta.disabled) {
    result.delete(id);
  }
  return [...result];
}

/**
 * Dynamically inherit team/workspace plugin selections into existing sessions:
 * - Newly enabled team/workspace plugins are inherited immediately by existing
 *   sessions (even those with an older `configSnapshotAt` carrying `[]`).
 * - Session-specific selections are preserved unless explicitly disabled at the
 *   team/workspace level.
 * - Callers still apply the global security enable gate afterwards.
 */
export function mergeWorkspaceAndSessionPluginIds<T extends string>(params: {
  workspaceIds: readonly T[];
  sessionIds?: readonly T[] | null;
  workspaceDisabledIds?: readonly T[];
}): T[] {
  const disabledSet = new Set<T>(params.workspaceDisabledIds ?? []);
  const result = new Set<T>();
  for (const id of params.workspaceIds) {
    if (!disabledSet.has(id)) {
      result.add(id);
    }
  }
  for (const id of params.sessionIds ?? []) {
    if (!disabledSet.has(id)) {
      result.add(id);
    }
  }
  return [...result];
}
