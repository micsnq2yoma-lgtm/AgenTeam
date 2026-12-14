/**
 * Capability catalog service (specs/handoff/capability_catalog/PROPOSAL.md).
 *
 * Owns nothing new: the catalog is read-only data shipped inside the
 * `agenteam-capability-finder` system Skill, installed state is read from the
 * existing user Skill directory and MCP configuration, and dismissals live in
 * that Skill's personal data directory. Installation itself is done by the
 * existing Skill / MCP entry points in admin-api.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, renameSync } from 'node:fs';
import { delimiter, join } from 'node:path';

import {
  CAPABILITY_FINDER_SKILL,
  parseCapabilityCatalog,
  renderCapabilityPromptSection,
  selectCapabilitySuggestions,
  type CapabilityCatalog,
  type CapabilityEntry,
  type CapabilityInstallState,
} from '../../shared/capability-catalog';
import { resolveAgenteamDataDir } from '../utils/data-root';
import { skillDataDirFor } from '../session-core/skill-data-env';
import { loadConfig } from '../utils/admin-config';
import { withFileLock } from '../utils/file-lock';
import { resolveBundledSkillsDir } from '../utils/runtime';

export interface CapabilityPaths {
  catalogDir: string | null;
  skillsRoot: string;
  dismissedFile: string | null;
}

export function defaultCapabilityPaths(): CapabilityPaths {
  const bundled = resolveBundledSkillsDir();
  const dataDir = skillDataDirFor(CAPABILITY_FINDER_SKILL);
  return {
    catalogDir: bundled ? join(bundled, CAPABILITY_FINDER_SKILL, 'catalog') : null,
    skillsRoot: join(resolveAgenteamDataDir(), 'skills'),
    dismissedFile: dataDir ? join(dataDir, 'dismissed.json') : null,
  };
}

// ===== Catalog =====

let catalogCache: { path: string; mtimeMs: number; size: number; catalog: CapabilityCatalog } | null = null;

/** Read and validate the shipped catalog. Throws when it is missing or invalid. */
export function loadCapabilityCatalog(catalogDir: string | null = defaultCapabilityPaths().catalogDir): CapabilityCatalog {
  if (!catalogDir) throw new Error('Capability catalog is not bundled with this build');
  const path = join(catalogDir, 'catalog.json');
  const st = statSync(path);
  if (catalogCache && catalogCache.path === path && catalogCache.mtimeMs === st.mtimeMs && catalogCache.size === st.size) {
    return catalogCache.catalog;
  }
  const catalog = parseCapabilityCatalog(JSON.parse(readFileSync(path, 'utf-8')) as unknown);
  catalogCache = { path, mtimeMs: st.mtimeMs, size: st.size, catalog };
  return catalog;
}

export function findCapability(catalog: CapabilityCatalog, id: string): CapabilityEntry | undefined {
  return catalog.entries.find(entry => entry.id === id);
}

// ===== Installed state (read-only views of existing owners) =====

export function readCapabilityInstallState(
  skillsRoot = defaultCapabilityPaths().skillsRoot,
  mcpServerIds: () => readonly string[] = () => (loadConfig().mcpServers ?? []).map(server => server.id),
): CapabilityInstallState {
  const skills = new Set<string>();
  try {
    for (const name of readdirSync(skillsRoot)) {
      try {
        if (statSync(join(skillsRoot, name, 'SKILL.md')).isFile()) skills.add(name);
      } catch { /* not a complete Skill */ }
    }
  } catch { /* no user Skills yet */ }
  return { skills, mcpServers: new Set(mcpServerIds()) };
}

// ===== Dismissals (finder Skill data directory) =====

export function readDismissedCapabilities(file = defaultCapabilityPaths().dismissedFile): Set<string> {
  if (!file) return new Set();
  try {
    if (lstatSync(file).isSymbolicLink()) return new Set();
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as { dismissed?: unknown };
    return new Set(Array.isArray(parsed.dismissed) ? parsed.dismissed.filter((v): v is string => typeof v === 'string') : []);
  } catch {
    return new Set();
  }
}

export async function setCapabilityDismissed(
  id: string,
  dismissed: boolean,
  file = defaultCapabilityPaths().dismissedFile,
): Promise<string[]> {
  if (!file) throw new Error('Skill data directory is unavailable');
  const dir = join(file, '..');
  mkdirSync(dir, { recursive: true });
  return withFileLock({ lockPath: `${file}.lock` }, async () => {
    const current = readDismissedCapabilities(file);
    if (dismissed) current.add(id);
    else current.delete(id);
    const list = [...current].sort();
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, dismissed: list }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
    return list;
  });
}

// ===== Environment check (PATH lookup only; nothing is executed) =====

export function findExecutableOnPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const dirs = (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : delimiter).filter(Boolean);
  const exts = platform === 'win32'
    ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${command}${ext}`);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch { /* keep looking */ }
    }
  }
  return null;
}

export interface CapabilityCheckResult {
  id: string;
  ready: boolean;
  requirements: Array<{ command: string; found: boolean; hint: string }>;
}

export function checkCapability(entry: CapabilityEntry, env: NodeJS.ProcessEnv = process.env): CapabilityCheckResult {
  const requirements = entry.requires.map(req => ({
    command: req.command,
    found: findExecutableOnPath(req.command, env) !== null,
    hint: req.hint,
  }));
  return { id: entry.id, ready: requirements.every(req => req.found), requirements };
}

// ===== Prompt section =====

/**
 * System prompt section listing recommendable entries. Never throws: a broken
 * catalog must not break session startup, it only hides the section.
 */
export function getCapabilityCatalogPromptSection(
  paths: CapabilityPaths = defaultCapabilityPaths(),
  mcpServerIds?: () => readonly string[],
): string {
  try {
    if (!paths.catalogDir || !existsSync(paths.catalogDir)) return '';
    const catalog = loadCapabilityCatalog(paths.catalogDir);
    return renderCapabilityPromptSection(selectCapabilitySuggestions(
      catalog,
      readCapabilityInstallState(paths.skillsRoot, mcpServerIds),
      readDismissedCapabilities(paths.dismissedFile),
    ));
  } catch (error) {
    console.warn('[capability-catalog] prompt section skipped:', error instanceof Error ? error.message : error);
    return '';
  }
}

export function __resetCapabilityCatalogCacheForTest(): void {
  catalogCache = null;
}
