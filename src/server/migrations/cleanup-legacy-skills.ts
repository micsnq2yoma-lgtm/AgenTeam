import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import {
  isRetiredSystemSkill,
  RETIRED_SYSTEM_SKILLS,
  sanitizeSkillsConfigLists,
} from '../../shared/systemSkills';
import { loadConfig, loadProjects } from '../utils/admin-config';
import { getAgenTeamUserDir } from '../utils/project-user-config-sync';

const LEGACY_DIAGNOSTIC_PROJECT_NAME = 'MyAgents 诊断';
const CURRENT_DIAGNOSTIC_PROJECT_NAME = 'AgenTeam 诊断';
const LEGACY_HATCH_PET_MARKER = 'MyAgents/Codex-compatible';

/**
 * Exact normalized (CRLF -> LF) content digests of the 6 legacy skills that
 * used to be copied verbatim from `bundled-workspaces/atmer/.claude/skills/`
 * into every newly created workspace.
 *
 * A workspace copy is removed ONLY when every single file under the folder
 * matches the exact unmodified template tree digest (and SKILL.md digest).
 * Any user edit or added file causes the copy to be preserved untouched.
 */
export const LEGACY_ATMER_TEMPLATE_SKILL_DIGESTS: Readonly<
  Record<string, { skillMdSha256: string; treeSha256: string; fileCount: number }>
> = Object.freeze({
  'apple-notes': {
    skillMdSha256: 'fd287457358758c7a836aafa9a49d64edacbbbda674c53f58534184d5b4e515c',
    treeSha256: 'e1ceefe4733bef0f5a2c9c4be4c61d3d325550c1a2ecaf3e6a9bf70e857ff004',
    fileCount: 1,
  },
  'apple-reminders': {
    skillMdSha256: 'a5efe824a4cdcf5ce21541ed064d511efdee2783e3e5d42fc1bdbe70d148565b',
    treeSha256: 'daa7510d41335bf9d4edf7680b8da71ce2d840cc5a9ce8cd6cd3489b6ba34667',
    fileCount: 1,
  },
  bird: {
    skillMdSha256: '41de1998929cc34dc8cc6098886a475cb965f52101e77206c267a2f8e7bc4606',
    treeSha256: 'd13b33ea5ca6cec907d848937634f36776e46e1dd95b41c62719dd0a4f8095f5',
    fileCount: 1,
  },
  github: {
    skillMdSha256: '1b891a4805c9f9a4d7e7dedad8193f1bd92710b52a2119bc0c394a19aeb30a3b',
    treeSha256: '7749e4e481fcdca8cb97af2a7f9adaecc98dd37cd075c74f3204a824bbc5afe7',
    fileCount: 1,
  },
  peekaboo: {
    skillMdSha256: 'c8524d40db942f3d8fbfcf39f9f2ac9c210e8b4a4b5c30d7730406fd87e5e6a5',
    treeSha256: 'b06cffc0b1b6fbdc76d4ca9a9bd58c7611b4a408d000497f21c67aafa37f7bbe',
    fileCount: 1,
  },
  'remotion-best-practices': {
    skillMdSha256: 'bcd6b934454bcb950b36db0493ecc3af134f19b1f3e605b09eda257b0e14430d',
    treeSha256: 'e4c3c1e06477fb0ef23b252e78b99ce33305f691facd9ba613ff4b508341725a',
    fileCount: 37,
  },
});

export interface LegacySkillsCleanupOptions {
  /** Override `~/.agenteam` root (used by unit tests for full filesystem isolation). */
  agenteamDir?: string;
  /** Override bundled-skills source directory (for refreshing legacy `hatch-pet`). */
  bundledSkillsDir?: string | null;
  /** Explicit workspace paths; defaults to reading projects.json + config.json agents. */
  workspacePaths?: readonly string[];
}

export interface LegacySkillsCleanupResult {
  removedGlobalRetiredSkills: string[];
  skillsConfigSanitized: boolean;
  removedWorkspaceRetiredLinks: Array<{ workspacePath: string; skillName: string }>;
  removedUnmodifiedTemplateSkills: Array<{ workspacePath: string; skillName: string }>;
  preservedModifiedTemplateSkills: Array<{ workspacePath: string; skillName: string }>;
  refreshedHatchPet: boolean;
  renamedDiagnosticProjects: number;
}

function sha256NormalizedLf(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = dirname(filePath);
  const tmp = join(dir, `.${basename(filePath)}-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
    renameSync(tmp, filePath);
  } finally {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
  }
}

function collectRegularFiles(
  rootDir: string,
  relPrefix = '',
  out: Array<{ rel: string; abs: string }> = [],
): Array<{ rel: string; abs: string }> | null {
  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  } catch {
    return null;
  }
  for (const entry of entries) {
    const abs = join(rootDir, entry.name);
    let meta;
    try {
      meta = lstatSync(abs);
    } catch {
      return null;
    }
    if (meta.isSymbolicLink()) return null;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (meta.isDirectory()) {
      if (!collectRegularFiles(abs, rel, out)) return null;
    } else if (meta.isFile()) {
      out.push({ rel, abs });
    } else {
      return null;
    }
  }
  return out;
}

/**
 * Returns true iff `skillDir` is a regular directory whose entire file tree
 * matches the exact unmodified `atmer` template fingerprint for `skillName`.
 */
export function matchesUnmodifiedLegacyTemplateSkill(
  skillDir: string,
  skillName: string,
): boolean {
  const expected = LEGACY_ATMER_TEMPLATE_SKILL_DIGESTS[skillName];
  if (!expected) return false;

  let dirMeta;
  try {
    dirMeta = lstatSync(skillDir);
  } catch {
    return false;
  }
  if (!dirMeta.isDirectory() || dirMeta.isSymbolicLink()) return false;

  const skillMdPath = join(skillDir, 'SKILL.md');
  if (!existsSync(skillMdPath)) return false;
  try {
    const skillMdContent = readFileSync(skillMdPath, 'utf-8');
    if (sha256NormalizedLf(skillMdContent) !== expected.skillMdSha256) {
      return false;
    }
  } catch {
    return false;
  }

  const files = collectRegularFiles(skillDir);
  if (!files || files.length !== expected.fileCount) return false;

  const treeHash = createHash('sha256');
  for (const file of files) {
    try {
      const content = readFileSync(file.abs, 'utf-8');
      const fileHash = sha256NormalizedLf(content);
      treeHash.update(`${file.rel}\0${fileHash}\n`);
    } catch {
      return false;
    }
  }
  return treeHash.digest('hex') === expected.treeSha256;
}

function discoverWorkspacePaths(agenteamDir: string, explicit?: readonly string[]): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const addPath = (candidate: unknown) => {
    if (typeof candidate !== 'string' || !candidate.trim()) return;
    const resolved = resolve(candidate);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push(resolved);
  };

  if (explicit) {
    for (const p of explicit) addPath(p);
    return ordered;
  }

  // Always check ~/.agenteam itself as it can hold a .claude/skills dir.
  addPath(agenteamDir);

  const projectsFile = join(agenteamDir, 'projects.json');
  if (existsSync(projectsFile)) {
    try {
      const parsed = JSON.parse(readFileSync(projectsFile, 'utf-8')) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { projects?: unknown }).projects))
          ? (parsed as { projects: unknown[] }).projects
          : [];
      for (const item of list) {
        if (item && typeof item === 'object') {
          addPath((item as { path?: unknown }).path);
        }
      }
    } catch {
      // Ignore malformed projects.json; fallback below still runs.
    }
  } else {
    try {
      for (const project of loadProjects()) addPath(project.path);
    } catch {
      // Best-effort discovery.
    }
  }

  const configFile = join(agenteamDir, 'config.json');
  if (existsSync(configFile)) {
    try {
      const parsed = JSON.parse(readFileSync(configFile, 'utf-8')) as { agents?: unknown };
      if (Array.isArray(parsed?.agents)) {
        for (const agent of parsed.agents) {
          if (agent && typeof agent === 'object') {
            addPath((agent as { workspacePath?: unknown }).workspacePath);
          }
        }
      }
    } catch {
      // Ignore malformed config.json.
    }
  } else {
    try {
      const cfg = loadConfig();
      for (const agent of cfg.agents ?? []) addPath(agent.workspacePath);
    } catch {
      // Best-effort discovery.
    }
  }

  return ordered;
}

function sanitizeSkillsConfigFile(agenteamDir: string): boolean {
  const configPath = join(agenteamDir, 'skills-config.json');
  if (!existsSync(configPath)) return false;
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf-8')) as {
      seeded?: unknown;
      disabled?: unknown;
      generation?: unknown;
    };
    const sanitized = sanitizeSkillsConfigLists({
      seeded: Array.isArray(raw?.seeded) ? raw.seeded : [],
      disabled: Array.isArray(raw?.disabled) ? raw.disabled : [],
    });
    if (!sanitized.changed) return false;
    const next = {
      ...raw,
      seeded: sanitized.seeded,
      disabled: sanitized.disabled,
      generation: (typeof raw?.generation === 'number' ? raw.generation : 0) + 1,
    };
    atomicWriteJson(configPath, next);
    return true;
  } catch (err) {
    console.warn('[migration] Failed to sanitize skills-config.json:', err);
    return false;
  }
}

function refreshLegacyHatchPet(
  userSkillsDir: string,
  bundledSkillsDir?: string | null,
): boolean {
  const installedDir = join(userSkillsDir, 'hatch-pet');
  const installedMd = join(installedDir, 'SKILL.md');
  if (!existsSync(installedMd)) return false;
  try {
    const current = readFileSync(installedMd, 'utf-8');
    if (!current.includes(LEGACY_HATCH_PET_MARKER)) return false;

    const bundledDir = bundledSkillsDir ? join(bundledSkillsDir, 'hatch-pet') : null;
    if (bundledDir && existsSync(join(bundledDir, 'SKILL.md'))) {
      cpSync(bundledDir, installedDir, { recursive: true, force: true });
      return true;
    }

    const updated = current.replaceAll(LEGACY_HATCH_PET_MARKER, 'AgenTeam/Codex-compatible');
    if (updated !== current) {
      writeFileSync(installedMd, updated, 'utf-8');
      return true;
    }
  } catch (err) {
    console.warn('[migration] Failed to refresh legacy hatch-pet skill:', err);
  }
  return false;
}

function migrateDiagnosticProjectName(agenteamDir: string): number {
  const projectsFile = join(agenteamDir, 'projects.json');
  if (!existsSync(projectsFile)) return 0;
  try {
    const raw = JSON.parse(readFileSync(projectsFile, 'utf-8')) as unknown;
    const isArray = Array.isArray(raw);
    const list = isArray
      ? raw
      : (raw && typeof raw === 'object' && Array.isArray((raw as { projects?: unknown }).projects))
        ? (raw as { projects: unknown[] }).projects
        : null;
    if (!list) return 0;

    let renamed = 0;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (rec.internal !== true) continue;
      let itemChanged = false;
      if (rec.name === LEGACY_DIAGNOSTIC_PROJECT_NAME) {
        rec.name = CURRENT_DIAGNOSTIC_PROJECT_NAME;
        itemChanged = true;
      }
      if (rec.displayName === LEGACY_DIAGNOSTIC_PROJECT_NAME) {
        rec.displayName = CURRENT_DIAGNOSTIC_PROJECT_NAME;
        itemChanged = true;
      }
      if (itemChanged) renamed += 1;
    }

    if (renamed > 0) {
      atomicWriteJson(projectsFile, raw);
    }
    return renamed;
  } catch (err) {
    console.warn('[migration] Failed to migrate diagnostic project name:', err);
    return 0;
  }
}

/**
 * Idempotent startup cleanup migration (ISS-003 PR-1):
 * 1. Removes exact `RETIRED_SYSTEM_SKILLS` entries from `~/.agenteam/skills/`.
 * 2. Deduplicates and strips retired entries from `skills-config.json`.
 * 3. Removes stale managed symlinks/junctions in existing workspaces pointing
 *    to retired or missing `~/.agenteam/skills/` entries.
 * 4. Removes unmodified legacy `atmer` template skill copies (verified by
 *    strict SHA-256 tree digest; any user-modified copy is preserved).
 * 5. Refreshes legacy `hatch-pet` descriptions and renames internal
 *    `MyAgents 诊断` project entries to `AgenTeam 诊断`.
 */
export function cleanupLegacySkillsAndWorkspaces(
  options: LegacySkillsCleanupOptions = {},
): LegacySkillsCleanupResult {
  const agenteamDir = resolve(options.agenteamDir ?? getAgenTeamUserDir());
  const userSkillsDir = join(agenteamDir, 'skills');
  const result: LegacySkillsCleanupResult = {
    removedGlobalRetiredSkills: [],
    skillsConfigSanitized: false,
    removedWorkspaceRetiredLinks: [],
    removedUnmodifiedTemplateSkills: [],
    preservedModifiedTemplateSkills: [],
    refreshedHatchPet: false,
    renamedDiagnosticProjects: 0,
  };

  // 1. Remove exact retired system skills from ~/.agenteam/skills/
  if (existsSync(userSkillsDir)) {
    for (const retiredName of RETIRED_SYSTEM_SKILLS) {
      const target = join(userSkillsDir, retiredName);
      let meta;
      try {
        meta = lstatSync(target);
      } catch {
        continue;
      }
      try {
        if (meta.isSymbolicLink() || meta.isFile()) {
          unlinkSync(target);
        } else {
          rmSync(target, { recursive: true, force: true });
        }
        result.removedGlobalRetiredSkills.push(retiredName);
      } catch (err) {
        console.warn(`[migration] Failed to remove retired global skill ${retiredName}:`, err);
      }
    }
  }

  // 2. Sanitize skills-config.json (dedupe + drop retired entries)
  result.skillsConfigSanitized = sanitizeSkillsConfigFile(agenteamDir);

  // 3 & 4. Clean stale retired junctions and unmodified legacy atmer template copies across workspaces
  const workspaces = discoverWorkspacePaths(agenteamDir, options.workspacePaths);
  for (const workspacePath of workspaces) {
    const projectSkillsDir = join(workspacePath, '.claude', 'skills');
    if (!existsSync(projectSkillsDir)) continue;

    let entries;
    try {
      entries = readdirSync(projectSkillsDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const entryPath = join(projectSkillsDir, entry.name);
      let meta;
      try {
        meta = lstatSync(entryPath);
      } catch {
        continue;
      }

      if (meta.isSymbolicLink()) {
        try {
          const linkTarget = readlinkSync(entryPath);
          const resolvedTarget = resolve(projectSkillsDir, linkTarget);
          if (!isInside(userSkillsDir, resolvedTarget)) continue;
          const targetFolder = basename(resolvedTarget);
          const pointsToRetired = isRetiredSystemSkill(entry.name) || isRetiredSystemSkill(targetFolder);
          const isDanglingManagedLink = !existsSync(resolvedTarget);
          if (pointsToRetired || isDanglingManagedLink) {
            unlinkSync(entryPath);
            result.removedWorkspaceRetiredLinks.push({
              workspacePath,
              skillName: entry.name,
            });
          }
        } catch (err) {
          console.warn(
            `[migration] Failed to inspect/remove managed link ${entryPath}:`,
            err,
          );
        }
        continue;
      }

      if (meta.isDirectory() && Object.prototype.hasOwnProperty.call(LEGACY_ATMER_TEMPLATE_SKILL_DIGESTS, entry.name)) {
        if (matchesUnmodifiedLegacyTemplateSkill(entryPath, entry.name)) {
          try {
            rmSync(entryPath, { recursive: true, force: true });
            result.removedUnmodifiedTemplateSkills.push({
              workspacePath,
              skillName: entry.name,
            });
          } catch (err) {
            console.warn(
              `[migration] Failed to remove unmodified legacy template skill ${entryPath}:`,
              err,
            );
          }
        } else {
          result.preservedModifiedTemplateSkills.push({
            workspacePath,
            skillName: entry.name,
          });
        }
      }
    }
  }

  // 5. Refresh legacy hatch-pet copy and rename internal diagnostic project
  result.refreshedHatchPet = refreshLegacyHatchPet(userSkillsDir, options.bundledSkillsDir);
  result.renamedDiagnosticProjects = migrateDiagnosticProjectName(agenteamDir);

  return result;
}
