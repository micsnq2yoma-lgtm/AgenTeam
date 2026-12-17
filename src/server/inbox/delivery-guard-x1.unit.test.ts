import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireEmployeeResetLease,
  checkReplyDelivery,
  listInboxRequestRecords,
  markInboxRequestDispatched,
  registerInboxRequest,
  resolveSessionOwnership,
} from './delivery-guard';

const tempDirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agenteam-d4-x1-'));
  tempDirs.push(dir);
  return dir;
}

interface TestEmployee {
  id: string;
  teamAgentId: string;
  name?: string;
  activeSessionId: string;
  archivedSessionIds?: string[];
}

function seedEmployees(
  dir: string,
  employees: TestEmployee[],
  deleted: { sessionIds?: string[]; employeeIds?: string[] } = {},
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
    deletedEmployeeIds: deleted.employeeIds ?? [],
    deletedSessionIds: deleted.sessionIds ?? [],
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

function externalRequest(messageId: string, toSessionId: string) {
  return {
    messageId,
    fromSessionId: null,
    toSessionId,
    sourceKind: 'external-cli' as const,
    replyBack: true,
    caller: { kind: 'external-cli' as const },
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ISS-027-03 X1 persisted SessionMetadata ownership checks', () => {
  it('allows real metadata with agentDir + employeeId and no agentId, without rewriting raw stores', () => {
    const dir = makeDir();
    const employeesBefore = seedEmployees(dir, [
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
    ]);
    // Normal persisted SessionMetadata in this codebase has no agentId field.
    const sessionsBefore = seedSessions(dir, [
      sessionRow('sB', '/workspace/shared', { employeeId: 'emp-b' }),
    ]);

    const ownership = resolveSessionOwnership('sB', { homeDir: dir });
    expect(ownership).toMatchObject({
      status: 'active',
      authorized: true,
      deleted: false,
      activeOwners: [{ employeeId: 'emp-b', activeSessionId: 'sB' }],
    });
    expect(ownership.metadataConflict).toBeUndefined();

    const registered = registerInboxRequest(externalRequest('x1-normal', 'sB'), { homeDir: dir });
    expect(registered).toMatchObject({ ok: true });
    expect(registered.ok && registered.record.targetOwner).toEqual({
      employeeId: 'emp-b',
      teamAgentId: 'team-1',
      activeSessionId: 'sB',
    });

    // Read-only guard: no tombstone/roster/metadata repairs.
    expect(readFileSync(join(dir, 'employees.json'), 'utf8')).toBe(employeesBefore);
    expect(readFileSync(join(dir, 'sessions.json'), 'utf8')).toBe(sessionsBefore);
  });

  it('rejects explicit wrong or invalid ID fields while keeping missing fields neutral', () => {
    const cases: Array<{ name: string; extra: Record<string, unknown> }> = [
      { name: 'wrong employeeId', extra: { employeeId: 'emp-other' } },
      { name: 'wrong agentId', extra: { employeeId: 'emp-b', agentId: 'team-other' } },
      { name: 'empty employeeId', extra: { employeeId: '' } },
      { name: 'numeric employeeId', extra: { employeeId: 123 } },
      { name: 'null employeeId', extra: { employeeId: null } },
      { name: 'empty agentId', extra: { employeeId: 'emp-b', agentId: '' } },
      { name: 'object agentId', extra: { employeeId: 'emp-b', agentId: { id: 'team-1' } } },
    ];
    for (const [index, item] of cases.entries()) {
      const dir = makeDir();
      seedEmployees(dir, [{ id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' }]);
      const sessionsBefore = seedSessions(dir, [
        sessionRow('sB', '/workspace/shared', item.extra),
      ]);
      const ownership = resolveSessionOwnership('sB', { homeDir: dir });
      expect(ownership, item.name).toMatchObject({
        status: 'unknown',
        authorized: false,
        metadataConflict: true,
      });
      const result = registerInboxRequest(externalRequest(`x1-bad-${index}`, 'sB'), { homeDir: dir });
      expect(result, item.name).toMatchObject({
        ok: false,
        code: 'SESSION_OWNERSHIP_AMBIGUOUS',
      });
      expect(listInboxRequestRecords({ homeDir: dir }), item.name).toEqual([]);
      expect(readFileSync(join(dir, 'sessions.json'), 'utf8'), item.name).toBe(sessionsBefore);
    }
  });

  it('rejects when any duplicate session row explicitly conflicts', () => {
    const dir = makeDir();
    seedEmployees(dir, [{ id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' }]);
    seedSessions(dir, [
      sessionRow('sB', '/workspace/shared', { employeeId: 'emp-b' }),
      sessionRow('sB', '/workspace/shared', { employeeId: 'emp-old' }),
    ]);
    expect(registerInboxRequest(externalRequest('x1-dup', 'sB'), { homeDir: dir })).toMatchObject({
      ok: false,
      code: 'SESSION_OWNERSHIP_AMBIGUOUS',
    });
  });

  it('does not infer ownership from agentDir: same-path multi-project and rebuilt directory stay path-neutral', () => {
    const dir = makeDir();
    seedEmployees(dir, [
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
      { id: 'emp-c', teamAgentId: 'team-2', activeSessionId: 'sC' },
    ]);
    // Same path shared by a different project/team; each row carries its own employeeId.
    seedSessions(dir, [
      sessionRow('sB', '/workspace/shared', { employeeId: 'emp-b' }),
      sessionRow('sC', '/workspace/shared', { employeeId: 'emp-c' }),
    ]);
    expect(registerInboxRequest(externalRequest('x1-same-path', 'sB'), { homeDir: dir })).toMatchObject({
      ok: true,
    });

    // Rebuilt directory changes the path but explicit IDs still match the unique active owner.
    const rebuilt = makeDir();
    seedEmployees(rebuilt, [{ id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' }]);
    const sessionsBefore = seedSessions(rebuilt, [
      sessionRow('sB', '/workspace/rebuilt-name', { employeeId: 'emp-b' }),
    ]);
    expect(registerInboxRequest(externalRequest('x1-rebuilt', 'sB'), { homeDir: rebuilt })).toMatchObject({
      ok: true,
    });
    expect(readFileSync(join(rebuilt, 'sessions.json'), 'utf8')).toBe(sessionsBefore);

    // Explicit ID conflict is rejected regardless of path equality.
    const conflict = makeDir();
    seedEmployees(conflict, [{ id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' }]);
    seedSessions(conflict, [
      sessionRow('sB', '/workspace/rebuilt-name', { employeeId: 'emp-old' }),
    ]);
    expect(registerInboxRequest(externalRequest('x1-rebuilt-conflict', 'sB'), { homeDir: conflict }))
      .toMatchObject({ ok: false, code: 'SESSION_OWNERSHIP_AMBIGUOUS' });
  });

  it('keeps raw deletedSessionIds above any visibility/projection data and never clears markers', () => {
    const dir = makeDir();
    // Simulates a #339-style visible roster rescue: employee still references sB
    // and valid metadata exists, yet the raw tombstone remains.
    const employeesBefore = seedEmployees(
      dir,
      [{ id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' }],
      { sessionIds: ['sB'] },
    );
    const sessionsBefore = seedSessions(dir, [
      sessionRow('sB', '/workspace/shared', { employeeId: 'emp-b' }),
    ]);

    const ownership = resolveSessionOwnership('sB', { homeDir: dir });
    expect(ownership).toMatchObject({
      deleted: true,
      authorized: false,
      status: 'unknown',
    });
    expect(registerInboxRequest(externalRequest('x1-raw', 'sB'), { homeDir: dir })).toMatchObject({
      ok: false,
      code: 'SESSION_DELETED',
    });
    expect(listInboxRequestRecords({ homeDir: dir })).toEqual([]);
    expect(readFileSync(join(dir, 'employees.json'), 'utf8')).toBe(employeesBefore);
    expect(readFileSync(join(dir, 'sessions.json'), 'utf8')).toBe(sessionsBefore);
  });
});

describe('ISS-027-03 dual-active and source ownership checks', () => {
  it('rejects two active target owners without picking one', () => {
    const dir = makeDir();
    seedEmployees(dir, [
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
      { id: 'emp-c', teamAgentId: 'team-1', activeSessionId: 'sB' },
    ]);
    expect(registerInboxRequest(externalRequest('x1-dual-target', 'sB'), { homeDir: dir })).toMatchObject({
      ok: false,
      code: 'SESSION_OWNERSHIP_AMBIGUOUS',
    });
    expect(listInboxRequestRecords({ homeDir: dir })).toEqual([]);
  });

  it('rejects a dual-active or archived source session before registration', () => {
    const dir = makeDir();
    seedEmployees(dir, [
      { id: 'emp-a1', teamAgentId: 'team-1', activeSessionId: 'sA' },
      { id: 'emp-a2', teamAgentId: 'team-1', activeSessionId: 'sA' },
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
    ]);
    expect(registerInboxRequest({
      messageId: 'x1-dual-source',
      fromSessionId: 'sA',
      toSessionId: 'sB',
      sourceKind: 'internal-session',
      replyBack: true,
      caller: { kind: 'internal-session', sessionId: 'sA' },
    }, { homeDir: dir })).toMatchObject({ ok: false, code: 'SESSION_OWNERSHIP_AMBIGUOUS' });

    const archived = makeDir();
    seedEmployees(archived, [
      { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA-new', archivedSessionIds: ['sA-old'] },
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
    ]);
    expect(registerInboxRequest({
      messageId: 'x1-archived-source',
      fromSessionId: 'sA-old',
      toSessionId: 'sB',
      sourceKind: 'internal-session',
      replyBack: true,
      caller: { kind: 'internal-session', sessionId: 'sA-old' },
    }, { homeDir: archived })).toMatchObject({ ok: false, code: 'SOURCE_SESSION_ARCHIVED' });
  });

  it('rejects explicit metadata conflict on the source session', () => {
    const dir = makeDir();
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA' },
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
    ]);
    seedSessions(dir, [
      sessionRow('sA', '/workspace/a', { employeeId: 'emp-other' }),
      sessionRow('sB', '/workspace/b', { employeeId: 'emp-b' }),
    ]);
    expect(registerInboxRequest({
      messageId: 'x1-source-metadata',
      fromSessionId: 'sA',
      toSessionId: 'sB',
      sourceKind: 'internal-session',
      replyBack: true,
      caller: { kind: 'internal-session', sessionId: 'sA' },
    }, { homeDir: dir })).toMatchObject({ ok: false, code: 'SESSION_OWNERSHIP_AMBIGUOUS' });
    expect(listInboxRequestRecords({ homeDir: dir })).toEqual([]);
  });
});

describe('ISS-027-03 late reply metadata conflicts', () => {
  function registerAccepted(dir: string, messageId: string): void {
    expect(registerInboxRequest({
      messageId,
      fromSessionId: 'sA',
      toSessionId: 'sB',
      sourceKind: 'internal-session',
      replyBack: true,
      caller: { kind: 'internal-session', sessionId: 'sA' },
    }, { homeDir: dir })).toMatchObject({ ok: true });
    expect(markInboxRequestDispatched(messageId, 'accepted', { homeDir: dir })).toMatchObject({
      state: 'awaiting_reply',
    });
  }

  it('allows normal metadata without agentId for both reply endpoints', () => {
    const dir = makeDir();
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA' },
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
    ]);
    seedSessions(dir, [
      sessionRow('sA', '/workspace/a', { employeeId: 'emp-a' }),
      sessionRow('sB', '/workspace/b', { employeeId: 'emp-b' }),
    ]);
    registerAccepted(dir, 'x1-reply-normal');
    expect(checkReplyDelivery({
      requestMessageId: 'x1-reply-normal',
      fromSessionId: 'sB',
      toSessionId: 'sA',
    }, { homeDir: dir })).toMatchObject({ ok: true });
  });

  it('drops late replies when target or source metadata explicitly conflicts', () => {
    const targetConflict = makeDir();
    seedEmployees(targetConflict, [
      { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA' },
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
    ]);
    seedSessions(targetConflict, [
      sessionRow('sA', '/workspace/a', { employeeId: 'emp-a' }),
      sessionRow('sB', '/workspace/b', { employeeId: 'emp-b' }),
    ]);
    registerAccepted(targetConflict, 'x1-reply-target-conflict');
    // Metadata changes after the request was accepted: the late reply must drop.
    seedSessions(targetConflict, [
      sessionRow('sA', '/workspace/a', { employeeId: 'emp-a', agentId: 'team-other' }),
      sessionRow('sB', '/workspace/b', { employeeId: 'emp-b' }),
    ]);
    expect(checkReplyDelivery({
      requestMessageId: 'x1-reply-target-conflict',
      fromSessionId: 'sB',
      toSessionId: 'sA',
    }, { homeDir: targetConflict })).toMatchObject({
      ok: false,
      code: 'SESSION_OWNERSHIP_AMBIGUOUS',
    });

    const sourceConflict = makeDir();
    seedEmployees(sourceConflict, [
      { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA' },
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
    ]);
    seedSessions(sourceConflict, [
      sessionRow('sA', '/workspace/a', { employeeId: 'emp-a' }),
      sessionRow('sB', '/workspace/b', { employeeId: 'emp-b' }),
    ]);
    registerAccepted(sourceConflict, 'x1-reply-source-conflict');
    seedSessions(sourceConflict, [
      sessionRow('sA', '/workspace/a', { employeeId: 'emp-a' }),
      sessionRow('sB', '/workspace/b', { employeeId: 'emp-old' }),
    ]);
    expect(checkReplyDelivery({
      requestMessageId: 'x1-reply-source-conflict',
      fromSessionId: 'sB',
      toSessionId: 'sA',
    }, { homeDir: sourceConflict })).toMatchObject({
      ok: false,
      code: 'SESSION_OWNERSHIP_AMBIGUOUS',
    });
  });
});

describe('ISS-027-03 expired lease heartbeat must not revive', () => {
  it('stops extending a lease once its expiresAtMs has passed', async () => {
    const dir = makeDir();
    seedEmployees(dir, [{ id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' }]);
    let clock = 10_000;
    const gate = await acquireEmployeeResetLease('emp-b', {
      homeDir: dir,
      get nowMs() { return clock; },
      leaseMs: 100,
      heartbeatMs: 15,
    });
    expect(gate).toMatchObject({ ok: true });
    if (!gate.ok) return;
    const ownerFile = join(dir, 'inbox-locks', 'employee-emp-b.lock', 'owner.json');
    const before = JSON.parse(readFileSync(ownerFile, 'utf8')) as { expiresAtMs: number };
    expect(before.expiresAtMs).toBe(10_100);

    // Suspend past the lease; the heartbeat timer must notice expiry and stop
    // instead of resurrecting an expired lock others may reclaim.
    clock = 10_500;
    await new Promise((resolve) => setTimeout(resolve, 60));
    const after = JSON.parse(readFileSync(ownerFile, 'utf8')) as { expiresAtMs: number };
    expect(after.expiresAtMs).toBe(10_100);
    await gate.lease.release();
  });
});
