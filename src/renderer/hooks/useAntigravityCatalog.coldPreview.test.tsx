/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchRuntimeModelCatalogViaGlobalSidecar,
  runtimeModelCatalogPath,
} from '@/utils/runtimeModelCatalog';
import { ANTIGRAVITY_CLI_PROVIDER_ID } from '../../shared/executionTarget';

const mockApiFetch = vi.fn();
const mockSessionSidecarFetch = vi.fn();

vi.mock('@/api/apiFetch', () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
}));

vi.mock('@/api/tauriClient', () => ({
  sessionSidecarFetch: (...args: unknown[]) => mockSessionSidecarFetch(...args),
}));

import { useAntigravityCatalog } from './useAntigravityCatalog';
import { updateSession as patchSessionMetadata } from '@/api/sessionClient';
import { persistInputOptionChange } from '@/api/persistInputOption';
import { buildExecutionTargetFromModelSelection } from '@/utils/antigravityCatalog';

describe('cold read-only history model catalog loading & switching', () => {
  beforeEach(() => {
    mockApiFetch.mockReset();
    mockSessionSidecarFetch.mockReset();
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
    expect(mockSessionSidecarFetch).not.toHaveBeenCalled();

    // Refresh re-queries Global Sidecar cleanly without deadlock.
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => {
      expect(mockApiFetch).toHaveBeenCalledTimes(2);
    });
    expect(result.current.readiness).toBe('ready');
  });

  it('persists model switch via Global Sidecar without touching sessionSidecarFetch when disconnected', async () => {
    const sessionId = 'sess-cold-123';
    const tabId = 'tab-cold-1';
    const isConnected = false;
    const toastWarning = vi.fn();
    const sidecarRuntimePush = vi.fn();
    const sidecarActiveTargetPush = vi.fn();
    let uiRuntimeModel: string | undefined;
    let uiSessionMetaModel: string | undefined;

    mockApiFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        session: {
          id: sessionId,
          model: 'gemini-4-neon',
          reasoningEffort: 'medium',
          configSnapshotAt: '2026-12-12T15:00:00.000Z',
        },
      }),
    });

    const nextTarget = buildExecutionTargetFromModelSelection({
      providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
      model: 'gemini-4-neon',
      reasoningEffort: 'medium',
    });

    const persistResult = await persistInputOptionChange({
      workspaceId: 'proj-1',
      agentId: 'agent-1',
      originSessionId: sessionId,
      isExternalRuntime: true,
      fields: {
        activeTarget: nextTarget,
        runtimeModel: nextTarget.modelId,
        reasoningEffort: 'medium',
      },
      patchProject: vi.fn().mockResolvedValue(undefined),
      patchAgentConfig: vi.fn().mockResolvedValue(undefined),
      patchAgentProjectConfig: vi.fn().mockResolvedValue(undefined),
      patchSnapshot: async (patch) => {
        const updated = await patchSessionMetadata(
          sessionId,
          patch,
          isConnected ? { type: 'tab', id: tabId } : undefined,
        );
        if (!updated) throw new Error(`Session ${sessionId} not found.`);
        uiSessionMetaModel = updated.model;
      },
      snapshotWriteMode: 'required',
      defaultsWriteMode: 'enabled',
      pushRuntimeConfigToSidecar: async (runtimeConfig) => {
        if (!isConnected) return;
        sidecarRuntimePush(runtimeConfig);
      },
      pushActiveTargetToSidecar: async (target) => {
        if (!isConnected) return;
        sidecarActiveTargetPush(target);
      },
    });

    if (!persistResult.ok) {
      toastWarning('configPartiallySaved');
    }
    if (!persistResult.snapshotWriteFailed) {
      uiRuntimeModel = nextTarget.modelId;
    }

    // Must route PATCH /sessions/:id to Global Sidecar (`apiFetch`), never Session Sidecar.
    expect(mockSessionSidecarFetch).not.toHaveBeenCalled();
    expect(sidecarRuntimePush).not.toHaveBeenCalled();
    expect(sidecarActiveTargetPush).not.toHaveBeenCalled();
    expect(mockApiFetch).toHaveBeenCalledWith(
      `/sessions/${sessionId}`,
      expect.objectContaining({
        method: 'PATCH',
      }),
    );
    const patchBody = JSON.parse(
      (mockApiFetch.mock.calls[0]?.[1] as { body: string }).body,
    ) as { model?: string; activeTarget?: { modelId?: string } };
    expect(patchBody.model).toBe('gemini-4-neon');
    expect(patchBody.activeTarget?.modelId).toBe('gemini-4-neon');

    // No failure toast, and UI state updates immediately.
    expect(persistResult.ok).toBe(true);
    expect(persistResult.snapshotWriteFailed).toBe(false);
    expect(toastWarning).not.toHaveBeenCalled();
    expect(uiRuntimeModel).toBe('gemini-4-neon');
    expect(uiSessionMetaModel).toBe('gemini-4-neon');
  });

  it('routes patchSessionMetadata to sessionSidecarFetch when connected', async () => {
    const sessionId = 'sess-live-456';
    mockSessionSidecarFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        session: { id: sessionId, model: 'claude-opus-5-5' },
      }),
    });

    const updated = await patchSessionMetadata(
      sessionId,
      { model: 'claude-opus-5-5' },
      { type: 'tab', id: 'tab-live-1' },
    );
    expect(updated?.model).toBe('claude-opus-5-5');
    expect(mockSessionSidecarFetch).toHaveBeenCalledWith(
      sessionId,
      { type: 'tab', id: 'tab-live-1' },
      `/sessions/${sessionId}`,
      expect.objectContaining({ method: 'PATCH' }),
    );
    expect(mockApiFetch).not.toHaveBeenCalled();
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

  it('wires Chat.tsx patchSnapshot and catalog fetch to Global Sidecar when disconnected', () => {
    const chatSource = readFileSync(
      resolve(__dirname, '../pages/Chat.tsx'),
      'utf8',
    );
    expect(chatSource).toContain('enabled: true,');
    expect(chatSource).toContain('fetcher: isConnected ? apiGet : undefined,');
    expect(chatSource).toContain('fetchRuntimeModelCatalogViaGlobalSidecar(catalogPath');
    expect(chatSource).toContain(
      "isConnected ? { type: 'tab', id: tabId } : undefined,",
    );
  });
});
