import { existsSync, statSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';

/**
 * Build compliant launch arguments for `agy acp --process-per-session`.
 * - Never passes `--dangerously-skip-permissions` (full-access uses zero-restart host mediation).
 * - Never passes forbidden spoof/endpoint/auth flags.
 * - Deduplicates and filters `additionalDirectories` to existing directories on disk,
 *   emitting repeated `--add-dir <dir>` arguments (PoC-6).
 */
export function buildAntigravitySpawnArgs(
  executablePath: string,
  additionalDirectories: readonly string[] = [],
  directoryExists: (dir: string) => boolean = (dir) => {
    try {
      return existsSync(dir) && statSync(dir).isDirectory();
    } catch {
      return false;
    }
  },
): string[] {
  const args = [executablePath, 'acp', '--process-per-session'];
  const seen = new Set<string>();
  const caseInsensitive = process.platform === 'win32';
  for (const rawDir of additionalDirectories) {
    const trimmed = typeof rawDir === 'string' ? rawDir.trim() : '';
    if (!trimmed) continue;
    const resolved = resolvePath(trimmed);
    const dedupeKey = caseInsensitive ? resolved.toLowerCase() : resolved;
    if (seen.has(dedupeKey)) continue;
    if (!directoryExists(resolved)) continue;
    seen.add(dedupeKey);
    args.push('--add-dir', resolved);
  }
  return args;
}
