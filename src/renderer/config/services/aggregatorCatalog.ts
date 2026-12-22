import { invoke } from '@tauri-apps/api/core';
import { getModelsDevProviderBinding } from '../../../shared/model-catalog-providers';
import { asRecord, readModel, text, type ModelsDevModel } from '../../../shared/models-dev-entry';
import { isDynamicAggregator, selectAggregatorModels } from '../../../shared/aggregator-models';
import { atomicModifyConfig, rebuildAndPersistAvailableProviders } from '../configService';
import { mergePresetCustomModels, type AppConfig, type Provider } from '../types';
import type { DiscoveredModel } from './modelDiscoveryService';

const pending = new Map<string, Promise<ModelsDevModel[]>>();

async function loadFeed(id: string): Promise<ModelsDevModel[]> {
  const binding = getModelsDevProviderBinding(id);
  if (!binding || !isDynamicAggregator(id)) return [];
  const key = 'models.dev:aggregate:v1:' + id;
  try {
    // Same bounded Rust transport and egress gate as provider discovery. Never
    // attach a provider credential to the public catalog.
    const raw = await invoke<unknown>('cmd_fetch_provider_models', {
      providerId: id, url: 'https://models.dev/api.json',
      authHeaderName: null, authHeaderValue: null, extraHeaders: null,
    });
    const source = asRecord(asRecord(raw)?.[binding.modelsDevProviderId]);
    const entries = Object.entries(asRecord(source?.models) ?? {}).flatMap(([name, value]) => {
      const row = asRecord(value);
      const model = readModel(text(row?.id) ?? name, value);
      if (!model || row?.status === 'legacy' || row?.status === 'free') return [];
      return [model];
    });
    if (selectAggregatorModels(entries).models.length) {
      try { localStorage.setItem(key, JSON.stringify(entries)); } catch { /* optional cache */ }
      return entries;
    }
  } catch { /* Offline: retain the last exact listing. */ }
  try {
    const cached: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(cached) ? cached.filter(m => typeof m?.id === 'string') : [];
  } catch { return []; }
}

export function aggregateCatalog(id: string) {
  const flight = pending.get(id);
  if (flight) return flight;
  const request = loadFeed(id).finally(() => pending.delete(id));
  pending.set(id, request);
  return request;
}

export function combineCatalog(entries: ModelsDevModel[], discovered: DiscoveredModel[]) {
  const byId = new Map(discovered.map(m => [m.id, m]));
  for (const entry of entries) {
    const { id } = entry;
    byId.set(id, { ...byId.get(id), id, catalog: { ...entry, match: 'exact' } });
  }
  return [...byId.values()];
}

export function customized(c: AppConfig, id: string) {
  return Boolean(c.presetCustomModels?.[id]?.length || c.presetRemovedModels?.[id]?.length
    || c.providerPrimaryModels?.[id] || c.providerModelAliases?.[id]);
}

export async function syncAggregate(provider: Provider, entries: ModelsDevModel[],
  current: () => boolean, append = false) {
  const { id } = provider;
  const { models } = selectAggregatorModels(entries);
  if (!models.length || !current()) return provider;
  let changed = false;
  const config = await atomicModifyConfig(c => {
    if (!current()) return c;
    const previous = c.aggregatorDefaults?.[id] ?? [];
    const manual = customized(c, id);
    // Recheck under the file lock, including edits made during a slow refresh.
    if (manual && !append && (previous.length || c.presetCustomModels?.[id]?.length)) return c;
    const excluded = new Set([...previous.map(m => m.model),
      ...(c.presetRemovedModels?.[id] ?? []), ...(c.presetCustomModels?.[id] ?? []).map(m => m.model)]);
    const next = manual || append ? [...previous, ...models.filter(m => !excluded.has(m.model))] : models;
    if (JSON.stringify(previous) === JSON.stringify(next)) return c;
    changed = true;
    return { ...c, aggregatorDefaults: { ...c.aggregatorDefaults, [id]: next } };
  });
  if (changed) await rebuildAndPersistAvailableProviders();
  return mergePresetCustomModels([provider], config.presetCustomModels, config.presetRemovedModels, config)[0];
}
