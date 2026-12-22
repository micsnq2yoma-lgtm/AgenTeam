import { describe, expect, it } from 'vitest';
import { PRESET_PROVIDERS } from './config-types';
import { selectAggregatorModels } from './aggregator-models';

describe('aggregate catalog defaults', () => {
  it.each(['zenmux', 'openrouter'])('starts %s without stale fallback IDs', id => {
    expect(PRESET_PROVIDERS.find(p => p.id === id)).toMatchObject({ models: [], primaryModel: '' });
  });

  it('does not pin stale Pro labels over new flagship names; prefers Sonnet for a same-day release', () => {
    const { models, primaryModel } = selectAggregatorModels([
      { id: 'anthropic/claude-opus-next', releaseDate: '2026-09-01' },
      { id: 'anthropic/claude-sonnet-next', releaseDate: '2026-09-01' },
      { id: 'google/gemini-pro', releaseDate: '2025-02' },
      { id: 'google/gemini-new', releaseDate: '2026-12' },
    ]);
    expect(primaryModel).toBe('anthropic/claude-sonnet-next');
    expect(models[1].model).toBe('google/gemini-new');
  });

  it('selects recent flagships per family, with exact limits and usable aliases', () => {
    const ids = ['google/gemini-pro', 'google/gemini-flash-lite', 'anthropic/claude-sonnet-old',
      'anthropic/claude-sonnet-new', 'openai/gpt-flagship', 'z-ai/glm-old', 'zhipu/glm-new',
      'foo/embedding', 'bar/tts', 'x/art', 'free/chat:free', 'a/legacy', 'b/old', 'c/no-tools'];
    const models = ids.map((id, i) => ({ id, releaseDate: '2026-' + String(i + 1).padStart(2, '0'),
      inputModalities: ['text', 'image'], outputModalities: id === 'x/art' ? ['image'] : ['text'],
      contextLength: 128000, maxOutputTokens: 8000, deprecated: id === 'b/old', toolCall: id !== 'c/no-tools' }));
    const result = selectAggregatorModels(models);
    expect(result.models.map(m => m.model).sort()).toEqual([ids[3], ids[0], ids[4], ids[6]]);
    expect(result.models.find(m => m.model === ids[3])).toMatchObject({
      releaseDate: '2026-04', inputModalities: ['text', 'image'], contextLength: 128000, maxOutputTokens: 8000,
    });
    expect(result.primaryModel).toBe(ids[3]);
    expect(result.modelAliases?.sonnet).toBe(ids[3]);
    expect(selectAggregatorModels([])).toMatchObject({ models: [], primaryModel: '' });
  });
});
