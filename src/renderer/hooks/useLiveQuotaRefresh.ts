import { useEffect, useState } from 'react';

import { useTabApiOptional } from '@/context/TabContext';
import type { SubscriptionQuotaProvider } from '../../shared/subscriptionQuota';

/** Matches the card-open periodic poll cadence (Sidecar enforces 15s min interval). */
export const LIVE_QUOTA_REFRESH_INTERVAL_MS = 60_000;

type RefreshStatus = 'refreshed' | 'throttled' | 'unavailable' | 'failed';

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
  const apiPost = tabApi?.apiPost;
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);

  // Trigger a one-shot refresh when mounting or switching onto a subscription session,
  // even while the quota popover card is closed.
  useEffect(() => {
    if (!quotaProvider || !apiPost) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const result = await apiPost<{ status?: RefreshStatus }>(
          '/api/subscription-quota/refresh',
          undefined,
          { signal: controller.signal },
        );
        if (!controller.signal.aborted) setFailed(result?.status === 'failed');
      } catch {
        // An unreachable Sidecar is not a quota failure: keep the last state.
      }
    })();
    return () => {
      controller.abort();
    };
  }, [quotaProvider, apiPost]);

  useEffect(() => {
    if (!active || !apiPost) return;
    const controller = new AbortController();
    const refresh = async () => {
      setRefreshing(true);
      try {
        const result = await apiPost<{ status?: RefreshStatus }>(
          '/api/subscription-quota/refresh',
          undefined,
          { signal: controller.signal },
        );
        if (!controller.signal.aborted) setFailed(result?.status === 'failed');
      } catch {
        // An unreachable Sidecar is not a quota failure: keep the last state.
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
  }, [active, apiPost]);

  return { refreshing: active && refreshing, failed: active && failed };
}
