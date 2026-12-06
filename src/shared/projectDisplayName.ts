import type { Project } from './config-types';

type ProjectNameCandidate = Pick<Project, 'id' | 'name' | 'displayName' | 'hidden' | 'internal'>;

/** Effective visible display name of a project. */
export function resolveProjectDisplayName(
  project: Pick<Project, 'name' | 'displayName'>,
): string {
  return project.displayName?.trim() || project.name?.trim() || '';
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
