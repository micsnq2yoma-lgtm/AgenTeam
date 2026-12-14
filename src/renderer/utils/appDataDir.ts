/**
 * Single source of truth for the AgenTeam application data root in the React
 * renderer (`~/.agenteam` by default, or the isolated sandbox directory under
 * `--qa-sandbox` / `AGENTEAM_DATA_DIR`).
 *
 * Security & isolation contract (ISS-022 Q-04 / R-08):
 * - Always query the Rust backend command `cmd_get_app_data_dir` first so the
 *   renderer never bypasses `--qa-sandbox` or `AGENTEAM_DATA_DIR` by manually
 *   concatenating `homeDir() + '.agenteam'`.
 * - Fall back to `join(await homeDir(), '.agenteam')` ONLY when running outside
 *   Tauri (browser dev mode / unit tests) or when talking to an older backend
 *   that does not register `cmd_get_app_data_dir`.
 */

import { invoke } from '@tauri-apps/api/core';
import { homeDir, join } from '@tauri-apps/api/path';

const APP_DATA_DIR_COMMAND = 'cmd_get_app_data_dir';
const DEFAULT_DATA_DIR_NAME = '.agenteam';

let cachedDataDir: string | null = null;
let inFlightResolve: Promise<string> | null = null;

function isTauriRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  if ('__TAURI__' in window || '__TAURI_INTERNALS__' in window) return true;
  const protocol = window.location?.protocol;
  const hostname = window.location?.hostname;
  return protocol === 'tauri:' || (protocol === 'https:' && hostname === 'tauri.localhost');
}

function isUnknownCommandOrNonTauriError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return (
    /not found/i.test(message) ||
    /unknown command/i.test(message) ||
    /not registered/i.test(message) ||
    /not implemented/i.test(message) ||
    /__TAURI_INTERNALS__/i.test(message) ||
    /window is not defined/i.test(message)
  );
}

async function resolveAgenteamDataDirUncached(): Promise<string> {
  const inTauri = isTauriRuntime();
  try {
    const resolved = await invoke<string>(APP_DATA_DIR_COMMAND);
    if (typeof resolved === 'string' && resolved.trim().length > 0) {
      return resolved.trim();
    }
    // Unit tests often mock `invoke` as a bare `vi.fn()` returning undefined.
    // Fall back safely so unrelated component tests keep working.
  } catch (err) {
    if (inTauri && !isUnknownCommandOrNonTauriError(err)) {
      throw err;
    }
  }

  const home = await homeDir();
  return join(home, DEFAULT_DATA_DIR_NAME);
}

/**
 * Resolve and cache the active AgenTeam application data directory.
 */
export async function getAgenteamDataDir(): Promise<string> {
  if (cachedDataDir) return cachedDataDir;
  if (!inFlightResolve) {
    inFlightResolve = resolveAgenteamDataDirUncached()
      .then((dir) => {
        cachedDataDir = dir;
        return dir;
      })
      .finally(() => {
        inFlightResolve = null;
      });
  }
  return inFlightResolve;
}

/**
 * Expand a user-configured path containing `~`:
 * - `~/.agenteam` or `~/.agenteam/...` resolves inside `getAgenteamDataDir()`
 *   so sandboxed sessions never escape into the real `~/.agenteam`.
 * - Any other `~/...` path resolves against the user's real `homeDir()`.
 */
export async function expandAgenteamUserPath(rawPath: string): Promise<string> {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';

  if (trimmed === '~/.agenteam' || trimmed === '~\\.agenteam') {
    return getAgenteamDataDir();
  }
  if (trimmed.startsWith('~/.agenteam/') || trimmed.startsWith('~/.agenteam\\') || trimmed.startsWith('~\\.agenteam\\') || trimmed.startsWith('~\\.agenteam/')) {
    const dataDir = await getAgenteamDataDir();
    const rest = trimmed.slice('~/.agenteam/'.length);
    return rest ? join(dataDir, rest) : dataDir;
  }
  if (trimmed === '~') {
    return homeDir();
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const home = await homeDir();
    return join(home, trimmed.slice(2));
  }
  return trimmed;
}

/**
 * Reset the in-memory data-root cache (for unit tests only).
 */
export function resetAgenteamDataDirCacheForTest(): void {
  cachedDataDir = null;
  inFlightResolve = null;
}
