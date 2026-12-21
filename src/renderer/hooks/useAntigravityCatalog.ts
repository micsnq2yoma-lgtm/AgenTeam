import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiFetch } from '@/api/apiFetch';
import { runtimeModelCatalogPath } from '@/utils/runtimeModelCatalog';
import {
  resolveAntigravityCatalogReadiness,
  type AntigravityReadinessState,
} from '../../shared/antigravityModels';
import type { RuntimeDetection, RuntimeModelInfo } from '../../shared/types/runtime';
import {
  mergeAntigravityCatalogModels,
  normalizeAntigravityRuntimeModels,
} from '@/utils/antigravityCatalog';

interface CatalogFetchResult {
  request: number;
  models: RuntimeModelInfo[];
  status: 'ready' | 'error';
  errorText?: string;
}

const EMPTY_MODELS: RuntimeModelInfo[] = [];

export interface UseAntigravityCatalogOptions {
  /** Local detection result for `antigravity` from `cmd_detect_runtimes`. */
  detection?: RuntimeDetection;
  /** Whether the catalogue should actively query `/api/runtime/models?type=antigravity`. */
  enabled?: boolean;
  /** Optional custom JSON getter (Chat passes `apiGet` bound to the tab Sidecar). */
  fetcher?: (path: string, init?: { signal?: AbortSignal }) => Promise<unknown>;
  /** Optional externally-fetched models (e.g. live Chat ACP catalog) to merge when ready. */
  externalModels?: readonly RuntimeModelInfo[];
  /** Optional refresh trigger bumped by parent (e.g. reconnect / terminal exit). */
  refreshSignal?: number;
  /** Callback invoked on refresh to re-run `cmd_detect_runtimes`. */
  onRedetect?: () => void;
}

export interface UseAntigravityCatalogResult {
  readiness: AntigravityReadinessState;
  models: RuntimeModelInfo[];
  version?: string;
  loading: boolean;
  error: boolean;
  refresh: () => void;
}

async function defaultFetchAntigravityModels(
  path: string,
  init?: { signal?: AbortSignal },
): Promise<{ models: RuntimeModelInfo[] }> {
  const response = await apiFetch(path, { signal: init?.signal });
  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    let message = bodyText;
    try {
      const parsed = JSON.parse(bodyText) as { error?: unknown };
      if (typeof parsed?.error === 'string' && parsed.error.trim()) {
        message = parsed.error.trim();
      }
    } catch {
      // keep raw text
    }
    throw new Error(message || `HTTP ${response.status}`);
  }
  return (await response.json()) as { models: RuntimeModelInfo[] };
}

function mergeRetainedEffortModels(
  prev: readonly RuntimeModelInfo[],
  incoming: readonly RuntimeModelInfo[],
): RuntimeModelInfo[] {
  const withEfforts = incoming.filter((m) => (m.supportedReasoningEfforts?.length ?? 0) > 0);
  if (withEfforts.length === 0) return prev as RuntimeModelInfo[];
  const nextMap = new Map<string, RuntimeModelInfo>();
  for (const item of prev) {
    nextMap.set(item.value.toLowerCase(), item);
  }
  let changed = false;
  for (const item of withEfforts) {
    const key = item.value.toLowerCase();
    const existing = nextMap.get(key);
    const prevSig = existing?.supportedReasoningEfforts?.map((e) => e.reasoningEffort).join(',') ?? '';
    const nextSig = item.supportedReasoningEfforts?.map((e) => e.reasoningEffort).join(',') ?? '';
    if (
      !existing
      || prevSig !== nextSig
      || existing.defaultReasoningEffort !== item.defaultReasoningEffort
    ) {
      nextMap.set(key, item);
      changed = true;
    }
  }
  return changed ? [...nextMap.values()] : (prev as RuntimeModelInfo[]);
}

/**
 * Discovers the local official `agy` CLI readiness (canonical states) and
 * its folded 8-family model catalog for desktop surfaces (Chat, Launcher,
 * Settings → Providers).
 *
 * Non-invasive: relies strictly on `cmd_detect_runtimes` + `/api/runtime/models`.
 */
export function useAntigravityCatalog({
  detection,
  enabled = true,
  fetcher,
  externalModels,
  refreshSignal = 0,
  onRedetect,
}: UseAntigravityCatalogOptions): UseAntigravityCatalogResult {
  const [localRequest, setLocalRequest] = useState(0);
  const request = localRequest + refreshSignal;
  const [fetchState, setFetchState] = useState<CatalogFetchResult | null>(null);

  const normalizedExternal = useMemo(
    () => (externalModels && externalModels.length > 0
      ? normalizeAntigravityRuntimeModels(externalModels)
      : EMPTY_MODELS),
    [externalModels],
  );

  const [prevExternal, setPrevExternal] = useState<RuntimeModelInfo[]>(normalizedExternal);
  const [retainedEffortModels, setRetainedEffortModels] = useState<RuntimeModelInfo[]>(() =>
    mergeRetainedEffortModels(EMPTY_MODELS, normalizedExternal),
  );
  if (prevExternal !== normalizedExternal) {
    setPrevExternal(normalizedExternal);
    const nextRetained = mergeRetainedEffortModels(retainedEffortModels, normalizedExternal);
    if (nextRetained !== retainedEffortModels) {
      setRetainedEffortModels(nextRetained);
    }
  }

  const installed = detection?.installed === true;
  const protocolOutdated = installed && detection?.reason === 'protocol-mismatch';
  // The live ACP catalogue is authoritative. Querying `/api/runtime/models`
  // anyway duplicates the request and, when the cold CLI probe fails, can
  // flash an error over a catalogue the user can already use.
  const shouldFetch = enabled && installed && !protocolOutdated && normalizedExternal.length === 0;

  const refresh = useCallback(() => {
    onRedetect?.();
    setLocalRequest((value) => value + 1);
  }, [onRedetect]);

  useEffect(() => {
    if (!shouldFetch) return;
    const onFocus = () => setLocalRequest(value => value + 1);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [shouldFetch]);

  useEffect(() => {
    if (!shouldFetch) return;
    const controller = new AbortController();
    const path = runtimeModelCatalogPath('antigravity', 'system-cli');
    const load = fetcher
      ? fetcher(path, { signal: controller.signal })
      : defaultFetchAntigravityModels(path, { signal: controller.signal });

    void load
      .then((res) => {
        if (controller.signal.aborted) return;
        const rawModels = (res as { models?: RuntimeModelInfo[] } | undefined)?.models ?? EMPTY_MODELS;
        setFetchState({
          request,
          models: normalizeAntigravityRuntimeModels(rawModels),
          status: 'ready',
        });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : String(err ?? '');
        setFetchState({
          request,
          models: EMPTY_MODELS,
          status: 'error',
          errorText: message,
        });
      });

    return () => controller.abort();
  }, [shouldFetch, fetcher, request]);

  const fallbackModels = useMemo(() => {
    const fetched = fetchState?.models ?? EMPTY_MODELS;
    if (fetched.length === 0) return retainedEffortModels;
    if (retainedEffortModels.length === 0) return fetched;
    const byId = new Map<string, RuntimeModelInfo>();
    for (const model of retainedEffortModels) {
      byId.set(model.value.toLowerCase(), model);
    }
    for (const model of fetched) {
      const key = model.value.toLowerCase();
      const existing = byId.get(key);
      if (!existing || (model.supportedReasoningEfforts?.length ?? 0) > 0) {
        byId.set(key, model);
      }
    }
    return [...byId.values()];
  }, [fetchState?.models, retainedEffortModels]);

  const models = useMemo(() => {
    if (normalizedExternal.length > 0) {
      return mergeAntigravityCatalogModels(normalizedExternal, fallbackModels);
    }
    return fetchState?.models ?? EMPTY_MODELS;
  }, [fetchState?.models, fallbackModels, normalizedExternal]);

  const loading = shouldFetch && fetchState?.request !== request && models.length === 0;
  const error = shouldFetch && fetchState?.request === request && fetchState.status === 'error';

  const readiness = useMemo<AntigravityReadinessState>(
    () => resolveAntigravityCatalogReadiness({
      installed,
      protocolOutdated,
      modelCount: models.length,
      loading,
      // Only trust a failure that belongs to the current request; a stale
      // error from a previous tab/refresh must not pin this catalogue.
      fetchStatus: fetchState?.request === request ? fetchState.status : undefined,
      fetchErrorText: fetchState?.request === request ? fetchState.errorText : undefined,
      binaryPath: detection?.path,
      version: detection?.version,
    }),
    [
      detection?.path,
      detection?.version,
      fetchState?.errorText,
      fetchState?.request,
      fetchState?.status,
      installed,
      loading,
      models.length,
      protocolOutdated,
      request,
    ],
  );

  return {
    readiness,
    models: readiness === 'ready' ? models : EMPTY_MODELS,
    version: detection?.version,
    loading,
    error,
    refresh,
  };
}
