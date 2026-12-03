import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/api/apiFetch', () => ({ apiPostJson: vi.fn() }));

import { apiPostJson } from '@/api/apiFetch';
import type { Provider } from '../types';
import {
  attachCatalogInfo,
  parseModelsResponse,
  sortDiscoveredByReleaseDate,
  synthesizeModalitiesFromDiscovered,
  toModelEntity,
  type DiscoveredModel,
} from './modelDiscoveryService';

const provider = { id: 'deepseek', vendor: 'DeepSeek' } as Provider;

describe('discovery modalities', () => {
  it('prefers a published modality list over the boolean approximation', () => {
    const [model] = parseModelsResponse({
      data: [{ id: 'omni', input_modalities: ['text', 'image', 'audio'] }],
    });
    expect(model.inputModalities).toEqual(['text', 'image', 'audio']);
    expect(synthesizeModalitiesFromDiscovered(model)).toEqual(['text', 'image', 'audio']);
  });

  it('still synthesizes from flags when no list is published', () => {
    const [model] = parseModelsResponse({ data: [{ id: 'flags', supports_image_in: true }] });
    expect(model.inputModalities).toBeUndefined();
    expect(synthesizeModalitiesFromDiscovered(model)).toEqual(['text', 'image']);
  });
});

describe('catalog enrichment', () => {
  beforeEach(() => { vi.mocked(apiPostJson).mockReset(); });

  it('attaches catalog metadata by id without touching provider-reported fields', async () => {
    vi.mocked(apiPostJson).mockResolvedValue({
      success: true,
      data: {
        entries: {
          'deepseek-v4-pro': {
            match: 'exact', displayName: 'DeepSeek V4 Pro', contextLength: 1_048_576,
            inputModalities: ['text'], releaseDate: '2026-08-13',
          },
        },
      },
    });
    const models: DiscoveredModel[] = [{ id: 'deepseek-v4-pro', contextLength: 1_000_000 }, { id: 'other' }];
    const enriched = await attachCatalogInfo('deepseek', models);

    expect(apiPostJson).toHaveBeenCalledWith('/api/admin/model/catalog', {
      providerId: 'deepseek',
      models: ['deepseek-v4-pro', 'other'],
    });
    expect(enriched[0].contextLength).toBe(1_000_000);
    expect(enriched[0].catalog?.displayName).toBe('DeepSeek V4 Pro');
    expect(enriched[1]).toBe(models[1]);
  });

  it('returns the discovery result unchanged when the lookup fails', async () => {
    vi.mocked(apiPostJson).mockImplementation(async () => {
      throw new Error('sidecar down');
    });
    const models: DiscoveredModel[] = [{ id: 'a' }];
    const result = await attachCatalogInfo('deepseek', models);
    expect(result).toBe(models);
    expect(await attachCatalogInfo('deepseek', [])).toEqual([]);
  });

  it('seeds the display name from the catalog but never persists catalog capabilities', () => {
    const entity = toModelEntity({
      id: 'deepseek-v4-pro',
      catalog: { match: 'fallback', displayName: 'DeepSeek V4 Pro', contextLength: 64_000, inputModalities: ['text'] },
    }, provider);
    expect(entity.modelName).toBe('DeepSeek V4 Pro');
    expect(entity.contextLength).toBeUndefined();
    expect(entity.inputModalities).toBeUndefined();
    expect(toModelEntity({ id: 'x', displayName: 'Provider Name', catalog: { match: 'exact', displayName: 'Catalog' } }, provider).modelName)
      .toBe('Provider Name');
  });

  it('orders newest releases first and keeps undated models in discovery order', () => {
    const sorted = sortDiscoveredByReleaseDate([
      { id: 'undated-1' },
      { id: 'old', catalog: { match: 'exact', releaseDate: '2025-01-01' } },
      { id: 'undated-2' },
      { id: 'new', catalog: { match: 'exact', releaseDate: '2026-11' } },
    ]);
    expect(sorted.map(model => model.id)).toEqual(['new', 'old', 'undated-1', 'undated-2']);
  });
});
