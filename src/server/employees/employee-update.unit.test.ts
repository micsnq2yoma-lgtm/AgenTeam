import { chmodSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentConfig } from '../../shared/types/agent';
import { handleEmployeeUpdate } from './admin-handlers';
import {
  EmployeeStoreConflictError,
  renameEmployee,
  resetEmployeeActiveSession,
  resolveEmployeesFilePath,
  writeEmployeesStore,
} from './employee-store';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeRegistry(
  workspaceAlpha: string,
  workspaceBeta: string,
  options?: {
    alphaArchived?: boolean;
    alphaAgentOverrides?: Partial<AgentConfig>;
  },
) {
  const alphaIdentity = {
    agentId: 'team-alpha',
    workspacePath: workspaceAlpha,
    agent: {
      id: 'team-alpha',
      name: 'Alpha Team',
      runtime: 'builtin',
      model: 'claude-sonnet-4-6',
      enabled: false,
      ...(options?.alphaAgentOverrides ?? {}),
    },
    projectId: 'proj-alpha',
    association: 'project-linked',
    canMutateProjectLifecycle: true,
    project: {
      id: 'proj-alpha',
      name: 'Alpha Team',
      path: workspaceAlpha,
      agentId: 'team-alpha',
      ...(options?.alphaArchived ? { archivedAt: '2026-12-01T00:00:00.000Z' } : {}),
    },
  };
  const betaIdentity = {
    agentId: 'team-beta',
    workspacePath: workspaceBeta,
    agent: {
      id: 'team-beta',
      name: 'Beta Team',
      runtime: 'builtin',
      model: 'claude-sonnet-4-6',
      enabled: false,
    },
    projectId: 'proj-beta',
    association: 'project-linked',
    canMutateProjectLifecycle: true,
    project: {
      id: 'proj-beta',
      name: 'Beta Team',
      path: workspaceBeta,
      agentId: 'team-beta',
    },
  };
  return {
    identities: [alphaIdentity, betaIdentity],
    agentProjections: [alphaIdentity, betaIdentity],
    diagnostics: [],
    projects: [alphaIdentity.project, betaIdentity.project],
    config: { providers: [] },
  } as unknown as Awaited<ReturnType<typeof import('../utils/agent-workspace-identity').resolvePersistedAgentWorkspaceRegistry>>;
}

function seedEmployeesJson(homeDir: string, payload: Record<string, unknown>): string {
  const filePath = resolveEmployeesFilePath({ homeDir });
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return filePath;
}

function makeBaseSeed() {
  return {
    version: 1,
    schemaVersion: 1,
    unknownTopSentinel: { keep: 'top-level-sentinel-05' },
    employees: [
      {
        id: 'emp-001',
        teamAgentId: 'team-alpha',
        name: 'Synthetic Engineer',
        roleTitle: 'Backend Specialist',
        defaultTarget: {
          executor: 'agy-acp',
          runtime: 'antigravity',
          providerId: 'antigravity-cli',
          model: 'gemini-4-neon',
          modelId: 'gemini-4-neon',
          reasoningEffort: 'medium',
          runtimeSource: 'system-cli',
          unknownTargetSentinel: 'keep-default-target-05',
        },
        permissionMode: 'dangerously-skip-permissions',
        coordinatorGuardrails: { noWaitDispatch: true },
        workdirId: 'wd-main',
        activeSessionId: 'sess-s0',
        archivedSessionIds: ['sess-h0'],
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T01:00:00.000Z',
        unknownEmployeeSentinel: { tag: 'emp-sentinel-05' },
      },
      {
        id: 'emp-peer-002',
        teamAgentId: 'team-alpha',
        name: 'Sibling Reviewer',
        defaultTarget: {
          executor: 'claude-sdk',
          runtime: 'builtin',
          providerId: 'deepseek',
          model: 'deepseek-flash',
          modelId: 'deepseek-flash',
          reasoningEffort: 'medium',
        },
        permissionMode: 'auto',
        activeSessionId: 'sess-peer',
        archivedSessionIds: ['sess-peer-old'],
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T01:00:00.000Z',
        siblingSentinel: 'must-stay-byte-identical',
      },
      {
        id: 'emp-beta-001',
        teamAgentId: 'team-beta',
        name: 'Synthetic Engineer',
        defaultTarget: {
          executor: 'claude-sdk',
          runtime: 'builtin',
          providerId: 'anthropic',
          model: 'claude-sonnet-4-6',
          modelId: 'claude-sonnet-4-6',
        },
        activeSessionId: 'sess-beta',
        archivedSessionIds: [] as string[],
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T01:00:00.000Z',
      },
    ],
    deletedEmployeeIds: ['emp-deleted-999'],
    deletedSessionIds: ['sess-deleted-999'],
  };
}

describe('ISS-027-05 handleEmployeeUpdate (slice 1 static behavioral tests)', () => {
  it('updates a single default field on the same runtime while keeping sibling employees, untouched fields, tombstones, and unknown sentinels intact without emitting duplicate schemaVersion', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-home-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const seed = makeBaseSeed();
    const filePath = seedEmployeesJson(homeDir, seed);
    const beforeSiblingJson = JSON.stringify(seed.employees[1]);
    const beforeBetaJson = JSON.stringify(seed.employees[2]);

    const result = await handleEmployeeUpdate(
      { employeeId: 'emp-001', reasoningEffort: 'high' },
      {
        homeDir,
        callerSessionId: 'sess-peer',
        sourceKind: 'internal-session',
        resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
      },
    );

    expect(result.success).toBe(true);
    const rawAfter = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    expect(rawAfter.version).toBe(1);
    expect('schemaVersion' in rawAfter).toBe(false);
    expect(rawAfter.unknownTopSentinel).toEqual({ keep: 'top-level-sentinel-05' });
    expect(rawAfter.deletedEmployeeIds).toEqual(['emp-deleted-999']);
    expect(rawAfter.deletedSessionIds).toEqual(['sess-deleted-999']);

    const employees = rawAfter.employees as Array<Record<string, unknown>>;
    expect(employees).toHaveLength(3);
    expect(JSON.stringify(employees[1])).toBe(beforeSiblingJson);
    expect(JSON.stringify(employees[2])).toBe(beforeBetaJson);

    const updated = employees[0]!;
    expect(updated.id).toBe('emp-001');
    expect(updated.teamAgentId).toBe('team-alpha');
    expect(updated.name).toBe('Synthetic Engineer');
    expect(updated.roleTitle).toBe('Backend Specialist');
    expect(updated.coordinatorGuardrails).toEqual({ noWaitDispatch: true });
    expect(updated.workdirId).toBe('wd-main');
    expect(updated.activeSessionId).toBe('sess-s0');
    expect(updated.archivedSessionIds).toEqual(['sess-h0']);
    expect(updated.createdAt).toBe('2026-12-10T00:00:00.000Z');
    expect(updated.unknownEmployeeSentinel).toEqual({ tag: 'emp-sentinel-05' });
    expect(updated.permissionMode).toBe('dangerously-skip-permissions');
    expect(updated.defaultTarget).toEqual({
      executor: 'agy-acp',
      runtime: 'antigravity',
      providerId: 'antigravity-cli',
      model: 'gemini-4-neon',
      modelId: 'gemini-4-neon',
      reasoningEffort: 'high',
      runtimeSource: 'system-cli',
      unknownTargetSentinel: 'keep-default-target-05',
    });
  });

  it('updates all four defaults together across runtimes and writes canonical TS-Rust compatible defaultTarget', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-4fields-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const seed = makeBaseSeed();
    const first = seed.employees[0] as Record<string, unknown>;
    first.defaultTarget = {
      executor: 'claude-sdk',
      runtime: 'builtin',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      modelId: 'claude-sonnet-4-6',
      reasoningEffort: 'low',
    };
    first.permissionMode = 'ask';
    const filePath = seedEmployeesJson(homeDir, seed);

    const result = await handleEmployeeUpdate(
      {
        employeeId: 'emp-001',
        runtime: 'antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
        permissionMode: 'full_access',
      },
      {
        homeDir,
        callerSessionId: 'sess-peer',
        sourceKind: 'internal-session',
        resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
      },
    );

    expect(result.success).toBe(true);
    const rawAfter = JSON.parse(readFileSync(filePath, 'utf8')) as {
      version: number;
      employees: Array<Record<string, unknown>>;
    };
    const updated = rawAfter.employees[0]!;
    expect(updated.permissionMode).toBe('dangerously-skip-permissions');
    expect(updated.defaultTarget).toEqual({
      executor: 'agy-acp',
      runtime: 'antigravity',
      providerId: 'antigravity-cli',
      model: 'gemini-4-neon',
      modelId: 'gemini-4-neon',
      reasoningEffort: 'high',
      runtimeSource: 'system-cli',
    });
  });

  it('rejects invalid runtime/provider/model/effort/permissionMode/forbidden fields with zero disk writes', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-invalid-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const filePath = seedEmployeesJson(homeDir, makeBaseSeed());
    const beforeBytes = readFileSync(filePath, 'utf8');
    const deps = {
      homeDir,
      callerSessionId: 'sess-peer',
      sourceKind: 'internal-session' as const,
      resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
    };

    const invalidCases: Array<{ payload: Record<string, unknown>; expectedCode: string }> = [
      { payload: { employeeId: 'emp-001' }, expectedCode: 'invalid_args' },
      { payload: { employeeId: 'emp-001', runtime: 'unknown-rt' }, expectedCode: 'invalid_runtime' },
      { payload: { employeeId: 'emp-001', runtime: 'codex', model: 'claude-opus-4-6' }, expectedCode: 'invalid_model' },
      { payload: { employeeId: 'emp-001', runtime: 'antigravity', providerId: 'anthropic' }, expectedCode: 'invalid_provider_id' },
      { payload: { employeeId: 'emp-001', reasoningEffort: 'ultra' }, expectedCode: 'invalid_reasoning_effort' },
      { payload: { employeeId: 'emp-001', runtime: 'codex', permissionMode: 'acceptEdits' }, expectedCode: 'invalid_permission_mode' },
      { payload: { employeeId: 'emp-001', runtime: 'antigravity', providerEnvJson: '{"SECRET":"1"}' }, expectedCode: 'target_config_override_forbidden' },
      { payload: { employeeId: 'emp-001', name: 'Hijacked', reasoningEffort: 'high' }, expectedCode: 'target_config_override_forbidden' },
    ];

    for (const testCase of invalidCases) {
      const res = await handleEmployeeUpdate(testCase.payload, deps);
      expect(res.success).toBe(false);
      expect(res.code).toBe(testCase.expectedCode);
      expect(readFileSync(filePath, 'utf8')).toBe(beforeBytes);
    }
  });

  it('rejects unknown, deleted, archived-team, cross-team, dual-active-conflict, and contradictory defaultTarget records without mutating disk or clearing tombstones', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-guards-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const seed = makeBaseSeed();
    // Add dual-active-conflict pair sharing activeSessionId 'sess-dual'
    seed.employees.push(
      {
        id: 'emp-dual-a',
        teamAgentId: 'team-alpha',
        name: 'Dual A',
        defaultTarget: {
          executor: 'agy-acp',
          runtime: 'antigravity',
          providerId: 'antigravity-cli',
          model: 'gemini-4-neon',
          modelId: 'gemini-4-neon',
        },
        activeSessionId: 'sess-dual',
        archivedSessionIds: [],
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T01:00:00.000Z',
      } as unknown as typeof seed.employees[0],
      {
        id: 'emp-dual-b',
        teamAgentId: 'team-alpha',
        name: 'Dual B',
        defaultTarget: {
          executor: 'agy-acp',
          runtime: 'antigravity',
          providerId: 'antigravity-cli',
          model: 'gemini-4-neon',
          modelId: 'gemini-4-neon',
        },
        activeSessionId: 'sess-dual',
        archivedSessionIds: [],
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T01:00:00.000Z',
      } as unknown as typeof seed.employees[0],
      {
        id: 'emp-contradict',
        teamAgentId: 'team-alpha',
        name: 'Contradictory Target',
        defaultTarget: {
          executor: 'agy-acp',
          runtime: 'builtin',
          providerId: 'antigravity-cli',
          model: 'gemini-4-neon',
          modelId: 'gemini-4-neon',
        },
        activeSessionId: 'sess-contradict',
        archivedSessionIds: [],
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T01:00:00.000Z',
      } as unknown as typeof seed.employees[0],
    );

    const filePath = seedEmployeesJson(homeDir, seed);
    const beforeBytes = readFileSync(filePath, 'utf8');

    const baseDeps = {
      homeDir,
      callerSessionId: 'sess-peer',
      sourceKind: 'internal-session' as const,
      resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
    };

    // Unknown ID
    expect(await handleEmployeeUpdate({ employeeId: 'emp-missing', reasoningEffort: 'high' }, baseDeps)).toMatchObject({
      success: false,
      code: 'employee_not_found',
    });

    // Deleted tombstone ID
    expect(await handleEmployeeUpdate({ employeeId: 'emp-deleted-999', reasoningEffort: 'high' }, baseDeps)).toMatchObject({
      success: false,
      code: 'EMPLOYEE_DELETED',
    });

    // Cross-team caller (team-beta session trying to update team-alpha employee)
    expect(await handleEmployeeUpdate(
      { employeeId: 'emp-001', reasoningEffort: 'high' },
      { ...baseDeps, callerSessionId: 'sess-beta' },
    )).toMatchObject({
      success: false,
      code: 'cross_team_forbidden',
    });

    // Archived owning team
    expect(await handleEmployeeUpdate(
      { employeeId: 'emp-001', reasoningEffort: 'high' },
      {
        ...baseDeps,
        resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta, { alphaArchived: true })),
      },
    )).toMatchObject({
      success: false,
      code: 'team_archived',
    });

    // Dual-active-session conflict
    expect(await handleEmployeeUpdate({ employeeId: 'emp-dual-a', reasoningEffort: 'high' }, baseDeps)).toMatchObject({
      success: false,
      code: 'employee_conflict',
    });

    // Contradictory defaultTarget (executor: agy-acp vs runtime: builtin) must not silently wash back
    expect(await handleEmployeeUpdate({ employeeId: 'emp-contradict', reasoningEffort: 'high' }, baseDeps)).toMatchObject({
      success: false,
      code: 'invalid_default_target',
    });

    // Zero writes across all rejected cases; tombstones & winner records untouched byte-for-byte
    expect(readFileSync(filePath, 'utf8')).toBe(beforeBytes);
  });

  it('rejects an inherited permissionMode that is illegal for the target runtime unless --permission-mode is explicit', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-perm-reject-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const seed = makeBaseSeed();
    const first = seed.employees[0] as Record<string, unknown>;
    first.defaultTarget = {
      executor: 'claude-sdk',
      runtime: 'builtin',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      modelId: 'claude-sonnet-4-6',
      reasoningEffort: 'medium',
    };
    first.permissionMode = 'ask';
    const filePath = seedEmployeesJson(homeDir, seed);
    const beforeBytes = readFileSync(filePath, 'utf8');

    const result = await handleEmployeeUpdate(
      {
        employeeId: 'emp-001',
        runtime: 'claude-code',
        model: 'claude-sonnet-4-6',
      },
      {
        homeDir,
        callerSessionId: 'sess-peer',
        sourceKind: 'internal-session',
        resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
      },
    );

    expect(result.success).toBe(false);
    expect(result.code).toBe('invalid_permission_mode');
    expect(readFileSync(filePath, 'utf8')).toBe(beforeBytes);
  });

  it('retains an inherited permissionMode that is legal for the target runtime', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-perm-legal-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const seed = makeBaseSeed();
    const first = seed.employees[0] as Record<string, unknown>;
    first.defaultTarget = {
      executor: 'claude-sdk',
      runtime: 'builtin',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      modelId: 'claude-sonnet-4-6',
      reasoningEffort: 'medium',
    };
    first.permissionMode = 'plan';
    const filePath = seedEmployeesJson(homeDir, seed);

    const result = await handleEmployeeUpdate(
      {
        employeeId: 'emp-001',
        runtime: 'claude-code',
        model: 'claude-sonnet-4-6',
      },
      {
        homeDir,
        callerSessionId: 'sess-peer',
        sourceKind: 'internal-session',
        resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
      },
    );

    expect(result.success).toBe(true);
    const rawAfter = JSON.parse(readFileSync(filePath, 'utf8')) as {
      employees: Array<Record<string, unknown>>;
    };
    const updated = rawAfter.employees[0]!;
    expect(updated.permissionMode).toBe('plan');
    expect(updated.defaultTarget).toMatchObject({
      executor: 'claude-code',
      runtime: 'claude-code',
      runtimeSource: 'system-cli',
      providerId: 'claude-code-cli',
      model: 'claude-sonnet-4-6',
      reasoningEffort: 'medium',
    });
  });

  it('fails closed with default_target_missing for a legacy record without defaultTarget and writes nothing', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-missing-target-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const seed = makeBaseSeed();
    delete (seed.employees[0] as Record<string, unknown>).defaultTarget;
    const filePath = seedEmployeesJson(homeDir, seed);
    const beforeBytes = readFileSync(filePath, 'utf8');

    const result = await handleEmployeeUpdate(
      { employeeId: 'emp-001', runtime: 'antigravity', model: 'gemini-4-neon' },
      {
        homeDir,
        callerSessionId: 'sess-peer',
        sourceKind: 'internal-session',
        resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
      },
    );

    expect(result.success).toBe(false);
    expect(result.code).toBe('default_target_missing');
    expect(readFileSync(filePath, 'utf8')).toBe(beforeBytes);
  });

  // ---------------------------------------------------------------------------
  // B1: unified ExecutionTarget projection for legacy / contradictory targets
  // ---------------------------------------------------------------------------

  it('B1 preserves managed Codex legacy target {runtime:"codex",providerId:"codex-sub"} without rewriting to system-codex', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b1-codex-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const seed = makeBaseSeed();
    const first = seed.employees[0] as Record<string, unknown>;
    first.defaultTarget = {
      runtime: 'codex',
      providerId: 'codex-sub',
      model: 'gpt-5-codex',
    };
    delete first.permissionMode;
    const filePath = seedEmployeesJson(homeDir, seed);

    const result = await handleEmployeeUpdate(
      { employeeId: 'emp-001', reasoningEffort: 'high' },
      {
        homeDir,
        callerSessionId: 'sess-peer',
        sourceKind: 'internal-session',
        resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
      },
    );

    expect(result.success).toBe(true);
    const rawAfter = JSON.parse(readFileSync(filePath, 'utf8')) as {
      employees: Array<Record<string, unknown>>;
    };
    expect(rawAfter.employees[0]!.defaultTarget).toEqual({
      executor: 'managed-codex',
      runtime: 'codex',
      providerId: 'codex-sub',
      model: 'gpt-5-codex',
      modelId: 'gpt-5-codex',
      reasoningEffort: 'high',
      runtimeSource: 'managed-provider',
    });
  });

  it('B1 projects legacy builtin carrier {runtime:"builtin",providerId:"codex-sub"} to managed-codex instead of claude-sdk', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b1-builtin-codex-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const seed = makeBaseSeed();
    const first = seed.employees[0] as Record<string, unknown>;
    first.defaultTarget = {
      runtime: 'builtin',
      providerId: 'codex-sub',
      model: 'gpt-5-codex',
    };
    delete first.permissionMode;
    const filePath = seedEmployeesJson(homeDir, seed);

    const result = await handleEmployeeUpdate(
      { employeeId: 'emp-001', reasoningEffort: 'high' },
      {
        homeDir,
        callerSessionId: 'sess-peer',
        sourceKind: 'internal-session',
        resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
      },
    );

    expect(result.success).toBe(true);
    const rawAfter = JSON.parse(readFileSync(filePath, 'utf8')) as {
      employees: Array<Record<string, unknown>>;
    };
    expect(rawAfter.employees[0]!.defaultTarget).toEqual({
      executor: 'managed-codex',
      runtime: 'codex',
      providerId: 'codex-sub',
      model: 'gpt-5-codex',
      modelId: 'gpt-5-codex',
      reasoningEffort: 'high',
      runtimeSource: 'managed-provider',
    });
  });

  it('B1 projects legacy builtin carrier {runtime:"builtin",providerId:"antigravity-cli"} to agy-acp/antigravity', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b1-builtin-agy-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const seed = makeBaseSeed();
    const first = seed.employees[0] as Record<string, unknown>;
    first.defaultTarget = {
      runtime: 'builtin',
      providerId: 'antigravity-cli',
      model: 'gemini-4-neon',
    };
    delete first.permissionMode;
    const filePath = seedEmployeesJson(homeDir, seed);

    const result = await handleEmployeeUpdate(
      { employeeId: 'emp-001', reasoningEffort: 'high' },
      {
        homeDir,
        callerSessionId: 'sess-peer',
        sourceKind: 'internal-session',
        resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
      },
    );

    expect(result.success).toBe(true);
    const rawAfter = JSON.parse(readFileSync(filePath, 'utf8')) as {
      employees: Array<Record<string, unknown>>;
    };
    expect(rawAfter.employees[0]!.defaultTarget).toEqual({
      executor: 'agy-acp',
      runtime: 'antigravity',
      providerId: 'antigravity-cli',
      model: 'gemini-4-neon',
      modelId: 'gemini-4-neon',
      reasoningEffort: 'high',
      runtimeSource: 'system-cli',
    });
  });

  it('B1 fails closed with invalid_default_target for contradictory runtimeSource/executor/providerId combinations', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b1-contradict-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const seed = makeBaseSeed();
    seed.employees.push(
      {
        id: 'emp-bad-source',
        teamAgentId: 'team-alpha',
        name: 'Bad Source',
        defaultTarget: {
          executor: 'managed-codex',
          runtime: 'codex',
          runtimeSource: 'system-cli',
          providerId: 'codex-sub',
          model: 'gpt-5-codex',
          modelId: 'gpt-5-codex',
        },
        activeSessionId: 'sess-bad-source',
        archivedSessionIds: [],
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T01:00:00.000Z',
      } as unknown as typeof seed.employees[0],
      {
        id: 'emp-bad-provider',
        teamAgentId: 'team-alpha',
        name: 'Bad Provider',
        defaultTarget: {
          executor: 'agy-acp',
          runtime: 'antigravity',
          runtimeSource: 'system-cli',
          providerId: 'codex-sub',
          model: 'gemini-4-neon',
          modelId: 'gemini-4-neon',
        },
        activeSessionId: 'sess-bad-provider',
        archivedSessionIds: [],
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T01:00:00.000Z',
      } as unknown as typeof seed.employees[0],
      {
        id: 'emp-bad-sdk-provider',
        teamAgentId: 'team-alpha',
        name: 'Bad SDK Provider',
        defaultTarget: {
          executor: 'claude-sdk',
          runtime: 'builtin',
          providerId: 'codex-sub',
          model: 'claude-sonnet-4-6',
          modelId: 'claude-sonnet-4-6',
        },
        activeSessionId: 'sess-bad-sdk-provider',
        archivedSessionIds: [],
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T01:00:00.000Z',
      } as unknown as typeof seed.employees[0],
    );

    const filePath = seedEmployeesJson(homeDir, seed);
    const beforeBytes = readFileSync(filePath, 'utf8');
    const deps = {
      homeDir,
      callerSessionId: 'sess-peer',
      sourceKind: 'internal-session' as const,
      resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
    };

    for (const employeeId of ['emp-bad-source', 'emp-bad-provider', 'emp-bad-sdk-provider']) {
      const res = await handleEmployeeUpdate({ employeeId, reasoningEffort: 'high' }, deps);
      expect(res.success).toBe(false);
      expect(res.code).toBe('invalid_default_target');
      expect(readFileSync(filePath, 'utf8')).toBe(beforeBytes);
    }
  });

  it('B1-1 rejects explicit --provider codex-sub on a builtin employee without --runtime codex and writes nothing', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b1-prov-a-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const seed = makeBaseSeed();
    const first = seed.employees[0] as Record<string, unknown>;
    first.defaultTarget = {
      executor: 'claude-sdk',
      runtime: 'builtin',
      providerId: 'deepseek',
      model: 'deepseek-flash',
      modelId: 'deepseek-flash',
    };
    const filePath = seedEmployeesJson(homeDir, seed);
    const beforeBytes = readFileSync(filePath, 'utf8');

    const res = await handleEmployeeUpdate(
      { employeeId: 'emp-001', providerId: 'codex-sub' },
      {
        homeDir,
        callerSessionId: 'sess-peer',
        sourceKind: 'internal-session',
        resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
      },
    );

    expect(res.success).toBe(false);
    expect(res.code).toBe('invalid_provider_id');
    expect(readFileSync(filePath, 'utf8')).toBe(beforeBytes);
  });

  it('B1-1 rejects reserved non-builtin providers on a builtin employee and writes nothing', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b1-prov-b-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const seed = makeBaseSeed();
    const first = seed.employees[0] as Record<string, unknown>;
    first.defaultTarget = {
      executor: 'claude-sdk',
      runtime: 'builtin',
      providerId: 'deepseek',
      model: 'deepseek-flash',
      modelId: 'deepseek-flash',
    };
    const filePath = seedEmployeesJson(homeDir, seed);
    const beforeBytes = readFileSync(filePath, 'utf8');
    const deps = {
      homeDir,
      callerSessionId: 'sess-peer',
      sourceKind: 'internal-session' as const,
      resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
    };

    for (const providerId of ['codex-cli', 'claude-code-cli', 'antigravity-cli']) {
      const res = await handleEmployeeUpdate({ employeeId: 'emp-001', providerId }, deps);
      expect(res.success).toBe(false);
      expect(res.code).toBe('invalid_provider_id');
      expect(readFileSync(filePath, 'utf8')).toBe(beforeBytes);
    }
  });

  it('B1-1 persists a valid explicit builtin provider override and keeps the target valid for subsequent updates', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b1-prov-ok-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const seed = makeBaseSeed();
    const first = seed.employees[0] as Record<string, unknown>;
    first.defaultTarget = {
      executor: 'claude-sdk',
      runtime: 'builtin',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      modelId: 'claude-sonnet-4-6',
      reasoningEffort: 'medium',
    };
    const filePath = seedEmployeesJson(homeDir, seed);
    const deps = {
      homeDir,
      callerSessionId: 'sess-peer',
      sourceKind: 'internal-session' as const,
      resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
    };

    const firstRes = await handleEmployeeUpdate(
      { employeeId: 'emp-001', providerId: 'deepseek', model: 'deepseek-flash' },
      deps,
    );
    expect(firstRes.success).toBe(true);
    const persisted = JSON.parse(readFileSync(filePath, 'utf8')) as {
      employees: Array<{ defaultTarget: Record<string, unknown> }>;
    };
    expect(persisted.employees[0]!.defaultTarget.executor).toBe('claude-sdk');
    expect(persisted.employees[0]!.defaultTarget.runtime).toBe('builtin');
    expect(persisted.employees[0]!.defaultTarget.providerId).toBe('deepseek');
    expect(persisted.employees[0]!.defaultTarget.modelId).toBe('deepseek-flash');
    expect(persisted.employees[0]!.defaultTarget.model).toBe('deepseek-flash');

    // Follow-up update must succeed without tripping inspectExistingDefaultTarget.
    const secondRes = await handleEmployeeUpdate(
      { employeeId: 'emp-001', reasoningEffort: 'high' },
      deps,
    );
    expect(secondRes.success).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // B2: inherited reasoningEffort validation across runtime switches
  // ---------------------------------------------------------------------------

  it('B2 rejects inherited minimal effort when switching to antigravity or claude-code and writes nothing', async () => {
    for (const target of [
      { runtime: 'antigravity' as const, model: 'gemini-4-neon' },
      { runtime: 'claude-code' as const, model: 'claude-sonnet-4-6' },
    ]) {
      const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b2-minimal-'));
      const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
      const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
      tempDirs.push(homeDir, wsAlpha, wsBeta);

      const seed = makeBaseSeed();
      const first = seed.employees[0] as Record<string, unknown>;
      first.defaultTarget = {
        executor: 'claude-sdk',
        runtime: 'builtin',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
        modelId: 'claude-sonnet-4-6',
        reasoningEffort: 'minimal',
      };
      first.permissionMode = 'auto';
      const filePath = seedEmployeesJson(homeDir, seed);
      const beforeBytes = readFileSync(filePath, 'utf8');

      const res = await handleEmployeeUpdate(
        { employeeId: 'emp-001', ...target },
        {
          homeDir,
          callerSessionId: 'sess-peer',
          sourceKind: 'internal-session',
          resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
        },
      );

      expect(res.success).toBe(false);
      expect(res.code).toBe('invalid_reasoning_effort');
      expect(readFileSync(filePath, 'utf8')).toBe(beforeBytes);
    }
  });

  it('B2 accepts inherited minimal effort when switching to codex (OpenAI vocabulary)', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b2-codex-minimal-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const seed = makeBaseSeed();
    const first = seed.employees[0] as Record<string, unknown>;
    first.defaultTarget = {
      executor: 'claude-sdk',
      runtime: 'builtin',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      modelId: 'claude-sonnet-4-6',
      reasoningEffort: 'minimal',
    };
    first.permissionMode = 'auto';
    const filePath = seedEmployeesJson(homeDir, seed);

    const res = await handleEmployeeUpdate(
      { employeeId: 'emp-001', runtime: 'codex', model: 'gpt-5-codex', permissionMode: 'suggest' },
      {
        homeDir,
        callerSessionId: 'sess-peer',
        sourceKind: 'internal-session',
        resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
      },
    );

    expect(res.success).toBe(true);
    const rawAfter = JSON.parse(readFileSync(filePath, 'utf8')) as {
      employees: Array<Record<string, unknown>>;
    };
    expect((rawAfter.employees[0]!.defaultTarget as Record<string, unknown>).reasoningEffort).toBe('minimal');
  });

  it('B2 normalizes inherited antigravity alias extra to xhigh and rejects foreign effort values', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b2-extra-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const seed = makeBaseSeed();
    const first = seed.employees[0] as Record<string, unknown>;
    first.defaultTarget = {
      executor: 'claude-sdk',
      runtime: 'builtin',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      modelId: 'claude-sonnet-4-6',
      reasoningEffort: 'extra',
    };
    first.permissionMode = 'auto';
    const filePath = seedEmployeesJson(homeDir, seed);

    const okRes = await handleEmployeeUpdate(
      { employeeId: 'emp-001', runtime: 'antigravity', model: 'gemini-4-neon' },
      {
        homeDir,
        callerSessionId: 'sess-peer',
        sourceKind: 'internal-session',
        resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
      },
    );
    expect(okRes.success).toBe(true);
    const rawAfter = JSON.parse(readFileSync(filePath, 'utf8')) as {
      employees: Array<Record<string, unknown>>;
    };
    expect((rawAfter.employees[0]!.defaultTarget as Record<string, unknown>).reasoningEffort).toBe('xhigh');

    const seed2 = makeBaseSeed();
    const second = seed2.employees[0] as Record<string, unknown>;
    second.defaultTarget = {
      executor: 'claude-sdk',
      runtime: 'builtin',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      modelId: 'claude-sonnet-4-6',
      reasoningEffort: 'ultra',
    };
    second.permissionMode = 'auto';
    const homeDir2 = await mkdtemp(join(tmpdir(), 'emp-upd-b2-foreign-'));
    tempDirs.push(homeDir2);
    const filePath2 = seedEmployeesJson(homeDir2, seed2);
    const beforeBytes2 = readFileSync(filePath2, 'utf8');

    const badRes = await handleEmployeeUpdate(
      { employeeId: 'emp-001', runtime: 'antigravity', model: 'gemini-4-neon' },
      {
        homeDir: homeDir2,
        callerSessionId: 'sess-peer',
        sourceKind: 'internal-session',
        resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
      },
    );
    expect(badRes.success).toBe(false);
    expect(badRes.code).toBe('invalid_reasoning_effort');
    expect(readFileSync(filePath2, 'utf8')).toBe(beforeBytes2);
  });

  it('B2 preserves explicit antigravity model slug effort instead of overwriting with inherited effort', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b2-agy-slug-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const seed = makeBaseSeed();
    const first = seed.employees[0] as Record<string, unknown>;
    first.defaultTarget = {
      executor: 'claude-sdk',
      runtime: 'builtin',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      modelId: 'claude-sonnet-4-6',
      reasoningEffort: 'low',
    };
    first.permissionMode = 'auto';
    const filePath = seedEmployeesJson(homeDir, seed);

    const res = await handleEmployeeUpdate(
      { employeeId: 'emp-001', runtime: 'antigravity', model: 'gemini-4-neon-high' },
      {
        homeDir,
        callerSessionId: 'sess-peer',
        sourceKind: 'internal-session',
        resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
      },
    );

    expect(res.success).toBe(true);
    const rawAfter = JSON.parse(readFileSync(filePath, 'utf8')) as {
      employees: Array<Record<string, unknown>>;
    };
    const nextTarget = rawAfter.employees[0]!.defaultTarget as Record<string, unknown>;
    expect(nextTarget.model).toBe('gemini-4-neon-high');
    expect(nextTarget.modelId).toBe('gemini-4-neon-high');
    expect(nextTarget.reasoningEffort).toBe('high');
  });

  // ---------------------------------------------------------------------------
  // B4: second-phase read/write failure mapping + no tmp leftovers
  // ---------------------------------------------------------------------------

  it('B4 maps second-phase corrupt store to employee_store_corrupt with no tmp leftovers', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b4-corrupt-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const filePath = seedEmployeesJson(homeDir, makeBaseSeed());

    const res = await handleEmployeeUpdate(
      { employeeId: 'emp-001', reasoningEffort: 'high' },
      {
        homeDir,
        callerSessionId: 'sess-peer',
        sourceKind: 'internal-session',
        resolveRegistry: vi.fn(async () => {
          writeFileSync(filePath, '{corrupted-json', 'utf8');
          return makeRegistry(wsAlpha, wsBeta);
        }),
      },
    );

    expect(res.success).toBe(false);
    expect(res.code).toBe('employee_store_corrupt');
    expect(readdirSync(homeDir).filter((name) => name.includes('.tmp'))).toEqual([]);
  });

  it('B4 maps second-phase unreadable store path to employee_store_read_failed with no tmp leftovers', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b4-readfail-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const filePath = seedEmployeesJson(homeDir, makeBaseSeed());

    const res = await handleEmployeeUpdate(
      { employeeId: 'emp-001', reasoningEffort: 'high' },
      {
        homeDir,
        callerSessionId: 'sess-peer',
        sourceKind: 'internal-session',
        resolveRegistry: vi.fn(async () => {
          unlinkSync(filePath);
          mkdirSync(filePath);
          return makeRegistry(wsAlpha, wsBeta);
        }),
      },
    );

    expect(res.success).toBe(false);
    expect(res.code).toBe('employee_store_read_failed');
    expect(readdirSync(homeDir).filter((name) => name.includes('.tmp'))).toEqual([]);
  });

  it('B4 maps second-phase write failure to employee_store_write_failed with no tmp leftovers', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b4-writefail-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const filePath = seedEmployeesJson(homeDir, makeBaseSeed());
    const isWindows = process.platform === 'win32';

    try {
      const res = await handleEmployeeUpdate(
        { employeeId: 'emp-001', reasoningEffort: 'high' },
        {
          homeDir,
          callerSessionId: 'sess-peer',
          sourceKind: 'internal-session',
          resolveRegistry: vi.fn(async () => {
            if (isWindows) {
              chmodSync(filePath, 0o444);
            } else {
              chmodSync(homeDir, 0o555);
            }
            return makeRegistry(wsAlpha, wsBeta);
          }),
        },
      );

      expect(res.success).toBe(false);
      expect(res.code).toBe('employee_store_write_failed');
      expect(readdirSync(homeDir).filter((name) => name.includes('.tmp'))).toEqual([]);
    } finally {
      if (isWindows) {
        chmodSync(filePath, 0o666);
      } else {
        chmodSync(homeDir, 0o755);
      }
    }
  });

  // ---------------------------------------------------------------------------
  // B5: fail-closed cross-team guard + external-cli depth refusal
  // ---------------------------------------------------------------------------

  it('B5 fails closed when caller team cannot be determined (missing caller, unowned main session, deleted lingering session)', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b5-caller-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const seed = makeBaseSeed();
    seed.employees[1]!.archivedSessionIds.push('sess-deleted-999');
    const filePath = seedEmployeesJson(homeDir, seed);
    const beforeBytes = readFileSync(filePath, 'utf8');
    const baseDeps = {
      homeDir,
      sourceKind: 'internal-session' as const,
      resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
    };

    // Missing caller session id
    expect(await handleEmployeeUpdate(
      { employeeId: 'emp-001', reasoningEffort: 'high' },
      { ...baseDeps, callerSessionId: '' },
    )).toMatchObject({
      success: false,
      code: 'cross_team_forbidden',
    });

    // Main session with no employee record and no resolver seam
    expect(await handleEmployeeUpdate(
      { employeeId: 'emp-001', reasoningEffort: 'high' },
      { ...baseDeps, callerSessionId: 'sess-main-unowned' },
    )).toMatchObject({
      success: false,
      code: 'cross_team_forbidden',
    });

    // Resolver seam returning no team stays fail-closed
    expect(await handleEmployeeUpdate(
      { employeeId: 'emp-001', reasoningEffort: 'high' },
      { ...baseDeps, callerSessionId: 'sess-main-unowned', resolveCallerTeamId: () => undefined },
    )).toMatchObject({
      success: false,
      code: 'cross_team_forbidden',
    });

    // Resolver seam returning a different team is denied
    expect(await handleEmployeeUpdate(
      { employeeId: 'emp-001', reasoningEffort: 'high' },
      { ...baseDeps, callerSessionId: 'sess-main-unowned', resolveCallerTeamId: () => 'team-beta' },
    )).toMatchObject({
      success: false,
      code: 'cross_team_forbidden',
    });

    // Deleted employee lingering session tombstone is denied
    expect(await handleEmployeeUpdate(
      { employeeId: 'emp-001', reasoningEffort: 'high' },
      { ...baseDeps, callerSessionId: 'sess-deleted-999' },
    )).toMatchObject({
      success: false,
      code: 'cross_team_forbidden',
    });

    expect(readFileSync(filePath, 'utf8')).toBe(beforeBytes);

    // Resolver seam returning the owning team is the only allowed non-employee caller
    const allowed = await handleEmployeeUpdate(
      { employeeId: 'emp-001', reasoningEffort: 'high' },
      { ...baseDeps, callerSessionId: 'sess-main-unowned', resolveCallerTeamId: () => 'team-alpha' },
    );
    expect(allowed.success).toBe(true);
  });

  it('B5 rejects external-cli sourceKind in depth with zero disk writes', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b5-ext-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const filePath = seedEmployeesJson(homeDir, makeBaseSeed());
    const beforeBytes = readFileSync(filePath, 'utf8');

    const res = await handleEmployeeUpdate(
      { employeeId: 'emp-001', reasoningEffort: 'high' },
      {
        homeDir,
        callerSessionId: 'sess-peer',
        sourceKind: 'external-cli',
        resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
      },
    );

    expect(res.success).toBe(false);
    expect(res.code).toBe('external_cli_forbidden');
    expect(readFileSync(filePath, 'utf8')).toBe(beforeBytes);
  });

  // ---------------------------------------------------------------------------
  // B6: CAS / snapshot guards and synthetic concurrency
  // ---------------------------------------------------------------------------

  it('B6 detects concurrent external modification of the target record key and preserves external bytes', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b6-cas-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const filePath = seedEmployeesJson(homeDir, makeBaseSeed());
    let externalBytes = '';

    const res = await handleEmployeeUpdate(
      { employeeId: 'emp-001', reasoningEffort: 'high' },
      {
        homeDir,
        callerSessionId: 'sess-peer',
        sourceKind: 'internal-session',
        resolveRegistry: vi.fn(async () => {
          const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
            employees: Array<Record<string, unknown>>;
          };
          parsed.employees[0]!.defaultTarget = {
            ...(parsed.employees[0]!.defaultTarget as Record<string, unknown>),
            reasoningEffort: 'low',
            externalConcurrentEdit: true,
          };
          externalBytes = `${JSON.stringify(parsed, null, 2)}\n`;
          writeFileSync(filePath, externalBytes, 'utf8');
          return makeRegistry(wsAlpha, wsBeta);
        }),
      },
    );

    expect(res.success).toBe(false);
    expect(res.code).toBe('employee_conflict');
    expect(readFileSync(filePath, 'utf8')).toBe(externalBytes);
    expect(readdirSync(homeDir).filter((name) => name.includes('.tmp'))).toEqual([]);
  });

  it('B6 aborts rename when a non-cooperating writer changes the store snapshot before commit', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b6-snapshot-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const filePath = seedEmployeesJson(homeDir, makeBaseSeed());
    let externalBytes = '';

    const res = await handleEmployeeUpdate(
      { employeeId: 'emp-001', reasoningEffort: 'high' },
      {
        homeDir,
        callerSessionId: 'sess-peer',
        sourceKind: 'internal-session',
        resolveRegistry: vi.fn(async () => {
          const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
            employees: Array<Record<string, unknown>>;
          };
          // Touch only a sibling record: expected-field CAS for emp-001 cannot
          // see this, so only the raw snapshot guard prevents the overwrite.
          parsed.employees[1]!.siblingConcurrentEdit = 'external';
          externalBytes = `${JSON.stringify(parsed, null, 2)}\n`;
          writeFileSync(filePath, externalBytes, 'utf8');
          return makeRegistry(wsAlpha, wsBeta);
        }),
      },
    );

    expect(res.success).toBe(false);
    expect(res.code).toBe('employee_conflict');
    expect(readFileSync(filePath, 'utf8')).toBe(externalBytes);
    expect(readdirSync(homeDir).filter((name) => name.includes('.tmp'))).toEqual([]);
  });

  it('B6 serializes concurrent handleEmployeeUpdate calls with the store lock and CAS so only one succeeds', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b6-concurrent-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    seedEmployeesJson(homeDir, makeBaseSeed());
    const deps = {
      homeDir,
      callerSessionId: 'sess-peer',
      sourceKind: 'internal-session' as const,
      resolveRegistry: vi.fn(async () => makeRegistry(wsAlpha, wsBeta)),
    };

    const [first, second] = await Promise.all([
      handleEmployeeUpdate({ employeeId: 'emp-001', reasoningEffort: 'high' }, deps),
      handleEmployeeUpdate({ employeeId: 'emp-001', permissionMode: 'full_access' }, deps),
    ]);

    const successes = [first, second].filter((item) => item.success);
    const failures = [first, second].filter((item) => !item.success);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.code).toBe('employee_conflict');
    expect(readdirSync(homeDir).filter((name) => name.includes('.tmp'))).toEqual([]);
    // Lock directory must be released after the update completes.
    expect(readdirSync(homeDir).filter((name) => name === 'employees.json.lock')).toEqual([]);
  });

  it('B6 sync writers (reset, rename, writeEmployeesStore) enforce shared employees.json.lock and clean up on release', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b6-sync-lock-'));
    tempDirs.push(homeDir);

    const filePath = seedEmployeesJson(homeDir, makeBaseSeed());
    const beforeBytes = readFileSync(filePath, 'utf8');
    const lockPath = `${filePath}.lock`;
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, 'owner'), `node:${process.pid}:${Date.now()}\n`, 'utf8');

    const shortOpts = { homeDir, lockTimeoutMs: 60 };
    expect(() => resetEmployeeActiveSession('emp-001', 'sess-next', shortOpts)).toThrow(
      EmployeeStoreConflictError,
    );
    expect(() => renameEmployee('emp-001', 'Renamed', shortOpts)).toThrow(
      EmployeeStoreConflictError,
    );
    expect(() =>
      writeEmployeesStore(
        { version: 1, employees: [], deletedEmployeeIds: [], deletedSessionIds: [] },
        shortOpts,
      ),
    ).toThrow(EmployeeStoreConflictError);
    expect(readFileSync(filePath, 'utf8')).toBe(beforeBytes);
    expect(readdirSync(homeDir).filter((name) => name.includes('.tmp'))).toEqual([]);

    // Release simulated peer lock and verify sync writers succeed and release lock cleanly.
    await rm(lockPath, { recursive: true, force: true });
    const resetResult = resetEmployeeActiveSession('emp-001', 'sess-next', shortOpts);
    expect(resetResult?.employee.activeSessionId).toBe('sess-next');
    const renamed = renameEmployee('emp-001', 'Renamed After Unlock', shortOpts);
    expect(renamed?.name).toBe('Renamed After Unlock');
    expect(readdirSync(homeDir).filter((name) => name.includes('.tmp'))).toEqual([]);
    expect(readdirSync(homeDir).filter((name) => name === 'employees.json.lock')).toEqual([]);
  });

  it('B6 detects interleaving between handleEmployeeUpdate and resetEmployeeActiveSession and preserves reset bytes', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-upd-b6-reset-race-'));
    const wsAlpha = await mkdtemp(join(tmpdir(), 'emp-upd-alpha-'));
    const wsBeta = await mkdtemp(join(tmpdir(), 'emp-upd-beta-'));
    tempDirs.push(homeDir, wsAlpha, wsBeta);

    const filePath = seedEmployeesJson(homeDir, makeBaseSeed());
    let bytesAfterReset = '';

    const res = await handleEmployeeUpdate(
      { employeeId: 'emp-001', reasoningEffort: 'high' },
      {
        homeDir,
        callerSessionId: 'sess-peer',
        sourceKind: 'internal-session',
        resolveRegistry: vi.fn(async () => {
          const resetRes = resetEmployeeActiveSession('emp-001', 'sess-reset-2', { homeDir });
          expect(resetRes?.employee.activeSessionId).toBe('sess-reset-2');
          bytesAfterReset = readFileSync(filePath, 'utf8');
          return makeRegistry(wsAlpha, wsBeta);
        }),
      },
    );

    expect(res.success).toBe(false);
    expect(res.code).toBe('employee_conflict');
    expect(readFileSync(filePath, 'utf8')).toBe(bytesAfterReset);
    expect(readdirSync(homeDir).filter((name) => name.includes('.tmp'))).toEqual([]);
    expect(readdirSync(homeDir).filter((name) => name === 'employees.json.lock')).toEqual([]);
  });
});
