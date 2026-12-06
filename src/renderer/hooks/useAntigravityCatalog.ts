import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiFetch } from '@/api/apiFetch';
import { runtimeModelCatalogPath } from '@/utils/runtimeModelCatalog';
import {
  evaluateAntigravityReadiness,
  type AntigravityReadinessState,
} from '../../shared/antigravityModels';
import type { RuntimeDetection, RuntimeModelInfo } from '../../shared/types/runtime';
import { normalizeAntigravityRuntimeModels } from '@/utils/antigravityCatalog';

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

/**
 * Discovers the local official `agy` CLI readiness (4 canonical states) and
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

  const installed = detection?.installed === true;
  const protocolOutdated = installed && detection?.reason === 'protocol-mismatch';
  const shouldFetch = enabled && installed && !protocolOutdated;

  const refresh = useCallback(() => {
    onRedetect?.();
    setLocalRequest((value) => value + 1);
  }, [onRedetect]);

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
        setFetchState((prev) => ({
          request,
          models: prev?.models ?? EMPTY_MODELS,
          status: 'error',
          errorText: message,
        }));
      });

    return () => controller.abort();
  }, [shouldFetch, fetcher, request]);

  const normalizedExternal = useMemo(
    () => (externalModels && externalModels.length > 0
      ? normalizeAntigravityRuntimeModels(externalModels)
      : EMPTY_MODELS),
    [externalModels],
  );

  const models = normalizedExternal.length > 0
    ? normalizedExternal
    : (fetchState?.models ?? EMPTY_MODELS);

  const loading = shouldFetch && fetchState?.request !== request && models.length === 0;
  const error = shouldFetch && fetchState?.request === request && fetchState.status === 'error';

  const readiness = useMemo<AntigravityReadinessState>(() => {
    if (!installed) return 'not_installed';
    if (protocolOutdated) return 'protocol_outdated';
    if (models.length > 0) return 'ready';
    if (loading) return 'ready';

    const report = evaluateAntigravityReadiness({
      installed: true,
      binaryPath: detection?.path,
      version: detection?.version,
      supportsProcessPerSession: true,
      modelsExitCode: fetchState?.status === 'error' ? 1 : 0,
      modelsStderr: fetchState?.errorText ?? '',
      modelsOutput: '',
    });
    if (fetchState?.status === 'error') {
      return report.state;
    }
    return models.length > 0 ? 'ready' : 'auth_required';
  }, [detection?.path, detection?.version, fetchState?.errorText, fetchState?.status, installed, loading, models.length, protocolOutdated]);

  return {
    readiness,
    models,
    version: detection?.version,
    loading,
    error,
    refresh,
  };
}
