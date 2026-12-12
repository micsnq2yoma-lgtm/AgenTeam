import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('./browserMock', () => ({
  isTauriEnvironment: () => true,
}));

vi.mock('./tauriListen', () => ({
  listenWithCleanup: vi.fn().mockResolvedValue(() => {}),
}));

import {
  clearFrontendLogs,
  initFrontendLogger,
  restoreFrontendLogger,
  snapshotFrontendLogs,
  subscribeFrontendLogs,
} from './frontendLogger';

describe('frontendLogger Rust log subscription gate', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    clearFrontendLogs();
  });

  afterEach(() => {
    restoreFrontendLogger();
    clearFrontendLogs();
  });

  it('does not subscribe to Rust logs at init, backfills on first panel subscribe, and unsubscribes when last panel closes', async () => {
    invokeMock.mockResolvedValueOnce([
      {
        source: 'rust',
        level: 'info',
        message: '[boot] buffered-1',
        timestamp: '2026-12-12 01:00:00.001',
      },
      {
        source: 'rust',
        level: 'warn',
        message: '[search] buffered-2',
        timestamp: '2026-12-12 01:00:00.002',
      },
    ]);
    invokeMock.mockResolvedValue(undefined);

    initFrontendLogger();
    expect(invokeMock).not.toHaveBeenCalledWith('cmd_subscribe_rust_logs');

    const received: string[] = [];
    const unsub1 = subscribeFrontendLogs((entry) => received.push(entry.message));
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith('cmd_subscribe_rust_logs');

    // Second subscriber shares the active stream without re-subscribing.
    const unsub2 = subscribeFrontendLogs(() => {});
    expect(invokeMock).toHaveBeenCalledTimes(1);

    await vi.waitFor(() => {
      const rustLogs = snapshotFrontendLogs().filter((e) => e.source === 'rust');
      expect(rustLogs.map((e) => e.message)).toEqual([
        '[boot] buffered-1',
        '[search] buffered-2',
      ]);
    });
    expect(received).toEqual(['[boot] buffered-1', '[search] buffered-2']);

    // Closing one panel keeps the stream alive until the last subscriber leaves.
    unsub1();
    expect(invokeMock).not.toHaveBeenCalledWith('cmd_unsubscribe_rust_logs');

    unsub2();
    expect(invokeMock).toHaveBeenCalledWith('cmd_unsubscribe_rust_logs');
  });
});
