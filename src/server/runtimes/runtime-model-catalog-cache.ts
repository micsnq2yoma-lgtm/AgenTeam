import { readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { resolveAgenteamDataPath } from '../utils/data-root';

import type { RuntimeSource, RuntimeType } from '../../shared/types/runtime';
import type { RuntimeModelCacheIdentity } from './runtime-model-singleflight';

const CACHE_VERSION = 1;
const MAX_ENTRIES = 32;
/** How often an unchanged catalogue is re-persisted so its freshness survives. */
const UNCHANGED_PERSIST_INTERVAL_MS = 60_000;

export function getDefaultRuntimeModelCatalogCachePath(): string {
  return resolveAgenteamDataPath('cache', 'runtime-model-catalogs.json');
}

/**
 * A durable entry is served *without* probing when it is at most this old: a
 * cold Sidecar (every new tab boots one) must not pay a 5–8 s CLI probe when
 * the previous Sidecar already learned the catalogue. The probe still runs in
 * the background, so a changed catalogue is picked up on the next request.
 */
export const RUNTIME_MODEL_CATALOG_FRESH_MS = 10 * 60_000;

/**
 * On probe failure, an older entry is still better than telling the user the
 * model list is unavailable. Model families change on the scale of releases,
 * so a week-old catalogue is a safe fallback.
 */
export const RUNTIME_MODEL_CATALOG_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

export interface RuntimeModelCatalogCacheEntry {
  models: unknown[];
  storedAt: number;
}

/**
 * Decide whether a durable catalogue hit should trigger a background
 * stale-while-revalidate refresh. Uses `max(storedAt, lastRevalidatedAt)` so a
 * freshly spawned Sidecar (whose in-process Map starts empty) does NOT trigger
 * a redundant `forceRefresh` CLI probe when the on-disk entry is still fresh.
 */
export function shouldRevalidateDurableCatalog(params: {
  storedAt: number;
  lastRevalidatedAt: number;
  now: number;
  freshMs?: number;
}): boolean {
  const freshMs = params.freshMs ?? RUNTIME_MODEL_CATALOG_FRESH_MS;
  const lastFreshAt = Math.max(params.storedAt, params.lastRevalidatedAt);
  const age = params.now - lastFreshAt;
  return age < 0 || age >= freshMs;
}

/**
 * Identity-aware key: a different CLI binary/version or signed-in account can
 * return a different catalogue and must not reuse another account's entry.
 */
export function runtimeModelCatalogCacheKey(
  runtimeType: RuntimeType,
  runtimeSource: RuntimeSource | undefined,
  identity: RuntimeModelCacheIdentity | undefined,
): string {
  return [
    runtimeType,
    runtimeSource ?? 'system-cli',
    identity?.cliPath ?? '',
    identity?.cliVersion ?? '',
    identity?.accountIdentity ?? '',
  ].join('\u0000');
}

export interface RuntimeModelCatalogCache {
  read(key: string, maxAgeMs?: number): RuntimeModelCatalogCacheEntry | null;
  remember(key: string, models: readonly unknown[]): void;
}

/**
 * Cross-Sidecar memory of the last model catalogue the runtime actually
 * returned.
 *
 * Every tab starts its own Sidecar, while `agy models` (the only cold-catalogue
 * path) can fail for minutes at a time even though the CLI chats fine over ACP
 * — e.g. an eligibility/location check that exits non-zero after ~5 s. Live
 * ACP catalogues and successful CLI probes are persisted here so a cold
 * Sidecar can answer immediately instead of showing “model list unavailable”.
 *
 * Reads are synchronous from an in-memory copy; writes are serialized and
 * atomic. A missing, corrupt, or unreadable file simply degrades to probing.
 */
export function createRuntimeModelCatalogCache(
  filePath?: string,
  now: () => number = Date.now,
): RuntimeModelCatalogCache {
  const entries = new Map<string, RuntimeModelCatalogCacheEntry>();
  let loadedPath: string | null = null;
  let writeChain: Promise<void> = Promise.resolve();
  let lastPersistAt = 0;

  const resolveFilePath = () => filePath ?? getDefaultRuntimeModelCatalogCachePath();

  const load = () => {
    const targetPath = resolveFilePath();
    if (loadedPath === targetPath) return;
    loadedPath = targetPath;
    entries.clear();
    try {
      const parsed = JSON.parse(readFileSync(targetPath, 'utf8')) as {
        version?: unknown;
        entries?: unknown;
      };
      if (parsed?.version !== CACHE_VERSION || typeof parsed.entries !== 'object' || parsed.entries === null) {
        return;
      }
      for (const [key, value] of Object.entries(parsed.entries as Record<string, unknown>)) {
        const raw = value as { models?: unknown; storedAt?: unknown } | null;
        if (
          !raw
          || !Array.isArray(raw.models)
          || typeof raw.storedAt !== 'number'
          || !Number.isFinite(raw.storedAt)
        ) {
          continue;
        }
        entries.set(key, { models: raw.models, storedAt: raw.storedAt });
      }
    } catch {
      // No cache yet, or an unreadable/corrupt file: start empty.
    }
  };

  const scheduleWrite = () => {
    lastPersistAt = now();
    writeChain = writeChain
      .then(async () => {
        const payload = {
          version: CACHE_VERSION,
          entries: Object.fromEntries(entries),
        };
        const targetPath = resolveFilePath();
        const temp = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
        await mkdir(dirname(targetPath), { recursive: true });
        await writeFile(temp, JSON.stringify(payload), 'utf8');
        await rename(temp, targetPath);
      })
      .catch(() => {
        // Persisting is an optimization; never fail a model query over it.
      });
  };

  return {
    read(key, maxAgeMs = RUNTIME_MODEL_CATALOG_MAX_AGE_MS) {
      load();
      const entry = entries.get(key);
      if (!entry || entry.models.length === 0) return null;
      const age = now() - entry.storedAt;
      if (age < 0 || age > maxAgeMs) return null;
      return entry;
    },
    remember(key, models) {
      if (models.length === 0) return;
      load();
      const existing = entries.get(key);
      if (existing && JSON.stringify(existing.models) === JSON.stringify(models)) {
        existing.storedAt = now();
        // Persist the refreshed timestamp now and then: otherwise a later
        // Sidecar would read the old age from disk and still pay a cold probe.
        if (now() - lastPersistAt >= UNCHANGED_PERSIST_INTERVAL_MS) scheduleWrite();
        return;
      }
      entries.delete(key);
      entries.set(key, { models: [...models], storedAt: now() });
      while (entries.size > MAX_ENTRIES) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      scheduleWrite();
    },
  };
}
