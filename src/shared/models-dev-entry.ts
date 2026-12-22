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

// Largest public windows are ~10M; anything above this is bogus data.
const MAX_PLAUSIBLE_TOKENS = 20_000_000;
// A per-million-token price above this is a data error, not a real price.
const MAX_PLAUSIBLE_PRICE = 10_000;
// models.dev `type` values that are not chat models (image/embedding/...).
const CHAT_TYPES = new Set(['chat']);
const MAX_LIST_ITEMS = 16;

export function asRecord(value: unknown): Record<string, unknown> | undefined {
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

export function text(value: unknown, maxLength = 200): string | undefined {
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

export function readModel(id: string, value: unknown): ModelsDevModel | undefined {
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
