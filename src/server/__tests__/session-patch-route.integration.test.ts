import { createServer, request as httpRequest, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createPublishedSession } from './fixtures/session-store';
import {
  buildSessionSnapshotPatchUpdates,
  validateSessionPermissionModeForPatch,
  type SessionSnapshotPatchPayload,
} from '../utils/session-snapshot-patch';

type SessionStoreModule = typeof import('../SessionStore');

let scratchHome: string;
let originalHome: string | undefined;
let originalUserProfile: string | undefined;
let store: SessionStoreModule;
let server: Server;
let serverPort: number;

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

const sessionsPath = () => join(scratchHome, '.agenteam', 'sessions.json');

function readSessionsFromDisk(): Array<Record<string, unknown>> {
  return JSON.parse(readFileSync(sessionsPath(), 'utf-8')) as Array<Record<string, unknown>>;
}

beforeAll(async () => {
  scratchHome = mkdtempSync(join(tmpdir(), 'agenteam-session-patch-route-'));
  originalHome = process.env.HOME;
  originalUserProfile = process.env.USERPROFILE;
  process.env.HOME = scratchHome;
  process.env.USERPROFILE = scratchHome;
  vi.resetModules();
  store = await import('../SessionStore');

  // Spin up a real local HTTP server wiring PATCH /api/sessions/:id through the
  // exact production validation + snapshot patch + SessionStore persistence path.
  server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'PATCH' && url.pathname.startsWith('/api/sessions/')) {
        const sessionId = decodeURIComponent(url.pathname.slice('/api/sessions/'.length));
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        let payload: SessionSnapshotPatchPayload;
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SessionSnapshotPatchPayload;
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Invalid JSON payload.' }));
          return;
        }

        const existingMeta = store.getSessionMetadata(sessionId);
        if (!existingMeta) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Session not found.' }));
          return;
        }

        const permCheck = validateSessionPermissionModeForPatch({
          existing: existingMeta,
          payload,
        });
        if (!permCheck.ok) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: permCheck.error }));
          return;
        }
        if (permCheck.permissionMode !== undefined) {
          payload.permissionMode = permCheck.permissionMode;
        }

        const updates = buildSessionSnapshotPatchUpdates({
          existing: existingMeta,
          payload,
          nowIso: new Date().toISOString(),
        });
        const updated = await store.updateSessionMetadata(sessionId, updates);
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ success: true, session: updated }));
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

describe('HTTP PATCH /api/sessions/:id route persistence and runtime permission validation', () => {
  it('persists activeTarget, runtime, runtimeSource, and valid destination permissionMode together to sessions.json, then clears them on null', async () => {
    const session = await createPublishedSession(store, '/tmp/patch-route-ws', {
      title: '员工一号',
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
    const res1 = await sendPatchJson(`/api/sessions/${encodeURIComponent(session.id)}`, {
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
    expect(diskAfterSet).toBeDefined();
    expect(diskAfterSet?.runtime).toBe('antigravity');
    expect(diskAfterSet?.runtimeSource).toBe('system-cli');
    expect(diskAfterSet?.activeTarget).toEqual(target);
    expect(diskAfterSet?.model).toBe('gemini-4-neon');
    expect(diskAfterSet?.reasoningEffort).toBe('high');
    expect(diskAfterSet?.permissionMode).toBe('accept-edits');

    // 2. Reject incompatible permissionMode against post-patch effective runtime (antigravity + builtin 'smartAuto')
    const resBadPerm = await sendPatchJson(`/api/sessions/${encodeURIComponent(session.id)}`, {
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      permissionMode: 'smartAuto',
    });
    expect(resBadPerm.status).toBe(400);
    const diskAfterBadPerm = readSessionsFromDisk().find((s) => s.id === session.id);
    expect(diskAfterBadPerm?.permissionMode).toBe('accept-edits');

    // 3. Clear / reset back to null removes activeTarget, runtime, runtimeSource, model, reasoningEffort from disk
    const resClear = await sendPatchJson(`/api/sessions/${encodeURIComponent(session.id)}`, {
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
    expect(diskAfterClear).toBeDefined();
    expect('activeTarget' in (diskAfterClear ?? {})).toBe(false);
    expect('runtime' in (diskAfterClear ?? {})).toBe(false);
    expect('runtimeSource' in (diskAfterClear ?? {})).toBe(false);
    expect('model' in (diskAfterClear ?? {})).toBe(false);
    expect('reasoningEffort' in (diskAfterClear ?? {})).toBe(false);
  });
});
