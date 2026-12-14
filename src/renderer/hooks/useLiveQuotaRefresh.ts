import { useEffect, useState } from 'react';

import { useTabApiOptional } from '@/context/TabContext';

/** Matches the Sidecar's per-subscription throttle. */
export const LIVE_QUOTA_REFRESH_INTERVAL_MS = 60_000;

type RefreshStatus = 'refreshed' | 'throttled' | 'unavailable' | 'failed';

/**
 * While `active` (the usage card is open on a subscription Session), ask the
 * Session Sidecar to read the quota now, then every minute. Readings arrive
 * through the existing `subscription-quota:changed` event; this hook only
 * tracks whether a read is running and whether the last one failed.
 */
export function useLiveQuotaRefresh(active: boolean): { refreshing: boolean; failed: boolean } {
  const tabApi = useTabApiOptional();
  const apiPost = tabApi?.apiPost;
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);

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
