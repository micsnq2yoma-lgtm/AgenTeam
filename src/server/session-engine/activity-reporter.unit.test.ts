import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionCompletionTerminal } from '../../shared/sessionCompletion';
import { UNKNOWN_SESSION_ORIGIN } from '../../shared/session-origin';
import { createSessionActivityReporter, getProgressVersion, notifySessionActivityTransition } from './activity-reporter';
import type { SessionEngine, SessionEngineLiveState } from './types';

const management = vi.hoisted(() => vi.fn());
vi.mock('../utils/management-api-client', () => ({ managementApi: management }));

afterEach(() => {
  vi.unstubAllEnvs();
  management.mockReset();
});

describe('SessionEngine activity reporting', () => {
  it('counts output and tool transitions but ignores status refreshes', () => {
    const before = getProgressVersion();
    notifySessionActivityTransition();
    notifySessionActivityTransition('chat:status');
    expect(getProgressVersion()).toBe(before);
    for (const event of ['chat:tool-use-start', 'chat:subagent-tool-result-delta', 'chat:message-chunk']) {
      notifySessionActivityTransition(event);
    }
    expect(getProgressVersion()).toBe(before + 3);
  });

  it('pushes live and terminal adapter facts in order without polling', async () => {
    let live: SessionEngineLiveState = { isBusy: false, sessionState: 'idle' };
    let terminal: SessionCompletionTerminal | null = null;
    const send = vi.fn(async () => undefined);
    const notify = createSessionActivityReporter(() => ({
      getLiveSessionState: () => live,
      getSessionCompletionTerminal: () => terminal,
    }), send);

    async function publish(next: SessionEngineLiveState, expected: number) {
      live = next;
      notify();
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(expected));
    }

    await publish({ isBusy: true, sessionState: 'running' }, 1);
    await publish({ isBusy: true, sessionState: 'running', waitingForUser: true }, 2);
    await publish({ isBusy: true, sessionState: 'running' }, 3);
    terminal = {
      sessionId: 'session',
      workspacePath: '/fixture',
      turnId: 'turn',
      status: 'error',
      origin: UNKNOWN_SESSION_ORIGIN,
    };
    await publish({ isBusy: false, sessionState: 'error' }, 4);
    expect(send.mock.calls).toEqual([['running'], ['waiting_for_user'], ['running'], ['error', undefined, { turnId: 'turn' }]]);
  });

  it('keeps an old queued terminal on the old proof after a conversation rebind', async () => {
    const oldToken = '11111111-1111-4111-8111-111111111111';
    const nextToken = '22222222-2222-4222-8222-222222222222';
    const unrelatedToken = '33333333-3333-4333-8333-333333333333';
    vi.stubEnv('AGENTEAM_SESSION_ACTIVITY_TOKEN', oldToken);
    vi.resetModules();
    const reporter = await import('./activity-reporter');
    const blocked = Promise.withResolvers<{ ok: boolean }>();
    management.mockImplementationOnce(() => blocked.promise).mockResolvedValue({ ok: true });

    let live: SessionEngineLiveState = { isBusy: true, sessionState: 'running' };
    let terminal: SessionCompletionTerminal | null = null;
    reporter.startSessionActivityReporting(() => ({
      getLiveSessionState: () => live,
      getSessionCompletionTerminal: () => terminal,
    } as SessionEngine));
    await vi.waitFor(() => expect(management).toHaveBeenCalledTimes(1));

    terminal = {
      sessionId: 'previous',
      workspacePath: '/fixture',
      turnId: 'previous-turn',
      status: 'error',
      origin: UNKNOWN_SESSION_ORIGIN,
    };
    live = { isBusy: false, sessionState: 'error' };
    reporter.notifySessionActivityTransition();
    // Let the old terminal sample capture the old proof while its send is blocked.
    await Promise.resolve();
    expect(reporter.beginSessionActivityRebind(unrelatedToken, nextToken)).toBeNull();
    const finish = reporter.beginSessionActivityRebind(oldToken, nextToken);
    expect(finish).not.toBeNull();
    live = { isBusy: false, sessionState: 'idle' };
    finish?.('committed');
    await Promise.resolve();

    live = { isBusy: true, sessionState: 'running', waitingForUser: true };
    reporter.notifySessionActivityTransition();
    await vi.waitFor(() => expect(management).toHaveBeenCalledTimes(2));
    blocked.resolve({ ok: true });
    await vi.waitFor(() => expect(management).toHaveBeenCalledTimes(3));
    expect(management.mock.calls.map(([, , body, options]) => [
      body.activity, options.sessionActivityToken,
    ])).toEqual([
      ['running', oldToken],
      ['waiting_for_user', nextToken],
      ['error', oldToken],
    ]);
  });

  it('reports active turnId and queued work together, and wakes on queued-work changes', async () => {
    const queued = vi.fn(() => [{ queueId: 'q-1', runtimeQueue: 'builtin' as const, preview: 'first', payload: { text: 'first' } }]);
    const send = vi.fn(async () => undefined);
    const notify = createSessionActivityReporter(() => ({
      getLiveSessionState: () => ({ isBusy: true, sessionState: 'running' }),
      getSessionCompletionTerminal: () => null,
      getExecutionTurnId: () => 'turn-active',
      getQueuedWorkSnapshot: queued,
    }), send);

    notify();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenLastCalledWith('running', undefined, {
      turnId: 'turn-active',
      queuedMessages: [{ queueId: 'q-1', runtimeQueue: 'builtin', preview: 'first', payload: { text: 'first' } }],
    });

    // Same activity/turn but queue changed must trigger a new durable snapshot report.
    queued.mockReturnValue([
      { queueId: 'q-1', runtimeQueue: 'builtin' as const, preview: 'first', payload: { text: 'first' } },
      { queueId: 'q-2', runtimeQueue: 'builtin' as const, preview: 'second', payload: { text: 'second' } },
    ]);
    notify();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send).toHaveBeenLastCalledWith('running', undefined, {
      turnId: 'turn-active',
      queuedMessages: [
        { queueId: 'q-1', runtimeQueue: 'builtin', preview: 'first', payload: { text: 'first' } },
        { queueId: 'q-2', runtimeQueue: 'builtin', preview: 'second', payload: { text: 'second' } },
      ],
    });
  });

  it('carries queuedMessages alongside turnId in the wired management-api body', async () => {
    const token = '44444444-4444-4444-8444-444444444444';
    vi.stubEnv('AGENTEAM_SESSION_ACTIVITY_TOKEN', token);
    vi.resetModules();
    const reporter = await import('./activity-reporter');
    management.mockResolvedValue({ ok: true });
    const queuedMessages = [
      { queueId: 'q-wired', runtimeQueue: 'external' as const, preview: 'queued text', payload: { text: 'queued text' } },
    ];
    reporter.startSessionActivityReporting(() => ({
      getLiveSessionState: () => ({ isBusy: true, sessionState: 'running' }),
      getSessionCompletionTerminal: () => null,
      getExecutionTurnId: () => 'turn-wired',
      getQueuedWorkSnapshot: () => queuedMessages,
    } as unknown as SessionEngine));

    await vi.waitFor(() => expect(management).toHaveBeenCalledTimes(1));
    expect(management.mock.calls[0]?.[0]).toBe('/api/session/activity');
    expect(management.mock.calls[0]?.[2]).toEqual({
      activity: 'running',
      monotonicVersion: 1,
      busyReasons: ['runtime', 'queue'],
      turnId: 'turn-wired',
      queuedMessages,
    });
    expect(management.mock.calls[0]?.[3]).toMatchObject({ sessionActivityToken: token });
  });

  it('awaits external CLI registration, retries, and fails closed by terminating after exhaustion', async () => {
    const token = '55555555-5555-4555-8555-555555555555';
    vi.stubEnv('AGENTEAM_SESSION_ACTIVITY_TOKEN', token);
    vi.resetModules();
    const reporter = await import('./activity-reporter');

    management
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true });
    const terminate = vi.fn();
    await expect(reporter.registerExternalCliProcessOrTerminate(4242, terminate, 'fixture-cli')).resolves.toBe(true);
    expect(terminate).not.toHaveBeenCalled();
    expect(management).toHaveBeenCalledTimes(3);
    expect(management).toHaveBeenNthCalledWith(
      3,
      '/api/session/runtime-process',
      'POST',
      { pid: 4242, action: 'register' },
      { timeoutMs: 1_500, sessionActivityToken: token },
    );

    management.mockReset();
    management.mockResolvedValue({ ok: false, code: 'egress_restricted' });
    const terminateOnFailure = vi.fn();
    await expect(reporter.registerExternalCliProcessOrTerminate(4343, terminateOnFailure, 'fixture-cli')).resolves.toBe(false);
    expect(management).toHaveBeenCalledTimes(3);
    expect(terminateOnFailure).toHaveBeenCalledOnce();
  });

  it('keeps sending after the preceding report rejects', async () => {
    let waiting = false;
    const send = vi.fn<(_: 'waiting_for_user' | 'running' | 'idle' | 'complete' | 'stopped' | 'error') => Promise<void>>()
      .mockRejectedValueOnce(new Error('fixture result unavailable'))
      .mockResolvedValue(undefined);
    const notify = createSessionActivityReporter(() => ({
      getLiveSessionState: () => ({ isBusy: true, sessionState: 'running', waitingForUser: waiting }),
      getSessionCompletionTerminal: () => null,
    }), send);
    notify();
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith('running'));
    waiting = true;
    notify();
    await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith('waiting_for_user'));
  });
});

it('retries unacknowledged activity and fails closed on persistent failure', async () => {
  const send = vi.fn(async () => { throw new Error('timeout'); });
  const report = createSessionActivityReporter(() => ({
    getLiveSessionState: () => ({ isBusy: true, sessionState: 'running' }),
    getSessionCompletionTerminal: () => null,
    getExecutionTurnId: () => 'inbox-1',
  }), send);
  report();
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  await expect(report.flush()).rejects.toThrow();
  expect(send.mock.calls.length).toBeGreaterThanOrEqual(2);
});

it('replays a rejected turn before admission and deduplicates only the acknowledged report', async () => {
  vi.stubEnv('AGENTEAM_SESSION_ACTIVITY_TOKEN', '44444444-4444-4444-8444-844444444444');
  vi.resetModules();
  const reporter = await import('./activity-reporter');
  management.mockResolvedValueOnce({ ok: false }).mockResolvedValue({ ok: true });
  reporter.startSessionActivityReporting(() => ({
    getLiveSessionState: () => ({ isBusy: true, sessionState: 'running' }),
    getSessionCompletionTerminal: () => null,
    getCurrentTurnOrigin: () => 'session_inbox',
    getExecutionTurnId: () => 'message',
  } as unknown as SessionEngine));
  await vi.waitFor(() => expect(management).toHaveBeenCalledTimes(1));
  await reporter.flushPendingSessionActivityReports();
  await reporter.flushPendingSessionActivityReports();
  expect(management).toHaveBeenCalledTimes(2);
  expect(management.mock.calls[1][2]).toMatchObject({ turnOrigin: 'session_inbox', turnId: 'message' });
});

it('only includes a live private matter grant on a private IM turn', async () => {
  let origin: 'im_private' | 'im_group' | 'desktop' = 'im_private';
  const send = vi.fn(async () => undefined);
  const reporter = createSessionActivityReporter(() => ({
    getLiveSessionState: () => ({ isBusy: true, sessionState: 'running' }),
    getSessionCompletionTerminal: () => null,
    getExecutionTurnId: () => 'turn',
    getActiveMatterGrant: () => 'private-proof',
    getCurrentTurnOrigin: () => origin,
  }), send);
  await reporter.flush();
  expect(send).toHaveBeenLastCalledWith('running', 'im_private', { turnId: 'turn', matterGrant: 'private-proof' });
  origin = 'im_group';
  await reporter.flush();
  expect(send).toHaveBeenLastCalledWith('running', 'im_group', { turnId: 'turn' });
  origin = 'desktop';
  await reporter.flush();
  expect(send).toHaveBeenLastCalledWith('running', 'desktop', { turnId: 'turn' });
});

it('replays the last idle snapshot without another runtime event', async () => {
  const send = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
  const report = createSessionActivityReporter(() => ({
    getLiveSessionState: () => ({ isBusy: false, sessionState: 'idle' }),
    getSessionCompletionTerminal: () => null,
    getQueuedWorkSnapshot: () => [],
  }), send);
  report();
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[1][0]).toBe('idle');
});

it('observes the last non-ambient Query task and external drain independently of UI status', async () => {
  vi.stubEnv('AGENTEAM_SESSION_ACTIVITY_TOKEN', '44444444-4444-4444-8444-444444444444');
  vi.resetModules();
  const reporter = await import('./activity-reporter');
  const sdk = await import('../builtin-session/lifecycle');
  const queue = await import('../runtimes/external-session/operation-queue');
  const query = {} as Parameters<typeof sdk.replaceQueryBackgroundActivity>[0];
  management.mockResolvedValue({ ok: true });
  sdk.setQuerySession(query);
  reporter.startSessionActivityReporting(() => ({
    getLiveSessionState: () => ({
      isBusy: queue.isExternalOperationDrainInFlight(),
      hasBackgroundWork: sdk.hasQueryBackgroundWork(),
      sessionState: 'idle',
    }),
    getSessionCompletionTerminal: () => null,
  } as SessionEngine));
  await Promise.resolve();
  sdk.replaceQueryBackgroundActivity(query, [{ ambient: false }] as Parameters<typeof sdk.replaceQueryBackgroundActivity>[1]);
  await vi.waitFor(() => expect(management.mock.calls.at(-1)?.[2].busyReasons).toEqual(['background']));
  queue.setExternalOperationDrainInFlight(true);
  sdk.replaceQueryBackgroundActivity(query, [{ ambient: true }] as Parameters<typeof sdk.replaceQueryBackgroundActivity>[1]);
  await vi.waitFor(() => expect(management.mock.calls.at(-1)?.[2].busyReasons).toEqual(['runtime']));
  queue.setExternalOperationDrainInFlight(false);
  await vi.waitFor(() => expect(management.mock.calls.at(-1)?.[2].activity).toBe('idle'));
  sdk.setQuerySession(null);
});

it('bounds retired activity retries and accepts a new live transition', async () => {
  vi.useFakeTimers();
  try {
    let busy = false;
    const send = vi.fn(async () => { if (!busy) throw new Error('retired'); });
    const report = createSessionActivityReporter(() => ({
      getLiveSessionState: () => ({ isBusy: busy, sessionState: busy ? 'running' as const : 'idle' as const }),
      getSessionCompletionTerminal: () => busy ? null : { turnId: 'failed', status: 'error' as const, sessionId: 's', workspacePath: '/tmp', origin: UNKNOWN_SESSION_ORIGIN },
    }), send);
    report();
    await vi.advanceTimersByTimeAsync(60000);
    const count = send.mock.calls.length;
    expect(count).toBeGreaterThan(1);
    await vi.advanceTimersByTimeAsync(30000);
    expect(send).toHaveBeenCalledTimes(count);
    busy = true;
    report();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(count + 1);
  } finally {
    vi.useRealTimers();
  }
});

it('recovers immediately after repeated activity acknowledgement failures once Rust returns ok:true', async () => {
  vi.stubEnv('AGENTEAM_SESSION_ACTIVITY_TOKEN', '66666666-6666-4666-8666-666666666666');
  vi.resetModules();
  const reporter = await import('./activity-reporter');
  let live: SessionEngineLiveState = { isBusy: true, sessionState: 'running' };
  let allowAck = false;
  management.mockImplementation(async () => ({ ok: allowAck }));
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    reporter.startSessionActivityReporting(() => ({
      getLiveSessionState: () => live,
      getSessionCompletionTerminal: () => null,
      getExecutionTurnId: () => 'turn-recover',
    } as unknown as SessionEngine));
    await vi.waitFor(() => expect(management).toHaveBeenCalledTimes(1));
    await expect(reporter.flushPendingSessionActivityReports()).rejects.toThrow('Session activity unconfirmed');
    expect(warnSpy).toHaveBeenCalledWith('[session-activity] Activity acknowledgement unavailable');

    allowAck = true;
    await expect(reporter.flushPendingSessionActivityReports()).resolves.toBeUndefined();
    const callsAfterFlush = management.mock.calls.length;
    live = { isBusy: true, sessionState: 'running', waitingForUser: true };
    reporter.notifySessionActivityTransition();
    await vi.waitFor(() => expect(management).toHaveBeenCalledTimes(callsAfterFlush + 1));
    expect(management.mock.calls.at(-1)?.[2]).toMatchObject({ activity: 'waiting_for_user' });
  } finally {
    warnSpy.mockRestore();
  }
});
