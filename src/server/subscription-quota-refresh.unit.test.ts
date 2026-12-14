import { describe, expect, it, vi } from 'vitest';

import type { SubscriptionQuotaReading } from '../shared/subscriptionQuota';
import { reportBuiltinRateLimitEvent } from './agent-session';
import { handleSessionOperationRoute } from './routes/session-operations';
import {
  createQuotaRefresher,
  isQuotaAuthError,
  setSubscriptionQuotaReader,
} from './subscription-quota-refresh';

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

  it('silently refreshes credentials once on 401 and retries successfully', async () => {
    const clock = 1_000_000;
    const report = vi.fn();
    const refreshCredentials = vi.fn(async () => true);
    const read = vi.fn<() => Promise<SubscriptionQuotaReading[] | null>>()
      .mockRejectedValueOnce(Object.assign(new Error('HTTP 401 Unauthorized'), { status: 401 }))
      .mockResolvedValueOnce([{ ...reading, utilization: 48 }]);
    const refresh = createQuotaRefresher({ read, report, refreshCredentials, now: () => clock });

    const result = await refresh();
    expect(result).toEqual({ status: 'refreshed', refreshedAt: 1_000_000 });
    expect(refreshCredentials).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledWith([expect.objectContaining({ utilization: 48 })]);
  });

  it('stops after at most one retry when 401 persists, preserving last refreshedAt without false usedUp', async () => {
    let clock = 1_000_000;
    const report = vi.fn();
    const refreshCredentials = vi.fn(async () => true);
    const read = vi.fn<() => Promise<SubscriptionQuotaReading[] | null>>()
      .mockResolvedValueOnce([reading])
      .mockRejectedValueOnce(new Error('authentication_error: token expired'))
      .mockRejectedValueOnce(new Error('authentication_error: token expired'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const refresh = createQuotaRefresher({ read, report, refreshCredentials, now: () => clock });

    expect(await refresh()).toEqual({ status: 'refreshed', refreshedAt: 1_000_000 });
    clock += 20_000;
    const failed = await refresh();
    expect(failed).toEqual({ status: 'failed', refreshedAt: 1_000_000 });
    expect(refreshCredentials).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(3);
    // Only the initial good reading was reported; 401 failure never reports rejected/usedUp.
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('does not trigger credential refresh on non-401 errors (429/500/network timeout) and preserves snapshot', async () => {
    let clock = 1_000_000;
    const report = vi.fn();
    const refreshCredentials = vi.fn(async () => true);
    const read = vi.fn<() => Promise<SubscriptionQuotaReading[] | null>>()
      .mockResolvedValueOnce([reading])
      .mockRejectedValueOnce(Object.assign(new Error('HTTP 429 Too Many Requests'), { status: 429 }))
      .mockRejectedValueOnce(new Error('ETIMEDOUT'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const refresh = createQuotaRefresher({ read, report, refreshCredentials, now: () => clock });

    expect(await refresh()).toEqual({ status: 'refreshed', refreshedAt: 1_000_000 });
    clock += 20_000;
    expect(await refresh()).toEqual({ status: 'failed', refreshedAt: 1_000_000 });
    clock += 6_000;
    expect(await refresh()).toEqual({ status: 'failed', refreshedAt: 1_000_000 });
    expect(refreshCredentials).not.toHaveBeenCalled();
    expect(isQuotaAuthError(new Error('HTTP 429 Too Many Requests'))).toBe(false);
    expect(isQuotaAuthError(new Error('HTTP 401 invalid_token'))).toBe(true);
  });

  it('never reports Claude quota for DeepSeek, org gateway, or custom Anthropic-compatible providers', async () => {
    const report = vi.fn();
    const rateLimitInfo = {
      status: 'rejected',
      rateLimitType: 'five_hour',
      utilization: 1,
      resetsAt: 1_900_000_000,
    };

    expect(reportBuiltinRateLimitEvent(rateLimitInfo, { providerId: 'deepseek' }, report)).toBe(false);
    expect(
      reportBuiltinRateLimitEvent(
        rateLimitInfo,
        { providerId: 'org:eentmzk', baseUrl: 'http://127.0.0.1:41234/v1/orgs/eentmzk/llm', apiKey: 'org-loopback' },
        report,
      ),
    ).toBe(false);
    expect(
      reportBuiltinRateLimitEvent(
        rateLimitInfo,
        { baseUrl: 'https://proxy.custom-anthropic.example/v1', apiKey: 'sk-custom' },
        report,
      ),
    ).toBe(false);
    expect(report).not.toHaveBeenCalled();

    // Official Claude subscription env DOES report
    expect(reportBuiltinRateLimitEvent(rateLimitInfo, { providerId: 'anthropic-sub' }, report)).toBe(true);
    expect(report).toHaveBeenCalledTimes(1);

    // /api/subscription-quota/refresh route returns unavailable when reader returns null (non-subscription session)
    setSubscriptionQuotaReader(async () => null);
    const resp = await handleSessionOperationRoute(
      '/api/subscription-quota/refresh',
      new Request('http://local/api/subscription-quota/refresh', { method: 'POST' }),
      { workspacePath: '/workspace' },
    );
    expect(resp?.status).toBe(200);
    expect(await resp?.json()).toEqual({ status: 'unavailable', refreshedAt: null });
  });
});
