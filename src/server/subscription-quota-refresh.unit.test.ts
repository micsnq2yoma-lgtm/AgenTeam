import { describe, expect, it, vi } from 'vitest';

import type { SubscriptionQuotaReading } from '../shared/subscriptionQuota';
import { createQuotaRefresher } from './subscription-quota-refresh';

const reading: SubscriptionQuotaReading = {
  provider: 'claude',
  windowKey: 'five_hour',
  utilization: 40,
  resetsAt: 2_000_000,
  status: null,
  windowMinutes: 300,
  observedAt: 1_000,
  source: 'claude-sdk',
};

function setup(read: () => Promise<SubscriptionQuotaReading[] | null>) {
  let clock = 1_000_000;
  const report = vi.fn();
  const refresh = createQuotaRefresher({ read, report, now: () => clock, minIntervalMs: 60_000 });
  return { refresh, report, advance: (ms: number) => { clock += ms; } };
}

describe('createQuotaRefresher', () => {
  it('reports a live read and throttles the next one for a minute', async () => {
    const read = vi.fn(async () => [reading]);
    const { refresh, report, advance } = setup(read);
    expect(await refresh()).toEqual({ status: 'refreshed', refreshedAt: 1_000_000 });
    expect(report).toHaveBeenCalledWith([reading]);
    advance(30_000);
    expect((await refresh()).status).toBe('throttled');
    expect(read).toHaveBeenCalledTimes(1);
    advance(31_000);
    expect((await refresh()).status).toBe('refreshed');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('shares one in-flight read between concurrent callers', async () => {
    let resolve!: (value: SubscriptionQuotaReading[]) => void;
    const read = vi.fn(() => new Promise<SubscriptionQuotaReading[]>(r => { resolve = r; }));
    const { refresh } = setup(read);
    const a = refresh();
    const b = refresh();
    resolve([reading]);
    expect(await a).toEqual(await b);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('does not throttle when no live runtime could answer', async () => {
    const read = vi.fn(async () => null);
    const { refresh, report } = setup(read);
    expect((await refresh()).status).toBe('unavailable');
    expect((await refresh()).status).toBe('unavailable');
    expect(read).toHaveBeenCalledTimes(2);
    expect(report).not.toHaveBeenCalled();
  });

  it('keeps reporting a failure while throttled, then retries', async () => {
    const read = vi.fn<() => Promise<SubscriptionQuotaReading[] | null>>()
      .mockRejectedValueOnce(new Error('usage endpoint 429'))
      .mockResolvedValueOnce([reading]);
    const { refresh, advance } = setup(read);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await refresh()).toEqual({ status: 'failed', refreshedAt: null });
    advance(2_000);
    expect((await refresh()).status).toBe('failed');
    advance(5_000);
    expect((await refresh()).status).toBe('refreshed');
  });

  it('does not report an empty answer but counts it as a successful read', async () => {
    const { refresh, report } = setup(async () => []);
    expect((await refresh()).status).toBe('refreshed');
    expect(report).not.toHaveBeenCalled();
  });

  it('uses short failure backoff and preserves last refreshedAt across transient errors', async () => {
    let clock = 1_000_000;
    const report = vi.fn();
    const read = vi.fn<() => Promise<SubscriptionQuotaReading[] | null>>()
      .mockResolvedValueOnce([reading])
      .mockRejectedValueOnce(new Error('usage endpoint 429'))
      .mockResolvedValueOnce([{ ...reading, utilization: 55 }]);
    const refresh = createQuotaRefresher({ read, report, now: () => clock });

    expect(await refresh()).toEqual({ status: 'refreshed', refreshedAt: 1_000_000 });
    clock += 16_000;
    expect(await refresh()).toEqual({ status: 'failed', refreshedAt: 1_000_000 });
    // Still within short failure backoff -> does not hammer endpoint immediately
    clock += 2_000;
    expect(await refresh()).toEqual({ status: 'failed', refreshedAt: 1_000_000 });
    expect(read).toHaveBeenCalledTimes(2);
    // Past short failure backoff (5s) -> retries and recovers without waiting 60s
    clock += 4_000;
    expect(await refresh()).toEqual({ status: 'refreshed', refreshedAt: 1_022_000 });
    expect(read).toHaveBeenCalledTimes(3);
  });
});
