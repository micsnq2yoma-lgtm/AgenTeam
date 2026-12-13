import { apiGetJson, apiPostJson } from '@/api/apiFetch';
import { atomicModifyConfig } from '@/config/configService';
import {
  AGENTEAM_SYSTEM_PLUGIN_ID,
  OFFICIAL_MAIL_PLUGIN_ID,
  normalizeAgentPluginOverrides,
  officialToolIdForUnifiedPlugin,
  type UnifiedPluginView,
} from '../../shared/unifiedPlugin';
import { normalizeOfficialToolIds } from '../../shared/official-tools';

export interface UnifiedPluginListResponse {
  success: boolean;
  plugins?: UnifiedPluginView[];
  platform?: string;
  error?: string;
}

export interface UnifiedPluginToggleRequest {
  pluginId: string;
  enabled: boolean;
  featureId?: string;
  scope?: 'global' | 'project';
  agentId?: string;
}

export interface UnifiedPluginToggleResponse {
  success: boolean;
  pluginId?: string;
  featureId?: string;
  scope?: 'global' | 'project';
  enabled?: boolean;
  error?: string;
}

/**
 * Fetch the unified plugin catalog from `/api/plugins/unified`.
 */
export async function fetchUnifiedPlugins(params?: {
  agentId?: string;
  workspacePath?: string;
  includeUnsupported?: boolean;
}): Promise<UnifiedPluginListResponse> {
  const query = new URLSearchParams();
  if (params?.agentId) query.set('agentId', params.agentId);
  if (params?.workspacePath) query.set('workspacePath', params.workspacePath);
  if (params?.includeUnsupported) query.set('includeUnsupported', 'true');
  const qs = query.toString();
  const path = qs ? `/api/plugins/unified?${qs}` : '/api/plugins/unified';
  return apiGetJson<UnifiedPluginListResponse>(path);
}

export interface SkillInvocationModeResponse {
  success: boolean;
  pluginId?: string;
  skillName?: string;
  disableModelInvocation?: boolean;
  error?: string;
}

/**
 * Toggle a plugin, an AgenTeam sub-feature, or a workspace-scoped override via
 * `POST /api/plugins/unified/toggle`.
 */
export async function toggleUnifiedPlugin(
  payload: UnifiedPluginToggleRequest,
): Promise<UnifiedPluginToggleResponse> {
  return apiPostJson<UnifiedPluginToggleResponse>('/api/plugins/unified/toggle', payload);
}

/**
 * Toggle user-level `disableModelInvocation` (manual-only) override for a
 * single-skill plugin via `POST /api/plugins/unified/skill-invocation`.
 */
export async function setSkillDisableModelInvocation(payload: {
  pluginId: string;
  disableModelInvocation: boolean;
}): Promise<SkillInvocationModeResponse> {
  return apiPostJson<SkillInvocationModeResponse>('/api/plugins/unified/skill-invocation', payload);
}

/**
 * Remove an explicit project override for `pluginId` on `agentId`, restoring
 * global inheritance (`effectiveEnabled = globalEnabled`).
 */
export async function clearProjectPluginOverride(
  agentId: string,
  pluginId: string,
): Promise<void> {
  await atomicModifyConfig((cfg) => {
    const agents = Array.isArray(cfg.agents) ? [...cfg.agents] : [];
    const idx = agents.findIndex((agent) => agent.id === agentId);
    if (idx === -1) return cfg;
    const agent = { ...agents[idx] };
    const current = normalizeAgentPluginOverrides(agent.pluginOverrides);
    const nextEnabled = (current.enabled ?? []).filter((id) => id !== pluginId);
    const nextDisabled = (current.disabled ?? []).filter((id) => id !== pluginId);
    const nextFeatures = current.features ? { ...current.features } : undefined;
    if (pluginId === OFFICIAL_MAIL_PLUGIN_ID && nextFeatures) {
      delete nextFeatures.mail;
      delete nextFeatures[`${AGENTEAM_SYSTEM_PLUGIN_ID}.mail`];
    }
    const normalized = normalizeAgentPluginOverrides({
      enabled: nextEnabled,
      disabled: nextDisabled,
      features: nextFeatures,
    });
    agent.pluginOverrides =
      Object.keys(normalized).length > 0 ? normalized : undefined;
    const officialToolId = officialToolIdForUnifiedPlugin(pluginId);
    if (officialToolId && Array.isArray(agent.enabledOfficialToolIds)) {
      const remaining = normalizeOfficialToolIds(agent.enabledOfficialToolIds).filter(
        (id) => id !== officialToolId,
      );
      agent.enabledOfficialToolIds = remaining.length > 0 ? remaining : undefined;
    }
    agents[idx] = agent;
    return { ...cfg, agents };
  });
}
