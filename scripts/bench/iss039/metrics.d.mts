export const MAX_LIVE_PAIRS: number;
export const RUNTIME_GROUPS: readonly ['builtin', 'codex-managed', 'codex-system-cli', 'claude-code', 'antigravity'];
export const BENCH_ARMS: readonly ['N0', 'N1', 'AT'];
export const BENCH_SCENARIOS: readonly ['S1', 'S2', 'S3', 'S4', 'S5'];

export type RuntimeGroup = (typeof RUNTIME_GROUPS)[number];
export type BenchArm = (typeof BENCH_ARMS)[number];
export type BenchScenario = (typeof BENCH_SCENARIOS)[number];

export interface BenchUsage {
  inputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  thinkingTokens: number | null;
  inputIncludesCache?: boolean;
}

export interface BenchRates {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  thinking?: number;
}

export interface AuxTitleGenRecord {
  triggered: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  usd: number | null;
  durationMs: number | null;
}

export interface BenchSample {
  pairId: string;
  scenario: BenchScenario;
  runtimeGroup: RuntimeGroup;
  arm: BenchArm;
  dataKind?: 'fixture_only' | 'live';
  skipped?: boolean;
  success: boolean;
  isolationClean: boolean | null;
  promptDispatchedMs: number | null;
  firstTextDeltaMs: number | null;
  completedMs: number | null;
  ttftMs: number | null;
  totalMs: number | null;
  billingMode: 'metered' | 'subscription';
  usage: BenchUsage;
  ratesUsdPer1M: BenchRates | null;
  authoritativeUsd?: number | null;
  auxTitleGen: AuxTitleGenRecord | null;
  perfTraces?: Array<{ phase: string; runtime: string; durationMs?: number | null }>;
  naReason?: string | null;
}

export interface ReconciledCost {
  uncachedInputTokens: number | null;
  cacheReadRatio: number | null;
  primaryUsd: number | null;
  auxTitleGenUsd: number | null;
  totalWithAuxUsd: number | null;
}

export interface BootstrapPair {
  scenario?: string;
  baseline: number | null;
  candidate: number | null;
}

export interface BootstrapResult {
  pairCount: number;
  iterations: number;
  meanDelta: number | null;
  ci95Low: number | null;
  ci95High: number | null;
}

export interface ArmSummary {
  sampleCount: number;
  skippedCount: number;
  successCount: number;
  meteredSampleCount: number;
  qualityPassRate: number | null;
  isolationClean: boolean | null;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  totalLatencyP50Ms: number | null;
  totalLatencyP95Ms: number | null;
  costPerSuccessfulTaskUsd: number | null;
  avgPrimaryUsd: number | null;
  avgAuxTitleGenUsd: number | null;
  cacheReadRatio: number | null;
  naReasons: string[];
}

export interface GateMetrics {
  costPerSuccessfulTaskUsd: number | null;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  totalLatencyP95Ms: number | null;
  qualityPassRate: number | null;
  cacheReadRatio: number | null;
  isolationClean: boolean | null;
}

export interface GateVerdict {
  passed: boolean;
  blockers: string[];
  diagnostics: string[];
}

export function normalizeMetric(value: unknown): number | null;
export function formatMetric(value: unknown, decimals?: number): string;
export function percentile(values: Array<number | null | undefined>, p: number): number | null;
export function reconcileTurnCost(sample: BenchSample): ReconciledCost;
export function buildAbbaSchedule(pairs: number, options?: { live?: boolean }): Array<'A' | 'B'>;
export function stratifiedPairedBootstrap(
  pairs: BootstrapPair[],
  options?: { iterations?: number; seed?: number },
): BootstrapResult;
export function summarizeByRuntimeAndArm(
  samples: BenchSample[],
): Partial<Record<RuntimeGroup, Partial<Record<BenchArm, ArmSummary>>>>;
export function evaluateRegressionGate(input: {
  baseline: GateMetrics;
  candidate: GateMetrics;
  thresholds?: {
    maxCostRegressionPct?: number;
    maxLatencyP95RegressionPct?: number;
    maxQualityDrop?: number;
  };
}): GateVerdict;
