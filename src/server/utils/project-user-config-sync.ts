import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import type { Stats } from 'fs';
import { isAbsolute, join, relative, resolve } from 'path';

import type { McpServerDefinition } from '../../shared/config-types';
import type { EffectiveProjectCapabilitySnapshot } from '../../shared/projectCapabilities';
import { parseFullSkillContent, serializeSkillContent } from '../../shared/slashCommands';
import { workspacePathsEqual } from '../../shared/workspacePath';
import {
  createGlobalSkillInventorySnapshot,
  type GlobalSkillInventorySnapshot,
} from '../global-skill-inventory';
import { isCliToolRegistryEnabled, loadConfig as loadAdminConfig } from './admin-config';
import { ensureDirSync } from './fs-utils';
import { getCrossPlatformEnv } from './platform';

const AGENTEAM_USER_DIR = '.agenteam';

/**
 * Get the AgenTeam user directory path.
 * All user configs (MCP, providers, projects, etc.) are stored here.
 */
export function getAgenTeamUserDir(): string {
  const { home, temp } = getCrossPlatformEnv();
  const homeDir = home || temp;
  return join(homeDir, AGENTEAM_USER_DIR);
}

export interface ProjectUserConfigSyncOptions {
  cliToolRegistryEnabled?: boolean;
  /** Reuse the exact inventory admitted by the capability resolver. */
  globalSkillInventory?: GlobalSkillInventorySnapshot;
  /** Keep the projection aligned with project-over-global winners. */
  capabilitySnapshot?: EffectiveProjectCapabilitySnapshot;
  /** Stable Agent/Workspace identifier used to key the private projection directory. */
  agentId?: string;
  /** Optional MCP servers projected into `<projectionDir>/mcp.json`. */
  mcpServers?: readonly McpServerDefinition[];
  /**
   * Default `'private-only'` (ISS-003 PR-2): projects into
   * `~/.agenteam/run/runtime-projections/<agentId>/` and cleans legacy managed
   * symlinks/junctions out of `<projectDir>/.claude/skills/` so user Git repos
   * remain 100% unpolluted.
   */
  workspaceProjectionMode?: 'private-only' | 'legacy-workspace-symlinks';
}

export interface ProjectUserConfigSyncResult {
  changed: boolean;
  /** Canonical names whose disk entry could not be projected cleanly. */
  unavailableSkillNames: string[];
  /** Private projection root under `~/.agenteam/run/runtime-projections/<id>/`. */
  projectionDir?: string;
  /** Claude plugin bundle directory (`--plugin-dir` / SDK local plugin). */
  claudeBundleDir?: string;
  /**
   * Clean Claude project directory (`<projectionDir>/claude-project/`) containing
   * only `.claude/skills` and `.claude/commands` so Builtin Claude SDK
   * (`additionalDirectories`) and Claude Code CLI (`--add-dir`) discover global
   * Skills/Commands under their exact canonical names (without a plugin
   * namespace prefix) while keeping user workspaces 100% unpolluted and
   * keeping `mcp.json` outside the added directory.
   */
  claudeProjectDir?: string;
  /** Projected global skills directory (Codex `extraRoots` / `agy` `--add-dir`). */
  skillsDir?: string;
  /** Projected commands directory. */
  commandsDir?: string;
  /** Optional projected MCP config JSON path (`--mcp-config`). */
  mcpConfigPath?: string;
}

function lstatIfPresent(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function removeSymlinkPath(path: string): void {
  // Unlink the directory entry itself. A recursive path operation could delete
  // a real project directory if another process replaces the proven link.
  unlinkSync(path);
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
}

function resolvedSymlinkTarget(linkPath: string): string | null {
  try {
    const target = readlinkSync(linkPath);
    return resolve(join(linkPath, '..'), target);
  } catch {
    return null;
  }
}

export function isManagedSymlink(linkPath: string, managedRoot: string): boolean {
  const meta = lstatIfPresent(linkPath);
  if (!meta?.isSymbolicLink()) return false;
  const target = resolvedSymlinkTarget(linkPath);
  return target !== null && isInside(managedRoot, target);
}

function symlinkPointsTo(linkPath: string, expectedTarget: string): boolean {
  const target = resolvedSymlinkTarget(linkPath);
  return target !== null && workspacePathsEqual(target, resolve(expectedTarget));
}

function handleProjectionFailure(message: string, error?: unknown): void {
  const reason = error instanceof Error ? error.message : error ? String(error) : '';
  if (reason) console.warn(`${message}: ${reason}`);
  else console.warn(message);
}

function isMissingPathError(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT';
}

function sanitizeProjectionKey(rawKey: string): string {
  const cleaned = rawKey.trim().replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  if (cleaned.length > 0 && cleaned.length <= 64) return cleaned;
  return `ws-${createHash('sha256').update(rawKey).digest('hex').slice(0, 16)}`;
}

export function deriveWorkspaceProjectionKey(projectDir: string, agentId?: string): string {
  if (agentId && agentId.trim().length > 0) {
    return sanitizeProjectionKey(agentId);
  }
  const normalized = resolve(projectDir);
  const hash = createHash('sha256')
    .update(process.platform === 'win32' ? normalized.toLowerCase() : normalized)
    .digest('hex')
    .slice(0, 16);
  return `ws-${hash}`;
}

export function getPrivateRuntimeProjectionDir(
  agentOrWorkspaceKey: string,
  agenteamDir = getAgenTeamUserDir(),
): string {
  return join(agenteamDir, 'run', 'runtime-projections', sanitizeProjectionKey(agentOrWorkspaceKey));
}

/**
 * Removes legacy AgenTeam-managed symlinks/junctions from `<projectDir>/.claude/skills`
 * and `<projectDir>/.claude/commands` whose targets point into `~/.agenteam/`.
 * Real project files, directories, and foreign/project-owned symlinks are never touched.
 */
export function cleanupLegacyWorkspaceSkillJunctions(
  projectDir: string,
  agenteamDir = getAgenTeamUserDir(),
): { removedCount: number } {
  let removedCount = 0;
  const pairs: Array<{ projectSubdir: string; managedRoot: string }> = [
    { projectSubdir: join(projectDir, '.claude', 'skills'), managedRoot: join(agenteamDir, 'skills') },
    { projectSubdir: join(projectDir, '.claude', 'commands'), managedRoot: join(agenteamDir, 'commands') },
  ];

  for (const { projectSubdir, managedRoot } of pairs) {
    if (!existsSync(projectSubdir)) continue;
    try {
      for (const entry of readdirSync(projectSubdir, { withFileTypes: true })) {
        const entryPath = join(projectSubdir, entry.name);
        try {
          if (!isManagedSymlink(entryPath, managedRoot)) continue;
          removeSymlinkPath(entryPath);
          removedCount += 1;
        } catch (error) {
          if (!isMissingPathError(error)) {
            handleProjectionFailure(
              `[skill-sync] Failed to remove legacy workspace symlink ${entry.name}`,
              error,
            );
          }
        }
      }
    } catch (error) {
      handleProjectionFailure('[skill-sync] Failed to inspect legacy workspace links', error);
    }
  }

  return { removedCount };
}

const MATERIALIZED_SKILL_MARKER = '.agenteam-materialized-skill';

interface DesiredProjectionEntry {
  folderName: string;
  canonicalName: string;
  /**
   * When set, materialize a lightweight proxy folder in the private projection
   * directory whose `SKILL.md` carries canonical `disable-model-invocation`
   * frontmatter while symlinking sibling assets (scripts/, references/, etc.)
   * to the source folder — never mutating the source SKILL.md on disk.
   */
  materializedSkillContent?: string;
}

function buildCanonicalProjectedSkillContent(
  rawContent: string,
  disableModelInvocation: boolean,
): string {
  // Preserve all third-party custom frontmatter fields (e.g. version, model,
  // display_name, platforms) verbatim by only rewriting top-level
  // disable-model-invocation / disableModelInvocation lines in place.
  const fmMatch = /^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))([\s\S]*)$/.exec(rawContent);
  if (fmMatch) {
    const [, openFence, rawHeader, closeFence, rest] = fmMatch;
    const eol = openFence!.includes('\r\n') ? '\r\n' : '\n';
    const filteredLines = rawHeader!
      .split(/\r?\n/)
      .filter((line) => !/^(?:disable-model-invocation|disableModelInvocation)\s*:/.test(line));
    if (disableModelInvocation) {
      filteredLines.push('disable-model-invocation: true');
    }
    return `${openFence}${filteredLines.join(eol)}${closeFence}${rest}`;
  }

  const parsed = parseFullSkillContent(rawContent);
  const frontmatter = { ...parsed.frontmatter };
  if (disableModelInvocation) {
    frontmatter['disable-model-invocation'] = true;
  } else {
    delete frontmatter['disable-model-invocation'];
  }
  return `${serializeSkillContent(frontmatter, parsed.body)}\n`;
}

function needsMaterializedSkillProjection(entry: {
  content: string;
  frontmatterDisableModelInvocation: boolean;
  disableModelInvocation: boolean;
  disableModelInvocationOverride?: boolean;
}): boolean {
  if (entry.disableModelInvocationOverride !== undefined) {
    if (entry.disableModelInvocation !== entry.frontmatterDisableModelInvocation) {
      return true;
    }
  }
  // If source SKILL.md declared camelCase `disableModelInvocation` without
  // canonical `disable-model-invocation`, materialize canonical kebab-case so
  // Claude Agent SDK / Claude Code CLI enforce it natively.
  if (
    entry.disableModelInvocation
    && !/^\s*disable-model-invocation\s*:/m.test(entry.content)
  ) {
    return true;
  }
  return false;
}

function reconcileMaterializedSkillFolder(options: {
  sourcePath: string;
  targetPath: string;
  materializedSkillContent: string;
  isWin: boolean;
  logTag: string;
}): boolean {
  const { sourcePath, targetPath, materializedSkillContent, isWin, logTag } = options;
  let changed = false;
  const meta = lstatIfPresent(targetPath);
  if (meta?.isSymbolicLink()) {
    removeSymlinkPath(targetPath);
    changed = true;
  }
  ensureDirSync(targetPath);

  const markerPath = join(targetPath, MATERIALIZED_SKILL_MARKER);
  if (!existsSync(markerPath)) {
    writeFileSync(markerPath, '1\n', 'utf8');
    changed = true;
  }

  const skillMdPath = join(targetPath, 'SKILL.md');
  let currentSkillMd: string | null = null;
  try {
    currentSkillMd = readFileSync(skillMdPath, 'utf8');
  } catch {
    currentSkillMd = null;
  }
  if (currentSkillMd !== materializedSkillContent) {
    writeFileSync(skillMdPath, materializedSkillContent, 'utf8');
    changed = true;
  }

  // Symlink sibling assets (scripts/, references/, assets/) from source folder
  // without copying them.
  const desiredSiblings = new Set<string>(['SKILL.md', MATERIALIZED_SKILL_MARKER]);
  try {
    for (const child of readdirSync(sourcePath, { withFileTypes: true })) {
      if (child.name === 'SKILL.md' || child.name === MATERIALIZED_SKILL_MARKER) continue;
      desiredSiblings.add(child.name);
      const srcChild = join(sourcePath, child.name);
      const dstChild = join(targetPath, child.name);
      const dstMeta = lstatIfPresent(dstChild);
      if (dstMeta) {
        if (dstMeta.isSymbolicLink() && symlinkPointsTo(dstChild, srcChild)) continue;
        if (dstMeta.isSymbolicLink()) {
          removeSymlinkPath(dstChild);
          changed = true;
        } else {
          continue;
        }
      }
      try {
        symlinkSync(
          srcChild,
          dstChild,
          isWin && child.isDirectory() ? 'junction' : undefined,
        );
        changed = true;
      } catch (err) {
        handleProjectionFailure(`[${logTag}] Failed to link asset ${child.name}`, err);
      }
    }
    for (const existing of readdirSync(targetPath, { withFileTypes: true })) {
      if (desiredSiblings.has(existing.name)) continue;
      const stalePath = join(targetPath, existing.name);
      const staleMeta = lstatIfPresent(stalePath);
      if (staleMeta?.isSymbolicLink() && isManagedSymlink(stalePath, sourcePath)) {
        removeSymlinkPath(stalePath);
        changed = true;
      }
    }
  } catch (err) {
    handleProjectionFailure(`[${logTag}] Failed to sync materialized skill assets`, err);
  }

  return changed;
}

function reconcileSymlinkDirectory(options: {
  sourceDir: string;
  targetDir: string;
  desiredEntries: DesiredProjectionEntry[];
  isWin: boolean;
  linkType?: 'junction';
  unavailableSkillNames: Set<string>;
  logTag: string;
}): boolean {
  let changed = false;
  const { sourceDir, targetDir, desiredEntries, isWin, linkType, unavailableSkillNames, logTag } = options;
  ensureDirSync(targetDir);
  const desiredSet = new Set(desiredEntries.map((e) => e.folderName));

  for (const entry of desiredEntries) {
    const sourcePath = join(sourceDir, entry.folderName);
    const linkPath = join(targetDir, entry.folderName);
    if (entry.materializedSkillContent !== undefined) {
      try {
        const matChanged = reconcileMaterializedSkillFolder({
          sourcePath,
          targetPath: linkPath,
          materializedSkillContent: entry.materializedSkillContent,
          isWin,
          logTag,
        });
        if (matChanged) changed = true;
      } catch (error) {
        handleProjectionFailure(`[${logTag}] Failed to materialize ${entry.folderName}`, error);
        unavailableSkillNames.add(entry.canonicalName);
      }
      continue;
    }

    try {
      const meta = lstatIfPresent(linkPath);
      if (meta) {
        if (!meta.isSymbolicLink()) {
          if (meta.isDirectory() && existsSync(join(linkPath, MATERIALIZED_SKILL_MARKER))) {
            rmSync(linkPath, { recursive: true, force: true });
            changed = true;
          } else {
            continue;
          }
        } else {
          if (!isManagedSymlink(linkPath, sourceDir)) {
            handleProjectionFailure(`[${logTag}] Foreign symlink blocks ${entry.folderName}`);
            unavailableSkillNames.add(entry.canonicalName);
            continue;
          }
          if (symlinkPointsTo(linkPath, sourcePath)) continue;
          removeSymlinkPath(linkPath);
          changed = true;
        }
      }
    } catch (error) {
      handleProjectionFailure(`[${logTag}] Failed to prepare link ${entry.folderName}`, error);
      unavailableSkillNames.add(entry.canonicalName);
    }

    try {
      symlinkSync(sourcePath, linkPath, isWin && linkType ? linkType : undefined);
      changed = true;
    } catch (err) {
      if (!symlinkPointsTo(linkPath, sourcePath)) {
        handleProjectionFailure(`[${logTag}] Failed to create link ${entry.folderName}`, err);
        unavailableSkillNames.add(entry.canonicalName);
      }
    }
  }

  try {
    for (const entry of readdirSync(targetDir, { withFileTypes: true })) {
      const linkPath = join(targetDir, entry.name);
      try {
        const meta = lstatSync(linkPath);
        if (meta.isSymbolicLink()) {
          if (!isManagedSymlink(linkPath, sourceDir)) continue;
          if (!desiredSet.has(entry.name)) {
            removeSymlinkPath(linkPath);
            changed = true;
          }
        } else if (
          meta.isDirectory()
          && existsSync(join(linkPath, MATERIALIZED_SKILL_MARKER))
          && !desiredSet.has(entry.name)
        ) {
          rmSync(linkPath, { recursive: true, force: true });
          changed = true;
        }
      } catch (error) {
        if (!isMissingPathError(error)) {
          handleProjectionFailure(`[${logTag}] Failed to clean stale link ${entry.name}`, error);
        }
      }
    }
  } catch (error) {
    handleProjectionFailure(`[${logTag}] Failed to inspect projection directory`, error);
  }

  return changed;
}

/**
 * Projects active global skills, commands, and optional MCP config into an
 * application-private runtime directory:
 *   `~/.agenteam/run/runtime-projections/<agentId>/`
 *
 * Consumed uniformly by Builtin Claude SDK, Official `agy` ACP, Codex, and
 * Claude Code CLI without writing any symlinks into user business repositories.
 */
export function syncPrivateRuntimeProjection(
  agentOrWorkspaceKey: string,
  options: ProjectUserConfigSyncOptions = {},
): ProjectUserConfigSyncResult {
  const agenteamDir = getAgenTeamUserDir();
  const isWin = process.platform === 'win32';
  const unavailableSkillNames = new Set<string>();
  let changed = false;

  const userSkillsDir = join(agenteamDir, 'skills');
  const userCommandsDir = join(agenteamDir, 'commands');
  const projectionDir = getPrivateRuntimeProjectionDir(agentOrWorkspaceKey, agenteamDir);
  const claudeBundleDir = join(projectionDir, 'claude-bundle');
  const pluginManifestDir = join(claudeBundleDir, '.claude-plugin');
  const skillsDir = join(claudeBundleDir, 'skills');
  const commandsDir = join(claudeBundleDir, 'commands');
  const claudeProjectDir = join(projectionDir, 'claude-project');
  const claudeProjectSkillsDir = join(claudeProjectDir, '.claude', 'skills');
  const claudeProjectCommandsDir = join(claudeProjectDir, '.claude', 'commands');

  ensureDirSync(pluginManifestDir);
  ensureDirSync(claudeProjectDir);
  const manifestPath = join(pluginManifestDir, 'plugin.json');
  const expectedManifest = `${JSON.stringify(
    {
      name: 'agenteam-runtime-projection',
      version: '1.0.0',
      description: 'AgenTeam private runtime capability projection bundle',
      skills: './skills',
      commands: './commands',
    },
    null,
    2,
  )}\n`;
  if (!existsSync(manifestPath)) {
    writeFileSync(manifestPath, expectedManifest, 'utf8');
    changed = true;
  }

  const cliToolRegistryEnabled = options.cliToolRegistryEnabled ?? isCliToolRegistryEnabled(loadAdminConfig());
  const globalSkillInventory = options.globalSkillInventory
    ?? createGlobalSkillInventorySnapshot({ rootPath: userSkillsDir, cliToolRegistryEnabled });
  if (!workspacePathsEqual(globalSkillInventory.rootPath, userSkillsDir)) {
    throw new Error('Global Skill inventory does not belong to the configured Skill root');
  }

  const admittedGlobalSkillFolders = options.capabilitySnapshot
    ? new Set(
        options.capabilitySnapshot.candidates
          .filter((candidate) => candidate.kind === 'skill' && candidate.source === 'global')
          .map((candidate) => candidate.sourceLocalId),
      )
    : null;
  const projectableGlobalSkills = globalSkillInventory.projectableEntries.filter((entry) => (
    !admittedGlobalSkillFolders || admittedGlobalSkillFolders.has(entry.folderName)
  ));

  if (existsSync(userSkillsDir) || existsSync(skillsDir) || existsSync(claudeProjectSkillsDir)) {
    const desiredSkillEntries: DesiredProjectionEntry[] = projectableGlobalSkills.map((e) => ({
      folderName: e.folderName,
      canonicalName: e.name,
      ...(needsMaterializedSkillProjection(e)
        ? {
            materializedSkillContent: buildCanonicalProjectedSkillContent(
              e.content,
              e.disableModelInvocation,
            ),
          }
        : {}),
    }));
    const skillsChanged = reconcileSymlinkDirectory({
      sourceDir: userSkillsDir,
      targetDir: skillsDir,
      desiredEntries: desiredSkillEntries,
      isWin,
      linkType: 'junction',
      unavailableSkillNames,
      logTag: 'private-skill-projection',
    });
    const claudeProjectSkillsChanged = reconcileSymlinkDirectory({
      sourceDir: userSkillsDir,
      targetDir: claudeProjectSkillsDir,
      desiredEntries: desiredSkillEntries,
      isWin,
      linkType: 'junction',
      unavailableSkillNames,
      logTag: 'private-claude-project-skill-projection',
    });
    if (skillsChanged || claudeProjectSkillsChanged) changed = true;
  }

  if (existsSync(userCommandsDir) || existsSync(commandsDir) || existsSync(claudeProjectCommandsDir)) {
    const commandEntries: Array<{ folderName: string; canonicalName: string }> = [];
    if (existsSync(userCommandsDir)) {
      try {
        for (const entry of readdirSync(userCommandsDir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name.startsWith('.')) continue;
          commandEntries.push({ folderName: entry.name, canonicalName: entry.name });
        }
      } catch (error) {
        handleProjectionFailure('[private-command-projection] Failed to scan user commands', error);
      }
    }
    const commandsChanged = reconcileSymlinkDirectory({
      sourceDir: userCommandsDir,
      targetDir: commandsDir,
      desiredEntries: commandEntries,
      isWin,
      unavailableSkillNames,
      logTag: 'private-command-projection',
    });
    const claudeProjectCommandsChanged = reconcileSymlinkDirectory({
      sourceDir: userCommandsDir,
      targetDir: claudeProjectCommandsDir,
      desiredEntries: commandEntries,
      isWin,
      unavailableSkillNames,
      logTag: 'private-claude-project-command-projection',
    });
    if (commandsChanged || claudeProjectCommandsChanged) changed = true;
  }

  let mcpConfigPath: string | undefined;
  if (options.mcpServers && options.mcpServers.length > 0) {
    mcpConfigPath = join(projectionDir, 'mcp.json');
    const mcpServersRecord: Record<string, unknown> = {};
    for (const server of options.mcpServers) {
      if (server.type === 'stdio' && server.command) {
        mcpServersRecord[server.id] = {
          command: server.command,
          ...(server.args ? { args: server.args } : {}),
          ...(server.env ? { env: server.env } : {}),
        };
      } else if ((server.type === 'http' || server.type === 'sse') && server.url) {
        mcpServersRecord[server.id] = {
          type: server.type,
          url: server.url,
          ...(server.headers ? { headers: server.headers } : {}),
        };
      }
    }
    const desiredContent = `${JSON.stringify({ mcpServers: mcpServersRecord }, null, 2)}\n`;
    // Only touch mcp.json when the projected bytes actually change. An
    // unconditional write marks the projection as "changed", which makes the
    // caller schedule a deferred Session restart and kills a reusable
    // pre-warmed subprocess for an identical file.
    let currentContent: string | null = null;
    try {
      currentContent = readFileSync(mcpConfigPath, 'utf8');
    } catch {
      currentContent = null;
    }
    if (currentContent !== desiredContent) {
      writeFileSync(mcpConfigPath, desiredContent, 'utf8');
      changed = true;
    }
  }

  return {
    changed,
    unavailableSkillNames: [...unavailableSkillNames].sort(),
    projectionDir,
    claudeBundleDir,
    claudeProjectDir,
    skillsDir,
    commandsDir,
    ...(mcpConfigPath ? { mcpConfigPath } : {}),
  };
}

export function trySyncProjectUserConfigFiles(
  projectDir: string,
  options: ProjectUserConfigSyncOptions = {},
  logPrefix = 'project-user-config-sync',
): ProjectUserConfigSyncResult {
  try {
    return syncProjectUserConfigFiles(projectDir, options);
  } catch (err) {
    console.warn(
      `[${logPrefix}] project user config sync failed; continuing without refreshed projection:`,
      err instanceof Error ? err.message : String(err),
    );
    return {
      changed: false,
      unavailableSkillNames: [...new Set(
        options.capabilitySnapshot?.enabledSkills.map((skill) => skill.canonicalName)
        ?? options.globalSkillInventory?.projectableEntries.map((skill) => skill.name)
        ?? [],
      )].sort(),
    };
  }
}

/**
 * Reconciles global skills and commands for a workspace.
 *
 * By default (`workspaceProjectionMode: 'private-only'`, ISS-003 PR-2):
 * - Cleans any legacy AgenTeam-managed symlinks/junctions out of `<projectDir>/.claude/skills`
 *   and `<projectDir>/.claude/commands` without touching real project files.
 * - Projects active global skills & commands into `~/.agenteam/run/runtime-projections/<agentId>/`
 *   so all 4 runtimes consume a unified private bundle with zero workspace pollution.
 */
export function syncProjectUserConfigFiles(
  projectDir: string,
  options: ProjectUserConfigSyncOptions = {},
): ProjectUserConfigSyncResult {
  const mode = options.workspaceProjectionMode ?? 'private-only';
  if (mode === 'private-only') {
    const agenteamDir = getAgenTeamUserDir();
    const { removedCount } = cleanupLegacyWorkspaceSkillJunctions(projectDir, agenteamDir);
    const key = deriveWorkspaceProjectionKey(projectDir, options.agentId);
    const projection = syncPrivateRuntimeProjection(key, options);
    const changed = projection.changed || removedCount > 0;
    if (changed) console.info('[project-user-config-sync] reconcile=changed mode=private-only');
    return {
      ...projection,
      changed,
    };
  }

  // Legacy workspace-symlink fallback (retained only for explicit opt-in callers)
  const agenteamDir = getAgenTeamUserDir();
  const isWin = process.platform === 'win32';
  let changed = false;
  const unavailableSkillNames = new Set<string>();

  const userSkillsDir = join(agenteamDir, 'skills');
  const projectSkillsDir = join(projectDir, '.claude', 'skills');
  const cliToolRegistryEnabled = options.cliToolRegistryEnabled ?? isCliToolRegistryEnabled(loadAdminConfig());
  const globalSkillInventory = options.globalSkillInventory
    ?? createGlobalSkillInventorySnapshot({ rootPath: userSkillsDir, cliToolRegistryEnabled });
  if (!workspacePathsEqual(globalSkillInventory.rootPath, userSkillsDir)) {
    throw new Error('Global Skill inventory does not belong to the configured Skill root');
  }
  const admittedGlobalSkillFolders = options.capabilitySnapshot
    ? new Set(
        options.capabilitySnapshot.candidates
          .filter((candidate) => candidate.kind === 'skill' && candidate.source === 'global')
          .map((candidate) => candidate.sourceLocalId),
      )
    : null;
  const projectableGlobalSkills = globalSkillInventory.projectableEntries.filter((entry) => (
    !admittedGlobalSkillFolders || admittedGlobalSkillFolders.has(entry.folderName)
  ));

  if (existsSync(userSkillsDir) || existsSync(projectSkillsDir)) {
    const skillsChanged = reconcileSymlinkDirectory({
      sourceDir: userSkillsDir,
      targetDir: projectSkillsDir,
      desiredEntries: projectableGlobalSkills.map((e) => ({
        folderName: e.folderName,
        canonicalName: e.name,
      })),
      isWin,
      linkType: 'junction',
      unavailableSkillNames,
      logTag: 'skill-sync',
    });
    if (skillsChanged) changed = true;
  }

  const userCommandsDir = join(agenteamDir, 'commands');
  const projectCommandsDir = join(projectDir, '.claude', 'commands');
  if (existsSync(userCommandsDir)) {
    const commandEntries: Array<{ folderName: string; canonicalName: string }> = [];
    try {
      for (const entry of readdirSync(userCommandsDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name.startsWith('.')) continue;
        commandEntries.push({ folderName: entry.name, canonicalName: entry.name });
      }
    } catch (error) {
      handleProjectionFailure('[command-sync] Failed to scan user commands', error);
    }
    const commandsChanged = reconcileSymlinkDirectory({
      sourceDir: userCommandsDir,
      targetDir: projectCommandsDir,
      desiredEntries: commandEntries,
      isWin,
      unavailableSkillNames,
      logTag: 'command-sync',
    });
    if (commandsChanged) changed = true;
  }

  if (changed) console.info('[project-user-config-sync] reconcile=changed mode=legacy');
  return { changed, unavailableSkillNames: [...unavailableSkillNames].sort() };
}
