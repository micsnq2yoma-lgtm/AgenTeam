import { join } from '@tauri-apps/api/path';

import { getAgenteamDataDir } from '@/utils/appDataDir';
import { isBrowserDevMode } from '@/utils/browserMock';

function normalizePathSegments(rawPath: string): { prefix: string; segments: string[]; caseInsensitive: boolean } | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;

  const unified = trimmed.replace(/\\/g, '/');
  const driveMatch = unified.match(/^([a-zA-Z]:)(\/.*)?$/);
  const uncMatch = !driveMatch && unified.startsWith('//') ? unified : null;

  let prefix = '';
  let rest = unified;
  let caseInsensitive = false;

  if (driveMatch) {
    prefix = driveMatch[1].toLowerCase();
    rest = driveMatch[2] ?? '';
    caseInsensitive = true;
  } else if (uncMatch) {
    prefix = '//';
    rest = unified.slice(2);
    caseInsensitive = true;
  } else if (unified.startsWith('/')) {
    prefix = '/';
    rest = unified.slice(1);
  } else {
    return null;
  }

  const stack: string[] = [];
  for (const part of rest.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(caseInsensitive ? part.toLowerCase() : part);
  }

  return { prefix, segments: stack, caseInsensitive };
}

/**
 * Returns true iff `workspacePath` is a strict descendant directory of
 * `managedProjectsRoot` (i.e. `~/.agenteam/projects/<dir>`). Never returns true
 * for the root itself or any external user directory.
 */
export function isManagedTeamWorkspacePath(
  workspacePath: string | null | undefined,
  managedProjectsRoot: string | null | undefined,
): boolean {
  if (!workspacePath || !managedProjectsRoot) return false;
  const target = normalizePathSegments(workspacePath);
  const root = normalizePathSegments(managedProjectsRoot);
  if (!target || !root) return false;
  if (target.prefix !== root.prefix) return false;
  if (target.segments.length <= root.segments.length) return false;
  for (let i = 0; i < root.segments.length; i += 1) {
    if (target.segments[i] !== root.segments[i]) return false;
  }
  return true;
}

export async function resolveManagedProjectsRoot(): Promise<string | null> {
  if (isBrowserDevMode()) return null;
  try {
    return await join(await getAgenteamDataDir(), 'projects');
  } catch {
    return null;
  }
}
