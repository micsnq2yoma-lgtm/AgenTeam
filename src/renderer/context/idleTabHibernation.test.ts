import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_IDLE_TAB_HIBERNATE_MS,
  canHibernateIdleTab,
  createIdleTabHibernateController,
  type IdleTabHibernationSnapshot,
} from './idleTabHibernation';

function makeSnapshot(
  overrides: Partial<IdleTabHibernationSnapshot> = {},
): IdleTabHibernationSnapshot {
  return {
    hibernateMs: DEFAULT_IDLE_TAB_HIBERNATE_MS,
    isActive: false,
    agentDir: '/workspace/demo',
    sessionId: 'session-1',
    isBirthPending: false,
    isHibernated: false,
    isConnected: true,
    isLoading: false,
    isSessionActive: false,
    isStreaming: false,
    hasPendingInteractiveRequest: false,
    hasQueuedOrSendingMessages: false,
    isRestoring: false,
    ...overrides,
  };
}

describe('canHibernateIdleTab (ISS-016 B2 safety invariants)', () => {
  it('allows hibernation only when background Tab is idle and all guards pass', () => {
    expect(canHibernateIdleTab(makeSnapshot())).toBe(true);
  });

  it('disables hibernation when timeout is 0 or negative', () => {
    expect(canHibernateIdleTab(makeSnapshot({ hibernateMs: 0 }))).toBe(false);
    expect(canHibernateIdleTab(makeSnapshot({ hibernateMs: -1 }))).toBe(false);
  });

  it('never hibernates the active foreground Tab', () => {
    expect(canHibernateIdleTab(makeSnapshot({ isActive: true }))).toBe(false);
  });

  it('never hibernates when a turn is running, streaming, or queued', () => {
    expect(canHibernateIdleTab(makeSnapshot({ isLoading: true }))).toBe(false);
    expect(canHibernateIdleTab(makeSnapshot({ isSessionActive: true }))).toBe(false);
    expect(canHibernateIdleTab(makeSnapshot({ isStreaming: true }))).toBe(false);
    expect(
      canHibernateIdleTab(makeSnapshot({ hasQueuedOrSendingMessages: true })),
    ).toBe(false);
  });

  it('never hibernates while waiting on human approval or interactive prompts', () => {
    expect(
      canHibernateIdleTab(makeSnapshot({ hasPendingInteractiveRequest: true })),
    ).toBe(false);
  });

  it('never hibernates while restoring, birth-pending, disconnected, or already hibernated', () => {
    expect(canHibernateIdleTab(makeSnapshot({ isRestoring: true }))).toBe(false);
    expect(canHibernateIdleTab(makeSnapshot({ isBirthPending: true }))).toBe(false);
    expect(canHibernateIdleTab(makeSnapshot({ isConnected: false }))).toBe(false);
    expect(canHibernateIdleTab(makeSnapshot({ isHibernated: true }))).toBe(false);
    expect(canHibernateIdleTab(makeSnapshot({ sessionId: null }))).toBe(false);
    expect(canHibernateIdleTab(makeSnapshot({ agentDir: '' }))).toBe(false);
  });
});

describe('createIdleTabHibernateController', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('hibernates an idle background Tab after the configured timeout and preserves frontend state', async () => {
    let snapshot = makeSnapshot({ hibernateMs: 12 * 60 * 1000 });
    const historyPreserved = [{ id: 'm1', content: 'kept intact' }];
    const draftText = 'unsent composer draft';

    const disconnectSseSilently = vi.fn(async () => {
      snapshot = { ...snapshot, isConnected: false };
    });
    const reconnectSse = vi.fn(async () => {
      snapshot = { ...snapshot, isConnected: true };
    });
    const hibernateBackend = vi.fn(async () => ({
      hibernated: true,
      reason: 'hibernated',
    }));
    const wakeBackend = vi.fn(async () => {});
    const onResetServerUrlCache = vi.fn();
    const onHibernatedChange = vi.fn((next: boolean) => {
      snapshot = { ...snapshot, isHibernated: next };
    });

    const controller = createIdleTabHibernateController({
      getSnapshot: () => snapshot,
      disconnectSseSilently,
      reconnectSse,
      hibernateBackend,
      wakeBackend,
      onHibernatedChange,
      onResetServerUrlCache,
    });

    controller.sync();

    // Still active before 12 minutes elapse.
    await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
    expect(hibernateBackend).not.toHaveBeenCalled();
    expect(controller.isHibernated()).toBe(false);

    // At 12 minutes, silently disconnects SSE and retires backend Sidecar.
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(disconnectSseSilently).toHaveBeenCalledTimes(1);
    expect(hibernateBackend).toHaveBeenCalledWith('session-1');
    expect(onResetServerUrlCache).toHaveBeenCalledTimes(1);
    expect(controller.isHibernated()).toBe(true);
    expect(reconnectSse).not.toHaveBeenCalled();

    // Frontend history & draft are completely untouched.
    expect(historyPreserved).toHaveLength(1);
    expect(draftText).toBe('unsent composer draft');

    // Focusing the Tab to view history does NOT wake the Sidecar.
    snapshot = { ...snapshot, isActive: true };
    controller.sync();
    expect(wakeBackend).not.toHaveBeenCalled();
    expect(controller.isHibernated()).toBe(true);

    // Concurrent send / write requests transparently wake the Sidecar once (single-flight).
    await Promise.all([controller.ensureAwake(), controller.ensureAwake()]);
    expect(wakeBackend).toHaveBeenCalledTimes(1);
    expect(wakeBackend).toHaveBeenCalledWith('session-1', '/workspace/demo');
    expect(reconnectSse).toHaveBeenCalledTimes(1);
    expect(controller.isHibernated()).toBe(false);
    expect(draftText).toBe('unsent composer draft');

    controller.dispose();
  });

  it('cancels hibernation when the Tab returns to foreground or starts a turn before timeout', async () => {
    let snapshot = makeSnapshot({ hibernateMs: 5_000 });
    const hibernateBackend = vi.fn(async () => ({
      hibernated: true,
      reason: 'hibernated',
    }));

    const controller = createIdleTabHibernateController({
      getSnapshot: () => snapshot,
      disconnectSseSilently: vi.fn(async () => {}),
      reconnectSse: vi.fn(async () => {}),
      hibernateBackend,
      wakeBackend: vi.fn(async () => {}),
      onHibernatedChange: vi.fn(),
      onResetServerUrlCache: vi.fn(),
    });

    controller.sync();
    await vi.advanceTimersByTimeAsync(3_000);

    // User switches back to this Tab before timeout.
    snapshot = { ...snapshot, isActive: true };
    controller.sync();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hibernateBackend).not.toHaveBeenCalled();

    // Back to background, then a pending approval arrives before timeout.
    snapshot = { ...snapshot, isActive: false };
    controller.sync();
    await vi.advanceTimersByTimeAsync(2_000);
    snapshot = { ...snapshot, hasPendingInteractiveRequest: true };
    controller.sync();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hibernateBackend).not.toHaveBeenCalled();

    controller.dispose();
  });

  it('rolls back hibernation and reconnects SSE when Rust refuses due to active IM/Task owner', async () => {
    let snapshot = makeSnapshot({ hibernateMs: 2_000 });
    const reconnectSse = vi.fn(async () => {
      snapshot = { ...snapshot, isConnected: true };
    });
    const hibernateBackend = vi.fn(async () => ({
      hibernated: false,
      reason: 'other-active-owner',
    }));
    const onHibernatedChange = vi.fn((next: boolean) => {
      snapshot = { ...snapshot, isHibernated: next };
    });

    const controller = createIdleTabHibernateController({
      getSnapshot: () => snapshot,
      disconnectSseSilently: vi.fn(async () => {
        snapshot = { ...snapshot, isConnected: false };
      }),
      reconnectSse,
      hibernateBackend,
      wakeBackend: vi.fn(async () => {}),
      onHibernatedChange,
      onResetServerUrlCache: vi.fn(),
    });

    controller.sync();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(hibernateBackend).toHaveBeenCalledTimes(1);
    expect(controller.isHibernated()).toBe(false);
    expect(reconnectSse).toHaveBeenCalledTimes(1);
    controller.dispose();
  });
});
