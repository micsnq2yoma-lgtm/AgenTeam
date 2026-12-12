/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchRuntimeModelCatalogViaGlobalSidecar, runtimeModelCatalogPath } from '@/utils/runtimeModelCatalog';

const mockApiFetch = vi.fn();

vi.mock('@/api/apiFetch', () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
}));

import { useAntigravityCatalog } from './useAntigravityCatalog';

describe('cold read-only history model catalog loading', () => {
  beforeEach(() => {
    mockApiFetch.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('loads Antigravity models via Global Sidecar when disconnected (cold read-only preview)', async () => {
    mockApiFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        models: [
          { value: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)' },
          { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
          { value: 'claude-opus-5-5-high', displayName: 'Claude Opus 5.5 (High)' },
        ],
      }),
    });

    // Mirrors Chat.tsx in cold read-only preview (isColdReadOnlyPreview === true && isConnected === false):
    // enabled: true, fetcher: undefined -> uses Global Sidecar `apiFetch`.
    const { result } = renderHook(() =>
      useAntigravityCatalog({
        detection: { installed: true, version: '0.9.0', path: '/usr/local/bin/agy' },
        enabled: true,
        fetcher: undefined,
        externalModels: [],
      }),
    );

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
      expect(result.current.models.length).toBeGreaterThan(0);
    });

    expect(result.current.readiness).toBe('ready');
    expect(result.current.error).toBe(false);
    expect(result.current.models.map((m) => m.value)).toEqual([
      'gemini-4-neon',
      'claude-opus-5-5',
    ]);
    expect(mockApiFetch).toHaveBeenCalledWith(
      runtimeModelCatalogPath('antigravity', 'system-cli'),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    // Refresh re-queries Global Sidecar cleanly without deadlock.
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => {
      expect(mockApiFetch).toHaveBeenCalledTimes(2);
    });
    expect(result.current.readiness).toBe('ready');
  });

  it('loads Codex & Antigravity runtime models via fetchRuntimeModelCatalogViaGlobalSidecar', async () => {
    const fakeFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        models: [{ value: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true }],
      }),
    });

    const data = await fetchRuntimeModelCatalogViaGlobalSidecar(
      runtimeModelCatalogPath('codex', 'system-cli'),
      undefined,
      fakeFetch as unknown as typeof fetch,
    );
    expect(data.models).toHaveLength(1);
    expect(data.models?.[0]?.value).toBe('gpt-5.4');
    expect(fakeFetch).toHaveBeenCalledWith('/api/runtime/models?type=codex&source=system-cli', {
      signal: undefined,
    });
  });

  it('guards Chat.tsx against gating catalog fetch on isConnected or pushing to dead sidecar when disconnected', () => {
    const chatSource = readFileSync(
      resolve(__dirname, '../pages/Chat.tsx'),
      'utf8',
    );
    expect(chatSource).toContain('enabled: true,');
    expect(chatSource).toContain('fetcher: isConnected ? apiGet : undefined,');
    expect(chatSource).toContain('fetchRuntimeModelCatalogViaGlobalSidecar(catalogPath');
    expect(chatSource).toContain(
      "if (!isConnected || configDispositionRef.current === 'pending') return; // defer while disconnected or unresolved; disk write still happens",
    );
  });
});
