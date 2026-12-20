import { useEffect, useState } from 'react';

import { refreshAntigravityQuota } from '@/api/subscriptionQuota';
import { useTabApiOptional } from '@/context/TabContext';
import type { SubscriptionQuotaProvider } from '../../shared/subscriptionQuota';

/** Matches the card-open periodic poll cadence (Sidecar enforces 15s min interval). */
export const LIVE_QUOTA_REFRESH_INTERVAL_MS = 60_000;

type RefreshStatus = 'refreshed' | 'throttled' | 'unavailable' | 'failed';
type QuotaApiPost = <T>(path: string, body?: unknown, options?: { signal?: AbortSignal }) => Promise<T>;

/**
 * One live read for a subscription provider. Claude/Codex go through the
 * Sidecar's live runtime; Antigravity uses the official `agy` CLI through the
 * Rust owner of the quota store (throttled there, so mount + open stay cheap).
 */
async function requestLiveQuotaRefresh(
  provider: SubscriptionQuotaProvider,
  apiPost: QuotaApiPost | undefined,
  signal?: AbortSignal,
): Promise<RefreshStatus | undefined> {
  if (provider === 'antigravity') {
    try {
      const result = await refreshAntigravityQuota();
      return result?.status;
    } catch {
      // A missing command or transport error is not a vendor quota failure: keep the last state.
      return undefined;
    }
  }
  if (!apiPost) return undefined;
  try {
    const result = await apiPost<{ status?: RefreshStatus }>(
      '/api/subscription-quota/refresh',
      undefined,
      { signal },
    );
    return result?.status;
  } catch {
    // An unreachable Sidecar is not a quota failure: keep the last state.
    return undefined;
  }
}

/**
 * Keeps subscription quota fresh for the active subscription Session:
 * - On mount or whenever `quotaProvider` transitions to a valid subscription
 *   (e.g. switching back to a Claude session), triggers a one-shot live read
 *   even while the card is closed (`active === false`).
 * - While `active` (the usage card is open on a subscription Session), reads
 *   immediately, polls every minute, and refreshes when returning to the window.
 * - Never sends a request when `quotaProvider` is null (DeepSeek / API / org).
 * Readings arrive through the existing `subscription-quota:changed` event; this
 * hook only tracks whether a read is running and whether the last one failed.
 */
export function useLiveQuotaRefresh(
  active: boolean,
  quotaProvider?: SubscriptionQuotaProvider | null,
): { refreshing: boolean; failed: boolean } {
  const tabApi = useTabApiOptional();
  // Antigravity refreshes through Tauri invoke and must work without a Tab (launcher ring).
  const apiPost = quotaProvider === 'antigravity' ? undefined : tabApi?.apiPost;
  const canRefresh = quotaProvider === 'antigravity' || !!apiPost;
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);

  // Trigger a one-shot refresh when mounting or switching onto a subscription session,
  // even while the quota popover card is closed.
  useEffect(() => {
    if (!quotaProvider || !canRefresh) return;
    const controller = new AbortController();
    void (async () => {
      const status = await requestLiveQuotaRefresh(quotaProvider, apiPost, controller.signal);
      if (!controller.signal.aborted && status !== undefined) setFailed(status === 'failed');
    })();
    return () => {
      controller.abort();
    };
  }, [quotaProvider, apiPost, canRefresh]);

  useEffect(() => {
    if (!active || !quotaProvider || !canRefresh) return;
    const controller = new AbortController();
    const refresh = async () => {
      setRefreshing(true);
      try {
        const status = await requestLiveQuotaRefresh(quotaProvider, apiPost, controller.signal);
        if (!controller.signal.aborted && status !== undefined) setFailed(status === 'failed');
      } finally {
        if (!controller.signal.aborted) setRefreshing(false);
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), LIVE_QUOTA_REFRESH_INTERVAL_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void refresh();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      setRefreshing(false);
    };
  }, [active, quotaProvider, apiPost, canRefresh]);

  return { refreshing: active && refreshing, failed: active && failed };
}
