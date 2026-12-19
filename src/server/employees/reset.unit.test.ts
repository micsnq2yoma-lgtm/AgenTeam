import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SessionMetadata } from '../types/session';
import { resolveSessionConfig } from '../utils/resolve-session-config';
import { handleEmployeeReset, type EmployeeAdminDeps } from './admin-handlers';
import { readEmployees, readEmployeesStoreStrict, writeEmployees, writeEmployeesStore } from './employee-store';

const legacy = {
  runtime: 'builtin', providerId: 'old-provider', model: 'old-model',
  reasoningEffort: 'high', permissionMode: 'smartAuto',
};
const activeTarget = {
  executor: 'claude-sdk', providerId: legacy.providerId, modelId: legacy.model, reasoningEffort: 'high',
};

function fixture(fields: Record<string, unknown>) {
  const homeDir = mkdtempSync(join(tmpdir(), 'reset-contract-'));
  const employee = {
    id: 'desk', teamAgentId: 'team', name: 'Example', activeSessionId: 'old',
    archivedSessionIds: [], createdAt: '2026-01-01', updatedAt: '2026-01-01',
  };
  writeEmployees([employee], { homeDir });
  const path = join(homeDir, 'sessions.json');
  const old = { id: 'old', agentDir: homeDir, employeeId: employee.id, ...fields };
  writeFileSync(path, JSON.stringify([old]));
  const sessions = () => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>[];
  const roster = () => readEmployees({ homeDir, readOnly: true });
  const project = { id: 'project', agentId: 'team', name: 'Example', path: homeDir };
  const identity = {
    agentId: 'team', workspacePath: homeDir, project, projectId: project.id,
    agent: { id: 'team', runtime: 'builtin', providerId: 'other', model: 'other-model' },
  };
  const registry = {
    agentProjections: [identity], identities: [identity], projects: [project],
    diagnostics: [], config: { providers: [{ id: 'old-provider', models: ['old-model'] }] },
  } as unknown as Awaited<ReturnType<NonNullable<EmployeeAdminDeps['resolveRegistry']>>>;
  const release = vi.fn(async () => {});
  const emitReset = vi.fn();
  const saveMetadata: NonNullable<EmployeeAdminDeps['saveMetadata']> = async meta => {
    writeFileSync(path, JSON.stringify([...sessions(), meta]));
  };
  const deps = {
    homeDir, callerSessionId: 'caller', sourceKind: 'external-cli' as const,
    resolveRegistry: async () => registry, saveMetadata, emitReset,
    acquireResetLease: async () => ({
      ok: true as const, previousSessionId: 'old', activeSessionId: 'old',
      lease: { employeeId: 'desk', previousSessionId: 'old', release },
    }),
  };
  const reset = () => handleEmployeeReset({ employeeId: 'desk' }, deps);
  return { homeDir, employee, old, deps, reset, sessions, roster, release, emitReset };
}

describe('employee reset preserves the active execution contract', () => {
  it.each([legacy, { activeTarget, permissionMode: legacy.permissionMode }])('inherits %j without a team fallback', async fields => {
    const test = fixture(fields);
    const result = await test.reset();
    expect(result.success).toBe(true);
    expect(test.sessions()[0]).toEqual(test.old);
    expect(test.sessions()[1]).toMatchObject({ ...legacy, activeTarget, id: result.activeSessionId });
    const metadata = test.sessions()[1] as unknown as SessionMetadata;
    expect(resolveSessionConfig(metadata, undefined, undefined, 'owned')).toMatchObject({
      runtime: legacy.runtime, model: legacy.model, permissionMode: legacy.permissionMode,
      providerId: legacy.providerId, providerRoute: { providerId: legacy.providerId, model: legacy.model },
    });
    expect(test.roster()[0]).toMatchObject({ activeSessionId: result.activeSessionId, archivedSessionIds: ['old'] });
    expect(test.emitReset).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      teamAgentId: 'team', employeeId: 'desk', previousSessionId: 'old',
      activeSessionId: result.activeSessionId, eventId: JSON.stringify(['team', 'desk', 'old', result.activeSessionId]),
      occurredAt: expect.any(String),
    }));
    expect(test.release).toHaveBeenCalledOnce();
  });

  it.each([
    { ...legacy, runtime: undefined }, { ...legacy, providerId: undefined },
    { ...legacy, reasoningEffort: undefined }, { ...legacy, permissionMode: undefined },
    { ...legacy, providerRoute: { kind: 'provider', providerId: 'wrong-provider', model: legacy.model } },
    { ...legacy, runtimeBinding: { family: 'invalid' } },
    { ...legacy, model: '' }, { ...legacy, permissionMode: 'invalid' },
    { ...legacy, activeTarget: { ...activeTarget, executor: 'system-codex' } },
    { ...legacy, activeTarget: { ...activeTarget, modelId: 'different' } },
  ])('rejects missing or contradictory fields %j before mutation', async fields => {
    const test = fixture(fields);
    expect(await test.reset()).toMatchObject({ success: false, error: expect.any(String) });
    expect(test.roster()).toEqual([test.employee]);
    expect(test.sessions()).toEqual([JSON.parse(JSON.stringify(test.old))]);
    expect(test.emitReset).not.toHaveBeenCalled();
    expect(test.release).toHaveBeenCalledOnce();
  });

  it('never rotates with a pending request', async () => {
    const test = fixture(legacy);
    const deps = { ...test.deps, acquireResetLease: async () => ({
      ok: false as const, code: 'INBOX_IN_FLIGHT' as const, error: 'Pending request',
    }) };
    expect(await handleEmployeeReset({ employeeId: 'desk' }, deps)).toMatchObject({
      success: false, code: 'INBOX_IN_FLIGHT',
    });
    expect(test.roster()).toEqual([test.employee]);
    expect(test.sessions()).toEqual([test.old]);
    expect(test.emitReset).not.toHaveBeenCalled();
  });

  it.each(['unchanged', 'archive', 'edits', 'archive and edits'])(
    'restores only the failed reservation before publication (%s)',
    async scenario => {
      const test = fixture(legacy);
      const options = { homeDir: test.homeDir };
      const original = { ...test.employee, archivedSessionIds: ['previous'] };
      writeEmployees([original], options);
      const raw = () => readFileSync(join(test.homeDir, 'employees.json'), 'utf8');
      const before = raw();
      const edits = scenario.includes('edits')
        ? { name: 'Concurrent rename', permissionMode: 'plan', updatedAt: '2026-07-01T00:00:00.000Z' }
        : {};
      const added = scenario.includes('archive') ? ['added'] : [];
      let reservation: unknown;
      let attemptedId = '';
      test.deps.saveMetadata = async meta => {
        attemptedId = meta.id;
        const [reserved] = readEmployeesStoreStrict(options).employees;
        reservation = reserved;
        if (scenario !== 'unchanged') {
          writeEmployees([{
            ...reserved, ...edits, archivedSessionIds: [...reserved.archivedSessionIds, ...added],
          }], options);
        }
        throw new Error('failed before publication');
      };

      expect(await test.reset()).toMatchObject({ success: false, error: 'failed before publication' });
      expect(attemptedId).toBeTruthy();
      expect(attemptedId).not.toBe(original.activeSessionId);
      expect(reservation).toMatchObject({ activeSessionId: attemptedId, archivedSessionIds: ['previous', 'old'] });
      expect(test.emitReset).not.toHaveBeenCalled();
      expect(test.release).toHaveBeenCalledOnce();
      const expected = { ...original, ...edits, archivedSessionIds: ['previous', ...added] };
      if (scenario === 'unchanged') expect(raw()).toBe(before);
      expect(JSON.parse(raw()).employees).toEqual([expected]);
      expect(readEmployeesStoreStrict(options).employees).toEqual([expected]);
      expect(test.roster()).toEqual([expected]);
      expect(test.sessions()).toEqual([test.old]);
      expect(test.sessions().find(row => row.id === test.roster()[0].activeSessionId)).toEqual(test.old);
    },
  );

  it.each(['deleted', 'team changed', 'old deleted', 'old reassigned', 'old archived elsewhere', 'reservation shared'])(
    'does not undo a competing ownership change after the reservation (%s)',
    async scenario => {
      const test = fixture(legacy);
      const options = { homeDir: test.homeDir };
      const raw = () => readFileSync(join(test.homeDir, 'employees.json'), 'utf8');
      let competingWrite = '';
      test.deps.saveMetadata = async meta => {
        const store = readEmployeesStoreStrict(options);
        const owner = store.employees[0];
        if (owner.activeSessionId !== meta.id) throw new Error('missing reservation');
        if (scenario === 'deleted') {
          store.employees = [];
          store.deletedEmployeeIds.push(owner.id);
        } else if (scenario === 'team changed') {
          owner.teamAgentId = 'other-team';
        } else if (scenario === 'old deleted') {
          store.deletedSessionIds.push('old');
        } else {
          store.employees.push({
            ...test.employee, id: 'other', name: 'Other',
            activeSessionId: scenario === 'old reassigned' ? 'old'
              : scenario === 'reservation shared' ? meta.id : 'other-active',
            archivedSessionIds: scenario === 'old archived elsewhere' ? ['old'] : [],
          });
        }
        writeEmployeesStore(store, options);
        competingWrite = raw();
        throw new Error('failed before publication');
      };

      expect(await test.reset()).toMatchObject({ success: false });
      expect(competingWrite).toBeTruthy();
      expect(raw()).toBe(competingWrite);
      expect(test.sessions()).toEqual([test.old]);
      expect(test.emitReset).not.toHaveBeenCalled();
      expect(test.release).toHaveBeenCalledOnce();
    },
  );

  it('does not undo a winning writer when a concurrent metadata save fails', async () => {
    const test = fixture(legacy);
    const winner = { ...test.employee, activeSessionId: 'winner', archivedSessionIds: ['old'] };
    test.deps.saveMetadata = async () => {
      writeEmployees([winner], { homeDir: test.homeDir });
      throw new Error('failed persistence');
    };
    const result = await test.reset().catch(() => ({ success: false }));
    expect(result.success).toBe(false);
    expect(test.roster()).toEqual([winner]);
    expect(test.emitReset).not.toHaveBeenCalled();
    expect(test.release).toHaveBeenCalledOnce();
  });
  it.each([
    { executor: 'system-codex', providerId: 'codex-cli', modelId: 'gpt-5', runtime: 'codex', permissionMode: 'no-restrictions' },
    { executor: 'claude-code', providerId: 'claude-code-cli', modelId: 'sonnet', runtime: 'claude-code', permissionMode: 'acceptEdits' },
    { executor: 'agy-acp', providerId: 'antigravity-cli', modelId: 'gemini-4-neon', runtime: 'antigravity', permissionMode: 'dangerously-skip-permissions' },
  ])('projects $executor without inheriting the team provider or a native cursor', async fields => {
    const { permissionMode, runtime, ...execution } = fields;
    const test = fixture({
      activeTarget: { ...execution, reasoningEffort: 'high' }, permissionMode, runtimeSessionId: 'private-old',
    });
    expect(await test.reset()).toMatchObject({ success: true });
    const published = test.sessions()[1];
    expect(published).toMatchObject({
      runtime, runtimeSource: 'system-cli', model: execution.modelId, providerId: execution.providerId,
      permissionMode, reasoningEffort: 'high', activeTarget: execution,
    });
    expect(published).not.toHaveProperty('runtimeSessionId');
    expect(published).not.toHaveProperty('providerRoute');
  });

  it('accepts an executor-only Rust projection and retains the explicit employee default', async () => {
    const test = fixture(legacy);
    const employee = {
      ...test.employee, defaultTarget: { ...activeTarget, providerId: 'explicit', modelId: 'preferred' },
      permissionMode: 'plan',
    };
    writeFileSync(join(test.homeDir, 'employees.json'), JSON.stringify({ version: 1, employees: [employee] }));
    expect(await test.reset()).toMatchObject({ success: true });
    expect(test.sessions()[1]).toMatchObject({ providerId: 'explicit', model: 'preferred', permissionMode: 'plan' });
    expect(test.sessions()[0]).toEqual(test.old);
  });

  it('rejects an invalid explicit default instead of falling back to a valid active target', async () => {
    const test = fixture(legacy);
    const invalid = { ...test.employee, defaultTarget: { ...activeTarget, modelId: '' } };
    writeFileSync(join(test.homeDir, 'employees.json'), JSON.stringify({ version: 1, employees: [invalid] }));
    expect(await test.reset()).toMatchObject({ success: false });
    expect(test.roster()).toEqual([invalid]);
    expect(test.sessions()).toEqual([test.old]);
  });

  it('fails closed before save when the rotation guard is missing', async () => {
    const test = fixture(legacy);
    expect(await handleEmployeeReset({ employeeId: 'desk' }, {
      ...test.deps, acquireResetLease: undefined,
    })).toMatchObject({ success: false, code: 'RESET_GUARD_UNAVAILABLE' });
    expect(test.sessions()).toEqual([test.old]);
    expect(test.roster()).toEqual([test.employee]);
  });

  it('rolls back a save that resolved without publishing the index', async () => {
    const test = fixture(legacy);
    test.deps.saveMetadata = async () => {};
    expect(await test.reset()).toMatchObject({ success: false });
    expect(test.roster()).toEqual([test.employee]);
    expect(test.sessions()).toEqual([test.old]);
    expect(test.emitReset).not.toHaveBeenCalled();
    expect(test.release).toHaveBeenCalledOnce();
  });

  it('rechecks team ownership after acquiring a lease', async () => {
    const test = fixture(legacy);
    const acquire = test.deps.acquireResetLease;
    const moved = { ...test.employee, teamAgentId: 'other-team' };
    test.deps.acquireResetLease = async () => {
      writeEmployees([moved], { homeDir: test.homeDir });
      return acquire();
    };
    expect(await test.reset()).toMatchObject({ success: false, code: 'RESET_CONFLICT' });
    expect(test.roster()).toEqual([moved]);
    expect(test.sessions()).toEqual([test.old]);
    expect(test.release).toHaveBeenCalledOnce();
  });

  it('allows only one publication when two requests overlap on the same old identity', async () => {
    const test = fixture(legacy);
    const results = await Promise.all([test.reset(), test.reset()]);
    const winners = results.filter(result => result.success);
    expect(winners).toHaveLength(1);
    expect(test.roster()[0].activeSessionId).toBe(winners[0].activeSessionId);
    expect(test.sessions().map(row => row.id)).toEqual(['old', winners[0].activeSessionId]);
    expect(test.emitReset).toHaveBeenCalledOnce();
    expect(test.release).toHaveBeenCalledTimes(2);
  });
});

describe('employee reset self-heals shadow session ownership conflicts', () => {
  const target = 'bc0226b8-7cda-4d7e-90c7-c0242a717799';
  const formal = {
    id: 'emp-f9fdf4cf', teamAgentId: 'team', name: '发票管家', activeSessionId: target,
    archivedSessionIds: ['b3078acd-old'], createdAt: '2026-01-01', updatedAt: '2026-01-01',
  };
  const shadow = {
    id: target, teamAgentId: 'team', name: 'New Chat', activeSessionId: target,
    archivedSessionIds: [], createdAt: '2026-01-02', updatedAt: '2026-01-02',
  };

  function incidentFixture(employees: Record<string, unknown>[] = [shadow, formal]) {
    const homeDir = mkdtempSync(join(tmpdir(), 'reset-shadow-'));
    writeEmployeesStore(
      { version: 1, employees: employees as never, deletedEmployeeIds: ['past'], deletedSessionIds: ['retired'] },
      { homeDir },
    );
    const sessionsPath = join(homeDir, 'sessions.json');
    const emptyTarget = { id: target, agentDir: homeDir, title: 'New Chat', ...legacy };
    const archivedOld = { id: 'b3078acd-old', agentDir: homeDir, employeeId: formal.id, title: '历史' };
    writeFileSync(sessionsPath, JSON.stringify([archivedOld, emptyTarget]));
    const project = { id: 'project', agentId: 'team', name: 'Example', path: homeDir };
    const identity = {
      agentId: 'team', workspacePath: homeDir, project, projectId: project.id,
      agent: { id: 'team', runtime: 'builtin', providerId: 'other', model: 'old-model' },
    };
    const registry = {
      agentProjections: [identity], identities: [identity], projects: [project],
      diagnostics: [], config: { providers: [{ id: 'old-provider', models: ['old-model'] }] },
    } as unknown as Awaited<ReturnType<NonNullable<EmployeeAdminDeps['resolveRegistry']>>>;
    const deps: EmployeeAdminDeps = {
      homeDir, callerSessionId: 'caller', sourceKind: 'external-cli',
      resolveRegistry: async () => registry,
      saveMetadata: async meta => {
        const rows = JSON.parse(readFileSync(sessionsPath, 'utf8')) as unknown[];
        writeFileSync(sessionsPath, JSON.stringify([...rows, meta]));
      },
      emitReset: vi.fn(),
      acquireResetLease: async () => ({
        ok: true as const, previousSessionId: target, activeSessionId: target,
        lease: { employeeId: formal.id, previousSessionId: target, release: async () => {} },
      }),
    };
    return { homeDir, deps, sessionsPath };
  }

  it('keeps the formal employee, tombstones only the shadow id, preserves session files, and rotates to a new session', async () => {
    const test = incidentFixture();
    const result = await handleEmployeeReset({ employeeId: formal.id }, test.deps);
    expect(result.success).toBe(true);
    expect(result.previousSessionId).toBe(target);
    expect(result.activeSessionId).not.toBe(target);
    const store = readEmployeesStoreStrict({ homeDir: test.homeDir });
    expect(store.employees).toEqual([
      expect.objectContaining({
        id: formal.id, name: '发票管家', activeSessionId: result.activeSessionId,
        archivedSessionIds: ['b3078acd-old', target],
      }),
    ]);
    expect(store.deletedEmployeeIds).toContain(target);
    expect(store.deletedEmployeeIds).toContain('past');
    expect(store.deletedSessionIds).not.toContain(target);
    expect(store.deletedSessionIds).not.toContain('b3078acd-old');
    const sessions = JSON.parse(readFileSync(test.sessionsPath, 'utf8')) as Array<{ id: string }>;
    expect(sessions.filter(row => row.id !== result.activeSessionId)).toEqual([
      expect.objectContaining({ id: 'b3078acd-old', employeeId: formal.id }),
      expect.objectContaining({ id: target, title: 'New Chat' }),
    ]);
  });

  it.each([
    ['two named formal employees', [formal, { ...shadow, id: 'emp-other', name: '另一个正式员工', roleTitle: '审校' }], formal.id],
    ['a shadow with roleTitle', [formal, { ...shadow, roleTitle: '审校' }], formal.id],
    ['a renamed shadow', [formal, { ...shadow, name: '发票管家 (2)' }], formal.id],
    ['a shadow in another team', [formal, { ...shadow, teamAgentId: 'team-other' }], formal.id],
    ['a shadow with archived sessions', [formal, { ...shadow, archivedSessionIds: ['prev'] }], formal.id],
    ['two shadow shells', [{ ...shadow }, { ...shadow, id: 'target-shadow', name: 'New Chat' }], shadow.id],
  ])('leaves %s untouched and keeps reset failing as ambiguous', async (_label, employees, employeeId) => {
    const test = incidentFixture(employees);
    const before = readFileSync(join(test.homeDir, 'employees.json'), 'utf8');
    const result = await handleEmployeeReset({ employeeId }, test.deps);
    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
    expect(result.code).not.toBe('employee_not_found');
    expect(readFileSync(join(test.homeDir, 'employees.json'), 'utf8')).toBe(before);
  });

  it.each([
    ['channel binding', (test: ReturnType<typeof incidentFixture>) => {
      writeFileSync(
        join(test.homeDir, 'config.json'),
        JSON.stringify({ agents: [{ id: 'team', channels: [{ id: 'channel', boundEmployeeId: target }] }] }),
      );
    }],
    ['a mismatched explicit session owner', (test: ReturnType<typeof incidentFixture>) => {
      const rows = JSON.parse(readFileSync(test.sessionsPath, 'utf8')) as Array<Record<string, unknown>>;
      rows[1]!.employeeId = 'someone-else';
      writeFileSync(test.sessionsPath, JSON.stringify(rows));
    }],
    ['a third-party archive of the target', (test: ReturnType<typeof incidentFixture>) => {
      const store = readEmployeesStoreStrict({ homeDir: test.homeDir });
      store.employees.push({
        ...formal, id: 'emp-third', name: '第三方员工', activeSessionId: 'third-session',
        archivedSessionIds: [target],
      });
      writeEmployeesStore(store, { homeDir: test.homeDir });
    }],
    ['a workspace persona directory', (test: ReturnType<typeof incidentFixture>) => {
      mkdirSync(join(test.homeDir, 'workspace', 'employees', target), { recursive: true });
    }],
    ['a session persona file', (test: ReturnType<typeof incidentFixture>) => {
      mkdirSync(join(test.homeDir, 'sessions-v2'), { recursive: true });
      writeFileSync(join(test.homeDir, 'sessions-v2', `${target}.persona.md`), 'persona');
    }],
  ])('refuses to heal a formal/shadow conflict protected by %s', async (_label, mutate) => {
    const test = incidentFixture();
    mutate(test);
    const before = readFileSync(join(test.homeDir, 'employees.json'), 'utf8');
    const result = await handleEmployeeReset({ employeeId: formal.id }, test.deps);
    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
    expect(readFileSync(join(test.homeDir, 'employees.json'), 'utf8')).toBe(before);
  });

  it('heals when the target session explicitly belongs to the formal employee', async () => {
    const test = incidentFixture();
    const rows = JSON.parse(readFileSync(test.sessionsPath, 'utf8')) as Array<Record<string, unknown>>;
    rows[1]!.employeeId = formal.id;
    writeFileSync(test.sessionsPath, JSON.stringify(rows));
    const result = await handleEmployeeReset({ employeeId: formal.id }, test.deps);
    expect(result.success).toBe(true);
    const store = readEmployeesStoreStrict({ homeDir: test.homeDir });
    expect(store.employees).toHaveLength(1);
    expect(store.employees[0]?.id).toBe(formal.id);
    expect(store.deletedEmployeeIds).toContain(target);
  });

  it('resetting an unrelated employee does not repair a formal/shadow conflict pair', async () => {
    const independent = {
      id: 'emp-independent', teamAgentId: 'team', name: '独立员工', activeSessionId: 'ind-old',
      archivedSessionIds: [], createdAt: '2026-01-01', updatedAt: '2026-01-01',
    };
    const test = incidentFixture([shadow, formal, independent]);
    const rows = JSON.parse(readFileSync(test.sessionsPath, 'utf8')) as Array<Record<string, unknown>>;
    rows.push({ id: 'ind-old', agentDir: test.homeDir, employeeId: independent.id, ...legacy });
    writeFileSync(test.sessionsPath, JSON.stringify(rows));
    const storeBefore = readEmployeesStoreStrict({ homeDir: test.homeDir });
    const pairBefore = storeBefore.employees.filter(row => row.id !== independent.id);
    test.deps.acquireResetLease = async () => ({
      ok: true as const, previousSessionId: 'ind-old', activeSessionId: 'ind-old',
      lease: { employeeId: independent.id, previousSessionId: 'ind-old', release: async () => {} },
    });
    const result = await handleEmployeeReset({ employeeId: independent.id }, test.deps);
    expect(result.success).toBe(true);
    const storeAfter = readEmployeesStoreStrict({ homeDir: test.homeDir });
    expect(storeAfter.employees.filter(row => row.id !== independent.id)).toEqual(pairBefore);
    expect(storeAfter.employees.find(row => row.id === independent.id)?.activeSessionId)
      .toBe(result.activeSessionId);
    expect(storeAfter.deletedEmployeeIds).not.toContain(target);
  });
});
