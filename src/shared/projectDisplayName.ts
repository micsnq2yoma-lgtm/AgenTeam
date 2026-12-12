import type { Project } from './config-types';

type ProjectNameCandidate = Pick<Project, 'id' | 'name' | 'displayName' | 'hidden' | 'internal'>;

/** Effective visible display name of a project. */
export function resolveProjectDisplayName(
  project: Pick<Project, 'name' | 'displayName'>,
): string {
  return project.displayName?.trim() || project.name?.trim() || '';
}

export interface ResolveTeamDisplayNameInput {
  project?: Partial<Pick<Project, 'name' | 'displayName' | 'path'>> | null;
  agent?: { name?: string | null } | null;
  workspacePath?: string | null;
}

/**
 * Single authoritative resolver for displaying a team/workspace name across UI
 * surfaces (chat header breadcrumb, popout title bar, sidebar, launcher,
 * meeting roster, settings, task details).
 *
 * Priority: renamed `project.displayName` -> `project.name` -> `agent.name`
 * -> folder basename from `workspacePath` / `project.path`.
 */
export function resolveTeamDisplayName({
  project,
  agent,
  workspacePath,
}: ResolveTeamDisplayNameInput): string {
  const displayName = project?.displayName?.trim();
  if (displayName) return displayName;
  const projectName = project?.name?.trim();
  if (projectName) return projectName;
  const agentName = agent?.name?.trim();
  if (agentName) return agentName;
  const rawPath = (workspacePath ?? project?.path)?.trim();
  if (!rawPath) return '';
  const leaf = rawPath.split(/[/\\]+/).filter(Boolean).pop();
  return leaf ?? rawPath;
}

/** Case-insensitive, whitespace-trimmed key used for project display-name uniqueness checks. */
export function normalizeProjectDisplayName(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * Find an existing non-hidden, non-internal project (including archived ones,
 * since archived projects can be restored) whose effective display name collides
 * with `candidateName`. Excludes `excludeProjectId` when editing an existing project.
 */
export function findProjectWithDuplicateDisplayName<T extends ProjectNameCandidate>(
  projects: readonly T[],
  candidateName: string,
  excludeProjectId?: string,
): T | undefined {
  const normalized = normalizeProjectDisplayName(candidateName);
  if (!normalized) return undefined;
  return projects.find((project) => {
    if (project.hidden === true || project.internal === true) return false;
    if (excludeProjectId && project.id === excludeProjectId) return false;
    return normalizeProjectDisplayName(resolveProjectDisplayName(project)) === normalized;
  });
}

/**
 * Derive a non-conflicting default display name (`baseName`, then `baseName-2`, `baseName-3`, ...).
 * Used when pre-filling names from imported folders or templates so users are not blocked immediately.
 */
export function suggestUniqueProjectDisplayName(
  projects: readonly ProjectNameCandidate[],
  baseName: string,
  excludeProjectId?: string,
): string {
  const trimmed = baseName.trim();
  if (!trimmed) return '';
  if (!findProjectWithDuplicateDisplayName(projects, trimmed, excludeProjectId)) {
    return trimmed;
  }
  for (let suffix = 2; suffix <= 100; suffix += 1) {
    const candidate = `${trimmed}-${suffix}`;
    if (!findProjectWithDuplicateDisplayName(projects, candidate, excludeProjectId)) {
      return candidate;
    }
  }
  return `${trimmed}-${Date.now()}`;
}
