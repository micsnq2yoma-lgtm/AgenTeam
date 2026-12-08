import { afterEach, describe, expect, it } from 'vitest';
import {
  __resetPendingInboxDeliveriesForTest,
  getPendingInboxDeliveryCount,
  hasPendingInboxDeliveries,
  trackInboxDelivery,
} from './delivery-tracker';

describe('inbox delivery tracker', () => {
  afterEach(() => {
    __resetPendingInboxDeliveriesForTest();
  });

  it('tracks concurrent in-flight deliveries synchronously until each settles', async () => {
    expect(hasPendingInboxDeliveries()).toBe(false);
    expect(getPendingInboxDeliveryCount()).toBe(0);

    let resolveFirst!: (value: string) => void;
    let rejectSecond!: (reason?: unknown) => void;

    const first = trackInboxDelivery(
      () => new Promise<string>((resolve) => { resolveFirst = resolve; }),
    );
    expect(hasPendingInboxDeliveries()).toBe(true);
    expect(getPendingInboxDeliveryCount()).toBe(1);

    const second = trackInboxDelivery(
      () => new Promise<void>((_, reject) => { rejectSecond = reject; }),
    );
    expect(getPendingInboxDeliveryCount()).toBe(2);

    resolveFirst('ok');
    await expect(first).resolves.toBe('ok');
    expect(hasPendingInboxDeliveries()).toBe(true);
    expect(getPendingInboxDeliveryCount()).toBe(1);

    rejectSecond(new Error('boom'));
    await expect(second).rejects.toThrow('boom');
    expect(hasPendingInboxDeliveries()).toBe(false);
    expect(getPendingInboxDeliveryCount()).toBe(0);
  });

  it('clears the counter if the factory throws synchronously', async () => {
    const failed = trackInboxDelivery(() => {
      throw new Error('sync failure');
    });
    expect(hasPendingInboxDeliveries()).toBe(false);
    expect(getPendingInboxDeliveryCount()).toBe(0);
    await expect(failed).rejects.toThrow('sync failure');
  });
});
