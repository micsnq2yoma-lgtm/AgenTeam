import type { SubscriptionQuotaReading } from '../shared/subscriptionQuota';
import { reportSubscriptionQuota } from './subscription-quota-reporter';

/**
 * On-demand subscription quota reads through the live runtime (Claude
 * `get_usage`, Codex `account/rateLimits/read`). Readings feed the same
 * reporter as passive vendor events, so the Rust store stays the only owner.
 *
 * - At most one read in flight; concurrent callers share it.
 * - At most one read per `minIntervalMs` (the vendors rate-limit their usage
 *   endpoints); a throttled call answers from the last attempt.
 * - Never starts a runtime: `read` returns null when there is no live session
 *   on a subscription, and the caller keeps the passive readings.
 */

export type QuotaRefreshStatus = 'refreshed' | 'throttled' | 'unavailable' | 'failed';

export interface QuotaRefreshResult {
  status: QuotaRefreshStatus;
  /** When the last successful read finished, Unix ms; null if none yet. */
  refreshedAt: number | null;
}

export const QUOTA_REFRESH_MIN_INTERVAL_MS = 15_000;
export const QUOTA_REFRESH_FAILURE_BACKOFF_MS = 5_000;

const AUTH_ERROR_RE = /\b401\b|unauthorized|authentication_error|invalid_token|token[\s_-]*expired|expired[\s_-]*token|auth_required/i;

/** Detect 401 / expired-token errors that warrant one silent credential refresh + retry. */
export function isQuotaAuthError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === 'object') {
    const record = error as Record<string, unknown>;
    if (record.status === 401 || record.statusCode === 401 || record.code === 401) {
      return true;
    }
    if (typeof record.message === 'string' && AUTH_ERROR_RE.test(record.message)) {
      return true;
    }
    if (record.cause !== undefined && isQuotaAuthError(record.cause)) {
      return true;
    }
  }
  return typeof error === 'string' && AUTH_ERROR_RE.test(error);
}

export function createQuotaRefresher(deps: {
  /** Null when no live runtime on a subscription can answer. */
  read: () => Promise<SubscriptionQuotaReading[] | null>;
  report: (readings: SubscriptionQuotaReading[]) => void;
  /** Optional silent credential refresh hook invoked at most once per 401 error. */
  refreshCredentials?: () => Promise<boolean | void>;
  now?: () => number;
  minIntervalMs?: number;
  failureBackoffMs?: number;
}) {
  const now = deps.now ?? Date.now;
  const minIntervalMs = deps.minIntervalMs ?? QUOTA_REFRESH_MIN_INTERVAL_MS;
  const failureBackoffMs = deps.failureBackoffMs
    ?? Math.min(QUOTA_REFRESH_FAILURE_BACKOFF_MS, minIntervalMs);
  let inFlight: Promise<QuotaRefreshResult> | null = null;
  let lastAttemptAt: number | null = null;
  let lastStatus: QuotaRefreshStatus | null = null;
  let refreshedAt: number | null = null;

  const applyReadings = (readings: SubscriptionQuotaReading[] | null): void => {
    if (readings === null) {
      lastStatus = 'unavailable';
      // Nothing was asked of the vendor; let the next call try again.
      lastAttemptAt = null;
      return;
    }
    if (readings.length > 0) deps.report(readings);
    refreshedAt = now();
    lastStatus = 'refreshed';
  };

  const run = async (): Promise<QuotaRefreshResult> => {
    lastAttemptAt = now();
    try {
      applyReadings(await deps.read());
    } catch (error) {
      if (isQuotaAuthError(error) && deps.refreshCredentials) {
        try {
          const refreshed = await deps.refreshCredentials();
          if (refreshed !== false) {
            applyReadings(await deps.read());
            return { status: lastStatus!, refreshedAt };
          }
        } catch (retryError) {
          console.warn(
            '[subscription-quota] live read failed after credential refresh:',
            retryError instanceof Error ? retryError.message : String(retryError),
          );
        }
      } else {
        console.warn('[subscription-quota] live read failed:', error instanceof Error ? error.message : String(error));
      }
      lastStatus = 'failed';
    }
    return { status: lastStatus!, refreshedAt };
  };

  return function refresh(): Promise<QuotaRefreshResult> {
    if (inFlight) return inFlight;
    if (lastAttemptAt !== null) {
      const elapsed = now() - lastAttemptAt;
      const cooldown = lastStatus === 'failed' ? failureBackoffMs : minIntervalMs;
      if (elapsed < cooldown) {
        // Report a recent failure as such, so the panel keeps saying so until backoff expires.
        return Promise.resolve({ status: lastStatus === 'failed' ? 'failed' : 'throttled', refreshedAt });
      }
    }
    inFlight = run().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
}

let quotaReader: () => Promise<SubscriptionQuotaReading[] | null> = async () => null;
let quotaCredentialRefresher: (() => Promise<boolean | void>) | undefined;

/**
 * The SessionEngine entry registers how to read through the live runtime, so
 * runtime modules can trigger a refresh at turn end without importing the
 * engine (which would be an import cycle).
 */
export function setSubscriptionQuotaReader(read: () => Promise<SubscriptionQuotaReading[] | null>): void {
  quotaReader = read;
}

/**
 * Optional silent credential refresh hook invoked once when a live quota read
 * fails with HTTP 401 / expired token. Must never log token material.
 */
export function setSubscriptionQuotaCredentialRefresher(
  refresh: (() => Promise<boolean | void>) | undefined,
): void {
  quotaCredentialRefresher = refresh;
}

/** This Sidecar's refresher. */
export const refreshSubscriptionQuota = createQuotaRefresher({
  read: () => quotaReader(),
  report: reportSubscriptionQuota,
  refreshCredentials: () => (quotaCredentialRefresher ? quotaCredentialRefresher() : Promise.resolve(false)),
});

/** Turn boundary: pick up what the turn consumed (throttled like any read). */
export function refreshSubscriptionQuotaAfterTurn(): void {
  setTimeout(() => {
    void refreshSubscriptionQuota().catch(() => {});
  }, 0);
}
