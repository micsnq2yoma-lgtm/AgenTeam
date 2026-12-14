import { describe, expect, it } from 'vitest';
import {
  classifySidecarRequest,
  composeSidecarRequestHandler,
  resolveSidecarComposition,
} from '../sidecar-composition';
import { handleReconcileStaleSessionsRequest } from '../sessions/reconcile-stale-handler';
import { MAX_RECONCILE_STALE_BATCH } from '../SessionStore';

describe('POST /sessions/reconcile-stale sidecar route ownership & validation', () => {
  it('routes POST /sessions/reconcile-stale exclusively to global role and returns 404 for session role or other methods', async () => {
    const postReq = () =>
      new Request('http://127.0.0.1:31415/sessions/reconcile-stale', { method: 'POST' });
    const getReq = () =>
      new Request('http://127.0.0.1:31415/sessions/reconcile-stale', { method: 'GET' });
    const deleteReq = () =>
      new Request('http://127.0.0.1:31415/sessions/reconcile-stale', { method: 'DELETE' });

    expect(classifySidecarRequest(postReq())).toBe('global');
    expect(classifySidecarRequest(getReq())).toBeNull();
    expect(classifySidecarRequest(deleteReq())).toBeNull();

    let innerCalled = 0;
    const inner = async () => {
      innerCalled += 1;
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    const globalHandler = composeSidecarRequestHandler(resolveSidecarComposition('global', false), inner);
    const sessionHandler = composeSidecarRequestHandler(resolveSidecarComposition('session', false), inner);

    const globalResp = await globalHandler(postReq());
    expect(globalResp.status).toBe(200);
    expect(innerCalled).toBe(1);

    const sessionResp = await sessionHandler(postReq());
    expect(sessionResp.status).toBe(404);

    const getResp = await globalHandler(getReq());
    expect(getResp.status).toBe(404);

    const deleteResp = await globalHandler(deleteReq());
    expect(deleteResp.status).toBe(404);
    expect(innerCalled).toBe(1);
  });

  it('enforces internal token, bootId, generation, strict JSON body, batch <= 64, and per-session dispositions through composeSidecarRequestHandler', async () => {
    const deps = {
      expectedInternalToken: 'tok-secret-123',
      expectedBootId: 'boot-uuid-1',
      expectedGeneration: '7',
      reconcileSingle: async (sid: string) => {
        if (sid === 'sess-stale') return 'reconciled' as const;
        if (sid === 'sess-linger') return 'skipped_leased' as const;
        return 'not_found' as const;
      },
      reconcileScan: async () => ({
        reconciledSessionIds: ['sess-scan-1'],
        dispositions: { 'sess-scan-1': 'reconciled' as const },
        truncated: false,
      }),
    };

    const handler = composeSidecarRequestHandler(
      resolveSidecarComposition('global', false),
      (req) => handleReconcileStaleSessionsRequest(req, deps),
    );

    const validHeaders = {
      'Content-Type': 'application/json',
      'x-agenteam-internal-cli-token': 'tok-secret-123',
      'x-agenteam-boot-id': 'boot-uuid-1',
      'x-agenteam-sidecar-generation': '7',
    };

    // 1. Missing or wrong token -> 401
    const unauthResp = await handler(
      new Request('http://127.0.0.1:31415/sessions/reconcile-stale', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
    );
    expect(unauthResp.status).toBe(401);

    // 2. Stale bootId -> 409
    const staleBootResp = await handler(
      new Request('http://127.0.0.1:31415/sessions/reconcile-stale', {
        method: 'POST',
        headers: { ...validHeaders, 'x-agenteam-boot-id': 'old-boot' },
        body: JSON.stringify({}),
      }),
    );
    expect(staleBootResp.status).toBe(409);

    // 3. Stale generation -> 409
    const staleGenResp = await handler(
      new Request('http://127.0.0.1:31415/sessions/reconcile-stale', {
        method: 'POST',
        headers: { ...validHeaders, 'x-agenteam-sidecar-generation': '6' },
        body: JSON.stringify({}),
      }),
    );
    expect(staleGenResp.status).toBe(409);

    // 4. Malformed JSON -> 400 (never degrades to {} full scan)
    const badJsonResp = await handler(
      new Request('http://127.0.0.1:31415/sessions/reconcile-stale', {
        method: 'POST',
        headers: validHeaders,
        body: '{not-valid-json',
      }),
    );
    expect(badJsonResp.status).toBe(400);

    // 5. Batch > 64 -> 400
    const oversizedResp = await handler(
      new Request('http://127.0.0.1:31415/sessions/reconcile-stale', {
        method: 'POST',
        headers: validHeaders,
        body: JSON.stringify({
          sessionIds: Array.from({ length: MAX_RECONCILE_STALE_BATCH + 1 }, (_, i) => `s-${i}`),
        }),
      }),
    );
    expect(oversizedResp.status).toBe(400);

    // 6. Valid request -> 200 with per-session dispositions
    const okResp = await handler(
      new Request('http://127.0.0.1:31415/sessions/reconcile-stale', {
        method: 'POST',
        headers: validHeaders,
        body: JSON.stringify({
          excludeSessionIds: ['sess-active'],
          sessionIds: ['sess-stale', 'sess-active', 'sess-linger', 'sess-missing'],
        }),
      }),
    );
    expect(okResp.status).toBe(200);
    const body = (await okResp.json()) as {
      success: boolean;
      reconciledSessionIds: string[];
      dispositions: Record<string, string>;
      truncated: boolean;
    };
    expect(body).toEqual({
      success: true,
      reconciledSessionIds: ['sess-stale'],
      dispositions: {
        'sess-stale': 'reconciled',
        'sess-active': 'skipped_excluded',
        'sess-linger': 'skipped_leased',
        'sess-missing': 'not_found',
      },
      truncated: false,
    });
  });
});
