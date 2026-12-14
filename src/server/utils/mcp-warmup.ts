import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { BUNDLED_PLAYWRIGHT_MCP_COMMAND } from '../../shared/mcpPackages';
import { resolveAgenteamDataPath } from './data-root';
import { spawn as defaultSpawn } from './subprocess';

type Spawn = typeof defaultSpawn;

export type McpWarmupOutcome =
  | { status: 'warmed' }
  | { status: 'cached' }
  | { status: 'failed'; reason: 'timeout' | 'spawn_error' | 'network' };

export interface McpWarmupLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

const warmed = new Set<string>();

/** Servers worth a `--help` run before an agent starts them: `npx` packages (download) and the
 * bundled Playwright entry (first Node/Windows-Defender load of the large package can itself
 * outlast an agent's discovery window, e.g. agy's 10 s preload). */
export function isWarmableMcpServer(server: { type?: string; command?: string }): boolean {
  return server.type === 'stdio'
    && (server.command === 'npx' || server.command === BUNDLED_PLAYWRIGHT_MCP_COMMAND);
}

/** Test hook: forget what this process already warmed. */
export function resetMcpWarmupCacheForTests(): void {
  warmed.clear();
}

export function mcpWarmupKey(launch: Pick<McpWarmupLaunch, 'command' | 'args'>): string {
  return createHash('sha256')
    .update([launch.command, ...launch.args].join('\u0000'))
    .digest('hex')
    .slice(0, 32);
}

const WARMUP_CACHE_VERSION = 1;
/** npm's own cache evicts eventually; re-probing after two weeks is cheap insurance. */
export const MCP_WARMUP_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_WARMUP_CACHE_ENTRIES = 200;

export function getDefaultMcpWarmupCachePath(): string {
  return resolveAgenteamDataPath('cache', 'mcp-warmup.json');
}

/**
 * Cross-process memory of npx MCP packages this machine has already warmed.
 *
 * Antigravity gives stdio MCP servers only a few seconds to answer discovery,
 * so a cold `npx -y` download makes the first session fail or stall. Warming is
 * best-effort, but paying it again on every app restart is wasteful: persist
 * the package identities in `~/.agenteam/cache/mcp-warmup.json` and treat a
 * fresh entry as already warmed. A missing, corrupt, or expired file degrades
 * to the old behaviour (warm in process), never blocks the session.
 */
export interface McpWarmupCache {
  has(key: string): boolean;
  remember(key: string): void;
}

export function createFileMcpWarmupCache(
  filePath?: string,
  now: () => number = Date.now,
): McpWarmupCache {
  const entries = new Map<string, number>();
  let loadedPath: string | null = null;
  let writeChain: Promise<void> = Promise.resolve();
  let writeSeq = 0;

  const resolveFilePath = () => filePath ?? getDefaultMcpWarmupCachePath();

  const ensureLoaded = () => {
    const targetPath = resolveFilePath();
    if (loadedPath === targetPath) return;
    loadedPath = targetPath;
    entries.clear();
    try {
      const parsed = JSON.parse(readFileSync(targetPath, 'utf8')) as {
        version?: unknown;
        entries?: unknown;
      };
      if (parsed.version !== WARMUP_CACHE_VERSION || !parsed.entries || typeof parsed.entries !== 'object') return;
      const cutoff = now() - MCP_WARMUP_CACHE_TTL_MS;
      for (const [key, at] of Object.entries(parsed.entries as Record<string, unknown>)) {
        if (typeof at === 'number' && Number.isFinite(at) && at > cutoff) entries.set(key, at);
      }
    } catch {
      // Missing/unreadable cache simply means "cold"; warmup is best effort.
    }
  };

  const flush = () => {
    while (entries.size > MAX_WARMUP_CACHE_ENTRIES) {
      let oldestKey: string | undefined;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [key, at] of entries) {
        if (at < oldestAt) {
          oldestAt = at;
          oldestKey = key;
        }
      }
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
    const payload = JSON.stringify({
      version: WARMUP_CACHE_VERSION,
      entries: Object.fromEntries(entries),
    });
    const targetPath = resolveFilePath();
    const tmp = `${targetPath}.${process.pid}.${writeSeq++}.tmp`;
    // Serialize writes so the last payload (which contains every entry known at
    // that point) always wins the rename.
    writeChain = writeChain
      .then(() => mkdir(dirname(targetPath), { recursive: true }))
      .then(() => writeFile(tmp, payload, 'utf8'))
      .then(() => rename(tmp, targetPath))
      .catch(() => {
        // A read-only home or a lost rename race must not fail a warmup.
      });
  };

  return {
    has(key) {
      ensureLoaded();
      const at = entries.get(key);
      if (at === undefined) return false;
      if (now() - at > MCP_WARMUP_CACHE_TTL_MS) {
        entries.delete(key);
        return false;
      }
      return true;
    },
    remember(key) {
      ensureLoaded();
      entries.set(key, now());
      flush();
    },
  };
}

let sharedCache: McpWarmupCache | null = null;

/** Process-wide persistent cache used by unattended/background warmups. */
export function sharedMcpWarmupCache(): McpWarmupCache {
  sharedCache ??= createFileMcpWarmupCache();
  return sharedCache;
}

/** Test hook: drop the shared persistent cache handle. */
export function resetSharedMcpWarmupCacheForTests(): void {
  sharedCache = null;
}

const NETWORK_ERRORS = ['enotfound', 'econnrefused', 'econnreset', 'etimedout', 'eai_again'];

/**
 * Fetch an `npx` MCP package into the npm cache before an agent starts the server itself.
 *
 * Some agents (Antigravity's `agy` 1.5.x) give a stdio MCP server only a few seconds to answer
 * discovery. A cold `npx -y <pkg>` downloads and installs first; in the acceptance diagnosis the same
 * launch was cancelled after ~4.9 s cold and enumerated 22 tools in ~2.0 s warm. Running the package's
 * own `--help` once (stdin closed, so a server exits at once) leaves it cached for the real launch.
 *
 * Best effort: a failure is returned, never thrown, and never blocks the session. Successful warmups
 * are remembered for this process and, when a persistent cache is supplied, across app restarts so
 * later sessions do not pay for it again.
 */
export async function warmNpxMcpPackage(
  launch: McpWarmupLaunch,
  options: { cwd?: string; timeoutMs?: number; spawn?: Spawn; cache?: McpWarmupCache } = {},
): Promise<McpWarmupOutcome> {
  const key = mcpWarmupKey(launch);
  if (warmed.has(key) || options.cache?.has(key)) return { status: 'cached' };
  const spawn = options.spawn ?? defaultSpawn;
  let handle: ReturnType<Spawn>;
  try {
    handle = spawn([launch.command, ...launch.args, '--help'], {
      env: launch.env,
      cwd: options.cwd,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'pipe',
    });
  } catch {
    return { status: 'failed', reason: 'spawn_error' };
  }

  let stderr = '';
  const drain = (async () => {
    if (!handle.stderr) return;
    const reader = handle.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (stderr.length < 16_384) stderr += decoder.decode(value, { stream: true });
      }
    } catch {
      /* process exit settles handle.exited */
    } finally {
      reader.releaseLock();
    }
  })();

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { handle.kill('SIGTERM'); } catch { /* already gone */ }
  }, options.timeoutMs ?? 90_000);
  try {
    await handle.exited;
  } finally {
    clearTimeout(timer);
  }
  await drain;

  if (handle.error) return { status: 'failed', reason: 'spawn_error' };
  if (timedOut) return { status: 'failed', reason: 'timeout' };
  // `--help` may exit 0 or 1 depending on the package; only a fetch problem matters here.
  const lower = stderr.toLowerCase();
  if (NETWORK_ERRORS.some((word) => lower.includes(word))) return { status: 'failed', reason: 'network' };
  warmed.add(key);
  options.cache?.remember(key);
  return { status: 'warmed' };
}
