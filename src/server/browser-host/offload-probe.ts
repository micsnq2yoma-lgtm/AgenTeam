/**
 * ISS-047 PR 2 — Default-off >16 KiB managed browser snapshot cost-share probe.
 *
 * Strictly measurement-only:
 * - Default OFF unless explicitly enabled via `offloadProbeEnabled: true` or
 *   `AGENTEAM_OFFLOAD_PROBE=1`.
 * - NEVER mutates any `tools/list` schema or `tools/call` response bytes.
 * - NEVER stores page content, DOM text, URLs, form inputs, or snapshot paths —
 *   only bounded O(1) numeric counters and enum classifications per session.
 */

export const OFFLOAD_PROBE_THRESHOLD_BYTES = 16 * 1024; // 16 KiB
export const OFFLOAD_PROBE_PREVIEW_ENVELOPE_BYTES = 4 * 1024; // 4 KiB
export const OFFLOAD_STOP_LOSS_DEFAULT_MIN_CALLS = 20;
export const OFFLOAD_STOP_LOSS_DEFAULT_MIN_SAVINGS_RATIO = 0.15;
const MAX_TRACKED_PROBE_SESSIONS = 256;

const PAGE_SNAPSHOT_HEADER_RE = /-\s+Page Snapshot\b/i;
const SNAPSHOT_FILE_EXT_RE = /\.(?:ya?ml|md)\)/i;
// Character classes exclude `[`, `]`, `(`, `)`, `\r`, `\n` with explicit bounded quantifiers
// so matching is strictly O(n) with zero catastrophic backtracking (ReDoS-proof).
const SNAPSHOT_MD_LINK_RE = /\[[^[\]\r\n]{0,200}snapshot[^[\]\r\n]{0,200}\]\([^()\r\n]{1,400}\)/i;

export function hasActionLinkedSnapshotMarker(text: string): boolean {
  return (
    PAGE_SNAPSHOT_HEADER_RE.test(text) ||
    SNAPSHOT_FILE_EXT_RE.test(text) ||
    SNAPSHOT_MD_LINK_RE.test(text)
  );
}

export type BrowserSnapshotKind =
  | 'explicit_full_snapshot'
  | 'explicit_file_snapshot'
  | 'action_linked_snapshot'
  | 'other';

export interface BrowserToolOffloadSample {
  productSessionId: string;
  toolName: string;
  snapshotKind: BrowserSnapshotKind;
  isError: boolean;
  contentBlockCount: number;
  hasNonTextBlock: boolean;
  utf8Bytes: number;
  exceeds16KiB: boolean;
  eligibleForPhase1Offload: boolean;
  wouldSaveUtf8Bytes: number;
  durationMs: number;
}

export interface BrowserOffloadSummary {
  totalCalls: number;
  totalBrowserToolBytes: number;
  explicitFullSnapshotCalls: number;
  explicitFullSnapshotBytes: number;
  explicitFileSnapshotCalls: number;
  actionLinkedSnapshotCalls: number;
  readbackCalls: number;
  exceeds16KiBCount: number;
  eligibleForPhase1Count: number;
  eligibleForPhase1Bytes: number;
  totalWouldSaveBytes: number;
  errorCalls: number;
}

export type OffloadStopLossDecision =
  | 'insufficient_samples'
  | 'stop_below_15pct_threshold'
  | 'pass_eligible_for_pilot';

export interface OffloadStopLossEvaluation {
  decision: OffloadStopLossDecision;
  totalCalls: number;
  totalBrowserToolBytes: number;
  explicitFullSnapshotBytesRatio: number;
  actionLinkedSnapshotCallRatio: number;
  eligibleOver16KiBBytesRatio: number;
  theoreticalMaxSavingsRatio: number;
  minCalls: number;
  minSavingsRatio: number;
}

export interface ObserveBrowserToolResultInput {
  productSessionId: string;
  toolName: string;
  hasFilenameArg: boolean;
  result: unknown;
  durationMs: number;
}

export function isOffloadProbeEnabled(explicitEnabled?: boolean): boolean {
  if (typeof explicitEnabled === 'boolean') {
    return explicitEnabled;
  }
  return process.env.AGENTEAM_OFFLOAD_PROBE === '1';
}

function emptySummary(): BrowserOffloadSummary {
  return {
    totalCalls: 0,
    totalBrowserToolBytes: 0,
    explicitFullSnapshotCalls: 0,
    explicitFullSnapshotBytes: 0,
    explicitFileSnapshotCalls: 0,
    actionLinkedSnapshotCalls: 0,
    readbackCalls: 0,
    exceeds16KiBCount: 0,
    eligibleForPhase1Count: 0,
    eligibleForPhase1Bytes: 0,
    totalWouldSaveBytes: 0,
    errorCalls: 0,
  };
}

function inspectMcpToolResult(
  result: unknown,
  checkLinkedMarker: boolean,
): {
  isError: boolean;
  contentBlockCount: number;
  hasNonTextBlock: boolean;
  utf8Bytes: number;
  hasLinkedSnapshotMarker: boolean;
} {
  if (!result || typeof result !== 'object') {
    return {
      isError: false,
      contentBlockCount: 0,
      hasNonTextBlock: false,
      utf8Bytes: 0,
      hasLinkedSnapshotMarker: false,
    };
  }
  const record = result as {
    isError?: unknown;
    content?: unknown;
  };
  const isError = record.isError === true;
  const content = Array.isArray(record.content) ? record.content : [];
  let utf8Bytes = 0;
  let hasNonTextBlock = false;
  let hasLinkedSnapshotMarker = false;

  for (const rawItem of content) {
    if (!rawItem || typeof rawItem !== 'object') {
      hasNonTextBlock = true;
      continue;
    }
    const item = rawItem as { type?: unknown; text?: unknown; resource?: { text?: unknown } };
    if (item.type === 'text' && typeof item.text === 'string') {
      utf8Bytes += Buffer.byteLength(item.text, 'utf-8');
      if (checkLinkedMarker && !hasLinkedSnapshotMarker && hasActionLinkedSnapshotMarker(item.text)) {
        hasLinkedSnapshotMarker = true;
      }
      continue;
    }
    hasNonTextBlock = true;
    if (item.type === 'resource' && item.resource && typeof item.resource.text === 'string') {
      utf8Bytes += Buffer.byteLength(item.resource.text, 'utf-8');
      if (checkLinkedMarker && !hasLinkedSnapshotMarker && hasActionLinkedSnapshotMarker(item.resource.text)) {
        hasLinkedSnapshotMarker = true;
      }
    }
  }

  return {
    isError,
    contentBlockCount: content.length,
    hasNonTextBlock,
    utf8Bytes,
    hasLinkedSnapshotMarker,
  };
}

function classifySnapshotKind(
  toolName: string,
  hasFilenameArg: boolean,
  hasLinkedSnapshotMarker: boolean,
): BrowserSnapshotKind {
  if (toolName === 'browser_snapshot') {
    return hasFilenameArg ? 'explicit_file_snapshot' : 'explicit_full_snapshot';
  }
  if (hasLinkedSnapshotMarker) {
    return 'action_linked_snapshot';
  }
  return 'other';
}

function applySampleToSummary(
  target: BrowserOffloadSummary,
  sample: BrowserToolOffloadSample,
): void {
  target.totalCalls += 1;
  target.totalBrowserToolBytes += sample.utf8Bytes;
  if (sample.isError) target.errorCalls += 1;
  if (sample.toolName === 'result_read') target.readbackCalls += 1;
  if (sample.snapshotKind === 'explicit_full_snapshot') {
    target.explicitFullSnapshotCalls += 1;
    target.explicitFullSnapshotBytes += sample.utf8Bytes;
  } else if (sample.snapshotKind === 'explicit_file_snapshot') {
    target.explicitFileSnapshotCalls += 1;
  } else if (sample.snapshotKind === 'action_linked_snapshot') {
    target.actionLinkedSnapshotCalls += 1;
  }
  if (sample.exceeds16KiB) target.exceeds16KiBCount += 1;
  if (sample.eligibleForPhase1Offload) {
    target.eligibleForPhase1Count += 1;
    target.eligibleForPhase1Bytes += sample.utf8Bytes;
    target.totalWouldSaveBytes += sample.wouldSaveUtf8Bytes;
  }
}

export class BrowserOffloadProbe {
  readonly enabled: boolean;
  private readonly sessions = new Map<string, BrowserOffloadSummary>();
  private globalSummary: BrowserOffloadSummary = emptySummary();

  constructor(options: { enabled?: boolean } = {}) {
    this.enabled = isOffloadProbeEnabled(options.enabled);
  }

  observeToolResult(input: ObserveBrowserToolResultInput): BrowserToolOffloadSample | null {
    if (!this.enabled) {
      return null;
    }

    const checkLinkedMarker = input.toolName !== 'browser_snapshot';
    const inspected = inspectMcpToolResult(input.result, checkLinkedMarker);
    const snapshotKind = classifySnapshotKind(
      input.toolName,
      input.hasFilenameArg,
      inspected.hasLinkedSnapshotMarker,
    );
    const exceeds16KiB = inspected.utf8Bytes > OFFLOAD_PROBE_THRESHOLD_BYTES;
    const eligibleForPhase1Offload =
      snapshotKind === 'explicit_full_snapshot' &&
      !inspected.isError &&
      inspected.contentBlockCount === 1 &&
      !inspected.hasNonTextBlock &&
      exceeds16KiB;
    const wouldSaveUtf8Bytes = eligibleForPhase1Offload
      ? Math.max(0, inspected.utf8Bytes - OFFLOAD_PROBE_PREVIEW_ENVELOPE_BYTES)
      : 0;

    const sample: BrowserToolOffloadSample = {
      productSessionId: input.productSessionId,
      toolName: input.toolName,
      snapshotKind,
      isError: inspected.isError,
      contentBlockCount: inspected.contentBlockCount,
      hasNonTextBlock: inspected.hasNonTextBlock,
      utf8Bytes: inspected.utf8Bytes,
      exceeds16KiB,
      eligibleForPhase1Offload,
      wouldSaveUtf8Bytes,
      durationMs: Math.max(0, Math.round(input.durationMs)),
    };

    let bucket = this.sessions.get(input.productSessionId);
    if (!bucket) {
      if (this.sessions.size >= MAX_TRACKED_PROBE_SESSIONS) {
        const oldestKey = this.sessions.keys().next().value;
        if (oldestKey !== undefined) {
          this.sessions.delete(oldestKey);
        }
      }
      bucket = emptySummary();
      this.sessions.set(input.productSessionId, bucket);
    }
    applySampleToSummary(bucket, sample);
    applySampleToSummary(this.globalSummary, sample);
    return sample;
  }

  getSessionSummary(productSessionId: string): BrowserOffloadSummary {
    const bucket = this.sessions.get(productSessionId);
    return bucket ? { ...bucket } : emptySummary();
  }

  getGlobalSummary(): BrowserOffloadSummary {
    return { ...this.globalSummary };
  }

  releaseSession(productSessionId: string): void {
    this.sessions.delete(productSessionId);
  }

  reset(): void {
    this.sessions.clear();
    this.globalSummary = emptySummary();
  }
}

/**
 * Evaluates the D6-A stop-loss gate: if theoretical maximum savings from
 * Phase 1 explicit >16 KiB snapshots are below 15%, stop offload development.
 */
export function evaluateOffloadStopLossGate(
  summary: BrowserOffloadSummary,
  options: { minCalls?: number; minSavingsRatio?: number } = {},
): OffloadStopLossEvaluation {
  const minCalls = options.minCalls ?? OFFLOAD_STOP_LOSS_DEFAULT_MIN_CALLS;
  const minSavingsRatio =
    options.minSavingsRatio ?? OFFLOAD_STOP_LOSS_DEFAULT_MIN_SAVINGS_RATIO;

  const totalCalls = summary.totalCalls;
  const totalBytes = summary.totalBrowserToolBytes;
  const explicitFullSnapshotBytesRatio =
    totalBytes > 0 ? summary.explicitFullSnapshotBytes / totalBytes : 0;
  const actionLinkedSnapshotCallRatio =
    totalCalls > 0 ? summary.actionLinkedSnapshotCalls / totalCalls : 0;
  const eligibleOver16KiBBytesRatio =
    totalBytes > 0 ? summary.eligibleForPhase1Bytes / totalBytes : 0;
  const theoreticalMaxSavingsRatio =
    totalBytes > 0 ? summary.totalWouldSaveBytes / totalBytes : 0;

  let decision: OffloadStopLossDecision;
  if (totalCalls < minCalls || totalBytes <= 0) {
    decision = 'insufficient_samples';
  } else if (theoreticalMaxSavingsRatio < minSavingsRatio) {
    decision = 'stop_below_15pct_threshold';
  } else {
    decision = 'pass_eligible_for_pilot';
  }

  return {
    decision,
    totalCalls,
    totalBrowserToolBytes: totalBytes,
    explicitFullSnapshotBytesRatio,
    actionLinkedSnapshotCallRatio,
    eligibleOver16KiBBytesRatio,
    theoreticalMaxSavingsRatio,
    minCalls,
    minSavingsRatio,
  };
}
