import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  lookupModelPricing: vi.fn(),
}));

vi.mock('../utils/model-capabilities', () => ({
  lookupModelPricing: mocks.lookupModelPricing,
}));

import { computeProviderUsageCost, computeUsageCost } from './cost-breakdown';

const rates = {
  input: 3,
  output: 15,
  cacheRead: 0.3,
  cacheWrite: 3.75,
};

describe('usage cost breakdown', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.lookupModelPricing.mockReturnValue(rates);
  });

  it('projects Provider × line item at USD per 1M tokens', () => {
    const cost = computeUsageCost({
      rates,
      tokens: {
        inputTokens: 1_000_000,
        outputTokens: 2_000_000,
        cacheReadTokens: 500_000,
        cacheWriteTokens: 100_000,
        thinkingTokens: 200_000,
      },
    });

    expect(cost.billingMode).toBe('metered');
    expect(cost.lineItems.input.usd).toBeCloseTo(3, 12);
    expect(cost.lineItems.output.usd).toBeCloseTo(30, 12);
    expect(cost.lineItems.cache_read.usd).toBeCloseTo(0.15, 12);
    expect(cost.lineItems.cache_write.usd).toBeCloseTo(0.375, 12);
    // Thinking has no catalog rate of its own; it bills at the output rate.
    expect(cost.lineItems.thinking.usd).toBeCloseTo(3, 12);
    expect(cost.totalUsd).toBeCloseTo(36.525, 12);
  });

  it('keeps unknown prices undefined instead of inventing $0', () => {
    const cost = computeUsageCost({
      tokens: { inputTokens: 10, outputTokens: 5 },
    });
    expect(cost.billingMode).toBe('metered');
    expect(cost.lineItems.input).toEqual({ tokens: 10 });
    expect(cost.lineItems.output).toEqual({ tokens: 5 });
    expect(cost.totalUsd).toBeUndefined();
  });

  it('separates Antigravity subscription usage from metered API totals', () => {
    const cost = computeProviderUsageCost({
      providerId: 'antigravity-cli',
      model: 'gemini-4-neon',
      runtime: 'antigravity',
      tokens: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    });

    expect(cost.billingMode).toBe('subscription');
    expect(cost.lineItems.input).toEqual({ tokens: 1_000_000 });
    expect(cost.lineItems.output).toEqual({ tokens: 1_000_000 });
    expect(cost.totalUsd).toBeUndefined();
    expect(mocks.lookupModelPricing).not.toHaveBeenCalled();
  });

  it('looks up the exact provider/model price for metered runtimes', () => {
    computeProviderUsageCost({
      providerId: 'anthropic',
      model: 'claude-x',
      runtime: 'builtin',
      tokens: { inputTokens: 1_000_000 },
    });

    expect(mocks.lookupModelPricing).toHaveBeenCalledWith('anthropic', 'claude-x');
  });
});

it('keeps absent subscription usage unmeasured and real zeros visible', () => {
  const cost = computeUsageCost({ billingMode: 'subscription', tokens: { outputTokens: 0 } });
  expect(cost.lineItems.input.tokens).toBeUndefined();
  expect(cost.lineItems.output.tokens).toBe(0);
});
