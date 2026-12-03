import { describe, expect, it } from 'vitest';

import { MODELS_DEV_PROVIDER_BINDINGS } from '../../shared/model-catalog-providers';
import { PRESET_PROVIDERS, CODEX_SUBSCRIPTION_PROVIDER_ID } from '../../shared/config-types';
import { parseModelsDevCatalog } from './models-dev-catalog';

const fixture = {
  deepseek: {
    id: 'deepseek',
    models: {
      'deepseek-v4-pro': {
        id: 'deepseek-v4-pro',
        name: 'DeepSeek V4 Pro',
        family: 'deepseek-pro',
        reasoning: true,
        reasoning_options: [{ type: 'toggle' }, { type: 'effort', values: ['low', 'high', 'max'] }],
        tool_call: true,
        release_date: '2026-08-13',
        modalities: { input: ['text'], output: ['text'] },
        limit: { context: 1_048_576, output: 393_216 },
        cost: { input: 0.66, output: 1.98, cache_read: 0.022 },
        canonical_model_id: 'deepseek/deepseek-v4-pro',
      },
      'deepseek-old': {
        id: 'deepseek-old',
        name: 'DeepSeek Old',
        status: 'deprecated',
        modalities: { input: ['text'], output: ['text'] },
        limit: { context: 64_000, output: 8_000 },
        cost: { input: 1, output: 2 },
      },
    },
  },
  openai: {
    id: 'openai',
    models: {
      'gpt-x': {
        id: 'gpt-x',
        name: 'GPT X',
        modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
        limit: { context: 400_000, input: 272_000, output: 128_000 },
        cost: {
          input: 10,
          output: 50,
          cache_read: 1,
          cache_write: 12.5,
          tiers: [{ input: 20, output: 75, cache_read: 2, cache_write: 25, tier: { type: 'context', size: 272_000 } }],
        },
        canonical_model_id: 'openai/gpt-x',
      },
      'gpt-image-x': { id: 'gpt-image-x', type: 'image', limit: { context: 1000, output: 1000 } },
    },
  },
  // Relay listing of the same models with different (relay) prices and a
  // tighter context: neither may leak through the fallback.
  relay: {
    id: 'relay',
    models: {
      'deepseek/deepseek-v4-pro': {
        id: 'deepseek/deepseek-v4-pro',
        name: 'Relay DeepSeek',
        modalities: { input: ['text'], output: ['text'] },
        limit: { context: 128_000, output: 8_000 },
        cost: { input: 9, output: 9 },
        canonical_model_id: 'deepseek/deepseek-v4-pro',
      },
      'shared-model': {
        id: 'shared-model',
        modalities: { input: ['text', 'image'], output: ['text'] },
        limit: { context: 100_000, output: 4_000 },
        cost: { input: 1, output: 1 },
      },
    },
  },
  other: {
    id: 'other',
    models: {
      'Shared-Model': {
        id: 'Shared-Model',
        modalities: { input: ['text', 'image'], output: ['text'] },
        limit: { context: 200_000, output: 4_000 },
        cost: { input: 2, output: 2 },
      },
    },
  },
};

describe('parseModelsDevCatalog', () => {
  const catalog = parseModelsDevCatalog(fixture);

  it('exact match returns capabilities, lifecycle and prices for a bound provider', () => {
    const entry = catalog.exact('deepseek', 'deepseek-v4-pro');
    expect(entry).toMatchObject({
      match: 'exact',
      displayName: 'DeepSeek V4 Pro',
      family: 'deepseek-pro',
      releaseDate: '2026-08-13',
      reasoning: true,
      reasoningEfforts: ['low', 'high', 'max'],
      inputModalities: ['text'],
      contextLength: 1_048_576,
      maxOutputTokens: 393_216,
      pricing: { input: 0.66, output: 1.98, cacheRead: 0.022, source: 'modelsdev' },
    });
    expect(entry?.pricing?.cacheWrite).toBeUndefined();
    // case-insensitive and [1m]-tolerant
    expect(catalog.exact('deepseek', 'DeepSeek-V4-Pro[1m]')?.displayName).toBe('DeepSeek V4 Pro');
  });

  it('keeps deprecated models (informational flag only)', () => {
    expect(catalog.exact('deepseek', 'deepseek-old')).toMatchObject({ deprecated: true, contextLength: 64_000 });
  });

  it('keeps the input cap apart from the window and parses context price tiers', () => {
    const entry = catalog.exact('codex-sub', 'gpt-x');
    expect(entry?.contextLength).toBe(400_000);
    expect(entry?.maxInputTokens).toBe(272_000);
    expect(entry?.inputModalities).toEqual(['text', 'image', 'pdf']);
    expect(entry?.pricing).toEqual({
      input: 10,
      output: 50,
      cacheRead: 1,
      cacheWrite: 12.5,
      tiers: [{ aboveInputTokens: 272_000, input: 20, output: 75, cacheRead: 2, cacheWrite: 25 }],
      source: 'modelsdev',
    });
  });

  it('returns nothing for unbound providers and non-chat models', () => {
    expect(catalog.exact('my-custom-provider', 'deepseek-v4-pro')).toBeUndefined();
    expect(catalog.exact('unbound-relay', 'deepseek-v4-pro')).toBeUndefined();
    expect(catalog.exact('codex-sub', 'gpt-image-x')).toBeUndefined();
    expect(catalog.fallback('gpt-image-x')).toBeUndefined();
  });

  it('fallback strips the provider prefix and never carries prices or deprecation', () => {
    const entry = catalog.fallback('some-aggregator/deepseek-v4-pro');
    expect(entry?.match).toBe('fallback');
    // first-party listing (canonical prefix == provider) is authoritative over the relay
    expect(entry?.contextLength).toBe(1_048_576);
    expect(entry?.displayName).toBe('DeepSeek V4 Pro');
    expect(entry?.pricing).toBeUndefined();
    expect(catalog.fallback('deepseek-old')?.deprecated).toBeUndefined();
    expect(catalog.fallback('deepseek-old')?.pricing).toBeUndefined();
  });

  it('fallback without a first-party listing only exposes fields every candidate agrees on', () => {
    const entry = catalog.fallback('shared-model');
    expect(entry?.contextLength).toBeUndefined(); // 100K vs 200K: no arbitrary pick, no max
    expect(entry?.maxOutputTokens).toBe(4_000);
    expect(entry?.inputModalities).toEqual(['text', 'image']);
    expect(entry?.pricing).toBeUndefined();
  });

  it('treats malformed input as an empty catalog', () => {
    for (const raw of [undefined, null, 'x', [1, 2], { a: 1 }, { a: { models: [] } }]) {
      const empty = parseModelsDevCatalog(raw);
      expect(empty.exact('deepseek', 'deepseek-v4-pro')).toBeUndefined();
      expect(empty.fallback('deepseek-v4-pro')).toBeUndefined();
    }
  });

  it('drops implausible numbers and prices without both input and output', () => {
    const parsed = parseModelsDevCatalog({
      deepseek: {
        models: {
          bogus: {
            id: 'bogus',
            limit: { context: -1, output: 1e12 },
            cost: { input: 1 },
            modalities: { input: ['text'] },
          },
        },
      },
    });
    const entry = parsed.exact('deepseek', 'bogus');
    expect(entry?.contextLength).toBeUndefined();
    expect(entry?.maxOutputTokens).toBeUndefined();
    expect(entry?.pricing).toBeUndefined();
  });
});

describe('MODELS_DEV_PROVIDER_BINDINGS', () => {
  it('only binds real AgenTeam provider ids', () => {
    const known = new Set([...PRESET_PROVIDERS.map(provider => provider.id), CODEX_SUBSCRIPTION_PROVIDER_ID]);
    for (const providerId of Object.keys(MODELS_DEV_PROVIDER_BINDINGS)) {
      expect(known.has(providerId), providerId).toBe(true);
    }
  });
});
