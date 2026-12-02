import { useEffect, useState } from 'react';

import type { SubscriptionQuotaReading, SubscriptionQuotaState } from '../../shared/subscriptionQuota';
import { getSubscriptionQuotaState, SUBSCRIPTION_QUOTA_CHANGED_EVENT } from '@/api/subscriptionQuota';
import { listenWithCleanup } from '@/utils/tauriListen';

/** Re-render often enough for "resets in 2h 14m" and stale windows to stay true. */
const CLOCK_TICK_MS = 30_000;

/**
 * The Rust store's quota readings plus a coarse clock. Read-only: readings are
 * only produced by the runtime adapters (see subscription_quota.md).
 */
export function useSubscriptionQuota(): { readings: SubscriptionQuotaReading[]; now: number } {
  const [readings, setReadings] = useState<SubscriptionQuotaReading[]>([]);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const controller = new AbortController();
    let revision = 0;
    // A missing or malformed payload means "no readings", never a crash in the composer.
    const apply = (state: SubscriptionQuotaState | null | undefined) =>
      setReadings(Array.isArray(state?.readings) ? state.readings : []);
    void (async () => {
      await listenWithCleanup<SubscriptionQuotaState>(
        SUBSCRIPTION_QUOTA_CHANGED_EVENT,
        event => {
          revision += 1;
          apply(event.payload);
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      // A change can land between registration and this read; keep the newer one.
      const started = revision;
      try {
        const state = await getSubscriptionQuotaState();
        if (!controller.signal.aborted && revision === started) apply(state);
      } catch {
        // No readings yet is a valid, silent state.
      }
    })();
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  return { readings, now };
}
