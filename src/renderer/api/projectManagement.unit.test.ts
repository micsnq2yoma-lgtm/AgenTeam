import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ensureSessionSidecar: vi.fn(),
  releaseSessionSidecar: vi.fn(),
  sessionSidecarFetch: vi.fn(),
  listenWithCleanup: vi.fn(),
}));

vi.mock('@/api/tauriClient', () => ({
  ensureSessionSidecar: mocks.ensureSessionSidecar,
  releaseSessionSidecar: mocks.releaseSessionSidecar,
  sessionSidecarFetch: mocks.sessionSidecarFetch,
}));

vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: mocks.listenWithCleanup,
}));

import { deliverProjectDecisionReply } from './projectManagement';

describe('deliverProjectDecisionReply', () => {
  let activityHandler: ((event: { payload: { sessionId: string; activity: string | null } }) => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    activityHandler = null;
    mocks.ensureSessionSidecar.mockResolvedValue({ port: 3100, isNew: true });
    mocks.releaseSessionSidecar.mockResolvedValue(true);
    mocks.listenWithCleanup.mockImplementation(
      async (_eventName: string, handler: (event: { payload: { sessionId: string; activity: string | null } }) => void) => {
        activityHandler = handler;
        return { isRegistered: () => true };
      },
    );
  });

  it('keeps companion owner alive after /chat/send succeeds and releases only when session reaches terminal activity', async () => {
    mocks.sessionSidecarFetch.mockResolvedValue(
      new Response(JSON.stringify({ success: true, queued: false }), { status: 200 }),
    );

    const res = await deliverProjectDecisionReply({
      sessionId: 'sess-123',
      workspacePath: '/work/atm',
      text: '按方案 A 执行',
    });

    expect(res).toEqual({ success: true, queued: false });
    expect(mocks.ensureSessionSidecar).toHaveBeenCalledTimes(1);
    const ownerId = mocks.ensureSessionSidecar.mock.calls[0][3] as string;
    expect(ownerId).toMatch(/^pm-decision-/);
    // Must NOT release immediately after /chat/send returns so long turns aren't evicted by linger pool.
    expect(mocks.releaseSessionSidecar).not.toHaveBeenCalled();
    expect(activityHandler).toBeTypeOf('function');

    // Non-terminal states keep the owner alive.
    activityHandler!({ payload: { sessionId: 'sess-123', activity: 'running' } });
    activityHandler!({ payload: { sessionId: 'sess-123', activity: 'waiting_for_user' } });
    activityHandler!({ payload: { sessionId: 'sess-other', activity: 'completed' } });
    expect(mocks.releaseSessionSidecar).not.toHaveBeenCalled();

    // Terminal state for the target session releases the companion owner once.
    activityHandler!({ payload: { sessionId: 'sess-123', activity: 'completed' } });
    expect(mocks.releaseSessionSidecar).toHaveBeenCalledTimes(1);
    expect(mocks.releaseSessionSidecar).toHaveBeenCalledWith('sess-123', 'companion', ownerId);
  });

  it('releases companion owner immediately when /chat/send fails', async () => {
    mocks.sessionSidecarFetch.mockResolvedValue(
      new Response(JSON.stringify({ success: false, error: 'Engine busy' }), { status: 503 }),
    );

    await expect(
      deliverProjectDecisionReply({
        sessionId: 'sess-456',
        workspacePath: '/work/atm',
        text: '继续执行',
      }),
    ).rejects.toThrow('Engine busy');

    const ownerId = mocks.ensureSessionSidecar.mock.calls[0][3] as string;
    expect(mocks.releaseSessionSidecar).toHaveBeenCalledTimes(1);
    expect(mocks.releaseSessionSidecar).toHaveBeenCalledWith('sess-456', 'companion', ownerId);
    expect(mocks.listenWithCleanup).not.toHaveBeenCalled();
  });
});
