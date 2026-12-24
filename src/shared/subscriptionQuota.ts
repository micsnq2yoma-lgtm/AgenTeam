/**
 * Subscription quota readings: the shared vocabulary between the Node runtime
 * adapters (which observe vendor events), the Rust store (the single
 * persistence owner) and the renderer (chip, panel, warnings).
 *
 * Readings come from events the vendor sends with a turn (Claude
 * `rate_limit_event`, Codex `account/rateLimits/updated`) and from on-demand
 * reads through the live runtime (Claude `get_usage`, Codex
 * `account/rateLimits/read`). See specs/tech_docs/subscription_quota.md.
 */
import { modelLooksLikeRuntime } from './types/runtime';

export type SubscriptionQuotaProvider = 'claude' | 'codex' | 'antigravity';

export type SubscriptionQuotaStatus = 'allowed' | 'warning' | 'rejected';

export type SubscriptionQuotaSource = 'claude-sdk' | 'claude-code' | 'codex' | 'antigravity-cli';

export interface SubscriptionQuotaReading {
  provider: SubscriptionQuotaProvider;
  /** Stable key of the window within the provider, e.g. `five_hour`, `codex:primary`. */
  windowKey: string;
  /** Share of the window used, 0–100 (Codex may exceed 100); null when the vendor did not say. */
  utilization: number | null;
  /** When the window resets, Unix milliseconds; null when unknown. */
  resetsAt: number | null;
  status: SubscriptionQuotaStatus | null;
  /** Window length in minutes when known (Codex reports it; Claude windows are implied by their key). */
  windowMinutes: number | null;
  /** When this reading was observed, Unix milliseconds. */
  observedAt: number;
  source: SubscriptionQuotaSource;
  isUsingOverage?: boolean;
}

export interface SubscriptionQuotaState {
  readings: SubscriptionQuotaReading[];
}

const CLAUDE_WINDOW_MINUTES: Record<string, number> = {
  five_hour: 300,
  seven_day: 10_080,
  seven_day_opus: 10_080,
  seven_day_sonnet: 10_080,
  seven_day_overage_included: 10_080,
};

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function claudeStatus(value: unknown): SubscriptionQuotaStatus | null {
  if (value === 'allowed') return 'allowed';
  if (value === 'allowed_warning') return 'warning';
  if (value === 'rejected') return 'rejected';
  return null;
}

/**
 * Claude Agent SDK / Claude Code `rate_limit_event.rate_limit_info`.
 * `utilization` is a 0–1 fraction (verified against production logs) and
 * `resetsAt` is Unix seconds; either may be absent.
 */
export function readingFromClaudeRateLimit(
  info: unknown,
  source: 'claude-sdk' | 'claude-code',
  observedAt: number,
): SubscriptionQuotaReading | null {
  if (!info || typeof info !== 'object') return null;
  const record = info as Record<string, unknown>;
  const windowKey = typeof record.rateLimitType === 'string' && record.rateLimitType
    ? record.rateLimitType
    : null;
  if (!windowKey) return null;
  const fraction = finite(record.utilization);
  const resetsAtSeconds = finite(record.resetsAt);
  return {
    provider: 'claude',
    ...(typeof record.isUsingOverage === 'boolean' ? { isUsingOverage: record.isUsingOverage } : {}),
    windowKey,
    utilization: fraction === null ? null : Math.max(0, fraction * 100),
    resetsAt: resetsAtSeconds === null ? null : resetsAtSeconds * 1000,
    status: claudeStatus(record.status),
    windowMinutes: CLAUDE_WINDOW_MINUTES[windowKey] ?? null,
    observedAt,
    source,
  };
}

/**
 * Codex app-server `account/rateLimits/updated` params (`{ rateLimits }`),
 * per codex-rs app-server-protocol v2 `RateLimitSnapshot`: `primary` /
 * `secondary` windows with `usedPercent` (0–100, may exceed 100),
 * `windowDurationMins` and `resetsAt` (Unix seconds).
 */
export function readingsFromCodexRateLimits(params: unknown, observedAt: number): SubscriptionQuotaReading[] {
  if (!params || typeof params !== 'object') return [];
  const snapshot = (params as Record<string, unknown>).rateLimits;
  if (!snapshot || typeof snapshot !== 'object') return [];
  const record = snapshot as Record<string, unknown>;
  const limitId = typeof record.limitId === 'string' && record.limitId ? record.limitId : 'codex';
  const readings: SubscriptionQuotaReading[] = [];
  for (const slot of ['primary', 'secondary'] as const) {
    const window = record[slot];
    if (!window || typeof window !== 'object') continue;
    const w = window as Record<string, unknown>;
    const used = finite(w.usedPercent);
    const resetsAtSeconds = finite(w.resetsAt);
    readings.push({
      provider: 'codex',
      windowKey: `${limitId}:${slot}`,
      utilization: used === null ? null : Math.max(0, used),
      resetsAt: resetsAtSeconds === null ? null : resetsAtSeconds * 1000,
      // Codex states no per-window status; a full window is the only reliable "rejected".
      status: used !== null && used >= 100 ? 'rejected' : null,
      windowMinutes: finite(w.windowDurationMins),
      observedAt,
      source: 'codex',
    });
  }
  return readings;
}

/** Windows of the Claude `get_usage` control reply that map onto passive window keys. */
const CLAUDE_USAGE_WINDOWS = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'] as const;

function isoMillis(value: unknown): number | null {
  if (typeof value !== 'string' || !value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Claude `get_usage` control reply (`usage_EXPERIMENTAL…` in the Agent SDK,
 * the data behind `/usage`). Unlike `rate_limit_event`, `utilization` is
 * already 0–100 and `resets_at` is ISO 8601. Returns [] when plan limits do
 * not apply (API key, 3P provider) or the CLI could not fetch them.
 */
export function readingsFromClaudeUsage(
  reply: unknown,
  source: 'claude-sdk' | 'claude-code',
  observedAt: number,
): SubscriptionQuotaReading[] {
  if (!reply || typeof reply !== 'object') return [];
  const limits = (reply as Record<string, unknown>).rate_limits;
  if (!limits || typeof limits !== 'object') return [];
  const record = limits as Record<string, unknown>;
  const readings: SubscriptionQuotaReading[] = [];
  for (const windowKey of CLAUDE_USAGE_WINDOWS) {
    const window = record[windowKey];
    if (!window || typeof window !== 'object') continue;
    const w = window as Record<string, unknown>;
    const used = finite(w.utilization);
    const resetsAt = isoMillis(w.resets_at);
    if (used === null && resetsAt === null) continue;
    readings.push({
      provider: 'claude',
      windowKey,
      utilization: used === null ? null : Math.max(0, used),
      resetsAt,
      status: used !== null && used >= 100 ? 'rejected' : null,
      windowMinutes: CLAUDE_WINDOW_MINUTES[windowKey] ?? null,
      observedAt,
      source,
    });
  }
  return readings;
}

/** Sentinel epoch threshold: `agy usage --json` returns `1970-01-01T00:00:00Z` when a bucket is untouched. */
const ANTIGRAVITY_SENTINEL_RESET_MAX_MS = Date.UTC(1970, 0, 2, 0, 0, 0);

const ANTIGRAVITY_WARNING_REMAINING_FRACTION = 0.15;

function antigravityWindowMinutes(window: unknown): number | null {
  if (typeof window !== 'string') return null;
  const normalized = window.trim().toLowerCase();
  if (normalized === '5h') return 300;
  if (normalized === 'weekly') return 10_080;
  return null;
}

function antigravityStatusFromRemaining(remainingFraction: number | null): SubscriptionQuotaStatus | null {
  if (remainingFraction === null) return null;
  if (remainingFraction <= 0) return 'rejected';
  if (remainingFraction <= ANTIGRAVITY_WARNING_REMAINING_FRACTION) return 'warning';
  return 'allowed';
}

/**
 * Official Antigravity CLI `agy usage --json` reply.
 *
 * Schema verified in Phase 0 PoC-5:
 *   `{ status: "SUCCESS", command: { name: "usage", data: { groups: [{ buckets: [...] }] } } }`
 *
 * Key transformations:
 *   - `remaining_fraction` (0..1 remaining) → `utilization = clamp((1 - remaining_fraction) * 100, 0, 100)`
 *   - `reset_time <= 1970-01-02T00:00:00Z` (untouched sentinel) → `resetsAt: null`
 *   - `window`: `'5h' -> 300`, `'weekly' -> 10080`
 *   - `status`: `<= 0 -> 'rejected'`, `<= 0.15 -> 'warning'`, else `'allowed'`
 */
export function readingsFromAntigravityUsage(
  payload: unknown,
  observedAt: number,
): SubscriptionQuotaReading[] {
  if (!payload || typeof payload !== 'object') return [];
  const root = payload as Record<string, unknown>;
  if (typeof root.status !== 'string' || root.status.toUpperCase() !== 'SUCCESS') {
    return [];
  }
  const command = root.command;
  if (!command || typeof command !== 'object') return [];
  // /quota aliases /usage and both answer as usage; anything else is not a quota reply.
  if ((command as Record<string, unknown>).name !== 'usage') return [];
  const data = (command as Record<string, unknown>).data;
  const groups = data && typeof data === 'object'
    ? (data as Record<string, unknown>).groups
    : undefined;
  if (!Array.isArray(groups)) return [];

  const readings: SubscriptionQuotaReading[] = [];
  const seenKeys = new Set<string>();

  for (const group of groups) {
    if (!group || typeof group !== 'object') continue;
    const g = group as Record<string, unknown>;
    if (typeof g.name !== 'string' || !g.name.trim()) continue;
    const buckets = g.buckets;
    if (!Array.isArray(buckets)) continue;

    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== 'object') continue;
      const b = bucket as Record<string, unknown>;
      // Disabled means unmetered; drawing it as unused would invent headroom.
      if (b.disabled === true) continue;
      const windowKey = typeof b.id === 'string' ? b.id.trim() : '';
      if (!windowKey || seenKeys.has(windowKey)) continue;

      const remaining = finite(b.remaining_fraction);
      if (remaining === null) continue;
      const rawResetMs = isoMillis(b.reset_time);
      const resetsAt = rawResetMs !== null && rawResetMs > ANTIGRAVITY_SENTINEL_RESET_MAX_MS
        ? rawResetMs
        : null;

      const utilization = Math.round(Math.max(0, Math.min(100, (1 - remaining) * 100)) * 100) / 100;

      seenKeys.add(windowKey);
      readings.push({
        provider: 'antigravity',
        windowKey,
        utilization,
        resetsAt,
        status: antigravityStatusFromRemaining(remaining),
        windowMinutes: antigravityWindowMinutes(b.window),
        observedAt,
        source: 'antigravity-cli',
      });
    }
  }

  return readings;
}

// ===== Presentation policy (renderer) =====

export type QuotaSeverity = 'ample' | 'steady' | 'warning' | 'critical' | 'stale';

export const QUOTA_AMPLE_PERCENT = 30;
export const QUOTA_WARNING_PERCENT = 60;
export const QUOTA_CRITICAL_PERCENT = 80;

export function usageLevel(percent: number): QuotaSeverity {
  if (percent > QUOTA_CRITICAL_PERCENT) return 'critical';
  if (percent > QUOTA_WARNING_PERCENT) return 'warning';
  return percent > QUOTA_AMPLE_PERCENT ? 'steady' : 'ample';
}

export function antigravityQuotaFamilyForModel(model?: string | null): 'gemini' | '3p' | null {
  const id = model?.trim().toLowerCase().split('/').pop() ?? '';
  if (/^(?:gemini|neon|carbon|helium|hydrogen|orchestrator|argon)/.test(id)) return 'gemini';
  if (/^(?:claude|gpt|openai|opus|sonnet|haiku|o[134](?:$|[-.\s]))/.test(id)) return '3p';
  return null;
}

/** A reading whose window already reset says nothing about the new window. */
export function isQuotaReadingStale(reading: SubscriptionQuotaReading, now: number): boolean {
  return reading.resetsAt !== null && reading.resetsAt <= now;
}

export function quotaSeverity(reading: SubscriptionQuotaReading, now: number): QuotaSeverity {
  if (isQuotaReadingStale(reading, now)) return 'stale';
  if (reading.status === 'rejected') return 'critical';
  const level = usageLevel(reading.utilization ?? 0);
  return reading.status === 'warning' && (level === 'ample' || level === 'steady') ? 'warning' : level;
}

const SEVERITY_RANK: Record<QuotaSeverity, number> = { critical: 4, warning: 3, steady: 2, ample: 1, stale: 0 };

/** Tightest first: severity, then share used, then the window that resets soonest. */
export function compareQuotaReadings(a: SubscriptionQuotaReading, b: SubscriptionQuotaReading, now: number): number {
  const severity = SEVERITY_RANK[quotaSeverity(b, now)] - SEVERITY_RANK[quotaSeverity(a, now)];
  if (severity !== 0) return severity;
  const used = (b.utilization ?? -1) - (a.utilization ?? -1);
  if (used !== 0) return used;
  return (a.resetsAt ?? Number.MAX_SAFE_INTEGER) - (b.resetsAt ?? Number.MAX_SAFE_INTEGER);
}

// Keep the panel, ring and notices aligned even for cached CLI snapshots.
function isVisibleQuotaWindow(reading: SubscriptionQuotaReading): boolean {
  return reading.provider !== 'antigravity' || reading.windowKey.startsWith('gemini-') || reading.windowKey.startsWith('3p-');
}

export function tightestQuotaReading(
  readings: readonly SubscriptionQuotaReading[],
  provider: SubscriptionQuotaProvider,
  now: number,
): SubscriptionQuotaReading | null {
  const own = readings.filter(reading => reading.provider === provider && isVisibleQuotaWindow(reading));
  if (own.length === 0) return null;
  return [...own].sort((a, b) => compareQuotaReadings(a, b, now))[0];
}

/** Providers ordered by their tightest window, for the quota panel. */
export function quotaProvidersByPressure(
  readings: readonly SubscriptionQuotaReading[],
  now: number,
  model?: string | null,
): { provider: SubscriptionQuotaProvider; windows: SubscriptionQuotaReading[] }[] {
  const family = antigravityQuotaFamilyForModel(model);
  const groups = new Map<SubscriptionQuotaProvider, SubscriptionQuotaReading[]>();
  for (const reading of readings) {
    if (!isVisibleQuotaWindow(reading)) continue;
    if (reading.provider === 'antigravity' && family && !reading.windowKey.startsWith(family + '-')) continue;
    groups.set(reading.provider, [...(groups.get(reading.provider) ?? []), reading]);
  }
  return [...groups.entries()]
    .map(([provider, windows]) => {
      windows.sort((a, b) => compareQuotaReadings(a, b, now));
      // Keep the tightest window first even when showing both pools.
      if (provider === 'antigravity' && !family) {
        const firstGemini = windows[0].windowKey.startsWith('gemini-');
        const rank = (r: SubscriptionQuotaReading) => Number(r.windowKey.startsWith('gemini-') !== firstGemini);
        windows.sort((a, b) => rank(a) - rank(b));
      }
      return { provider, windows };
    })
    .sort((a, b) => compareQuotaReadings(a.windows[0], b.windows[0], now));
}

export function quotaProviderForProviderId(
  providerId?: string | null,
): SubscriptionQuotaProvider | null {
  if (providerId === 'codex-sub' || providerId === 'codex-cli') return 'codex';
  if (providerId === 'antigravity-cli') return 'antigravity';
  if (providerId === 'anthropic-sub' || providerId === 'claude-code-cli') return 'claude';
  return null;
}

/**
 * A subscription quota panel is only truthful for models that belong to that
 * runtime family. An empty/unknown model is allowed through; an obvious model
 * from another family (for example `deepseek-*` under `claude-code`) is not.
 */
export function quotaProviderMatchesModel(
  provider: SubscriptionQuotaProvider,
  selectedModel?: string | null,
): boolean {
  const model = typeof selectedModel === 'string' ? selectedModel.trim() : '';
  if (!model) return true;
  if (provider === 'claude') return modelLooksLikeRuntime(model, 'claude-code');
  if (provider === 'codex') return modelLooksLikeRuntime(model, 'codex');
  if (provider === 'antigravity') return modelLooksLikeRuntime(model, 'antigravity');
  return true;
}

/**
 * Which subscription quota a session draws on.
 *
 * Explicit external runtimes (`claude-code`, `codex`, `antigravity`) always
 * take precedence over any fallback builtin `providerId` (for example, when a
 * user switches Launcher or Chat to Antigravity CLI while their previous
 * builtin default provider was `codex-sub`). Only when `runtime` is omitted or
 * `'builtin'` does `providerId` resolve the quota source.
 *
 * A stale `activeProviderGroupId` from an in-place external-runtime switch can
 * never override the actual builtin `providerId` (DeepSeek, org, and custom
 * API providers always resolve to null there). When `selectedModel` is known it
 * must also belong to the resolved provider's family, so a residual DeepSeek
 * model can never keep showing Claude/Codex/Antigravity quota.
 */
export function subscriptionQuotaProviderFor(input: {
  runtime?: string | null;
  providerId?: string | null;
  activeProviderGroupId?: string | null;
  selectedModel?: string | null;
}): SubscriptionQuotaProvider | null {
  const isBuiltinRuntime = !input.runtime || input.runtime === 'builtin';
  const runtimeQuota: SubscriptionQuotaProvider | null =
    input.runtime === 'claude-code' ? 'claude'
      : input.runtime === 'codex' ? 'codex'
        : input.runtime === 'antigravity' ? 'antigravity'
          : null;
  let quota: SubscriptionQuotaProvider | null = runtimeQuota
    ?? (isBuiltinRuntime ? quotaProviderForProviderId(input.providerId) : null);

  const activeGroupId = input.activeProviderGroupId?.trim();
  if (activeGroupId) {
    const groupQuota = quotaProviderForProviderId(activeGroupId);
    if (!groupQuota) {
      quota = null;
    } else if (isBuiltinRuntime && input.providerId) {
      // Builtin runtime: the actual provider being displayed/used owns the
      // quota, not a stale in-place target group from another session.
      quota = quotaProviderForProviderId(input.providerId);
    } else {
      quota = groupQuota;
    }
  }

  if (!quota) return null;
  return quotaProviderMatchesModel(quota, input.selectedModel) ? quota : null;
}

/**
 * Returns true only when a builtin SDK providerEnv represents an official
 * Claude subscription session (`anthropic-sub` OAuth login, no third-party
 * baseUrl, no API key, and no managed/org endpointSource).
 *
 * Prevents DeepSeek, org gateways (`org:*`), and custom Anthropic-compatible
 * providers from ever reporting or reading Claude subscription quota.
 */
export function isOfficialClaudeSubscriptionProviderEnv(
  providerEnv?: {
    providerId?: string | null;
    baseUrl?: string | null;
    apiKey?: string | null;
    endpointSource?: unknown;
  } | null,
): boolean {
  if (!providerEnv) return true;
  if (providerEnv.endpointSource) return false;
  const providerId = typeof providerEnv.providerId === 'string' ? providerEnv.providerId.trim() : '';
  if (providerId && providerId !== 'anthropic-sub') return false;
  const apiKey = typeof providerEnv.apiKey === 'string' ? providerEnv.apiKey.trim() : '';
  if (apiKey) return false;
  const baseUrl = typeof providerEnv.baseUrl === 'string' ? providerEnv.baseUrl.trim() : '';
  if (baseUrl) {
    try {
      const host = new URL(baseUrl).host.toLowerCase();
      if (host !== 'api.anthropic.com') return false;
    } catch {
      return false;
    }
  }
  return true;
}
