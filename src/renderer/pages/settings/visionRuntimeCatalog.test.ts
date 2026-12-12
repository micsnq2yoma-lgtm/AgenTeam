import { describe, expect, it, vi } from 'vitest';

import {
  buildVisionRuntimeModelOptions,
  loadVisionRuntimeModelOptions,
} from './visionRuntimeCatalog';
import type { RuntimeDetections } from '../../../shared/types/runtime';

const DETECTIONS: RuntimeDetections = {
  builtin: { installed: true },
  antigravity: { installed: true, version: '1.5.29' },
  codex: { installed: true, version: '0.171.0' },
  'claude-code': { installed: true, version: '2.1.0' },
};

describe('buildVisionRuntimeModelOptions', () => {
  it('offers folded Antigravity families under one runtime group', () => {
    const options = buildVisionRuntimeModelOptions([{
      runtimeType: 'antigravity',
      models: [
        { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
        { value: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)' },
        { value: 'gemini-pro-orchestrator', displayName: 'Orchestrator' },
      ],
    }]);

    expect(options.map(option => option.model)).toEqual([
      'gemini-4-neon',
      'gemini-pro-orchestrator',
    ]);
    expect(options[0]).toMatchObject({
      providerId: 'runtime:antigravity',
      providerName: 'Antigravity（CLI）',
      modelName: 'Gemini 4 Neon',
      capabilityConfidence: 'runtime',
      runtimeType: 'antigravity',
    });
  });

  it('keeps managed Codex in its own group and preserves the execution home', () => {
    const options = buildVisionRuntimeModelOptions([
      {
        runtimeType: 'codex',
        runtimeSource: 'system-cli',
        models: [{ value: 'gpt-6-sol', displayName: 'GPT-6 Sol' }],
      },
      {
        runtimeType: 'codex',
        runtimeSource: 'managed-provider',
        models: [{ value: 'gpt-6-sol', displayName: 'GPT-6 Sol' }],
      },
    ]);

    expect(options).toHaveLength(2);
    expect(options[0]).toMatchObject({
      providerId: 'runtime:codex:system-cli',
      providerName: 'Codex（CLI）',
      runtimeSource: 'system-cli',
    });
    expect(options[1]).toMatchObject({
      providerId: 'runtime:codex:managed-provider',
      providerName: 'Codex（托管）',
      runtimeSource: 'managed-provider',
    });
  });

  it('labels Claude Code rows as the runtime group', () => {
    const options = buildVisionRuntimeModelOptions([{
      runtimeType: 'claude-code',
      models: [{ value: 'sonnet', displayName: 'Sonnet' }],
    }]);

    expect(options[0]).toMatchObject({
      providerId: 'runtime:claude-code',
      providerName: 'Claude Code（CLI）',
      model: 'sonnet',
    });
  });
});

describe('loadVisionRuntimeModelOptions', () => {
  it('queries only installed runtimes and merges their catalogues', async () => {
    const fetchModels = vi.fn(async (path: string) => {
      if (path.includes('type=antigravity')) {
        return { models: [{ value: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }] };
      }
      if (path.includes('type=codex') && path.includes('managed-provider')) {
        return { models: [{ value: 'gpt-6-sol', displayName: 'GPT-6 Sol' }] };
      }
      if (path.includes('type=claude-code')) {
        return { models: [{ value: 'sonnet', displayName: 'Sonnet' }] };
      }
      return { models: [] };
    });

    const options = await loadVisionRuntimeModelOptions({
      detections: { ...DETECTIONS, codex: { installed: false } },
      managedCodexAvailable: true,
      fetchModels,
    });

    expect(fetchModels.mock.calls.map(call => call[0])).toEqual([
      '/api/runtime/models?type=antigravity',
      '/api/runtime/models?type=codex&source=managed-provider',
      '/api/runtime/models?type=claude-code',
    ]);
    expect(options.map(option => option.providerId)).toEqual([
      'runtime:antigravity',
      'runtime:codex:managed-provider',
      'runtime:claude-code',
    ]);
  });

  it('drops a runtime whose catalogue request fails instead of failing the picker', async () => {
    const options = await loadVisionRuntimeModelOptions({
      detections: {
        builtin: { installed: true },
        antigravity: { installed: true },
        codex: { installed: false },
        'claude-code': { installed: false },
      },
      managedCodexAvailable: false,
      fetchModels: async () => {
        throw new Error('probe failed');
      },
    });

    expect(options).toEqual([]);
  });

  it('does not query anything when no runtime is installed', async () => {
    const fetchModels = vi.fn(async () => ({ models: [] }));

    const options = await loadVisionRuntimeModelOptions({
      detections: {
        builtin: { installed: true },
        antigravity: { installed: false },
        codex: { installed: false },
        'claude-code': { installed: false },
      },
      managedCodexAvailable: false,
      fetchModels,
    });

    expect(fetchModels).not.toHaveBeenCalled();
    expect(options).toEqual([]);
  });
});
