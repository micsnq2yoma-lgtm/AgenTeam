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

/** USD per one million tokens. */
export interface ModelPriceRates {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface ModelPriceTier extends ModelPriceRates {
  /** Rates apply when the turn's prompt tokens exceed this many tokens. */
  aboveInputTokens: number;
}

export interface ModelPricing extends ModelPriceRates {
  tiers?: ModelPriceTier[];
  source: 'modelsdev' | 'custom';
}

export interface ModelsDevModel {
  id: string;
  displayName?: string;
  family?: string;
  /** ISO date (`YYYY-MM-DD` or `YYYY-MM`). */
  releaseDate?: string;
  reasoning?: boolean;
  /** Effort levels published by models.dev (`reasoning_options[type=effort]`). */
  reasoningEfforts?: string[];
  toolCall?: boolean;
  inputModalities?: string[];
  outputModalities?: string[];
  /** Total context window (`limit.context`). */
  contextLength?: number;
  /** Prompt cap when smaller than the window (`limit.input`). */
  maxInputTokens?: number;
  maxOutputTokens?: number;
  /** Only meaningful on exact matches; informational, never hides a model. */
  deprecated?: boolean;
  pricing?: ModelPricing;
}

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

// Largest public windows are ~10M; anything above this is bogus data.
const MAX_PLAUSIBLE_TOKENS = 20_000_000;
// A per-million-token price above this is a data error, not a real price.
const MAX_PLAUSIBLE_PRICE = 10_000;
// models.dev `type` values that are not chat models (image/embedding/...).
const CHAT_TYPES = new Set(['chat']);
const MAX_LIST_ITEMS = 16;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function tokens(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_PLAUSIBLE_TOKENS
    ? Math.floor(value)
    : undefined;
}

/** Prices may legitimately be 0 (free tier); negative / absurd values are dropped. */
function price(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_PLAUSIBLE_PRICE
    ? value
    : undefined;
}

function text(value: unknown, maxLength = 200): string | undefined {
  return typeof value === 'string' && value.trim() && value.length <= maxLength ? value.trim() : undefined;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  for (const item of value.slice(0, MAX_LIST_ITEMS)) {
    if (typeof item === 'string' && item.length > 0 && item.length <= 16) seen.add(item.toLowerCase());
  }
  return seen.size > 0 ? [...seen] : undefined;
}

function rates(raw: Record<string, unknown>): ModelPriceRates {
  const out: ModelPriceRates = {};
  const input = price(raw.input);
  const output = price(raw.output);
  const cacheRead = price(raw.cache_read);
  const cacheWrite = price(raw.cache_write);
  if (input !== undefined) out.input = input;
  if (output !== undefined) out.output = output;
  if (cacheRead !== undefined) out.cacheRead = cacheRead;
  if (cacheWrite !== undefined) out.cacheWrite = cacheWrite;
  return out;
}

function readPricing(value: unknown): ModelPricing | undefined {
  const raw = asRecord(value);
  if (!raw) return undefined;
  const base = rates(raw);
  // Without both input and output prices a turn cannot be priced honestly.
  if (base.input === undefined || base.output === undefined) return undefined;
  const tiers: ModelPriceTier[] = [];
  if (Array.isArray(raw.tiers)) {
    for (const tierValue of raw.tiers) {
      const tierRecord = asRecord(tierValue);
      const tier = asRecord(tierRecord?.tier);
      if (!tierRecord || tier?.type !== 'context') continue;
      const size = tokens(tier.size);
      if (!size) continue;
      tiers.push({ aboveInputTokens: size, ...rates(tierRecord) });
    }
  }
  tiers.sort((a, b) => a.aboveInputTokens - b.aboveInputTokens);
  return { ...base, ...(tiers.length > 0 ? { tiers } : {}), source: 'modelsdev' };
}

function readReasoningEfforts(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const option of value) {
    const record = asRecord(option);
    if (record?.type === 'effort') return stringList(record.values);
  }
  return undefined;
}

function readModel(id: string, value: unknown): ModelsDevModel | undefined {
  const raw = asRecord(value);
  if (!raw) return undefined;
  const type = typeof raw.type === 'string' ? raw.type : undefined;
  if (type && !CHAT_TYPES.has(type)) return undefined;
  const limit = asRecord(raw.limit) ?? {};
  const modalities = asRecord(raw.modalities) ?? {};
  const contextLength = tokens(limit.context);
  const input = tokens(limit.input);
  const model: ModelsDevModel = { id };
  const displayName = text(raw.name);
  const family = text(raw.family, 64);
  const releaseDate = typeof raw.release_date === 'string' && /^\d{4}-\d{2}(-\d{2})?$/.test(raw.release_date)
    ? raw.release_date
    : undefined;
  if (displayName) model.displayName = displayName;
  if (family) model.family = family;
  if (releaseDate) model.releaseDate = releaseDate;
  if (typeof raw.reasoning === 'boolean') model.reasoning = raw.reasoning;
  const efforts = raw.reasoning === false ? undefined : readReasoningEfforts(raw.reasoning_options);
  if (efforts) model.reasoningEfforts = efforts;
  if (typeof raw.tool_call === 'boolean') model.toolCall = raw.tool_call;
  const inputModalities = stringList(modalities.input);
  const outputModalities = stringList(modalities.output);
  if (inputModalities) model.inputModalities = inputModalities;
  if (outputModalities) model.outputModalities = outputModalities;
  if (contextLength) model.contextLength = contextLength;
  // Only a cap that is actually tighter than the window is a separate fact.
  if (input && (!contextLength || input < contextLength)) model.maxInputTokens = input;
  const maxOutputTokens = tokens(limit.output);
  if (maxOutputTokens) model.maxOutputTokens = maxOutputTokens;
  if (raw.status === 'deprecated') model.deprecated = true;
  const pricing = readPricing(raw.cost);
  if (pricing) model.pricing = pricing;
  return model;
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
