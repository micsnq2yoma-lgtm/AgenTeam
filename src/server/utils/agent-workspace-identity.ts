import {
  AgentWorkspaceIdentityError,
  buildAgentForProject,
  reconcileAgentWorkspaceIdentities,
  resolveAgentWorkspaceProjections,
  resolveAgentWorkspaceClaimConflict,
  type AgentWorkspaceConflictChoice,
  type AgentWorkspaceIdentityDiagnostic,
  type ResolvedAgentWorkspaceProjection,
  type ResolvedAgentWorkspaceIdentity,
} from '../../shared/agentWorkspaceIdentity';
import { isRuntimePermissionMode } from '../../shared/types/runtime';
import { type PermissionMode, type Project } from '../../shared/config-types';
import {
  normalizeWorkspacePathIdentity,
  workspacePathsEqual,
} from '../../shared/workspacePath';
import type { AgentConfig } from '../../shared/types/agent';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, parse, resolve } from 'node:path';
import { getRealUserAgenteamDataDir, resolveAgenteamDataDir } from './data-root';
import { broadcastAppConfigChanged } from './app-config-events';
import {
  atomicModifyConfig,
  atomicModifyProjects,
  loadConfig,
  loadProjects,
  withAgentConfigIntentLock,
  type AdminAppConfig,
  type AgentConfigSlim,
  type ProjectSlim,
} from './admin-config';
import { validateExternalReadPathNode } from './path-safety';

export type PersistedAgentWorkspaceIdentity = ResolvedAgentWorkspaceIdentity<
  ProjectSlim,
  AgentConfigSlim
>;
export type PersistedAgentWorkspaceProjection = ResolvedAgentWorkspaceProjection<
  ProjectSlim,
  AgentConfigSlim
>;

export interface PersistedAgentWorkspaceRegistry {
  config: AdminAppConfig;
  projects: ProjectSlim[];
  identities: PersistedAgentWorkspaceIdentity[];
  agentProjections: PersistedAgentWorkspaceProjection[];
  diagnostics: AgentWorkspaceIdentityDiagnostic[];
  repaired: boolean;
  repairDeferred: boolean;
  createdAgentIds: string[];
  relinkedProjectIds: string[];
}

const projectBuildOptions = { buildAgent: buildAgentForPersistedProject };

function registryFromPersistedSnapshot(
  config: AdminAppConfig,
  projects: ProjectSlim[],
  repairDeferred: boolean,
): PersistedAgentWorkspaceRegistry {
  const projection = resolveAgentWorkspaceProjections(projects, config.agents ?? []);
  const identities = projection.agentProjections
    .filter(item => item.association === 'project-linked' && item.project)
    .map(item => ({
      projectId: item.projectId!,
      agentId: item.agentId,
      workspacePath: item.workspacePath,
      project: item.project!,
      agent: item.agent,
    }));
  return {
    config,
    projects,
    identities,
    agentProjections: projection.agentProjections,
    diagnostics: projection.diagnostics,
    repaired: false,
    repairDeferred,
    createdAgentIds: [],
    relinkedProjectIds: [],
  };
}

function asProjectBuildSource(project: ProjectSlim): Project {
  const permissionMode = project.permissionMode;
  const normalizedPermissionMode: PermissionMode | null =
    isRuntimePermissionMode(permissionMode, 'builtin')
      ? (permissionMode as PermissionMode)
      : null;
  return {
    ...(project as unknown as Project),
    providerId: typeof project.providerId === 'string' ? project.providerId : null,
    permissionMode: normalizedPermissionMode,
    model: typeof project.model === 'string' ? project.model : null,
  };
}

export class WorkspaceAgentRegistrationError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'WorkspaceAgentRegistrationError';
  }
}

const WINDOWS_RESERVED_BASENAME_RE =
  /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9]|lpt[1-9])(?:\s*\.|$)/i;
const WINDOWS_ILLEGAL_DIR_CHARS_RE = /[*?"<>|:]/;
const WINDOWS_NAMESPACE_OR_UNC_RE = /^[\\/]{2}/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isSafeSingleDirName(segment: string): boolean {
  if (!segment || segment === '.' || segment === '..') return false;
  if (
    segment.includes('/') ||
    segment.includes('\\') ||
    WINDOWS_ILLEGAL_DIR_CHARS_RE.test(segment) ||
    hasControlChar(segment)
  ) {
    return false;
  }
  if (WINDOWS_RESERVED_BASENAME_RE.test(segment)) return false;
  if (segment.endsWith(' ') || segment.endsWith('.')) return false;
  return true;
}

function nativeRealpathOrNull(targetPath: string): string | null {
  try {
    return typeof realpathSync.native === 'function'
      ? realpathSync.native(targetPath)
      : realpathSync(targetPath);
  } catch {
    return null;
  }
}

/**
 * True iff `candidateIdentity` is a direct single-level child directory under
 * `<privateDataIdentity>/projects/<name>`, matching desktop GUI team creation.
 * Explicitly rejects `<privateDataIdentity>` itself, `<privateDataIdentity>/projects`
 * itself, multi-level nested subdirectories, traversal segments, and reserved names.
 */
export function isManagedTeamProjectSubdir(
  candidateIdentity: string,
  privateDataIdentity: string,
): boolean {
  const managedProjectsPrefix = `${privateDataIdentity}/projects/`;
  if (!candidateIdentity.startsWith(managedProjectsPrefix)) {
    return false;
  }
  const remainder = candidateIdentity.slice(managedProjectsPrefix.length);
  return isSafeSingleDirName(remainder);
}

function resolveCanonicalWithExistingAncestor(targetPath: string): string {
  const resolved = resolve(targetPath);
  const missingSegments: string[] = [];
  let current = resolved;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) {
      return resolved;
    }
    const seg = current.slice(parent.length).replace(/^[/\\]+/, '');
    missingSegments.unshift(seg);
    current = parent;
  }
  const realAncestor = nativeRealpathOrNull(current);
  if (!realAncestor) {
    return resolved;
  }
  return missingSegments.length > 0
    ? resolve(realAncestor, ...missingSegments)
    : resolve(realAncestor);
}

export interface ValidateWorkspacePathOptions {
  /** Require the target directory to already exist on disk (default: true). */
  requireExisting?: boolean;
  /** Override `~/.agenteam` root (primarily for isolated tests). */
  dataDir?: string;
}

export function validateWorkspaceForRegistration(
  rawPath: string,
  options: ValidateWorkspacePathOptions = {},
): string {
  const workspacePath = rawPath.trim();
  if (!workspacePath) {
    throw new WorkspaceAgentRegistrationError(
      'WORKSPACE_PATH_NOT_ABSOLUTE',
      '--workspacePath must be an absolute path.',
    );
  }
  if (
    WINDOWS_NAMESPACE_OR_UNC_RE.test(workspacePath) ||
    WINDOWS_NAMESPACE_OR_UNC_RE.test(resolve(workspacePath))
  ) {
    throw new WorkspaceAgentRegistrationError(
      'WORKSPACE_PATH_UNSAFE',
      'Windows device/extended namespace and UNC paths cannot be registered as Agent workspaces.',
    );
  }
  if (!isAbsolute(workspacePath)) {
    throw new WorkspaceAgentRegistrationError(
      'WORKSPACE_PATH_NOT_ABSOLUTE',
      '--workspacePath must be an absolute path.',
    );
  }
  const requireExisting = options.requireExisting ?? true;
  const targetExists = existsSync(workspacePath);
  const safety = validateExternalReadPathNode(workspacePath, {
    canonicalizeSymlinks: requireExisting || targetExists,
  });
  if (!safety.ok) {
    throw new WorkspaceAgentRegistrationError(
      'WORKSPACE_PATH_UNSAFE',
      safety.reason,
    );
  }

  if (requireExisting || targetExists) {
    let metadata: ReturnType<typeof lstatSync>;
    try {
      metadata = lstatSync(safety.canonical);
    } catch {
      throw new WorkspaceAgentRegistrationError(
        'WORKSPACE_PATH_NOT_FOUND',
        `Workspace directory does not exist or is not accessible: ${workspacePath}`,
      );
    }
    if (metadata.isSymbolicLink()) {
      throw new WorkspaceAgentRegistrationError(
        'WORKSPACE_PATH_UNSAFE',
        'Access denied: symbolic link target not allowed',
      );
    }
    if (!metadata.isDirectory()) {
      throw new WorkspaceAgentRegistrationError(
        'WORKSPACE_PATH_NOT_DIRECTORY',
        `Workspace path is not a directory: ${workspacePath}`,
      );
    }
  }

  const normalized = targetExists
    ? resolve(safety.canonical)
    : resolveCanonicalWithExistingAncestor(safety.canonical);
  if (!targetExists) {
    const ancestorSafety = validateExternalReadPathNode(normalized, {
      canonicalizeSymlinks: false,
    });
    if (!ancestorSafety.ok) {
      throw new WorkspaceAgentRegistrationError(
        'WORKSPACE_PATH_UNSAFE',
        ancestorSafety.reason,
      );
    }
  }

  const identity = normalizeWorkspacePathIdentity(normalized);
  const rootIdentity = normalizeWorkspacePathIdentity(parse(normalized).root);
  if (!identity || identity === rootIdentity) {
    throw new WorkspaceAgentRegistrationError(
      'WORKSPACE_PATH_UNSAFE',
      'Filesystem roots and the AgenTeam private data directory cannot be registered as Agent workspaces.',
    );
  }

  // Enforce private data boundary against both lexical and realpath.native forms
  // of the active dataDir and the real ~/.agenteam root.
  const privateDataRoots = new Set<string>();
  const addPrivateRoot = (rootPath: string): void => {
    const resolvedRoot = resolve(rootPath);
    const lexicalId = normalizeWorkspacePathIdentity(resolvedRoot);
    if (lexicalId) privateDataRoots.add(lexicalId);
    const realRoot = nativeRealpathOrNull(resolvedRoot);
    if (realRoot) {
      const realId = normalizeWorkspacePathIdentity(resolve(realRoot));
      if (realId) privateDataRoots.add(realId);
    }
  };
  addPrivateRoot(getRealUserAgenteamDataDir());
  addPrivateRoot(resolveAgenteamDataDir());
  if (options.dataDir) {
    addPrivateRoot(options.dataDir);
  }

  for (const privateDataIdentity of privateDataRoots) {
    if (!privateDataIdentity) continue;
    const insidePrivateData =
      identity === privateDataIdentity ||
      identity.startsWith(`${privateDataIdentity}/`);
    if (insidePrivateData && !isManagedTeamProjectSubdir(identity, privateDataIdentity)) {
      throw new WorkspaceAgentRegistrationError(
        'WORKSPACE_PATH_UNSAFE',
        'Filesystem roots and the AgenTeam private data directory cannot be registered as Agent workspaces.',
      );
    }
  }

  return normalized;
}

function buildAgentForPersistedProject(
  project: ProjectSlim,
  requestedAgentId?: string,
): AgentConfigSlim {
  return buildAgentForProject(asProjectBuildSource(project), {
    agentId: requestedAgentId,
  }) as AgentConfig as AgentConfigSlim;
}

export interface RegisterWorkspaceAgentResult {
  created: boolean;
  agentId: string;
  projectId: string;
  name: string;
  workspacePath: string;
  enabled: boolean;
  archived: false;
}

/**
 * Register an existing directory as the one Project-backed Agent identity.
 * The outer intent lock serializes the two existing per-file authorities.
 * Project.agentId commits first, so a retry after an interrupted Agent write
 * reuses the same identity instead of minting a duplicate.
 */
export async function registerWorkspaceAgent(
  requestedPath: string,
  options?: { dataDir?: string },
): Promise<RegisterWorkspaceAgentResult> {
  const workspacePath = validateWorkspaceForRegistration(requestedPath, {
    requireExisting: true,
    dataDir: options?.dataDir,
  });
  return withAgentConfigIntentLock(async () => {
    const initialProjects = loadProjects();
    const initialConfig = loadConfig();
    const matches = initialProjects.filter((project) =>
      workspacePathsEqual(project.path, workspacePath),
    );
    if (matches.length > 1) {
      throw new WorkspaceAgentRegistrationError(
        'DUPLICATE_PROJECT_WORKSPACE',
        'Multiple Projects resolve to the requested workspace; repair the conflict in AgenTeam before retrying.',
        { projectIds: matches.map((project) => project.id) },
      );
    }

    const existing = matches[0];
    if (existing) {
      if (
        existing.internal === true ||
        existing.hidden === true ||
        existing.workspaceType === 'system-preset'
      ) {
        throw new WorkspaceAgentRegistrationError(
          'WORKSPACE_NOT_EXTERNALLY_REGISTERABLE',
          'This workspace is hidden, internal, or system-owned and cannot be changed by the external CLI.',
          { projectId: existing.id },
        );
      }
      if (
        typeof existing.archivedAt === 'string' &&
        existing.archivedAt.length > 0
      ) {
        throw new WorkspaceAgentRegistrationError(
          'WORKSPACE_ARCHIVED',
          'This workspace is archived. Unarchive it in AgenTeam before retrying.',
          { projectId: existing.id, agentId: existing.agentId },
        );
      }
    }

    const initialProjection = resolveAgentWorkspaceProjections(
      initialProjects,
      initialConfig.agents ?? [],
    );
    const relevantDiagnostic = initialProjection.diagnostics.find(
      (diagnostic) =>
        (!!existing && diagnostic.projectIds.includes(existing.id)) ||
        (!!existing?.agentId && diagnostic.agentIds.includes(existing.agentId)),
    );
    if (relevantDiagnostic) {
      throw new WorkspaceAgentRegistrationError(
        relevantDiagnostic.code,
        relevantDiagnostic.message,
        {
          projectIds: relevantDiagnostic.projectIds,
          agentIds: relevantDiagnostic.agentIds,
        },
      );
    }
    const priorIdentity = existing
      ? initialProjection.agentProjections.find(
          (projection) =>
            projection.association === 'project-linked' &&
            projection.projectId === existing.id,
        )
      : undefined;

    const legacyMatches = initialProjection.agentProjections.filter(
      (projection) =>
        projection.association !== 'project-linked' &&
        workspacePathsEqual(projection.workspacePath, workspacePath),
    );
    if (legacyMatches.length > 1) {
      throw new WorkspaceAgentRegistrationError(
        'WORKSPACE_REGISTRATION_CONFLICT',
        'Multiple legacy Agents resolve to the requested workspace; repair the conflict before retrying.',
        { agentIds: legacyMatches.map((projection) => projection.agentId) },
      );
    }
    const legacyIdentity = legacyMatches[0];

    const projectId = existing?.id ?? randomUUID();
    const stableAgentId =
      existing?.agentId ??
      priorIdentity?.agentId ??
      legacyIdentity?.agentId ??
      randomUUID();
    const projectName =
      existing?.name || basename(workspacePath) || 'Workspace';
    let projectAfterCommit: ProjectSlim | undefined;

    const projects = await atomicModifyProjects((currentProjects) => {
      const currentMatches = currentProjects.filter((project) =>
        workspacePathsEqual(project.path, workspacePath),
      );
      if (currentMatches.length > 1) {
        throw new WorkspaceAgentRegistrationError(
          'DUPLICATE_PROJECT_WORKSPACE',
          'Multiple Projects resolve to the requested workspace.',
        );
      }
      if (currentMatches.length === 0) {
        const project: ProjectSlim = {
          id: projectId,
          agentId: stableAgentId,
          name: projectName,
          path: workspacePath,
          lastOpened: new Date().toISOString(),
        };
        projectAfterCommit = project;
        return [...currentProjects, project];
      }
      const current = currentMatches[0];
      if (current.id !== projectId) {
        throw new WorkspaceAgentRegistrationError(
          'WORKSPACE_REGISTRATION_CONFLICT',
          'The workspace registration changed concurrently; retry the command.',
        );
      }
      const currentConfig = loadConfig();
      const reconciled = reconcileAgentWorkspaceIdentities(
        currentProjects,
        currentConfig.agents ?? [],
        projectBuildOptions,
      );
      projectAfterCommit = reconciled.projects.find(
        (project) => project.id === projectId,
      );
      return reconciled.projects;
    });

    projectAfterCommit ??= projects.find((project) => project.id === projectId);
    if (!projectAfterCommit?.agentId) {
      throw new WorkspaceAgentRegistrationError(
        'AGENT_PROJECT_CLAIM_FAILED',
        'The Project identity could not be committed.',
        { projectId },
      );
    }

    let configResult:
      | ReturnType<
          typeof reconcileAgentWorkspaceIdentities<ProjectSlim, AgentConfigSlim>
        >
      | undefined;
    let config: AdminAppConfig;
    try {
      config = await atomicModifyConfig((current) => {
        configResult = reconcileAgentWorkspaceIdentities(
          projects,
          current.agents ?? [],
          projectBuildOptions,
        );
        return configResult.changed
          ? { ...current, agents: configResult.agents }
          : current;
      });
    } catch (error) {
      throw new WorkspaceAgentRegistrationError(
        'AGENT_MATERIALIZATION_DEFERRED',
        'The Project claim was saved, but Agent materialization was not confirmed. Retry the same command; it will reuse the same identity.',
        {
          projectId,
          agentId: projectAfterCommit.agentId,
          cause: error instanceof Error ? error.message : String(error),
        },
      );
    }

    const finalAgentId = projectAfterCommit.agentId;
    const agent = (config.agents ?? []).find(
      (candidate) => candidate.id === finalAgentId,
    );
    if (!agent || !configResult) {
      throw new WorkspaceAgentRegistrationError(
        'AGENT_MATERIALIZATION_DEFERRED',
        'Agent materialization was not confirmed. Retry the same command.',
        { projectId, agentId: finalAgentId },
      );
    }
    await broadcastAppConfigChanged({
      section: 'agent-identity',
      action: priorIdentity ? 'register-idempotent' : 'register',
      projectId,
      agentId: finalAgentId,
    });
    return {
      created: !priorIdentity,
      agentId: finalAgentId,
      projectId,
      name: agent.name,
      workspacePath: projectAfterCommit.path,
      enabled: agent.enabled === true,
      archived: false,
    };
  });
}

/** Bounded explicit repair. While claims remain ambiguous, fresh starts fail closed.
 * Stop drains the same channel locks as startup (including not-yet-published instances).
 * The intent + Project locks keep that ambiguity in place until stop has completed.
 */
export async function resolvePersistedAgentWorkspaceConflict(
  choice: AgentWorkspaceConflictChoice,
  stopRuntime: () => Promise<void>,
): Promise<void> {
  return withAgentConfigIntentLock(async () => {
    const projectIds = new Set(choice.expectedClaims.map(item => item.id));
    const projects = await atomicModifyProjects(async currentProjects => {
      const initial = loadConfig();
      // Validate before stopping anything; validate again against latest config after stop.
      resolveAgentWorkspaceClaimConflict(currentProjects, initial.agents ?? [], choice, projectBuildOptions);
      await stopRuntime();
      const latest = loadConfig();
      return resolveAgentWorkspaceClaimConflict(currentProjects, latest.agents ?? [], choice, projectBuildOptions).projects;
    });
    try {
      const config = await atomicModifyConfig(current => {
        const result = reconcileAgentWorkspaceIdentities(projects, current.agents ?? [], {
          ...projectBuildOptions, projectIds,
        });
        return result.createdAgentIds.length ? { ...current, agents: result.agents } : current;
      });
      const resolved = resolveAgentWorkspaceProjections(loadProjects(), config.agents ?? []);
      if ([...projectIds].some(id => !resolved.agentProjections.some(item => item.projectId === id && item.association === 'project-linked'))) {
        throw new Error('Not every affected workspace has a unique Agent.');
      }
    } catch (error) {
      // Project-first birth is already durable; never claim success or roll back
      // a valid user choice. Ordinary identity reconciliation can finish materialization.
      await broadcastAppConfigChanged({ section: 'agent-identity', action: 'repair-deferred' });
      throw new WorkspaceAgentRegistrationError('AGENT_MATERIALIZATION_DEFERRED',
        'Workspace ownership was saved, but independent configurations are not confirmed. Refresh or restart AgenTeam to finish recovery.',
        { cause: error instanceof Error ? error.message : String(error) });
    }
    await broadcastAppConfigChanged({ section: 'agent-identity', action: 'resolve-conflict' });
  });
}

/**
 * Resolve the disk authorities to the required Agent↔Workspace domain.
 * Repairs are serialized by the existing cross-process intent lock. Project
 * links commit before newly-created pathless Agents so a retry can rebuild the
 * same stale ID after an interruption.
 */
export async function resolvePersistedAgentWorkspaceRegistry(): Promise<PersistedAgentWorkspaceRegistry> {
  return withAgentConfigIntentLock(async () => {
    let projectResult: ReturnType<
      typeof reconcileAgentWorkspaceIdentities<ProjectSlim, AgentConfigSlim>
    > | undefined;
    let projects: ProjectSlim[];
    try {
      projects = await atomicModifyProjects(currentProjects => {
      const currentConfig = loadConfig();
      projectResult = reconcileAgentWorkspaceIdentities(
        currentProjects,
        currentConfig.agents ?? [],
        projectBuildOptions,
      );
      return projectResult.projects;
      });
    } catch (error) {
      const fallbackConfig = loadConfig();
      const fallback = reconcileAgentWorkspaceIdentities(
        loadProjects(),
        fallbackConfig.agents ?? [],
        projectBuildOptions,
      );
      if (fallback.createdAgentIds.length > 0) throw error;
      console.warn('[agent-identity] code=IDENTITY_REPAIR_DEFERRED operation=project-link');
      return {
        ...registryFromPersistedSnapshot(fallbackConfig, fallback.projects, true),
        identities: fallback.identities,
        agentProjections: fallback.agentProjections,
        diagnostics: fallback.diagnostics,
        relinkedProjectIds: fallback.relinkedProjectIds,
      };
    }

    if (!projectResult) {
      throw new Error('Agent identity reconciliation did not produce a registry.');
    }
    if (projectResult.createdAgentIds.length === 0) {
      const config = loadConfig();
      return {
        ...registryFromPersistedSnapshot(config, projects, false),
        identities: projectResult.identities,
        agentProjections: projectResult.agentProjections,
        diagnostics: projectResult.diagnostics,
        repaired: projectResult.changed,
        relinkedProjectIds: projectResult.relinkedProjectIds,
      };
    }

    let configResult: ReturnType<
      typeof reconcileAgentWorkspaceIdentities<ProjectSlim, AgentConfigSlim>
    > | undefined;
    let config: AdminAppConfig;
    try {
      config = await atomicModifyConfig(current => {
        configResult = reconcileAgentWorkspaceIdentities(
          projects,
          current.agents ?? [],
          projectBuildOptions,
        );
        return configResult.changed ? { ...current, agents: configResult.agents } : current;
      });
    } catch {
      console.warn('[agent-identity] code=AGENT_MATERIALIZATION_DEFERRED operation=agent-birth');
      return registryFromPersistedSnapshot(loadConfig(), loadProjects(), true);
    }
    if (!projectResult || !configResult) {
      throw new Error('Agent identity reconciliation did not produce a registry.');
    }
    const registry: PersistedAgentWorkspaceRegistry = {
      config,
      projects: configResult.projects,
      identities: configResult.identities,
      agentProjections: configResult.agentProjections,
      diagnostics: configResult.diagnostics,
      repaired: projectResult.changed || configResult.changed,
      repairDeferred: false,
      createdAgentIds: configResult.createdAgentIds,
      relinkedProjectIds: projectResult.relinkedProjectIds,
    };
    if (registry.repaired) {
      await broadcastAppConfigChanged({
        section: 'agent-identity',
        action: 'repair',
        createdAgentIds: registry.createdAgentIds,
        relinkedProjectIds: registry.relinkedProjectIds,
      });
    }
    return registry;
  });
}

export function agentWorkspaceIdentityFailure(error: unknown): {
  success: false;
  error: string;
  code?: string;
  details?: Record<string, unknown>;
} {
  if (error instanceof WorkspaceAgentRegistrationError) {
    return {
      success: false,
      error: error.message,
      code: error.code,
      details: error.details,
    };
  }
  if (error instanceof AgentWorkspaceIdentityError) {
    return {
      success: false,
      error: error.message,
      code: error.code,
      details: error.details,
    };
  }
  return {
    success: false,
    error: error instanceof Error ? error.message : String(error),
  };
}
