import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { useAntigravityCatalog } from './useAntigravityCatalog';

const installed = {
  installed: true,
  path: 'C:/Users/example/AppData/Local/agy/bin/agy.exe',
  version: '1.5.28',
};

describe('useAntigravityCatalog', () => {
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
});
