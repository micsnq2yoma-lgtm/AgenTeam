import type { SubscriptionQuotaReading } from '../shared/subscriptionQuota';
import { managementApi } from './utils/management-api-client';

type Send = (readings: SubscriptionQuotaReading[]) => Promise<unknown>;

const defaultSend: Send = readings =>
  managementApi('/api/subscription-quota/report', 'POST', { readings }, { timeoutMs: 3_000 });

/**
 * Forwards quota readings observed in this Sidecar to the app-level store.
 * Vendors repeat the same reading on many consecutive events, so an unchanged
 * window is not re-sent. Delivery is best effort: a lost report only delays
 * the panel until the next vendor event, and never affects the turn.
 */
export function createSubscriptionQuotaReporter(send: Send = defaultSend) {
  const lastSent = new Map<string, string>();
  return (readings: readonly (SubscriptionQuotaReading | null)[]): void => {
    const fresh = readings.filter((reading): reading is SubscriptionQuotaReading => {
      if (!reading) return false;
      const key = `${reading.provider}:${reading.windowKey}`;
      const fingerprint = `${reading.utilization}|${reading.status}|${reading.resetsAt}`;
      if (lastSent.get(key) === fingerprint) return false;
      lastSent.set(key, fingerprint);
      return true;
    });
    if (fresh.length === 0) return;
    void send(fresh).catch(() => {
      // Allow the same reading to be retried on the next vendor event.
      for (const reading of fresh) lastSent.delete(`${reading.provider}:${reading.windowKey}`);
    });
  };
}

export const reportSubscriptionQuota = createSubscriptionQuotaReporter();
