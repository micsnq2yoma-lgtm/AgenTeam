import type { RuntimeSource, RuntimeType } from '../../shared/types/runtime';
import { elapsedMs, emitPerfTrace, nowMs } from '../utils/perf-trace';

interface InFlightModelQuery {
  controller: AbortController;
  promise: Promise<unknown[]>;
  subscribers: number;
  settled: boolean;
}

interface CachedModelQuery {
  models: unknown[];
  /** Epoch millis from the injected clock when the query settled. */
  storedAt: number;
}

/**
 * Identity inputs that MUST change the cache key when they change:
 * a different CLI binary (or version) or a different signed-in account can
 * return a different model catalog for the same runtime/source.
 */
export interface RuntimeModelCacheIdentity {
  cliPath?: string;
  cliVersion?: string;
  accountIdentity?: string;
}

export interface RuntimeModelQueryOptions {
  /** Bypass the result cache (explicit user "refresh models" action). */
  forceRefresh?: boolean;
  cacheIdentity?: RuntimeModelCacheIdentity;
  /** Test seams; production callers use the defaults. */
  now?: () => number;
  freshTtlMs?: number;
  staleTtlMs?: number;
}

const DEFAULT_FRESH_TTL_MS = 60_000;
const DEFAULT_STALE_TTL_MS = 5 * 60_000;
const MAX_CACHED_QUERIES = 64;

const inFlightModelQueries = new Map<string, InFlightModelQuery>();
const cachedModelQueries = new Map<string, CachedModelQuery>();

function modelQueryKey(
  runtimeType: RuntimeType,
  runtimeSource?: RuntimeSource,
  identity?: RuntimeModelCacheIdentity,
): string {
  // NUL separators keep the components unambiguous even when a CLI path or
  // account identity contains the delimiter characters used elsewhere.
  return [
    runtimeType,
    runtimeSource ?? 'system-cli',
    identity?.cliPath ?? '',
    identity?.cliVersion ?? '',
    identity?.accountIdentity ?? '',
  ].join('\u0000');
}

function cacheResult(key: string, models: unknown[], storedAt: number): void {
  cachedModelQueries.delete(key);
  cachedModelQueries.set(key, { models, storedAt });
  while (cachedModelQueries.size > MAX_CACHED_QUERIES) {
    const oldest = cachedModelQueries.keys().next().value;
    if (oldest === undefined) break;
    cachedModelQueries.delete(oldest);
  }
}

export async function queryRuntimeModelsSingleFlight(
  runtimeType: RuntimeType,
  queryer: (signal: AbortSignal) => Promise<unknown[]>,
  runtimeSource?: RuntimeSource,
  signal?: AbortSignal,
  options: RuntimeModelQueryOptions = {},
): Promise<unknown[]> {
  if (runtimeType === 'builtin') return [];
  if (signal?.aborted) throw signal.reason ?? new Error('Runtime model query aborted');

  const now = options.now ?? Date.now;
  const key = modelQueryKey(runtimeType, runtimeSource, options.cacheIdentity);
  const freshTtlMs = options.freshTtlMs ?? DEFAULT_FRESH_TTL_MS;
  const staleTtlMs = options.staleTtlMs ?? DEFAULT_STALE_TTL_MS;

  if (!options.forceRefresh) {
    const cached = cachedModelQueries.get(key);
    if (cached) {
      const age = now() - cached.storedAt;
      if (age >= 0 && age <= freshTtlMs) {
        emitPerfTrace({
          trace: 'runtime',
          phase: 'model_list_cache_fresh',
          runtime: runtimeType,
          count: cached.models.length,
          status: 'ok',
          detail: { source: runtimeSource ?? 'system-cli', ageMs: Math.round(age) },
        });
        return cached.models;
      }
      if (age >= 0 && age <= staleTtlMs) {
        emitPerfTrace({
          trace: 'runtime',
          phase: 'model_list_cache_stale',
          runtime: runtimeType,
          count: cached.models.length,
          status: 'ok',
          detail: { source: runtimeSource ?? 'system-cli', ageMs: Math.round(age) },
        });
        // Serve stale immediately and warm the cache in the background. The
        // revalidation never inherits this caller's abort signal.
        void revalidateModelQuery(key, runtimeType, runtimeSource, queryer, now);
        return cached.models;
      }
    }
  }

  const existing = inFlightModelQueries.get(key);
  if (existing) {
    emitPerfTrace({
      trace: 'runtime',
      phase: 'model_list_join',
      runtime: runtimeType,
      detail: { source: runtimeSource ?? 'system-cli' },
      status: 'ok',
    });
    return subscribeToModelQuery(existing, signal);
  }

  const entry = startModelQuery(key, runtimeType, runtimeSource, queryer, now);
  return subscribeToModelQuery(entry, signal);
}

function startModelQuery(
  key: string,
  runtimeType: RuntimeType,
  runtimeSource: RuntimeSource | undefined,
  queryer: (signal: AbortSignal) => Promise<unknown[]>,
  now: () => number,
): InFlightModelQuery {
  const start = nowMs();
  emitPerfTrace({
    trace: 'runtime',
    phase: 'model_list_start',
    runtime: runtimeType,
    detail: { source: runtimeSource ?? 'system-cli' },
  });

  const controller = new AbortController();
  const entry: InFlightModelQuery = {
    controller,
    subscribers: 0,
    settled: false,
    promise: (async () => {
    try {
      const models = await queryer(controller.signal);
      // An empty catalogue is indistinguishable from a transient probe
      // failure (the Antigravity CLI returns exit 0 with no rows in some
      // environments). Caching it would pin an empty model picker for the
      // whole fresh+stale window, so only non-empty results are memoized.
      if (models.length > 0) cacheResult(key, models, now());
      emitPerfTrace({
        trace: 'runtime',
        phase: 'model_list_done',
        runtime: runtimeType,
        detail: { source: runtimeSource ?? 'system-cli' },
        durationMs: elapsedMs(start),
        count: models.length,
        status: 'ok',
      });
      return models;
    } catch (error) {
      emitPerfTrace({
        trace: 'runtime',
        phase: 'model_list_done',
        runtime: runtimeType,
        detail: { source: runtimeSource ?? 'system-cli' },
        durationMs: elapsedMs(start),
        status: 'error',
      });
      throw error;
    }
    })(),
  };

  inFlightModelQueries.set(key, entry);
  void entry.promise.then(
    () => {
      entry.settled = true;
      if (inFlightModelQueries.get(key) === entry) inFlightModelQueries.delete(key);
    },
    () => {
      entry.settled = true;
      if (inFlightModelQueries.get(key) === entry) inFlightModelQueries.delete(key);
    },
  );
  return entry;
}

/**
 * Background stale-while-revalidate. Deliberately not subscribed: with zero
 * subscribers nothing aborts the controller, so the refresh runs to
 * completion and updates the cache (or leaves the stale entry in place on
 * failure).
 */
async function revalidateModelQuery(
  key: string,
  runtimeType: RuntimeType,
  runtimeSource: RuntimeSource | undefined,
  queryer: (signal: AbortSignal) => Promise<unknown[]>,
  now: () => number,
): Promise<void> {
  if (inFlightModelQueries.has(key)) return;
  const entry = startModelQuery(key, runtimeType, runtimeSource, queryer, now);
  await entry.promise.catch(() => {
    // Failure is already traced; keep serving the stale catalog.
  });
}

function subscribeToModelQuery(
  entry: InFlightModelQuery,
  signal?: AbortSignal,
): Promise<unknown[]> {
  entry.subscribers += 1;
  return new Promise<unknown[]>((resolve, reject) => {
    let active = true;
    const release = (): void => {
      if (!active) return;
      active = false;
      entry.subscribers -= 1;
      if (entry.subscribers === 0 && !entry.settled && !entry.controller.signal.aborted) {
        entry.controller.abort(new Error('Runtime model query cancelled by all subscribers'));
      }
    };
    const onAbort = (): void => {
      release();
      reject(signal?.reason ?? new Error('Runtime model query aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    void entry.promise.then(
      models => {
        if (!active) return;
        signal?.removeEventListener('abort', onAbort);
        release();
        resolve(models);
      },
      error => {
        if (!active) return;
        signal?.removeEventListener('abort', onAbort);
        release();
        reject(error);
      },
    );
  });
}

export function __resetRuntimeModelSingleFlightForTest(): void {
  for (const entry of inFlightModelQueries.values()) {
    entry.controller.abort(new Error('Runtime model query state reset'));
  }
  inFlightModelQueries.clear();
  cachedModelQueries.clear();
}
