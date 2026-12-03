/**
 * Host-side reporter into the Rust usage ledger / quota store
 * (`src-tauri/src/usage_ledger.rs`) over the existing Management API.
 *
 * - Fire-and-forget, off the request path: a failed report is logged and
 *   never delays or fails a turn.
 * - Identity: the Session activity credential; Rust resolves the Product
 *   Session. Payloads only carry ids and numbers.
 * - Turn usage is reported ONLY by adapters at their real successful terminal
 *   (never on "idle"). A field the Runtime did not report stays absent; an
 *   explicit 0 stays 0.
 */
import { managementApi } from '../utils/management-api-client';
import { currentSessionActivityToken } from '../session-engine/activity-reporter';
import type { QuotaReport } from './quota-normalize';

export interface ModelTokenUsage {
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  /** Anthropic `cache_creation_input_tokens`. */
  cacheWriteTokens?: number;
}

export interface TurnUsageReport {
  turnId: string;
  runtime: string;
  providerId?: string;
  completedAtMs: number;
  source: 'builtin-sdk-result' | 'external-turn';
  models: ModelTokenUsage[];
}

type UsageLike = {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
};

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function toModelTokens(model: string, usage: UsageLike): ModelTokenUsage {
  const input = count(usage.inputTokens);
  const output = count(usage.outputTokens);
  const cacheRead = count(usage.cacheReadTokens);
  const cacheWrite = count(usage.cacheCreationTokens);
  return {
    model,
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
  };
}

/**
 * Build the per-model rows of a turn from the turn usage the adapter already
 * settled (`MessageUsage` shape). Per-model breakdown wins; otherwise the flat
 * totals are attributed to the turn's primary model. Returns [] when no model
 * id is known (a row without a model cannot be priced or grouped).
 */
export function buildTurnModelUsage(
  usage: (UsageLike & { model?: string; modelUsage?: Record<string, UsageLike> }) | null | undefined,
  fallbackModel?: string,
): ModelTokenUsage[] {
  if (!usage) return [];
  const perModel = usage.modelUsage
    ? Object.entries(usage.modelUsage).filter(([model]) => model.length > 0)
    : [];
  if (perModel.length > 0) {
    return perModel.slice(0, 32).map(([model, entry]) => toModelTokens(model, entry));
  }
  const model = usage.model || fallbackModel;
  return model ? [toModelTokens(model, usage)] : [];
}

/**
 * The single gate both adapters use: a ledger row exists only for a turn the
 * adapter classified as successful at its real terminal and stamped with a
 * completion instant. Stopped, failed, empty or merely-idle turns yield null.
 */
export function successfulTurnUsageReport(input: {
  succeeded: boolean;
  completedAt?: string;
  turnId?: string | null;
  runtime: string;
  providerId?: string | null;
  source: TurnUsageReport['source'];
  usage: Parameters<typeof buildTurnModelUsage>[0];
  fallbackModel?: string | null;
}): TurnUsageReport | null {
  if (!input.succeeded || !input.completedAt || !input.turnId) return null;
  const completedAtMs = Date.parse(input.completedAt);
  if (!Number.isFinite(completedAtMs)) return null;
  const models = buildTurnModelUsage(input.usage, input.fallbackModel ?? undefined);
  if (models.length === 0) return null;
  return {
    turnId: input.turnId,
    runtime: input.runtime,
    ...(input.providerId ? { providerId: input.providerId } : {}),
    completedAtMs,
    source: input.source,
    models,
  };
}

let chain: Promise<void> = Promise.resolve();

function post(path: string, body: Record<string, unknown>, label: string): void {
  const token = currentSessionActivityToken();
  if (!token) return; // Global Sidecar or tests: no Session to attribute to.
  chain = chain
    .then(async () => {
      const result = await managementApi(path, 'POST', body, {
        timeoutMs: 2_000,
        sessionActivityToken: token,
      });
      if (result.ok !== true) {
        console.warn(`[usage] Rust did not accept the ${label} report`, result.error ?? result.code ?? '');
      }
    })
    .catch((error: unknown) => {
      console.warn(`[usage] Could not report ${label}`, error);
    });
}

export function reportTurnUsage(report: TurnUsageReport | null): void {
  if (!report || !report.turnId || report.models.length === 0) return;
  post('/api/usage/turn', { ...report }, 'turn usage');
}

export function reportQuotaReading(report: QuotaReport | null): void {
  if (!report || report.windows.length === 0) return;
  post('/api/usage/quota', { ...report }, 'quota');
}

/** Test-only: wait for queued reports. */
export function __flushUsageReportsForTests(): Promise<void> {
  return chain;
}
