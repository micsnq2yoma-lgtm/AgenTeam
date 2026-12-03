import { describe, expect, it } from 'vitest';

import {
  normalizeClaudeRateLimitInfo,
  normalizeClaudeUsageResponse,
  normalizeCodexRateLimits,
  resolveExperimentalUsageMethod,
} from './quota-normalize';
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

describe('quota normalizers', () => {
  it('maps a Claude rate_limit_event (fraction, unix seconds) to percent and ms', () => {
    expect(normalizeClaudeRateLimitInfo({
      status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.834, resetsAt: 1_764_633_600,
      overageDisabledReason: 'out_of_credits',
    })).toEqual({
      providerId: 'anthropic-sub',
      source: 'claude-rate-limit-event',
      windows: [{ window: 'five_hour', utilization: 83.4, status: 'warning', resetsAtMs: 1_764_633_600_000 }],
    });
    expect(normalizeClaudeRateLimitInfo({ status: 'allowed' })).toBeNull();
    expect(normalizeClaudeRateLimitInfo(null)).toBeNull();
  });

  it('maps the experimental usage response only when plan limits apply', () => {
    expect(normalizeClaudeUsageResponse({ rate_limits_available: false, rate_limits: null })).toBeNull();
    expect(normalizeClaudeUsageResponse({
      subscription_type: 'max',
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 12, resets_at: '2026-12-01T12:00:00Z' },
        seven_day: { utilization: 100, resets_at: null },
        seven_day_opus: null,
      },
    })).toEqual({
      providerId: 'anthropic-sub',
      source: 'claude-usage-refresh',
      planType: 'max',
      windows: [
        { window: 'five_hour', utilization: 12, resetsAtMs: Date.parse('2026-12-01T12:00:00Z') },
        { window: 'seven_day', utilization: 100, status: 'rejected' },
      ],
    });
  });

  it('maps Codex 0.171.0 sparse rateLimits snapshots and drops account details', () => {
    const report = normalizeCodexRateLimits({
      rateLimits: {
        limitId: 'codex',
        planType: 'plus',
        primary: { usedPercent: 85, windowDurationMins: 300, resetsAt: 1_764_633_600 },
        secondary: { usedPercent: 10, windowDurationMins: 10_080 },
        credits: { balance: '12.00', hasCredits: true, unlimited: false },
      },
    });
    expect(report).toEqual({
      providerId: 'codex-sub',
      source: 'codex-rate-limits',
      planType: 'plus',
      windows: [
        { window: 'five_hour', utilization: 85, status: 'warning', resetsAtMs: 1_764_633_600_000, windowMinutes: 300 },
        { window: 'seven_day', utilization: 10, status: 'allowed', windowMinutes: 10_080 },
      ],
    });
    expect(JSON.stringify(report)).not.toContain('balance');
    expect(normalizeCodexRateLimits({ rateLimits: { primary: null } })).toBeNull();
  });

  it('finds the experimental usage method under its current or a renamed name', async () => {
    const current = { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => 'v1' };
    expect(await resolveExperimentalUsageMethod(current)?.()).toBe('v1');
    class Renamed { usage() { return Promise.resolve('v2'); } }
    expect(await resolveExperimentalUsageMethod(new Renamed())?.()).toBe('v2');
    expect(resolveExperimentalUsageMethod({ getContextUsage: () => 1 })).toBeUndefined();
  });
});
