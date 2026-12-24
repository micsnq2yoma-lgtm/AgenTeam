/**
 * ISS-039 Stage 1 — Deterministic Offline Replay Fixture Suite (`fixture_only`, 30–50 pairs).
 *
 * Synthetic statistical & regression-gate validation fixture reusing Wave 0 perf-trace
 * phases (`process_spawn`, `handshake`, `prompt_dispatched`, `first_text_delta`) and
 * `aux_title_gen` attribution across S1..S5, all 5 runtime groups, and N0/N1/AT arms.
 *
 * Strictly tagged as `mode: "replay"` and `dataKind: "fixture_only"` so it is NEVER
 * presented or aggregated as a real measured product performance baseline.
 */

import { BENCH_ARMS, BENCH_SCENARIOS, RUNTIME_GROUPS } from './metrics.mjs';

const RATES_BY_GROUP = {
  builtin: { input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0 },
  'claude-code': { input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0 },
  'codex-managed': { input: 2.5, cacheRead: 0.25, cacheWrite: 2.5, output: 10.0 },
  'codex-system-cli': { input: 2.5, cacheRead: 0.25, cacheWrite: 2.5, output: 10.0 },
  antigravity: null, // Subscription-billed: metered USD strictly NA
};

/** Deterministic jitter in [-1, 1] from integer coordinates. */
function detJitter(a, b, c) {
  const x = Math.sin(a * 12.9898 + b * 78.233 + c * 37.719) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
}

function baseProfile(runtimeGroup, scenario, arm) {
  // Arm overhead offsets (ms): N0 (bare CLI) < N1 (same system prompt) < AT (product path)
  const armTtftDelta = arm === 'N0' ? 0 : arm === 'N1' ? 45 : 140;
  const armPromptTokens = arm === 'N0' ? 0 : 1094; // Static desktop append ~1,092-1,094 tokens

  const rtBaseTtft = {
    builtin: 340,
    'codex-managed': 390,
    'codex-system-cli': 680,
    'claude-code': scenario === 'S2' || scenario === 'S5' ? 1120 : 620,
    antigravity: scenario === 'S1' ? 980 : 540,
  }[runtimeGroup];

  const scenarioMult = { S1: 1.0, S2: 1.05, S3: 1.35, S4: 1.25, S5: 1.45 }[scenario];
  const ttftMs = Math.round(rtBaseTtft * scenarioMult + armTtftDelta);
  const genMs = scenario === 'S3' ? 1450 : scenario === 'S4' ? 980 : 620;

  const isCodex = runtimeGroup === 'codex-managed' || runtimeGroup === 'codex-system-cli';
  const isAgy = runtimeGroup === 'antigravity';

  const baseInput = { S1: 900, S2: 2400, S3: 11500, S4: 18000, S5: 5400 }[scenario] + armPromptTokens;
  // Cold S1 has measured 0 cache read tokens (0 preserved, NOT NA).
  const cacheRead =
    isAgy && scenario === 'S1'
      ? null // Demonstrate Antigravity ACP omitted usage -> strictly NA
      : scenario === 'S1'
        ? 0
        : Math.round(baseInput * (scenario === 'S4' ? 0.72 : 0.45));
  const cacheWrite =
    isAgy && scenario === 'S1'
      ? null
      : scenario === 'S1'
        ? Math.round(baseInput * 0.5)
        : Math.round(baseInput * 0.15);

  const outputTokens = isAgy && scenario === 'S1' ? null : scenario === 'S3' ? 420 : 180;
  const inputTokens =
    isAgy && scenario === 'S1'
      ? null
      : isCodex
        ? baseInput + (cacheRead ?? 0) + (cacheWrite ?? 0)
        : baseInput;

  const auxTitleGen =
    arm === 'AT' && scenario === 'S2'
      ? {
          triggered: true,
          inputTokens: 480,
          outputTokens: 18,
          usd: isAgy ? null : 0.00171,
          durationMs: 520,
        }
      : null;

  return {
    ttftMs,
    totalMs: ttftMs + genMs,
    billingMode: isAgy ? 'subscription' : 'metered',
    ratesUsdPer1M: RATES_BY_GROUP[runtimeGroup],
    usage: {
      inputTokens,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      outputTokens,
      thinkingTokens: isAgy ? null : 0,
      inputIncludesCache: isCodex,
    },
    auxTitleGen,
  };
}

/**
 * Generate a deterministic offline replay suite with `pairsPerGroup` paired tasks
 * (default 35, covering S1..S5 evenly) for every runtime group and N0/N1/AT arm.
 */
export function generateReplaySuite(options = {}) {
  const pairsPerGroup = options.pairsPerGroup ?? 35;
  if (!Number.isInteger(pairsPerGroup) || pairsPerGroup < 30) {
    throw new Error(`Offline replay suite requires >= 30 pairs per group (received ${pairsPerGroup})`);
  }

  const samples = [];
  for (let gIdx = 0; gIdx < RUNTIME_GROUPS.length; gIdx++) {
    const runtimeGroup = RUNTIME_GROUPS[gIdx];
    const traceRuntime = runtimeGroup.startsWith('codex') ? 'codex' : runtimeGroup;

    for (let p = 0; p < pairsPerGroup; p++) {
      const scenario = BENCH_SCENARIOS[p % BENCH_SCENARIOS.length];
      const pairId = `${runtimeGroup}-${scenario}-pair-${String(p + 1).padStart(2, '0')}`;

      for (let aIdx = 0; aIdx < BENCH_ARMS.length; aIdx++) {
        const arm = BENCH_ARMS[aIdx];
        const prof = baseProfile(runtimeGroup, scenario, arm);
        const jitter = Math.round(detJitter(gIdx + 1, p + 1, aIdx + 1) * 35);
        const ttftMs = Math.max(40, prof.ttftMs + jitter);
        const totalMs = Math.max(ttftMs + 80, prof.totalMs + jitter * 2);
        const dispatchAt = 100;

        samples.push({
          pairId,
          scenario,
          runtimeGroup,
          arm,
          dataKind: 'fixture_only',
          skipped: false,
          success: true,
          isolationClean: true,
          promptDispatchedMs: dispatchAt,
          firstTextDeltaMs: dispatchAt + ttftMs,
          completedMs: dispatchAt + totalMs,
          ttftMs,
          totalMs,
          billingMode: prof.billingMode,
          usage: prof.usage,
          ratesUsdPer1M: prof.ratesUsdPer1M,
          auxTitleGen: prof.auxTitleGen,
          perfTraces: [
            { phase: 'process_spawn', runtime: traceRuntime, durationMs: arm === 'N0' ? 45 : 75 },
            { phase: 'handshake', runtime: traceRuntime, durationMs: arm === 'N0' ? 30 : 60 },
            { phase: 'prompt_dispatched', runtime: traceRuntime, durationMs: null },
            { phase: 'first_text_delta', runtime: traceRuntime, durationMs: ttftMs },
          ],
          naReason: prof.usage.inputTokens === null ? 'acp_usage_omitted' : null,
        });
      }
    }
  }

  return {
    mode: 'replay',
    dataKind: 'fixture_only',
    pairsPerGroup,
    totalSamples: samples.length,
    samples,
  };
}
