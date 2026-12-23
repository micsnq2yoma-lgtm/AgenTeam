/**
 * Usage-ledger cost projection.
 *
 * Prices are never persisted in the ledger; this module derives them at read
 * time from the exact (Provider, model) catalog entry so a missing price shows
 * "unknown" rather than a fabricated $0. Subscription-billed runtimes
 * (Antigravity CLI) are explicitly separated from metered API spend: they keep
 * token line items but expose no dollar total.
 */
import { ANTIGRAVITY_CLI_PROVIDER_ID } from '../../shared/executionTarget';
import { lookupModelPricing } from '../utils/model-capabilities';
import type { ModelPriceRates } from '../utils/models-dev-catalog';

export type UsageCostLineItem =
  | 'input'
  | 'cache_read'
  | 'cache_write'
  | 'output'
  | 'thinking';

export type UsageBillingMode = 'metered' | 'subscription';

export interface UsageCostTokens {
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
}

export interface UsageCostRates extends ModelPriceRates {
  /** Optional explicit thinking rate; defaults to the output rate. */
  thinking?: number;
}

export interface UsageCostLine {
  tokens?: number;
  /** USD for this line; undefined when the rate is unknown or unbilled. */
  usd?: number;
}

export interface UsageCostBreakdown {
  billingMode: UsageBillingMode;
  currency: 'USD';
  lineItems: Record<UsageCostLineItem, UsageCostLine>;
  /** Undefined for subscription-billed or unpriced turns — never 0 by default. */
  totalUsd?: number;
}

const TOKENS_PER_MILLION = 1_000_000;

const LINE_ITEMS: readonly UsageCostLineItem[] = [
  'input',
  'cache_read',
  'cache_write',
  'output',
  'thinking',
];

const TOKEN_FIELD: Record<UsageCostLineItem, keyof UsageCostTokens> = {
  input: 'inputTokens',
  cache_read: 'cacheReadTokens',
  cache_write: 'cacheWriteTokens',
  output: 'outputTokens',
  thinking: 'thinkingTokens',
};

function tokenCount(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

function rateFor(
  lineItem: UsageCostLineItem,
  rates: UsageCostRates | undefined,
): number | undefined {
  if (!rates) return undefined;
  if (lineItem === 'input') return rates.input;
  if (lineItem === 'cache_read') return rates.cacheRead;
  if (lineItem === 'cache_write') return rates.cacheWrite;
  if (lineItem === 'output') return rates.output;
  return rates.thinking ?? rates.output;
}

/**
 * Pure Provider × line-item projection. `rates` are USD per 1M tokens.
 * Subscription mode forces every USD field (and the total) to undefined so
 * subscription usage can never be mixed into metered spend.
 */
export function computeUsageCost(input: {
  tokens: UsageCostTokens;
  rates?: UsageCostRates;
  billingMode?: UsageBillingMode;
}): UsageCostBreakdown {
  const billingMode = input.billingMode ?? 'metered';
  const lineItems = {} as Record<UsageCostLineItem, UsageCostLine>;
  let total = 0;
  let hasAnyPrice = false;

  for (const lineItem of LINE_ITEMS) {
    const tokens = tokenCount(input.tokens[TOKEN_FIELD[lineItem]]);
    const rate = billingMode === 'subscription'
      ? undefined
      : rateFor(lineItem, input.rates);
    const usd = tokens === undefined || rate === undefined
      ? undefined
      : (tokens / TOKENS_PER_MILLION) * rate;
    if (usd !== undefined) {
      total += usd;
      hasAnyPrice = true;
    }
    lineItems[lineItem] = {
      tokens,
      ...(usd !== undefined ? { usd } : {}),
    };
  }

  return {
    billingMode,
    currency: 'USD',
    lineItems,
    ...(hasAnyPrice ? { totalUsd: total } : {}),
  };
}

/**
 * Resolve the exact catalog price for a (Provider, model) before projecting.
 * Antigravity runs on the user's subscription, so its breakdown is explicitly
 * subscription-billed and never compared with metered API totals.
 */
export function computeProviderUsageCost(input: {
  providerId?: string | null;
  model?: string | null;
  runtime?: string | null;
  tokens: UsageCostTokens;
  rates?: UsageCostRates;
}): UsageCostBreakdown {
  const billingMode: UsageBillingMode = input.runtime === 'antigravity'
    || input.providerId === ANTIGRAVITY_CLI_PROVIDER_ID
    ? 'subscription'
    : 'metered';
  const rates = input.rates
    ?? (billingMode === 'metered'
      ? lookupModelPricing(input.providerId, input.model)
      : undefined);
  return computeUsageCost({ tokens: input.tokens, rates, billingMode });
}
