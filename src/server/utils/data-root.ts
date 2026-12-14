/**
 * Single source of truth for the Node Sidecar's AgenTeam application data root
 * (`~/.agenteam` by default, or the isolated sandbox directory under
 * `--qa-sandbox` / `AGENTEAM_DATA_DIR`).
 *
 * Security & isolation invariants (ISS-022 Q-03 / R-08):
 * 1. Always evaluated lazily at call time — never bound at module import time.
 * 2. Precedence: `AGENTEAM_DATA_DIR` > `AGENTEAM_CONFIG_DIR` > `AGENTEAM_HOME`.
 *    If multiple env vars are set to DIFFERENT directories, fail closed with an
 *    explicit configuration conflict error instead of silently guessing.
 * 3. When `AGENTEAM_QA_SANDBOX === '1'`, `AGENTEAM_DATA_DIR` MUST be set to a
 *    non-empty absolute path that neither equals nor overlaps the real user
 *    `~/.agenteam` directory (case-insensitive on Windows).
 * 4. `assertNotRealUserDataDir(targetPath)` guards writes in QA sandbox mode so
 *    no code path can ever touch the real user's `~/.agenteam` directory.
 */

import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'os';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';

/**
 * Raised when AgenTeam data-root environment configuration is conflicting or
 * violates QA sandbox isolation invariants. Callers MUST NOT swallow this error.
 */
export class DataRootConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DataRootConfigError';
  }
}

const DATA_ROOT_ENV_KEYS = [
  'AGENTEAM_DATA_DIR',
  'AGENTEAM_CONFIG_DIR',
  'AGENTEAM_HOME',
] as const;

type DataRootEnvKey = (typeof DATA_ROOT_ENV_KEYS)[number];

function stripTrailingSeparators(pathValue: string): string {
  const normalized = normalize(pathValue);
  // Preserve filesystem roots like `/` or `C:\`.
  if (normalized.length <= 1) return normalized;
  if (/^[A-Za-z]:[\\/]?$/.test(normalized)) {
    return `${normalized[0]}:${sep}`;
  }
  return normalized.replace(/[\\/]+$/, '');
}

function normalizeComparablePath(pathValue: string): string {
  const cleaned = stripTrailingSeparators(resolve(pathValue));
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

function tryRealpath(pathValue: string): string | null {
  try {
    return typeof realpathSync.native === 'function'
      ? realpathSync.native(pathValue)
      : realpathSync(pathValue);
  } catch {
    return null;
  }
}

/**
 * Resolve symlinks/junctions on the nearest existing ancestor of `pathValue`
 * and re-append any non-existent trailing path segments. Prevents bypassing
 * realpath checks with `<symlink-to-real-data-dir>/nonexistent-child`.
 */
function canonicalizeExistingPrefix(pathValue: string): string | null {
  const resolved = resolve(pathValue);
  const suffix: string[] = [];
  let cursor = resolved;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) return null;
    suffix.unshift(basename(cursor));
    cursor = parent;
  }
  const realPrefix = tryRealpath(cursor);
  if (!realPrefix) return null;
  return suffix.length > 0 ? resolve(realPrefix, ...suffix) : realPrefix;
}

function comparableCandidates(pathValue: string): string[] {
  const resolved = resolve(pathValue);
  const candidates = new Set<string>([normalizeComparablePath(resolved)]);
  const real = tryRealpath(resolved) ?? canonicalizeExistingPrefix(resolved);
  if (real) {
    candidates.add(normalizeComparablePath(real));
  }
  return [...candidates];
}

function isEqualOrDescendantComparable(candidate: string, ancestor: string): boolean {
  if (candidate === ancestor) return true;
  const prefix = ancestor.endsWith(sep) ? ancestor : `${ancestor}${sep}`;
  return candidate.startsWith(prefix);
}

/**
 * Returns true if `candidatePath` equals or lies inside `rootPath` (checking
 * both lexical and realpath forms, case-insensitive on Windows).
 */
export function isPathEqualOrInside(candidatePath: string, rootPath: string): boolean {
  const candidates = comparableCandidates(candidatePath);
  const roots = comparableCandidates(rootPath);
  for (const candidate of candidates) {
    for (const root of roots) {
      if (isEqualOrDescendantComparable(candidate, root)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Returns the OS user's real `~/.agenteam` path, evaluated lazily.
 * Prefer `resolveAgenteamDataDir()` for all app data reads/writes; this helper
 * exists specifically for sandbox boundary checks and security blacklists.
 */
export function getRealUserAgenteamDataDir(): string {
  const home = homedir();
  if (!home) {
    throw new Error('Cannot determine user home directory for AgenTeam data root');
  }
  return resolve(home, '.agenteam');
}

/** Whether the current process is running inside an isolated QA sandbox. */
export function isQaSandboxMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AGENTEAM_QA_SANDBOX?.trim() === '1';
}

function validateSandboxRoot(resolvedDir: string, rawDataDir: string | undefined): void {
  const trimmed = rawDataDir?.trim() ?? '';
  if (!trimmed) {
    throw new DataRootConfigError(
      'QA sandbox mode (AGENTEAM_QA_SANDBOX=1) requires AGENTEAM_DATA_DIR to be set to an absolute path',
    );
  }
  if (!isAbsolute(trimmed)) {
    throw new DataRootConfigError(
      `QA sandbox mode requires an absolute AGENTEAM_DATA_DIR path, got: ${JSON.stringify(trimmed)}`,
    );
  }
  const realUserDataDir = getRealUserAgenteamDataDir();
  if (
    isPathEqualOrInside(resolvedDir, realUserDataDir) ||
    isPathEqualOrInside(realUserDataDir, resolvedDir)
  ) {
    throw new DataRootConfigError(
      `QA sandbox AGENTEAM_DATA_DIR (${resolvedDir}) must not overlap real user data directory (${realUserDataDir})`,
    );
  }
}

/**
 * Resolve the active AgenTeam application data root lazily.
 *
 * Precedence: `AGENTEAM_DATA_DIR` > `AGENTEAM_CONFIG_DIR` > `AGENTEAM_HOME`.
 * Throws (Fail-Closed) if multiple env vars are set to conflicting directories
 * or if `AGENTEAM_QA_SANDBOX=1` violates sandbox isolation invariants.
 */
export function resolveAgenteamDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured: Array<{ key: DataRootEnvKey; raw: string; resolved: string; comparable: string }> = [];
  for (const key of DATA_ROOT_ENV_KEYS) {
    const raw = env[key]?.trim();
    if (!raw) continue;
    const resolved = resolve(raw);
    configured.push({
      key,
      raw,
      resolved,
      comparable: normalizeComparablePath(resolved),
    });
  }

  if (configured.length > 1) {
    const first = configured[0];
    const conflict = configured.find((entry) => entry.comparable !== first.comparable);
    if (conflict) {
      throw new DataRootConfigError(
        `Conflicting AgenTeam data directory environment variables: ${first.key}=${first.resolved} vs ${conflict.key}=${conflict.resolved}`,
      );
    }
  }

  if (isQaSandboxMode(env)) {
    const rawDataDir = env.AGENTEAM_DATA_DIR?.trim();
    const candidate = rawDataDir ? resolve(rawDataDir) : '';
    validateSandboxRoot(candidate, rawDataDir);
    return candidate;
  }

  if (configured.length > 0) {
    return configured[0].resolved;
  }

  return getRealUserAgenteamDataDir();
}

/**
 * Join path segments beneath the lazily resolved AgenTeam data root.
 * In QA sandbox mode, enforces `assertNotRealUserDataDir` on the joined target
 * so traversal segments or symlinked subdirectories cannot escape into real
 * `~/.agenteam`.
 */
export function resolveAgenteamDataPath(...segments: string[]): string {
  const targetPath = join(resolveAgenteamDataDir(), ...segments);
  if (isQaSandboxMode()) {
    assertNotRealUserDataDir(targetPath);
  }
  return targetPath;
}

/**
 * Write-guard helper: throws immediately if `targetPath` equals or falls inside
 * the real user's `~/.agenteam` directory (checked both lexically and via
 * realpath / nearest existing ancestor prefix, case-insensitive on Windows).
 *
 * By default this guard enforces strictly when `AGENTEAM_QA_SANDBOX=1` or when
 * the active data root has been redirected away from the real `~/.agenteam`
 * directory; pass `{ always: true }` to enforce unconditionally.
 */
export function assertNotRealUserDataDir(
  targetPath: string,
  options: { env?: NodeJS.ProcessEnv; always?: boolean } = {},
): void {
  const env = options.env ?? process.env;
  const activeDir = resolveAgenteamDataDir(env);
  const realUserDataDir = getRealUserAgenteamDataDir();
  const isRedirected =
    isQaSandboxMode(env) ||
    normalizeComparablePath(activeDir) !== normalizeComparablePath(realUserDataDir);

  if (!options.always && !isRedirected) {
    return;
  }

  if (isPathEqualOrInside(targetPath, realUserDataDir)) {
    throw new DataRootConfigError(
      `Blocked access to real user AgenTeam data directory (${realUserDataDir}) from isolated path: ${targetPath}`,
    );
  }
}
