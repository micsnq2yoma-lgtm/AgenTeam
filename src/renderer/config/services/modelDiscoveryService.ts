/**
 * Model Discovery Service
 *
 * Fetches available models from provider APIs and parses the response
 * into a unified format. Supports both OpenAI and Anthropic response schemas.
 */

import { invoke } from '@tauri-apps/api/core';
import { apiPostJson } from '@/api/apiFetch';
import type { Provider, ModelEntity, ModelCategory } from '../types';
import { parseSupportedProtocols, TOKENDANCE_PROVIDER_ID, type ModelProtocol } from '../../../shared/tokendance';
import { OPENCODE_GO_PROVIDER_ID } from '../../../shared/opencode-go';

// ============= Types =============

/** Discovered model — temporary display type for the discovery panel */
export interface DiscoveredModel {
  id: string;
  displayName?: string;
  ownedBy?: string;
  contextLength?: number;
  maxOutputTokens?: number;
  supportsImage?: boolean;
  supportsVideo?: boolean;
  supportsReasoning?: boolean;
  /**
   * Complete input-modality list when the discovery API publishes one
   * (`input_modalities` / `architecture.input_modalities`). Preferred over the
   * boolean flags above, which can only approximate it.
   */
  inputModalities?: string[];
  status?: string;
  supportedProtocols?: ModelProtocol[];
  /**
   * models.dev catalog metadata (display only). Never persisted as provider
   * capability: a cross-provider fallback must not become a declared value.
   */
  catalog?: DiscoveredModelCatalogInfo;
}

/** USD per one million tokens (mirrors server `ModelPricing`). */
export interface CatalogModelPricing {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  tiers?: Array<{ aboveInputTokens: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number }>;
  source: 'modelsdev' | 'custom';
}

/** Wire shape of `POST /api/admin/model/catalog` entries (server `ModelsDevLookup`). */
export interface DiscoveredModelCatalogInfo {
  match: 'exact' | 'fallback';
  displayName?: string;
  releaseDate?: string;
  reasoning?: boolean;
  reasoningEfforts?: string[];
  inputModalities?: string[];
  contextLength?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  /** Exact matches only. Informational: deprecated models stay listed. */
  deprecated?: boolean;
  /** Exact matches only. */
  pricing?: CatalogModelPricing;
}

// ============= Fetching =============

/**
 * Fetch models from a provider via external HTTP.
 * - anthropic-api: Anthropic REST API (x-api-key auth)
 * - Other providers: OpenAI-compatible /v1/models (Bearer auth)
 * - anthropic-sub: not supported (no API key, SDK returns aliases not real model IDs)
 */
export async function fetchProviderModels(
  provider: Pick<Provider, 'id' | 'config' | 'modelListUrl'>,
  apiKey: string | undefined,
): Promise<DiscoveredModel[]> {
  const publicCatalog = provider.id === TOKENDANCE_PROVIDER_ID || provider.id === OPENCODE_GO_PROVIDER_ID;
  if (!apiKey && !publicCatalog) throw new Error('API Key is required');
  const url = resolveModelListUrl(provider);
  if (!url) throw new Error('No model list URL available for this provider');

  // Anthropic API: x-api-key auth + anthropic-version header + pagination
  const isAnthropicApi = provider.id === 'anthropic-api';

  const body = await invoke<unknown>('cmd_fetch_provider_models', {
    url: isAnthropicApi ? `${url}?limit=100` : url,
    providerId: provider.id,
    authHeaderName: publicCatalog ? null : isAnthropicApi ? 'x-api-key' : 'Authorization',
    authHeaderValue: publicCatalog ? null : isAnthropicApi ? apiKey : `Bearer ${apiKey}`,
    extraHeaders: isAnthropicApi ? { 'anthropic-version': '2023-06-01' } : null,
  });

  return parseModelsResponse(body);
}

export interface DiscoveredEmbeddingModel extends DiscoveredModel {
  category: 'embedding';
}

export function isTokenDanceConversationModel(model: DiscoveredModel): boolean {
  return Boolean(model.supportedProtocols?.length)
    && !/tts|ocr|embedding|rerank|^unifuncs-/i.test(model.id);
}

/** Classify a discovered model into `'chat' | 'embedding'`, ignoring other modalities. */
export function classifyDiscoveredModelCategory(model: DiscoveredModel): ModelCategory | undefined {
  if (/embedding/i.test(model.id)) {
    return 'embedding';
  }
  if (/tts|ocr|rerank|^unifuncs-/i.test(model.id)) {
    return undefined;
  }
  return 'chat';
}

/** Whether a discovered catalog entry is an embedding model. */
export function isEmbeddingDiscoveredModel(model: DiscoveredModel): boolean {
  return classifyDiscoveredModelCategory(model) === 'embedding';
}

/**
 * Runtime discovery path for embedding models.
 * Reuses the provider's `modelListUrl` without altering chat model discovery.
 */
export async function fetchProviderEmbeddingModels(
  provider: Pick<Provider, 'id' | 'config' | 'modelListUrl'>,
  apiKey: string | undefined,
): Promise<DiscoveredEmbeddingModel[]> {
  const models = await fetchProviderModels(provider, apiKey);
  return models
    .filter(isEmbeddingDiscoveredModel)
    .map((m) => ({ ...m, category: 'embedding' as const }));
}

/** Resolve the URL to fetch models from.
 *  Smart inference for custom providers based on base URL patterns:
 *  - .../anthropic → strip suffix, use .../v1/models (Anthropic path has no /v1/models)
 *  - .../v1        → append /models (avoid /v1/v1/models duplication)
 *  - other         → append /v1/models (default OpenAI convention)
 */
function resolveModelListUrl(provider: Pick<Provider, 'config' | 'modelListUrl'>): string | null {
  if (provider.modelListUrl) return provider.modelListUrl;
  const baseUrl = provider.config.baseUrl;
  if (!baseUrl) return null;
  const trimmed = baseUrl.replace(/\/+$/, '');

  if (/\/anthropic$/i.test(trimmed)) {
    return `${trimmed.slice(0, -'/anthropic'.length)}/v1/models`;
  }
  if (/\/v\d+$/i.test(trimmed)) {
    return `${trimmed}/models`;
  }
  return `${trimmed}/v1/models`;
}

// ============= Parsing =============

/** Parse raw API response into DiscoveredModel[] — auto-detects format */
export function parseModelsResponse(body: unknown): DiscoveredModel[] {
  if (!body || typeof body !== 'object') {
    throw new Error('Invalid model list response: expected an object with a data array');
  }
  const obj = body as Record<string, unknown>;
  if (obj.error != null || !Array.isArray(obj.data)) {
    // Do not echo an arbitrary upstream payload (it may contain credentials).
    throw new Error('Invalid model list response: expected a data array of models');
  }

  // OpenAI and Anthropic both return data[]. Validate each row independently;
  // a malformed first row must not hide the remaining valid models.
  const rawModels = obj.data.filter((model): model is Record<string, unknown> =>
    model != null && typeof model === 'object'
    && typeof model.id === 'string' && model.id.trim() !== '');
  if (obj.data.length > 0 && rawModels.length === 0) {
    throw new Error('Invalid model list response: no model IDs found');
  }
  return rawModels
    .map(mapRawToDiscovered)
    .filter(m => m.id !== '' && m.status !== 'Shutdown');
}

function mapRawToDiscovered(m: Record<string, unknown>): DiscoveredModel {
  const tokenLimits = asRecordOrUndef(m.token_limits);
  const topProvider = asRecordOrUndef(m.top_provider);
  const inputMods = Array.isArray(m.input_modalities) ? m.input_modalities : undefined;
  const arch = asRecordOrUndef(m.architecture);
  const archInputMods = Array.isArray(arch?.input_modalities) ? arch.input_modalities : undefined;
  const caps = asRecordOrUndef(m.capabilities);

  // Resolve capabilities — use || (not ??) for boolean-returning expressions
  // because Array.includes() returns false (not undefined) when item is absent,
  // and false ?? x evaluates to false, blocking the fallback.
  const supportsImage =
    toBoolOrUndef(m.supports_image_in) ||
    inputMods?.includes('image') ||
    archInputMods?.includes('image') ||
    toBoolOrUndef(asRecordOrUndef(caps?.image_input)?.supported) ||
    undefined;

  const supportsVideo =
    toBoolOrUndef(m.supports_video_in) ||
    inputMods?.includes('video') ||
    undefined;

  const supportsReasoning =
    toBoolOrUndef(m.supports_reasoning) ||
    toBoolOrUndef(caps?.reasoning) ||
    toBoolOrUndef(asRecordOrUndef(caps?.thinking)?.supported) ||
    undefined;

  return {
    id: normalizeModelId(String(m.id ?? '')),
    displayName: asStringOrUndef(m.display_name) ?? asStringOrUndef(m.name),
    ownedBy: asStringOrUndef(m.owned_by),
    // Context length: OpenAI extensions / Anthropic max_input_tokens / Volcengine token_limits
    contextLength:
      asNumberOrUndef(m.context_length) ??
      asNumberOrUndef(m.max_input_tokens) ??
      asNumberOrUndef(tokenLimits?.context_window),
    // Max output: Anthropic max_tokens / OpenRouter top_provider / Volcengine token_limits
    maxOutputTokens:
      asNumberOrUndef(m.max_tokens) ??
      asNumberOrUndef(topProvider?.max_completion_tokens) ??
      asNumberOrUndef(tokenLimits?.max_output_token_length),
    supportsImage,
    supportsVideo,
    supportsReasoning,
    inputModalities: readModalityList(inputMods) ?? readModalityList(archInputMods),
    status: asStringOrUndef(m.status),
    supportedProtocols: parseSupportedProtocols(m.supported_protocols),
  };
}

/** Gemini returns "models/gemini-2.5-flash" — strip the prefix */
function normalizeModelId(id: string): string {
  return id.replace(/^models\//, '');
}

/** Optional provider extensions are untrusted JSON, not typed SDK models. */
function asRecordOrUndef(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function asStringOrUndef(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Safely cast to boolean or undefined (avoids `0` / `""` leaking as valid) */
function toBoolOrUndef(v: unknown): boolean | undefined {
  if (v === true) return true;
  if (v === false) return false;
  return undefined;
}

/** A published modality list (lowercased, deduplicated); empty / invalid → undefined. */
function readModalityList(value: unknown[] | undefined): string[] | undefined {
  if (!value) return undefined;
  const kinds = new Set<string>();
  for (const item of value) {
    if (typeof item === 'string' && item.length > 0 && item.length <= 16) kinds.add(item.toLowerCase());
  }
  return kinds.size > 0 ? [...kinds] : undefined;
}

/** Safely cast to number or undefined */
function asNumberOrUndef(v: unknown): number | undefined {
  return typeof v === 'number' && v > 0 ? v : undefined;
}

// ============= Conversion =============

/**
 * Synthesize an `inputModalities` array from a DiscoveredModel's boolean
 * capability flags. Returns `undefined` when BOTH flags are undefined — the
 * discovery API didn't say either way, so we MUST stay in the optimistic
 * "default-allow" state instead of fabricating `['text']` (which would lock
 * the model to text-only and silently filter user images even on
 * vision-capable providers like GPT-4V whose discovery payload may not
 * surface `supportsImage`). When at least one flag is set we emit the full
 * array (always seeding `text` since every chat model accepts text).
 *
 * Shared by `toModelEntity` (persisted form) and `DiscoveredModelRow`
 * (preview UI) so they can't drift.
 */
export function synthesizeModalitiesFromDiscovered(d: DiscoveredModel): string[] | undefined {
  // A complete published list is authoritative over the boolean approximation.
  if (d.inputModalities) return d.inputModalities;
  // No capability information at all → leave undefined (optimistic).
  if (d.supportsImage === undefined && d.supportsVideo === undefined) {
    return undefined;
  }
  const mods: string[] = ['text'];
  if (d.supportsImage) mods.push('image');
  if (d.supportsVideo) mods.push('video');
  return mods;
}

/** Convert a discovered model to a persistable ModelEntity */
export function toModelEntity(d: DiscoveredModel, provider: Provider): ModelEntity {
  return {
    model: d.id,
    // The catalog name is cosmetic and user-editable, so it may seed the entry;
    // catalog capabilities are deliberately NOT persisted (see `catalog`).
    modelName: d.displayName ?? d.catalog?.displayName ?? d.id,
    modelSeries: provider.vendor.toLowerCase(),
    contextLength: d.contextLength,
    maxOutputTokens: d.maxOutputTokens,
    inputModalities: synthesizeModalitiesFromDiscovered(d),
    source: 'discovered',
    supportedProtocols: d.supportedProtocols,
  };
}

/**
 * Fill capability gaps on already-configured models from this provider's own
 * discovery response. Explicit/manual values remain authoritative. Returning
 * the original array when nothing changes lets callers avoid redundant writes
 * and discovery-refresh loops.
 */
export function enrichExistingModelsFromDiscovery(
  existing: ModelEntity[],
  discovered: DiscoveredModel[],
): ModelEntity[] {
  const discoveredById = new Map(discovered.map(model => [model.id, model]));
  let changed = false;
  const enriched = existing.map(model => {
    const match = discoveredById.get(model.model);
    if (!match) return model;
    const discoveredModalities = synthesizeModalitiesFromDiscovered(match);
    const contextLength = model.contextLength ?? match.contextLength;
    const maxOutputTokens = model.maxOutputTokens ?? match.maxOutputTokens;
    const inputModalities = model.inputModalities ?? discoveredModalities;
    if (
      contextLength === model.contextLength
      && maxOutputTokens === model.maxOutputTokens
      && inputModalities === model.inputModalities
    ) {
      return model;
    }
    changed = true;
    return {
      ...model,
      ...(contextLength !== undefined ? { contextLength } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(inputModalities !== undefined ? { inputModalities } : {}),
    };
  });
  return changed ? enriched : existing;
}

// ============= Catalog enrichment =============

/**
 * Attach models.dev metadata to a discovery result via the Global Sidecar
 * (`model/catalog` reads the Rust-maintained cache; no network). Best effort:
 * any failure returns the discovery result unchanged.
 */
export async function attachCatalogInfo(
  providerId: string,
  models: DiscoveredModel[],
): Promise<DiscoveredModel[]> {
  if (models.length === 0) return models;
  let entries: Record<string, DiscoveredModelCatalogInfo> | undefined;
  try {
    const response = await apiPostJson<{
      success?: boolean;
      data?: { entries?: Record<string, DiscoveredModelCatalogInfo> };
    }>('/api/admin/model/catalog', { providerId, models: models.map(model => model.id) });
    entries = response?.success ? response.data?.entries : undefined;
  } catch {
    return models;
  }
  if (!entries || typeof entries !== 'object') return models;
  const lookup = entries;
  return models.map(model => {
    const catalog = Object.prototype.hasOwnProperty.call(lookup, model.id) ? lookup[model.id] : undefined;
    return catalog && typeof catalog === 'object' ? { ...model, catalog } : model;
  });
}

/**
 * Newest release first; models without a catalog release date keep their
 * discovery order after the dated ones (stable sort).
 */
export function sortDiscoveredByReleaseDate(models: DiscoveredModel[]): DiscoveredModel[] {
  return models
    .map((model, index) => ({ model, index }))
    .sort((a, b) => {
      const left = a.model.catalog?.releaseDate;
      const right = b.model.catalog?.releaseDate;
      if (left && right && left !== right) return left < right ? 1 : -1;
      if (left && !right) return -1;
      if (!left && right) return 1;
      return a.index - b.index;
    })
    .map(entry => entry.model);
}

// ============= Helpers =============

/** Format token count for display: 128000 → "128K", 1000000 → "1M" */
export function formatTokenCount(count: number): string {
  if (count >= 1_000_000) {
    const m = count / 1_000_000;
    return m % 1 === 0 ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (count >= 1_000) {
    const k = count / 1_000;
    return k % 1 === 0 ? `${k}K` : `${k.toFixed(1)}K`;
  }
  return String(count);
}

/** Check if a provider supports model discovery */
export function supportsModelDiscovery(provider: Provider): boolean {
  // Subscription has no API key for REST API
  if (provider.type === 'subscription') return false;
  // MiniMax has no model list endpoint
  if (provider.id === 'minimax') return false;
  // Coding Plan: coding.dashscope.aliyuncs.com has no /models endpoint, and the
  // sk-sp-* key is rejected by the regular dashscope.aliyuncs.com endpoint
  if (provider.id === 'aliyun-bailian-coding') return false;
  return true;
}
