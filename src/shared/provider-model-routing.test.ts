import { describe, expect, it } from 'vitest';
import { mergePresetCustomModels, PRESET_PROVIDERS, type Provider } from './config-types';
import { assertQueryModelRoutesCompatible, resolveProviderForModel } from './provider-model-routing';

// No shipped preset routes per model today; the capability stays generic, so
// it is exercised with a synthetic built-in provider.
const routed: Provider = {
  id: 'routed-test',
  name: 'Routed Test',
  vendor: 'Test',
  cloudProvider: 'test',
  type: 'api',
  primaryModel: 'msg',
  isBuiltin: true,
  modelRouting: 'per-model',
  modelProtocolBaseUrls: {
    'anthropic:messages': 'https://routed.test',
    'openai:responses': 'https://routed.test/v1',
    'openai:chat-completions': 'https://routed.test/v1',
  },
  config: { baseUrl: 'https://routed.test' },
  authType: 'api_key',
  models: [
    { model: 'msg', modelName: 'Msg', modelSeries: 't', supportedProtocols: ['anthropic:messages'], source: 'preset' },
    { model: 'msg-2', modelName: 'Msg 2', modelSeries: 't', supportedProtocols: ['anthropic:messages'], source: 'preset' },
    { model: 'resp', modelName: 'Resp', modelSeries: 't', supportedProtocols: ['openai:responses'], source: 'preset' },
    { model: 'chat', modelName: 'Chat', modelSeries: 't', supportedProtocols: ['openai:chat-completions'], source: 'preset' },
  ],
};

describe('per-model protocol routing', () => {
  it('maps each declared protocol to its endpoint and wire format', () => {
    const msg = resolveProviderForModel(routed, 'msg');
    expect(msg).toMatchObject({ apiProtocol: 'anthropic', upstreamFormat: undefined, authType: 'api_key' });
    expect(msg.config.baseUrl).toBe('https://routed.test');
    const resp = resolveProviderForModel(routed, 'resp');
    expect(resp).toMatchObject({ apiProtocol: 'openai', upstreamFormat: 'responses', maxOutputTokensParamName: 'max_output_tokens' });
    expect(resp.config.baseUrl).toBe('https://routed.test/v1');
    expect(resolveProviderForModel(routed, 'chat').upstreamFormat).toBe('chat_completions');
  });

  it('requires an unknown model route and preserves explicit choice through preset merge', () => {
    const unknown = { model: 'future', modelName: 'Future', modelSeries: 'other', source: 'manual' as const };
    expect(() => resolveProviderForModel({ ...routed, models: [...routed.models, unknown] }, 'future'))
      .toThrow('Set its protocol in model settings');
    const restored = mergePresetCustomModels([routed], {
      [routed.id]: [{ ...unknown, executionProtocol: 'openai:responses' }],
    })[0];
    expect(resolveProviderForModel(restored, 'future').upstreamFormat).toBe('responses');
    const overridden = mergePresetCustomModels([routed], {
      [routed.id]: [{ ...routed.models[2], source: 'manual', executionProtocol: 'anthropic:messages' }],
    })[0];
    expect(resolveProviderForModel(overridden, 'resp').apiProtocol).toBe('anthropic');
  });

  it('leaves fixed providers unchanged', () => {
    const fixed = PRESET_PROVIDERS.find(provider => provider.id === 'anthropic-api')!;
    expect(resolveProviderForModel(fixed, 'unknown')).toBe(fixed);
    expect(PRESET_PROVIDERS.some(provider => provider.modelRouting === 'per-model')).toBe(false);
  });

  it('rejects known sub-agent protocols that cannot share the active SDK Query', () => {
    const active = resolveProviderForModel(routed, 'msg');
    expect(() => assertQueryModelRoutesCompatible(routed, active, ['msg-2'])).not.toThrow();
    expect(() => assertQueryModelRoutesCompatible(routed, active, ['resp'])).toThrow('different API protocol');
    expect(() => assertQueryModelRoutesCompatible(routed, active, ['future'])).toThrow('no known execution protocol');
  });
});
