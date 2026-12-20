import type { Project } from '@/config/types';
import type { AgentConfig } from '../../../shared/types/agent';
import {
  DEFAULT_SYSTEM_PRESET_WORKSPACE_ID,
  isDefaultAssistantWorkspacePath,
  isProjectActiveForUser,
  isSystemPresetProject,
} from '../../../shared/config-types';
import { resolveAgentWorkspaceProjections } from '../../../shared/agentWorkspaceIdentity';
import { workspacePathsEqual } from '../../../shared/workspacePath';

export interface CuratorAgentOption {
  id: string;
  name: string;
  /** The Agent is still configured but no active Project backs it any more. */
  removed: boolean;
}

/**
 * Agents a knowledge base can use as its curator.
 *
 * `config.agents` keeps an Agent after its Project is removed, archived or hidden, so listing it
 * directly shows projects the user already got rid of. Only Agents with an active Project are
 * selectable. The currently selected Agent stays in the list, marked `removed`, so the user can see
 * and replace a stale choice instead of the field silently showing an empty value.
 */
export function curatorAgentOptions(
  projects: readonly Project[],
  agents: readonly AgentConfig[],
  selectedAgentId: string,
): CuratorAgentOption[] {
  const projections = resolveAgentWorkspaceProjections(projects, agents).agentProjections;
  const activeAgentIds = new Set(
    projections
      .filter((entry) => entry.project && isProjectActiveForUser(entry.project))
      .map((entry) => entry.agentId),
  );
  const options = agents
    .filter((agent) => activeAgentIds.has(agent.id))
    .map((agent) => ({ id: agent.id, name: agent.name, removed: false }));
  if (selectedAgentId && !activeAgentIds.has(selectedAgentId)) {
    const stale = agents.find((agent) => agent.id === selectedAgentId);
    options.push({ id: selectedAgentId, name: stale?.name ?? selectedAgentId, removed: true });
  }
  return options;
}

/**
 * Resolve the system default assistant ("小 T" / `atmer`) curator agent ID for
 * newly created knowledge bases.
 *
 * Strictly excludes `internal`, `hidden`, `automationTaskAgent`, and `archived`
 * projects, and requires the resolved `agentId` to exist in `agents`.
 * Returns `undefined` when unavailable so library creation gracefully falls back
 * to unbound / Manual mode instead of failing.
 */
export function resolveDefaultCuratorAgentId(
  projects: readonly Project[],
  agents: readonly AgentConfig[],
  defaultWorkspacePath?: string | null,
): string | undefined {
  const agentIdSet = new Set(agents.map((agent) => agent.id));
  const projections = resolveAgentWorkspaceProjections(projects, agents).agentProjections;
  const eligible = projections.filter(
    (entry): entry is typeof entry & { project: Project } =>
      Boolean(entry.project)
      && isProjectActiveForUser(entry.project)
      && agentIdSet.has(entry.agentId),
  );
  if (eligible.length === 0) return undefined;

  const bySystemPreset = eligible.find(
    (entry) =>
      isSystemPresetProject(entry.project)
      && entry.project.systemPresetId === DEFAULT_SYSTEM_PRESET_WORKSPACE_ID,
  );
  if (bySystemPreset) return bySystemPreset.agentId;

  const byAssistantPath = eligible.find((entry) =>
    isDefaultAssistantWorkspacePath(entry.project.path),
  );
  if (byAssistantPath) return byAssistantPath.agentId;

  if (defaultWorkspacePath?.trim()) {
    const byDefaultPath = eligible.find((entry) =>
      workspacePathsEqual(entry.project.path, defaultWorkspacePath),
    );
    if (byDefaultPath) return byDefaultPath.agentId;
  }

  return undefined;
}
