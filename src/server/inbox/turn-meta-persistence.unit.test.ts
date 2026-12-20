import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { InboxTurnMeta } from './types';
import {
  clearPersistedInboxTurnMetas,
  getInboxTurnMetaFilePath,
  INBOX_TURN_META_TTL_MS,
  loadPersistedInboxTurnMetas,
  persistInboxTurnMeta,
  pruneExpiredPersistedInboxTurnMetas,
  resolveInboxTurnMetaDir,
  settlePersistedInboxTurnMetas,
} from './turn-meta-store';
import { deliverInboxReply } from './reply-deliver';
import {
  appendCurrentTurnInboxMeta,
  resetTurnForTest,
  setCurrentTurnInboxMeta,
  takeCurrentTurnInboxMetas,
} from '../builtin-session/turn';
import {
  appendExternalTurnInboxMeta,
  resetExternalInteractiveState,
  setExternalTurnInboxMeta,
  snapshotExternalTurnReplyState,
} from '../runtimes/external-session/interactive';

describe('InboxTurnMeta atomic persistence across restart', () => {
  let tempDataDir: string;
  let prevDataDir: string | undefined;
  let prevSessionId: string | undefined;
  let prevMgmtPort: string | undefined;

  beforeEach(() => {
    tempDataDir = mkdtempSync(join(tmpdir(), 'agenteam-inbox-meta-test-'));
    prevDataDir = process.env.AGENTEAM_DATA_DIR;
    prevSessionId = process.env.AGENTEAM_SESSION_ID;
    prevMgmtPort = process.env.AGENTEAM_MANAGEMENT_PORT;
    process.env.AGENTEAM_DATA_DIR = tempDataDir;
    resetTurnForTest();
    resetExternalInteractiveState();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetTurnForTest();
    resetExternalInteractiveState();
    if (prevDataDir === undefined) delete process.env.AGENTEAM_DATA_DIR;
    else process.env.AGENTEAM_DATA_DIR = prevDataDir;
    if (prevSessionId === undefined) delete process.env.AGENTEAM_SESSION_ID;
    else process.env.AGENTEAM_SESSION_ID = prevSessionId;
    if (prevMgmtPort === undefined) delete process.env.AGENTEAM_MANAGEMENT_PORT;
    else process.env.AGENTEAM_MANAGEMENT_PORT = prevMgmtPort;
    rmSync(tempDataDir, { recursive: true, force: true });
  });

  it('recovers persisted builtin InboxTurnMeta (including merged requests) after process restart and network_resume', () => {
    const targetSessionId = 'sess-builtin-target-1';
    process.env.AGENTEAM_SESSION_ID = targetSessionId;

    const meta1: InboxTurnMeta = {
      fromSessionId: 'sess-caller-1',
      fromLabel: '内核与渠道助理',
      replyBack: true,
      resultMode: 'receipt',
      originalMessageId: 'evt-req-1',
      originalSnippet: '请修复重启后回调断链',
    };
    const meta2: InboxTurnMeta = {
      fromSessionId: 'sess-caller-1',
      fromLabel: '内核与渠道助理',
      replyBack: true,
      originalMessageId: 'evt-req-2',
      originalSnippet: '补充边界单测',
    };

    setCurrentTurnInboxMeta(meta1);
    appendCurrentTurnInboxMeta(meta2);

    // Atomic write must not leave any .tmp files behind
    const dirEntries = readdirSync(resolveInboxTurnMetaDir());
    expect(dirEntries.some((name) => name.endsWith('.tmp'))).toBe(false);
    expect(dirEntries).toContain(`${targetSessionId}.json`);

    // Simulate process/Sidecar restart: in-memory state is wiped completely.
    resetTurnForTest();

    // network_resume injects a `network.resume` event with inboxMeta = undefined.
    setCurrentTurnInboxMeta(undefined);
    const recovered = takeCurrentTurnInboxMetas();

    expect(recovered.map((m) => m.originalMessageId)).toEqual(['evt-req-1', 'evt-req-2']);
    expect(recovered[0]).toMatchObject({
      resultMode: 'receipt',
      fromSessionId: 'sess-caller-1',
      fromLabel: '内核与渠道助理',
      replyBack: true,
    });
  });

  it('recovers persisted external runtime InboxTurnMeta after process restart and network_resume', () => {
    const targetSessionId = 'sess-external-target-1';
    process.env.AGENTEAM_SESSION_ID = targetSessionId;

    const meta1: InboxTurnMeta = {
      fromSessionId: 'sess-caller-ext',
      fromLabel: '项目负责人',
      replyBack: true,
      originalMessageId: 'evt-ext-1',
      originalSnippet: 'Antigravity/Codex/CC 任务',
      networkReturn: { opId: 'op-1', returnRouteId: 'route-1' },
    };
    const meta2: InboxTurnMeta = {
      fromSessionId: 'sess-caller-ext',
      fromLabel: '项目负责人',
      replyBack: true,
      resultMode: 'ref',
      originalMessageId: 'evt-ext-2',
      originalSnippet: '追加说明',
    };

    setExternalTurnInboxMeta(meta1);
    appendExternalTurnInboxMeta(meta2);

    // Simulate process/Sidecar restart: in-memory state is wiped completely.
    resetExternalInteractiveState();

    // network_resume injects a `network.resume` event with inboxMeta = null.
    setExternalTurnInboxMeta(null);
    const { inboxMetas } = snapshotExternalTurnReplyState();

    expect(inboxMetas.map((m) => m.originalMessageId)).toEqual(['evt-ext-1', 'evt-ext-2']);
    expect(inboxMetas[1]?.resultMode).toBe('ref');
    expect(inboxMetas[0]?.networkReturn).toEqual({ opId: 'op-1', returnRouteId: 'route-1' });
  });

  it('atomically removes settled meta on deliverInboxReply (normal or session_not_found) without replaying or clobbering newly appended entries', async () => {
    const targetSessionId = 'sess-settle-target';
    process.env.AGENTEAM_SESSION_ID = targetSessionId;

    const receivedBodies: Array<Record<string, unknown>> = [];
    const responses = [
      { ok: true, outcome: { status: 'delivered', message_id: 'm1' } },
      { ok: true, outcome: { status: 'session_not_found' } },
    ];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        receivedBodies.push(JSON.parse(body) as Record<string, unknown>);
        const nextResp = responses.shift() ?? { ok: false };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(nextResp));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    process.env.AGENTEAM_MANAGEMENT_PORT = String(port);

    try {
      const meta1: InboxTurnMeta = {
        fromSessionId: 'sess-caller-a',
        fromLabel: 'Caller A',
        replyBack: true,
        originalMessageId: 'req-a1',
        originalSnippet: 'first task',
      };
      const meta2: InboxTurnMeta = {
        fromSessionId: 'sess-caller-b',
        fromLabel: 'Caller B',
        replyBack: true,
        originalMessageId: 'req-b1',
        originalSnippet: 'second task arrived mid-turn',
      };

      persistInboxTurnMeta(meta1, targetSessionId);
      persistInboxTurnMeta(meta2, targetSessionId);

      const delivered = await deliverInboxReply(targetSessionId, meta1, { text: 'done 1' });
      expect(delivered).toBe(true);
      expect(receivedBodies).toHaveLength(1);
      expect((receivedBodies[0]?.message as Record<string, unknown>)?.toSessionId).toBe('sess-caller-a');

      // Only req-a1 settled; req-b1 must remain persisted!
      const remaining = loadPersistedInboxTurnMetas(targetSessionId);
      expect(remaining.map((m) => m.originalMessageId)).toEqual(['req-b1']);

      // Caller B deleted -> session_not_found must still settle & delete the file cleanly
      const deliveredB = await deliverInboxReply(targetSessionId, meta2, { text: 'done 2' });
      expect(deliveredB).toBe(false);
      expect(receivedBodies).toHaveLength(2);
      expect(loadPersistedInboxTurnMetas(targetSessionId)).toEqual([]);
      const filePath = getInboxTurnMetaFilePath(targetSessionId)!;
      expect(existsSync(filePath)).toBe(false);

      // Subsequent unrelated turn must NOT replay anything
      resetTurnForTest();
      setCurrentTurnInboxMeta(undefined, targetSessionId);
      expect(takeCurrentTurnInboxMetas(targetSessionId)).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('prunes entries older than 24h TTL and cleans up deleted sessions without ghost callbacks', () => {
    const targetSessionId = 'sess-ttl-target';
    const baseTime = 1_700_000_000_000;
    const staleMeta: InboxTurnMeta = {
      fromSessionId: 'sess-caller-old',
      fromLabel: 'Old Caller',
      replyBack: true,
      originalMessageId: 'req-stale',
      originalSnippet: 'stale work',
      createdAtMs: baseTime,
    };

    persistInboxTurnMeta(staleMeta, targetSessionId, baseTime);
    expect(loadPersistedInboxTurnMetas(targetSessionId, baseTime + INBOX_TURN_META_TTL_MS - 1)).toHaveLength(1);

    // Beyond 24h TTL -> pruned automatically and file deleted
    const afterExpiry = loadPersistedInboxTurnMetas(targetSessionId, baseTime + INBOX_TURN_META_TTL_MS + 1);
    expect(afterExpiry).toEqual([]);
    expect(existsSync(getInboxTurnMetaFilePath(targetSessionId)!)).toBe(false);

    // Directory sweep prunes expired files & stale orphan .tmp files
    persistInboxTurnMeta(staleMeta, 'sess-sweep-1', baseTime);
    const orphanTmp = join(resolveInboxTurnMetaDir(), 'orphan.json.123.tmp');
    writeFileSync(orphanTmp, 'partial', 'utf8');
    utimesSync(orphanTmp, new Date(baseTime), new Date(baseTime));
    const removed = pruneExpiredPersistedInboxTurnMetas(baseTime + INBOX_TURN_META_TTL_MS + 5);
    expect(removed).toBeGreaterThanOrEqual(2);
    expect(existsSync(getInboxTurnMetaFilePath('sess-sweep-1')!)).toBe(false);

    // Explicit clear on session deletion
    persistInboxTurnMeta(staleMeta, 'sess-delete-1', baseTime);
    expect(existsSync(getInboxTurnMetaFilePath('sess-delete-1')!)).toBe(true);
    clearPersistedInboxTurnMetas('sess-delete-1');
    expect(existsSync(getInboxTurnMetaFilePath('sess-delete-1')!)).toBe(false);
  });

  it('gracefully handles missing files, corrupt JSON, and partial settlement without crashing', () => {
    // Missing file -> smooth startup
    expect(loadPersistedInboxTurnMetas('sess-nonexistent')).toEqual([]);

    // Corrupt JSON -> warns, discards corrupt file, returns empty
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const corruptPath = getInboxTurnMetaFilePath('sess-corrupt')!;
    mkdirSync(resolveInboxTurnMetaDir(), { recursive: true });
    writeFileSync(corruptPath, '{not valid json', 'utf8');

    expect(loadPersistedInboxTurnMetas('sess-corrupt')).toEqual([]);
    expect(existsSync(corruptPath)).toBe(false);
    expect(warnSpy).toHaveBeenCalled();

    // settlePersistedInboxTurnMetas on non-existent file is a safe no-op
    expect(() =>
      settlePersistedInboxTurnMetas([{ fromSessionId: 'c1', originalMessageId: 'm1' }], 'sess-missing'),
    ).not.toThrow();
  });

  it('preserves active in-flight .tmp files and only prunes stale orphan .tmp files past TTL', () => {
    const dir = resolveInboxTurnMetaDir();
    mkdirSync(dir, { recursive: true });
    const nowMs = Date.now();
    const activeTmp = join(dir, 'sess-live.json.9999.tmp');
    const staleTmp = join(dir, 'sess-dead.json.1111.tmp');
    writeFileSync(activeTmp, '{"inFlight":true}', 'utf8');
    writeFileSync(staleTmp, '{"orphan":true}', 'utf8');
    const staleDate = new Date(nowMs - 10 * 60 * 1000);
    utimesSync(staleTmp, staleDate, staleDate);

    const removed = pruneExpiredPersistedInboxTurnMetas(nowMs);
    expect(removed).toBe(1);
    expect(existsSync(activeTmp)).toBe(true);
    expect(existsSync(staleTmp)).toBe(false);
  });

  it('retains persisted InboxTurnMeta on transient delivery failure and only settles on delivered or session_not_found', async () => {
    const targetSessionId = 'sess-reply-fail-retain';
    process.env.AGENTEAM_SESSION_ID = targetSessionId;
    const meta: InboxTurnMeta = {
      fromSessionId: 'sess-caller-retry',
      fromLabel: 'Caller',
      replyBack: true,
      originalMessageId: 'evt-retry-1',
      originalSnippet: 'must survive transient HTTP 500',
    };
    persistInboxTurnMeta(meta, targetSessionId);

    // 1. Transient HTTP 500 -> must NOT delete persisted InboxTurnMeta
    let mode: '500' | 'delivery_failed' | 'session_not_found' = '500';
    const server = createServer((_req, res) => {
      if (mode === '500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'temporary overload' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (mode === 'delivery_failed') {
        res.end(JSON.stringify({ ok: true, outcome: { status: 'delivery_failed', reason: 'locked' } }));
        return;
      }
      res.end(JSON.stringify({ ok: true, outcome: { status: 'session_not_found' } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const port = (server.address() as AddressInfo).port;
      process.env.AGENTEAM_MANAGEMENT_PORT = String(port);

      const res1 = await deliverInboxReply(targetSessionId, meta, {
        text: 'final answer',
      });
      expect(res1).toBe(false);
      expect(loadPersistedInboxTurnMetas(targetSessionId)).toHaveLength(1);

      // 2. Transient delivery_failed -> still retained for retry
      mode = 'delivery_failed';
      const res2 = await deliverInboxReply(targetSessionId, meta, {
        text: 'final answer',
      });
      expect(res2).toBe(false);
      expect(loadPersistedInboxTurnMetas(targetSessionId)).toHaveLength(1);

      // 3. Permanent session_not_found -> now settled and removed
      mode = 'session_not_found';
      const res3 = await deliverInboxReply(targetSessionId, meta, {
        text: 'final answer',
      });
      expect(res3).toBe(false);
      expect(loadPersistedInboxTurnMetas(targetSessionId)).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
