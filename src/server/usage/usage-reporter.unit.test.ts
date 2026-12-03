import { describe, expect, it } from 'vitest';

import { buildTurnModelUsage, successfulTurnUsageReport } from './usage-reporter';

describe('successfulTurnUsageReport', () => {
  const base = {
    completedAt: '2026-12-01T10:00:00.000Z',
    turnId: 'turn-1',
    runtime: 'builtin',
    providerId: 'anthropic-sub',
    source: 'builtin-sdk-result' as const,
    usage: { model: 'claude-x', inputTokens: 0, outputTokens: 5 },
  };

  it('records only turns the adapter classified as successful', () => {
    expect(successfulTurnUsageReport({ ...base, succeeded: true })).toMatchObject({
      turnId: 'turn-1', providerId: 'anthropic-sub', completedAtMs: Date.parse(base.completedAt),
    });
    expect(successfulTurnUsageReport({ ...base, succeeded: false })).toBeNull();
    // idle without a completion instant is not success
    expect(successfulTurnUsageReport({ ...base, succeeded: true, completedAt: undefined })).toBeNull();
    expect(successfulTurnUsageReport({ ...base, succeeded: true, turnId: null })).toBeNull();
  });

  it('keeps an explicit 0 as 0 and never invents missing fields', () => {
    const [row] = successfulTurnUsageReport({ ...base, succeeded: true })!.models;
    expect(row).toEqual({ model: 'claude-x', inputTokens: 0, outputTokens: 5 });
    expect('cacheReadTokens' in row).toBe(false);
  });

  it('prefers the per-model breakdown and maps cache creation to cache write', () => {
    expect(buildTurnModelUsage({
      inputTokens: 9, outputTokens: 9,
      modelUsage: {
        'claude-a': { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 3 },
        'claude-b': { inputTokens: 4, outputTokens: 5 },
      },
    })).toEqual([
      { model: 'claude-a', inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 3 },
      { model: 'claude-b', inputTokens: 4, outputTokens: 5 },
    ]);
    expect(buildTurnModelUsage({ inputTokens: 1, outputTokens: 1 })).toEqual([]);
  });

  it('report payload carries only ids and numbers', () => {
    const report = successfulTurnUsageReport({ ...base, succeeded: true })!;
    const text = JSON.stringify(report);
    expect(Object.keys(report).sort()).toEqual(['completedAtMs', 'models', 'providerId', 'runtime', 'source', 'turnId']);
    expect(text).not.toMatch(/key|token"|secret|bearer|authorization/i);
  });
});
