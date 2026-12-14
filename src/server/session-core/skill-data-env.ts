import { lstat, realpath, rm } from 'node:fs/promises';
import { join, relative, isAbsolute } from 'node:path';

import { resolveAgenteamDataDir } from '../utils/data-root';
import { isSafeSkillDataName, SKILL_DATA_DIR_NAME, SKILL_DATA_ROOT_ENV } from '../../shared/skillData';

/** Absolute per-user root that holds every Skill's personal data folder. */
export function getSkillDataRoot(): string {
  return join(resolveAgenteamDataDir(), SKILL_DATA_DIR_NAME);
}

/**
 * Publish the skill-data root on the Sidecar process environment.
 *
 * Builtin sessions copy `process.env` in `buildClaudeSessionEnv`, external
 * runtimes inherit it, and managed Codex allow-lists the variable, so setting
 * it once at bootstrap reaches every runtime that executes Skill scripts.
 */
export function installSkillDataRootEnv(): void {
  process.env[SKILL_DATA_ROOT_ENV] = getSkillDataRoot();
}

/** Data folder for one Skill, or null when the name is not a safe segment. */
export function skillDataDirFor(folderName: string, root = getSkillDataRoot()): string | null {
  if (!isSafeSkillDataName(folderName)) return null;
  const dir = join(root, folderName);
  const rel = relative(root, dir);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
  return dir;
}

/** Whether the Skill data folder exists as a real directory (links are not followed). */
export async function skillDataDirExists(dir: string): Promise<boolean> {
  try {
    const stat = await lstat(dir);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Delete one Skill's data folder. Refuses links and anything whose real path
 * escapes the data root, so a planted symlink cannot redirect the deletion.
 */
export async function purgeSkillDataDir(dir: string, root = getSkillDataRoot()): Promise<boolean> {
  let stat;
  try {
    stat = await lstat(dir);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('Skill data path is not a real directory');
  }
  const [realRoot, realDir] = await Promise.all([realpath(root), realpath(dir)]);
  const rel = relative(realRoot, realDir);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Skill data path escapes the data root');
  }
  await rm(realDir, { recursive: true, force: true });
  return true;
}
