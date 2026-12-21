import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INTERNAL_CLI_TOKEN_ENV, INTERNAL_CLI_TOKEN_HEADER } from '../../shared/externalCliCapabilities';
import type { NetworkReturnReference } from '../../shared/agentNetworkReturn';
import {
  claimPendingSessionWatch,
  clearPendingSessionWatchesForTest,
  listPendingSessionWatches,
  registerPendingSessionWatch,
} from '../inbox/watch-registry';
import { exposeTurnRequests } from '../inbox/watch-index';
import { composeSidecarRequestHandler, resolveSidecarComposition } from '../sidecar-composition';

const mocks = vi.hoisted(() => ({
  engine: {
    getRuntimeIdentity: vi.fn(() => ({ sessionId: 'target', runtime: 'builtin' })),
    getLiveSessionState: vi.fn(() => ({ sessionState: 'running', isBusy: true })),
    getExecutionTurnId: vi.fn(() => 'turn-1'),
  },
}));
vi.mock('../session-engine', () => ({ getSessionEngine: () => mocks.engine }));
vi.mock('../SessionStore', () => ({
  getSessionMetadata: () => ({ id: 'target', title: 'Target' }),
  getSessionData: vi.fn(),
  isHistoryVisibleSession: vi.fn(),
}));

import { handleSessionReadRoute } from './session-read';

const token = 'isolated-watch-routing-test';
const reference: NetworkReturnReference = {
  opId: '00000000-0000-4000-8000-000000000001',
  returnRouteId: '00000000-0000-4000-8000-000000000002',
};
const replacement: NetworkReturnReference = {
  opId: '00000000-0000-4000-8000-000000000003',
  returnRouteId: '00000000-0000-4000-8000-000000000004',
};

function pending(watchId: string, watcherSessionId: string, networkReturn?: NetworkReturnReference) {
  return registerPendingSessionWatch({
    watchId, watcherSessionId, targetSessionId: 'target', targetLabel: 'Target',
    registeredAt: '2026-10-04T00:00:00Z', targetStateAtRegistration: 'running', turnId: 'turn-1',
    ...(networkReturn ? { networkReturn, observerScope: 'device-1' } : {}),
  });
}

function composed(role: 'session' | 'global' | 'development-union') {
  const handler = vi.fn(async (request: Request) => {
    const url = new URL(request.url);
    return await handleSessionReadRoute(url.pathname, request, url) ?? new Response(null, { status: 404 });
  });
  return {
    handler,
    dispatch: composeSidecarRequestHandler(
      role === 'development-union' ? resolveSidecarComposition(null, true) : resolveSidecarComposition(role, false),
      handler,
    ),
  };
}

function post(path: string, body: unknown, authenticated = true) {
  return new Request(`http://127.0.0.1${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(authenticated ? { [INTERNAL_CLI_TOKEN_HEADER]: token } : {}) },
    body: JSON.stringify(body),
  });
}

describe('composed Session watch owner routes', () => {
  beforeEach(() => {
    clearPendingSessionWatchesForTest();
    vi.stubEnv(INTERNAL_CLI_TOKEN_ENV, token);
    vi.clearAllMocks();
  });
  afterEach(() => {
    clearPendingSessionWatchesForTest();
    vi.unstubAllEnvs();
  });

  it.each(['session', 'development-union'] as const)('%s lists and cancels only the caller local watches', async role => {
    pending('mine', 'caller');
    pending('other', 'other-caller');
    pending('network', 'caller', reference);
    const { dispatch } = composed(role);
    const listed = await dispatch(post('/api/session-watch/manage', { watcherSessionId: 'caller' }));
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ watches: [{
      watchId: 'mine', targetSessionId: 'target', turnId: 'turn-1', source: 'local', cancelled: false,
    }] });
    const foreign = await dispatch(post('/api/session-watch/manage', { watcherSessionId: 'caller', cancel: 'other' }));
    expect((await foreign.json()).watches[0].cancelled).toBe(false);
    const cancelled = await dispatch(post('/api/session-watch/manage', { watcherSessionId: 'caller', all: true }));
    expect((await cancelled.json()).watches[0].cancelled).toBe(true);
    expect(listPendingSessionWatches().map(watch => watch.watchId)).toEqual(['other', 'network']);
    expect(mocks.engine.getLiveSessionState).not.toHaveBeenCalled();
  });

  it.each(['session', 'development-union'] as const)('%s cleans the exact network reference and permits rewatch of the same turn', async role => {
    const { dispatch } = composed(role);
    const register = (watchId: string, networkReturn: NetworkReturnReference) => dispatch(post('/api/session-watch/register', {
      watchId, watcherSessionId: 'caller', targetSessionId: 'target', observerScope: 'device-1', networkReturn,
    }));
    expect(await (await register('original', reference)).json()).toMatchObject({ accepted: true, watchId: 'original', coalesced: false });
    expect(await (await register('duplicate', replacement)).json()).toMatchObject({ watchId: 'original', coalesced: true });
    const remove = (watchId: string, networkReturn: NetworkReturnReference) => dispatch(post('/api/session-watch/network-remove', {
      watchId, targetSessionId: 'target', networkReturn,
    }));
    for (const wrong of [replacement, { ...reference, opId: replacement.opId }, { ...reference, returnRouteId: replacement.returnRouteId }]) {
      const response = await remove('original', wrong);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ accepted: true, removed: false });
    }
    expect(await (await remove('original', reference)).json()).toEqual({ accepted: true, removed: true });
    // After the original owner cleanup completes, a new route must not coalesce
    // with the removed watch, even while the same execution turn is running.
    expect(await (await register('rewatch', replacement)).json()).toMatchObject({ accepted: true, watchId: 'rewatch', coalesced: false });
    expect(await (await remove('original', reference)).json()).toEqual({ accepted: true, removed: false });
    expect(await (await remove('rewatch', reference)).json()).toEqual({ accepted: true, removed: false });
    expect(listPendingSessionWatches()).toHaveLength(1);
    expect(listPendingSessionWatches()[0].networkReturn).toEqual(replacement);
    expect(await (await remove('rewatch', replacement)).json()).toEqual({ accepted: true, removed: true });
    // A reused ID is protected by the exact original operation and route too.
    expect(await (await register('original', replacement)).json()).toMatchObject({ accepted: true, coalesced: false });
    expect(await (await remove('original', reference)).json()).toEqual({ accepted: true, removed: false });
    expect(listPendingSessionWatches()[0].networkReturn).toEqual(replacement);
    pending('local', 'caller');
    expect(await (await remove('local', reference)).json()).toEqual({ accepted: true, removed: false });
  });

  it.each(['session', 'development-union'] as const)('%s rolls back uncertain registrations, closes late reuse and preserves owned watches', async role => {
    const { dispatch } = composed(role);
    const register = (watchId: string) => dispatch(post('/api/session-watch/register', {
      watchId, watcherSessionId: 'caller', targetSessionId: 'target',
    }));
    expect(await (await register('uncertain')).json()).toMatchObject({
      accepted: true, watchId: 'uncertain', coalesced: false,
    });
    expect(listPendingSessionWatches().map(watch => watch.watchId)).toEqual(['uncertain']);
    const rollback = (watchId: string) => dispatch(post('/api/session-watch/rollback', {
      watchId, targetSessionId: 'target',
    }));
    const cancelled = await rollback('uncertain');
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toEqual({ accepted: true, outcome: 'cancelled' });
    expect(listPendingSessionWatches()).toEqual([]);
    const late = await register('uncertain');
    expect(late.status).toBe(200);
    expect(await late.json()).toEqual({
      accepted: false, delivery: 'error', reason: 'WATCH_ID_CLOSED', targetStateAtRegistration: 'running',
    });
    expect(await (await rollback('uncertain')).json()).toEqual({ accepted: true, outcome: 'owned' });

    pending('in-flight', 'caller');
    expect(claimPendingSessionWatch('in-flight')?.watchId).toBe('in-flight');
    expect(await (await rollback('in-flight')).json()).toEqual({ accepted: true, outcome: 'owned' });

    expect(await (await rollback('never-registered')).json()).toEqual({ accepted: true, outcome: 'absent' });
    expect(await (await register('never-registered')).json()).toMatchObject({
      accepted: false, reason: 'WATCH_ID_CLOSED',
    });
  });

  it('reads only live local watches without consuming them', async () => {
    pending('local', 'caller');
    pending('remote', 'caller', reference);
    const { dispatch } = composed('session');
    const response = await dispatch(post('/api/session-watch/index', {}));
    expect(await response.json()).toEqual([{ watcherSessionId: 'caller', targetSessionId: 'target',
      watchId: 'local', requestEventIds: [] }]);
    expect(listPendingSessionWatches()).toHaveLength(2);
    const current = ['A', 'B'].map(originalMessageId => ({
      originalMessageId, replyBack: true, fromSessionId: 'caller', fromLabel: 'caller', originalSnippet: 'private',
    }));
    exposeTurnRequests(current);
    const read = async () => (await dispatch(post('/api/session-watch/index', {}))).json();
    expect(await read()).toEqual([{ watcherSessionId: 'caller', targetSessionId: 'target',
      watchId: 'local', requestEventIds: ['A', 'B'] }]);
    mocks.engine.getExecutionTurnId.mockReturnValueOnce('different-turn');
    expect(await read()).toMatchObject([{ requestEventIds: [] }]);
    current.length = 0;
    expect(await read()).toMatchObject([{ requestEventIds: [] }]);
  });

  it.each(['/api/session-watch/index', '/api/session-watch/manage', '/api/session-watch/network-remove', '/api/session-watch/rollback'])('%s requires original owner and internal credentials', async path => {
    pending('network', 'caller', reference);
    const body = { watcherSessionId: 'caller', all: true, watchId: 'network', targetSessionId: 'target', networkReturn: reference };
    const global = composed('global');
    expect((await global.dispatch(post(path, body))).status).toBe(404);
    expect(global.handler).not.toHaveBeenCalled();
    const session = composed('session');
    expect((await session.dispatch(post(path, body, false))).status).toBe(401);
    expect(listPendingSessionWatches()).toHaveLength(1);
    expect((await session.dispatch(post('/api/session-watch/future-owner', body))).status).toBe(404);
    expect(session.handler).toHaveBeenCalledTimes(1);
  });

  it('rejects mismatched targets and invalid cleanup references without removing a watch', async () => {
    pending('network', 'caller', reference);
    const { dispatch } = composed('session');
    for (const body of [
      { watchId: 'network', targetSessionId: 'other', networkReturn: reference },
      { watchId: 'network', targetSessionId: 'target', networkReturn: { ...reference, extra: true } },
    ]) {
      expect((await dispatch(post('/api/session-watch/network-remove', body))).status).toBe(400);
    }
    expect((await dispatch(post('/api/session-watch/register', {
      watchId: 'wrong-target', watcherSessionId: 'caller', targetSessionId: 'other',
    }))).status).toBe(409);
    for (const body of [
      { watchId: 'network', targetSessionId: 'other' },
      { watchId: '', targetSessionId: 'target' },
      { targetSessionId: 'target' },
    ]) {
      expect((await dispatch(post('/api/session-watch/rollback', body))).status).toBe(400);
    }
    expect(listPendingSessionWatches().map(watch => watch.watchId)).toEqual(['network']);
  });
});
