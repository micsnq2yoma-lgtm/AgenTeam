import { describe, expect, it } from 'vitest';

import {
  buildTurnModelUsage,
  successfulTurnUsageReport,
  terminalTurnUsageReport,
} from './usage-reporter';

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

  it('records failed and compaction terminals with their status', () => {
    const failed = terminalTurnUsageReport({
      ...base,
      status: 'failed',
      completedAt: '2026-12-01T10:00:05.000Z',
    });
    expect(failed).toMatchObject({
      status: 'failed',
      turnId: 'turn-1',
      completedAtMs: Date.parse('2026-12-01T10:00:05.000Z'),
    });
    expect(terminalTurnUsageReport({
      ...base,
      status: 'aborted',
      turnId: null,
    })).toBeNull();
    expect(terminalTurnUsageReport({
      ...base,
      status: 'compaction',
    })?.status).toBe('compaction');
  });

  it('subtracts Codex cached input before ledger pricing and keeps thinking separate', () => {
    expect(buildTurnModelUsage({
      model: 'gpt-5.3-codex',
      inputTokens: 100,
      outputTokens: 5,
      cacheReadTokens: 40,
      thinkingTokens: 7,
    }, undefined, 'codex')).toEqual([{
      model: 'gpt-5.3-codex',
      inputTokens: 60,
      outputTokens: 5,
      cacheReadTokens: 40,
      thinkingTokens: 7,
    }]);

    // Anthropic inputTokens are already non-cached.
    expect(buildTurnModelUsage({
      model: 'claude-x',
      inputTokens: 100,
      cacheReadTokens: 40,
    }, undefined, 'builtin')).toEqual([{
      model: 'claude-x',
      inputTokens: 100,
      cacheReadTokens: 40,
    }]);

    const [normalized] = successfulTurnUsageReport({
      ...base,
      runtime: 'codex',
      succeeded: true,
      usage: {
        model: 'gpt-5.3-codex',
        inputTokens: 100,
        outputTokens: 5,
        cacheReadTokens: 40,
      },
    })!.models;
    expect(normalized).toMatchObject({ inputTokens: 60, cacheReadTokens: 40 });
  });

  it('report payload carries only ids and numbers', () => {
    const report = successfulTurnUsageReport({ ...base, succeeded: true })!;
    const text = JSON.stringify(report);
    expect(Object.keys(report).sort()).toEqual(['completedAtMs', 'models', 'providerId', 'runtime', 'source', 'status', 'turnId']);
    expect(text).not.toMatch(/key|token"|secret|bearer|authorization/i);
  });
});

it.each(['builtin', 'claude-code', 'antigravity', 'codex'])('prices cache once for %s', runtime => {
  const usage = { inputTokens: runtime === 'codex' ? 12000 : 1000, cacheReadTokens: 4000, cacheCreationTokens: 7000 };
  expect(buildTurnModelUsage({ modelUsage: { m: usage } }, undefined, runtime))
    .toEqual([{ model: 'm', inputTokens: 1000, cacheReadTokens: 4000, cacheWriteTokens: 7000 }]);
});
