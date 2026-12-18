import { afterEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => ({
  cancellableFetch: vi.fn(),
  networkReturn: vi.fn(),
}));

vi.mock('../SessionStore', () => ({ getSessionMetadata: () => null, getSessionData: async () => null }));

vi.mock('../utils/cancellation', () => ({
  cancellableFetch: fetchMock.cancellableFetch,
}));
vi.mock('../agent-network/return', () => ({ deliverNetworkReturn: fetchMock.networkReturn }));

import { deliverSessionWatchEvents } from './watch-deliver';
import {
  clearPendingSessionWatchesForTest,
  pendingSessionWatchCount,
  registerPendingSessionWatch,
} from './watch-registry';

function registerWatch(): void {
  registerPendingSessionWatch({
    watchId: 'watch-1',
    watcherSessionId: 'watcher-session',
    targetSessionId: 'target-session',
    targetLabel: 'Target',
    targetStateAtRegistration: 'running',
    registeredAt: '2026-06-20T12:00:00.000Z',
  });
}

describe('deliverSessionWatchEvents', () => {
  afterEach(() => {
    clearPendingSessionWatchesForTest();
    fetchMock.cancellableFetch.mockReset();
    fetchMock.networkReturn.mockReset();
    delete process.env.AGENTEAM_MANAGEMENT_PORT;
  });

  it('acks a watch only after confirmed delivery', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '8123';
    registerWatch();
    fetchMock.cancellableFetch.mockResolvedValue(new Response(
      JSON.stringify({ ok: true, outcome: { status: 'delivered', message_id: 'msg-1' } }),
      { status: 200 },
    ));

    await deliverSessionWatchEvents('target-session', { text: 'done' });

    expect(pendingSessionWatchCount()).toBe(0);
  });

  it('keeps a watch pending when delivery fails', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '8123';
    registerWatch();
    fetchMock.cancellableFetch.mockResolvedValue(new Response(
      JSON.stringify({ ok: false, outcome: { status: 'delivery_failed', reason: 'starting' } }),
      { status: 200 },
    ));

    await deliverSessionWatchEvents('target-session', { text: 'done' });

    expect(pendingSessionWatchCount()).toBe(1);
  });
  it.each([true, false])('shares local automatic reply admission with its watch, delivered=%s', async delivered => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '8123';
    registerPendingSessionWatch({ watchId: 'same-turn', watcherSessionId: 'caller', targetSessionId: 'target-session',
      targetLabel: 'Target', targetStateAtRegistration: 'running', registeredAt: 'now', turnId: 'turn' });
    registerPendingSessionWatch({ watchId: 'other-caller', watcherSessionId: 'other', targetSessionId: 'target-session',
      targetLabel: 'Target', targetStateAtRegistration: 'running', registeredAt: 'now', turnId: 'turn' });
    let finish!: (value: Response) => void;
    fetchMock.cancellableFetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fetchMock.cancellableFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, outcome: { status: 'delivered' } })));
    const delivery = deliverSessionWatchEvents('target-session', { text: 'done', turnId: 'turn', requestEventIds: ['request'] },
      [{ fromSessionId: 'caller', fromLabel: 'Caller', originalMessageId: 'request', originalSnippet: 'query', replyBack: true }]);
    await vi.waitFor(() => expect(fetchMock.cancellableFetch).toHaveBeenCalledTimes(2));
    const messages = fetchMock.cancellableFetch.mock.calls.map(call => JSON.parse(call[1].body).message.sessionEvent);
    expect(messages.filter(event => event.targetSessionId === 'caller')).toEqual([expect.objectContaining({
      type: 'send.result', requestEventId: 'request', watchIds: ['same-turn'], turnId: 'turn',
    })]);
    finish(new Response(JSON.stringify({ ok: delivered, outcome: { status: delivered ? 'delivered' : 'unconfirmed' } })));
    await delivery;
    expect(pendingSessionWatchCount()).toBe(delivered ? 0 : 1);
    expect(fetchMock.cancellableFetch).toHaveBeenCalledTimes(2);
  });

  it('returns each same-turn request independently and never replies to notifications', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '8123';
    fetchMock.cancellableFetch.mockImplementation(async () => new Response(JSON.stringify({ ok: true, outcome: { status: 'delivered' } })));
    const metas = ['one', 'two', 'notification'].map(id => ({ fromSessionId: 'caller', fromLabel: 'caller',
      originalMessageId: id, originalSnippet: id, replyBack: id !== 'notification' }));
    await deliverSessionWatchEvents('target-session', { text: 'shared result', turnId: 'turn' }, metas);
    const replies = fetchMock.cancellableFetch.mock.calls.map(call => JSON.parse(call[1].body).message);
    expect(replies.map(reply => reply.inReplyTo)).toEqual(['one', 'two']);
    expect(replies.every(reply => reply.replyBack === false && reply.text.includes('shared result'))).toBe(true);
  });

  it('settles a remote watch once without treating the remote source as a local Session', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '8123';
    const reference = { opId: 'op', returnRouteId: 'route' };
    registerPendingSessionWatch({ watchId: 'remote-watch', watcherSessionId: 'remote-source',
      targetSessionId: 'target-session', targetLabel: 'Target', targetStateAtRegistration: 'running',
      registeredAt: 'now', networkReturn: reference });
    fetchMock.networkReturn.mockResolvedValue('unconfirmed');
    await deliverSessionWatchEvents('target-session', { text: 'done' });
    expect(fetchMock.networkReturn).toHaveBeenCalledWith(reference, expect.objectContaining({
      type: 'watch.completed', watchId: 'remote-watch', sourceSessionId: 'target-session',
      targetSessionId: 'remote-source', latestResult: 'done',
    }));
    expect(fetchMock.cancellableFetch).not.toHaveBeenCalled();
    expect(pendingSessionWatchCount()).toBe(0);
    await deliverSessionWatchEvents('target-session', { text: 'later' });
    expect(fetchMock.networkReturn).toHaveBeenCalledTimes(1);
  });
  it('never settles a watch from an unknown or different turn and does not serialize remote returns', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '8123';
    for (const id of ['one', 'two']) registerPendingSessionWatch({ watchId: id, watcherSessionId: id,
      targetSessionId: 'target-session', targetLabel: 'Target', targetStateAtRegistration: 'running',
      registeredAt: 'now', turnId: 'turn', networkReturn: { opId: id, returnRouteId: id } });
    await deliverSessionWatchEvents('target-session', { text: 'unrelated', turnId: 'next' });
    await deliverSessionWatchEvents('target-session', { text: 'unknown' });
    expect(fetchMock.networkReturn).not.toHaveBeenCalled();
    let settle!: () => void;
    fetchMock.networkReturn.mockImplementationOnce(() => new Promise<void>(resolve => { settle = resolve; }));
    fetchMock.networkReturn.mockResolvedValueOnce('delivered');
    const delivery = deliverSessionWatchEvents('target-session', { text: 'partial', turnId: 'turn', terminalStatus: 'stopped', requestEventIds: ['request'] });
    await Promise.resolve();
    expect(fetchMock.networkReturn).toHaveBeenCalledTimes(2);
    expect(fetchMock.networkReturn.mock.calls[1][1]).toMatchObject({ turnId: 'turn', terminalStatus: 'stopped', requestEventIds: ['request'] });
    settle();
    await delivery;
    expect(pendingSessionWatchCount()).toBe(0);
  });

  it.each(['queued', 'accepted', 'persisted'])('settles a busy-target %s receipt so later abort cleanup cannot emit watch.error', async status => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '8123';
    registerPendingSessionWatch({ watchId: 'busy-watch', watcherSessionId: 'watcher-session',
      targetSessionId: 'target-session', targetLabel: 'Target', targetStateAtRegistration: 'running',
      registeredAt: 'now', turnId: 'turn' });
    fetchMock.cancellableFetch.mockResolvedValueOnce(new Response(
      JSON.stringify({ ok: true, outcome: { status, message_id: 'msg-busy' } }),
      { status: 200 },
    ));
    await deliverSessionWatchEvents('target-session', { text: 'done', turnId: 'turn', terminalStatus: 'complete' });
    expect(pendingSessionWatchCount()).toBe(0);

    fetchMock.cancellableFetch.mockResolvedValueOnce(new Response(
      JSON.stringify({ ok: true, outcome: { status: 'delivered', message_id: 'msg-error' } }),
      { status: 200 },
    ));
    await deliverSessionWatchEvents('target-session', {
      text: '', turnId: 'turn', terminalStatus: 'stopped',
      error: { code: 'session_aborted', message: 'target session was aborted before the turn completed' },
    });
    expect(fetchMock.cancellableFetch).toHaveBeenCalledTimes(1);
  });

  it('settles a watch.completed with an unconfirmed receipt so session_aborted cleanup cannot push a second event', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '8123';
    registerPendingSessionWatch({ watchId: 'unconfirmed-watch', watcherSessionId: 'watcher-session',
      targetSessionId: 'target-session', targetLabel: 'Target', targetStateAtRegistration: 'running',
      registeredAt: 'now', turnId: 'turn' });
    fetchMock.cancellableFetch.mockResolvedValueOnce(new Response(
      JSON.stringify({ ok: true, outcome: { status: 'unconfirmed', reason: 'acknowledgement lost' } }),
      { status: 200 },
    ));
    await deliverSessionWatchEvents('target-session', { text: 'done', turnId: 'turn', terminalStatus: 'complete' });
    expect(pendingSessionWatchCount()).toBe(0);

    fetchMock.cancellableFetch.mockResolvedValueOnce(new Response(
      JSON.stringify({ ok: true, outcome: { status: 'delivered' } }),
      { status: 200 },
    ));
    await deliverSessionWatchEvents('target-session', {
      text: '', turnId: 'turn', terminalStatus: 'stopped',
      error: { code: 'session_aborted', message: 'target session was aborted before the turn completed' },
    });
    expect(fetchMock.cancellableFetch).toHaveBeenCalledTimes(1);
    const events = fetchMock.cancellableFetch.mock.calls.map(call => JSON.parse(call[1].body).message.sessionEvent);
    expect(events.map(event => event.type)).toEqual(['watch.completed']);
  });

  it('treats a timed-out watch.completed push as settled so late abort cleanup cannot emit watch.error', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '8123';
    registerPendingSessionWatch({ watchId: 'timeout-watch', watcherSessionId: 'watcher-session',
      targetSessionId: 'target-session', targetLabel: 'Target', targetStateAtRegistration: 'running',
      registeredAt: 'now', turnId: 'turn' });
    fetchMock.cancellableFetch.mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    await deliverSessionWatchEvents('target-session', { text: 'done', turnId: 'turn', terminalStatus: 'complete' });
    expect(pendingSessionWatchCount()).toBe(0);

    fetchMock.cancellableFetch.mockResolvedValueOnce(new Response(
      JSON.stringify({ ok: true, outcome: { status: 'delivered' } }),
      { status: 200 },
    ));
    await deliverSessionWatchEvents('target-session', {
      text: '', turnId: 'turn', terminalStatus: 'stopped',
      error: { code: 'session_aborted', message: 'target session was aborted before the turn completed' },
    });
    expect(fetchMock.cancellableFetch).toHaveBeenCalledTimes(1);
  });

  it('emits at most one terminal event when session_aborted cleanup races an in-flight watch.completed push', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '8123';
    registerPendingSessionWatch({ watchId: 'race-watch', watcherSessionId: 'watcher-session',
      targetSessionId: 'target-session', targetLabel: 'Target', targetStateAtRegistration: 'running',
      registeredAt: 'now', turnId: 'turn' });
    let finish!: (value: Response) => void;
    fetchMock.cancellableFetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fetchMock.cancellableFetch.mockResolvedValue(new Response(
      JSON.stringify({ ok: true, outcome: { status: 'delivered' } }),
      { status: 200 },
    ));
    const completion = deliverSessionWatchEvents('target-session', {
      text: 'done', turnId: 'turn', terminalStatus: 'complete',
    });
    await vi.waitFor(() => expect(fetchMock.cancellableFetch).toHaveBeenCalledTimes(1));
    const abortCleanup = deliverSessionWatchEvents('target-session', {
      text: '', turnId: 'turn', terminalStatus: 'stopped',
      error: { code: 'session_aborted', message: 'target session was aborted before the turn completed' },
    });
    await Promise.resolve();
    expect(fetchMock.cancellableFetch).toHaveBeenCalledTimes(1);
    finish(new Response(JSON.stringify({ ok: true, outcome: { status: 'delivered' } }), { status: 200 }));
    await Promise.all([completion, abortCleanup]);
    expect(fetchMock.cancellableFetch).toHaveBeenCalledTimes(1);
    const events = fetchMock.cancellableFetch.mock.calls.map(call => JSON.parse(call[1].body).message.sessionEvent);
    expect(events.map(event => event.type)).toEqual(['watch.completed']);
    expect(pendingSessionWatchCount()).toBe(0);
  });

  it('emits no duplicate watch.error when session_aborted cleanup runs after watch.completed was delivered', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '8123';
    registerPendingSessionWatch({ watchId: 'settled-watch', watcherSessionId: 'watcher-session',
      targetSessionId: 'target-session', targetLabel: 'Target', targetStateAtRegistration: 'running',
      registeredAt: 'now', turnId: 'turn' });
    fetchMock.cancellableFetch.mockResolvedValue(new Response(
      JSON.stringify({ ok: true, outcome: { status: 'delivered' } }),
      { status: 200 },
    ));
    await deliverSessionWatchEvents('target-session', { text: 'done', turnId: 'turn', terminalStatus: 'complete' });
    await deliverSessionWatchEvents('target-session', {
      text: '', turnId: 'turn', terminalStatus: 'stopped',
      error: { code: 'session_aborted', message: 'target session was aborted before the turn completed' },
    });
    expect(fetchMock.cancellableFetch).toHaveBeenCalledTimes(1);
    expect(pendingSessionWatchCount()).toBe(0);
  });

  it('keeps a watch pending on a definite delivery failure and still delivers once on retry', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '8123';
    registerPendingSessionWatch({ watchId: 'retry-watch', watcherSessionId: 'watcher-session',
      targetSessionId: 'target-session', targetLabel: 'Target', targetStateAtRegistration: 'running',
      registeredAt: 'now', turnId: 'turn' });
    fetchMock.cancellableFetch.mockResolvedValueOnce(new Response(
      JSON.stringify({ ok: true, outcome: { status: 'delivery_failed', reason: 'starting' } }),
      { status: 200 },
    ));
    await deliverSessionWatchEvents('target-session', { text: 'done', turnId: 'turn', terminalStatus: 'complete' });
    expect(pendingSessionWatchCount()).toBe(1);

    fetchMock.cancellableFetch.mockResolvedValueOnce(new Response(
      JSON.stringify({ ok: true, outcome: { status: 'delivered', message_id: 'msg-retry' } }),
      { status: 200 },
    ));
    await deliverSessionWatchEvents('target-session', { text: 'done', turnId: 'turn', terminalStatus: 'complete' });
    expect(pendingSessionWatchCount()).toBe(0);
    expect(fetchMock.cancellableFetch).toHaveBeenCalledTimes(2);

    await deliverSessionWatchEvents('target-session', {
      text: '', turnId: 'turn', terminalStatus: 'stopped',
      error: { code: 'session_aborted', message: 'target session was aborted before the turn completed' },
    });
    expect(fetchMock.cancellableFetch).toHaveBeenCalledTimes(2);
  });

  it('keeps a watch pending on an unambiguous transport failure and retries later', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '8123';
    registerPendingSessionWatch({ watchId: 'transport-watch', watcherSessionId: 'watcher-session',
      targetSessionId: 'target-session', targetLabel: 'Target', targetStateAtRegistration: 'running',
      registeredAt: 'now', turnId: 'turn' });
    fetchMock.cancellableFetch.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:8123'));
    await deliverSessionWatchEvents('target-session', { text: 'done', turnId: 'turn', terminalStatus: 'complete' });
    expect(pendingSessionWatchCount()).toBe(1);

    fetchMock.cancellableFetch.mockResolvedValueOnce(new Response(
      JSON.stringify({ ok: true, outcome: { status: 'delivered', message_id: 'msg-retry' } }),
      { status: 200 },
    ));
    await deliverSessionWatchEvents('target-session', { text: 'done', turnId: 'turn', terminalStatus: 'complete' });
    expect(pendingSessionWatchCount()).toBe(0);
    expect(fetchMock.cancellableFetch).toHaveBeenCalledTimes(2);
  });

  it('keeps a watch pending on a structured definite connection-refused failure and delivers on retry', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '8123';
    registerPendingSessionWatch({ watchId: 'refused-watch', watcherSessionId: 'watcher-session',
      targetSessionId: 'target-session', targetLabel: 'Target', targetStateAtRegistration: 'running',
      registeredAt: 'now', turnId: 'turn' });
    fetchMock.cancellableFetch.mockResolvedValueOnce(new Response(
      JSON.stringify({ ok: true, outcome: {
        status: 'delivery_failed',
        reason: 'network error: error sending request for url (http://127.0.0.1:8123/api/inbox/drain): Connection refused (os error 111)',
        ambiguous: false,
      } }),
      { status: 200 },
    ));
    await deliverSessionWatchEvents('target-session', { text: 'done', turnId: 'turn', terminalStatus: 'complete' });
    expect(pendingSessionWatchCount()).toBe(1);

    fetchMock.cancellableFetch.mockResolvedValueOnce(new Response(
      JSON.stringify({ ok: true, outcome: { status: 'delivered', message_id: 'msg-retry' } }),
      { status: 200 },
    ));
    await deliverSessionWatchEvents('target-session', { text: 'done', turnId: 'turn', terminalStatus: 'complete' });
    expect(pendingSessionWatchCount()).toBe(0);
    expect(fetchMock.cancellableFetch).toHaveBeenCalledTimes(2);
  });

  it('settles a structured ambiguous post-send timeout failure so abort cleanup emits no second event', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '8123';
    registerPendingSessionWatch({ watchId: 'ambiguous-watch', watcherSessionId: 'watcher-session',
      targetSessionId: 'target-session', targetLabel: 'Target', targetStateAtRegistration: 'running',
      registeredAt: 'now', turnId: 'turn' });
    fetchMock.cancellableFetch.mockResolvedValueOnce(new Response(
      JSON.stringify({ ok: true, outcome: {
        status: 'delivery_failed',
        reason: 'network error: operation timed out',
        ambiguous: true,
      } }),
      { status: 200 },
    ));
    await deliverSessionWatchEvents('target-session', { text: 'done', turnId: 'turn', terminalStatus: 'complete' });
    expect(pendingSessionWatchCount()).toBe(0);

    fetchMock.cancellableFetch.mockResolvedValueOnce(new Response(
      JSON.stringify({ ok: true, outcome: { status: 'delivered' } }),
      { status: 200 },
    ));
    await deliverSessionWatchEvents('target-session', {
      text: '', turnId: 'turn', terminalStatus: 'stopped',
      error: { code: 'session_aborted', message: 'target session was aborted before the turn completed' },
    });
    expect(fetchMock.cancellableFetch).toHaveBeenCalledTimes(1);
    const events = fetchMock.cancellableFetch.mock.calls.map(call => JSON.parse(call[1].body).message.sessionEvent);
    expect(events.map(event => event.type)).toEqual(['watch.completed']);
  });

  it('keeps a legacy delivery_failed receipt without ambiguity field pending for retry', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '8123';
    registerPendingSessionWatch({ watchId: 'legacy-watch', watcherSessionId: 'watcher-session',
      targetSessionId: 'target-session', targetLabel: 'Target', targetStateAtRegistration: 'running',
      registeredAt: 'now', turnId: 'turn' });
    fetchMock.cancellableFetch.mockResolvedValueOnce(new Response(
      JSON.stringify({ ok: true, outcome: {
        status: 'delivery_failed',
        reason: 'network error: connection reset by peer',
      } }),
      { status: 200 },
    ));
    await deliverSessionWatchEvents('target-session', { text: 'done', turnId: 'turn', terminalStatus: 'complete' });
    expect(pendingSessionWatchCount()).toBe(1);

    fetchMock.cancellableFetch.mockResolvedValueOnce(new Response(
      JSON.stringify({ ok: true, outcome: { status: 'delivered', message_id: 'msg-retry' } }),
      { status: 200 },
    ));
    await deliverSessionWatchEvents('target-session', { text: 'done', turnId: 'turn', terminalStatus: 'complete' });
    expect(pendingSessionWatchCount()).toBe(0);
    expect(fetchMock.cancellableFetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['ok false', { ok: false, outcome: { status: 'delivery_failed', reason: 'starting' } }, 200],
    ['non-2xx', null, 500],
    ['rejected', { ok: true, outcome: { status: 'rejected', reason: 'busy' } }, 200],
    ['session_not_found', { ok: true, outcome: { status: 'session_not_found' } }, 200],
  ] as const)('retries a %s watch receipt without settling the terminal event', async (_name, payload, status) => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '8123';
    registerPendingSessionWatch({ watchId: 'retry-receipt-watch', watcherSessionId: 'watcher-session',
      targetSessionId: 'target-session', targetLabel: 'Target', targetStateAtRegistration: 'running',
      registeredAt: 'now', turnId: 'turn' });
    fetchMock.cancellableFetch.mockResolvedValueOnce(payload === null
      ? new Response('server failure', { status })
      : new Response(JSON.stringify(payload), { status }));
    await deliverSessionWatchEvents('target-session', { text: 'done', turnId: 'turn', terminalStatus: 'complete' });
    expect(pendingSessionWatchCount()).toBe(1);

    fetchMock.cancellableFetch.mockResolvedValueOnce(new Response(
      JSON.stringify({ ok: true, outcome: { status: 'delivered', message_id: 'msg-retry' } }),
      { status: 200 },
    ));
    await deliverSessionWatchEvents('target-session', { text: 'done', turnId: 'turn', terminalStatus: 'complete' });
    expect(pendingSessionWatchCount()).toBe(0);
    expect(fetchMock.cancellableFetch).toHaveBeenCalledTimes(2);
  });

});
