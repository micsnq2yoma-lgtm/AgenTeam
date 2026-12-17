import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SessionMetadata } from '../types/session';
import { resolveSessionConfig } from '../utils/resolve-session-config';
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
