import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { antigravityEffortChoicesForModel } from '@/utils/antigravityCatalog';
import { useAntigravityCatalog } from './useAntigravityCatalog';

const installed = {
  installed: true,
  path: 'C:/Users/example/AppData/Local/agy/bin/agy.exe',
  version: '1.5.28',
};

describe('useAntigravityCatalog', () => {
  it('drops stale models on a failed refresh and restores them after login', async () => {
    const models = [{ value: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon' }];
    const fetcher = vi.fn().mockResolvedValueOnce({ models })
      .mockRejectedValueOnce(new Error('not logged in')).mockResolvedValue({ models });
    const { result } = renderHook(() => useAntigravityCatalog({ detection: installed, fetcher }));
    await waitFor(() => expect(result.current.models).toHaveLength(1));
    act(() => result.current.refresh());
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.models).toHaveLength(0);
    act(() => window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(result.current.models).toHaveLength(1));
  });

  it('trusts the live ACP catalogue and never queries the cold model endpoint', async () => {
    const fetcher = vi.fn();
    const { result } = renderHook(() =>
      useAntigravityCatalog({
        detection: installed,
        fetcher,
        externalModels: [{ value: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
      }),
    );

    await waitFor(() => expect(result.current.readiness).toBe('ready'));
    expect(result.current.models.map(model => model.value)).toEqual(['gemini-4-neon']);
    expect(result.current.models[0]?.displayName).toBe('Gemini 4 Neon');
    expect(fetcher).not.toHaveBeenCalled();
    expect(result.current.error).toBe(false);
  });

  it('loads the catalogue from the server when no live session exists', async () => {
    const fetcher = vi.fn(async () => ({
      models: [{ value: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon' }],
    }));
    const { result } = renderHook(() =>
      useAntigravityCatalog({ detection: installed, fetcher }),
    );

    await waitFor(() => expect(result.current.models.length).toBe(1));
    expect(result.current.readiness).toBe('ready');
    expect(result.current.models.map(model => model.value)).toEqual(['gemini-4-carbon']);
    expect(result.current.models[0]?.displayName).toBe('Gemini 4 Carbon');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('surfaces a retryable error when the cold catalogue probe fails', async () => {
    const fetcher = vi.fn(async () => {
      throw new Error('agy 模型目录获取失败：eligibility check failed');
    });
    const { result } = renderHook(() =>
      useAntigravityCatalog({ detection: installed, fetcher }),
    );

    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.readiness).toBe('unavailable');
    expect(result.current.models).toEqual([]);
  });

  it('preserves cold catalog reasoning efforts when hot externalModels omit non-current efforts or have empty startup thought_level, while keeping Orchestrator non-adjustable', async () => {
    const coldModels = [
      { value: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)' },
      { value: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)' },
      { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
      { value: 'gemini-4-neon-xhigh', displayName: 'Gemini 4 Neon (Extra)' },
      { value: 'gemini-4-carbon-low', displayName: 'Gemini 4 Carbon (Low)' },
      { value: 'gemini-4-carbon-medium', displayName: 'Gemini 4 Carbon (Medium)' },
      { value: 'gemini-4-carbon-high', displayName: 'Gemini 4 Carbon (High)' },
      { value: 'claude-opus-5-5-low', displayName: 'Claude Opus 5.5 (Low)' },
      { value: 'claude-opus-5-5-medium', displayName: 'Claude Opus 5.5 (Medium)' },
      { value: 'claude-opus-5-5-high', displayName: 'Claude Opus 5.5 (High)' },
      { value: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)' },
    ];
    const fetcher = vi.fn(async () => ({ models: coldModels }));

    const { result, rerender } = renderHook(
      ({ externalModels }: { externalModels?: Array<Record<string, unknown>> }) =>
        useAntigravityCatalog({
          detection: installed,
          fetcher,
          externalModels: externalModels as Parameters<typeof useAntigravityCatalog>[0]['externalModels'],
        }),
      { initialProps: { externalModels: undefined as Array<Record<string, unknown>> | undefined } },
    );

    await waitFor(() => expect(result.current.models).toHaveLength(4));
    expect(antigravityEffortChoicesForModel(result.current.models, 'gemini-4-neon')).toEqual([
      'low', 'medium', 'high', 'xhigh',
    ]);

    // Hot externalModels arrives: non-current families omit supportedReasoningEfforts,
    // and currentModel gemini-4-neon temporarily has empty [] during restart gap.
    rerender({
      externalModels: [
        { value: 'gemini-4-neon', displayName: 'Gemini 4 Neon', isCurrent: true, supportedReasoningEfforts: [] },
        { value: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon' },
        { value: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
        { value: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)' },
      ],
    });

    expect(antigravityEffortChoicesForModel(result.current.models, 'gemini-4-neon')).toEqual([
      'low', 'medium', 'high', 'xhigh',
    ]);
    expect(antigravityEffortChoicesForModel(result.current.models, 'gemini-4-carbon')).toEqual([
      'low', 'medium', 'high',
    ]);
    expect(antigravityEffortChoicesForModel(result.current.models, 'claude-opus-5-5')).toEqual([
      'low', 'medium', 'high',
    ]);
    expect(antigravityEffortChoicesForModel(result.current.models, 'gemini-pro-orchestrator-neon')).toBeNull();
  });

  it('retains prior valid hot reasoning efforts across a transient empty-effort restart snapshot', async () => {
    const fetcher = vi.fn();
    const { result, rerender } = renderHook(
      ({ externalModels }: { externalModels?: Array<Record<string, unknown>> }) =>
        useAntigravityCatalog({
          detection: installed,
          fetcher,
          externalModels: externalModels as Parameters<typeof useAntigravityCatalog>[0]['externalModels'],
        }),
      {
        initialProps: {
          externalModels: [
            {
              value: 'gemini-4-neon',
              displayName: 'Gemini 4 Neon',
              isCurrent: true,
              supportedReasoningEfforts: [
                { reasoningEffort: 'low', description: 'Low' },
                { reasoningEffort: 'medium', description: 'Medium' },
                { reasoningEffort: 'high', description: 'High' },
                { reasoningEffort: 'xhigh', description: 'Extra' },
              ],
            },
            { value: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)' },
          ],
        },
      },
    );

    await waitFor(() => expect(result.current.readiness).toBe('ready'));
    expect(antigravityEffortChoicesForModel(result.current.models, 'gemini-4-neon')).toEqual([
      'low', 'medium', 'high', 'xhigh',
    ]);

    // Transient restart snapshot drops thought_level to []
    rerender({
      externalModels: [
        { value: 'gemini-4-neon', displayName: 'Gemini 4 Neon', isCurrent: true, supportedReasoningEfforts: [] },
        { value: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)' },
      ],
    });

    expect(antigravityEffortChoicesForModel(result.current.models, 'gemini-4-neon')).toEqual([
      'low', 'medium', 'high', 'xhigh',
    ]);
    expect(antigravityEffortChoicesForModel(result.current.models, 'gemini-pro-orchestrator-neon')).toBeNull();
  });
});
