import { createServer, request as httpRequest, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createPublishedSession } from './fixtures/session-store';
import { handlePatchSessionRoute } from '../routes/session-patch';

type SessionStoreModule = typeof import('../SessionStore');

let scratchHome: string;
let originalHome: string | undefined;
let originalUserProfile: string | undefined;
let globalStore: SessionStoreModule;
let sessionStore: SessionStoreModule;
let boundSessionId = '';
let server: Server;
let serverPort: number;

const sessionsPath = () => join(scratchHome, '.agenteam', 'sessions.json');

function readSessionsFromDisk(): Array<Record<string, unknown>> {
  return JSON.parse(readFileSync(sessionsPath(), 'utf-8')) as Array<Record<string, unknown>>;
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function sendPatchJson(
  path: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: serverPort,
        path,
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Connection: 'close',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        });
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

beforeAll(async () => {
  scratchHome = mkdtempSync(join(tmpdir(), 'agenteam-session-patch-route-'));
  originalHome = process.env.HOME;
  originalUserProfile = process.env.USERPROFILE;
  process.env.HOME = scratchHome;
  process.env.USERPROFILE = scratchHome;

  // Instantiate two completely isolated SessionStore modules sharing the same
  // disk directory — mirroring production Global Sidecar + Session Sidecar.
  vi.resetModules();
  globalStore = await import('../SessionStore');
  vi.resetModules();
  sessionStore = await import('../SessionStore');

  server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const isGlobal = url.pathname.startsWith('/global/sessions/');
      const isSession = url.pathname.startsWith('/session/sessions/');
      if (req.method === 'PATCH' && (isGlobal || isSession)) {
        const prefix = isGlobal ? '/global/sessions/' : '/session/sessions/';
        const sessionId = decodeURIComponent(url.pathname.slice(prefix.length));
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const webReq = new Request(`http://127.0.0.1${url.pathname}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: rawBody,
        });
        const targetStore = isGlobal ? globalStore : sessionStore;
        const response = await handlePatchSessionRoute(sessionId, webReq, {
          sidecarMode: 'production',
          sidecarRole: isGlobal ? 'global' : 'session',
          getRuntimeSessionIdForRequest: () => boundSessionId,
          jsonResponse: makeJsonResponse,
          validateKnowledgeBindings: async (ids) => ({ ok: true, ids: ids ?? [] }),
          shouldBumpSessionRecency: () => false,
          getSessionMetadata: targetStore.getSessionMetadata,
          getPersistedSessionMetadata: targetStore.getPersistedSessionMetadata,
          updateSessionMetadata: targetStore.updateSessionMetadata,
          buildLegacyBaseSnapshot: () => undefined,
          toClientSessionMetadata: (meta) => meta,
        });
        const text = await response.text();
        res.writeHead(response.status, {
          'Content-Type': 'application/json',
          Connection: 'close',
        });
        res.end(text);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ success: false, error: 'Not found' }));
    })().catch((err: unknown) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json', Connection: 'close' });
      }
      res.end(JSON.stringify({ success: false, error: err instanceof Error ? err.message : String(err) }));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind local test HTTP server');
  }
  serverPort = addr.port;
});

afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  rmSync(scratchHome, { recursive: true, force: true });
});

describe('Production PATCH /sessions/:id route (dual Global + Session Sidecar stores)', () => {
  it('avoids CAS deadlock when Global Sidecar writes T0->T1 right before Session Sidecar (holding stale T0 in memory) receives Owner PATCH, and updates active memory + disk', async () => {
    const initialSnapshotAt = '2026-12-12T09:00:00.000Z';
    const session = await createPublishedSession(sessionStore, '/tmp/dual-store-ws', {
      title: '员工一号',
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      model: 'gemini-4-neon',
      reasoningEffort: 'medium',
      permissionMode: 'accept-edits',
      configSnapshotAt: initialSnapshotAt,
    });
    boundSessionId = session.id;

    // Activate transcript in Session Sidecar so `activeTranscripts` holds T0 in memory.
    const active = await sessionStore.activateSessionTranscript(session.id);
    expect(active).toBeDefined();
    expect(sessionStore.getSessionMetadata(session.id)?.configSnapshotAt).toBe(initialSnapshotAt);

    // Step 1: TeamEmployeesTab sends Global PATCH -> Global Sidecar updates disk to T1.
    const target = {
      executor: 'agy-acp' as const,
      providerId: 'antigravity-cli',
      modelId: 'gemini-4-neon',
      reasoningEffort: 'high',
    };
    const globalRes = await sendPatchJson(`/global/sessions/${encodeURIComponent(session.id)}`, {
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      activeTarget: target,
      providerId: null,
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
    });
    expect(globalRes.status).toBe(200);

    const diskAfterGlobal = readSessionsFromDisk().find((s) => s.id === session.id);
    expect(diskAfterGlobal?.configSnapshotAt).not.toBe(initialSnapshotAt);
    // Session Sidecar's in-memory active clone is STILL at stale T0 before Owner PATCH arrives.
    expect(sessionStore.getSessionMetadata(session.id)?.configSnapshotAt).toBe(initialSnapshotAt);
    expect(sessionStore.getSessionMetadata(session.id)?.reasoningEffort).toBe('medium');

    // Step 2: Chat Tab immediately sends Owner PATCH to Session Sidecar -> MUST return 200 (no 500 CAS deadlock)
    // and adopt the updated metadata into Session Sidecar's in-memory active transcript.
    const ownerRes = await sendPatchJson(`/session/sessions/${encodeURIComponent(session.id)}`, {
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      activeTarget: target,
      providerId: null,
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
    });
    expect(ownerRes.status).toBe(200);

    const liveSessionMeta = sessionStore.getSessionMetadata(session.id);
    expect(liveSessionMeta?.reasoningEffort).toBe('high');
    expect(liveSessionMeta?.activeTarget).toEqual(target);
    expect(liveSessionMeta?.configSnapshotAt).not.toBe(initialSnapshotAt);

    const diskAfterOwner = readSessionsFromDisk().find((s) => s.id === session.id);
    expect(diskAfterOwner?.activeTarget).toEqual(target);
    expect(diskAfterOwner?.reasoningEffort).toBe('high');
  });

  it('persists cross-runtime target + valid permissionMode, rejects invalid runtime/runtimeSource/permissionMode with 400, and clears fields on null', async () => {
    const session = await createPublishedSession(globalStore, '/tmp/patch-route-ws', {
      title: '员工二号',
      runtime: 'builtin',
      model: 'claude-sonnet-4-5',
      permissionMode: 'auto',
      configSnapshotAt: '2026-12-12T09:00:00.000Z',
    });

    // 1. Cross-runtime PATCH: builtin -> antigravity with valid antigravity permissionMode
    const target = {
      executor: 'agy-acp' as const,
      providerId: 'antigravity-cli',
      modelId: 'gemini-4-neon',
      reasoningEffort: 'high',
    };
    const res1 = await sendPatchJson(`/global/sessions/${encodeURIComponent(session.id)}`, {
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      activeTarget: target,
      providerId: null,
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      permissionMode: 'accept-edits',
    });
    expect(res1.status).toBe(200);

    const diskAfterSet = readSessionsFromDisk().find((s) => s.id === session.id);
    expect(diskAfterSet?.runtime).toBe('antigravity');
    expect(diskAfterSet?.runtimeSource).toBe('system-cli');
    expect(diskAfterSet?.activeTarget).toEqual(target);
    expect(diskAfterSet?.permissionMode).toBe('accept-edits');

    // 2. Reject invalid runtime / runtimeSource whitelist values with 400
    const resBadRuntime = await sendPatchJson(`/global/sessions/${encodeURIComponent(session.id)}`, {
      runtime: 'nonexistent-runtime',
    });
    expect(resBadRuntime.status).toBe(400);

    const resBadSource = await sendPatchJson(`/global/sessions/${encodeURIComponent(session.id)}`, {
      runtime: 'codex',
      runtimeSource: 'bogus-source',
    });
    expect(resBadSource.status).toBe(400);

    const resBuiltinWithSource = await sendPatchJson(`/global/sessions/${encodeURIComponent(session.id)}`, {
      runtime: 'builtin',
      runtimeSource: 'system-cli',
    });
    expect(resBuiltinWithSource.status).toBe(400);

    // 3. Reject incompatible permissionMode against post-patch effective runtime (antigravity + builtin 'smartAuto')
    const resBadPerm = await sendPatchJson(`/global/sessions/${encodeURIComponent(session.id)}`, {
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      permissionMode: 'smartAuto',
    });
    expect(resBadPerm.status).toBe(400);
    expect(readSessionsFromDisk().find((s) => s.id === session.id)?.permissionMode).toBe('accept-edits');

    // 4. Clear / reset back to null removes activeTarget, runtime, runtimeSource, model, reasoningEffort from disk
    const resClear = await sendPatchJson(`/global/sessions/${encodeURIComponent(session.id)}`, {
      runtime: null,
      runtimeSource: null,
      activeTarget: null,
      providerId: null,
      model: null,
      reasoningEffort: null,
      providerExecutionIdentity: null,
    });
    expect(resClear.status).toBe(200);

    const diskAfterClear = readSessionsFromDisk().find((s) => s.id === session.id);
    expect('activeTarget' in (diskAfterClear ?? {})).toBe(false);
    expect('runtime' in (diskAfterClear ?? {})).toBe(false);
    expect('runtimeSource' in (diskAfterClear ?? {})).toBe(false);
    expect('model' in (diskAfterClear ?? {})).toBe(false);
    expect('reasoningEffort' in (diskAfterClear ?? {})).toBe(false);
  });
});
