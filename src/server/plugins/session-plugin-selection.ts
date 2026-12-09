import {
  canManageSessionExtensions,
} from '../../shared/teamAi';
import {
  OFFICIAL_MAIL_PLUGIN_ID,
  OFFICIAL_PLUGIN_SPECS,
  normalizeAgentPluginOverrides,
  isPluginSupportedOnPlatform,
  type AgentPluginOverrides,
  type UnifiedPluginView,
} from '../../shared/unifiedPlugin';
import {
  isToggleableOfficialToolId,
  normalizeOfficialToolIds,
  type OfficialToolId,
} from '../../shared/official-tools';
import { workspacePathsEqual } from '../../shared/workspacePath';
import type { SessionMetadata } from '../types/session';
import { getSessionMetadata, updateSessionMetadata } from '../SessionStore';
import { getSessionEngine } from '../session-engine';
import { loadProjects } from '../utils/admin-config';
import {
  getDefaultEnabledOfficialToolIdsForWorkspace,
  getEffectiveMcpServers,
  getEffectiveOfficialToolIdsForSession,
} from '../utils/admin-config';
import {
  getAllMcpServers,
  getEnabledMcpServerIds,
} from '../utils/admin-config';
import { buildSessionSnapshotPatchUpdates } from '../utils/session-snapshot-patch';
import {
  getDefaultEnabledPluginIdsForWorkspace,
  getEffectivePluginIdsForSession,
} from './store';
import { listLiveUnifiedPlugins } from './unified-registry';
import {
  applyWorkspacePluginOverrideDelta,
  extractAgentPluginOverrideDeltas,
} from './effective-plugin-inheritance';

export interface SessionPluginSelectionState {
  plugins: string[];
  mcpServerIds: string[];
  officialToolIds: OfficialToolId[];
}

export interface SessionPluginToggleInput {
  agentId: string;
  sessionId: string;
  pluginId: string;
  enabled: boolean;
}

export interface SessionPluginToggleResult {
  success: boolean;
  error?: string;
  sessionConfig?: 'saved';
  runtimeApply?: 'applied' | 'deferred' | 'failed' | 'not-bound';
  metadata?: SessionMetadata;
  pluginId?: string;
  enabled?: boolean;
}

function workspacePathForSessionAgent(
  agentId: string,
  metadata: SessionMetadata,
): string | undefined {
  try {
    return loadProjects().find((project) => (
      project.agentId === agentId
      && typeof project.path === 'string'
      && workspacePathsEqual(project.path, metadata.agentDir)
    ))?.path;
  } catch {
    return undefined;
  }
}

/** Match the PATCH /sessions/:id contract: credentials never cross to the renderer. */
function redactForRenderer(metadata: SessionMetadata): SessionMetadata {
  return metadata.providerEnvJson === undefined
    ? metadata
    : { ...metadata, providerEnvJson: '[redacted]' };
}

function resolveSessionPlugin(
  agentId: string,
  workspacePath: string,
  pluginId: string,
): UnifiedPluginView | undefined {
  return listLiveUnifiedPlugins({ agentId, workspacePath }).find(
    (plugin) => plugin.id === pluginId,
  );
}

/**
 * Derive the legacy per-category Session selections from the session's
 * current state plus the complete unified override object.
 *
 * Base selections come from the *current session* (not the Agent defaults) so
 * flipping one plugin never silently resets the user's other Session choices.
 * The session override delta is then applied on top; it is idempotent.
 */
export function deriveSessionPluginSelection(params: {
  agentDir: string;
  metadata: SessionMetadata;
  overrides?: AgentPluginOverrides | null;
  /** Ignore the session snapshot and start from workspace/team defaults (reset). */
  fromWorkspaceDefaults?: boolean;
}): SessionPluginSelectionState {
  const { agentDir, metadata, overrides } = params;
  const delta = extractAgentPluginOverrideDeltas(overrides);

  const basePlugins = params.fromWorkspaceDefaults
    ? getDefaultEnabledPluginIdsForWorkspace(agentDir)
    : getEffectivePluginIdsForSession(agentDir, metadata.enabledPluginIds, null);
  const baseOfficialTools = params.fromWorkspaceDefaults
    ? getDefaultEnabledOfficialToolIdsForWorkspace(agentDir)
    : getEffectiveOfficialToolIdsForSession(agentDir, metadata);

  // MCP resolves like the runtime does: workspace/team inheritance first, then
  // the Session snapshot on top. Keeping this base in sync avoids a single
  // toggle dropping dynamically inherited servers.
  const workspaceMcpIds = getEffectiveMcpServers(agentDir).map((server) => server.id);
  const mcpBase = params.fromWorkspaceDefaults
    ? workspaceMcpIds
    : applyWorkspacePluginOverrideDelta(
        workspaceMcpIds,
        { enabled: metadata.mcpEnabledServers ?? [], disabled: [] },
      );

  const plugins = applyWorkspacePluginOverrideDelta(basePlugins, delta.plugins);
  const officialToolIds = applyWorkspacePluginOverrideDelta(
    baseOfficialTools,
    delta.officialTools,
  ).filter((id): id is OfficialToolId => isToggleableOfficialToolId(id));
  const mcpServerIds = applyWorkspacePluginOverrideDelta(mcpBase, delta.mcpServers)
    .filter((id) => getEnabledMcpServerIds().includes(id));

  return {
    plugins: [...new Set(plugins)],
    mcpServerIds: [...new Set(mcpServerIds)],
    officialToolIds: normalizeOfficialToolIds(officialToolIds),
  };
}

function setPluginOverride(
  current: AgentPluginOverrides,
  pluginId: string,
  enabled: boolean,
): AgentPluginOverrides {
  const nextEnabled = new Set(current.enabled ?? []);
  const nextDisabled = new Set(current.disabled ?? []);
  if (enabled) {
    nextEnabled.add(pluginId);
    nextDisabled.delete(pluginId);
  } else {
    nextDisabled.add(pluginId);
    nextEnabled.delete(pluginId);
  }
  const nextFeatures = { ...(current.features ?? {}) };
  if (pluginId === OFFICIAL_MAIL_PLUGIN_ID) {
    // Legacy mail toggles lived in `features`; the explicit array must win.
    delete nextFeatures.mail;
    delete nextFeatures['agenteam.mail'];
  }
  return normalizeAgentPluginOverrides({
    enabled: [...nextEnabled],
    disabled: [...nextDisabled],
    ...(Object.keys(nextFeatures).length > 0 ? { features: nextFeatures } : {}),
  });
}

function hasSkillDelta(next: AgentPluginOverrides, current: AgentPluginOverrides): boolean {
  const before = extractAgentPluginOverrideDeltas(current).skills;
  const after = extractAgentPluginOverrideDeltas(next).skills;
  return (
    before.enabled.length !== after.enabled.length
    || before.disabled.length !== after.disabled.length
    || before.enabled.some((id) => !after.enabled.includes(id))
    || before.disabled.some((id) => !after.disabled.includes(id))
  );
}

function resolveMcpDefinitions(ids: readonly string[]) {
  const enabledGlobally = new Set(getEnabledMcpServerIds());
  const selected = new Set(ids);
  return getAllMcpServers().filter(
    (server) => enabledGlobally.has(server.id) && selected.has(server.id),
  );
}

async function applySelectionToRuntime(params: {
  metadata: SessionMetadata;
  selection: SessionPluginSelectionState;
  skillChanged: boolean;
  canManageExtensions: boolean;
}): Promise<SessionPluginToggleResult['runtimeApply']> {
  const { metadata, selection, skillChanged, canManageExtensions } = params;
  const engine = getSessionEngine();
  if (engine.getCurrentSessionContext().sessionId !== metadata.id) {
    return 'not-bound';
  }
  try {
    if (canManageExtensions) {
      await engine.updateMcpServers(
        resolveMcpDefinitions(selection.mcpServerIds),
        selection.mcpServerIds,
      );
      await engine.updateEnabledPluginIds(selection.plugins);
    }
    await engine.updateOfficialToolIds(selection.officialToolIds);
    if (skillChanged) {
      await engine.refreshSessionCapabilities?.();
    }
    return engine.isBusy() ? 'deferred' : 'applied';
  } catch (error) {
    console.error('[session-plugin-selection] runtime apply failed:', error);
    return 'failed';
  }
}

export async function toggleSessionUnifiedPlugin(
  input: SessionPluginToggleInput,
): Promise<SessionPluginToggleResult> {
  const metadata = getSessionMetadata(input.sessionId);
  if (!metadata) {
    return { success: false, error: 'Session not found' };
  }
  const workspacePath = workspacePathForSessionAgent(input.agentId, metadata);
  if (!workspacePath) {
    return { success: false, error: 'Session does not belong to this Agent' };
  }
  const plugin = resolveSessionPlugin(input.agentId, workspacePath, input.pluginId);
  if (!plugin) {
    return { success: false, error: 'Plugin is not installed or available' };
  }
  if (plugin.protected) {
    return { success: false, error: 'Protected plugins cannot be disabled' };
  }
  if (!isPluginSupportedOnPlatform(plugin.platforms, process.platform)) {
    return { success: false, error: 'Plugin is not supported on this platform' };
  }

  const canManageExtensions = canManageSessionExtensions(
    metadata.runtime ?? 'builtin',
    metadata.runtimeSource,
  );
  if (!canManageExtensions) {
    const officialSpec = OFFICIAL_PLUGIN_SPECS.find((spec) => spec.id === plugin.id);
    const toolOnly = Boolean(
      officialSpec?.officialToolId
      && officialSpec.mcpServerIds.length === 0
      && officialSpec.skills.length === 0,
    );
    if (!toolOnly) {
      return {
        success: false,
        error: 'This Runtime manages MCP and plugins in its CLI configuration',
      };
    }
  }

  const currentOverrides = normalizeAgentPluginOverrides(metadata.pluginOverrides);
  const nextOverrides = setPluginOverride(currentOverrides, plugin.id, input.enabled);
  const selection = deriveSessionPluginSelection({
    agentDir: metadata.agentDir,
    metadata,
    overrides: nextOverrides,
  });
  const updated = await updateSessionMetadata(
    metadata.id,
    buildSessionSnapshotPatchUpdates({
      existing: metadata,
      payload: {
        pluginOverrides: Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined,
        enabledPluginIds: selection.plugins,
        mcpEnabledServers: selection.mcpServerIds,
        enabledOfficialToolIds: selection.officialToolIds,
      },
      nowIso: new Date().toISOString(),
    }),
  );
  if (!updated) {
    return { success: false, error: 'Session configuration changed; retry' };
  }

  const runtimeApply = await applySelectionToRuntime({
    metadata: updated,
    selection,
    skillChanged: hasSkillDelta(nextOverrides, currentOverrides),
    canManageExtensions,
  });
  return {
    success: true,
    sessionConfig: 'saved',
    runtimeApply,
    metadata: redactForRenderer(updated),
    pluginId: plugin.id,
    enabled: input.enabled,
  };
}

export async function resetSessionUnifiedPlugins(input: {
  agentId: string;
  sessionId: string;
}): Promise<SessionPluginToggleResult> {
  const metadata = getSessionMetadata(input.sessionId);
  if (!metadata) {
    return { success: false, error: 'Session not found' };
  }
  const workspacePath = workspacePathForSessionAgent(input.agentId, metadata);
  if (!workspacePath) {
    return { success: false, error: 'Session does not belong to this Agent' };
  }
  const currentOverrides = normalizeAgentPluginOverrides(metadata.pluginOverrides);
  const selection = deriveSessionPluginSelection({
    agentDir: metadata.agentDir,
    metadata,
    overrides: undefined,
    fromWorkspaceDefaults: true,
  });
  const canManageExtensions = canManageSessionExtensions(
    metadata.runtime ?? 'builtin',
    metadata.runtimeSource,
  );
  const updated = await updateSessionMetadata(
    metadata.id,
    buildSessionSnapshotPatchUpdates({
      existing: metadata,
      payload: {
        pluginOverrides: undefined,
        enabledPluginIds: selection.plugins,
        mcpEnabledServers: selection.mcpServerIds,
        enabledOfficialToolIds: selection.officialToolIds,
      },
      nowIso: new Date().toISOString(),
    }),
  );
  if (!updated) {
    return { success: false, error: 'Session configuration changed; retry' };
  }
  const runtimeApply = await applySelectionToRuntime({
    metadata: updated,
    selection,
    skillChanged: extractAgentPluginOverrideDeltas(currentOverrides).skills.enabled.length > 0
      || extractAgentPluginOverrideDeltas(currentOverrides).skills.disabled.length > 0,
    canManageExtensions,
  });
  return {
    success: true,
    sessionConfig: 'saved',
    runtimeApply,
    metadata: redactForRenderer(updated),
  };
}
