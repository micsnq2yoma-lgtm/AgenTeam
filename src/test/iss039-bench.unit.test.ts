import { describe, expect, it } from 'vitest';
import {
  buildAbbaSchedule,
  evaluateRegressionGate,
  MAX_LIVE_PAIRS,
  normalizeMetric,
  percentile,
  reconcileTurnCost,
  stratifiedPairedBootstrap,
  summarizeByRuntimeAndArm,
  type BenchSample,
} from '../../scripts/bench/iss039/metrics.mjs';
import { generateReplaySuite } from '../../scripts/bench/iss039/replay-suite.mjs';

function makeSample(overrides: Partial<BenchSample> = {}): BenchSample {
  return {
    pairId: 'pair-1',
    scenario: 'S1',
    runtimeGroup: 'codex-managed',
    arm: 'AT',
    success: true,
    isolationClean: true,
    promptDispatchedMs: 100,
    firstTextDeltaMs: 420,
    completedMs: 1200,
    ttftMs: 320,
    totalMs: 1100,
    billingMode: 'metered',
    usage: {
      inputTokens: 12_000,
      cacheReadTokens: 4_000,
      cacheWriteTokens: 7_000,
      outputTokens: 300,
      thinkingTokens: 0,
      inputIncludesCache: true,
    },
    ratesUsdPer1M: {
      input: 2.5,
      cacheRead: 0.25,
      cacheWrite: 2.5,
      output: 10.0,
    },
    auxTitleGen: null,
    ...overrides,
  };
}

describe('ISS-039 Stage 1 benchmark metrics & regression gate', () => {
  it('strictly distinguishes NA (null) from measured zero (0)', () => {
    expect(normalizeMetric(0)).toBe(0);
    expect(normalizeMetric(null)).toBeNull();
    expect(normalizeMetric(undefined)).toBeNull();
    expect(normalizeMetric('NA')).toBeNull();
    expect(normalizeMetric(Number.NaN)).toBeNull();

    expect(percentile([0, 0, 0, 20], 50)).toBe(0);
    expect(percentile([null, undefined, null], 95)).toBeNull();

    // Antigravity subscription runtime keeps token counts but exposes NA (null) USD, never $0.
    const agySample = makeSample({
      runtimeGroup: 'antigravity',
      billingMode: 'subscription',
      usage: {
        inputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        outputTokens: null,
        thinkingTokens: null,
        inputIncludesCache: false,
      },
      ratesUsdPer1M: null,
    });
    const agyCost = reconcileTurnCost(agySample);
    expect(agyCost.primaryUsd).toBeNull();
    expect(agyCost.totalWithAuxUsd).toBeNull();
    expect(agyCost.cacheReadRatio).toBeNull();

    // Cold S1 turn with measured 0 cacheReadTokens keeps 0 ratio, NOT NA.
    const coldZeroCache = makeSample({
      usage: {
        inputTokens: 1000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 100,
        thinkingTokens: 0,
        inputIncludesCache: true,
      },
    });
    const coldCost = reconcileTurnCost(coldZeroCache);
    expect(coldCost.cacheReadRatio).toBe(0);
    expect(coldCost.uncachedInputTokens).toBe(1000);
  });

  it('prevents double-adding OpenAI inclusive cacheWriteTokens and separates aux_title_gen spend', () => {
    // OpenAI example from advisory §5: I=12000 already includes R=4000 and W=7000 -> U=1000.
    const sample = makeSample({
      auxTitleGen: {
        triggered: true,
        inputTokens: 500,
        outputTokens: 20,
        usd: 0.00145,
        durationMs: 650,
      },
    });
    const cost = reconcileTurnCost(sample);
    expect(cost.uncachedInputTokens).toBe(1_000);
    // Primary USD: (1000*2.5 + 4000*0.25 + 7000*2.5 + 300*10) / 1e6 = (2500+1000+17500+3000)/1e6 = 0.024
    expect(cost.primaryUsd).toBeCloseTo(0.024, 6);
    expect(cost.auxTitleGenUsd).toBeCloseTo(0.00145, 6);
    expect(cost.totalWithAuxUsd).toBeCloseTo(0.02545, 6);
  });

  it('keeps codex-managed and codex-system-cli strictly separated in summaries', () => {
    const samples: BenchSample[] = [
      makeSample({ pairId: 'p1', runtimeGroup: 'codex-managed', arm: 'AT', ttftMs: 280 }),
      makeSample({ pairId: 'p2', runtimeGroup: 'codex-system-cli', arm: 'AT', ttftMs: 740 }),
    ];
    const summary = summarizeByRuntimeAndArm(samples);
    expect(summary['codex-managed']?.AT?.ttftP50Ms).toBe(280);
    expect(summary['codex-system-cli']?.AT?.ttftP50Ms).toBe(740);
    expect((summary as Record<string, unknown>)['codex']).toBeUndefined();
  });

  it('generates ABBA interleaved schedules and enforces hard live cap of 20 pairs', () => {
    expect(MAX_LIVE_PAIRS).toBe(20);
    const sched = buildAbbaSchedule(4);
    expect(sched).toEqual(['A', 'B', 'B', 'A', 'A', 'B', 'B', 'A']);
    expect(() => buildAbbaSchedule(21, { live: true })).toThrow(/MAX_LIVE_PAIRS|20/);
  });

  it('runs deterministic 10,000-iteration stratified paired bootstrap', () => {
    const pairs = Array.from({ length: 30 }, (_, idx) => ({
      scenario: (['S1', 'S2', 'S3', 'S4', 'S5'] as const)[idx % 5],
      baseline: 500 + (idx % 5) * 40,
      candidate: 420 + (idx % 5) * 40,
    }));
    const boot1 = stratifiedPairedBootstrap(pairs, { iterations: 10_000, seed: 42 });
    const boot2 = stratifiedPairedBootstrap(pairs, { iterations: 10_000, seed: 42 });
    expect(boot1).toEqual(boot2);
    expect(boot1.iterations).toBe(10_000);
    expect(boot1.meanDelta).toBeCloseTo(-80, 3);
    expect(boot1.ci95Low!).toBeLessThanOrEqual(boot1.meanDelta!);
    expect(boot1.ci95High!).toBeGreaterThanOrEqual(boot1.meanDelta!);
  });

  it('never blocks a cost-reducing toggle solely because cacheReadRatio dropped, but blocks quality/isolation/tail regressions', () => {
    // Advisory §12: deleting useless cached prompt reduces both cacheReadRatio AND costPerSuccessfulTask -> MUST PASS.
    const passVerdict = evaluateRegressionGate({
      baseline: {
        costPerSuccessfulTaskUsd: 0.030,
        ttftP50Ms: 500,
        ttftP95Ms: 850,
        totalLatencyP95Ms: 2400,
        qualityPassRate: 1.0,
        cacheReadRatio: 0.82,
        isolationClean: true,
      },
      candidate: {
        costPerSuccessfulTaskUsd: 0.021,
        ttftP50Ms: 470,
        ttftP95Ms: 810,
        totalLatencyP95Ms: 2200,
        qualityPassRate: 1.0,
        cacheReadRatio: 0.58, // lower cache read ratio, lower total cost!
        isolationClean: true,
      },
    });
    expect(passVerdict.passed).toBe(true);
    expect(passVerdict.blockers).toEqual([]);

    // Isolation violation or quality drop MUST block.
    const failVerdict = evaluateRegressionGate({
      baseline: {
        costPerSuccessfulTaskUsd: 0.030,
        ttftP50Ms: 500,
        ttftP95Ms: 850,
        totalLatencyP95Ms: 2400,
        qualityPassRate: 1.0,
        cacheReadRatio: 0.80,
        isolationClean: true,
      },
      candidate: {
        costPerSuccessfulTaskUsd: 0.028,
        ttftP50Ms: 500,
        ttftP95Ms: 1200, // >15% tail regression
        totalLatencyP95Ms: 2500,
        qualityPassRate: 0.90, // quality drop
        cacheReadRatio: 0.85,
        isolationClean: false, // polluted ~/.agenteam
      },
    });
    expect(failVerdict.passed).toBe(false);
    expect(failVerdict.blockers.length).toBeGreaterThanOrEqual(3);
  });

  it('generates a deterministic >=30-pair offline replay suite across S1..S5, 5 runtime groups, and N0/N1/AT arms', () => {
    const suite = generateReplaySuite({ pairsPerGroup: 35 });
    expect(suite.pairsPerGroup).toBe(35);
    const scenarios = new Set(suite.samples.map((s: BenchSample) => s.scenario));
    const groups = new Set(suite.samples.map((s: BenchSample) => s.runtimeGroup));
    const arms = new Set(suite.samples.map((s: BenchSample) => s.arm));

    expect([...scenarios].sort()).toEqual(['S1', 'S2', 'S3', 'S4', 'S5']);
    expect([...groups].sort()).toEqual([
      'antigravity',
      'builtin',
      'claude-code',
      'codex-managed',
      'codex-system-cli',
    ]);
    expect([...arms].sort()).toEqual(['AT', 'N0', 'N1']);
  });
});
