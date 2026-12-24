import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
import * as liveSampler from '../../scripts/bench/iss039/live-sampler.mjs';
import * as benchRunner from '../../scripts/bench/iss039/run.mjs';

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

  // --- P1-1: fixture_only tagging ---
  it('P1-1: marks replay suite and every replay sample explicitly as fixture_only', () => {
    const suite = generateReplaySuite({ pairsPerGroup: 30 }) as unknown as {
      mode: string;
      dataKind?: string;
      samples: Array<{ dataKind?: string }>;
    };
    expect(suite.mode).toBe('replay');
    expect(suite.dataKind).toBe('fixture_only');
    expect(suite.samples.every((s) => s.dataKind === 'fixture_only')).toBe(true);
  });

  // --- P1-2: isolated CLI env & real ~/.agenteam directory snapshot verification ---
  it('P1-2: isolates CLI config/cache/home env vars and verifies real data dir snapshot', () => {
    const sampler = liveSampler as unknown as {
      buildIsolatedCliEnv?: (opts: { baseEnv: NodeJS.ProcessEnv; scratchRoot: string }) => NodeJS.ProcessEnv;
      snapshotDirState?: (dirPath: string) => unknown;
      verifyIsolation?: (opts: {
        realDataDirPath: string;
        beforeSnapshot: unknown;
        afterSnapshot: unknown;
        remainingPidsCount: number;
        sandboxExecuted: boolean;
      }) => {
        isolationClean: boolean;
        realDataDirUnchanged: boolean;
        sandboxExecuted: boolean;
      };
    };

    expect(typeof sampler.buildIsolatedCliEnv).toBe('function');
    expect(typeof sampler.snapshotDirState).toBe('function');
    expect(typeof sampler.verifyIsolation).toBe('function');

    const scratch = mkdtempSync(join(tmpdir(), 'iss039-p1-2-'));
    const fakeRealDir = join(scratch, 'fake-real-agenteam');
    try {
      const env = sampler.buildIsolatedCliEnv!({
        baseEnv: {
          PATH: process.env.PATH,
          CLAUDE_CONFIG_DIR: 'C:\\real\\.claude',
          CODEX_HOME: 'C:\\real\\.codex',
          XDG_CONFIG_HOME: 'C:\\real\\xdg-config',
          XDG_CACHE_HOME: 'C:\\real\\xdg-cache',
          AGENTEAM_DATA_DIR: fakeRealDir,
        },
        scratchRoot: scratch,
      });

      expect(env.CLAUDE_CONFIG_DIR).toContain(scratch);
      expect(env.CODEX_HOME).toContain(scratch);
      expect(env.XDG_CONFIG_HOME).toContain(scratch);
      expect(env.XDG_CACHE_HOME).toContain(scratch);
      expect(env.AGENTEAM_DATA_DIR).toContain(scratch);
      expect(env.CLAUDE_CONFIG_DIR).not.toBe('C:\\real\\.claude');
      expect(env.CODEX_HOME).not.toBe('C:\\real\\.codex');

      // Snapshot before/after detects mutation to real data dir even when PIDs are empty.
      const snapBefore = sampler.snapshotDirState!(fakeRealDir);
      writeFileSync(join(scratch, 'unrelated.txt'), 'ok', 'utf8');
      const snapUnchanged = sampler.snapshotDirState!(fakeRealDir);
      const cleanCheck = sampler.verifyIsolation!({
        realDataDirPath: fakeRealDir,
        beforeSnapshot: snapBefore,
        afterSnapshot: snapUnchanged,
        remainingPidsCount: 0,
        sandboxExecuted: false,
      });
      expect(cleanCheck.realDataDirUnchanged).toBe(true);
      expect(cleanCheck.isolationClean).toBe(true);
      expect(cleanCheck.sandboxExecuted).toBe(false);

      // Mutate fakeRealDir -> must report realDataDirUnchanged=false & isolationClean=false.
      const dirForMutation = mkdtempSync(join(tmpdir(), 'iss039-p1-2-mut-'));
      try {
        const beforeMut = sampler.snapshotDirState!(dirForMutation);
        writeFileSync(join(dirForMutation, 'polluted.json'), '{}', 'utf8');
        const afterMut = sampler.snapshotDirState!(dirForMutation);
        const dirtyCheck = sampler.verifyIsolation!({
          realDataDirPath: dirForMutation,
          beforeSnapshot: beforeMut,
          afterSnapshot: afterMut,
          remainingPidsCount: 0,
          sandboxExecuted: false,
        });
        expect(dirtyCheck.realDataDirUnchanged).toBe(false);
        expect(dirtyCheck.isolationClean).toBe(false);
      } finally {
        rmSync(dirForMutation, { recursive: true, force: true });
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  // --- P1-3: never coerce missing token/aux/cost fields to 0; align mean numerator/denominator ---
  it('P1-3: returns NA (null) when any required token field or triggered aux cost is missing, and aligns summary denominators', () => {
    // Missing outputTokens must NOT coerce to 0 and return a partial USD cost.
    const missingOutput = makeSample({
      usage: {
        inputTokens: 1000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: null,
        thinkingTokens: 0,
        inputIncludesCache: false,
      },
    });
    const missingOutputCost = reconcileTurnCost(missingOutput);
    expect(missingOutputCost.primaryUsd).toBeNull();
    expect(missingOutputCost.totalWithAuxUsd).toBeNull();

    // Missing cacheWriteTokens must NOT coerce to 0 for pricing.
    const missingCacheWrite = makeSample({
      usage: {
        inputTokens: 12_000,
        cacheReadTokens: 4_000,
        cacheWriteTokens: null,
        outputTokens: 300,
        thinkingTokens: 0,
        inputIncludesCache: true,
      },
    });
    const missingCacheWriteCost = reconcileTurnCost(missingCacheWrite);
    expect(missingCacheWriteCost.primaryUsd).toBeNull();
    expect(missingCacheWriteCost.totalWithAuxUsd).toBeNull();

    // Triggered auxTitleGen with null usd must make totalWithAuxUsd null (NA), never +0.
    const missingAuxUsd = makeSample({
      auxTitleGen: {
        triggered: true,
        inputTokens: 500,
        outputTokens: 20,
        usd: null,
        durationMs: 400,
      },
    });
    const missingAuxCost = reconcileTurnCost(missingAuxUsd);
    expect(missingAuxCost.primaryUsd).toBeCloseTo(0.024, 6);
    expect(missingAuxCost.auxTitleGenUsd).toBeNull();
    expect(missingAuxCost.totalWithAuxUsd).toBeNull();

    // Summary denominator must match valid metered successful samples (NOT all successful samples).
    const pricedSample = makeSample({ pairId: 'p-priced', runtimeGroup: 'claude-code', arm: 'N0' });
    const unpricedSample = makeSample({
      pairId: 'p-unpriced',
      runtimeGroup: 'claude-code',
      arm: 'N0',
      ratesUsdPer1M: null,
    });
    const summary = summarizeByRuntimeAndArm([pricedSample, unpricedSample]);
    // pricedSample cost is 0.024; if divided by 2 successful tasks it would wrongly become 0.012.
    expect(summary['claude-code']?.N0?.costPerSuccessfulTaskUsd).toBeCloseTo(0.024, 6);
  });

  // --- P1-4: real delta-only TTFT, content quality check, and excluding skipped slots from sampleCount ---
  it('P1-4: records TTFT only on real text delta events, validates output text quality, and excludes skipped slots from sampleCount', () => {
    const sampler = liveSampler as unknown as {
      parseClaudeStreamLine?: (line: string) => { hasTextDelta: boolean; textChunk?: string };
      parseCodexJsonLine?: (line: string) => { hasTextDelta: boolean; textChunk?: string };
      evaluateOutputQuality?: (outputText: string) => boolean;
    };

    expect(typeof sampler.parseClaudeStreamLine).toBe('function');
    expect(typeof sampler.parseCodexJsonLine).toBe('function');
    expect(typeof sampler.evaluateOutputQuality).toBe('function');

    // Claude: full assistant/result messages are NOT streaming first_text_delta events.
    const ccAssistant = sampler.parseClaudeStreamLine!(
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'OK' }] } }),
    );
    expect(ccAssistant.hasTextDelta).toBe(false);
    const ccDelta = sampler.parseClaudeStreamLine!(
      JSON.stringify({
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: 'OK' },
      }),
    );
    expect(ccDelta.hasTextDelta).toBe(true);

    // Codex: item.completed is NOT a streaming first_text_delta event.
    const cxCompleted = sampler.parseCodexJsonLine!(
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'OK' } }),
    );
    expect(cxCompleted.hasTextDelta).toBe(false);
    const cxDelta = sampler.parseCodexJsonLine!(
      JSON.stringify({ type: 'message.delta', delta: 'OK' }),
    );
    expect(cxDelta.hasTextDelta).toBe(true);

    // Quality check requires actual expected text ("OK"), not arbitrary text or empty string.
    expect(sampler.evaluateOutputQuality!('OK')).toBe(true);
    expect(sampler.evaluateOutputQuality!('  OK.\n')).toBe(true);
    expect(sampler.evaluateOutputQuality!('')).toBe(false);
    expect(sampler.evaluateOutputQuality!('I cannot comply with that request.')).toBe(false);

    // Skipped / unexecuted placeholder slots must NOT inflate sampleCount.
    const skippedPlaceholder = {
      ...makeSample({
        pairId: 'p-skip',
        runtimeGroup: 'builtin',
        arm: 'AT',
        success: false,
        ttftMs: null,
        totalMs: null,
        ratesUsdPer1M: null,
        naReason: 'requires_qa_sandbox_provider_credentials',
      }),
      skipped: true,
    } as BenchSample;
    const summary = summarizeByRuntimeAndArm([skippedPlaceholder]) as Record<
      string,
      Record<string, { sampleCount: number; skippedCount?: number; qualityPassRate: number | null }>
    >;
    expect(summary.builtin?.AT?.sampleCount).toBe(0);
    expect(summary.builtin?.AT?.skippedCount).toBe(1);
    expect(summary.builtin?.AT?.qualityPassRate).toBeNull();
  });

  // --- P1-5: zero-baseline regression gate & run.mjs --compare CLI wiring ---
  it('P1-5: blocks 0 -> >0 regressions in evaluateRegressionGate and wires --compare into run.mjs', () => {
    const zeroToPositive = evaluateRegressionGate({
      baseline: {
        costPerSuccessfulTaskUsd: 0,
        ttftP50Ms: 0,
        ttftP95Ms: 0,
        totalLatencyP95Ms: 0,
        qualityPassRate: 1.0,
        cacheReadRatio: 0,
        isolationClean: true,
      },
      candidate: {
        costPerSuccessfulTaskUsd: 1.0,
        ttftP50Ms: 500,
        ttftP95Ms: 999,
        totalLatencyP95Ms: 1200,
        qualityPassRate: 1.0,
        cacheReadRatio: 0,
        isolationClean: true,
      },
    });
    expect(zeroToPositive.passed).toBe(false);
    expect(zeroToPositive.blockers.some((b) => b.startsWith('cost_regression'))).toBe(true);
    expect(zeroToPositive.blockers.some((b) => b.startsWith('ttft_p95_regression'))).toBe(true);
    expect(zeroToPositive.blockers.some((b) => b.startsWith('tail_latency_p95_regression'))).toBe(true);

    // Zero -> zero must still pass.
    const zeroToZero = evaluateRegressionGate({
      baseline: {
        costPerSuccessfulTaskUsd: 0,
        ttftP50Ms: 0,
        ttftP95Ms: 0,
        totalLatencyP95Ms: 0,
        qualityPassRate: 1.0,
        cacheReadRatio: 0,
        isolationClean: true,
      },
      candidate: {
        costPerSuccessfulTaskUsd: 0,
        ttftP50Ms: 0,
        ttftP95Ms: 0,
        totalLatencyP95Ms: 0,
        qualityPassRate: 1.0,
        cacheReadRatio: 0,
        isolationClean: true,
      },
    });
    expect(zeroToZero.passed).toBe(true);

    // End-to-end run.mjs --compare wiring test: baseline with 0 cost/latency vs replay candidate (>0) MUST block.
    const tmpDir = mkdtempSync(join(tmpdir(), 'iss039-compare-'));
    try {
      const baselineSummaryPath = join(tmpDir, 'baseline-summary.json');
      const zeroArm = {
        sampleCount: 30,
        successCount: 30,
        qualityPassRate: 1,
        isolationClean: true,
        ttftP50Ms: 0,
        ttftP95Ms: 0,
        totalLatencyP50Ms: 0,
        totalLatencyP95Ms: 0,
        costPerSuccessfulTaskUsd: 0,
        avgPrimaryUsd: 0,
        avgAuxTitleGenUsd: 0,
        cacheReadRatio: 0,
      };
      writeFileSync(
        baselineSummaryPath,
        JSON.stringify({
          replay: {
            builtin: { N0: zeroArm, N1: zeroArm, AT: zeroArm },
          },
        }),
        'utf8',
      );

      const outDir = join(tmpDir, 'out');
      const runScript = resolve(process.cwd(), 'scripts/bench/iss039/run.mjs');
      let exitCode = 0;
      try {
        execFileSync(
          process.execPath,
          [runScript, '--mode', 'replay', '--pairs', '30', '--bootstrap', '200', '--out-dir', outDir, '--compare', baselineSummaryPath],
          { encoding: 'utf8', stdio: 'pipe' },
        );
      } catch (err) {
        exitCode = (err as { status?: number }).status ?? 1;
      }
      expect(exitCode).not.toBe(0);
      const verdictPath = join(outDir, 'gate-verdict.json');
      expect(existsSync(verdictPath)).toBe(true);
      const verdict = JSON.parse(readFileSync(verdictPath, 'utf8')) as {
        passed: boolean;
        groups: Record<string, Record<string, { passed: boolean; blockers: string[] }>>;
      };
      expect(verdict.passed).toBe(false);
      expect(verdict.groups.builtin?.AT?.passed).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // --- P1-2 follow-up: recursive deep file mutation & fail-closed snapshot error ---
  it('P1-2 (deep mutation): detects in-place mutation of an existing nested file even when top-level dir mtime is unchanged', () => {
    const sampler = liveSampler as unknown as {
      snapshotDirState: (dirPath: string) => { ok?: boolean; entries?: string[] };
      verifyIsolation: (opts: {
        realDataDirPath: string;
        beforeSnapshot: unknown;
        afterSnapshot: unknown;
        remainingPidsCount: number;
        sandboxExecuted: boolean;
      }) => { isolationClean: boolean; realDataDirUnchanged: boolean };
    };

    const root = mkdtempSync(join(tmpdir(), 'iss039-p1-2-deep-'));
    try {
      const nestedDir = join(root, 'sessions', 'team-a', 'sub');
      mkdirSync(nestedDir, { recursive: true });
      const deepFile = join(nestedDir, 'state.json');
      writeFileSync(deepFile, '{"v":1}', 'utf8');

      const before = sampler.snapshotDirState(root);
      // Modify the existing nested file in place (changes size & deep file mtime, leaves root mtime intact).
      writeFileSync(deepFile, '{"v":2,"mutated":true}', 'utf8');
      const after = sampler.snapshotDirState(root);

      const check = sampler.verifyIsolation({
        realDataDirPath: root,
        beforeSnapshot: before,
        afterSnapshot: after,
        remainingPidsCount: 0,
        sandboxExecuted: false,
      });
      expect(check.realDataDirUnchanged).toBe(false);
      expect(check.isolationClean).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P1-2 (fail-closed): returns isolationClean=false when before and after snapshots both fail', () => {
    const sampler = liveSampler as unknown as {
      snapshotDirState: (dirPath: string) => { ok?: boolean; error?: string | null };
      verifyIsolation: (opts: {
        realDataDirPath: string;
        beforeSnapshot: unknown;
        afterSnapshot: unknown;
        remainingPidsCount: number;
        sandboxExecuted: boolean;
      }) => { isolationClean: boolean; realDataDirUnchanged: boolean };
    };

    // Pass a regular file path instead of a directory so readdirSync throws ENOTDIR in both snapshots.
    const root = mkdtempSync(join(tmpdir(), 'iss039-p1-2-err-'));
    try {
      const notADir = join(root, 'plain-file.txt');
      writeFileSync(notADir, 'not a dir', 'utf8');

      const beforeErr = sampler.snapshotDirState(notADir);
      const afterErr = sampler.snapshotDirState(notADir);

      expect(beforeErr.ok).toBe(false);
      expect(afterErr.ok).toBe(false);

      const check = sampler.verifyIsolation({
        realDataDirPath: notADir,
        beforeSnapshot: beforeErr,
        afterSnapshot: afterErr,
        remainingPidsCount: 0,
        sandboxExecuted: false,
      });
      expect(check.realDataDirUnchanged).toBe(false);
      expect(check.isolationClean).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P1-2 (non-ENOENT root stat error): fails closed instead of swallowing root errors via existsSync', () => {
    const sampler = liveSampler as unknown as {
      snapshotDirState: (dirPath: string) => { ok: boolean; exists: boolean; error: string | null };
      verifyIsolation: (opts: {
        realDataDirPath: string;
        beforeSnapshot: unknown;
        afterSnapshot: unknown;
        remainingPidsCount: number;
        sandboxExecuted: boolean;
      }) => { isolationClean: boolean; realDataDirUnchanged: boolean };
    };

    // Null-byte path causes existsSync() to swallow the error as `false`, whereas lstatSync()
    // deterministically throws ERR_INVALID_ARG_VALUE (non-ENOENT) across Windows and POSIX.
    const invalidRootPath = join(tmpdir(), 'iss039-invalid\0root');
    const before = sampler.snapshotDirState(invalidRootPath);
    const after = sampler.snapshotDirState(invalidRootPath);

    expect(before.ok).toBe(false);
    expect(after.ok).toBe(false);
    expect(before.error).toBeTruthy();

    const check = sampler.verifyIsolation({
      realDataDirPath: invalidRootPath,
      beforeSnapshot: before,
      afterSnapshot: after,
      remainingPidsCount: 0,
      sandboxExecuted: false,
    });
    expect(check.realDataDirUnchanged).toBe(false);
    expect(check.isolationClean).toBe(false);
  });

  // --- Final regression gate hardening (3 P1 bypass fixes) ---
  it('P1-gate-1: blocks when candidate is missing a required baseline cell instead of silently skipping it', () => {
    const runner = benchRunner as unknown as {
      compareSummariesWithGate: (
        base: Record<string, Record<string, unknown>>,
        cand: Record<string, Record<string, unknown>>,
      ) => {
        passed: boolean;
        blockers: string[];
        groups: Record<string, Record<string, { passed: boolean; blockers: string[] }>>;
      };
    };

    const goodCell = {
      sampleCount: 30,
      successCount: 30,
      qualityPassRate: 1.0,
      isolationClean: true,
      ttftP50Ms: 300,
      ttftP95Ms: 450,
      totalLatencyP50Ms: 900,
      totalLatencyP95Ms: 1200,
      costPerSuccessfulTaskUsd: 0.02,
      avgPrimaryUsd: 0.02,
      avgAuxTitleGenUsd: 0,
      cacheReadRatio: 0.5,
    };

    const verdict = runner.compareSummariesWithGate(
      { builtin: { N0: goodCell, AT: goodCell } },
      { builtin: { N0: goodCell } }, // AT cell missing!
    );
    expect(verdict.passed).toBe(false);
    expect(verdict.groups.builtin?.N0?.passed).toBe(true);
    expect(verdict.groups.builtin?.AT?.passed).toBe(false);
    expect(verdict.blockers.some((b) => b.includes('builtin/AT') && b.includes('missing_candidate_cell'))).toBe(true);
  });

  it('P1-gate-2: blocks when baseline has valid numeric metrics but candidate degrades to NA (null)', () => {
    const degraded = evaluateRegressionGate({
      baseline: {
        costPerSuccessfulTaskUsd: 0.025,
        ttftP50Ms: 400,
        ttftP95Ms: 650,
        totalLatencyP95Ms: 1800,
        qualityPassRate: 1.0,
        cacheReadRatio: 0.6,
        isolationClean: true,
      },
      candidate: {
        costPerSuccessfulTaskUsd: null,
        ttftP50Ms: null,
        ttftP95Ms: null,
        totalLatencyP95Ms: null,
        qualityPassRate: null,
        cacheReadRatio: null,
        isolationClean: true,
      },
    });
    expect(degraded.passed).toBe(false);
    expect(degraded.blockers.some((b) => b.includes('quality') && b.includes('degraded_to_na'))).toBe(true);
    expect(degraded.blockers.some((b) => b.includes('cost') && b.includes('degraded_to_na'))).toBe(true);
    expect(degraded.blockers.some((b) => b.includes('ttft_p95') && b.includes('degraded_to_na'))).toBe(true);
    expect(degraded.blockers.some((b) => b.includes('tail_latency_p95') && b.includes('degraded_to_na'))).toBe(true);
  });

  it('P1-gate-3: in both mode splits fixtureGate and liveGate and never lets fixture PASS mask live isolation/sampling failure', () => {
    const runner = benchRunner as unknown as {
      evaluateCompareVerdict?: (opts: {
        mode: string;
        compareSource?: string | null;
        baselineRaw: Record<string, unknown>;
        replaySummary: Record<string, unknown> | null;
        liveSummary: Record<string, unknown> | null;
        liveIsolationCheck: { isolationClean: boolean; realDataDirUnchanged: boolean } | null;
      }) => {
        passed: boolean;
        fixtureGate: { passed: boolean; status: string } | null;
        liveGate: { passed: boolean; status: string; blockers: string[] } | null;
      };
    };

    expect(typeof runner.evaluateCompareVerdict).toBe('function');

    const goodCell = {
      sampleCount: 30,
      successCount: 30,
      qualityPassRate: 1.0,
      isolationClean: true,
      ttftP50Ms: 300,
      ttftP95Ms: 450,
      totalLatencyP50Ms: 900,
      totalLatencyP95Ms: 1200,
      costPerSuccessfulTaskUsd: 0.02,
      avgPrimaryUsd: 0.02,
      avgAuxTitleGenUsd: 0,
      cacheReadRatio: 0.5,
    };

    // Case A: fixtureGate passes, but live isolation check fails -> overall MUST FAIL, liveGate=FAIL, fixtureGate=PASS.
    const verdictDirtyLive = runner.evaluateCompareVerdict!({
      mode: 'both',
      baselineRaw: {
        replay: { builtin: { AT: goodCell } },
        live: { 'claude-code': { N0: goodCell } },
      },
      replaySummary: { builtin: { AT: goodCell } },
      liveSummary: { 'claude-code': { N0: goodCell } },
      liveIsolationCheck: { isolationClean: false, realDataDirUnchanged: false },
    });
    expect(verdictDirtyLive.fixtureGate?.passed).toBe(true);
    expect(verdictDirtyLive.fixtureGate?.status).toBe('PASS');
    expect(verdictDirtyLive.liveGate?.passed).toBe(false);
    expect(verdictDirtyLive.liveGate?.status).toBe('FAIL');
    expect(verdictDirtyLive.passed).toBe(false);

    // Case B: fixtureGate passes, but live baseline/cells are incomplete (0 compared) -> liveGate=INCOMPLETE, overall MUST FAIL.
    const verdictIncompleteLive = runner.evaluateCompareVerdict!({
      mode: 'both',
      baselineRaw: {
        replay: { builtin: { AT: goodCell } },
        live: null,
      },
      replaySummary: { builtin: { AT: goodCell } },
      liveSummary: { 'claude-code': { N0: { ...goodCell, sampleCount: 0, successCount: 0, qualityPassRate: null, isolationClean: null } } },
      liveIsolationCheck: { isolationClean: true, realDataDirUnchanged: true },
    });
    expect(verdictIncompleteLive.fixtureGate?.passed).toBe(true);
    expect(verdictIncompleteLive.liveGate?.passed).toBe(false);
    expect(verdictIncompleteLive.liveGate?.status).toBe('INCOMPLETE');
    expect(verdictIncompleteLive.passed).toBe(false);
  });
});
