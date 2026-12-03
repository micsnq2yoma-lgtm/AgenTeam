import { describe, expect, it } from 'vitest';

import { PRESET_PROVIDERS } from './config-types';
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
    };
    expect(purgeRetiredProviders(config)).toBe(false);
    expect(config.embeddingModel).toMatchObject({ providerId: 'deepseek' });
  });

  it('never lists a retired provider as a preset', () => {
    for (const id of RETIRED_PROVIDER_IDS) {
      expect(PRESET_PROVIDERS.some(provider => provider.id === id)).toBe(false);
    }
  });
});
