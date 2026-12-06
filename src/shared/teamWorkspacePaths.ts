import { workspacePathsEqual } from './workspacePath';

/**
 * Mounted external code repository / working directory attached to a Team.
 *
 * When mounted, runtimes execute natively with `cwd = executionCwd` inside the
 * repository while team soul, memory, and employee persona stay isolated in
 * `soulHomeDir` (`teamHomePath || project.path`), keeping `git status` 100% clean.
 */
export interface TeamWorkingDirectoryMount {
  id: string;
  path: string;
  label?: string;
  primary?: boolean;
}

export interface TeamWorkspacePathSource {
  path: string;
  teamHomePath?: string;
  workingDirectories?: readonly TeamWorkingDirectoryMount[];
}

export interface TeamWorkspaceEmployeeSelector {
  workdirId?: string | null;
}

export interface ResolvedTeamWorkspacePaths {
  /** Authoritative team soul & memory directory (`teamHomePath || project.path`). */
  soulHomeDir: string;
  /** Execution cwd passed to runtimes (`primary` or employee-selected mount; equals `soulHomeDir` when none mounted). */
  executionCwd: string;
  /**
   * Deduplicated extra directories granted read/write access (never repeats `executionCwd`).
   * Includes `soulHomeDir` when `executionCwd` is an external directory, plus any other mounted directories.
   */
  additionalReadWriteDirs: string[];
  /** True when `executionCwd` differs from `soulHomeDir` (external working directory mounted). */
  isDualDirectoryMode: boolean;
  /** ID of the active mount in `workingDirectories`, if `executionCwd` was resolved from one. */
  activeWorkdirId?: string;
}

function trimNonEmpty(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function pushUniqueDir(target: string[], candidate: string, excluded: string): void {
  const trimmed = trimNonEmpty(candidate);
  if (!trimmed) return;
  if (excluded && workspacePathsEqual(trimmed, excluded)) return;
  if (target.some((existing) => workspacePathsEqual(existing, trimmed))) return;
  target.push(trimmed);
}

/**
 * Pure resolver decoupling Team Soul Home (`soulHomeDir`) from Runtime execution
 * working directory (`executionCwd`) and extra read/write roots (`additionalReadWriteDirs`).
 *
 * Backward-compatibility guarantee:
 * - When `project.workingDirectories` is empty/absent, `executionCwd === soulHomeDir`
 *   and `additionalReadWriteDirs === []` (100% identical to historical single-dir behavior).
 * - When `project.teamHomePath` is absent, `soulHomeDir` falls back to `project.path`.
 */
export function resolveTeamWorkspacePaths(
  project: TeamWorkspacePathSource | null | undefined,
  employee?: TeamWorkspaceEmployeeSelector | null,
): ResolvedTeamWorkspacePaths {
  const fallbackPath = trimNonEmpty(project?.path);
  const soulHomeDir = trimNonEmpty(project?.teamHomePath) || fallbackPath;

  const validMounts: TeamWorkingDirectoryMount[] = [];
  for (const mount of project?.workingDirectories ?? []) {
    const mountId = trimNonEmpty(mount?.id);
    const mountPath = trimNonEmpty(mount?.path);
    if (!mountId || !mountPath) continue;
    if (validMounts.some((existing) => existing.id === mountId || workspacePathsEqual(existing.path, mountPath))) {
      continue;
    }
    validMounts.push({
      id: mountId,
      path: mountPath,
      ...(trimNonEmpty(mount.label) ? { label: trimNonEmpty(mount.label) } : {}),
      ...(mount.primary === true ? { primary: true } : {}),
    });
  }

  if (validMounts.length === 0) {
    return {
      soulHomeDir,
      executionCwd: soulHomeDir,
      additionalReadWriteDirs: [],
      isDualDirectoryMode: false,
    };
  }

  const requestedWorkdirId = trimNonEmpty(employee?.workdirId);
  const selectedMount =
    (requestedWorkdirId
      ? validMounts.find((mount) => mount.id === requestedWorkdirId)
      : undefined)
    ?? validMounts.find((mount) => mount.primary === true)
    ?? validMounts[0]!;

  const executionCwd = selectedMount.path;
  const additionalReadWriteDirs: string[] = [];

  // Always grant read/write access to soulHomeDir when executing in an external repo.
  pushUniqueDir(additionalReadWriteDirs, soulHomeDir, executionCwd);
  // Also preserve legacy project.path if it differs from both soulHomeDir and executionCwd.
  pushUniqueDir(additionalReadWriteDirs, fallbackPath, executionCwd);
  // Grant read/write access to all sibling mounted working directories.
  for (const mount of validMounts) {
    pushUniqueDir(additionalReadWriteDirs, mount.path, executionCwd);
  }

  const isDualDirectoryMode = Boolean(
    soulHomeDir && executionCwd && !workspacePathsEqual(soulHomeDir, executionCwd),
  );

  return {
    soulHomeDir,
    executionCwd,
    additionalReadWriteDirs,
    isDualDirectoryMode,
    activeWorkdirId: selectedMount.id,
  };
}
