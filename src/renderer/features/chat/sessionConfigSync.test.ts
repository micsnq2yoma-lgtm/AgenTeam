import { describe, expect, it, vi } from 'vitest';

import type { SessionMetadata } from '@/api/sessionClient';
import { handleExternalSessionConfigChange } from './sessionConfigSync';

function makeMeta(overrides: Partial<SessionMetadata> = {}): SessionMetadata {
  return {
    id: 'sess-1',
    agentDir: '/work/team',
    title: '员工一号',
    createdAt: '2026-12-12T00:00:00Z',
    lastActiveAt: '2026-12-12T00:00:00Z',
    runtime: 'antigravity',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
    ...overrides,
  };
}

describe('handleExternalSessionConfigChange (Chat SESSION_CONFIG_CHANGED listener)', () => {
  it('routes owner PATCH({ type: "tab", id }) to active connected sidecar and updates sessionMeta', async () => {
    const setSessionMeta = vi.fn();
    const refreshEmployees = vi.fn();
    const updatedFromSidecar = makeMeta({ reasoningEffort: 'high' });
    const patchSessionMetadata = vi.fn(async () => updatedFromSidecar);

    const outcome = await handleExternalSessionConfigChange({
      detail: {
        sessionId: 'sess-1',
        metadata: makeMeta({ reasoningEffort: 'medium' }),
        patch: {
          runtime: 'antigravity',
          runtimeSource: 'system-cli',
          model: 'gemini-4-neon',
          reasoningEffort: 'high',
        },
      },
      sessionId: 'sess-1',
      tabId: 'tab-42',
      isConnected: true,
      currentRuntime: 'antigravity',
      setSessionMeta,
      patchSessionMetadata,
      refreshEmployees,
    });

    expect(outcome).toBe('synced');
    expect(refreshEmployees).toHaveBeenCalledTimes(1);
    expect(patchSessionMetadata).toHaveBeenCalledWith(
      'sess-1',
      expect.objectContaining({
        runtime: 'antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
      }),
      { type: 'tab', id: 'tab-42' },
    );
    expect(setSessionMeta).toHaveBeenCalledWith(updatedFromSidecar);
  });

  it('skips owner PATCH on cold preview tabs (!isConnected) to avoid ~33s dispatch wait', async () => {
    const setSessionMeta = vi.fn();
    const refreshEmployees = vi.fn();
    const patchSessionMetadata = vi.fn();
    const nextMeta = makeMeta({ reasoningEffort: 'low' });

    const outcome = await handleExternalSessionConfigChange({
      detail: {
        sessionId: 'sess-1',
        metadata: nextMeta,
        patch: {
          runtime: 'antigravity',
          model: 'gemini-4-neon',
          reasoningEffort: 'low',
        },
      },
      sessionId: 'sess-1',
      tabId: 'tab-cold',
      isConnected: false,
      currentRuntime: 'antigravity',
      setSessionMeta,
      patchSessionMetadata,
      refreshEmployees,
    });

    expect(outcome).toBe('cold-skipped');
    expect(setSessionMeta).toHaveBeenCalledWith(nextMeta);
    expect(refreshEmployees).toHaveBeenCalledTimes(1);
    expect(patchSessionMetadata).not.toHaveBeenCalled();
  });

  it('defers cross-runtime change with explicit notice instead of sending incompatible owner PATCH', async () => {
    const setSessionMeta = vi.fn();
    const refreshEmployees = vi.fn();
    const patchSessionMetadata = vi.fn();
    const onCrossRuntimeNotice = vi.fn();

    const outcome = await handleExternalSessionConfigChange({
      detail: {
        sessionId: 'sess-1',
        metadata: makeMeta({ runtime: 'codex', model: 'gpt-5.3-codex' }),
        patch: {
          runtime: 'codex',
          runtimeSource: 'system-cli',
          model: 'gpt-5.3-codex',
        },
      },
      sessionId: 'sess-1',
      tabId: 'tab-live',
      isConnected: true,
      currentRuntime: 'antigravity',
      setSessionMeta,
      patchSessionMetadata,
      refreshEmployees,
      onCrossRuntimeNotice,
    });

    expect(outcome).toBe('cross-runtime-deferred');
    expect(onCrossRuntimeNotice).toHaveBeenCalledTimes(1);
    expect(patchSessionMetadata).not.toHaveBeenCalled();
  });

  it('defers same-runtime codex system-cli vs managed-provider runtimeSource mismatch', async () => {
    const patchSessionMetadata = vi.fn();
    const onCrossRuntimeNotice = vi.fn();

    const outcome = await handleExternalSessionConfigChange({
      detail: {
        sessionId: 'sess-1',
        metadata: makeMeta({ runtime: 'codex', runtimeSource: 'managed-provider', model: 'gpt-5.3-codex' }),
        patch: {
          runtime: 'codex',
          runtimeSource: 'managed-provider',
          model: 'gpt-5.3-codex',
        },
      },
      sessionId: 'sess-1',
      tabId: 'tab-codex',
      isConnected: true,
      currentRuntime: 'codex',
      currentRuntimeSource: 'system-cli',
      setSessionMeta: vi.fn(),
      patchSessionMetadata,
      refreshEmployees: vi.fn(),
      onCrossRuntimeNotice,
    });

    expect(outcome).toBe('cross-runtime-deferred');
    expect(onCrossRuntimeNotice).toHaveBeenCalledTimes(1);
    expect(patchSessionMetadata).not.toHaveBeenCalled();
  });

  it('logs and reports owner PATCH failure instead of silently swallowing errors', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onSyncError = vi.fn();
    const boom = new Error('sidecar unavailable');

    const outcome = await handleExternalSessionConfigChange({
      detail: {
        sessionId: 'sess-1',
        metadata: makeMeta(),
        patch: {
          runtime: 'antigravity',
          model: 'gemini-4-neon',
          reasoningEffort: 'high',
        },
      },
      sessionId: 'sess-1',
      tabId: 'tab-live',
      isConnected: true,
      currentRuntime: 'antigravity',
      setSessionMeta: vi.fn(),
      patchSessionMetadata: vi.fn(async () => {
        throw boom;
      }),
      refreshEmployees: vi.fn(),
      onSyncError,
    });

    expect(outcome).toBe('sync-failed');
    expect(warnSpy).toHaveBeenCalled();
    expect(onSyncError).toHaveBeenCalledWith(boom);
    warnSpy.mockRestore();
  });

  it('ignores chat-tab self-emitted config events to prevent feedback loops', async () => {
    const setSessionMeta = vi.fn();
    const patchSessionMetadata = vi.fn();
    const refreshEmployees = vi.fn();

    const outcome = await handleExternalSessionConfigChange({
      detail: {
        sessionId: 'sess-1',
        metadata: makeMeta(),
        source: 'chat-tab',
      },
      sessionId: 'sess-1',
      tabId: 'tab-live',
      isConnected: true,
      currentRuntime: 'antigravity',
      setSessionMeta,
      patchSessionMetadata,
      refreshEmployees,
    });

    expect(outcome).toBe('ignored');
    expect(setSessionMeta).not.toHaveBeenCalled();
    expect(patchSessionMetadata).not.toHaveBeenCalled();
    expect(refreshEmployees).not.toHaveBeenCalled();
  });
});
