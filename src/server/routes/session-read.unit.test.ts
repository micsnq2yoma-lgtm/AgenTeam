import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  engine: {
    getExecutionTurnId: vi.fn(() => 'turn-1'),
    getRuntimeIdentity: vi.fn(() => ({ kind: 'builtin', runtime: 'builtin', sessionId: 'sid' })),
    getLiveSessionState: vi.fn<() => { sessionState: string; isBusy: boolean; hasBackgroundWork?: boolean; waitingForUser?: boolean }>(() => ({ sessionState: 'idle', isBusy: false })),
    getSessionCompletionTerminal: vi.fn<() => Record<string, unknown> | null>(() => null),
    getLatestAssistantResult: vi.fn(() => ({ sessionId: 'sid', latestResult: 'latest answer' })),
    getLiveSessionOverlay: vi.fn<() => Record<string, unknown>>(() => ({ isActive: false })),
  },
  getSessionData: vi.fn(),
  isHistoryVisibleSession: vi.fn(() => true),
  pendingSessionWatchCount: vi.fn(() => 1),
  registerPendingSessionWatch: vi.fn(watch => watch),
}));

vi.mock('../session-engine', () => ({
  getSessionEngine: () => mocks.engine,
}));

vi.mock('../SessionStore', () => ({
  withSessionReadSource: async (id: string, read: (format: number | undefined, snapshot: () => unknown) => unknown) => {
    const data = await mocks.getSessionData(id);
    if (!data) return read(undefined, () => null);
    const { messages, ...metadata } = data;
    return read(metadata.transcriptFormat, () => ({ metadata, rows: { messages } }));
  },
  getSessionMetadata: vi.fn(() => ({ id: 'sid', title: 'Target' })),
  isHistoryVisibleSession: mocks.isHistoryVisibleSession,
}));

vi.mock('../inbox/watch-registry', () => ({
  pendingSessionWatchCount: mocks.pendingSessionWatchCount,
  registerPendingSessionWatch: mocks.registerPendingSessionWatch,
  removeNetworkSessionWatch: vi.fn(() => false),
  rollbackPendingSessionWatch: vi.fn(() => 'absent'),
  manageLocalSessionWatches: vi.fn(() => []),
}));

vi.mock('../utils/session-message-preview', () => ({
  shrinkSessionMessageForClient: (message: unknown) => message,
  shrinkSessionMessagesForClient: (messages: unknown) => messages,
}));

import { handleSessionReadRoute } from './session-read';

async function readJson(response: Response): Promise<Record<string, unknown>> {
  return await response.json() as Record<string, unknown>;
}

describe('handleSessionReadRoute', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.engine.getRuntimeIdentity.mockReturnValue({ kind: 'builtin', runtime: 'builtin', sessionId: 'sid' });
    mocks.engine.getLiveSessionState.mockReturnValue({ sessionState: 'idle', isBusy: false });
    mocks.engine.getSessionCompletionTerminal.mockReturnValue(null);
    mocks.engine.getLatestAssistantResult.mockReturnValue({ sessionId: 'sid', latestResult: 'latest answer' });
    mocks.engine.getLiveSessionOverlay.mockReturnValue({ isActive: false });
    mocks.getSessionData.mockReturnValue(null);
    mocks.isHistoryVisibleSession.mockReturnValue(true);
    mocks.pendingSessionWatchCount.mockReturnValue(1);
  });

  it('reads live session state and latest result from the active engine', async () => {
    mocks.engine.getLiveSessionState.mockReturnValue({ sessionState: 'idle', isBusy: false, hasBackgroundWork: true });
    mocks.engine.getSessionCompletionTerminal.mockReturnValue({
      sessionId: 'sid',
      workspacePath: '/tmp/workspace',
      turnId: 'turn-1',
      origin: { kind: 'desktop', surface: 'launcher_input' },
      status: 'complete',
    });
    const stateResponse = await handleSessionReadRoute(
      '/api/session-state',
      new Request('http://local/api/session-state'),
      new URL('http://local/api/session-state'),
    );
    const latestResponse = await handleSessionReadRoute(
      '/api/session-latest-result',
      new Request('http://local/api/session-latest-result'),
      new URL('http://local/api/session-latest-result'),
    );

    expect(await readJson(stateResponse as Response)).toEqual({
      sessionId: 'sid',
      turnId: 'turn-1',
      progressVersion: expect.any(Number),
      sessionState: 'idle',
      isBusy: true,
      waitingForUser: false,
      pendingDeliveries: false,
      completionTerminal: {
        sessionId: 'sid',
        workspacePath: '/tmp/workspace',
        turnId: 'turn-1',
        origin: { kind: 'desktop', surface: 'launcher_input' },
        status: 'complete',
      },
    });
    expect(await readJson(latestResponse as Response)).toEqual({
      sessionId: 'sid',
      latestResult: 'latest answer',
    });
  });

  it('registers a pending watch only when the target matches active engine identity', async () => {
    mocks.engine.getLiveSessionState.mockReturnValue({ sessionState: 'running', isBusy: true });

    const response = await handleSessionReadRoute(
      '/api/session-watch/register',
      new Request('http://local/api/session-watch/register', {
        method: 'POST',
        body: JSON.stringify({
          watchId: 'watch-1', resultMode: 'receipt',
          watcherSessionId: 'watcher',
          targetSessionId: 'sid',
        }),
      }),
      new URL('http://local/api/session-watch/register'),
    );

    expect(response?.status).toBe(200);
    expect(await readJson(response as Response)).toMatchObject({
      accepted: true,
      delivery: 'registered',
      pending: 1,
    });
    expect(mocks.registerPendingSessionWatch).toHaveBeenCalledWith(
      expect.objectContaining({
        watchId: 'watch-1', resultMode: 'receipt',
        watcherSessionId: 'watcher',
        targetSessionId: 'sid',
        targetStateAtRegistration: 'running',
      }),
    );
  });

  it('explicitly rejects a closed watch ID without reporting the caller as registered', async () => {
    mocks.engine.getLiveSessionState.mockReturnValue({ sessionState: 'running', isBusy: true });
    mocks.registerPendingSessionWatch.mockReturnValueOnce(undefined);

    const response = await handleSessionReadRoute(
      '/api/session-watch/register',
      new Request('http://local/api/session-watch/register', {
        method: 'POST',
        body: JSON.stringify({
          watchId: 'closed-watch',
          watcherSessionId: 'watcher',
          targetSessionId: 'sid',
        }),
      }),
      new URL('http://local/api/session-watch/register'),
    );

    expect(response?.status).toBe(200);
    expect(await readJson(response as Response)).toEqual({
      accepted: false,
      delivery: 'error',
      reason: 'WATCH_ID_CLOSED',
      targetStateAtRegistration: 'running',
    });
    expect(mocks.registerPendingSessionWatch).toHaveBeenCalledWith(expect.objectContaining({
      watchId: 'closed-watch',
    }));
  });

  it('rejects watch registration when target does not match the active engine session', async () => {
    const response = await handleSessionReadRoute(
      '/api/session-watch/register',
      new Request('http://local/api/session-watch/register', {
        method: 'POST',
        body: JSON.stringify({
          watchId: 'watch-1',
          watcherSessionId: 'watcher',
          targetSessionId: 'other',
        }),
      }),
      new URL('http://local/api/session-watch/register'),
    );

    expect(response?.status).toBe(409);
    expect(await readJson(response as Response)).toEqual({
      accepted: false,
      reason: 'target session mismatch',
    });
    expect(mocks.registerPendingSessionWatch).not.toHaveBeenCalled();
  });

  it('merges persisted session data with active live overlay without exposing provider env JSON', async () => {
    mocks.getSessionData.mockReturnValue({
      id: 'sid',
      runtime: 'builtin',
      providerEnvJson: '{"secret":"value"}',
      messages: [
        { id: 'm1', role: 'user', content: 'hello', timestamp: '2026-01-01T00:00:00.000Z' },
      ],
    });
    mocks.engine.getLiveSessionOverlay.mockReturnValue({
      isActive: true,
      runtime: 'builtin',
      snapshotRevision: 12,
      liveSessionState: 'running',
      pendingInteractiveRequests: [{ type: 'permission:request', data: { requestId: 'p1' } }],
      liveStreamingMessage: { id: 'live', role: 'assistant', content: 'typing', timestamp: '2026-01-01T00:00:01.000Z' },
      inMemoryMessages: [
        { id: 'm1', role: 'user', content: 'hello from newer memory', timestamp: '2026-01-01T00:00:00.000Z' },
        { id: 'm2', role: 'assistant', content: 'in memory', timestamp: '2026-01-01T00:00:02.000Z' },
      ],
    });

    const response = await handleSessionReadRoute(
      '/sessions/sid',
      new Request('http://local/sessions/sid?limit=10'),
      new URL('http://local/sessions/sid?limit=10'),
    );

    const body = await readJson(response as Response);
    expect(response?.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.session).toMatchObject({
      providerEnvJson: '[redacted]',
      snapshotRevision: 12,
      liveSessionState: 'running',
      pendingInteractiveRequests: [{ type: 'permission:request', data: { requestId: 'p1' } }],
      totalCount: 2,
      hasMoreBefore: false,
    });
    expect((body.session as { messages: Array<{ id: string }> }).messages.map(message => message.id)).toEqual(['m1', 'm2']);
    expect((body.session as { messages: Array<{ id: string; content: string }> }).messages[0]?.content)
      .toBe('hello from newer memory');
    expect(body.session).toMatchObject({
      liveStreamingMessage: { id: 'live', content: 'typing' },
    });
  });

  it('reads the V2 retained range at the same revision as the live overlay without stale pre-await rows', async () => {
    mocks.getSessionData.mockResolvedValue({ id: 'sid', transcriptFormat: 2, messages: [{ id: 'old', content: 'stale before await' }] });
    mocks.engine.getLiveSessionOverlay.mockReturnValue({
      isActive: true, snapshotRevision: 9, liveSessionState: 'running',
      inMemoryMessages: [{ id: 'u1', content: 'first' }, { id: 'a1', content: 'corrected' }, { id: 'u2', content: 'steer' }],
      liveStreamingMessage: { id: 'a2', content: 'live' },
    });
    const url = new URL('http://local/sessions/sid?limit=1&from=a1');
    const response = await handleSessionReadRoute('/sessions/sid', new Request(url), url);
    expect((await readJson(response!)).session).toMatchObject({
      transcriptFormat: 2, snapshotRevision: 9, totalCount: 3, hasMoreBefore: true,
      messages: [{ id: 'a1', content: 'corrected' }, { id: 'u2', content: 'steer' }],
      liveStreamingMessage: { id: 'a2', content: 'live' },
    });
  });

  it('returns not found for hidden system maintenance sessions', async () => {
    mocks.getSessionData.mockReturnValue({
      id: 'sid',
      providerEnvJson: undefined,
      messages: [],
    });
    mocks.isHistoryVisibleSession.mockReturnValue(false);

    const response = await handleSessionReadRoute(
      '/sessions/sid',
      new Request('http://local/sessions/sid'),
      new URL('http://local/sessions/sid'),
    );

    expect(response?.status).toBe(404);
    expect(await readJson(response as Response)).toEqual({
      success: false,
      error: 'Session not found.',
    });
  });

  it('returns an active memory-only session without dropping its finalized tail', async () => {
    mocks.engine.getLiveSessionOverlay.mockReturnValue({
      isActive: true,
      runtime: 'builtin',
      snapshotRevision: 4,
      liveSessionState: 'starting',
      inMemoryMessages: [
        { id: 'u1', role: 'user', content: 'accepted', timestamp: '2026-01-01T00:00:00.000Z' },
      ],
      liveStreamingMessage: null,
      pendingInteractiveRequests: [],
    });

    const response = await handleSessionReadRoute(
      '/sessions/sid',
      new Request('http://local/sessions/sid?limit=80'),
      new URL('http://local/sessions/sid?limit=80'),
    );

    expect(response?.status).toBe(200);
    expect(await readJson(response as Response)).toMatchObject({
      success: true,
      session: {
        id: 'sid',
        snapshotRevision: 4,
        liveSessionState: 'starting',
        totalCount: 1,
        messages: [{ id: 'u1', content: 'accepted' }],
      },
    });
  });

  it('allows the active prepared session to load while it stays hidden from history', async () => {
    mocks.getSessionData.mockReturnValue({
      id: 'sid',
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      materializationState: 'prepared',
      providerEnvJson: undefined,
      messages: [],
    });
    mocks.isHistoryVisibleSession.mockReturnValue(false);
    mocks.engine.getLiveSessionOverlay.mockReturnValue({
      isActive: true,
      runtime: 'codex',
      liveSessionState: 'idle',
    });

    const response = await handleSessionReadRoute(
      '/sessions/sid',
      new Request('http://local/sessions/sid?limit=80'),
      new URL('http://local/sessions/sid?limit=80'),
    );

    const body = await readJson(response as Response);
    expect(response?.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.session).toMatchObject({
      id: 'sid',
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      materializationState: 'prepared',
      liveSessionState: 'idle',
      totalCount: 0,
      hasMoreBefore: false,
      messages: [],
    });
  });

  it('does not catch more specific /sessions subroutes owned by index.ts', async () => {
    await expect(handleSessionReadRoute(
      '/sessions/sid/stats',
      new Request('http://local/sessions/sid/stats'),
      new URL('http://local/sessions/sid/stats'),
    )).resolves.toBeNull();

    await expect(handleSessionReadRoute(
      '/sessions/sid/since/m1',
      new Request('http://local/sessions/sid/since/m1'),
      new URL('http://local/sessions/sid/since/m1'),
    )).resolves.toBeNull();
  });

  it('reports a human wait so background completion pauses its safety budget', async () => {
    mocks.engine.getLiveSessionState.mockReturnValue({ sessionState: 'running', isBusy: true, waitingForUser: true });
    mocks.engine.getLiveSessionOverlay.mockReturnValue({ pendingInteractiveRequests: [
      { type: 'permission:request', data: { requestId: 'a', input: 'private' } },
      { type: 'ask-user-question:request', data: { requestId: 'b' } },
    ] });
    const response = await handleSessionReadRoute(
      '/api/session-state',
      new Request('http://local/api/session-state'),
      new URL('http://local/api/session-state'),
    );
    const body = await readJson(response as Response);
    expect(body).toMatchObject({ isBusy: true, waitingForUser: true, pendingDeliveries: false,
      desktopRequestIds: ['["permission","sid",null,null,"a"]', '["question","sid",null,null,"b"]'],
    });
    expect(JSON.stringify(body)).not.toContain('private');
  });

  it('reports pendingDeliveries while outbound send.result pushback is in flight', async () => {
    const { trackInboxDelivery } = await import('../inbox/delivery-tracker');
    mocks.engine.getLiveSessionState.mockReturnValue({ sessionState: 'idle', isBusy: false });

    let finishDelivery!: () => void;
    const delivery = trackInboxDelivery(() => new Promise<void>((resolve) => { finishDelivery = resolve; }));

    const whileInFlight = await handleSessionReadRoute(
      '/api/session-state',
      new Request('http://local/api/session-state'),
      new URL('http://local/api/session-state'),
    );
    expect(await readJson(whileInFlight as Response)).toMatchObject({
      sessionState: 'idle',
      isBusy: false,
      pendingDeliveries: true,
    });

    finishDelivery();
    await delivery;

    const afterSettled = await handleSessionReadRoute(
      '/api/session-state',
      new Request('http://local/api/session-state'),
      new URL('http://local/api/session-state'),
    );
    expect(await readJson(afterSettled as Response)).toMatchObject({
      sessionState: 'idle',
      isBusy: false,
      pendingDeliveries: false,
    });
  });
});
