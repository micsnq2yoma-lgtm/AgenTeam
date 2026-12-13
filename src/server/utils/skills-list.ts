import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join, resolve } from 'path';

import { DEFAULT_PROJECT_SKILL_DIRECTORIES } from '../../shared/projectCapabilities';
import { parseSkillFrontmatter } from '../../shared/slashCommands';
import { isRequiredSystemSkill } from '../../shared/systemSkills';
import type { GlobalSkillInventorySnapshot } from '../global-skill-inventory';
import { isManagedSymlink } from './project-user-config-sync';

export type SkillListScope = 'all' | 'user' | 'project';

export interface ListedSkillItem {
  name: string;
  canonicalName: string;
  description: string;
  scope: 'user' | 'project';
  effectiveScope: 'user' | 'project';
  overriddenScopes?: Array<'user' | 'project'>;
  path: string;
  folderName: string;
  author?: string;
  systemOwned: boolean;
  required: boolean;
  enabled: boolean;
  disableModelInvocation?: boolean;
}

export interface ListSkillsForApiParams {
  scope: string;
  workspacePath?: string | null;
  projectSkillsDir?: string | null;
  userSkillsBaseDir: string;
  globalSkillInventory: GlobalSkillInventorySnapshot | null;
  projectCapabilityEnabled: ReadonlyMap<string, boolean>;
  isSystemSkill: (folderName: string) => boolean;
}

function isDirEntryFollowLinks(
  entry: { isDirectory: () => boolean; isSymbolicLink: () => boolean },
  fullPath: string,
): boolean {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return statSync(fullPath).isDirectory();
  } catch {
    return false;
  }
}

function collectProjectSkillDirs(
  workspacePath?: string | null,
  explicitProjectSkillsDir?: string | null,
): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const add = (dir?: string | null) => {
    if (!dir) return;
    const resolved = resolve(dir);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(resolved);
  };

  // Preserve any custom projectSkillsDir first, then standard host roots
  // (`.claude/skills` before `.agents/skills`, matching projectCapabilities.ts).
  add(explicitProjectSkillsDir);
  if (workspacePath) {
    for (const rel of DEFAULT_PROJECT_SKILL_DIRECTORIES) {
      add(join(workspacePath, rel));
    }
  }
  return dirs;
}

function canonicalKeyOf(canonicalName: string): string {
  return canonicalName.trim().toLowerCase();
}

/**
 * List skills for `GET /api/skills`, scanning both `.claude/skills` and
 * `.agents/skills` for project scope and deduplicating winners by canonical
 * name (`project` overrides `user`, `.claude/skills` overrides `.agents/skills`).
 */
export function listSkillsForApi(params: ListSkillsForApiParams): ListedSkillItem[] {
  const scope: SkillListScope =
    params.scope === 'user' || params.scope === 'project' ? params.scope : 'all';

  const rawItems: ListedSkillItem[] = [];

  if (scope === 'all' || scope === 'project') {
    const projectDirs = collectProjectSkillDirs(
      params.workspacePath,
      params.projectSkillsDir,
    );
    for (const dir of projectDirs) {
      if (!existsSync(dir)) continue;
      try {
        const folders = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
        for (const folder of folders) {
          if (folder.name.startsWith('.')) continue;
          const folderPath = join(dir, folder.name);
          if (isManagedSymlink(folderPath, params.userSkillsBaseDir)) {
            continue;
          }
          if (!isDirEntryFollowLinks(folder, folderPath)) continue;
          const skillMdPath = join(folderPath, 'SKILL.md');
          if (!existsSync(skillMdPath)) continue;

          const content = readFileSync(skillMdPath, 'utf-8');
          const { name, description, author, disableModelInvocation } = parseSkillFrontmatter(content);
          const resolvedName = name?.trim() || folder.name;
          rawItems.push({
            name: resolvedName,
            canonicalName: resolvedName,
            description: description || '',
            scope: 'project',
            effectiveScope: 'project',
            path: skillMdPath,
            folderName: folder.name,
            ...(author ? { author } : {}),
            systemOwned: false,
            required: false,
            enabled: params.projectCapabilityEnabled.get(folder.name) === true,
            ...(disableModelInvocation !== undefined ? { disableModelInvocation } : {}),
          });
        }
      } catch (scanError) {
        console.warn(`[api/skills] Error scanning project skills in ${dir}:`, scanError);
      }
    }
  }

  if (scope === 'all' || scope === 'user') {
    for (const entry of params.globalSkillInventory?.entries ?? []) {
      const resolvedName = entry.name?.trim() || entry.folderName;
      rawItems.push({
        name: resolvedName,
        canonicalName: resolvedName,
        description: entry.description,
        scope: 'user',
        effectiveScope: 'user',
        path: entry.skillPath,
        folderName: entry.folderName,
        ...(entry.author ? { author: entry.author } : {}),
        systemOwned: params.isSystemSkill(entry.folderName),
        required: entry.required || isRequiredSystemSkill(entry.folderName),
        enabled: entry.enabledForProjection,
        disableModelInvocation: entry.disableModelInvocation,
      });
    }
  }

  // Deduplicate by canonicalName (case-insensitive):
  // - In `scope=all`: project winners override global (`user`) entries and record `overriddenScopes`.
  // - In `scope=project`: `.claude/skills` winners override `.agents/skills` duplicates.
  const winnersByKey = new Map<string, ListedSkillItem>();
  const deduped: ListedSkillItem[] = [];

  for (const item of rawItems) {
    const key = canonicalKeyOf(item.canonicalName);
    const existing = winnersByKey.get(key);
    if (!existing) {
      winnersByKey.set(key, item);
      deduped.push(item);
      continue;
    }
    if (!existing.overriddenScopes) {
      existing.overriddenScopes = [];
    }
    if (!existing.overriddenScopes.includes(item.scope)) {
      existing.overriddenScopes.push(item.scope);
    }
  }

  return deduped;
}
