import { describe, expect, it, vi } from 'vitest';

import type { SubscriptionQuotaReading } from '../shared/subscriptionQuota';
import { createSubscriptionQuotaReporter } from './subscription-quota-reporter';

const base: SubscriptionQuotaReading = {
  provider: 'claude',
  windowKey: 'five_hour',
  utilization: 40,
  resetsAt: 1_800_000_000_000,
  status: 'allowed',
  windowMinutes: 300,
  observedAt: 1,
  source: 'claude-sdk',
};

describe('subscription quota reporter', () => {
  it('sends each changed window once and skips repeats the vendor sends on every event', async () => {
    const send = vi.fn(async (_readings: SubscriptionQuotaReading[]) => ({ ok: true }));
    const report = createSubscriptionQuotaReporter(send);
    report([base, null]);
    report([{ ...base, observedAt: 2 }]);
    report([{ ...base, utilization: 41, observedAt: 3 }]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toEqual([expect.objectContaining({ utilization: 41 })]);
  });

  it('retries a reading on the next event when delivery failed', async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue({ ok: true });
    const report = createSubscriptionQuotaReporter(send);
    report([base]);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    report([{ ...base, observedAt: 2 }]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('re-reports an unchanged reading after the observedAt heartbeat window so the UI freshness clock updates', () => {
    const send = vi.fn(async (_readings: SubscriptionQuotaReading[]) => ({ ok: true }));
    const report = createSubscriptionQuotaReporter(send);
    report([{ ...base, observedAt: 1_000_000 }]);
    // Immediate repeat stays deduped
    report([{ ...base, observedAt: 1_005_000 }]);
    expect(send).toHaveBeenCalledTimes(1);
    // After 60s heartbeat, same utilization still refreshes observedAt
    report([{ ...base, observedAt: 1_061_000 }]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toEqual([expect.objectContaining({ observedAt: 1_061_000 })]);
  });
});
