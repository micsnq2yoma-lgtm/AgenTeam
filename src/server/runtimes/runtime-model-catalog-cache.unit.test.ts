import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createRuntimeModelCatalogCache,
  runtimeModelCatalogCacheKey,
  RUNTIME_MODEL_CATALOG_FRESH_MS,
  RUNTIME_MODEL_CATALOG_MAX_AGE_MS,
  shouldRevalidateDurableCatalog,
} from './runtime-model-catalog-cache';

const dirs: string[] = [];

function tempCachePath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agenteam-model-catalog-'));
  dirs.push(dir);
  return join(dir, 'runtime-model-catalogs.json');
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const KEY = runtimeModelCatalogCacheKey('antigravity', 'system-cli', {
  accountIdentity: 'C:/Users/example',
});

describe('durable runtime model catalog cache', () => {
  it('remembers a non-empty catalogue and serves it within the fresh window', () => {
    const cache = createRuntimeModelCatalogCache(tempCachePath(), () => 1_000);
    cache.remember(KEY, [{ value: 'gemini', displayName: 'Gemini' }]);

    expect(cache.read(KEY, RUNTIME_MODEL_CATALOG_FRESH_MS)).toEqual({
      models: [{ value: 'gemini', displayName: 'Gemini' }],
      storedAt: 1_000,
    });
  });

  it('never stores an empty catalogue, which carries no evidence', () => {
    const cache = createRuntimeModelCatalogCache(tempCachePath(), () => 1_000);
    cache.remember(KEY, []);
    expect(cache.read(KEY)).toBeNull();
  });

  it('separates the fresh window from the fallback maximum age', () => {
    let clock = 1_000;
    const cache = createRuntimeModelCatalogCache(tempCachePath(), () => clock);
    cache.remember(KEY, [{ value: 'gemini' }]);

    clock += RUNTIME_MODEL_CATALOG_FRESH_MS + 1;
    expect(cache.read(KEY, RUNTIME_MODEL_CATALOG_FRESH_MS)).toBeNull();
    expect(cache.read(KEY)).not.toBeNull();

    clock += RUNTIME_MODEL_CATALOG_MAX_AGE_MS;
    expect(cache.read(KEY)).toBeNull();
  });

  it('isolates entries by CLI binary, version, source and account', () => {
    const cache = createRuntimeModelCatalogCache(tempCachePath(), () => 1_000);
    const otherAccount = runtimeModelCatalogCacheKey('antigravity', 'system-cli', {
      accountIdentity: 'D:/Users/other',
    });
    expect(otherAccount).not.toBe(KEY);

    cache.remember(KEY, [{ value: 'mine' }]);
    expect(cache.read(otherAccount)).toBeNull();
    expect(cache.read(KEY)?.models).toEqual([{ value: 'mine' }]);
  });

  it('persists across Sidecars (process restarts) and reloads from disk', async () => {
    const file = tempCachePath();
    const first = createRuntimeModelCatalogCache(file, () => 1_000);
    first.remember(KEY, [{ value: 'gemini', displayName: 'Gemini' }]);
    // Writes are serialized; wait for the atomic rename to land.
    await new Promise((resolve) => setTimeout(resolve, 50));

    const persisted = JSON.parse(readFileSync(file, 'utf8')) as {
      entries: Record<string, { models: unknown[] }>;
    };
    expect(persisted.entries[KEY].models).toEqual([
      { value: 'gemini', displayName: 'Gemini' },
    ]);

    const restarted = createRuntimeModelCatalogCache(file, () => 2_000);
    expect(restarted.read(KEY)?.models).toEqual([
      { value: 'gemini', displayName: 'Gemini' },
    ]);
  });

  it('degrades to an empty cache for a corrupt file instead of throwing', () => {
    const file = tempCachePath();
    writeFileSync(file, '{not json', 'utf8');

    const cache = createRuntimeModelCatalogCache(file, () => 1_000);
    expect(cache.read(KEY)).toBeNull();
    cache.remember(KEY, [{ value: 'gemini' }]);
    expect(cache.read(KEY)?.models).toEqual([{ value: 'gemini' }]);
  });

  it('refreshes freshness in memory when the same catalogue is remembered again', () => {
    let clock = 1_000;
    const cache = createRuntimeModelCatalogCache(tempCachePath(), () => clock);
    const models = [{ value: 'gemini' }];
    cache.remember(KEY, models);
    clock += RUNTIME_MODEL_CATALOG_FRESH_MS - 1;
    cache.remember(KEY, models);

    clock += 2;
    expect(cache.read(KEY, RUNTIME_MODEL_CATALOG_FRESH_MS)?.models).toEqual(models);
  });

  it('persists the refreshed timestamp so the next Sidecar still sees a fresh entry', async () => {
    const file = tempCachePath();
    let clock = 1_000;
    const cache = createRuntimeModelCatalogCache(file, () => clock);
    const models = [{ value: 'gemini' }];
    cache.remember(KEY, models);
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Well past the fresh window: only the periodic re-persist can save the
    // next Sidecar from a cold probe.
    clock += RUNTIME_MODEL_CATALOG_FRESH_MS + 1;
    cache.remember(KEY, models);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const restarted = createRuntimeModelCatalogCache(file, () => clock);
    expect(restarted.read(KEY, RUNTIME_MODEL_CATALOG_FRESH_MS)?.models).toEqual(models);
  });

  it('does not trigger background forceRefresh in a new Sidecar when disk entry is still fresh', () => {
    const storedAt = 100_000;
    // Fresh Sidecar has in-process lastRevalidatedAt = 0; disk entry stored 5s ago must NOT trigger revalidation.
    expect(shouldRevalidateDurableCatalog({
      storedAt,
      lastRevalidatedAt: 0,
      now: storedAt + 5_000,
    })).toBe(false);

    // Exactly at fresh window boundary: triggers one background SWR revalidation.
    expect(shouldRevalidateDurableCatalog({
      storedAt,
      lastRevalidatedAt: 0,
      now: storedAt + RUNTIME_MODEL_CATALOG_FRESH_MS,
    })).toBe(true);

    // Once this process records a revalidation attempt, it throttles subsequent requests.
    expect(shouldRevalidateDurableCatalog({
      storedAt,
      lastRevalidatedAt: storedAt + RUNTIME_MODEL_CATALOG_FRESH_MS,
      now: storedAt + RUNTIME_MODEL_CATALOG_FRESH_MS + 1_000,
    })).toBe(false);
  });
});
