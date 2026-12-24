import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  __setInboxRegistrationAfterLockAcquiredHookForTest,
  acquireEmployeeResetLease,
  checkReplyDelivery,
  listInboxRequestRecords,
  markInboxRequestDispatched,
  markInboxRequestSettled,
  pruneExpiredInboxRequests,
  readInboxRequestRecord,
  registerInboxRequest,
  resolveSessionOwnership,
} from './delivery-guard';

const tempDirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agenteam-d4-guard-'));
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

function seedEmployees(dir: string, employees: TestEmployee[], deletedSessionIds: string[] = []) {
  writeFileSync(
    join(dir, 'employees.json'),
    JSON.stringify({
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
    }, null, 2),
    'utf8',
  );
}

function seedTurnMeta(dir: string, sessionId: string, metas: Array<Record<string, unknown>>) {
  const turnDir = join(dir, 'inbox-turn-meta');
  mkdirSync(turnDir, { recursive: true });
  writeFileSync(
    join(turnDir, `${sessionId}.json`),
    JSON.stringify({ version: 1, sessionId, updatedAtMs: Date.now(), metas }),
    'utf8',
  );
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('delivery guard authorization and ownership', () => {
  it('rejects a tombstoned target even when an active employee still references it', () => {
    const dir = makeDir();
    seedEmployees(dir, [{ id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB', archivedSessionIds: ['sB-old'] }], ['sB']);
    const ownership = resolveSessionOwnership('sB', {
      homeDir: dir,
      caller: { kind: 'external-cli' },
    });
    expect(ownership.deleted).toBe(true);
    const result = registerInboxRequest({
      messageId: 'm-deleted',
      fromSessionId: null,
      toSessionId: 'sB',
      sourceKind: 'external-cli',
      replyBack: false,
      caller: { kind: 'external-cli' },
    }, { homeDir: dir });
    expect(result).toMatchObject({ ok: false, code: 'SESSION_DELETED' });
  });

  it('routes archived-only targets to employee send instead of silently waking', () => {
    const dir = makeDir();
    seedEmployees(dir, [{ id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB-new', archivedSessionIds: ['sB-old'] }]);
    expect(resolveSessionOwnership('sB-old', { homeDir: dir })).toMatchObject({
      status: 'archived',
      activeOwners: [],
    });
    const result = registerInboxRequest({
      messageId: 'm-archived',
      fromSessionId: null,
      toSessionId: 'sB-old',
      sourceKind: 'external-cli',
      replyBack: false,
      caller: { kind: 'external-cli' },
    }, { homeDir: dir });
    expect(result).toMatchObject({ ok: false, code: 'SESSION_ARCHIVED' });
    if (!result.ok) {
      expect(result.suggestedCommand).toContain('employee send emp-b');
      expect(result.error).toContain('employee send');
    }
  });

  it.each([
    ['Worker', 'Engineer'],
    ['Project Lead', 'Engineer'],
    ['Worker', 'Team Lead'],
  ])('allows cross-team delivery from %s to %s', (source, target) => {
    const dir = makeDir();
    seedEmployees(dir, [
      { id: 'a', name: source, teamAgentId: 'one', activeSessionId: 'sA' },
      { id: 'b', name: target, teamAgentId: 'two', activeSessionId: 'sB' },
    ]);
    expect(registerInboxRequest({
      messageId: 'send', fromSessionId: 'sA', toSessionId: 'sB', sourceKind: 'internal-session', replyBack: true,
    }, { homeDir: dir })).toMatchObject({ ok: true, record: {
      callerOwner: { employeeId: 'a' }, targetOwner: { employeeId: 'b' },
    } });
  });

  it.each([
    ['a', 'sB', 'b'],
    ['b', 'sB', 'b'],
    ['b', 'sB', undefined],
    ['a', 'standalone', undefined],
  ])('rejects deleted employee %s for target %s with binding %s', (deleted, toSessionId, expectedOwnerEmployeeId) => {
    const dir = makeDir();
    writeFileSync(join(dir, 'employees.json'), JSON.stringify({
      employees: [
        { id: 'a', teamAgentId: 'one', activeSessionId: 'sA' },
        { id: 'b', teamAgentId: 'two', activeSessionId: 'sB' },
      ],
      deletedEmployeeIds: [deleted],
    }));
    expect(registerInboxRequest({
      messageId: 'blocked', fromSessionId: 'sA', toSessionId, sourceKind: 'internal-session', replyBack: true,
      caller: { kind: 'internal-session', sessionId: 'sA', expectedOwnerEmployeeId },
    }, { homeDir: dir })).toMatchObject({ ok: false });
    expect(readInboxRequestRecord('blocked', { homeDir: dir })).toBeNull();
  });

  it('rejects a deleted source session before cross-team dispatch', () => {
    const dir = makeDir();
    seedEmployees(dir, [
      { id: 'a', teamAgentId: 'one', activeSessionId: 'sA' },
      { id: 'b', teamAgentId: 'two', activeSessionId: 'sB' },
    ], ['sA']);
    expect(registerInboxRequest({
      messageId: 'blocked', fromSessionId: 'sA', toSessionId: 'sB', sourceKind: 'internal-session', replyBack: true,
    }, { homeDir: dir })).toMatchObject({ ok: false, code: 'SOURCE_SESSION_DELETED' });
  });

  function seedDeletedOwner(dir: string, live: TestEmployee[] = []) {
    writeFileSync(join(dir, 'employees.json'), JSON.stringify({
      employees: [
        { id: 'gone', teamAgentId: 'old', activeSessionId: 'current', archivedSessionIds: ['past'] },
        ...live,
      ],
      deletedEmployeeIds: ['gone'],
    }));
  }

  function externalSend(dir: string, toSessionId: string) {
    return registerInboxRequest({
      messageId: 'cli', fromSessionId: null, toSessionId, sourceKind: 'external-cli', replyBack: false,
    }, { homeDir: dir });
  }

  it.each(['current', 'past'])('blocks external CLI delivery to deleted owner session %s', sid => {
    const dir = makeDir();
    seedDeletedOwner(dir);
    expect(externalSend(dir, sid)).toMatchObject({ ok: false, code: 'SESSION_DELETED' });
    expect(readInboxRequestRecord('cli', { homeDir: dir })).toBeNull();
    expect(resolveSessionOwnership(sid, { homeDir: dir }).deleted).toBe(true);
  });

  it('allows CLI delivery to a standalone session without an owner', () => {
    const dir = makeDir();
    seedDeletedOwner(dir);
    expect(externalSend(dir, 'desktop')).toMatchObject({ ok: true, record: { targetOwner: null } });
  });

  it('rejects CLI delivery when the owner is deleted after locking', () => {
    const dir = makeDir();
    seedEmployees(dir, [{ id: 'gone', teamAgentId: 'old', activeSessionId: 'current' }]);
    __setInboxRegistrationAfterLockAcquiredHookForTest(() => seedDeletedOwner(dir));
    try {
      expect(externalSend(dir, 'current')).toMatchObject({ ok: false, code: 'SESSION_DELETED' });
      expect(readInboxRequestRecord('cli', { homeDir: dir })).toBeNull();
    } finally {
      __setInboxRegistrationAfterLockAcquiredHookForTest(null);
    }
  });

  it('prefers live active owners over earlier deleted rows for both snapshots', () => {
    const dir = makeDir();
    seedDeletedOwner(dir, [
      { id: 'a', teamAgentId: 'one', activeSessionId: 'current' },
      { id: 'b', teamAgentId: 'two', activeSessionId: 'past' },
    ]);
    expect(registerInboxRequest({
      messageId: 'mixed', fromSessionId: 'current', toSessionId: 'past', sourceKind: 'internal-session', replyBack: true,
    }, { homeDir: dir })).toMatchObject({ ok: true, record: {
      callerOwner: { employeeId: 'a' }, targetOwner: { employeeId: 'b' },
    } });
  });

  it('blocks a legacy reply to a deleted owner without requiring a snapshot', () => {
    const dir = makeDir();
    seedDeletedOwner(dir);
    expect(checkReplyDelivery({
      requestMessageId: 'legacy', fromSessionId: 'desktop', toSessionId: 'past',
    }, { homeDir: dir })).toMatchObject({ ok: false, code: 'SESSION_ARCHIVED' });
  });

  it('routes cross-team sends to the active owner, never the archived owner', () => {
    const dir = makeDir();
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-a', activeSessionId: 'sA', archivedSessionIds: ['s-shared'] },
      { id: 'emp-b', teamAgentId: 'team-b', activeSessionId: 's-shared', archivedSessionIds: [] },
      { id: 'emp-c', teamAgentId: 'team-a', activeSessionId: 'sC' },
      { id: 'emp-d', teamAgentId: 'team-b', activeSessionId: 'sD' },
    ]);
    // Binding to the archived owner must still fail.
    const denied = registerInboxRequest({
      messageId: 'm-dual-denied',
      fromSessionId: 'sC',
      toSessionId: 's-shared',
      sourceKind: 'internal-session',
      replyBack: true,
      caller: { kind: 'internal-session', sessionId: 'sC', expectedOwnerEmployeeId: 'emp-a' },
    }, { homeDir: dir });
    expect(denied).toMatchObject({ ok: false, code: 'TARGET_PERMISSION_DENIED' });
    expect(readInboxRequestRecord('m-dual-denied', { homeDir: dir })).toBeNull();

    // Same-team caller has explicit permission.
    const sameTeam = registerInboxRequest({
      messageId: 'm-dual-allowed',
      fromSessionId: 'sD',
      toSessionId: 's-shared',
      sourceKind: 'internal-session',
      replyBack: true,
      caller: { kind: 'internal-session', sessionId: 'sD' },
    }, { homeDir: dir });
    expect(sameTeam).toMatchObject({ ok: true });
    if (sameTeam.ok) {
      expect(sameTeam.record.targetOwner).toMatchObject({ employeeId: 'emp-b', teamAgentId: 'team-b' });
    }

    // Employee send validates the active owner across teams.
    const explicit = registerInboxRequest({
      messageId: 'm-dual-explicit',
      fromSessionId: 'sC',
      toSessionId: 's-shared',
      sourceKind: 'internal-session',
      replyBack: true,
      caller: { kind: 'internal-session', sessionId: 'sC', expectedOwnerEmployeeId: 'emp-b' },
    }, { homeDir: dir });
    expect(explicit).toMatchObject({ ok: true });
    expect(readInboxRequestRecord('m-dual-explicit', { homeDir: dir })?.targetOwner?.employeeId).toBe('emp-b');

    // External CLI is user-level authority; a matching expected target owner
    // still validates and legitimate cross-team delivery stays allowed.
    const external = registerInboxRequest({
      messageId: 'm-dual-external',
      fromSessionId: null,
      toSessionId: 's-shared',
      sourceKind: 'external-cli',
      replyBack: false,
      caller: { kind: 'external-cli', expectedOwnerEmployeeId: 'emp-b' },
    }, { homeDir: dir });
    expect(external).toMatchObject({ ok: true });

    // Direct session send resolves the same active owner.
    const crossTeam = registerInboxRequest({
      messageId: 'm-cross-team',
      fromSessionId: 'sC',
      toSessionId: 's-shared',
      sourceKind: 'internal-session',
      replyBack: true,
      caller: { kind: 'internal-session', sessionId: 'sC' },
    }, { homeDir: dir });
    expect(crossTeam).toMatchObject({ ok: true });
    expect(readInboxRequestRecord('m-cross-team', { homeDir: dir })?.targetOwner?.employeeId).toBe('emp-b');
  });

  it('rejects ambiguous duplicate active owners instead of picking one', () => {
    const dir = makeDir();
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 's-dup' },
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 's-dup' },
      { id: 'emp-c', teamAgentId: 'team-1', activeSessionId: 'sC' },
    ]);
    const ownership = resolveSessionOwnership('s-dup', { homeDir: dir, caller: { kind: 'internal-session', sessionId: 'sC' } });
    expect(ownership.activeOwners).toHaveLength(2);
    expect(ownership.authorized).toBe(false);
    const result = registerInboxRequest({
      messageId: 'm-dup',
      fromSessionId: 'sC',
      toSessionId: 's-dup',
      sourceKind: 'internal-session',
      replyBack: true,
      caller: { kind: 'internal-session', sessionId: 'sC' },
    }, { homeDir: dir });
    expect(result).toMatchObject({ ok: false, code: 'SESSION_OWNERSHIP_AMBIGUOUS' });
  });

  it('rejects an archived source session and preserves normal source checks', () => {
    const dir = makeDir();
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA-new', archivedSessionIds: ['sA-old'] },
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
    ]);
    const result = registerInboxRequest({
      messageId: 'm-src-archived',
      fromSessionId: 'sA-old',
      toSessionId: 'sB',
      sourceKind: 'internal-session',
      replyBack: true,
      caller: { kind: 'internal-session', sessionId: 'sA-old' },
    }, { homeDir: dir });
    expect(result).toMatchObject({ ok: false, code: 'SOURCE_SESSION_ARCHIVED' });
  });
});

describe('late reply receipts never cross rounds or owners', () => {
  function seedRequest(dir: string) {
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-a', activeSessionId: 'sA', archivedSessionIds: ['sA-old'] },
      { id: 'emp-b', teamAgentId: 'team-a', activeSessionId: 'sB', archivedSessionIds: ['sB-old'] },
      { id: 'emp-c', teamAgentId: 'team-a', activeSessionId: 'sC' },
    ]);
    const reg = registerInboxRequest({
      messageId: 'r1',
      fromSessionId: 'sA',
      toSessionId: 'sB',
      sourceKind: 'internal-session',
      replyBack: true,
      caller: { kind: 'internal-session', sessionId: 'sA', expectedOwnerEmployeeId: 'emp-b' },
    }, { homeDir: dir });
    expect(reg.ok).toBe(true);
    markInboxRequestDispatched('r1', 'accepted', { homeDir: dir });
  }

  it('drops a late receipt whose source round was archived after reset', () => {
    const dir = makeDir();
    seedRequest(dir);
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-a', activeSessionId: 'sA', archivedSessionIds: ['sA-old'] },
      { id: 'emp-b', teamAgentId: 'team-b', activeSessionId: 'sB-new', archivedSessionIds: ['sB-old', 'sB'] },
      { id: 'emp-c', teamAgentId: 'team-b', activeSessionId: 'sC' },
    ]);
    const verdict = checkReplyDelivery({ requestMessageId: 'r1', fromSessionId: 'sB', toSessionId: 'sA' }, { homeDir: dir });
    expect(verdict).toMatchObject({ ok: false, code: 'SOURCE_SESSION_ARCHIVED' });
  });

  it('drops a receipt addressed to an old caller session instead of delivering it to the new round', () => {
    const dir = makeDir();
    seedRequest(dir);
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-a', activeSessionId: 'sA-new', archivedSessionIds: ['sA-old', 'sA'] },
      { id: 'emp-b', teamAgentId: 'team-b', activeSessionId: 'sB', archivedSessionIds: ['sB-old'] },
      { id: 'emp-c', teamAgentId: 'team-b', activeSessionId: 'sC' },
    ]);
    const verdict = checkReplyDelivery({ requestMessageId: 'r1', fromSessionId: 'sB', toSessionId: 'sA' }, { homeDir: dir });
    expect(verdict).toMatchObject({ ok: false, code: 'SESSION_ARCHIVED' });
  });

  it("drops A's receipt when A's old session is now actively owned by B", () => {
    const dir = makeDir();
    seedRequest(dir);
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-a', activeSessionId: 'sA-new', archivedSessionIds: ['sA-old'] },
      { id: 'emp-b', teamAgentId: 'team-b', activeSessionId: 'sB', archivedSessionIds: ['sB-old'] },
      { id: 'emp-c', teamAgentId: 'team-b', activeSessionId: 'sA' },
    ]);
    const verdict = checkReplyDelivery({ requestMessageId: 'r1', fromSessionId: 'sB', toSessionId: 'sA' }, { homeDir: dir });
    expect(verdict).toMatchObject({ ok: false, code: 'SESSION_OWNERSHIP_CHANGED' });
  });

  it('allows a live receipt that matches both recorded snapshots', () => {
    const dir = makeDir();
    seedRequest(dir);
    expect(checkReplyDelivery({ requestMessageId: 'r1', fromSessionId: 'sB', toSessionId: 'sA' }, { homeDir: dir }))
      .toMatchObject({ ok: true });
  });

  it('rejects legacy receipts without a snapshot when ownership is dual or archived', () => {
    const dir = makeDir();
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-a', activeSessionId: 'sA', archivedSessionIds: ['s-shared'] },
      { id: 'emp-b', teamAgentId: 'team-b', activeSessionId: 's-shared', archivedSessionIds: [] },
      { id: 'emp-c', teamAgentId: 'team-b', activeSessionId: 'sC' },
    ]);
    expect(checkReplyDelivery({ requestMessageId: 'legacy-missing', fromSessionId: 'sC', toSessionId: 's-shared' }, { homeDir: dir }))
      .toMatchObject({ ok: false, code: 'SESSION_OWNERSHIP_AMBIGUOUS' });
  });
});

describe('reset gate: same-turn per-message settlement, restart and retention', () => {
  function seedThree(dir: string) {
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA' },
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
    ]);
    for (const id of ['r1', 'r2', 'r3']) {
      const res = registerInboxRequest({
        messageId: id,
        fromSessionId: 'sA',
        toSessionId: 'sB',
        sourceKind: 'internal-session',
        replyBack: true,
        caller: { kind: 'internal-session', sessionId: 'sA' },
      }, { homeDir: dir, nowMs: 1_000 });
      expect(res.ok).toBe(true);
      markInboxRequestDispatched(id, 'accepted', { homeDir: dir, nowMs: 1_100 });
    }
  }

  it('releases reset after host retirement even with stale turn metadata and late admission', async () => {
    const dir = makeDir();
    seedThree(dir);
    seedTurnMeta(dir, 'sB', [{
      fromSessionId: 'sA', fromLabel: 'A', replyBack: true, originalMessageId: 'r1',
      originalSnippet: 'working', createdAtMs: 1_100,
    }]);
    markInboxRequestSettled('r3', 'replied', { homeDir: dir, nowMs: 1_200 });
    for (const id of ['r1', 'r2']) {
      const row = readInboxRequestRecord(id, { homeDir: dir });
      writeFileSync(join(dir, 'inbox-requests', id + '.json'), JSON.stringify({
        ...row, state: 'failed', reason: 'background_timeout', settledAtMs: 1_300, updatedAtMs: 1_300,
      }));
      markInboxRequestDispatched(id, 'accepted', { homeDir: dir, nowMs: 1_400 });
      expect(readInboxRequestRecord(id, { homeDir: dir })?.state).toBe('failed');
    }
    const gate = await acquireEmployeeResetLease('emp-b', { homeDir: dir, nowMs: 1_500 });
    expect(gate.ok).toBe(true);
    if (gate.ok) await gate.lease.release();
  });

  it('blocks reset while partial, allows after last settles, and tolerates out-of-order duplicate settlement', async () => {
    const dir = makeDir();
    seedThree(dir);
    markInboxRequestSettled('r2', 'replied', { homeDir: dir, nowMs: 2_000 });
    markInboxRequestSettled('r1', 'replied', { homeDir: dir, nowMs: 2_100 });
    const duplicate = markInboxRequestSettled('r1', 'replied', { homeDir: dir, nowMs: 2_150 });
    expect(duplicate?.state).toBe('replied');
    expect(duplicate?.events.filter((e) => e.state === 'replied').length).toBeGreaterThanOrEqual(1);
    expect(readInboxRequestRecord('r1', { homeDir: dir })?.messageId).toBe('r1');
    expect(listInboxRequestRecords({ homeDir: dir }).length).toBe(3);

    const partialGate = await acquireEmployeeResetLease('emp-b', { homeDir: dir, nowMs: 2_200 });
    expect(partialGate.ok).toBe(false);
    if (!partialGate.ok) {
      expect(partialGate.code).toBe('INBOX_IN_FLIGHT');
      expect(partialGate.pendingRequests?.map((p) => p.messageId)).toEqual(['r3']);
    }

    markInboxRequestSettled('r3', 'late_dropped', { homeDir: dir, nowMs: 2_300 });
    const finalGate = await acquireEmployeeResetLease('emp-b', { homeDir: dir, nowMs: 2_400 });
    expect(finalGate.ok).toBe(true);
    if (finalGate.ok) await finalGate.lease.release();
  });

  it('blocks reset for legacy turn-meta pending evidence after restart and ignores expired legacy entries', async () => {
    const dir = makeDir();
    seedEmployees(dir, [{ id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' }]);
    const now = 1_700_000_000_000;
    seedTurnMeta(dir, 'sB', [{
      fromSessionId: 'sA',
      fromLabel: 'A',
      replyBack: true,
      originalMessageId: 'legacy-r',
      originalSnippet: 'hello',
      createdAtMs: now - 1_000,
    }]);
    const blocked = await acquireEmployeeResetLease('emp-b', { homeDir: dir, nowMs: now });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.code).toBe('INBOX_IN_FLIGHT');
      expect(blocked.pendingRequests?.some((p) => p.messageId === 'legacy-r' && p.source === 'turn-meta')).toBe(true);
    }
    const expired = await acquireEmployeeResetLease('emp-b', { homeDir: dir, nowMs: now + 25 * 60 * 60 * 1000 });
    expect(expired.ok).toBe(true);
    if (expired.ok) await expired.lease.release();
  });

  it('does not block reset for accepted non-waiting delivery, but blocks unconfirmed non-waiting', async () => {
    const dir = makeDir();
    seedEmployees(dir, [{ id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' }]);
    registerInboxRequest({
      messageId: 'n1',
      fromSessionId: null,
      toSessionId: 'sB',
      sourceKind: 'external-cli',
      replyBack: false,
      caller: { kind: 'external-cli' },
    }, { homeDir: dir });
    markInboxRequestDispatched('n1', 'accepted', { homeDir: dir });
    expect(readInboxRequestRecord('n1', { homeDir: dir })?.state).toBe('accepted_no_reply');
    const gate = await acquireEmployeeResetLease('emp-b', { homeDir: dir });
    expect(gate.ok).toBe(true);
    if (gate.ok) await gate.lease.release();

    registerInboxRequest({
      messageId: 'n2',
      fromSessionId: null,
      toSessionId: 'sB',
      sourceKind: 'external-cli',
      replyBack: false,
      caller: { kind: 'external-cli' },
    }, { homeDir: dir, nowMs: 10_000 });
    markInboxRequestDispatched('n2', 'unconfirmed', { homeDir: dir, nowMs: 10_100 });
    expect(readInboxRequestRecord('n2', { homeDir: dir })?.state).toBe('pending_dispatch');
    const blocked = await acquireEmployeeResetLease('emp-b', { homeDir: dir, nowMs: 10_200 });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.pendingRequests?.map((p) => p.messageId)).toContain('n2');
  });

  it('expires stale pending requests leaving durable terminal evidence, and retains terminal history', async () => {
    const dir = makeDir();
    seedEmployees(dir, [{ id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' }]);
    registerInboxRequest({
      messageId: 'stale',
      fromSessionId: null,
      toSessionId: 'sB',
      sourceKind: 'external-cli',
      replyBack: true,
      caller: { kind: 'external-cli' },
    }, { homeDir: dir, nowMs: 1_000 });
    markInboxRequestDispatched('stale', 'accepted', { homeDir: dir, nowMs: 1_100 });
    markInboxRequestSettled('done', 'replied', { homeDir: dir, nowMs: 1_000 });
    // 'done' record doesn't exist -> null; create a real terminal one.
    registerInboxRequest({
      messageId: 'done',
      fromSessionId: null,
      toSessionId: 'sB',
      sourceKind: 'external-cli',
      replyBack: true,
      caller: { kind: 'external-cli' },
    }, { homeDir: dir, nowMs: 1_000 });
    markInboxRequestDispatched('done', 'accepted', { homeDir: dir, nowMs: 1_100 });
    markInboxRequestSettled('done', 'replied', { homeDir: dir, nowMs: 1_200 });

    const later = 1_000 + 25 * 60 * 60 * 1000;
    const gate = await acquireEmployeeResetLease('emp-b', {
      homeDir: dir,
      nowMs: later,
      pendingTtlMs: 24 * 60 * 60 * 1000,
      historyRetentionMs: 7 * 24 * 60 * 60 * 1000,
    });
    expect(gate.ok).toBe(true);
    if (gate.ok) await gate.lease.release();
    expect(readInboxRequestRecord('stale', { homeDir: dir })?.state).toBe('expired');
    expect(readInboxRequestRecord('stale', { homeDir: dir })?.events.some((e) => e.state === 'expired')).toBe(true);
    expect(readInboxRequestRecord('done', { homeDir: dir })?.state).toBe('replied');

    // Terminal history is retained before retention threshold, then pruned.
    pruneExpiredInboxRequests({ homeDir: dir, nowMs: later + 24 * 60 * 60 * 1000, historyRetentionMs: 7 * 24 * 60 * 60 * 1000 });
    expect(readInboxRequestRecord('done', { homeDir: dir })).not.toBeNull();
    pruneExpiredInboxRequests({ homeDir: dir, nowMs: 1_200 + 8 * 24 * 60 * 60 * 1000, historyRetentionMs: 7 * 24 * 60 * 60 * 1000 });
    expect(readInboxRequestRecord('done', { homeDir: dir })).toBeNull();
  });

  it('serializes reset and request registration across processes via token-checked lock', async () => {
    const dir = makeDir();
    seedEmployees(dir, [{ id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' }]);

    // Request wins: reset sees pending and keeps zero writes.
    expect(registerInboxRequest({
      messageId: 'race-r',
      fromSessionId: null,
      toSessionId: 'sB',
      sourceKind: 'external-cli',
      replyBack: true,
      caller: { kind: 'external-cli' },
    }, { homeDir: dir }).ok).toBe(true);
    const blockedReset = await acquireEmployeeResetLease('emp-b', { homeDir: dir });
    expect(blockedReset.ok).toBe(false);
    if (!blockedReset.ok) expect(blockedReset.code).toBe('INBOX_IN_FLIGHT');
    expect(readFileSync(join(dir, 'employees.json'), 'utf8')).not.toContain('sB-new');
    markInboxRequestSettled('race-r', 'replied', { homeDir: dir });

    // Reset wins: request cannot register or merge into the old round.
    const gate = await acquireEmployeeResetLease('emp-b', { homeDir: dir });
    expect(gate.ok).toBe(true);
    if (!gate.ok) return;
    const denied = registerInboxRequest({
      messageId: 'race-late',
      fromSessionId: null,
      toSessionId: 'sB',
      sourceKind: 'external-cli',
      replyBack: true,
      caller: { kind: 'external-cli' },
    }, { homeDir: dir });
    expect(denied).toMatchObject({ ok: false, code: 'EMPLOYEE_RESET_IN_PROGRESS' });
    expect(existsSync(join(dir, 'inbox-requests', 'race-late.json'))).toBe(false);
    await gate.lease.release();
  });

  it('keeps the reset lock alive past its initial lease and never clears a foreign live lock', async () => {
    const dir = makeDir();
    seedEmployees(dir, [{ id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' }]);
    const gate = await acquireEmployeeResetLease('emp-b', {
      homeDir: dir,
      leaseMs: 60,
      heartbeatMs: 15,
    });
    expect(gate.ok).toBe(true);
    if (!gate.ok) return;
    await new Promise((resolve) => setTimeout(resolve, 140));
    const denied = registerInboxRequest({
      messageId: 'during-slow-reset',
      fromSessionId: null,
      toSessionId: 'sB',
      sourceKind: 'external-cli',
      replyBack: true,
      caller: { kind: 'external-cli' },
    }, { homeDir: dir });
    expect(denied).toMatchObject({ ok: false, code: 'EMPLOYEE_RESET_IN_PROGRESS' });

    // A foreign lock handle must not remove a lock it does not own.
    const lockFile = join(dir, 'inbox-locks', 'employee-emp-b.lock', 'owner.json');
    const owner = JSON.parse(readFileSync(lockFile, 'utf8'));
    owner.token = 'foreign-token';
    owner.expiresAtMs = Date.now() + 60_000;
    writeFileSync(lockFile, JSON.stringify(owner), 'utf8');
    await gate.lease.release();
    expect(existsSync(lockFile)).toBe(true);
    expect(JSON.parse(readFileSync(lockFile, 'utf8')).token).toBe('foreign-token');

    // A live foreign reset lock is never removed by a timed-out waiter.
    const timeout = await acquireEmployeeResetLease('emp-b', { homeDir: dir, lockTimeoutMs: 40 });
    expect(timeout.ok).toBe(false);
    if (!timeout.ok) expect(timeout.code).toBe('RESET_IN_PROGRESS');
    expect(JSON.parse(readFileSync(lockFile, 'utf8')).token).toBe('foreign-token');

    // Only an expired lock may be reclaimed.
    owner.expiresAtMs = Date.now() - 1;
    writeFileSync(lockFile, JSON.stringify(owner), 'utf8');
    const reclaimed = await acquireEmployeeResetLease('emp-b', { homeDir: dir, lockTimeoutMs: 200 });
    expect(reclaimed.ok).toBe(true);
    if (reclaimed.ok) await reclaimed.lease.release();
    expect(existsSync(join(dir, 'inbox-locks', 'employee-emp-b.lock'))).toBe(false);
  });

  it('isolates sourceKind in duplicate conflict with all other identity fields fixed', () => {
    const dir = makeDir();
    seedEmployees(dir, [
      { id: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA' },
      { id: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
    ]);
    const original = {
      messageId: 'm-source-kind-single-variable',
      fromSessionId: 'sA',
      toSessionId: 'sB',
      sourceKind: 'internal-session' as const,
      replyBack: true,
      caller: { kind: 'internal-session' as const, sessionId: 'sA' },
    };
    expect(registerInboxRequest(original, { homeDir: dir })).toMatchObject({ ok: true });
    const recordFile = join(dir, 'inbox-requests', 'm-source-kind-single-variable.json');
    const before = readFileSync(recordFile, 'utf8');

    // Flip only sourceKind; fromSessionId, toSessionId, replyBack and caller
    // stay identical. The real admin route cannot reach this pair because
    // external-cli forces fromSessionId=null/replyBack=false and internal-
    // session requires a non-empty callerSessionId. This directly isolates the
    // guard's sourceKind comparison without inventing authorization.
    const changed = registerInboxRequest({
      ...original,
      sourceKind: 'external-cli',
    }, { homeDir: dir });
    expect(changed).toMatchObject({ ok: false, code: 'MESSAGE_ID_CONFLICT' });
    expect(readFileSync(recordFile, 'utf8')).toBe(before);
    expect(readInboxRequestRecord(original.messageId, { homeDir: dir })).toMatchObject({
      sourceKind: 'internal-session',
      fromSessionId: 'sA',
      toSessionId: 'sB',
      replyBack: true,
    });
  });
});

it.each([{ prompt: 'changed' }, { resultMode: 'receipt' as const }])('rejects payload drift %j', change => {
  const options = { homeDir: makeDir() };
  const request = { messageId: 'payload', fromSessionId: null, toSessionId: 'target',
    sourceKind: 'external-cli' as const, replyBack: false, prompt: 'work', resultMode: 'ref' as const };
  expect(registerInboxRequest(request, options)).toMatchObject({ ok: true });
  expect(registerInboxRequest(request, options)).toMatchObject({ duplicate: true });
  expect(registerInboxRequest({ ...request, ...change }, options)).toMatchObject({ ok: false, code: 'MESSAGE_ID_CONFLICT' });
});
