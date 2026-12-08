import { describe, expect, it } from 'vitest';

import { MANAGED_CODEX_PROVIDER, PRESET_PROVIDERS, type Provider } from '@/config/types';
import {
  isProviderModelCompatibleWithRuntime,
  projectProvidersForRuntime,
} from './runtimeProviderProjection';

function provider(id: string, primaryModel: string, models: string[]): Provider {
  return {
    id,
    name: id,
    vendor: id,
    cloudProvider: 'test',
    type: 'api',
    isBuiltin: false,
    authType: 'api_key',
    apiProtocol: 'openai',
    upstreamFormat: 'chat_completions',
    enabled: true,
    primaryModel,
    models: models.map((model) => ({ model, modelName: model, modelSeries: id })),
    config: { baseUrl: 'https://example.test' },
  };
}

describe('runtime Provider projection', () => {
  it('keeps every Product Provider and all of its configured models for each Runtime', () => {
    const providers = [
      provider('deepseek', 'deepseek-v4-pro', ['deepseek-v4-pro', 'deepseek-v4-flash']),
      provider('anthropic-sub', 'claude-example', ['claude-example']),
      MANAGED_CODEX_PROVIDER,
    ];
    expect(projectProvidersForRuntime(providers, 'builtin')).toEqual(providers);
    expect(projectProvidersForRuntime(providers, 'codex', 'deepseek')).toEqual(providers);
    expect(projectProvidersForRuntime(PRESET_PROVIDERS, 'builtin')).toHaveLength(PRESET_PROVIDERS.length);
  });

  it('does not restrict Provider/model membership', () => {
    const openrouter = provider('openrouter', 'claude', ['claude']);
    expect(isProviderModelCompatibleWithRuntime('builtin', openrouter, 'missing')).toBe(true);
  });
});

describe('hidden provider ids', () => {
  it('hides the reverse-proxied Antigravity subscription on every platform, and Codex too on Linux', async () => {
    const { platformHiddenProviderIds } = await import('../../shared/runtimeProviderProjection');
    expect(platformHiddenProviderIds('darwin-arm64')).toEqual(['antigravity-sub']);
    expect(platformHiddenProviderIds('windows-x64')).toEqual(['antigravity-sub']);
    expect(platformHiddenProviderIds('linux-x64')).toEqual(['codex-sub', 'antigravity-sub']);
  });
});

describe('describeExecutionRuntime', () => {
  const provider = (id: string) => ({ id, name: id, models: [] }) as never;
  it('tells a Codex subscription model apart from the builtin base', async () => {
    const { describeExecutionRuntime } = await import('../../shared/runtimeProviderProjection');
    expect(describeExecutionRuntime('builtin', provider('codex-sub'))).toEqual({ runtime: 'codex', source: 'managed-provider' });
    expect(describeExecutionRuntime('builtin', provider('deepseek'))).toEqual({ runtime: 'builtin' });
    expect(describeExecutionRuntime('builtin', undefined)).toEqual({ runtime: 'builtin' });
  });
  it('resolves Antigravity CLI models to antigravity even when fallback provider is codex-sub', async () => {
    const { describeExecutionRuntime } = await import('../../shared/runtimeProviderProjection');
    expect(describeExecutionRuntime('builtin', provider('codex-sub'), 'antigravity-cli')).toEqual({
      runtime: 'antigravity',
      source: 'system-cli',
    });
  });
  it('ignores provider models under an External CLI', async () => {
    const { describeExecutionRuntime } = await import('../../shared/runtimeProviderProjection');
    expect(describeExecutionRuntime('claude-code', provider('codex-sub'))).toEqual({ runtime: 'claude-code' });
  });
});
