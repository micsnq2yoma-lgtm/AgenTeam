import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  INBOX_TURN_META_MAINTENANCE_INITIAL_DELAY_MS,
  INBOX_TURN_META_MAINTENANCE_INTERVAL_MS,
  startInboxTurnMetaMaintenance,
} from './turn-meta-maintenance';

describe('startInboxTurnMetaMaintenance (ISS-021 P0-5 B2)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs pruneExpiredPersistedInboxTurnMetas on low-frequency initial delay + interval and stops cleanly', () => {
    vi.useFakeTimers();
    const prune = vi.fn(() => 1);
    const stop = startInboxTurnMetaMaintenance({ prune });

    // Does not run synchronously during startup burst or reconcile hot path.
    expect(prune).not.toHaveBeenCalled();

    // Runs once after initial delay (30s).
    vi.advanceTimersByTime(INBOX_TURN_META_MAINTENANCE_INITIAL_DELAY_MS);
    expect(prune).toHaveBeenCalledTimes(1);

    // Runs again after 30 minutes.
    vi.advanceTimersByTime(INBOX_TURN_META_MAINTENANCE_INTERVAL_MS);
    expect(prune).toHaveBeenCalledTimes(2);

    // Stopping cancels subsequent sweeps.
    stop();
    vi.advanceTimersByTime(INBOX_TURN_META_MAINTENANCE_INTERVAL_MS * 2);
    expect(prune).toHaveBeenCalledTimes(2);
  });
});
