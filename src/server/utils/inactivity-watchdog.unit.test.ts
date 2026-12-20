import { describe, expect, it } from 'vitest';

import { InactivityWatchdog } from './inactivity-watchdog';

const INTERVAL = 30 * 1000;

function fakeClock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => { t += ms; },
  };
}

describe('InactivityWatchdog dynamic timeout', () => {
  it('can extend the timeout without resetting the idle clock', () => {
    const clock = fakeClock();
    const wd = new InactivityWatchdog({ timeoutMs: 10 * 60 * 1000, intervalMs: INTERVAL, now: clock.now });

    for (let i = 0; i < 10; i++) {
      clock.advance(INTERVAL);
      expect(wd.evaluateTick().fire).toBe(false);
    }

    wd.setTimeoutMs(30 * 60 * 1000);

    for (let i = 0; i < 30; i++) {
      clock.advance(INTERVAL);
      expect(wd.evaluateTick().fire).toBe(false);
    }

    expect(wd.idleMs()).toBe(20 * 60 * 1000);
  });

  it('supports Infinity timeout for in-flight tools and reverts cleanly to a finite timeout', () => {
    const clock = fakeClock();
    const wd = new InactivityWatchdog({ timeoutMs: 10 * 60 * 1000, intervalMs: INTERVAL, now: clock.now });

    wd.setTimeoutMs(Number.POSITIVE_INFINITY);
    // 3 hours of active ticks without events must never fire.
    for (let i = 0; i < 360; i++) {
      clock.advance(INTERVAL);
      expect(wd.evaluateTick().fire).toBe(false);
    }
    expect(wd.idleMs()).toBe(3 * 60 * 60 * 1000);

    // Reverting after tool completion with fresh activity restores the 10-minute baseline.
    wd.markActivity();
    wd.setTimeoutMs(10 * 60 * 1000);
    for (let i = 0; i < 20; i++) {
      clock.advance(INTERVAL);
      expect(wd.evaluateTick().fire).toBe(false);
    }
    clock.advance(INTERVAL);
    expect(wd.evaluateTick().fire).toBe(true);

    expect(() => wd.setTimeoutMs(0)).toThrow();
    expect(() => wd.setTimeoutMs(-1)).toThrow();
    expect(() => wd.setTimeoutMs(Number.NaN)).toThrow();
    expect(() => wd.setTimeoutMs(Number.NEGATIVE_INFINITY)).toThrow();
  });
});
