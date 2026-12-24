/**
 * ISS-039 Stage 1 — Benchmark Metrics, Usage Reconciliation,
 * Stratified Paired Bootstrap (10,000 resamples) & Single-Toggle Regression Gate.
 *
 * Pure Node.js v24 ESM (zero Python dependencies).
 * Invariants:
 * - Missing/unmeasured metrics are strictly `null` ("NA"), NEVER coerced to `0`.
 * - Measured zero values are strictly preserved as `0`.
 * - `codex-managed` and `codex-system-cli` are always separated into distinct groups.
 * - `aux_title_gen` spend is attributed separately from primary turn spend.
 * - OpenAI inclusive input token counts (I includes R + W) never double-add cache writes.
 * - Regression gate NEVER blocks solely on a cacheReadRatio drop when unit cost improves.
 */

export const MAX_LIVE_PAIRS = 20;

export const RUNTIME_GROUPS = Object.freeze([
  'builtin',
  'codex-managed',
  'codex-system-cli',
  'claude-code',
  'antigravity',
]);

export const BENCH_ARMS = Object.freeze(['N0', 'N1', 'AT']);
export const BENCH_SCENARIOS = Object.freeze(['S1', 'S2', 'S3', 'S4', 'S5']);

/**
 * Normalize a numeric metric while strictly separating missing (`null` / NA)
 * from measured `0`.
 */
export function normalizeMetric(value) {
  if (value === null || value === undefined || value === 'NA') return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value;
}

export function formatMetric(value, decimals = 2) {
  const n = normalizeMetric(value);
  if (n === null) return 'NA';
  return Number.isInteger(n) && decimals === 0 ? String(n) : n.toFixed(decimals);
}

/**
 * Nearest-rank / linear-interpolated percentile over non-null numeric values.
 * Returns `null` (NA) if no valid measurements exist.
 */
export function percentile(values, p) {
  const valid = values
    .map(normalizeMetric)
    .filter((v) => v !== null)
    .sort((a, b) => a - b);
  if (valid.length === 0) return null;
  if (valid.length === 1) return valid[0];
  const rank = (p / 100) * (valid.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return valid[lo];
  const weight = rank - lo;
  return valid[lo] * (1 - weight) + valid[hi] * weight;
}

/**
 * Reconcile primary turn cost, cacheReadRatio, and separate `aux_title_gen` spend.
 * Subscription runtimes (e.g. `antigravity`) always report `null` (NA) USD.
 */
export function reconcileTurnCost(sample) {
  const usage = sample.usage ?? {};
  const inputTokens = normalizeMetric(usage.inputTokens);
  const cacheReadTokens = normalizeMetric(usage.cacheReadTokens);
  const cacheWriteTokens = normalizeMetric(usage.cacheWriteTokens);
  const outputTokens = normalizeMetric(usage.outputTokens);
  const thinkingTokens = normalizeMetric(usage.thinkingTokens);
  const inputIncludesCache = usage.inputIncludesCache === true;

  // Never coerce missing required cache/input token fields to 0.
  let uncachedInputTokens = null;
  let totalInputDenominator = null;

  if (
    inputTokens !== null
    && cacheReadTokens !== null
    && cacheWriteTokens !== null
  ) {
    if (inputIncludesCache) {
      // OpenAI / Codex inclusive semantics: I already includes R and W -> U = max(0, I - R - W).
      uncachedInputTokens = Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens);
      totalInputDenominator = inputTokens;
    } else {
      // Anthropic / Claude exclusive semantics: I is uncached input; total input = I + R + W.
      uncachedInputTokens = inputTokens;
      totalInputDenominator = inputTokens + cacheReadTokens + cacheWriteTokens;
    }
  }

  let cacheReadRatio = null;
  if (
    cacheReadTokens !== null
    && totalInputDenominator !== null
    && totalInputDenominator > 0
  ) {
    cacheReadRatio = cacheReadTokens / totalInputDenominator;
  }

  const aux = sample.auxTitleGen;
  const auxTriggered = Boolean(aux && aux.triggered);
  const auxTitleGenUsd =
    sample.billingMode === 'subscription'
      ? null
      : auxTriggered
        ? normalizeMetric(aux.usd)
        : 0;

  if (sample.billingMode === 'subscription') {
    return {
      uncachedInputTokens,
      cacheReadRatio,
      primaryUsd: null,
      auxTitleGenUsd: null,
      totalWithAuxUsd: null,
    };
  }

  // If authoritative billing USD was directly reported by the runtime/provider, use it verbatim.
  const authoritativeUsd = normalizeMetric(sample.authoritativeUsd);
  if (authoritativeUsd !== null) {
    const totalWithAuxUsd =
      auxTriggered && auxTitleGenUsd === null
        ? null
        : authoritativeUsd + (auxTitleGenUsd ?? 0);
    return {
      uncachedInputTokens,
      cacheReadRatio,
      primaryUsd: authoritativeUsd,
      auxTitleGenUsd,
      totalWithAuxUsd,
    };
  }

  if (!sample.ratesUsdPer1M) {
    return {
      uncachedInputTokens,
      cacheReadRatio,
      primaryUsd: null,
      auxTitleGenUsd: auxTriggered ? auxTitleGenUsd : null,
      totalWithAuxUsd: null,
    };
  }

  const rates = sample.ratesUsdPer1M;
  const inputRate = normalizeMetric(rates.input);
  const cacheReadRate = normalizeMetric(rates.cacheRead);
  const cacheWriteRate = normalizeMetric(rates.cacheWrite);
  const outputRate = normalizeMetric(rates.output);
  const thinkingRate = normalizeMetric(rates.thinking) ?? outputRate;

  // All required token fields & rates must be present; never backfill missing fields with 0.
  const missingRequiredToken =
    uncachedInputTokens === null
    || cacheReadTokens === null
    || cacheWriteTokens === null
    || outputTokens === null;
  const missingRequiredRate =
    inputRate === null
    || cacheReadRate === null
    || cacheWriteRate === null
    || outputRate === null
    || (thinkingTokens !== null && thinkingTokens > 0 && thinkingRate === null);

  if (missingRequiredToken || missingRequiredRate) {
    return {
      uncachedInputTokens,
      cacheReadRatio,
      primaryUsd: null,
      auxTitleGenUsd,
      totalWithAuxUsd: null,
    };
  }

  const perM = 1_000_000;
  let primaryUsd =
    (uncachedInputTokens / perM) * inputRate
    + (cacheReadTokens / perM) * cacheReadRate
    + (cacheWriteTokens / perM) * cacheWriteRate
    + (outputTokens / perM) * outputRate;
  if (thinkingTokens !== null && thinkingRate !== null) {
    primaryUsd += (thinkingTokens / perM) * thinkingRate;
  }

  // When auxTitleGen was triggered but its USD is missing (null), totalWithAuxUsd MUST be null (NA).
  const totalWithAuxUsd =
    auxTriggered && auxTitleGenUsd === null
      ? null
      : primaryUsd + (auxTitleGenUsd ?? 0);

  return {
    uncachedInputTokens,
    cacheReadRatio,
    primaryUsd,
    auxTitleGenUsd,
    totalWithAuxUsd,
  };
}

/**
 * Build ABBA interleaved execution order for paired comparisons.
 * Enforces `MAX_LIVE_PAIRS = 20` when `live: true`.
 */
export function buildAbbaSchedule(pairs, options = {}) {
  const { live = false } = options;
  if (!Number.isInteger(pairs) || pairs <= 0) {
    throw new Error(`pairs must be a positive integer, received ${pairs}`);
  }
  if (live && pairs > MAX_LIVE_PAIRS) {
    throw new Error(
      `Live ABBA sampling is capped at MAX_LIVE_PAIRS=${MAX_LIVE_PAIRS} to protect quotas (requested ${pairs})`,
    );
  }
  const schedule = [];
  for (let i = 0; i < pairs; i++) {
    if (i % 2 === 0) {
      schedule.push('A', 'B');
    } else {
      schedule.push('B', 'A');
    }
  }
  return schedule;
}

/** Deterministic Mulberry32 PRNG for reproducible bootstrap CIs. */
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Stratified paired bootstrap (default 10,000 iterations) stratified by scenario.
 * Each pair is `{ scenario, baseline, candidate }`; delta = candidate - baseline.
 */
export function stratifiedPairedBootstrap(pairs, options = {}) {
  const iterations = options.iterations ?? 10_000;
  const seed = options.seed ?? 20261224;

  const strata = new Map();
  const validDeltas = [];

  for (const pair of pairs) {
    const base = normalizeMetric(pair.baseline);
    const cand = normalizeMetric(pair.candidate);
    if (base === null || cand === null) continue;
    const delta = cand - base;
    validDeltas.push(delta);
    const key = pair.scenario ?? 'default';
    if (!strata.has(key)) strata.set(key, []);
    strata.get(key).push(delta);
  }

  if (validDeltas.length === 0) {
    return {
      pairCount: 0,
      iterations,
      meanDelta: null,
      ci95Low: null,
      ci95High: null,
    };
  }

  const rng = mulberry32(seed);
  const strataList = [...strata.values()];
  const totalCount = validDeltas.length;
  const means = new Float64Array(iterations);

  for (let iter = 0; iter < iterations; iter++) {
    let sum = 0;
    for (let s = 0; s < strataList.length; s++) {
      const bucket = strataList[s];
      const len = bucket.length;
      for (let j = 0; j < len; j++) {
        sum += bucket[Math.floor(rng() * len)];
      }
    }
    means[iter] = sum / totalCount;
  }

  means.sort();
  const observedMean = validDeltas.reduce((a, b) => a + b, 0) / totalCount;
  const lowIdx = Math.floor(0.025 * (iterations - 1));
  const highIdx = Math.ceil(0.975 * (iterations - 1));

  return {
    pairCount: totalCount,
    iterations,
    meanDelta: observedMean,
    ci95Low: means[lowIdx],
    ci95High: means[highIdx],
  };
}

/**
 * Aggregate samples strictly by `(runtimeGroup, arm)`.
 * Never merges `codex-managed` and `codex-system-cli`.
 */
export function summarizeByRuntimeAndArm(samples) {
  const grouped = {};
  for (const sample of samples) {
    const rt = sample.runtimeGroup;
    const arm = sample.arm;
    if (!grouped[rt]) grouped[rt] = {};
    if (!grouped[rt][arm]) grouped[rt][arm] = [];
    grouped[rt][arm].push(sample);
  }

  const out = {};
  for (const [rt, arms] of Object.entries(grouped)) {
    out[rt] = {};
    for (const [arm, list] of Object.entries(arms)) {
      const executed = list.filter((s) => s.skipped !== true);
      const skippedCount = list.length - executed.length;
      const naReasons = [
        ...new Set(list.map((s) => s.naReason).filter((r) => typeof r === 'string' && r.length > 0)),
      ];

      const totalTasks = executed.length;
      const successful = executed.filter((s) => s.success === true);
      const qualityPassRate = totalTasks > 0 ? successful.length / totalTasks : null;
      const isolationClean = totalTasks > 0 ? executed.every((s) => s.isolationClean === true) : null;

      const ttfts = executed.map((s) => normalizeMetric(s.ttftMs));
      const totals = executed.map((s) => normalizeMetric(s.totalMs));
      const reconciled = executed.map((s) => ({ sample: s, cost: reconcileTurnCost(s) }));

      // Numerator and denominator strictly align on samples with valid metered cost.
      const meteredEntries = reconciled.filter((r) => r.cost.totalWithAuxUsd !== null);
      const meteredSuccessCount = meteredEntries.filter((r) => r.sample.success === true).length;
      const meteredPrimary = reconciled
        .map((r) => r.cost.primaryUsd)
        .filter((v) => v !== null);
      const meteredAux = reconciled
        .map((r) => r.cost.auxTitleGenUsd)
        .filter((v) => v !== null);
      const cacheRatios = reconciled
        .map((r) => r.cost.cacheReadRatio)
        .filter((v) => v !== null);

      const sumUsd = meteredEntries.length > 0
        ? meteredEntries.reduce((a, r) => a + r.cost.totalWithAuxUsd, 0)
        : null;
      const costPerSuccessfulTaskUsd =
        sumUsd !== null && meteredSuccessCount > 0
          ? sumUsd / meteredSuccessCount
          : null;
      const avgPrimaryUsd = meteredPrimary.length > 0
        ? meteredPrimary.reduce((a, b) => a + b, 0) / meteredPrimary.length
        : null;
      const avgAuxTitleGenUsd = meteredAux.length > 0
        ? meteredAux.reduce((a, b) => a + b, 0) / meteredAux.length
        : null;
      const avgCacheReadRatio = cacheRatios.length > 0
        ? cacheRatios.reduce((a, b) => a + b, 0) / cacheRatios.length
        : null;

      out[rt][arm] = {
        sampleCount: totalTasks,
        skippedCount,
        successCount: successful.length,
        meteredSampleCount: meteredEntries.length,
        qualityPassRate,
        isolationClean,
        ttftP50Ms: percentile(ttfts, 50),
        ttftP95Ms: percentile(ttfts, 95),
        totalLatencyP50Ms: percentile(totals, 50),
        totalLatencyP95Ms: percentile(totals, 95),
        costPerSuccessfulTaskUsd,
        avgPrimaryUsd,
        avgAuxTitleGenUsd,
        cacheReadRatio: avgCacheReadRatio,
        naReasons,
      };
    }
  }
  return out;
}

/**
 * Single-toggle regression gate per ISS-039 advisory consensus:
 * - Blocks on isolation violation, quality pass-rate regression, unit cost
 *   increase (>5% or 0 -> >0), TTFT P95 regression (>15% or 0 -> >0), or
 *   total latency P95 regression (>15% or 0 -> >0).
 * - Explicitly NEVER blocks solely because `cacheReadRatio` decreased (e.g., when
 *   removing redundant cached prompt overhead lowers both cache read ratio & total cost).
 */
export function evaluateRegressionGate({ baseline, candidate, thresholds = {} }) {
  const maxCostRegressionPct = thresholds.maxCostRegressionPct ?? 0.05;
  const maxLatencyP95RegressionPct = thresholds.maxLatencyP95RegressionPct ?? 0.15;
  const maxQualityDrop = thresholds.maxQualityDrop ?? 0.0;

  const blockers = [];
  const diagnostics = [];

  if (candidate.isolationClean !== true) {
    blockers.push('isolation_violation: candidate polluted real data dir, left orphan process, or lacked isolation verification');
  }

  const baseQ = normalizeMetric(baseline.qualityPassRate);
  const candQ = normalizeMetric(candidate.qualityPassRate);
  if (baseQ !== null && candQ === null) {
    blockers.push(
      `quality_degraded_to_na: pass rate degraded from ${(baseQ * 100).toFixed(1)}% to NA`,
    );
  } else if (baseQ !== null && candQ !== null && candQ < baseQ - maxQualityDrop) {
    blockers.push(
      `quality_regression: pass rate dropped from ${(baseQ * 100).toFixed(1)}% to ${(candQ * 100).toFixed(1)}%`,
    );
  }

  const baseCost = normalizeMetric(baseline.costPerSuccessfulTaskUsd);
  const candCost = normalizeMetric(candidate.costPerSuccessfulTaskUsd);
  if (baseCost !== null && candCost === null) {
    blockers.push(
      `cost_degraded_to_na: cost/successful task degraded from ${baseCost} USD to NA`,
    );
  } else if (baseCost !== null && candCost !== null) {
    if (baseCost === 0 && candCost > 0) {
      blockers.push(
        `cost_regression: cost/successful task regressed from 0 USD to ${candCost} USD`,
      );
    } else if (baseCost > 0) {
      const ratio = (candCost - baseCost) / baseCost;
      if (ratio > maxCostRegressionPct) {
        blockers.push(
          `cost_regression: cost/successful task increased by ${(ratio * 100).toFixed(1)}%`,
        );
      }
    }
  }

  const baseTtft50 = normalizeMetric(baseline.ttftP50Ms);
  const candTtft50 = normalizeMetric(candidate.ttftP50Ms);
  if (baseTtft50 !== null && candTtft50 === null) {
    blockers.push(
      `ttft_p50_degraded_to_na: TTFT P50 degraded from ${baseTtft50}ms to NA`,
    );
  }

  const baseTtft95 = normalizeMetric(baseline.ttftP95Ms);
  const candTtft95 = normalizeMetric(candidate.ttftP95Ms);
  if (baseTtft95 !== null && candTtft95 === null) {
    blockers.push(
      `ttft_p95_degraded_to_na: TTFT P95 degraded from ${baseTtft95}ms to NA`,
    );
  } else if (baseTtft95 !== null && candTtft95 !== null) {
    if (baseTtft95 === 0 && candTtft95 > 0) {
      blockers.push(
        `ttft_p95_regression: TTFT P95 regressed from 0ms to ${candTtft95}ms`,
      );
    } else if (baseTtft95 > 0) {
      const ratio = (candTtft95 - baseTtft95) / baseTtft95;
      if (ratio > maxLatencyP95RegressionPct) {
        blockers.push(
          `ttft_p95_regression: TTFT P95 regressed by ${(ratio * 100).toFixed(1)}%`,
        );
      }
    }
  }

  const baseTotal95 = normalizeMetric(baseline.totalLatencyP95Ms);
  const candTotal95 = normalizeMetric(candidate.totalLatencyP95Ms);
  if (baseTotal95 !== null && candTotal95 === null) {
    blockers.push(
      `tail_latency_p95_degraded_to_na: total P95 degraded from ${baseTotal95}ms to NA`,
    );
  } else if (baseTotal95 !== null && candTotal95 !== null) {
    if (baseTotal95 === 0 && candTotal95 > 0) {
      blockers.push(
        `tail_latency_p95_regression: total P95 regressed from 0ms to ${candTotal95}ms`,
      );
    } else if (baseTotal95 > 0) {
      const ratio = (candTotal95 - baseTotal95) / baseTotal95;
      if (ratio > maxLatencyP95RegressionPct) {
        blockers.push(
          `tail_latency_p95_regression: total P95 regressed by ${(ratio * 100).toFixed(1)}%`,
        );
      }
    }
  }

  const baseCache = normalizeMetric(baseline.cacheReadRatio);
  const candCache = normalizeMetric(candidate.cacheReadRatio);
  if (baseCache !== null && candCache !== null && candCache < baseCache) {
    diagnostics.push(
      `cache_read_ratio_info: ${(baseCache * 100).toFixed(1)}% -> ${(candCache * 100).toFixed(1)}% (non-blocking diagnostic)`,
    );
  }

  return {
    passed: blockers.length === 0,
    blockers,
    diagnostics,
  };
}
