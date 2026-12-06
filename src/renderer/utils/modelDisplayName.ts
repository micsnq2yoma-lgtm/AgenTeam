import {
  formatAntigravityModelDisplayName,
  splitAntigravityModelSlug,
} from '../../shared/antigravityModels';
import { findProviderModel, type Provider } from '../../shared/config-types';
import type { RuntimeModelInfo, RuntimeType } from '../../shared/types/runtime';
import { findAntigravityRuntimeModel } from './antigravityCatalog';

const KNOWN_BRAND_TOKENS: Readonly<Record<string, string>> = {
  gpt: 'GPT',
  glm: 'GLM',
  deepseek: 'DeepSeek',
  minimax: 'MiniMax',
  claude: 'Claude',
  gemini: 'Gemini',
  qwen: 'Qwen',
  kimi: 'Kimi',
  opus: 'Opus',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
  codex: 'Codex',
  pro: 'Pro',
  flash: 'Flash',
  mini: 'Mini',
  nano: 'Nano',
  max: 'Max',
  plus: 'Plus',
  turbo: 'Turbo',
  preview: 'Preview',
  thinking: 'Thinking',
  reasoning: 'Reasoning',
  chat: 'Chat',
  reasoner: 'Reasoner',
  orchestrator: 'Orchestrator',
  neon: 'Neon',
  carbon: 'Carbon',
  hydrogen: 'Hydrogen',
  argon: 'Argon',
};

const ANTIGRAVITY_SLUG_HINT_RE =
  /^(?:gemini-4-|gemini-pro-orchestrator|claude-(?:opus|sonnet)-5-5)/i;

const KNOWN_FAMILY_PREFIX_RE =
  /^(?:gpt-|claude-|gemini-|deepseek-|qwen-|kimi-|glm-|minimax-|o\d(?:[-.]|$))/i;

const KNOWN_SINGLE_ALIASES: Readonly<Record<string, string>> = {
  sonnet: 'Sonnet',
  opus: 'Opus',
  haiku: 'Haiku',
  default: 'Default',
};

function formatToken(token: string): string {
  const lower = token.toLowerCase();
  if (KNOWN_BRAND_TOKENS[lower]) return KNOWN_BRAND_TOKENS[lower];
  if (/^o\d/.test(lower)) return lower;
  if (/^v\d/i.test(token)) return `V${token.slice(1)}`;
  if (/^\d/.test(token)) return token;
  return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

/**
 * Format a raw model ID when the authoritative catalog has not yet loaded (or
 * does not contain the model). Preserves already human-cased labels and
 * arbitrary custom API model IDs verbatim, while cleanly formatting known
 * model families so cold startup never leaks bare lowercase slugs (e.g.
 * `gemini-4-neon-medium` → `Gemini 4 Neon`, `gpt-5.3-codex` → `GPT-5.3-Codex`,
 * `claude-sonnet-4-6` → `Claude Sonnet 4.6`).
 */
export function formatFallbackModelDisplayName(
  modelId: string | null | undefined,
  runtime?: RuntimeType,
): string {
  const trimmed = modelId?.trim();
  if (!trimmed) return '';

  if (
    runtime === 'antigravity'
    || ANTIGRAVITY_SLUG_HINT_RE.test(trimmed)
    || splitAntigravityModelSlug(trimmed).effort !== undefined
  ) {
    return formatAntigravityModelDisplayName(trimmed);
  }

  // Already has intentional mixed/upper casing (e.g. `Claude Sonnet 4.6`, `DeepSeek-V3.2`)
  if (/[A-Z]/.test(trimmed)) {
    return trimmed;
  }

  const singleAlias = KNOWN_SINGLE_ALIASES[trimmed.toLowerCase()];
  if (singleAlias) {
    return singleAlias;
  }

  // GPT family keeps OpenAI's canonical hyphenated casing (`GPT-5.4`, `GPT-5.3-Codex`)
  if (/^gpt-/i.test(trimmed)) {
    return trimmed
      .split('-')
      .filter(Boolean)
      .map(formatToken)
      .join('-');
  }

  // Claude versioned IDs (`claude-sonnet-4-6`, `claude-opus-4-6-20260101`)
  const claudeMatch = /^claude-([a-z]+)-(\d+)-(\d+)(?:-\d{8})?$/i.exec(trimmed);
  if (claudeMatch) {
    return `Claude ${formatToken(claudeMatch[1])} ${claudeMatch[2]}.${claudeMatch[3]}`;
  }

  // Only Title-Case known model families; keep custom API IDs (e.g. `explicit-api-model`) verbatim
  if (KNOWN_FAMILY_PREFIX_RE.test(trimmed) && trimmed.includes('-')) {
    return trimmed
      .split('-')
      .filter(Boolean)
      .map(formatToken)
      .join(' ');
  }

  return trimmed;
}

/**
 * Look up a model entry inside a runtime catalog (`antigravity`, `codex`,
 * `claude-code`) with exact match first, then case-insensitive match, and
 * Antigravity effort-suffix family folding.
 */
export function findRuntimeModel(
  models: readonly RuntimeModelInfo[] | null | undefined,
  selectedModel: string | null | undefined,
  runtime?: RuntimeType,
): RuntimeModelInfo | undefined {
  if (!models || models.length === 0) return undefined;
  if (runtime === 'antigravity') {
    return findAntigravityRuntimeModel(models, selectedModel);
  }
  const trimmed = selectedModel?.trim();
  if (!trimmed) {
    return models.find((m) => m.isCurrent) ?? models.find((m) => m.isDefault);
  }
  const exact = models.find((m) => m.value === trimmed);
  if (exact) return exact;
  const lower = trimmed.toLowerCase();
  return models.find((m) => m.value.toLowerCase() === lower);
}

/**
 * Resolve the authoritative display label for an Antigravity model trigger
 * button: always prefers the loaded catalog's `displayName`, and formats cold
 * slugs cleanly before the catalog finishes loading so casing never flickers.
 */
export function resolveAntigravityModelDisplayName(
  models: readonly RuntimeModelInfo[] | null | undefined,
  selectedModel: string | null | undefined,
  fallbackLabel: string,
): string {
  const hit = findAntigravityRuntimeModel(models, selectedModel);
  if (hit?.displayName) return hit.displayName;
  const trimmed = selectedModel?.trim();
  if (trimmed) return formatAntigravityModelDisplayName(trimmed);
  return fallbackLabel;
}

/**
 * Resolve the authoritative display label for any external CLI runtime
 * (`antigravity`, `codex`, `claude-code`).
 */
export function resolveRuntimeModelDisplayName(
  models: readonly RuntimeModelInfo[] | null | undefined,
  selectedModel: string | null | undefined,
  fallbackLabel: string,
  runtime?: RuntimeType,
): string {
  if (runtime === 'antigravity') {
    return resolveAntigravityModelDisplayName(models, selectedModel, fallbackLabel);
  }
  const hit = findRuntimeModel(models, selectedModel, runtime);
  if (hit) {
    return hit.displayName || hit.value;
  }
  const trimmed = selectedModel?.trim();
  if (trimmed) {
    return formatFallbackModelDisplayName(trimmed, runtime);
  }
  return fallbackLabel;
}

/**
 * Resolve the authoritative display label for a Product / Builtin / Managed
 * provider model, matching `provider.models` exact then case-insensitively and
 * aligning 100% with the `GroupedModelList` menu item text (`modelName || model`).
 */
export function resolveProviderModelDisplayName(
  provider: Provider | null | undefined,
  modelId: string | null | undefined,
  fallbackLabel = '',
): string {
  const trimmed = modelId?.trim();
  if (!trimmed) return fallbackLabel;
  const hit = findProviderModel(provider, trimmed);
  if (hit) {
    return hit.modelName || hit.model;
  }
  return formatFallbackModelDisplayName(trimmed);
}
