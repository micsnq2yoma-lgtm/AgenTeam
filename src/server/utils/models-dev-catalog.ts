/**
 * models.dev catalog parser and matcher (pure, no I/O).
 *
 * The Rust side (`src-tauri/src/model_catalog_cache.rs`) owns fetching
 * `https://models.dev/api.json` into `~/.agenteam/cache/models_dev_api.json`;
 * `model-capabilities.ts` owns reading that file and merging it below the
 * user / discovered / preset sources and above LiteLLM. This module only turns
 * the raw JSON into normalized records and answers two kinds of lookup:
 *
 *   - `exact(providerId, modelId)`: the AgenTeam Provider is bound to a
 *     models.dev provider (`MODELS_DEV_PROVIDER_BINDINGS`) and that listing has
 *     the model. Returns capabilities, lifecycle AND prices.
 *   - `fallback(modelId)`: provider-stripped, case-folded model id across all
 *     models.dev providers. Returns capabilities only — `pricing` and
 *     `deprecated` are always absent because both are provider-specific.
 *
 * Fallback authority mirrors the LiteLLM tail rule (#516): candidates listed by
 * the model's own vendor (models.dev `canonical_model_id` prefix equals the
 * listing provider) are authoritative when present; otherwise a field is
 * exposed only when every candidate that defines it agrees. Never pick an
 * arbitrary entry or the max — hosts legitimately enforce different limits.
 */
import { stripModelSuffix } from '../../shared/contextUsage';
import { getModelsDevProviderBinding } from '../../shared/model-catalog-providers';

import { asRecord, readModel, text, type ModelsDevModel } from '../../shared/models-dev-entry';
export type { ModelsDevModel, ModelPricing, ModelPriceRates, ModelPriceTier } from '../../shared/models-dev-entry';

export type ModelsDevMatch = 'exact' | 'fallback';

export interface ModelsDevLookup extends ModelsDevModel {
  match: ModelsDevMatch;
}

export interface ModelsDevCatalog {
  exact(providerId: string | null | undefined, modelId: string | null | undefined): ModelsDevLookup | undefined;
  fallback(modelId: string | null | undefined): ModelsDevLookup | undefined;
  /** Every provider-stripped key the fallback index can answer. */
  fallbackKeys(): Iterable<string>;
}

function foldKey(modelId: string | null | undefined): string | undefined {
  const bare = stripModelSuffix(modelId);
  return bare ? bare.toLocaleLowerCase('en-US') : undefined;
}

function tailKey(modelId: string | null | undefined): string | undefined {
  const folded = foldKey(modelId);
  if (!folded) return undefined;
  const slash = folded.lastIndexOf('/');
  const tail = slash >= 0 ? folded.slice(slash + 1) : folded;
  return tail || undefined;
}

type CapabilityField =
  | 'displayName' | 'family' | 'releaseDate' | 'reasoning' | 'toolCall'
  | 'contextLength' | 'maxInputTokens' | 'maxOutputTokens';
type ListField = 'reasoningEfforts' | 'inputModalities' | 'outputModalities';

const CAPABILITY_FIELDS: readonly CapabilityField[] = [
  'displayName', 'family', 'releaseDate', 'reasoning', 'toolCall',
  'contextLength', 'maxInputTokens', 'maxOutputTokens',
];
const LIST_FIELDS: readonly ListField[] = ['reasoningEfforts', 'inputModalities', 'outputModalities'];

/** Capability-only consensus over fallback candidates (see module header). */
function consensus(id: string, candidates: readonly ModelsDevModel[]): ModelsDevModel | undefined {
  const model: ModelsDevModel = { id };
  let any = false;
  for (const field of CAPABILITY_FIELDS) {
    const values = new Set(candidates.map(candidate => candidate[field]).filter(value => value !== undefined));
    if (values.size === 1) {
      (model as unknown as Record<string, unknown>)[field] = values.values().next().value;
      any = true;
    }
  }
  for (const field of LIST_FIELDS) {
    const lists = candidates.map(candidate => candidate[field]).filter((value): value is string[] => Boolean(value));
    const keys = new Set(lists.map(list => [...list].sort().join(',')));
    if (lists.length > 0 && keys.size === 1) {
      model[field] = lists[0];
      any = true;
    }
  }
  return any ? model : undefined;
}

interface FallbackCandidate {
  model: ModelsDevModel;
  firstParty: boolean;
}

/**
 * Parse the raw models.dev JSON. Invalid shapes yield an empty catalog rather
 * than throwing: the catalog is an optional enrichment.
 */
export function parseModelsDevCatalog(raw: unknown): ModelsDevCatalog {
  const byProvider = new Map<string, Map<string, ModelsDevModel>>();
  const candidatesByTail = new Map<string, FallbackCandidate[]>();
  const root = asRecord(raw);
  if (root) {
    for (const [providerId, providerValue] of Object.entries(root)) {
      const models = asRecord(asRecord(providerValue)?.models);
      if (!models) continue;
      const providerModels = new Map<string, ModelsDevModel>();
      for (const [modelKey, modelValue] of Object.entries(models)) {
        const id = text(asRecord(modelValue)?.id) ?? modelKey;
        const model = readModel(id, modelValue);
        const key = foldKey(id);
        if (!model || !key) continue;
        if (!providerModels.has(key)) providerModels.set(key, model);
        const tail = tailKey(id);
        if (!tail) continue;
        const canonical = text(asRecord(modelValue)?.canonical_model_id);
        const firstParty = canonical?.split('/')[0]?.toLocaleLowerCase('en-US') === providerId.toLocaleLowerCase('en-US');
        const grouped = candidatesByTail.get(tail) ?? [];
        grouped.push({ model, firstParty });
        candidatesByTail.set(tail, grouped);
      }
      byProvider.set(providerId, providerModels);
    }
  }

  const fallbackCache = new Map<string, ModelsDevModel | null>();
  const resolveFallback = (tail: string): ModelsDevModel | undefined => {
    const cached = fallbackCache.get(tail);
    if (cached !== undefined) return cached ?? undefined;
    const candidates = candidatesByTail.get(tail) ?? [];
    const firstParty = candidates.filter(candidate => candidate.firstParty);
    const authority = (firstParty.length > 0 ? firstParty : candidates).map(candidate => candidate.model);
    const resolved = authority.length > 0 ? consensus(authority[0].id, authority) : undefined;
    fallbackCache.set(tail, resolved ?? null);
    return resolved;
  };

  return {
    exact(providerId, modelId) {
      const binding = getModelsDevProviderBinding(providerId);
      const key = foldKey(modelId);
      if (!binding || !key) return undefined;
      const model = byProvider.get(binding.modelsDevProviderId)?.get(key);
      return model ? { ...model, match: 'exact' } : undefined;
    },
    fallback(modelId) {
      const tail = tailKey(modelId);
      if (!tail) return undefined;
      const model = resolveFallback(tail);
      return model ? { ...model, match: 'fallback' } : undefined;
    },
    fallbackKeys() {
      return candidatesByTail.keys();
    },
  };
}

export const EMPTY_MODELS_DEV_CATALOG: ModelsDevCatalog = parseModelsDevCatalog(undefined);
