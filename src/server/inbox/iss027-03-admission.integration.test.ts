import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleAdminInbox } from './admin-handler';
import {
  acquireEmployeeResetLease,
  listInboxRequestRecords,
  markInboxRequestSettled,
  readInboxRequestRecord,
} from './delivery-guard';
import { deliverInboxReply } from './reply-deliver';
import {
  clearPersistedInboxTurnMetas,
  loadPersistedInboxTurnMetas,
  persistInboxTurnMeta,
} from './turn-meta-store';
import type { InboxTurnMeta } from './types';

interface TestEmployee {
  id: string;
  teamAgentId: string;
  name?: string;
  activeSessionId: string;
  archivedSessionIds?: string[];
}

interface TestServer {
  port: number;
  close: () => Promise<void>;
  requests: Array<Record<string, unknown>>;
}

const tempDirs: string[] = [];
const servers: TestServer[] = [];
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'AGENTEAM_DATA_DIR',
  'AGENTEAM_CONFIG_DIR',
  'AGENTEAM_HOME',
  'AGENTEAM_MANAGEMENT_PORT',
  'AGENTEAM_SESSION_ID',
  'AGENTEAM_QA_SANDBOX',
];

function saveEnv(): void {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
}

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agenteam-d4-admission-'));
  tempDirs.push(dir);
  return dir;
}

function useIsolatedDataDir(): string {
  const dir = makeDataDir();
  process.env.AGENTEAM_DATA_DIR = dir;
  delete process.env.AGENTEAM_CONFIG_DIR;
  delete process.env.AGENTEAM_HOME;
  delete process.env.AGENTEAM_QA_SANDBOX;
  return dir;
}

function seedEmployees(
  dir: string,
  employees: TestEmployee[],
  deletedSessionIds: string[] = [],
): string {
  const raw = JSON.stringify({
    version: 1,
    employees: employees.map((e) => ({
      id: e.id,
      teamAgentId: e.teamAgentId,
      name: e.name ?? e.id,
      activeSessionId: e.activeSessionId,
      archivedSessionIds: e.archivedSessionIds ?? [],
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:00:00.000Z',
    })),
    deletedEmployeeIds: [],
    deletedSessionIds,
  }, null, 2);
  writeFileSync(join(dir, 'employees.json'), raw, 'utf8');
  return raw;
}

function sessionRow(
  id: string,
  agentDir: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    agentDir,
    title: id,
    createdAt: '2026-12-17T00:00:00.000Z',
    lastActiveAt: '2026-12-17T00:00:00.000Z',
    ...extra,
  };
}

function seedSessions(dir: string, rows: Array<Record<string, unknown>>): string {
  const raw = JSON.stringify(rows, null, 2);
  writeFileSync(join(dir, 'sessions.json'), raw, 'utf8');
  return raw;
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => { raw += String(chunk); });
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw || '{}') as Record<string, unknown>);
      } catch {
        resolve({});
      }
    });
  });
}

async function startLoopback(
  handler: (body: Record<string, unknown>, res: ServerResponse) => void,
): Promise<TestServer> {
  const requests: Array<Record<string, unknown>> = [];
  const server: Server = createServer(async (req, res) => {
    const body = await readJsonBody(req);
    requests.push(body);
    handler(body, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const handle: TestServer = {
    port,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
  servers.push(handle);
  return handle;
}

function replyAck(res: ServerResponse, messageId: string): void {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    ok: true,
    outcome: { status: 'delivered', message_id: messageId },
  }));
}

function expectRequestEnvelope(
  request: Record<string, unknown> | undefined,
  expected: {
    messageId: string;
    toSessionId: string;
    sourceKind: 'internal-session' | 'external-cli';
    fromSessionId: string | null;
    text: string;
    replyBack: boolean;
    fromLabel?: string;
  },
): void {
  const message = request?.message as Record<string, unknown> | undefined;
  expect(message).toBeDefined();
  expect(message).toMatchObject({
    kind: 'request',
    messageId: expected.messageId,
    toSessionId: expected.toSessionId,
    sourceKind: expected.sourceKind,
    text: expected.text,
    replyBack: expected.replyBack,
  });
  if (expected.fromSessionId) {
    expect(message?.fromSessionId).toBe(expected.fromSessionId);
  } else {
    expect(message).not.toHaveProperty('fromSessionId');
  }
  if (expected.fromLabel) {
    expect(message?.fromLabel).toBe(expected.fromLabel);
  } else {
    expect(typeof message?.fromLabel).toBe('string');
    expect((message?.fromLabel as string).length).toBeGreaterThan(0);
  }
  const event = message?.sessionEvent as Record<string, unknown> | undefined;
  expect(event).toMatchObject({
    sourceKind: expected.sourceKind,
    sourceLabel: message?.fromLabel,
    targetSessionId: expected.toSessionId,
    payload: expected.text,
    sourceNotification: expected.replyBack ? 'auto' : 'none',
  });
  if (expected.fromSessionId) {
    expect(event?.sourceSessionId).toBe(expected.fromSessionId);
  } else {
    expect(event).not.toHaveProperty('sourceSessionId');
  }
}

function internalMeta(requestId: string, snippet = 'snippet-not-id'): InboxTurnMeta {
  return {
    fromSessionId: 'sA',
    fromLabel: 'A',
    replyBack: true,
    originalMessageId: requestId,
    originalSnippet: snippet,
  };
}

beforeEach(() => {
  saveEnv();
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close();
  }
  restoreEnv();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ISS-027-03 real handleAdminInbox admission with real stores', () => {
  it('rejects archived, raw-tombstoned, dual-active and metadata-conflicting targets without HTTP or writes', async () => {
    const dir = useIsolatedDataDir();
    const server = await startLoopback((body, res) => {
      const message = body.message as { messageId?: string } | undefined;
      replyAck(res, message?.messageId ?? 'unexpected');
    });
    process.env.AGENTEAM_MANAGEMENT_PORT = String(server.port);

    // Archived target with valid normal metadata (agentDir + employeeId, no agentId).
    let employeesBefore = seedEmployees(dir, [
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB-new', archivedSessionIds: ['sB-old'] },
    ]);
    let sessionsBefore = seedSessions(dir, [sessionRow('sB-old', '/workspace/b', { employeeId: 'emp-b' })]);
    let result = await handleAdminInbox('', {
      toSessionId: 'sB-old',
      prompt: 'work',
      replyBack: false,
      messageId: 'reject-archived',
    }, 'external-cli');
    expect(result.status).toBe(409);
    expect(result.response.error?.code).toBe('SESSION_ARCHIVED');
    expect(result.response.suggestedCommand).toContain('emp-b');
    expect(result.response.employeeId).toBe('emp-b');
    expect(server.requests).toHaveLength(0);
    expect(readInboxRequestRecord('reject-archived', { homeDir: dir })).toBeNull();
    expect(readFileSync(join(dir, 'employees.json'), 'utf8')).toBe(employeesBefore);
    expect(readFileSync(join(dir, 'sessions.json'), 'utf8')).toBe(sessionsBefore);

    // Raw tombstone remains authoritative even though roster + metadata still reference sB.
    employeesBefore = seedEmployees(dir, [
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
    ], ['sB']);
    sessionsBefore = seedSessions(dir, [sessionRow('sB', '/workspace/b', { employeeId: 'emp-b' })]);
    result = await handleAdminInbox('', {
      toSessionId: 'sB',
      prompt: 'work',
      replyBack: false,
      messageId: 'reject-tombstone',
    }, 'external-cli');
    expect(result.status).toBe(410);
    expect(result.response.error?.code).toBe('SESSION_DELETED');
    expect(server.requests).toHaveLength(0);
    expect(readInboxRequestRecord('reject-tombstone', { homeDir: dir })).toBeNull();
    expect(readFileSync(join(dir, 'employees.json'), 'utf8')).toBe(employeesBefore);
    expect(readFileSync(join(dir, 'sessions.json'), 'utf8')).toBe(sessionsBefore);

    // Dual active owners must reject instead of picking one.
    employeesBefore = seedEmployees(dir, [
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
      { id: 'emp-c', teamAgentId: 'team-1', activeSessionId: 'sB' },
    ]);
    sessionsBefore = seedSessions(dir, [sessionRow('sB', '/workspace/b', { employeeId: 'emp-b' })]);
    result = await handleAdminInbox('', {
      toSessionId: 'sB',
      prompt: 'work',
      replyBack: false,
      messageId: 'reject-dual',
    }, 'external-cli');
    expect(result.status).toBe(409);
    expect(result.response.error?.code).toBe('SESSION_OWNERSHIP_AMBIGUOUS');
    expect(server.requests).toHaveLength(0);
    expect(readInboxRequestRecord('reject-dual', { homeDir: dir })).toBeNull();
    expect(readFileSync(join(dir, 'employees.json'), 'utf8')).toBe(employeesBefore);
    expect(readFileSync(join(dir, 'sessions.json'), 'utf8')).toBe(sessionsBefore);

    // Explicit wrong/invalid metadata ID rejects without clearing or repairing it.
    for (const [index, extra] of [
      { employeeId: 'emp-other' },
      { employeeId: 'emp-b', agentId: 'team-other' },
      { employeeId: 42 },
    ].entries()) {
      employeesBefore = seedEmployees(dir, [
        { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
      ]);
      sessionsBefore = seedSessions(dir, [sessionRow('sB', '/workspace/b', extra)]);
      const id = `reject-metadata-${index}`;
      result = await handleAdminInbox('', {
        toSessionId: 'sB',
        prompt: 'work',
        replyBack: false,
        messageId: id,
      }, 'external-cli');
      expect(result.status, JSON.stringify(extra)).toBe(409);
      expect(result.response.error?.code, JSON.stringify(extra)).toBe('SESSION_OWNERSHIP_AMBIGUOUS');
      expect(readInboxRequestRecord(id, { homeDir: dir })).toBeNull();
      expect(readFileSync(join(dir, 'employees.json'), 'utf8')).toBe(employeesBefore);
      expect(readFileSync(join(dir, 'sessions.json'), 'utf8')).toBe(sessionsBefore);
    }
    expect(server.requests).toHaveLength(0);
  });

  it('allows cross-team sends while enforcing expectedOwnerEmployeeId', async () => {
    const dir = useIsolatedDataDir();
    const server = await startLoopback((body, res) => {
      const message = body.message as { messageId?: string } | undefined;
      replyAck(res, message?.messageId ?? 'unexpected');
    });
    process.env.AGENTEAM_MANAGEMENT_PORT = String(server.port);
    const employeesBefore = seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-a', activeSessionId: 'sA' },
      { id: 'emp-b', teamAgentId: 'team-b', activeSessionId: 'sB' },
      { id: 'emp-c', teamAgentId: 'team-b', activeSessionId: 'sC' },
    ]);
    const sessionsBefore = seedSessions(dir, [
      sessionRow('sA', '/workspace/a', { employeeId: 'emp-a' }),
      sessionRow('sB', '/workspace/b', { employeeId: 'emp-b' }),
      sessionRow('sC', '/workspace/c', { employeeId: 'emp-c' }),
    ]);

    // External/cli explicit expectedOwnerEmployeeId mismatch is denied.
    let result = await handleAdminInbox('', {
      toSessionId: 'sB',
      prompt: 'work',
      replyBack: false,
      messageId: 'expected-mismatch',
      expectedOwnerEmployeeId: 'emp-a',
    }, 'external-cli');
    expect(result.status).toBe(409);
    expect(result.response.error?.code).toBe('TARGET_PERMISSION_DENIED');
    expect(server.requests).toHaveLength(0);
    expect(readInboxRequestRecord('expected-mismatch', { homeDir: dir })).toBeNull();

    // Explicit expected owner matching the unique active owner is authorized.
    result = await handleAdminInbox('', {
      toSessionId: 'sB',
      prompt: 'work',
      replyBack: false,
      messageId: 'expected-match',
      expectedOwnerEmployeeId: 'emp-b',
    }, 'external-cli');
    expect(result.status).toBe(200);
    expect(result.response).toMatchObject({ delivered: true, messageId: 'expected-match' });
    expect(server.requests).toHaveLength(1);
    expectRequestEnvelope(server.requests[0], {
      messageId: 'expected-match',
      toSessionId: 'sB',
      sourceKind: 'external-cli',
      fromSessionId: null,
      text: 'work',
      replyBack: false,
      fromLabel: 'External CLI',
    });
    expect(readInboxRequestRecord('expected-match', { homeDir: dir })).toMatchObject({
      state: 'accepted_no_reply',
      targetOwner: { employeeId: 'emp-b', teamAgentId: 'team-b', activeSessionId: 'sB' },
    });
    expect(readFileSync(join(dir, 'employees.json'), 'utf8')).toBe(employeesBefore);
    expect(readFileSync(join(dir, 'sessions.json'), 'utf8')).toBe(sessionsBefore);

    // A stale employee binding still blocks an internal cross-team request.
    result = await handleAdminInbox('sA', {
      toSessionId: 'sB',
      prompt: 'work',
      replyBack: true,
      messageId: 'cross-team-mismatch',
      expectedOwnerEmployeeId: 'emp-c',
    }, 'internal-session');
    expect(result.status).toBe(409);
    expect(result.response.error?.code).toBe('TARGET_PERMISSION_DENIED');
    expect(server.requests).toHaveLength(1);
    expect(readInboxRequestRecord('cross-team-mismatch', { homeDir: dir })).toBeNull();

    // Legitimate cross-team user-level delivery from a standalone desktop
    // session (no employee ownership) remains authorized.
    seedSessions(dir, [
      sessionRow('sA', '/workspace/a', { employeeId: 'emp-a' }),
      sessionRow('sB', '/workspace/b', { employeeId: 'emp-b' }),
      sessionRow('sUser', '/workspace/user'),
    ]);
    result = await handleAdminInbox('sUser', {
      toSessionId: 'sB',
      prompt: 'work',
      replyBack: true,
      messageId: 'cross-team-standalone',
    }, 'internal-session');
    expect(result.status).toBe(200);
    expect(server.requests).toHaveLength(2);
    expectRequestEnvelope(server.requests[1], {
      messageId: 'cross-team-standalone',
      toSessionId: 'sB',
      sourceKind: 'internal-session',
      fromSessionId: 'sUser',
      text: 'work',
      replyBack: true,
    });
    expect(readInboxRequestRecord('cross-team-standalone', { homeDir: dir })).toMatchObject({
      state: 'awaiting_reply',
      targetOwner: { employeeId: 'emp-b', activeSessionId: 'sB' },
      callerOwner: null,
    });

    // Same-team internal caller remains authorized (with or without a
    // matching expectedOwner), while a wrong expected target is denied without
    // registering or dispatching anything.
    result = await handleAdminInbox('sC', {
      toSessionId: 'sB',
      prompt: 'work',
      replyBack: true,
      messageId: 'same-team-allowed',
      expectedOwnerEmployeeId: 'emp-b',
    }, 'internal-session');
    expect(result.status).toBe(200);
    expect(server.requests).toHaveLength(3);
    expectRequestEnvelope(server.requests[2], {
      messageId: 'same-team-allowed',
      toSessionId: 'sB',
      sourceKind: 'internal-session',
      fromSessionId: 'sC',
      text: 'work',
      replyBack: true,
    });
    expect(readInboxRequestRecord('same-team-allowed', { homeDir: dir })).toMatchObject({
      state: 'awaiting_reply',
      targetOwner: { employeeId: 'emp-b', activeSessionId: 'sB' },
      callerOwner: { employeeId: 'emp-c', activeSessionId: 'sC' },
    });

    result = await handleAdminInbox('sC', {
      toSessionId: 'sB',
      prompt: 'work',
      replyBack: true,
      messageId: 'same-team-wrong-target',
      expectedOwnerEmployeeId: 'emp-a',
    }, 'internal-session');
    expect(result.status).toBe(409);
    expect(result.response.error?.code).toBe('TARGET_PERMISSION_DENIED');
    expect(server.requests).toHaveLength(3);
    expect(readInboxRequestRecord('same-team-wrong-target', { homeDir: dir })).toBeNull();

    for (const expectedOwnerEmployeeId of [undefined, 'emp-b']) {
      const messageId = expectedOwnerEmployeeId ? 'cross-team-explicit' : 'cross-team-direct';
      const count = server.requests.length;
      result = await handleAdminInbox('sA', {
        toSessionId: 'sB', prompt: 'work', replyBack: true, messageId, expectedOwnerEmployeeId,
      }, 'internal-session');
      expect(result.status).toBe(200);
      expect(server.requests).toHaveLength(count + 1);
      expectRequestEnvelope(server.requests[count], {
        messageId, toSessionId: 'sB', sourceKind: 'internal-session', fromSessionId: 'sA', text: 'work', replyBack: true,
      });
      expect(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({
        state: 'awaiting_reply', callerOwner: { employeeId: 'emp-a' }, targetOwner: { employeeId: 'emp-b' },
      });
    }
  });

  it('rejects same messageId source, target, reply option and seat changes with 409 before dispatch', async () => {
    const dir = useIsolatedDataDir();
    const server = await startLoopback((body, res) => {
      const message = body.message as { messageId?: string } | undefined;
      replyAck(res, message?.messageId ?? 'unexpected');
    });
    process.env.AGENTEAM_MANAGEMENT_PORT = String(server.port);
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA' },
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
      { id: 'emp-c', teamAgentId: 'team-1', activeSessionId: 'sC' },
    ]);
    seedSessions(dir, [
      sessionRow('sA', '/workspace/a', { employeeId: 'emp-a' }),
      sessionRow('sB', '/workspace/b', { employeeId: 'emp-b' }),
      sessionRow('sC', '/workspace/c', { employeeId: 'emp-c' }),
    ]);

    const messageId = 'id-conflict-base';
    const initial = await handleAdminInbox('sA', {
      toSessionId: 'sB', prompt: 'work', replyBack: true, messageId,
    }, 'internal-session');
    expect(initial.status).toBe(200);
    expect(server.requests).toHaveLength(1);
    expectRequestEnvelope(server.requests[0], {
      messageId,
      toSessionId: 'sB',
      sourceKind: 'internal-session',
      fromSessionId: 'sA',
      text: 'work',
      replyBack: true,
    });
    const recordFile = join(dir, 'inbox-requests', `${messageId}.json`);
    const before = readFileSync(recordFile, 'utf8');

    const expectConflict = async (
      name: string,
      callerSessionId: string,
      body: Record<string, unknown>,
      sourceKind: 'internal-session' | 'external-cli',
    ) => {
      const result = await handleAdminInbox(callerSessionId, body as never, sourceKind);
      expect(result.status, name).toBe(409);
      expect(result.response.error?.code, name).toBe('MESSAGE_ID_CONFLICT');
      expect(server.requests, name).toHaveLength(1);
      expect(readFileSync(recordFile, 'utf8'), name).toBe(before);
    };

    // Changed source session.
    await expectConflict('source', 'sC', {
      toSessionId: 'sB', prompt: 'work', replyBack: true, messageId,
    }, 'internal-session');
    // Changed source kind (external aliases replyBack to false too).
    await expectConflict('source-kind', '', {
      toSessionId: 'sB', prompt: 'work', replyBack: false, messageId,
    }, 'external-cli');
    // Changed target session.
    await expectConflict('target', 'sA', {
      toSessionId: 'sC', prompt: 'work', replyBack: true, messageId,
    }, 'internal-session');
    // Changed reply option.
    await expectConflict('replyBack', 'sA', {
      toSessionId: 'sB', prompt: 'work', replyBack: false, messageId,
    }, 'internal-session');

    // Changed target owner seat while reusing the same session id.
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA' },
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB-new', archivedSessionIds: ['sB'] },
      { id: 'emp-c', teamAgentId: 'team-1', activeSessionId: 'sB' },
    ]);
    await expectConflict('target-owner', 'sA', {
      toSessionId: 'sB', prompt: 'work', replyBack: true, messageId,
    }, 'internal-session');

    // Restore target owner and change caller seat (source session archived).
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA-new', archivedSessionIds: ['sA'] },
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
      { id: 'emp-c', teamAgentId: 'team-1', activeSessionId: 'sC' },
    ]);
    await expectConflict('caller-owner', 'sA', {
      toSessionId: 'sB', prompt: 'work', replyBack: true, messageId,
    }, 'internal-session');

    // Restore owner and confirm the record was never overwritten by any of the
    // rejected conflict attempts.
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA' },
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
      { id: 'emp-c', teamAgentId: 'team-1', activeSessionId: 'sC' },
    ]);
    expect(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({
      state: 'awaiting_reply',
      targetOwner: { employeeId: 'emp-b', activeSessionId: 'sB' },
      callerOwner: { employeeId: 'emp-a', activeSessionId: 'sA' },
    });
  });

  it('replays identical requests without a second dispatch, wake or duplicate settlement', async () => {
    const dir = useIsolatedDataDir();
    const rejectId = 'replay-rejected';
    const server = await startLoopback((body, res) => {
      const message = body.message as { kind?: string; messageId?: string } | undefined;
      if (message?.kind === 'reply') {
        replyAck(res, message.messageId ?? 'reply');
        return;
      }
      if (message?.messageId === rejectId) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          outcome: { status: 'rejected', reason: 'TARGET_PERMISSION_DENIED' },
        }));
        return;
      }
      replyAck(res, message?.messageId ?? 'request');
    });
    process.env.AGENTEAM_MANAGEMENT_PORT = String(server.port);
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA' },
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
    ]);
    seedSessions(dir, [
      sessionRow('sA', '/workspace/a', { employeeId: 'emp-a' }),
      sessionRow('sB', '/workspace/b', { employeeId: 'emp-b' }),
    ]);

    const messageId = 'replay-live';
    const payload = {
      toSessionId: 'sB', prompt: 'do work', replyBack: true, messageId,
    };
    const first = await handleAdminInbox('sA', payload, 'internal-session');
    expect(first.status).toBe(200);
    expect(first.response).toMatchObject({ delivered: true, messageId });
    expect(server.requests).toHaveLength(1);
    expectRequestEnvelope(server.requests[0], {
      messageId,
      toSessionId: 'sB',
      sourceKind: 'internal-session',
      fromSessionId: 'sA',
      text: 'do work',
      replyBack: true,
    });
    const recordFile = join(dir, 'inbox-requests', `${messageId}.json`);
    const afterFirst = readFileSync(recordFile, 'utf8');

    // Live identical replay: no second HTTP/wake/registry mutation.
    const liveReplay = await handleAdminInbox('sA', payload, 'internal-session');
    expect(liveReplay.status).toBe(200);
    expect(liveReplay.response).toMatchObject({ delivered: true, messageId, replyBack: true });
    expect(server.requests).toHaveLength(1);
    expect(readFileSync(recordFile, 'utf8')).toBe(afterFirst);

    // Settle the reply, then replay the identical request after terminal state.
    persistInboxTurnMeta(internalMeta(messageId), 'sB');
    expect(await deliverInboxReply('sB', internalMeta(messageId), { text: 'done' })).toBe(true);
    expect(server.requests).toHaveLength(2);
    const afterReply = readFileSync(recordFile, 'utf8');
    expect(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({ state: 'replied' });

    const terminalReplay = await handleAdminInbox('sA', payload, 'internal-session');
    expect(terminalReplay.status).toBe(200);
    expect(terminalReplay.response).toMatchObject({ delivered: true, messageId, replyBack: true });
    expect(server.requests).toHaveLength(2);
    expect(readFileSync(recordFile, 'utf8')).toBe(afterReply);
    expect(readInboxRequestRecord(messageId, { homeDir: dir })?.events.some(
      (event) => event.state.startsWith('duplicate_settlement'),
    )).toBe(false);

    // Same ID with changed fields after terminal settlement is still a 409
    // conflict: no overwrite, no new dispatch and no settlement mutation.
    const terminalConflict = await handleAdminInbox('sA', {
      ...payload, replyBack: false,
    }, 'internal-session');
    expect(terminalConflict.status).toBe(409);
    expect(terminalConflict.response.error?.code).toBe('MESSAGE_ID_CONFLICT');
    expect(server.requests).toHaveLength(2);
    expect(readFileSync(recordFile, 'utf8')).toBe(afterReply);

    // Identical replay of a terminal rejection preserves the original outcome
    // and performs no second dispatch or writes.
    const rejectPayload = {
      toSessionId: 'sB', prompt: 'reject me', replyBack: true, messageId: rejectId,
    };
    const rejected = await handleAdminInbox('sA', rejectPayload, 'internal-session');
    expect(rejected.status).toBe(409);
    expect(rejected.response.error?.code).toBe('rejected');
    expect(server.requests).toHaveLength(3);
    expectRequestEnvelope(server.requests[2], {
      messageId: rejectId,
      toSessionId: 'sB',
      sourceKind: 'internal-session',
      fromSessionId: 'sA',
      text: 'reject me',
      replyBack: true,
    });
    const rejectFile = join(dir, 'inbox-requests', `${rejectId}.json`);
    const afterReject = readFileSync(rejectFile, 'utf8');
    const rejectReplay = await handleAdminInbox('sA', rejectPayload, 'internal-session');
    expect(rejectReplay.status).toBe(409);
    expect(rejectReplay.response.error?.code).toBe('rejected');
    expect(server.requests).toHaveLength(3);
    expect(readFileSync(rejectFile, 'utf8')).toBe(afterReject);

    // Concurrent identical requests: exactly one real dispatch; the duplicate
    // observes the in-flight registration as unconfirmed without retrying.
    const concurrentPayload = {
      toSessionId: 'sB', prompt: 'concurrent', replyBack: true, messageId: 'replay-concurrent',
    };
    const [firstConcurrent, secondConcurrent] = await Promise.all([
      handleAdminInbox('sA', concurrentPayload, 'internal-session'),
      handleAdminInbox('sA', concurrentPayload, 'internal-session'),
    ]);
    expect(server.requests).toHaveLength(4);
    expectRequestEnvelope(server.requests[3], {
      messageId: 'replay-concurrent',
      toSessionId: 'sB',
      sourceKind: 'internal-session',
      fromSessionId: 'sA',
      text: 'concurrent',
      replyBack: true,
    });
    expect([firstConcurrent.status, secondConcurrent.status].sort()).toEqual([200, 502]);
    const inFlight = firstConcurrent.status === 502 ? firstConcurrent : secondConcurrent;
    expect(inFlight.response).toMatchObject({
      delivered: false,
      unconfirmed: true,
      messageId: 'replay-concurrent',
    });
    expect(readInboxRequestRecord('replay-concurrent', { homeDir: dir })).toMatchObject({
      state: 'awaiting_reply',
    });
  });

  it('returns reset-lease busy as explicit retryable without auto-retry or dispatch', async () => {
    const dir = useIsolatedDataDir();
    const server = await startLoopback((body, res) => {
      const message = body.message as { messageId?: string } | undefined;
      replyAck(res, message?.messageId ?? 'request');
    });
    process.env.AGENTEAM_MANAGEMENT_PORT = String(server.port);
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA' },
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
    ]);
    seedSessions(dir, [
      sessionRow('sA', '/workspace/a', { employeeId: 'emp-a' }),
      sessionRow('sB', '/workspace/b', { employeeId: 'emp-b' }),
    ]);
    const gate = await acquireEmployeeResetLease('emp-b', {
      homeDir: dir,
      leaseMs: 5000,
      heartbeatMs: 1000,
      lockTimeoutMs: 800,
    });
    expect(gate).toMatchObject({ ok: true, previousSessionId: 'sB' });
    if (!gate.ok) return;
    const payload = {
      toSessionId: 'sB', prompt: 'while resetting', replyBack: true, messageId: 'm-lock-busy',
    };
    try {
      const busy = await handleAdminInbox('sA', payload, 'internal-session');
      expect(busy.status).toBe(409);
      expect(busy.response.error?.code).toBe('EMPLOYEE_RESET_IN_PROGRESS');
      expect(server.requests).toHaveLength(0);
      expect(readInboxRequestRecord('m-lock-busy', { homeDir: dir })).toBeNull();
    } finally {
      await gate.lease.release();
    }
    // Caller retries explicitly after release; the handler itself never retries.
    const retried = await handleAdminInbox('sA', payload, 'internal-session');
    expect(retried.status).toBe(200);
    expect(server.requests).toHaveLength(1);
    expectRequestEnvelope(server.requests[0], {
      messageId: 'm-lock-busy',
      toSessionId: 'sB',
      sourceKind: 'internal-session',
      fromSessionId: 'sA',
      text: 'while resetting',
      replyBack: true,
    });
    expect(readInboxRequestRecord('m-lock-busy', { homeDir: dir })).toMatchObject({
      state: 'awaiting_reply',
    });
  });

  it('records per-request accepted/no-reply/unconfirmed outcomes and blocks reset only on pending ones', async () => {
    const dir = useIsolatedDataDir();
    const server = await startLoopback((body, res) => {
      const message = body.message as { messageId?: string } | undefined;
      const id = message?.messageId ?? '';
      if (id === 'm-unconf-true') {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('upstream failed');
        return;
      }
      if (id === 'm-unconf-false') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('not-json');
        return;
      }
      replyAck(res, id);
    });
    process.env.AGENTEAM_MANAGEMENT_PORT = String(server.port);
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA' },
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
    ]);
    seedSessions(dir, [
      sessionRow('sA', '/workspace/a', { employeeId: 'emp-a' }),
      sessionRow('sB', '/workspace/b', { employeeId: 'emp-b' }),
    ]);

    const accept = await handleAdminInbox('sA', {
      toSessionId: 'sB', prompt: 'accept', replyBack: true, messageId: 'm-accept',
    }, 'internal-session');
    expect(accept.status).toBe(200);
    expect(accept.response.delivered).toBe(true);

    const noreply = await handleAdminInbox('sA', {
      toSessionId: 'sB', prompt: 'no reply', replyBack: false, messageId: 'm-noreply',
    }, 'internal-session');
    expect(noreply.status).toBe(200);
    expect(noreply.response.delivered).toBe(true);

    const unconfTrue = await handleAdminInbox('sA', {
      toSessionId: 'sB', prompt: 'unconfirmed waiting', replyBack: true, messageId: 'm-unconf-true',
    }, 'internal-session');
    expect(unconfTrue.status).toBe(502);
    expect(unconfTrue.response.unconfirmed).toBe(true);

    const unconfFalse = await handleAdminInbox('sA', {
      toSessionId: 'sB', prompt: 'unconfirmed no reply', replyBack: false, messageId: 'm-unconf-false',
    }, 'internal-session');
    expect(unconfFalse.status).toBe(502);
    expect(unconfFalse.response.unconfirmed).toBe(true);

    expect(server.requests).toHaveLength(4);
    expectRequestEnvelope(server.requests[0], {
      messageId: 'm-accept',
      toSessionId: 'sB',
      sourceKind: 'internal-session',
      fromSessionId: 'sA',
      text: 'accept',
      replyBack: true,
    });
    expectRequestEnvelope(server.requests[1], {
      messageId: 'm-noreply',
      toSessionId: 'sB',
      sourceKind: 'internal-session',
      fromSessionId: 'sA',
      text: 'no reply',
      replyBack: false,
    });
    expectRequestEnvelope(server.requests[2], {
      messageId: 'm-unconf-true',
      toSessionId: 'sB',
      sourceKind: 'internal-session',
      fromSessionId: 'sA',
      text: 'unconfirmed waiting',
      replyBack: true,
    });
    expectRequestEnvelope(server.requests[3], {
      messageId: 'm-unconf-false',
      toSessionId: 'sB',
      sourceKind: 'internal-session',
      fromSessionId: 'sA',
      text: 'unconfirmed no reply',
      replyBack: false,
    });
    const records = new Map(
      listInboxRequestRecords({ homeDir: dir }).map((record) => [record.messageId, record]),
    );
    expect(records.get('m-accept')).toMatchObject({
      state: 'awaiting_reply',
      targetOwner: { employeeId: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
      callerOwner: { employeeId: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA' },
    });
    expect(records.get('m-noreply')).toMatchObject({ state: 'accepted_no_reply' });
    expect(records.get('m-unconf-true')).toMatchObject({ state: 'awaiting_reply' });
    expect(records.get('m-unconf-false')).toMatchObject({ state: 'pending_dispatch' });

    // Reset gate sees durable registry pending inbound requests only.
    const blocked = await acquireEmployeeResetLease('emp-b', { homeDir: dir });
    expect(blocked).toMatchObject({ ok: false, code: 'INBOX_IN_FLIGHT' });
    if (!blocked.ok) {
      const pendingIds = (blocked.pendingRequests ?? []).map((item) => item.messageId).sort();
      expect(pendingIds).toEqual(['m-accept', 'm-unconf-false', 'm-unconf-true']);
    }

    markInboxRequestSettled('m-accept', 'replied', { homeDir: dir });
    markInboxRequestSettled('m-unconf-true', 'late_dropped', { homeDir: dir, reason: 'reset_timeout' });
    markInboxRequestSettled('m-unconf-false', 'replied', { homeDir: dir });
    const lease = await acquireEmployeeResetLease('emp-b', { homeDir: dir });
    expect(lease).toMatchObject({ ok: true, previousSessionId: 'sB' });
    if (lease.ok) await lease.lease.release();
  });
});

describe('ISS-027-03 real deliverInboxReply late/live/transient paths', () => {
  async function setupRegisteredReply(
    dir: string,
    replyBehavior: (res: ServerResponse, message: Record<string, unknown>) => void,
    targetTeam = 'team-1',
  ): Promise<{
    server: TestServer;
    replyCalls: () => number;
    replyBodies: Array<Record<string, unknown>>;
  }> {
    let replyCount = 0;
    const replyBodies: Array<Record<string, unknown>> = [];
    const server = await startLoopback((body, res) => {
      const message = body.message as Record<string, unknown> | undefined;
      const kind = message?.kind;
      if (kind === 'reply') {
        replyCount += 1;
        replyBodies.push(body);
        replyBehavior(res, body);
        return;
      }
      replyAck(res, String(message?.messageId ?? 'request'));
    });
    process.env.AGENTEAM_MANAGEMENT_PORT = String(server.port);
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA' },
      { id: 'emp-b', teamAgentId: targetTeam, activeSessionId: 'sB' },
    ]);
    seedSessions(dir, [
      sessionRow('sA', '/workspace/a', { employeeId: 'emp-a' }),
      sessionRow('sB', '/workspace/b', { employeeId: 'emp-b' }),
    ]);
    const registered = await handleAdminInbox('sA', {
      toSessionId: 'sB',
      prompt: 'do work',
      replyBack: true,
      messageId: 'req-1',
    }, 'internal-session');
    expect(registered.status).toBe(200);
    expect(server.requests).toHaveLength(1);
    expectRequestEnvelope(server.requests[0], {
      messageId: 'req-1',
      toSessionId: 'sB',
      sourceKind: 'internal-session',
      fromSessionId: 'sA',
      text: 'do work',
      replyBack: true,
    });
    persistInboxTurnMeta(internalMeta('req-1'), 'sB');
    expect(loadPersistedInboxTurnMetas('sB').map((m) => m.originalMessageId)).toEqual(['req-1']);
    return {
      server,
      replyCalls: () => replyCount,
      replyBodies,
    };
  }

  it('drops late replies with zero HTTP when source is archived, owner changed, target archived, or metadata conflicts', async () => {
    const dir = useIsolatedDataDir();
    const { replyCalls, server } = await setupRegisteredReply(dir, (res) => {
      // Should never run in this test; fail fast instead of hanging.
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('unexpected reply');
    });
    clearPersistedInboxTurnMetas('sB');

    const cases: Array<{
      name: string;
      mutate: () => void;
      reason: string;
    }> = [
      {
        name: 'source archived',
        reason: 'SOURCE_SESSION_ARCHIVED',
        mutate: () => {
          seedEmployees(dir, [
            { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA' },
            { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB-new', archivedSessionIds: ['sB'] },
          ]);
        },
      },
      {
        name: 'target archived',
        reason: 'SESSION_ARCHIVED',
        mutate: () => {
          seedEmployees(dir, [
            { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA-new', archivedSessionIds: ['sA'] },
            { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
          ]);
        },
      },
      {
        name: 'target owner changed',
        reason: 'SESSION_OWNERSHIP_CHANGED',
        mutate: () => {
          seedEmployees(dir, [
            { id: 'emp-c', teamAgentId: 'team-1', activeSessionId: 'sA' },
            { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
          ]);
          seedSessions(dir, [
            sessionRow('sA', '/workspace/a', { employeeId: 'emp-c' }),
            sessionRow('sB', '/workspace/b', { employeeId: 'emp-b' }),
          ]);
        },
      },
      {
        name: 'target metadata conflict',
        reason: 'SESSION_OWNERSHIP_AMBIGUOUS',
        mutate: () => {
          seedSessions(dir, [
            sessionRow('sA', '/workspace/a', { employeeId: 'emp-a', agentId: 'team-other' }),
            sessionRow('sB', '/workspace/b', { employeeId: 'emp-b' }),
          ]);
        },
      },
      {
        name: 'source metadata conflict',
        reason: 'SESSION_OWNERSHIP_AMBIGUOUS',
        mutate: () => {
          seedSessions(dir, [
            sessionRow('sA', '/workspace/a', { employeeId: 'emp-a' }),
            sessionRow('sB', '/workspace/b', { employeeId: 'emp-old' }),
          ]);
        },
      },
    ];

    for (const item of cases) {
      // Restore clean baseline for each case using the same request id would be
      // terminal already, so register a fresh request per case.
      const messageId = `req-${item.name.replace(/\s+/g, '-')}`;
      seedEmployees(dir, [
        { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA' },
        { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
      ]);
      seedSessions(dir, [
        sessionRow('sA', '/workspace/a', { employeeId: 'emp-a' }),
        sessionRow('sB', '/workspace/b', { employeeId: 'emp-b' }),
      ]);
      const registered = await handleAdminInbox('sA', {
        toSessionId: 'sB', prompt: 'work', replyBack: true, messageId,
      }, 'internal-session');
      expect(registered.status, item.name).toBe(200);
      expectRequestEnvelope(server.requests[server.requests.length - 1], {
        messageId,
        toSessionId: 'sB',
        sourceKind: 'internal-session',
        fromSessionId: 'sA',
        text: 'work',
        replyBack: true,
      });
      const meta = internalMeta(messageId);
      persistInboxTurnMeta(meta, 'sB');
      item.mutate();
      const delivered = await deliverInboxReply('sB', meta, { text: 'late result' });
      expect(delivered, item.name).toBe(false);
      expect(replyCalls(), item.name).toBe(0);
      expect(readInboxRequestRecord(messageId, { homeDir: dir }), item.name).toMatchObject({
        state: 'late_dropped',
        reason: item.reason,
      });
      expect(loadPersistedInboxTurnMetas('sB'), item.name).toEqual([]);
    }
    expect(server.requests).toHaveLength(cases.length + 1);
    expect(replyCalls()).toBe(0);
  });

  it.each(['team-1', 'team-2'])('delivers a live reply from %s with snippet and request id', async (team) => {
    const dir = useIsolatedDataDir();
    const { replyCalls, replyBodies } = await setupRegisteredReply(dir, (res, body) => {
      const message = body.message as { messageId?: string };
      replyAck(res, message.messageId ?? 'reply');
    }, team);
    const delivered = await deliverInboxReply('sB', internalMeta('req-1', 'snippet-not-id'), {
      text: 'real result',
    });
    expect(delivered).toBe(true);
    expect(replyCalls()).toBe(1);
    const message = replyBodies[0].message as {
      kind: string;
      fromSessionId: string;
      toSessionId: string;
      inReplyTo: string;
      sessionEvent: { requestEventId: string; requestEventIds: string[] };
    };
    expect(message).toMatchObject({
      kind: 'reply',
      fromSessionId: 'sB',
      toSessionId: 'sA',
      inReplyTo: 'snippet-not-id',
    });
    expect(message.sessionEvent.requestEventId).toBe('req-1');
    expect(message.sessionEvent.requestEventIds).toEqual(['req-1']);
    expect(readInboxRequestRecord('req-1', { homeDir: dir })).toMatchObject({ state: 'replied' });
    expect(loadPersistedInboxTurnMetas('sB')).toEqual([]);

    // Crash-replay after terminal settlement: persist the same meta again and
    // verify no duplicate HTTP is sent; terminal state is preserved with trace.
    persistInboxTurnMeta(internalMeta('req-1', 'snippet-not-id'), 'sB');
    const replayed = await deliverInboxReply('sB', internalMeta('req-1', 'snippet-not-id'), {
      text: 'real result',
    });
    expect(replayed).toBe(false);
    expect(replyCalls()).toBe(1);
    expect(loadPersistedInboxTurnMetas('sB')).toEqual([]);
    const record = readInboxRequestRecord('req-1', { homeDir: dir });
    expect(record).toMatchObject({ state: 'replied' });
    expect(record?.events.some((e) => e.state === 'duplicate_settlement:replied')).toBe(true);
  });

  it('keeps registry pending and turn meta on transient rejected, and settles only terminal guard rejection', async () => {
    const dir = useIsolatedDataDir();
    let mode: 'busy' | 'delivered' | 'guard' = 'busy';
    const { replyCalls, server } = await setupRegisteredReply(dir, (res, body) => {
      const message = body.message as { messageId?: string };
      if (mode === 'busy') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          outcome: { status: 'rejected', reason: 'runtime busy' },
        }));
        return;
      }
      if (mode === 'guard') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          outcome: { status: 'rejected', reason: 'SOURCE_SESSION_ARCHIVED' },
        }));
        return;
      }
      replyAck(res, message.messageId ?? 'reply');
    });

    // Transient rejection: retryable, must not settle late_dropped or drop meta.
    let delivered = await deliverInboxReply('sB', internalMeta('req-1'), { text: 'result' });
    expect(delivered).toBe(false);
    expect(replyCalls()).toBe(1);
    expect(readInboxRequestRecord('req-1', { homeDir: dir })).toMatchObject({
      state: 'awaiting_reply',
    });
    expect(loadPersistedInboxTurnMetas('sB').map((m) => m.originalMessageId)).toEqual(['req-1']);

    // Retry succeeds on the same still-awaiting request.
    mode = 'delivered';
    delivered = await deliverInboxReply('sB', internalMeta('req-1'), { text: 'result' });
    expect(delivered).toBe(true);
    expect(replyCalls()).toBe(2);
    expect(readInboxRequestRecord('req-1', { homeDir: dir })).toMatchObject({ state: 'replied' });
    expect(loadPersistedInboxTurnMetas('sB')).toEqual([]);

    // Terminal guard rejection settles late_dropped and clears persisted meta.
    const guardId = 'req-guard';
    const registered = await handleAdminInbox('sA', {
      toSessionId: 'sB', prompt: 'work', replyBack: true, messageId: guardId,
    }, 'internal-session');
    expect(registered.status).toBe(200);
    expectRequestEnvelope(server.requests[server.requests.length - 1], {
      messageId: guardId,
      toSessionId: 'sB',
      sourceKind: 'internal-session',
      fromSessionId: 'sA',
      text: 'work',
      replyBack: true,
    });
    persistInboxTurnMeta(internalMeta(guardId), 'sB');
    mode = 'guard';
    delivered = await deliverInboxReply('sB', internalMeta(guardId), { text: 'result' });
    expect(delivered).toBe(false);
    expect(replyCalls()).toBe(3);
    expect(readInboxRequestRecord(guardId, { homeDir: dir })).toMatchObject({
      state: 'late_dropped',
      reason: 'SOURCE_SESSION_ARCHIVED',
    });
    expect(loadPersistedInboxTurnMetas('sB')).toEqual([]);
  });

  it('tracks same-turn r1/r2/r3 with out-of-order replies and blocks reset until last settles', async () => {
    const dir = useIsolatedDataDir();
    const { replyCalls, server } = await setupRegisteredReply(dir, (res, body) => {
      const message = body.message as { messageId?: string };
      replyAck(res, message.messageId ?? 'reply');
    });
    // Register r2/r3 outside setupRegisteredReply's req-1, then persist all metas.
    for (const id of ['req-2', 'req-3']) {
      const result = await handleAdminInbox('sA', {
        toSessionId: 'sB', prompt: `work ${id}`, replyBack: true, messageId: id,
      }, 'internal-session');
      expect(result.status).toBe(200);
      expectRequestEnvelope(server.requests[server.requests.length - 1], {
        messageId: id,
        toSessionId: 'sB',
        sourceKind: 'internal-session',
        fromSessionId: 'sA',
        text: `work ${id}`,
        replyBack: true,
      });
      persistInboxTurnMeta(internalMeta(id), 'sB');
    }
    expect(server.requests).toHaveLength(3);

    const blocked = await acquireEmployeeResetLease('emp-b', { homeDir: dir });
    expect(blocked).toMatchObject({ ok: false, code: 'INBOX_IN_FLIGHT' });
    if (!blocked.ok) {
      expect((blocked.pendingRequests ?? []).map((r) => r.messageId).sort())
        .toEqual(['req-1', 'req-2', 'req-3']);
    }

    // Reverse/partial settlement: r3 then r2, leaving r1 pending.
    expect(await deliverInboxReply('sB', internalMeta('req-3'), { text: 'r3' })).toBe(true);
    expect(await deliverInboxReply('sB', internalMeta('req-2'), { text: 'r2' })).toBe(true);
    const stillBlocked = await acquireEmployeeResetLease('emp-b', { homeDir: dir });
    expect(stillBlocked).toMatchObject({ ok: false, code: 'INBOX_IN_FLIGHT' });
    if (!stillBlocked.ok) {
      expect((stillBlocked.pendingRequests ?? []).map((r) => r.messageId)).toEqual(['req-1']);
    }

    expect(await deliverInboxReply('sB', internalMeta('req-1'), { text: 'r1' })).toBe(true);
    expect(replyCalls()).toBe(3);
    const lease = await acquireEmployeeResetLease('emp-b', { homeDir: dir });
    expect(lease).toMatchObject({ ok: true });
    if (lease.ok) await lease.lease.release();
    expect(loadPersistedInboxTurnMetas('sB')).toEqual([]);
  });
});
