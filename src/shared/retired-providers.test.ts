import { describe, expect, it } from 'vitest';

import { PRESET_PROVIDERS } from './config-types';
import { getModelsDevProviderBinding } from './model-catalog-providers';
import { purgeRetiredProviders, RETIRED_PROVIDER_IDS } from './retired-providers';

describe('purgeRetiredProviders', () => {
  it('removes every trace of TokenDance, including the stored API key, and keeps other providers', () => {
    const config: Record<string, unknown> = {
      providerApiKeys: { tokendance: 'td-secret', deepseek: 'ds-key' },
      providerVerifyStatus: { tokendance: { status: 'valid' }, deepseek: { status: 'valid' } },
      presetCustomModels: { tokendance: [{ model: 'added' }] },
      presetRemovedModels: { tokendance: ['x'] },
      providerPrimaryModels: { tokendance: 'deepseek-v4-pro-0813', deepseek: 'deepseek-chat' },
      providerOrder: ['tokendance', 'deepseek'],
      disabledProviderIds: ['tokendance'],
      defaultModelSelection: { providerId: 'tokendance', model: 'deepseek-v4-pro-0813' },
      embeddingModel: { enabled: true, providerId: 'tokendance', model: 'qwen-text-embedding-v4' },
      uiLanguage: 'zh-CN',
    };
    expect(purgeRetiredProviders(config)).toBe(true);
    expect(JSON.stringify(config)).not.toContain('tokendance');
    expect(JSON.stringify(config)).not.toContain('td-secret');
    expect(config).toEqual({
      providerApiKeys: { deepseek: 'ds-key' },
      providerVerifyStatus: { deepseek: { status: 'valid' } },
      presetCustomModels: {},
      presetRemovedModels: {},
      providerPrimaryModels: { deepseek: 'deepseek-chat' },
      providerOrder: ['deepseek'],
      disabledProviderIds: [],
      uiLanguage: 'zh-CN',
    });
    expect(purgeRetiredProviders(config)).toBe(false);
  });

  it('leaves selections of other providers alone', () => {
    const config: Record<string, unknown> = {
      defaultModelSelection: { providerId: 'deepseek', model: 'deepseek-chat' },
      embeddingModel: { enabled: true, providerId: 'deepseek', model: 'deepseek-embed' },
      defaultProviderId: 'deepseek',
      launcherLastUsed: { providerId: 'deepseek', model: 'deepseek-chat' },
      availableProvidersJson: JSON.stringify([{ id: 'deepseek', name: 'DeepSeek' }]),
    };
    expect(purgeRetiredProviders(config)).toBe(false);
    expect(config.embeddingModel).toMatchObject({ providerId: 'deepseek' });
    expect(config.defaultProviderId).toBe('deepseek');
    expect(config.launcherLastUsed).toEqual({ providerId: 'deepseek', model: 'deepseek-chat' });
    expect(config.availableProvidersJson).toContain('deepseek');
  });

  it('removes ZenMux settings left by older versions, including legacy customProviders and cache entries', () => {
    const config: Record<string, unknown> = {
      providerApiKeys: { zenmux: 'sk-zen-secret', deepseek: 'ds-key' },
      providerVerifyStatus: { zenmux: { status: 'valid' }, deepseek: { status: 'valid' } },
      presetCustomModels: {
        zenmux: [{ model: 'anthropic/claude-sonnet-4.6' }],
        deepseek: [{ model: 'deepseek-custom' }],
      },
      presetRemovedModels: { zenmux: ['z-ai/glm-5.1'], deepseek: ['deepseek-chat'] },
      providerPrimaryModels: { zenmux: 'anthropic/claude-sonnet-4.6', deepseek: 'deepseek-chat' },
      providerDefaultReasoningEfforts: { zenmux: 'high', deepseek: 'medium' },
      providerModelAliases: {
        zenmux: { sonnet: 'anthropic/claude-sonnet-4.6' },
        deepseek: { sonnet: 'deepseek-chat' },
      },
      providerOrder: ['anthropic-sub', 'zenmux', 'deepseek'],
      disabledProviderIds: ['zenmux', 'deepseek'],
      defaultProviderId: 'zenmux',
      defaultModelSelection: { providerId: 'zenmux', model: 'anthropic/claude-sonnet-4.6' },
      embeddingModel: { enabled: true, providerId: 'zenmux', model: 'bytedance/doubao-seed-2.0-lite' },
      launcherLastUsed: {
        providerId: 'zenmux',
        model: 'anthropic/claude-opus-4.8',
        permissionMode: 'auto',
        mcpEnabledServers: ['fs'],
      },
      customProviders: [
        {
          id: 'zenmux',
          name: 'ZenMux',
          config: { baseUrl: 'https://zenmux.ai/api/anthropic' },
          models: [],
        },
        {
          id: 'my-relay',
          name: 'My Relay',
          config: { baseUrl: 'https://relay.example/v1' },
          models: [],
        },
      ],
      availableProvidersJson: JSON.stringify([
        { id: 'zenmux', name: 'ZenMux', apiKey: 'sk-zen-secret', models: [] },
        { id: 'deepseek', name: 'DeepSeek', apiKey: 'ds-key', models: [] },
      ]),
      uiLanguage: 'zh-CN',
    };

    expect(purgeRetiredProviders(config)).toBe(true);
    const serialized = JSON.stringify(config);
    expect(serialized).not.toContain('zenmux');
    expect(serialized).not.toContain('ZenMux');
    expect(serialized).not.toContain('sk-zen-secret');
    expect(config).toEqual({
      providerApiKeys: { deepseek: 'ds-key' },
      providerVerifyStatus: { deepseek: { status: 'valid' } },
      presetCustomModels: { deepseek: [{ model: 'deepseek-custom' }] },
      presetRemovedModels: { deepseek: ['deepseek-chat'] },
      providerPrimaryModels: { deepseek: 'deepseek-chat' },
      providerDefaultReasoningEfforts: { deepseek: 'medium' },
      providerModelAliases: { deepseek: { sonnet: 'deepseek-chat' } },
      providerOrder: ['anthropic-sub', 'deepseek'],
      disabledProviderIds: ['deepseek'],
      launcherLastUsed: { permissionMode: 'auto', mcpEnabledServers: ['fs'] },
      customProviders: [
        {
          id: 'my-relay',
          name: 'My Relay',
          config: { baseUrl: 'https://relay.example/v1' },
          models: [],
        },
      ],
      uiLanguage: 'zh-CN',
    });
    expect(purgeRetiredProviders(config)).toBe(false);
  });

  it('drops retired ids from a legacy customProviders map and keeps a clean cache', () => {
    const config: Record<string, unknown> = {
      customProviders: {
        zenmux: { name: 'ZenMux' },
        'my-relay': { name: 'My Relay' },
      },
      availableProvidersJson: JSON.stringify([
        { id: 'zenmux', name: 'ZenMux', apiKey: 'sk-zen-legacy' },
      ]),
    };

    expect(purgeRetiredProviders(config)).toBe(true);
    expect(config).toEqual({
      customProviders: { 'my-relay': { name: 'My Relay' } },
    });
  });

  it('removes the OpenCode Go key, models and order entry left by older versions', () => {
    const config: Record<string, unknown> = {
      providerApiKeys: { 'opencode-go': 'go-secret', deepseek: 'ds-key' },
      presetCustomModels: { 'opencode-go': [{ model: 'future', executionProtocol: 'openai:responses' }] },
      providerPrimaryModels: { 'opencode-go': 'minimax-m3' },
      providerOrder: ['anthropic-sub', 'opencode-go', 'deepseek'],
      defaultModelSelection: { providerId: 'opencode-go', model: 'minimax-m3' },
    };
    expect(purgeRetiredProviders(config)).toBe(true);
    expect(JSON.stringify(config)).not.toContain('opencode-go');
    expect(JSON.stringify(config)).not.toContain('go-secret');
    expect(config.providerOrder).toEqual(['anthropic-sub', 'deepseek']);
  });

  it('never lists a retired provider as a preset or models.dev binding', () => {
    for (const id of RETIRED_PROVIDER_IDS) {
      expect(PRESET_PROVIDERS.some(provider => provider.id === id), id).toBe(false);
      expect(getModelsDevProviderBinding(id), id).toBeUndefined();
    }
    expect(PRESET_PROVIDERS.some(provider => provider.id === 'zenmux')).toBe(false);
  });
});
