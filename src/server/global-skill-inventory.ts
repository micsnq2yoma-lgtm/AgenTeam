import { hubMembership, skillOwner } from './plugins/hub-membership';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  type Dirent,
  type Stats,
} from 'node:fs';
import { join, resolve } from 'node:path';

import {
  classifySkillIntegrity,
  collisionDirectoryBase,
  RESERVED_SKILL_ENTRY_RE,
  skillIntegrityIdentityEquals,
  type SkillIntegrityIssue,
} from '../shared/skillIntegrity';
import { parseFullSkillContent, parseSkillFrontmatter } from '../shared/slashCommands';
import { isRequiredSystemSkill, REQUIRED_SYSTEM_SKILLS } from '../shared/systemSkills';
import { parseSkillPlatformsFromContent, type PluginPlatform } from '../shared/unifiedPlugin';
import { isCliToolRegistryEnabled, loadConfig } from './utils/admin-config';
import { readTextFileCached } from './utils/fs-content-cache';
import { elapsedMs, emitPerfTrace, nowMs } from './utils/perf-trace';
import { resolveAgenteamDataPath } from './utils/data-root';

const MAX_SKILL_FILE_BYTES = 1024 * 1024;
const MAX_CACHED_INVENTORY_ROOTS = 16;

interface CachedSlotFingerprint {
  folderName: string;
  folderStatId: string;
  skillStatId: string;
}

interface CachedGlobalSkillInventory {
  snapshot: GlobalSkillInventorySnapshot;
  rootStatId: string;
  rootEntryNamesKey: string;
  skillsConfigStatId: string | null;
  disabledKey: string;
  cliToolRegistryEnabled: boolean;
  slotFingerprints: readonly CachedSlotFingerprint[];
}

const cachedInventorySnapshots = new Map<string, CachedGlobalSkillInventory>();

export function invalidateGlobalSkillInventoryCache(rootPath?: string): void {
  if (!rootPath) {
    cachedInventorySnapshots.clear();
    return;
  }
  cachedInventorySnapshots.delete(pathKey(resolve(rootPath)));
}

function formatDisabledSkillKey(names: ReadonlySet<string>): string {
  if (names.size === 0) return '';
  return [...names].sort((a, b) => a.localeCompare(b)).join('\u0000');
}

function tryReuseCachedInventory(params: {
  rootPath: string;
  rootStatId: string;
  rootEntryNamesKey: string;
  skillsConfigStatId: string | null;
  disabledKey: string;
  cliToolRegistryEnabled: boolean;
}): GlobalSkillInventorySnapshot | null {
  const cacheKey = pathKey(params.rootPath);
  const cached = cachedInventorySnapshots.get(cacheKey);
  if (!cached) return null;
  if (
    cached.rootStatId !== params.rootStatId
    || cached.rootEntryNamesKey !== params.rootEntryNamesKey
    || cached.skillsConfigStatId !== params.skillsConfigStatId
    || cached.disabledKey !== params.disabledKey
    || cached.cliToolRegistryEnabled !== params.cliToolRegistryEnabled
  ) {
    return null;
  }
  for (const slot of cached.slotFingerprints) {
    const folderPath = join(params.rootPath, slot.folderName);
    const skillPath = join(folderPath, 'SKILL.md');
    if (
      statIdentity(lstatIfPresent(folderPath)) !== slot.folderStatId
      || statIdentity(lstatIfPresent(skillPath)) !== slot.skillStatId
    ) {
      return null;
    }
  }
  return cached.snapshot;
}

function storeCachedInventory(rootPath: string, entry: CachedGlobalSkillInventory): void {
  const cacheKey = pathKey(rootPath);
  cachedInventorySnapshots.delete(cacheKey);
  cachedInventorySnapshots.set(cacheKey, entry);
  while (cachedInventorySnapshots.size > MAX_CACHED_INVENTORY_ROOTS) {
    const oldest = cachedInventorySnapshots.keys().next().value;
    if (oldest === undefined) break;
    cachedInventorySnapshots.delete(oldest);
  }
}

export interface GlobalSkillInventoryEntry {
  folderName: string;
  skillPath: string;
  content: string;
  /** Normalized content hash reused by capability admission (no re-hash). */
  contentSha256: string;
  name: string;
  description: string;
  author?: string;
  platforms?: PluginPlatform[];
  required: boolean;
  enabledForProjection: boolean;
  /** Value declared directly in SKILL.md frontmatter (`false` when absent). */
  frontmatterDisableModelInvocation: boolean;
  /** Effective value after applying user override from `skills-config.json`. */
  disableModelInvocation: boolean;
  /** Explicit user override stored in `skills-config.json`, when present. */
  disableModelInvocationOverride?: boolean;
}

export interface GlobalSkillInventorySnapshot {
  rootPath: string;
  complete: true;
  entries: readonly GlobalSkillInventoryEntry[];
  projectableEntries: readonly GlobalSkillInventoryEntry[];
  integrityIssues: readonly SkillIntegrityIssue[];
  integrityRevision: string;
}

export interface GlobalSkillInventoryOptions {
  rootPath?: string;
  disabledSkillNames?: ReadonlySet<string>;
  cliToolRegistryEnabled?: boolean;
  /** Deterministic filesystem-race injection; never set by production callers. */
  testHooks?: {
    afterRootEnumeration?: () => void;
    beforeSlotRecheck?: (folderName: string) => void;
  };
}

function defaultSkillsRoot(): string {
  return resolve(resolveAgenteamDataPath('skills'));
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, stableValue(entry)]),
  );
}

function stableStringify(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

function statIdentity(stat: Stats | null): string {
  if (!stat) return 'missing';
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs].join(':');
}

function lstatIfPresent(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLocaleLowerCase('en-US') : path;
}

export function readDisabledGlobalSkillNames(rootPath = defaultSkillsRoot()): Set<string> {
  const configPath = join(rootPath, '..', 'skills-config.json');
  if (!existsSync(configPath)) return new Set();
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as { disabled?: unknown };
    if (parsed.disabled === undefined) return new Set();
    if (!Array.isArray(parsed.disabled) || parsed.disabled.some(entry => typeof entry !== 'string')) {
      console.warn('[skill-integrity] Ignoring malformed skills-config.json disabled list');
      return new Set();
    }
    return new Set(parsed.disabled.filter((name): name is string => (
      typeof name === 'string' && !isRequiredSystemSkill(name)
    )));
  } catch (error) {
    console.warn(
      '[skill-integrity] Ignoring unreadable skills-config.json:',
      error instanceof Error ? error.message : String(error),
    );
    return new Set();
  }
}

export function readSkillDisableModelInvocationOverrides(
  rootPath = defaultSkillsRoot(),
): Map<string, boolean> {
  const configPath = join(rootPath, '..', 'skills-config.json');
  if (!existsSync(configPath)) return new Map();
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as {
      disableModelInvocation?: unknown;
    };
    if (parsed.disableModelInvocation === undefined) return new Map();
    if (
      !parsed.disableModelInvocation
      || typeof parsed.disableModelInvocation !== 'object'
      || Array.isArray(parsed.disableModelInvocation)
    ) {
      console.warn('[skill-integrity] Ignoring malformed skills-config.json disableModelInvocation map');
      return new Map();
    }
    const overrides = new Map<string, boolean>();
    for (const [key, value] of Object.entries(parsed.disableModelInvocation as Record<string, unknown>)) {
      const trimmed = key.trim();
      if (trimmed && typeof value === 'boolean') {
        overrides.set(trimmed, value);
      }
    }
    return overrides;
  } catch (error) {
    console.warn(
      '[skill-integrity] Ignoring unreadable skills-config.json disableModelInvocation map:',
      error instanceof Error ? error.message : String(error),
    );
    return new Map();
  }
}

function makeIssue(input: {
  reason: SkillIntegrityIssue['reason'];
  severity: SkillIntegrityIssue['severity'];
  folderName: string;
  canonicalPresent: boolean;
  revealPath: string;
  required: boolean;
}): SkillIntegrityIssue {
  return Object.freeze(input);
}

/**
 * Build one complete, immutable view of the global Skill root. Callers pass
 * this same snapshot to capability resolution and workspace projection inside
 * a single admission boundary. Across turns, a bounded fingerprint-validated
 * snapshot avoids re-reading and re-parsing unchanged `SKILL.md` files; any
 * directory, `SKILL.md`, `skills-config.json`, or option change invalidates it.
 */
export function createGlobalSkillInventorySnapshot(
  options: GlobalSkillInventoryOptions = {},
): GlobalSkillInventorySnapshot {
  const scanStart = nowMs();
  const rootPath = resolve(options.rootPath ?? defaultSkillsRoot());
  const useCache = !options.testHooks;
  const skillsConfigPath = join(rootPath, '..', 'skills-config.json');
  const skillsConfigStatId = options.disabledSkillNames === undefined
    ? statIdentity(lstatIfPresent(skillsConfigPath))
    : null;
  const cliToolRegistryEnabled = options.cliToolRegistryEnabled
    ?? isCliToolRegistryEnabled(loadConfig());

  let rootEntries: Dirent[] = [];
  const rootBefore = lstatIfPresent(rootPath);
  const rootStatId = statIdentity(rootBefore);
  if (rootBefore) {
    if (!rootBefore.isDirectory() || rootBefore.isSymbolicLink()) {
      console.warn(`[skill-integrity] Ignoring unreadable global Skill root: ${rootPath}`);
    } else {
      try {
        rootEntries = readdirSync(rootPath, { withFileTypes: true });
        options.testHooks?.afterRootEnumeration?.();
      } catch (error) {
        console.warn(
          '[skill-integrity] Ignoring unreadable global Skill root:',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  const sortedEntries = rootEntries
    .filter(entry => !entry.name.startsWith('.'))
    .sort((left, right) => left.name.localeCompare(right.name));
  const membership = hubMembership(join(rootPath, '..'));
  const rootEntryNamesKey = membership.key + sortedEntries.map(entry => entry.name).join('\u0000');

  // If caller passed explicit disabledSkillNames, key directly on them;
  // otherwise validate against skills-config.json stat before parsing JSON.
  if (useCache) {
    const explicitDisabledKey = options.disabledSkillNames
      ? formatDisabledSkillKey(options.disabledSkillNames)
      : cachedInventorySnapshots.get(pathKey(rootPath))?.disabledKey ?? '';
    const reusable = tryReuseCachedInventory({
      rootPath,
      rootStatId,
      rootEntryNamesKey,
      skillsConfigStatId,
      disabledKey: explicitDisabledKey,
      cliToolRegistryEnabled,
    });
    if (reusable) {
      emitPerfTrace({
        trace: 'turn',
        phase: 'global_skill_inventory_scan',
        durationMs: elapsedMs(scanStart),
        count: reusable.entries.length,
        status: 'ok',
        detail: {
          issues: reusable.integrityIssues.length,
          projectable: reusable.projectableEntries.length,
          cacheHit: true,
        },
      });
      return reusable;
    }
  }

  const disabledSkillNames = options.disabledSkillNames ?? readDisabledGlobalSkillNames(rootPath);
  const disableModelInvocationOverrides = readSkillDisableModelInvocationOverrides(rootPath);
  const disabledKey = formatDisabledSkillKey(disabledSkillNames);
  const slotMetadata = new Map<string, Stats>();
  const slotFingerprints: CachedSlotFingerprint[] = [];
  const observedNames = new Set<string>();
  for (const rootEntry of sortedEntries) {
    const metadata = lstatIfPresent(join(rootPath, rootEntry.name));
    if (!metadata || (!metadata.isDirectory() && !metadata.isSymbolicLink())) continue;
    slotMetadata.set(rootEntry.name, metadata);
    observedNames.add(pathKey(rootEntry.name));
  }
  const entries: GlobalSkillInventoryEntry[] = [];
  const integrityIssues: SkillIntegrityIssue[] = [];

  for (const rootEntry of sortedEntries) {
    const folderName = rootEntry.name;
    const folderPath = join(rootPath, folderName);
    const folderBefore = slotMetadata.get(folderName) ?? null;
    if (!folderBefore) continue;

    const skillPath = join(folderPath, 'SKILL.md');
    const canonicalBefore = lstatIfPresent(skillPath);
    slotFingerprints.push({
      folderName,
      folderStatId: statIdentity(folderBefore),
      skillStatId: statIdentity(canonicalBefore),
    });
    const canonicalPresent = !!canonicalBefore?.isFile();
    let canonicalReadable = false;
    let content = '';
    let contentHash = '';
    if (
      canonicalPresent
      && !canonicalBefore?.isSymbolicLink()
      && (canonicalBefore?.size ?? Number.POSITIVE_INFINITY) <= MAX_SKILL_FILE_BYTES
    ) {
      try {
        const cached = readTextFileCached(skillPath);
        content = cached.content;
        contentHash = cached.sha256;
        canonicalReadable = true;
      } catch {
        canonicalReadable = false;
      }
    }

    if (!membership.resolve(folderName, skillOwner(content)).allowed) continue;

    let reservedEntrySiblingPresent = false;
    let childScanStable = true;
    if (folderBefore?.isDirectory() && !folderBefore.isSymbolicLink()) {
      try {
        reservedEntrySiblingPresent = readdirSync(folderPath, { withFileTypes: true })
          .some(entry => RESERVED_SKILL_ENTRY_RE.test(entry.name));
      } catch {
        childScanStable = false;
      }
    }

    const parsed = canonicalReadable ? parseFullSkillContent(content) : null;
    const declaredName = canonicalReadable
      ? parseSkillFrontmatter(content).name?.trim() || undefined
      : undefined;
    const collisionBase = collisionDirectoryBase(folderName);
    const unsuffixedSiblingPresent = collisionBase
      ? observedNames.has(pathKey(collisionBase))
      : false;
    options.testHooks?.beforeSlotRecheck?.(folderName);
    const folderAfter = lstatIfPresent(folderPath);
    const canonicalAfter = lstatIfPresent(skillPath);
    const stable = childScanStable
      && statIdentity(folderBefore) === statIdentity(folderAfter)
      && statIdentity(canonicalBefore) === statIdentity(canonicalAfter);
    const trustedSource = !!folderBefore?.isDirectory()
      && !folderBefore.isSymbolicLink()
      && !canonicalBefore?.isSymbolicLink();
    let classification = classifySkillIntegrity({
      folderName,
      declaredName,
      identityCaseInsensitive: process.platform === 'win32',
      canonicalPresent,
      canonicalReadable,
      trustedSource,
      unsuffixedSiblingPresent,
      reservedEntrySiblingPresent,
      stable,
    });

    // Required identities are bound to their official top-level slot. An
    // optional folder may not impersonate one, and an official slot may not
    // silently declare a different identity.
    if (
      classification.disposition !== 'blocked'
      && ((declaredName
        && isRequiredSystemSkill(declaredName)
        && !skillIntegrityIdentityEquals(declaredName, folderName, process.platform === 'win32'))
        || (isRequiredSystemSkill(folderName)
          && declaredName
          && !skillIntegrityIdentityEquals(declaredName, folderName, process.platform === 'win32')))
    ) {
      classification = { disposition: 'blocked', reasons: ['untrusted_global_source'] };
    }

    const required = isRequiredSystemSkill(folderName)
      || (!!declaredName && isRequiredSystemSkill(declaredName));
    for (const reason of classification.reasons) {
      integrityIssues.push(makeIssue({
        reason,
        severity: classification.disposition === 'blocked' ? 'blocked' : 'warning',
        folderName,
        canonicalPresent,
        revealPath: folderPath,
        required,
      }));
    }
    if (classification.disposition === 'blocked' || !parsed) continue;

    const name = parsed.frontmatter.name?.trim() || folderName;
    const platforms = parseSkillPlatformsFromContent(content);
    const frontmatterDisableModelInvocation = parsed.frontmatter['disable-model-invocation'] === true;
    const overrideValue =
      disableModelInvocationOverrides.get(folderName)
      ?? disableModelInvocationOverrides.get(name);
    const disableModelInvocation =
      overrideValue !== undefined ? overrideValue : frontmatterDisableModelInvocation;
    entries.push(Object.freeze({
      folderName,
      skillPath,
      content,
      contentSha256: contentHash,
      name,
      description: parsed.frontmatter.description?.trim() || '',
      ...(parsed.frontmatter.author ? { author: parsed.frontmatter.author } : {}),
      ...(platforms ? { platforms } : {}),
      required: isRequiredSystemSkill(folderName),
      enabledForProjection: (
        (isRequiredSystemSkill(folderName) || !disabledSkillNames.has(folderName))
        && (cliToolRegistryEnabled || folderName !== 'tool-creator')
      ),
      frontmatterDisableModelInvocation,
      disableModelInvocation,
      ...(overrideValue !== undefined ? { disableModelInvocationOverride: overrideValue } : {}),
    }));
  }

  for (const requiredName of REQUIRED_SYSTEM_SKILLS) {
    if (observedNames.has(pathKey(requiredName))) continue;
    integrityIssues.push(makeIssue({
      reason: 'missing_required_skill',
      severity: 'blocked',
      folderName: requiredName,
      canonicalPresent: false,
      revealPath: rootPath,
      required: true,
    }));
  }

  integrityIssues.sort((left, right) => (
    left.folderName.localeCompare(right.folderName) || left.reason.localeCompare(right.reason)
  ));
  entries.sort((left, right) => left.folderName.localeCompare(right.folderName));
  const rootAfter = lstatIfPresent(rootPath);
  const rootStable = statIdentity(rootBefore) === statIdentity(rootAfter);
  if (!rootStable) {
    console.warn('[skill-integrity] Global Skill root changed during inventory scan; next admission will rescan');
  }
  const projectableEntries = entries.filter(entry => entry.enabledForProjection);
  const integrityRevision = createHash('sha256')
    .update(stableStringify({
      issues: integrityIssues,
      projection: projectableEntries.map(entry => ({
        folderName: entry.folderName,
        skillPath: entry.skillPath,
      })),
    }))
    .digest('hex');
  for (const issue of integrityIssues) {
    const summary = `[skill-integrity] disposition=${issue.severity} reason=${issue.reason} folder=${issue.folderName} revision=${integrityRevision.slice(0, 12)}`;
    if (issue.severity === 'blocked') console.warn(summary);
    else console.info(summary);
  }
  const snapshot: GlobalSkillInventorySnapshot = Object.freeze({
    rootPath,
    complete: true as const,
    entries: Object.freeze(entries),
    projectableEntries: Object.freeze(projectableEntries),
    integrityIssues: Object.freeze(integrityIssues),
    integrityRevision,
  });
  if (useCache && rootStable) {
    storeCachedInventory(rootPath, {
      snapshot,
      rootStatId,
      rootEntryNamesKey,
      skillsConfigStatId,
      disabledKey,
      cliToolRegistryEnabled,
      slotFingerprints,
    });
  }
  emitPerfTrace({
    trace: 'turn',
    phase: 'global_skill_inventory_scan',
    durationMs: elapsedMs(scanStart),
    count: entries.length,
    status: 'ok',
    detail: {
      issues: integrityIssues.length,
      projectable: projectableEntries.length,
      cacheHit: false,
    },
  });
  return snapshot;
}
