import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { handleEmployeeReset, type EmployeeAdminDeps } from './admin-handlers';
import { readEmployees, writeEmployees } from './employee-store';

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
    expect(test.roster()[0]).toMatchObject({ activeSessionId: result.activeSessionId, archivedSessionIds: ['old'] });
    expect(test.emitReset).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      teamAgentId: 'team', employeeId: 'desk', previousSessionId: 'old',
      activeSessionId: result.activeSessionId, eventId: JSON.stringify(['team', 'desk', 'old', result.activeSessionId]),
      occurredAt: expect.any(String),
    }));
    expect(test.release).toHaveBeenCalledOnce();
  });

  it.each([
    { ...legacy, model: '' }, { ...legacy, permissionMode: 'invalid' },
    { ...legacy, activeTarget: { ...activeTarget, executor: 'system-codex' } },
    { ...legacy, activeTarget: { ...activeTarget, modelId: 'different' } },
  ])('rejects missing or contradictory fields %j before mutation', async fields => {
    const test = fixture(fields);
    expect(await test.reset()).toMatchObject({ success: false, error: expect.any(String) });
    expect(test.roster()).toEqual([test.employee]);
    expect(test.sessions()).toEqual([test.old]);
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
});
