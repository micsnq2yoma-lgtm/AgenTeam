import { expect, it } from 'vitest';
import { normalizeUsage, diffUsageTotals } from './usage-utils';
import { buildTurnModelUsage } from '../usage/usage-reporter';

it('preserves missing ACP counters and measured zeros independently', () => {
  const usage = normalizeUsage({ model: 'agy', outputTokens: 0, cacheReadTokens: 0 });
  expect(buildTurnModelUsage(usage, undefined, 'antigravity')).toEqual([{ model: 'agy', outputTokens: 0, cacheReadTokens: 0 }]);
  expect(normalizeUsage({ model: 'agy' })?.outputTokens).toBeUndefined();
});

it('keeps an observed zero cache delta on resumed turns', () => {
  expect(diffUsageTotals({ cacheReadTokens: 40 }, { cacheReadTokens: 40 })?.cacheReadTokens).toBe(0);
});

it('rebases unknown legacy cache history without charging it on resume', () => {
  const current = { inputTokens: 1100, cacheReadTokens: 900, cacheCreationTokens: 50 };
  const first = diffUsageTotals({ inputTokens: 1000 }, current);
  expect(first?.inputTokens).toBe(100);
  expect(first?.cacheReadTokens).toBeUndefined();
  expect(first?.cacheCreationTokens).toBeUndefined();
  expect(diffUsageTotals(current, { inputTokens: 1200, cacheReadTokens: 940, cacheCreationTokens: 60 }))
    .toMatchObject({ inputTokens: 100, cacheReadTokens: 40, cacheCreationTokens: 10 });
});
