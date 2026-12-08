import { createHash } from 'node:crypto';
import { readFileSync, statSync, type Stats } from 'node:fs';

/**
 * Process-local content/hash cache for capability scans.
 *
 * Capability admission re-reads every Skill/Command file on each turn and
 * hashes its content (project-capabilities `contentSha256`). Those files are
 * almost always unchanged between turns, so the read + sha256 dominates the
 * scan cost while a single `statSync` is enough to decide freshness.
 *
 * Gate is strictly metadata-based: `mtimeMs + size + dev + ino`. Anything
 * else would break the PR #144 contract that a change on disk becomes visible
 * at the next turn boundary without a restart.
 *
 * Racy-timestamp guard: filesystem mtime granularity can be coarser than a
 * rapid edit cycle, so a file whose mtime is within `RACY_WINDOW_MS` of the
 * scan is always re-read instead of trusting a cache entry that may describe
 * the previous contents.
 */
const MAX_ENTRIES = 2048;
const RACY_WINDOW_MS = 2_000;

export interface CachedTextFile {
  content: string;
  /** sha256 of `content` after CRLF→LF normalization (see contentSha256). */
  sha256: string;
  /** `true` when the read + hash were served from the metadata gate. */
  hit: boolean;
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  dev: number;
  ino: number;
  content: string;
  sha256: string;
}

const cache = new Map<string, CacheEntry>();
let hits = 0;
let misses = 0;

function cacheKey(path: string): string {
  return process.platform === 'win32' ? path.toLocaleLowerCase('en-US') : path;
}

/** Product content identity ignores checkout line endings. */
export function contentSha256(content: string): string {
  return createHash('sha256').update(content.replace(/\r\n/g, '\n')).digest('hex');
}

function metadataMatches(entry: CacheEntry, stats: Stats): boolean {
  return entry.mtimeMs === stats.mtimeMs
    && entry.size === stats.size
    && entry.dev === stats.dev
    && entry.ino === stats.ino;
}

function isRacy(stats: Stats, now: number): boolean {
  // A future/unknown mtime cannot be trusted to describe a settled file.
  if (!Number.isFinite(stats.mtimeMs)) return true;
  return now - stats.mtimeMs < RACY_WINDOW_MS || stats.mtimeMs > now;
}

function remember(key: string, entry: CacheEntry): void {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/**
 * Read a UTF-8 text file, reusing cached content + sha256 when `mtimeMs` and
 * `size` (plus dev/ino) are unchanged. Missing/unreadable files always throw,
 * exactly like `readFileSync`.
 */
export function readTextFileCached(path: string): CachedTextFile {
  const key = cacheKey(path);
  const stats = statSync(path);
  const now = Date.now();
  const existing = cache.get(key);
  if (existing && !isRacy(stats, now) && metadataMatches(existing, stats)) {
    hits += 1;
    remember(key, existing);
    return { content: existing.content, sha256: existing.sha256, hit: true };
  }
  misses += 1;
  const content = readFileSync(path, 'utf8');
  const sha256 = contentSha256(content);
  remember(key, {
    mtimeMs: stats.mtimeMs,
    size: stats.size,
    dev: stats.dev,
    ino: stats.ino,
    content,
    sha256,
  });
  return { content, sha256, hit: false };
}

export function getFsContentCacheStats(): { hits: number; misses: number; entries: number } {
  return { hits, misses, entries: cache.size };
}

export function __resetFsContentCacheForTest(): void {
  cache.clear();
  hits = 0;
  misses = 0;
}
