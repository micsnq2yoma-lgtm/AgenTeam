import { taskExecutionDirectory } from './task-execution-directory';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

import {
  resolveTeamWorkspacePaths,
  type ResolvedTeamWorkspacePaths,
  type TeamWorkspaceEmployeeSelector,
} from '../../shared/teamWorkspacePaths';
import { workspacePathsEqual } from '../../shared/workspacePath';
import {
  findEmployeeBySessionId,
  getEmployeeById,
  type EmployeeStoreOptions,
} from '../employees/employee-store';
import { loadProjects, type ProjectSlim } from './admin-config';

export interface ResolveSessionTeamPathsOptions extends EmployeeStoreOptions {
  sessionId?: string;
  employeeId?: string;
  /** Optional explicit projects list (primarily for unit tests). */
  projects?: readonly ProjectSlim[];
  /** Optional explicit employee selector (primarily for unit tests). */
  employee?: TeamWorkspaceEmployeeSelector | null;
  /**
   * When true (default), falls back to `soulHomeDir` if a mounted external
   * `executionCwd` does not exist on disk so runtime process spawn never ENOENTs.
   */
  verifyExists?: boolean;
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return existsSync(dirPath) && statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Normalize and deduplicate extra trusted directories for runtime launch flags
 * (`--add-dir`, `writableRoots`, SDK `additionalDirectories`).
 *
 * Uses `path.resolve()` so paths are absolute, free of trailing separators and
 * `..` segments, and use native OS separators (required by Claude Agent SDK).
 */
export function normalizeAdditionalDirectoriesForLaunch(
  dirs: readonly string[] | undefined,
  options?: { excludeDir?: string; verifyExists?: boolean },
): string[] {
  if (!dirs || dirs.length === 0) return [];
  const verifyExists = options?.verifyExists !== false;
  const excluded = options?.excludeDir ? resolve(options.excludeDir) : '';
  const out: string[] = [];

  for (const raw of dirs) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) continue;
    const normalized = resolve(trimmed);
    if (excluded && workspacePathsEqual(normalized, excluded)) continue;
    if (out.some((existing) => workspacePathsEqual(existing, normalized))) continue;
    if (verifyExists && !isExistingDirectory(normalized)) continue;
    out.push(normalized);
  }
  return out;
}

/**
 * Check whether `targetPath` lies inside (or equals) any directory in `allowedRoots`.
 * Uses `path.relative()` so sibling prefixes (e.g. `/foo` vs `/foobar`) never false-match.
 */
export function isPathWithinAllowedRoots(
  targetPath: string | null | undefined,
  allowedRoots: readonly string[],
  baseCwd?: string,
): boolean {
  const trimmed = typeof targetPath === 'string' ? targetPath.trim() : '';
  if (!trimmed || allowedRoots.length === 0) return false;
  const resolvedTarget = isAbsolute(trimmed)
    ? resolve(trimmed)
    : baseCwd
      ? resolve(baseCwd, trimmed)
      : resolve(trimmed);

  for (const root of allowedRoots) {
    const trimmedRoot = root.trim();
    if (!trimmedRoot) continue;
    const resolvedRoot = resolve(trimmedRoot);
    if (workspacePathsEqual(resolvedTarget, resolvedRoot)) return true;
    const rel = relative(resolvedRoot, resolvedTarget);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      return true;
    }
  }
  return false;
}

/**
 * Server-side resolver mapping a Team's workspace registration path (`agentDir`)
 * + optional employee/session context to `{ soulHomeDir, executionCwd, additionalReadWriteDirs }`.
 */
export function resolveTeamWorkspacePathsForSession(
  workspacePath: string,
  options?: ResolveSessionTeamPathsOptions,
): ResolvedTeamWorkspacePaths {
  const trimmedWorkspace = workspacePath.trim();
  if (!trimmedWorkspace) {
    return {
      soulHomeDir: '',
      executionCwd: '',
      additionalReadWriteDirs: [],
      isDualDirectoryMode: false,
    };
  }

  const projects = options?.projects ?? loadProjects();
  const project = projects.find(
    (candidate) =>
      workspacePathsEqual(candidate.path, trimmedWorkspace)
      || (typeof candidate.teamHomePath === 'string'
        && candidate.teamHomePath.trim().length > 0
        && workspacePathsEqual(candidate.teamHomePath, trimmedWorkspace)),
  );

  let employee: TeamWorkspaceEmployeeSelector | null | undefined = options?.employee;
  if (employee === undefined) {
    if (options?.employeeId?.trim()) {
      employee = getEmployeeById(options.employeeId.trim(), { homeDir: options.homeDir });
    } else if (options?.sessionId?.trim()) {
      employee = findEmployeeBySessionId(options.sessionId.trim(), { homeDir: options.homeDir });
    }
  }

  const resolved = resolveTeamWorkspacePaths(
    project ?? { path: trimmedWorkspace },
    employee,
  );

  const verifyExists = options?.verifyExists !== false;
  const checkout = taskExecutionDirectory(options?.sessionId);
  if (checkout) {
    if (verifyExists && !isExistingDirectory(checkout)) throw new Error('Task worktree is missing');
    return { ...resolved, executionCwd: checkout, isDualDirectoryMode: true, additionalReadWriteDirs: [] };
  }
  if (verifyExists && resolved.isDualDirectoryMode && !isExistingDirectory(resolved.executionCwd)) {
    console.warn(
      `[team-workspace-paths] Mounted executionCwd does not exist on disk (${resolved.executionCwd}); falling back to soulHomeDir (${resolved.soulHomeDir}).`,
    );
    return {
      soulHomeDir: resolved.soulHomeDir,
      executionCwd: resolved.soulHomeDir,
      additionalReadWriteDirs: normalizeAdditionalDirectoriesForLaunch(
        resolved.additionalReadWriteDirs,
        { excludeDir: resolved.soulHomeDir, verifyExists: true },
      ),
      isDualDirectoryMode: false,
    };
  }

  return {
    ...resolved,
    additionalReadWriteDirs: normalizeAdditionalDirectoriesForLaunch(
      resolved.additionalReadWriteDirs,
      { excludeDir: resolved.executionCwd, verifyExists },
    ),
  };
}
