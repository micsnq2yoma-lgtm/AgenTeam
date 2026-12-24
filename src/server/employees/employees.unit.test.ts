import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSessionMetadata } from '../types/session';
import type { AgentConfig } from '../../shared/types/agent';
import { resolveSessionConfig } from '../utils/resolve-session-config';
import {
  handleEmployeeGuardrails,
  handleEmployeeHire,
  handleEmployeeList,
  handleEmployeeRemove,
  handleEmployeeRename,
  handleEmployeeReset,
  handleEmployeeSend,
  handleEmployeeShow,
  handleTeamList,
  handleTeamShow,
} from './admin-handlers';
import {
  assertUniqueEmployeeNameForSessionRename,
  DuplicateEmployeeNameError,
  EmployeesStoreReadError,
  findEmployeeByActiveSessionId,
  findEmployeeBySessionId,
  getEmployeeById,
  isEmployeeDeleted,
  isSessionDeleted,
  readEmployees,
  readEmployeesStoreStrict,
  rebindEmployeeForContinuationSession,
  removeEmployee,
  renameEmployee,
  resetEmployeeActiveSession,
  resolveEmployeeIdentityPath,
  resolveEmployeesFilePath,
  syncEmployeeConfigForSession,
  syncEmployeeNameForSession,
  tombstoneDeletedSession,
  upsertEmployee,
  writeEmployees,
  writeEmployeesStore,
} from './employee-store';
import { FileBusyError, withFileLockSync } from '../utils/file-lock';
import { resolveInheritedAgentPermissionMode } from '../../shared/runtimeBirthFields';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'agenteam-employees-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function leaseFor(previousSessionId: string) {
  return async (employeeId: string) => ({
    ok: true as const, activeSessionId: previousSessionId, previousSessionId,
    lease: { employeeId, previousSessionId, release: async () => {} },
  });
}

function makeRegistry(
  workspacePath: string,
  agentOverrides: Partial<AgentConfig> = {},
  configOverrides: Record<string, unknown> = {},
) {
  const identity = {
    agentId: 'team-alpha',
    workspacePath,
    agent: {
      id: 'team-alpha',
      name: 'Alpha Team',
      runtime: 'builtin',
      model: 'claude-sonnet-4-6',
      enabled: false,
      ...agentOverrides,
    },
    projectId: 'proj-alpha',
    association: 'project-linked',
    canMutateProjectLifecycle: true,
    project: {
      id: 'proj-alpha',
      name: 'Alpha Team',
      path: workspacePath,
      agentId: 'team-alpha',
    },
  };
  return {
    identities: [identity],
    agentProjections: [identity],
    diagnostics: [],
    projects: [identity.project],
    config: { providers: [], ...configOverrides },
  } as unknown as Awaited<ReturnType<typeof import('../utils/agent-workspace-identity').resolvePersistedAgentWorkspaceRegistry>>;
}

describe('ISS-005 EmployeeStore & team/employee admin handlers', () => {
  it('hires heterogeneous employees, isolates IDENTITY.md outside .claude/rules/, lists/shows/sends/resets cleanly', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-home-'));
    const workspace = await mkdtemp(join(tmpdir(), 'emp-ws-'));
    tempDirs.push(homeDir, workspace);

    const savedMetadatas: Array<Record<string, unknown>> = [];
    const registry = makeRegistry(workspace);
    const deps = {
      homeDir,
      callerSessionId: 'coord-session',
      sourceKind: 'internal-session' as const,
      resolveRegistry: vi.fn(async () => registry),
      saveMetadata: vi.fn(async (meta) => {
        savedMetadatas.push(meta as unknown as Record<string, unknown>);
        writeFileSync(join(homeDir, 'sessions.json'), JSON.stringify(savedMetadatas));
      }),
      sendInbox: vi.fn(async (_caller, req) => ({
        status: 200,
        response: {
          delivered: true,
          messageId: 'msg-001',
          replyBack: req.replyBack !== false,
        },
      })),
    };

    // Hire heterogeneous Antigravity employee under a builtin-default team
    expect(await handleEmployeeHire({
      teamId: 'team-alpha', name: 'Lead', prompt: 'start', coordinatorGuardrails: { forbidDirectCodeWrites: true },
    }, deps)).toMatchObject({ success: false, error: expect.stringContaining('employee send') });
    const hired = await handleEmployeeHire(
      {
        teamId: 'team-alpha',
        name: 'Gemini 四号',
        coordinatorGuardrails: { noWaitDispatch: true },
        roleTitle: 'Backend Architect',
        runtime: 'antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
        permissionMode: 'full_access',
        persona: '# Gemini 四号\n负责服务端架构与单测。',
      },
      deps,
    );

    expect(hired.success).toBe(true);
    const emp = hired.employee as Record<string, unknown>;
    expect(emp.teamAgentId).toBe('team-alpha');
    expect(emp.name).toBe('Gemini 四号');
    expect(emp.roleTitle).toBe('Backend Architect');
    expect(emp.permissionMode).toBe('dangerously-skip-permissions');
    expect(emp.defaultTarget).toMatchObject({
      executor: 'agy-acp',
      modelId: 'gemini-4-neon',
      reasoningEffort: 'high',
    });
    expect(emp.archivedSessionIds).toEqual([]);
    const employeeId = String(emp.id);
    const firstSessionId = String(emp.activeSessionId);

    // Verify Phase 1A employees.json schema on disk
    const persisted = readEmployees({ homeDir });
    expect(persisted).toHaveLength(1);
    expect(persisted[0].coordinatorGuardrails).toEqual({ noWaitDispatch: true });
    expect(handleEmployeeGuardrails({ employeeId, coordinatorGuardrails: { forbidDirectCodeWrites: true } }, { homeDir }).success).toBe(true);
    expect(handleEmployeeGuardrails({ employeeId }, { homeDir }).data).toMatchObject({
      coordinatorGuardrails: { forbidDirectCodeWrites: true, noWaitDispatch: true },
    });
    expect(handleEmployeeGuardrails({ employeeId, coordinatorGuardrails: { forbidDirectCodeWrites: false, noWaitDispatch: false } }, { homeDir }).success).toBe(true);
    expect(readEmployees({ homeDir })[0]).not.toHaveProperty('coordinatorGuardrails');
    expect(persisted[0]).toMatchObject({
      id: employeeId,
      teamAgentId: 'team-alpha',
      name: 'Gemini 四号',
      activeSessionId: firstSessionId,
      archivedSessionIds: [],
    });
    expect(existsSync(resolveEmployeesFilePath({ homeDir }))).toBe(true);
    expect(findEmployeeBySessionId(firstSessionId, { homeDir })?.id).toBe(employeeId);

    // Verify isolated IDENTITY.md and zero pollution of .claude/rules/
    const identityPath = resolveEmployeeIdentityPath(workspace, employeeId)!;
    expect(existsSync(identityPath)).toBe(true);
    expect(readFileSync(identityPath, 'utf8')).toContain('负责服务端架构与单测');
    expect(existsSync(join(workspace, '.claude', 'rules'))).toBe(false);

    // Verify materialized session carries employeeId and heterogeneous overrides
    expect(savedMetadatas[0]).toMatchObject({
      id: firstSessionId,
      employeeId,
      runtime: 'antigravity',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      permissionMode: 'dangerously-skip-permissions',
    });

    // list & show
    const listed = handleEmployeeList({ teamId: 'team-alpha' }, { homeDir });
    expect(listed.success).toBe(true);
    expect(listed.data).toHaveLength(1);

    const shown = await handleEmployeeShow({ employeeId }, { homeDir, resolveRegistry: deps.resolveRegistry });
    expect(shown.success).toBe(true);
    expect(shown.data).toMatchObject({
      id: employeeId,
      teamId: 'team-alpha',
      persona: { present: true, source: 'workspace-identity', truncated: false },
    });

    // A persistent automatic-dispatch pause cannot intercept a named employee send.
    expect(dirname(resolveEmployeesFilePath({ homeDir }))).toBe(homeDir);
    writeFileSync(join(homeDir, 'dispatch-v1.json'), JSON.stringify({ paused: true, items: [] }));
    const sent = await handleEmployeeSend({ employeeId, prompt: 'Start Phase 2A', resultMode: 'receipt' }, deps);
    expect(sent.success).toBe(true);
    expect(sent.sessionId).toBe(firstSessionId);
    expect(deps.sendInbox).toHaveBeenCalledWith(
      'coord-session',
      expect.objectContaining({ toSessionId: firstSessionId, prompt: 'Start Phase 2A', resultMode: 'receipt' }),
      'internal-session',
    );

    // reset archives firstSessionId and mints a fresh activeSessionId while keeping identity & overrides
    const reset = await handleEmployeeReset({ employeeId }, {
      ...deps, acquireResetLease: leaseFor(firstSessionId),
    });
    expect(reset.success).toBe(true);
    expect(reset.previousSessionId).toBe(firstSessionId);
    expect(reset.activeSessionId).not.toBe(firstSessionId);
    const updated = getEmployeeById(employeeId, { homeDir })!;
    expect(updated.activeSessionId).toBe(reset.activeSessionId);
    expect(updated.archivedSessionIds).toEqual([firstSessionId]);
    expect(updated.name).toBe('Gemini 四号');
    expect(updated.defaultTarget?.executor).toBe('agy-acp');

    // team list & team show proxy to agent handlers and preserve compatible agentId alongside teamId
    const teamDeps = {
      homeDir,
      handleAgentList: vi.fn(async () => ({
        success: true,
        data: [{ agentId: 'team-alpha', name: 'Alpha Team', workspacePath: workspace }],
      })),
      handleAgentShow: vi.fn(async () => ({
        success: true,
        data: { agentId: 'team-alpha', name: 'Alpha Team', workspacePath: workspace },
      })),
    };
    const teams = await handleTeamList({}, teamDeps);
    expect(teams.success).toBe(true);
    expect(teams.data).toEqual([
      expect.objectContaining({ teamId: 'team-alpha', agentId: 'team-alpha', employeeCount: 1 }),
    ]);

    const teamDetail = await handleTeamShow({ teamId: 'team-alpha' }, teamDeps);
    expect(teamDetail.success).toBe(true);
    expect(teamDetail.data).toMatchObject({
      teamId: 'team-alpha',
      agentId: 'team-alpha',
      employees: [expect.objectContaining({ id: employeeId })],
    });
  });

  it('rejects forbidden overrides and incompatible model/runtime during employee hire', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-err-home-'));
    const workspace = await mkdtemp(join(tmpdir(), 'emp-err-ws-'));
    tempDirs.push(homeDir, workspace);

    const deps = {
      homeDir,
      callerSessionId: 'coord-session',
      sourceKind: 'internal-session' as const,
      resolveRegistry: vi.fn(async () => makeRegistry(workspace)),
      saveMetadata: vi.fn(async () => undefined),
    };

    const forbidden = await handleEmployeeHire(
      { teamId: 'team-alpha', name: 'Bad', workspacePath: '/etc' },
      deps,
    );
    expect(forbidden.success).toBe(false);
    expect(forbidden.code).toBe('target_config_override_forbidden');

    const badModel = await handleEmployeeHire(
      { teamId: 'team-alpha', name: 'WrongModel', runtime: 'codex', model: 'claude-opus-4-6' },
      deps,
    );
    expect(badModel.success).toBe(false);
    expect(badModel.code).toBe('invalid_model');
  });

  it('normalizes inherited and explicit permission modes in the source runtime during cross-runtime employee hire and cleans target identity fields', async () => {
    // Source builtin team: agent.permissionMode='auto' means ask (not smart
    // auto-approve); hiring into Antigravity must translate without escalation.
    const builtinHome = await mkdtemp(join(tmpdir(), 'emp-src-perm-home-'));
    const builtinWorkspace = await mkdtemp(join(tmpdir(), 'emp-src-perm-ws-'));
    tempDirs.push(builtinHome, builtinWorkspace);
    const builtinSaved: Array<Record<string, unknown>> = [];
    const builtinDeps = {
      homeDir: builtinHome,
      callerSessionId: 'caller-leader',
      sourceKind: 'internal-session' as const,
      resolveRegistry: vi.fn(async () => makeRegistry(builtinWorkspace, {
        runtime: 'builtin',
        providerId: 'deepseek',
        model: 'deepseek-chat',
        permissionMode: 'auto',
        runtimeConfig: { model: 'deepseek-chat', permissionMode: 'auto' },
      })),
      saveMetadata: vi.fn(async (meta: unknown) => {
        builtinSaved.push(meta as Record<string, unknown>);
      }),
    };

    const inherited = await handleEmployeeHire(
      { teamId: 'team-alpha', name: 'Antigravity 继承权限', runtime: 'antigravity', model: 'gemini-4-neon' },
      builtinDeps,
    );
    expect(inherited.success).toBe(true);
    expect(inherited.employee).toMatchObject({
      permissionMode: 'accept-edits',
      defaultTarget: {
        executor: 'agy-acp',
        runtimeSource: 'system-cli',
        modelId: 'gemini-4-neon',
      },
    });
    expect(
      (inherited.employee as { defaultTarget?: Record<string, unknown> }).defaultTarget?.providerId,
    ).not.toBe('deepseek');

    const explicit = await handleEmployeeHire(
      {
        teamId: 'team-alpha',
        name: 'Antigravity 显式权限',
        runtime: 'antigravity',
        model: 'gemini-4-neon',
        permissionMode: 'no-restrictions',
      },
      builtinDeps,
    );
    expect(explicit.success).toBe(true);
    // Explicit override is normalized in the builtin source runtime (`no-restrictions`
    // = full access family) before translating to Antigravity's native mode.
    expect(explicit.employee).toMatchObject({
      permissionMode: 'dangerously-skip-permissions',
      defaultTarget: {
        executor: 'agy-acp',
        runtimeSource: 'system-cli',
        modelId: 'gemini-4-neon',
      },
    });

    // Source Antigravity team: reasoningEffort='max' is cleaned to Codex 'xhigh'
    // and full access is translated to 'no-restrictions' during hire to Codex.
    const agyHome = await mkdtemp(join(tmpdir(), 'emp-src-agy-home-'));
    const agyWorkspace = await mkdtemp(join(tmpdir(), 'emp-src-agy-ws-'));
    tempDirs.push(agyHome, agyWorkspace);
    const agySaved: Array<Record<string, unknown>> = [];
    const agyDeps = {
      homeDir: agyHome,
      callerSessionId: 'caller-leader',
      sourceKind: 'internal-session' as const,
      resolveRegistry: vi.fn(async () => makeRegistry(agyWorkspace, {
        runtime: 'antigravity',
        runtimeConfig: {
          source: 'system-cli',
          model: 'gemini-4-neon-medium',
          reasoningEffort: 'max',
          permissionMode: 'dangerously-skip-permissions',
        },
      })),
      saveMetadata: vi.fn(async (meta: unknown) => {
        agySaved.push(meta as Record<string, unknown>);
      }),
    };
    const toCodex = await handleEmployeeHire(
      { teamId: 'team-alpha', name: 'Codex 清理继承', runtime: 'codex', model: 'gpt-6.3-astra' },
      agyDeps,
    );
    expect(toCodex.success).toBe(true);
    expect(toCodex.employee).toMatchObject({
      permissionMode: 'no-restrictions',
      defaultTarget: {
        executor: 'system-codex',
        runtimeSource: 'system-cli',
        modelId: 'gpt-6.3-astra',
        reasoningEffort: 'xhigh',
      },
    });
    expect(agySaved[agySaved.length - 1]).toMatchObject({
      runtime: 'codex',
      permissionMode: 'no-restrictions',
      reasoningEffort: 'xhigh',
    });
  });

  it('resolves employee-level heterogeneous overrides in resolveSessionConfig when session snapshot is absent', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'emp-cfg-ws-'));
    tempDirs.push(workspace);
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, 'README.md'), 'ok');

    const teamAgent = {
      id: 'team-alpha',
      name: 'Alpha',
      runtime: 'builtin',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      permissionMode: 'auto',
    } as AgentConfig;

    const resolved = resolveSessionConfig(null, teamAgent, undefined, 'owned', {
      employeeOverride: {
        runtime: 'codex',
        model: 'gpt-5.3-codex',
        permissionMode: 'full-auto',
      },
    });
    expect(resolved.runtime).toBe('codex');
    expect(resolved.runtimeSource).toBe('system-cli');
    expect(resolved.model).toBe('gpt-5.3-codex');
    expect(resolved.permissionMode).toBe('full-auto');
    expect(resolved.providerId).toBeUndefined();
  });

  it('syncs bound EmployeeRecord.name when active session is renamed, keeps archived sessions untouched, and protects user-named employees from auto-title overwrites', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-rename-sync-'));
    tempDirs.push(homeDir);

    const now = '2026-12-08T10:45:23.511Z';
    upsertEmployee(
      {
        id: 'sess-butler',
        teamAgentId: 'team-butlers',
        name: '邮箱管家身份确认与报到',
        activeSessionId: 'sess-butler',
        archivedSessionIds: ['sess-butler-old'],
        createdAt: now,
        updatedAt: now,
      },
      { homeDir },
    );

    // 1. Standalone / unbound session is a no-op and returns null
    expect(syncEmployeeNameForSession('sess-standalone', 'Standalone Title', { homeDir })).toBeNull();

    // 2. Renaming an archived turn does NOT alter the employee's active name
    expect(syncEmployeeNameForSession('sess-butler-old', 'Archived Turn Title', { homeDir })).toBeNull();
    expect(getEmployeeById('sess-butler', { homeDir })?.name).toBe('邮箱管家身份确认与报到');

    // 3. Explicit user rename of the active session updates employees.json durably
    const synced = syncEmployeeNameForSession('sess-butler', '邮箱管家', { homeDir });
    expect(synced?.name).toBe('邮箱管家');
    expect(readEmployees({ homeDir })[0]?.name).toBe('邮箱管家');

    // 4. Subsequent auto-title attempt with onlyIfDefaultOrMatches does NOT overwrite user name
    expect(
      syncEmployeeNameForSession('sess-butler', 'AI 自动生成标题', {
        homeDir,
        onlyIfDefaultOrMatches: '原始首句截断',
      }),
    ).toBeNull();
    expect(getEmployeeById('sess-butler', { homeDir })?.name).toBe('邮箱管家');

    // 5. Auto-title CAN refine an employee still carrying a default placeholder or matching previous title
    upsertEmployee(
      {
        id: 'sess-fresh',
        teamAgentId: 'team-butlers',
        name: 'New Chat',
        activeSessionId: 'sess-fresh',
        archivedSessionIds: [],
        createdAt: now,
        updatedAt: now,
      },
      { homeDir },
    );
    const refined = syncEmployeeNameForSession('sess-fresh', '日报汇总智能体', {
      homeDir,
      onlyIfDefaultOrMatches: 'New Chat',
    });
    expect(refined?.name).toBe('日报汇总智能体');
    expect(getEmployeeById('sess-fresh', { homeDir })?.name).toBe('日报汇总智能体');
  });

  it('writes Rust-compatible version field, blocks duplicate names within team, disambiguates auto titles, and heals legacy duplicates idempotently', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'emp-unique-'));
    const workspacePath = await mkdtemp(join(tmpdir(), 'emp-unique-ws-'));
    tempDirs.push(homeDir, workspacePath);

    const savedRows: { id: string }[] = [];
    const deps = {
      homeDir,
      callerSessionId: 'caller-1',
      sourceKind: 'internal-session' as const,
      resolveRegistry: vi.fn(async () => makeRegistry(workspacePath)),
      saveMetadata: vi.fn(async (meta: { id: string }) => {
        savedRows.push(meta);
        writeFileSync(join(homeDir, 'sessions.json'), JSON.stringify(savedRows));
      }),
    };

    // 1. Hire first employee and verify employees.json writes canonical version=1 without duplicate schemaVersion alias
    const first = await handleEmployeeHire(
      { teamId: 'team-alpha', name: 'Claude 顾问', reasoningEffort: 'high', permissionMode: 'smartAuto' },
      deps,
    );
    expect(first.success).toBe(true);
    const rawFile = JSON.parse(readFileSync(resolveEmployeesFilePath({ homeDir }), 'utf8')) as {
      version?: number;
      schemaVersion?: number;
    };
    expect(rawFile.version).toBe(1);
    expect(rawFile.schemaVersion).toBeUndefined();

    // 2. Duplicate hire in same team (whitespace + case insensitive) is rejected
    const dupHire = await handleEmployeeHire(
      { teamId: 'team-alpha', name: '  claude   顾问 ' },
      deps,
    );
    expect(dupHire.success).toBe(false);
    expect(dupHire.code).toBe('EMPLOYEE_NAME_DUPLICATE');
    expect(dupHire.error).toContain('当前团队已存在同名智能体');

    // 3. Hire second distinct employee and verify rename collision rejection + valid rename
    const second = await handleEmployeeHire(
      { teamId: 'team-alpha', name: 'GPT 顾问' },
      deps,
    );
    expect(second.success).toBe(true);
    const secondId = (second.employee as { id: string }).id;

    const dupRename = await handleEmployeeRename(
      { employeeId: secondId, name: 'CLAUDE 顾问' },
      { homeDir },
    );
    expect(dupRename.success).toBe(false);
    expect(dupRename.code).toBe('EMPLOYEE_NAME_DUPLICATE');

    const updateMetadata = vi.fn(async () => null);
    const okRename = await handleEmployeeRename(
      { employeeId: secondId, name: 'Gemini 顾问' },
      { homeDir, updateMetadata: updateMetadata as never },
    );
    expect(okRename.success).toBe(true);
    expect(getEmployeeById(secondId, { homeDir })?.name).toBe('Gemini 顾问');
    expect(updateMetadata).toHaveBeenCalledTimes(1);

    // 4. User session sync rejects duplicate; auto-title mode disambiguates to "(2)"
    const secondSessionId = getEmployeeById(secondId, { homeDir })!.activeSessionId;
    expect(() =>
      syncEmployeeNameForSession(secondSessionId, 'claude 顾问', { homeDir, mode: 'user' }),
    ).toThrow(DuplicateEmployeeNameError);

    const autoDisambiguated = syncEmployeeNameForSession(secondSessionId, 'Claude 顾问', {
      homeDir,
      onlyIfDefaultOrMatches: 'Gemini 顾问',
      mode: 'auto',
    });
    expect(autoDisambiguated?.name).toBe('Claude 顾问 (2)');

    // 5. Reset writes employees.json BEFORE saveMetadata and rolls back if saveMetadata throws
    const firstId = (first.employee as { id: string }).id;
    const beforeResetActive = getEmployeeById(firstId, { homeDir })!.activeSessionId;
    let employeesDuringSave: ReturnType<typeof readEmployees> = [];
    const resetRes = await handleEmployeeReset(
      { employeeId: firstId },
      {
        ...deps,
        acquireResetLease: leaseFor(beforeResetActive),
        saveMetadata: vi.fn(async (meta: { id: string }) => {
          employeesDuringSave = readEmployees({ homeDir });
          await deps.saveMetadata(meta);
        }),
      },
    );
    expect(resetRes.success).toBe(true);
    const rotated = employeesDuringSave.find((e) => e.id === firstId);
    expect(rotated?.activeSessionId).toBe(resetRes.activeSessionId);
    expect(rotated?.archivedSessionIds).toContain(beforeResetActive);

    // 6. Legacy duplicate names on disk heal idempotently keeping most recently updated
    await writeFile(
      resolveEmployeesFilePath({ homeDir }),
      JSON.stringify({
        schemaVersion: 1,
        employees: [
          {
            id: 'emp-old',
            teamAgentId: 'team-heal',
            name: 'Claude 顾问',
            activeSessionId: 's-old',
            archivedSessionIds: [],
            createdAt: '2026-12-08T00:00:00Z',
            updatedAt: '2026-12-09T00:00:00Z',
          },
          {
            id: 'emp-new',
            teamAgentId: 'team-heal',
            name: 'Claude 顾问',
            activeSessionId: 's-new',
            archivedSessionIds: [],
            createdAt: '2026-12-08T00:00:00Z',
            updatedAt: '2026-12-12T00:00:00Z',
          },
        ],
      }),
      'utf8',
    );
    const healed = readEmployees({ homeDir });
    expect(healed.find((e) => e.id === 'emp-new')?.name).toBe('Claude 顾问');
    expect(healed.find((e) => e.id === 'emp-old')?.name).toBe('Claude 顾问 (2)');
    const rawAfterFirstRead = readFileSync(resolveEmployeesFilePath({ homeDir }), 'utf8');
    expect(readEmployees({ homeDir }).length).toBe(2);
    expect(readFileSync(resolveEmployeesFilePath({ homeDir }), 'utf8')).toBe(rawAfterFirstRead);
  });

  it('tombstones deleted session, removes bound employee, and hard-rejects subsequent show/send/reset', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'agenteam-emp-tombstone-'));
    tempDirs.push(homeDir);
    const now = '2026-12-12T10:00:00.000Z';

    upsertEmployee(
      {
        id: 'emp-ghost',
        teamAgentId: 'team-advisory',
        name: '旧 Claude 顾问',
        activeSessionId: 'sess-ghost',
        archivedSessionIds: ['sess-ghost-old'],
        createdAt: now,
        updatedAt: now,
      },
      { homeDir },
    );
    upsertEmployee(
      {
        id: 'emp-active',
        teamAgentId: 'team-advisory',
        name: '新 Claude 顾问',
        activeSessionId: 'sess-active',
        archivedSessionIds: [],
        createdAt: now,
        updatedAt: now,
      },
      { homeDir },
    );

    const { removedEmployee } = tombstoneDeletedSession('sess-ghost', { homeDir });
    expect(removedEmployee?.id).toBe('emp-ghost');
    expect(isEmployeeDeleted('emp-ghost', { homeDir })).toBe(true);
    expect(isSessionDeleted('sess-ghost', { homeDir })).toBe(true);
    expect(isSessionDeleted('sess-ghost-old', { homeDir })).toBe(true);

    // Subsequent writeEmployees must preserve existing tombstones.
    writeEmployees(readEmployees({ homeDir }), { homeDir });
    expect(isEmployeeDeleted('emp-ghost', { homeDir })).toBe(true);
    expect(isSessionDeleted('sess-ghost', { homeDir })).toBe(true);

    // Listing only exposes live employees.
    const listed = handleEmployeeList({ teamId: 'team-advisory' }, { homeDir });
    expect(listed.success).toBe(true);
    expect((listed.data as Array<{ id: string }>).map((e) => e.id)).toEqual(['emp-active']);

    // Show, send, and reset hard-reject the deleted employee with EMPLOYEE_DELETED.
    const shown = await handleEmployeeShow({ employeeId: 'emp-ghost' }, { homeDir });
    expect(shown.success).toBe(false);
    expect(shown.code).toBe('EMPLOYEE_DELETED');

    const sendInbox = vi.fn();
    const sent = await handleEmployeeSend(
      { employeeId: 'emp-ghost', prompt: 'hello' },
      { callerSessionId: 'caller-1', sourceKind: 'external-cli', homeDir, sendInbox },
    );
    expect(sent.success).toBe(false);
    expect(sent.code).toBe('EMPLOYEE_DELETED');
    expect(sendInbox).not.toHaveBeenCalled();

    const resetRes = await handleEmployeeReset(
      { employeeId: 'emp-ghost' },
      { callerSessionId: 'caller-1', sourceKind: 'external-cli', homeDir },
    );
    expect(resetRes.success).toBe(false);
    expect(resetRes.code).toBe('EMPLOYEE_DELETED');
  });

  it('handleEmployeeRemove removes employee, tombstones all sessions, and deletes underlying sessions', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'agenteam-emp-remove-'));
    tempDirs.push(homeDir);
    const now = '2026-12-12T10:00:00.000Z';

    upsertEmployee(
      {
        id: 'emp-rm',
        teamAgentId: 'team-advisory',
        name: '待移除智能体',
        activeSessionId: 'sess-rm-2',
        archivedSessionIds: ['sess-rm-1'],
        createdAt: now,
        updatedAt: now,
      },
      { homeDir },
    );

    const deleteSessionMock = vi.fn().mockResolvedValue({ deleted: true });
    const removed = await handleEmployeeRemove(
      { employeeId: 'emp-rm' },
      { homeDir, deleteSession: deleteSessionMock },
    );
    expect(removed.success).toBe(true);
    expect(removed.removed).toBe(true);
    expect(removed.removedSessionIds).toEqual(['sess-rm-2', 'sess-rm-1']);
    expect(deleteSessionMock).toHaveBeenCalledTimes(2);
    expect(deleteSessionMock).toHaveBeenNthCalledWith(1, 'sess-rm-2', { kind: 'user-delete' });
    expect(deleteSessionMock).toHaveBeenNthCalledWith(2, 'sess-rm-1', { kind: 'user-delete' });
    expect(isEmployeeDeleted('emp-rm', { homeDir })).toBe(true);
    expect(isSessionDeleted('sess-rm-1', { homeDir })).toBe(true);
    expect(isSessionDeleted('sess-rm-2', { homeDir })).toBe(true);

    // Second remove returns EMPLOYEE_DELETED.
    const second = await handleEmployeeRemove({ employeeId: 'emp-rm' }, { homeDir });
    expect(second.success).toBe(false);
    expect(second.code).toBe('EMPLOYEE_DELETED');
  });

  it('allows renaming continuation tail back to original name after rebind or with folded predecessor ghost, while rejecting real same-team duplicate', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'agenteam-emp-continuation-rename-'));
    tempDirs.push(homeDir);
    const now = '2026-12-12T10:00:00.000Z';

    // Case A: After rebind, activeSessionId is sess-2 and sess-1 is archived.
    upsertEmployee(
      {
        id: 'emp-gpt',
        teamAgentId: 'team-advisory',
        name: 'GPT 高级顾问',
        activeSessionId: 'sess-2',
        archivedSessionIds: ['sess-1'],
        createdAt: now,
        updatedAt: now,
      },
      { homeDir },
    );
    upsertEmployee(
      {
        id: 'emp-peer',
        teamAgentId: 'team-advisory',
        name: 'Claude 资深架构师',
        activeSessionId: 'sess-peer',
        archivedSessionIds: [],
        createdAt: now,
        updatedAt: now,
      },
      { homeDir },
    );

    expect(() =>
      assertUniqueEmployeeNameForSessionRename('sess-2', 'GPT 高级顾问', { homeDir }),
    ).not.toThrow();
    const syncedSelf = syncEmployeeNameForSession('sess-2', 'GPT 高级顾问', {
      homeDir,
      mode: 'user',
    });
    expect(syncedSelf?.name).toBe('GPT 高级顾问');

    // Colliding with another real visible teammate still throws DuplicateEmployeeNameError (409).
    expect(() =>
      assertUniqueEmployeeNameForSessionRename('sess-2', 'Claude 资深架构师', { homeDir }),
    ).toThrow(DuplicateEmployeeNameError);

    // Case B: Even if a legacy folded predecessor ghost record still exists in employees.json,
    // sessions.json marks sess-legacy-1 as continued by sess-legacy-2, so renaming sess-legacy-2
    // back to the original name must succeed without 409 deadlock.
    writeFileSync(
      join(homeDir, 'sessions.json'),
      JSON.stringify([
        {
          id: 'sess-legacy-1',
          agentId: 'team-advisory',
          title: '历史顾问',
          lastActiveAt: now,
        },
        {
          id: 'sess-legacy-2',
          agentId: 'team-advisory',
          title: '历史顾问 (2)',
          continuationOf: { sessionId: 'sess-legacy-1', at: now },
          lastActiveAt: now,
        },
      ]),
      'utf8',
    );
    upsertEmployee(
      {
        id: 'emp-legacy-1',
        teamAgentId: 'team-advisory',
        name: '历史顾问',
        activeSessionId: 'sess-legacy-1',
        archivedSessionIds: [],
        createdAt: now,
        updatedAt: now,
      },
      { homeDir },
    );
    upsertEmployee(
      {
        id: 'sess-legacy-2',
        teamAgentId: 'team-advisory',
        name: '历史顾问 (2)',
        activeSessionId: 'sess-legacy-2',
        archivedSessionIds: [],
        createdAt: now,
        updatedAt: now,
      },
      { homeDir },
    );

    expect(() =>
      assertUniqueEmployeeNameForSessionRename('sess-legacy-2', '历史顾问', { homeDir }),
    ).not.toThrow();
    const renamedTail = syncEmployeeNameForSession('sess-legacy-2', '历史顾问', {
      homeDir,
      mode: 'user',
    });
    expect(renamedTail?.name).toBe('历史顾问');
  });

  it('inherits fullAgency across all 4 runtimes despite stale runtimeConfig.permissionMode="auto" and writes Rust-compatible employees.json', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'agenteam-emp-dirty-perm-'));
    const workspacePath = await mkdtemp(join(tmpdir(), 'agenteam-emp-dirty-perm-ws-'));
    tempDirs.push(homeDir, workspacePath);

    const dirtyTeamRegistry = makeRegistry(workspacePath, {
      runtime: 'antigravity',
      permissionMode: 'fullAgency',
      runtimeConfig: {
        model: 'gemini-4-neon-medium',
        permissionMode: 'auto', // stale dirty value that must NOT override fullAgency
      },
    });

    const savedMetas: Array<{ id: string; permissionMode?: string; runtime?: string }> = [];
    const deps = {
      homeDir,
      callerSessionId: 'caller-leader',
      sourceKind: 'internal-session' as const,
      resolveRegistry: vi.fn(async () => dirtyTeamRegistry),
      saveMetadata: vi.fn(async (meta: { id: string; permissionMode?: string; runtime?: string }) => {
        savedMetas.push(meta);
      }),
    };

    const cases: Array<{
      name: string;
      runtime: 'builtin' | 'codex' | 'claude-code' | 'antigravity';
      providerId?: string;
      model?: string;
      expectedPerm: string;
    }> = [
      { name: '音视频管家', runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-flash', expectedPerm: 'fullAgency' },
      { name: 'Codex 专家', runtime: 'codex', model: 'gpt-5.3-codex', expectedPerm: 'no-restrictions' },
      { name: 'Claude 专家', runtime: 'claude-code', model: 'claude-sonnet-4-5', expectedPerm: 'bypassPermissions' },
      { name: 'Agy 专家', runtime: 'antigravity', model: 'gemini-4-neon-medium', expectedPerm: 'dangerously-skip-permissions' },
    ];

    for (const item of cases) {
      const res = await handleEmployeeHire(
        {
          teamId: 'team-alpha',
          name: item.name,
          runtime: item.runtime,
          ...(item.providerId ? { providerId: item.providerId } : {}),
          ...(item.model ? { model: item.model } : {}),
        },
        deps,
      );
      expect(res.success).toBe(true);
      const emp = res.employee as {
        activeSessionId: string;
        permissionMode?: string;
        defaultTarget?: Record<string, unknown>;
      };
      expect(emp.permissionMode).toBe(item.expectedPerm);
      const savedMeta = savedMetas.find((m) => m.id === emp.activeSessionId);
      expect(savedMeta?.runtime).toBe(item.runtime);
      expect(savedMeta?.permissionMode).toBe(item.expectedPerm);
    }

    // Verify on-disk employees.json has canonical `version: 1` (no `schemaVersion` alias conflict)
    // and normalized `defaultTarget` carrying both runtime/model and executor/modelId fields.
    const rawDisk = JSON.parse(readFileSync(resolveEmployeesFilePath({ homeDir }), 'utf8')) as {
      version?: number;
      schemaVersion?: number;
      employees: Array<{ name: string; permissionMode?: string; defaultTarget?: Record<string, unknown> }>;
    };
    expect(rawDisk.version).toBe(1);
    expect('schemaVersion' in rawDisk).toBe(false);
    const builtinEmp = rawDisk.employees.find((e) => e.name === '音视频管家');
    expect(builtinEmp?.permissionMode).toBe('fullAgency');
    expect(builtinEmp?.defaultTarget?.runtime).toBe('builtin');
    expect(builtinEmp?.defaultTarget?.model).toBe('deepseek-flash');
    expect(builtinEmp?.defaultTarget?.providerId).toBe('deepseek');
  });

  it('translates all 4 builtin permission levels (plan / auto=ask / smartAuto / fullAgency) accurately across all 4 runtimes', async () => {
    const matrix: Array<{
      builtinMode: 'plan' | 'auto' | 'smartAuto' | 'fullAgency';
      expected: Record<'builtin' | 'codex' | 'claude-code' | 'antigravity', string>;
    }> = [
      {
        builtinMode: 'plan',
        expected: {
          builtin: 'plan',
          codex: 'suggest',
          'claude-code': 'plan',
          antigravity: 'plan',
        },
      },
      {
        builtinMode: 'auto', // builtin 'auto' = Ask/请求批准 (canonical 'ask'), NOT smart auto-approve
        expected: {
          builtin: 'auto',
          codex: 'auto-edit',
          'claude-code': 'acceptEdits',
          antigravity: 'accept-edits',
        },
      },
      {
        builtinMode: 'smartAuto', // builtin 'smartAuto' = 智能批准 (canonical 'auto')
        expected: {
          builtin: 'smartAuto',
          codex: 'full-auto',
          'claude-code': 'auto',
          antigravity: 'auto',
        },
      },
      {
        builtinMode: 'fullAgency',
        expected: {
          builtin: 'fullAgency',
          codex: 'no-restrictions',
          'claude-code': 'bypassPermissions',
          antigravity: 'dangerously-skip-permissions',
        },
      },
    ];

    const runtimes = ['builtin', 'codex', 'claude-code', 'antigravity'] as const;
    for (const row of matrix) {
      const homeDir = await mkdtemp(join(tmpdir(), `agenteam-emp-matrix-${row.builtinMode}-`));
      const workspacePath = await mkdtemp(join(tmpdir(), `agenteam-emp-matrix-ws-${row.builtinMode}-`));
      tempDirs.push(homeDir, workspacePath);

      const agentForTest = {
        runtime: 'builtin' as const,
        permissionMode: row.builtinMode,
      };
      for (const rt of runtimes) {
        expect(resolveInheritedAgentPermissionMode(agentForTest, rt)).toBe(row.expected[rt]);
      }

      const savedMetas: Array<{ id: string; permissionMode?: string }> = [];
      const registry = makeRegistry(workspacePath, {
        runtime: 'builtin',
        permissionMode: row.builtinMode,
      });
      const deps = {
        homeDir,
        callerSessionId: 'caller-leader',
        sourceKind: 'internal-session' as const,
        resolveRegistry: vi.fn(async () => registry),
        saveMetadata: vi.fn(async (meta: { id: string; permissionMode?: string }) => {
          savedMetas.push(meta);
        }),
      };

      for (const rt of runtimes) {
        const res = await handleEmployeeHire(
          {
            teamId: 'team-alpha',
            name: `Agent-${row.builtinMode}-${rt}`,
            runtime: rt,
            ...(rt === 'builtin'
              ? { providerId: 'deepseek', model: 'deepseek-flash' }
              : rt === 'codex'
                ? { model: 'gpt-5.3-codex' }
                : rt === 'claude-code'
                  ? { model: 'claude-sonnet-4-5' }
                  : { model: 'gemini-4-neon-medium' }),
          },
          deps,
        );
        expect(res.success).toBe(true);
        const emp = res.employee as { activeSessionId: string; permissionMode?: string };
        expect(emp.permissionMode).toBe(row.expected[rt]);
        expect(savedMetas.find((m) => m.id === emp.activeSessionId)?.permissionMode).toBe(row.expected[rt]);
      }
    }
  });

  it('writeEmployeesStore output matches shared TS-Rust interop golden fixture byte-for-byte', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'agenteam-emp-fixture-'));
    tempDirs.push(homeDir);

    writeEmployeesStore(
      {
        version: 1,
        employees: [
          {
            id: 'emp-c40eb81f',
            teamAgentId: 'e78afa18-03a5-460b-9925-792f011d2b06',
            name: '音视频管家',
            roleTitle: '音视频下载与语音转写',
            defaultTarget: {
              executor: 'claude-sdk',
              providerId: 'deepseek',
              modelId: 'deepseek-flash',
              reasoningEffort: 'medium',
            } as unknown as Parameters<typeof upsertEmployee>[0]['defaultTarget'],
            permissionMode: 'smartAuto',
            activeSessionId: '5a44deef-1c81-4075-b096-74131fc67199',
            archivedSessionIds: [],
            createdAt: '2026-12-12T16:53:05.130Z',
            updatedAt: '2026-12-12T16:53:05.130Z',
          },
          {
            id: 'emp-a91fd302',
            teamAgentId: 'e78afa18-03a5-460b-9925-792f011d2b06',
            name: '全自动研发',
            roleTitle: '后端工程师',
            defaultTarget: {
              executor: 'agy-acp',
              modelId: 'gemini-3-pro',
              reasoningEffort: 'high',
            } as unknown as Parameters<typeof upsertEmployee>[0]['defaultTarget'],
            permissionMode: 'dangerously-skip-permissions',
            activeSessionId: '8f22c9a1-7a4b-4e11-8d2e-1a991bc41201',
            archivedSessionIds: ['1b33a100-0000-4000-8000-000000000001'],
            createdAt: '2026-12-12T16:54:00.000Z',
            updatedAt: '2026-12-12T16:54:00.000Z',
          },
        ],
        deletedEmployeeIds: [],
        deletedSessionIds: [],
      },
      { homeDir },
    );

    const written = readFileSync(resolveEmployeesFilePath({ homeDir }), 'utf8').replace(/\r\n/g, '\n');
    const fixturePath = join(dirname(fileURLToPath(import.meta.url)), '__fixtures__', 'node_written_employees.json');
    const fixture = readFileSync(fixturePath, 'utf8').replace(/\r\n/g, '\n');
    expect(written).toBe(fixture);
  });

  it('retains reassignment without agentId only with unique persisted project evidence', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'agenteam-reassigned-'));
    tempDirs.push(homeDir);
    const dir = dirname(resolveEmployeesFilePath({ homeDir }));
    const session = createSessionMetadata('/work/', { employeeId: 'a' });
    expect(session).not.toHaveProperty('agentId');
    const employee = {
      id: 'b', name: 'B', teamAgentId: 'project', activeSessionId: session.id,
      archivedSessionIds: [], createdAt: session.createdAt, updatedAt: session.createdAt,
    };
    writeEmployeesStore({
      version: 1, employees: [employee], deletedEmployeeIds: ['a'], deletedSessionIds: [session.id],
    }, { homeDir });
    const project = { id: 'project', agentId: 'team', path: '/work' };
    const conflict = { id: 'new', agentId: 'other', path: '/work' };
    const read = (sessions: unknown[], projects = [project]) => {
      writeFileSync(join(dir, 'projects.json'), JSON.stringify(projects));
      writeFileSync(join(dir, 'sessions.json'), JSON.stringify(sessions));
      return readEmployees({ homeDir }).map((item) => item.id);
    };
    expect(read([session])).toEqual(['b']);
    expect(read([session])).toEqual(['b']);
    const explicit = { ...session, agentId: 'team' };
    expect(read([explicit])).toEqual(['b']);
    expect(read([explicit], [project, conflict])).toEqual([]);
    expect(read([session], [project, conflict])).toEqual([]);
    writeEmployees(readEmployees({ homeDir }), { homeDir });
    expect(read([session])).toEqual(['b']);
    expect(read([session], [conflict])).toEqual([]);
    expect(read([session, session])).toEqual([]);
    for (const agentId of [null, '', 42, 'other']) expect(read([{ ...session, agentId }])).toEqual([]);
    expect(readEmployeesStoreStrict({ homeDir }).employees[0].id).toBe('b');
    expect(readEmployeesStoreStrict({ homeDir }).deletedSessionIds).toEqual([session.id]);
  });

  it('requires proof of a different deleted owner before retaining a tombstoned desk', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'agenteam-emp-reassigned-'));
    tempDirs.push(homeDir);
    const now = new Date().toISOString();
    const dir = dirname(resolveEmployeesFilePath({ homeDir }));
    const employees = ['shared', 'direct', 'unknown', 'foreign', 'retired'].map((id) => ({
      id: 'desk-' + id, teamAgentId: 'project', name: id, activeSessionId: id,
      archivedSessionIds: [], createdAt: now, updatedAt: now,
    }));
    writeEmployeesStore({
      version: 1, employees, deletedEmployeeIds: ['old', 'desk-retired'],
      deletedSessionIds: employees.map((item) => item.activeSessionId),
    }, { homeDir });
    writeFileSync(join(dir, 'projects.json'), JSON.stringify([{ id: 'project', agentId: 'team', path: '/work' }]));
    writeFileSync(join(dir, 'sessions.json'), JSON.stringify(employees.map((item) => ({
      id: item.activeSessionId, agentDir: '/work', agentId: item.name === 'foreign' ? 'other' : 'team',
      employeeId: item.name === 'direct' ? item.id : item.name === 'unknown' ? undefined : 'old',
    }))));
    expect(readEmployees({ homeDir }).map((item) => item.id)).toEqual(['desk-shared']);
    expect(readEmployeesStoreStrict({ homeDir }).deletedSessionIds).toHaveLength(5);
  });

  it('keeps an archived session now active on a different desk', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'agenteam-emp-shared-'));
    tempDirs.push(homeDir);
    const now = new Date().toISOString();
    const record = { teamAgentId: 'team', createdAt: now, updatedAt: now };
    writeEmployees([
      { ...record, id: 'a', name: 'A', activeSessionId: 'old', archivedSessionIds: ['shared', 'past'] },
      { ...record, id: 'b', name: 'B', activeSessionId: 'shared', archivedSessionIds: [] },
    ], { homeDir });
    expect(removeEmployee('a', { homeDir })?.sessionIds).toEqual(['old', 'past']);
    expect(readEmployeesStoreStrict({ homeDir }).deletedSessionIds).toEqual(['old', 'past']);
  });

  it('refuses to overwrite corrupt employees.json on Node mutations (prevents roster wipe)', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'agenteam-emp-corrupt-guard-'));
    tempDirs.push(homeDir);
    const filePath = resolveEmployeesFilePath({ homeDir });
    const corruptRaw = '{"version": 1, "employees": [ BROKEN JSON';
    writeFileSync(filePath, corruptRaw, 'utf8');

    expect(() => readEmployeesStoreStrict({ homeDir })).toThrow(EmployeesStoreReadError);
    expect(() =>
      writeEmployees(
        [
          {
            id: 'emp-new',
            teamAgentId: 'team-alpha',
            name: '新智能体',
            activeSessionId: 'sess-new',
            archivedSessionIds: [],
            createdAt: '2026-12-12T00:00:00Z',
            updatedAt: '2026-12-12T00:00:00Z',
          },
        ],
        { homeDir },
      ),
    ).toThrow(EmployeesStoreReadError);
    expect(() =>
      upsertEmployee(
        {
          id: 'emp-new',
          teamAgentId: 'team-alpha',
          name: '新智能体',
          activeSessionId: 'sess-new',
          archivedSessionIds: [],
          createdAt: '2026-12-12T00:00:00Z',
          updatedAt: '2026-12-12T00:00:00Z',
        },
        { homeDir },
      ),
    ).toThrow(EmployeesStoreReadError);
    expect(() => removeEmployee('emp-any', { homeDir })).toThrow(EmployeesStoreReadError);

    // Original file on disk must remain untouched (no wipe to empty roster).
    expect(readFileSync(filePath, 'utf8')).toBe(corruptRaw);
  });

  it('inherits global config.defaultPermissionMode=fullAgency on employee/hire when agent.permissionMode is unset and runtimeConfig.permissionMode has legacy "auto" (all 4 runtimes + explicit precedence)', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'agenteam-emp-global-default-perm-'));
    const workspacePath = await mkdtemp(join(tmpdir(), 'agenteam-emp-global-default-perm-ws-'));
    tempDirs.push(homeDir, workspacePath);

    // 1) Core repro + 4 runtimes: antigravity team with unset agent.permissionMode
    //    and legacy runtimeConfig.permissionMode='auto', under global defaultPermissionMode='fullAgency'
    const savedMetas: Array<{ id: string; permissionMode?: string }> = [];
    const dirtyAutoRegistry = makeRegistry(
      workspacePath,
      {
        runtime: 'antigravity',
        permissionMode: undefined,
        runtimeConfig: {
          model: 'gemini-4-neon-medium',
          permissionMode: 'auto',
        },
      },
      { defaultPermissionMode: 'fullAgency' },
    );
    const deps = {
      homeDir,
      callerSessionId: 'caller-leader',
      sourceKind: 'internal-session' as const,
      resolveRegistry: vi.fn(async () => dirtyAutoRegistry),
      saveMetadata: vi.fn(async (meta: { id: string; permissionMode?: string }) => {
        savedMetas.push(meta);
      }),
    };

    const cases = [
      {
        name: 'DeepSeek-Builtin',
        runtime: 'builtin' as const,
        extra: { providerId: 'deepseek', model: 'deepseek-flash' },
        expected: 'fullAgency',
      },
      {
        name: 'Agy-Worker',
        runtime: 'antigravity' as const,
        extra: { model: 'gemini-4-neon-medium' },
        expected: 'dangerously-skip-permissions',
      },
      {
        name: 'Claude-Worker',
        runtime: 'claude-code' as const,
        extra: { model: 'claude-sonnet-4-5' },
        expected: 'bypassPermissions',
      },
      {
        name: 'Codex-Worker',
        runtime: 'codex' as const,
        extra: { model: 'gpt-5.3-codex' },
        expected: 'no-restrictions',
      },
    ];

    for (const item of cases) {
      const res = await handleEmployeeHire(
        {
          teamId: 'team-alpha',
          name: item.name,
          runtime: item.runtime,
          ...item.extra,
        },
        deps,
      );
      expect(res.success).toBe(true);
      const emp = res.employee as { activeSessionId: string; permissionMode?: string };
      expect(emp.permissionMode).toBe(item.expected);
      const savedMeta = savedMetas.find((m) => m.id === emp.activeSessionId);
      expect(savedMeta?.permissionMode).toBe(item.expected);
    }

    // 2) Explicit team agent.permissionMode='plan' still takes precedence over global fullAgency
    //    and stale runtimeConfig.permissionMode='auto' on both cross-runtime (builtin) and same-runtime (antigravity / claude-code)
    const planRegistry = makeRegistry(
      workspacePath,
      {
        runtime: 'antigravity',
        permissionMode: 'plan',
        runtimeConfig: { model: 'gemini-4-neon-medium', permissionMode: 'auto' },
      },
      { defaultPermissionMode: 'fullAgency' },
    );
    const planRes = await handleEmployeeHire(
      {
        teamId: 'team-alpha',
        name: 'Plan-Inherited',
        runtime: 'builtin',
        providerId: 'deepseek',
        model: 'deepseek-flash',
      },
      { ...deps, resolveRegistry: vi.fn(async () => planRegistry) },
    );
    expect(planRes.success).toBe(true);
    const planEmp = planRes.employee as { activeSessionId: string; permissionMode?: string };
    expect(planEmp.permissionMode).toBe('plan');
    expect(savedMetas.find((m) => m.id === planEmp.activeSessionId)?.permissionMode).toBe('plan');

    const sameRuntimeAgyPlanRes = await handleEmployeeHire(
      {
        teamId: 'team-alpha',
        name: 'Plan-SameRuntime-Agy',
        runtime: 'antigravity',
        model: 'gemini-4-neon-medium',
      },
      { ...deps, resolveRegistry: vi.fn(async () => planRegistry) },
    );
    expect(sameRuntimeAgyPlanRes.success).toBe(true);
    const sameRuntimeAgyPlanEmp = sameRuntimeAgyPlanRes.employee as { activeSessionId: string; permissionMode?: string };
    expect(sameRuntimeAgyPlanEmp.permissionMode).toBe('plan');
    expect(savedMetas.find((m) => m.id === sameRuntimeAgyPlanEmp.activeSessionId)?.permissionMode).toBe('plan');

    const claudePlanRegistry = makeRegistry(
      workspacePath,
      {
        runtime: 'claude-code',
        permissionMode: 'plan',
        runtimeConfig: { model: 'claude-sonnet-4-5', permissionMode: 'auto' },
      },
      { defaultPermissionMode: 'fullAgency' },
    );
    const sameRuntimeClaudePlanRes = await handleEmployeeHire(
      {
        teamId: 'team-alpha',
        name: 'Plan-SameRuntime-Claude',
        runtime: 'claude-code',
        model: 'claude-sonnet-4-5',
      },
      { ...deps, resolveRegistry: vi.fn(async () => claudePlanRegistry) },
    );
    expect(sameRuntimeClaudePlanRes.success).toBe(true);
    const sameRuntimeClaudePlanEmp = sameRuntimeClaudePlanRes.employee as { activeSessionId: string; permissionMode?: string };
    expect(sameRuntimeClaudePlanEmp.permissionMode).toBe('plan');
    expect(savedMetas.find((m) => m.id === sameRuntimeClaudePlanEmp.activeSessionId)?.permissionMode).toBe('plan');

    // 2b) resolveSessionConfig inherits global defaultPermissionMode on legacy snapshotless sessions
    const legacyResolvedAgy = resolveSessionConfig(
      null,
      {
        id: 'team-alpha',
        name: 'Alpha Team',
        workspacePath,
        enabled: false,
        runtime: 'antigravity',
        permissionMode: undefined,
        runtimeConfig: { model: 'gemini-4-neon-medium', permissionMode: 'auto' },
      } as unknown as AgentConfig,
      undefined,
      'owned',
      { defaultPermissionMode: 'fullAgency' },
    );
    expect(legacyResolvedAgy.permissionMode).toBe('dangerously-skip-permissions');

    const legacyResolvedBuiltin = resolveSessionConfig(
      {
        id: 'legacy-builtin-sess',
        agentDir: workspacePath,
        title: 'Legacy Builtin',
        createdAt: '2026-12-15T00:00:00.000Z',
        lastActiveAt: '2026-12-15T00:00:00.000Z',
        runtime: 'builtin',
      },
      {
        id: 'team-alpha',
        name: 'Alpha Team',
        workspacePath,
        enabled: false,
        runtime: 'antigravity',
        permissionMode: undefined,
        runtimeConfig: { model: 'gemini-4-neon-medium', permissionMode: 'auto' },
      } as unknown as AgentConfig,
      undefined,
      'owned',
      { defaultPermissionMode: 'fullAgency' },
    );
    expect(legacyResolvedBuiltin.permissionMode).toBe('fullAgency');

    // 3) Explicit caller --permission-mode always has highest precedence
    const explicitRes = await handleEmployeeHire(
      {
        teamId: 'team-alpha',
        name: 'Explicit-Plan',
        runtime: 'builtin',
        providerId: 'deepseek',
        model: 'deepseek-flash',
        permissionMode: 'plan',
      },
      deps,
    );
    expect(explicitRes.success).toBe(true);
    const explicitEmp = explicitRes.employee as { activeSessionId: string; permissionMode?: string };
    expect(explicitEmp.permissionMode).toBe('plan');
    expect(savedMetas.find((m) => m.id === explicitEmp.activeSessionId)?.permissionMode).toBe('plan');
  });

  it('reproduces and prevents self-collision when Rust migration promotes the newly started session during employee hire --prompt --persona', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'agenteam-emp-self-collide-home-'));
    const workspacePath = await mkdtemp(join(tmpdir(), 'agenteam-emp-self-collide-ws-'));
    tempDirs.push(homeDir, workspacePath);
    const registry = makeRegistry(workspacePath, { runtime: 'antigravity', model: 'gemini-4-neon' });
    const startedSessionId = 'sess-agy-hire-race-001';

    const startSession = vi.fn(async (_caller, req) => {
      // Simulate Rust `ensure_migrated_in_dir` racing during the multi-second CLI startup
      // window and auto-promoting the freshly written session into a bare ghost record
      // (`id == activeSessionId == startedSessionId`, same name, no roleTitle/defaultTarget/permissionMode).
      upsertEmployee(
        {
          id: startedSessionId,
          teamAgentId: 'team-alpha',
          name: String(req.title ?? '验收助理'),
          activeSessionId: startedSessionId,
          archivedSessionIds: [],
          createdAt: '2026-12-15T14:00:00.000Z',
          updatedAt: '2026-12-15T14:00:00.000Z',
        },
        { homeDir },
      );
      return {
        status: 202,
        response: {
          accepted: true,
          asynchronous: true,
          replyBack: false,
          sessionId: startedSessionId,
          messageId: 'msg-race-001',
        },
      };
    });

    const hired = await handleEmployeeHire(
      {
        teamId: 'team-alpha',
        name: '验收助理',
        roleTitle: '验收统筹与台账记录助理',
        runtime: 'antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'medium',
        permissionMode: 'dangerously-skip-permissions',
        persona: '# 验收助理\n负责四锁验收与台账维护。',
        prompt: '请初始化验收台账。',
      },
      {
        callerSessionId: 'leader-sess',
        sourceKind: 'external-cli',
        homeDir,
        resolveRegistry: vi.fn(async () => registry),
        startSession: startSession as unknown as Parameters<typeof handleEmployeeHire>[1]['startSession'],
      },
    );

    expect(hired.success).toBe(true);
    const emp = hired.employee as {
      id: string;
      name: string;
      roleTitle?: string;
      permissionMode?: string;
      activeSessionId: string;
      defaultTarget?: { executor?: string; modelId?: string; reasoningEffort?: string };
    };
    expect(emp.id).toMatch(/^emp-/);
    expect(emp.activeSessionId).toBe(startedSessionId);
    expect(emp.roleTitle).toBe('验收统筹与台账记录助理');
    expect(emp.permissionMode).toBe('dangerously-skip-permissions');
    expect(emp.defaultTarget?.executor).toBe('agy-acp');
    expect(emp.defaultTarget?.modelId).toBe('gemini-4-neon');
    expect(emp.defaultTarget?.reasoningEffort).toBe('medium');

    // Only one employee exists in the team (bare ghost record upgraded/replaced in place).
    const listed = readEmployees({ homeDir }).filter((item) => item.teamAgentId === 'team-alpha');
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(emp.id);
    expect(listed[0]?.activeSessionId).toBe(startedSessionId);
    expect((listed[0]?.defaultTarget as Record<string, unknown> | undefined)?.runtime).toBe('antigravity');
    expect((listed[0]?.defaultTarget as Record<string, unknown> | undefined)?.model).toBe('gemini-4-neon');

    // `employee show` reads back matching persona under the real employeeId.
    const shown = await handleEmployeeShow(
      { employeeId: emp.id },
      { homeDir, resolveRegistry: vi.fn(async () => registry) },
    );
    expect(shown.success).toBe(true);
    expect((shown.data as { persona?: { present?: boolean } })?.persona?.present).toBe(true);
  });

  it('covers all 4 runtimes x (with/without prompt x with/without persona) with consistent employee show readback', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'agenteam-emp-4rt-home-'));
    const workspacePath = await mkdtemp(join(tmpdir(), 'agenteam-emp-4rt-ws-'));
    tempDirs.push(homeDir, workspacePath);
    const registry = makeRegistry(workspacePath, { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-flash' });

    const matrix = [
      { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-flash', permissionMode: 'fullAgency' },
      { runtime: 'claude-code', model: 'claude-sonnet-4-5', permissionMode: 'bypassPermissions' },
      { runtime: 'codex', model: 'gpt-5.4', permissionMode: 'no-restrictions' },
      { runtime: 'antigravity', model: 'gemini-4-neon', permissionMode: 'dangerously-skip-permissions' },
    ] as const;

    let seq = 0;
    for (const rt of matrix) {
      for (const withPrompt of [false, true]) {
        for (const withPersona of [false, true]) {
          seq += 1;
          const empName = `${rt}-p${withPrompt ? 1 : 0}-id${withPersona ? 1 : 0}-${seq}`;
          const roleTitle = `Role-${rt}-${seq}`;
          const sessionId = `sess-${rt}-${seq}`;
          const savedMetas: Array<Record<string, unknown>> = [];

          const startSession = vi.fn(async (_caller, req) => {
            // Even if Rust migration promotes this session mid-flight, hire must succeed cleanly.
            upsertEmployee(
              {
                id: sessionId,
                teamAgentId: 'team-alpha',
                name: String(req.title ?? empName),
                activeSessionId: sessionId,
                archivedSessionIds: [],
                createdAt: '2026-12-15T14:00:00.000Z',
                updatedAt: '2026-12-15T14:00:00.000Z',
              },
              { homeDir },
            );
            return {
              status: 202,
              response: {
                accepted: true,
                asynchronous: true,
                replyBack: false,
                sessionId,
                messageId: `msg-${seq}`,
              },
            };
          });

          const res = await handleEmployeeHire(
            {
              teamId: 'team-alpha',
              name: empName,
              roleTitle,
              runtime: rt.runtime,
              ...('providerId' in rt ? { providerId: rt.providerId } : {}),
              model: rt.model,
              reasoningEffort: 'medium',
              permissionMode: rt.permissionMode,
              ...(withPersona ? { persona: `# ${empName}\nPersona body ${seq}` } : {}),
              ...(withPrompt ? { prompt: `Start prompt ${seq}` } : {}),
            },
            {
              callerSessionId: 'leader-sess',
              sourceKind: 'external-cli',
              homeDir,
              resolveRegistry: vi.fn(async () => registry),
              startSession: startSession as unknown as Parameters<typeof handleEmployeeHire>[1]['startSession'],
              saveMetadata: vi.fn((meta: unknown) => {
                savedMetas.push(meta as Record<string, unknown>);
              }) as unknown as Parameters<typeof handleEmployeeHire>[1]['saveMetadata'],
            },
          );

          expect(res.success).toBe(true);
          const emp = res.employee as {
            id: string;
            name: string;
            roleTitle?: string;
            permissionMode?: string;
            activeSessionId: string;
            defaultTarget?: { executor?: string; modelId?: string; reasoningEffort?: string };
          };
          expect(emp.name).toBe(empName);
          expect(emp.roleTitle).toBe(roleTitle);
          expect(emp.permissionMode).toBe(rt.permissionMode);
          expect(emp.defaultTarget?.modelId).toBe(rt.model);
          expect(emp.defaultTarget?.reasoningEffort).toBe('medium');

          const persisted = getEmployeeById(emp.id, { homeDir });
          expect(persisted?.roleTitle).toBe(roleTitle);
          expect(persisted?.permissionMode).toBe(rt.permissionMode);
          expect((persisted?.defaultTarget as Record<string, unknown> | undefined)?.runtime).toBe(rt.runtime);
          expect((persisted?.defaultTarget as Record<string, unknown> | undefined)?.model).toBe(rt.model);

          if (!withPrompt) {
            expect(savedMetas).toHaveLength(1);
            expect(savedMetas[0]?.employeeId).toBe(emp.id);
            expect(savedMetas[0]?.title).toBe(empName);
          } else {
            expect(emp.activeSessionId).toBe(sessionId);
            expect(startSession).toHaveBeenCalledTimes(1);
            expect(startSession).toHaveBeenCalledWith(
              'leader-sess',
              expect.objectContaining({
                agentId: 'team-alpha',
                title: empName,
                employeeId: emp.id,
                runtime: rt.runtime,
                model: rt.model,
                reasoningEffort: 'medium',
                permissionMode: rt.permissionMode,
                ...('providerId' in rt ? { providerId: rt.providerId } : {}),
              }),
              'external-cli',
            );
          }

          const shown = await handleEmployeeShow(
            { employeeId: emp.id },
            { homeDir, resolveRegistry: vi.fn(async () => registry) },
          );
          expect(shown.success).toBe(true);
          expect((shown.data as { persona?: { present?: boolean } })?.persona?.present).toBe(withPersona);
        }
      }
    }

    expect(readEmployees({ homeDir }).filter((e) => e.teamAgentId === 'team-alpha')).toHaveLength(16);
  });

  it('rejects real same-team duplicate names without harming existing employees and rolls back orphan IDENTITY.md on all failure paths', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'agenteam-emp-rollback-home-'));
    const workspacePath = await mkdtemp(join(tmpdir(), 'agenteam-emp-rollback-ws-'));
    tempDirs.push(homeDir, workspacePath);
    const registry = makeRegistry(workspacePath, { runtime: 'antigravity', model: 'gemini-4-neon' });

    // 1. Seed a real existing employee named "验收助理" on another session.
    upsertEmployee(
      {
        id: 'emp-real-01',
        teamAgentId: 'team-alpha',
        name: '验收助理',
        roleTitle: '原验收助理',
        activeSessionId: 'sess-real-01',
        archivedSessionIds: [],
        createdAt: '2026-12-15T10:00:00.000Z',
        updatedAt: '2026-12-15T10:00:00.000Z',
      },
      { homeDir },
    );

    // 2. Concurrent race where BOTH an auto-promoted bare ghost record for this session
    //    AND another real employee with the same name land before upsertEmployee:
    //    must return EMPLOYEE_NAME_DUPLICATE, clean up IDENTITY.md AND remove the bare ghost
    //    record without tombstoning or creating a `新同事 (2)` ghost employee.
    const dupRaceRes = await handleEmployeeHire(
      {
        teamId: 'team-alpha',
        employeeId: 'emp-dup-race',
        name: '新同事',
        runtime: 'antigravity',
        model: 'gemini-4-neon',
        persona: '# 不应残留的孤儿人设',
        prompt: 'hello',
      },
      {
        callerSessionId: 'leader-sess',
        sourceKind: 'external-cli',
        homeDir,
        resolveRegistry: vi.fn(async () => registry),
        startSession: vi.fn(async () => {
          // Simulate Rust migration promoting `sess-dup-candidate` into a bare ghost record
          // AND another real employee `emp-other-real` with the same name landing concurrently.
          const currentStore = readEmployeesStoreStrict({ homeDir });
          writeEmployeesStore(
            {
              ...currentStore,
              employees: [
                ...currentStore.employees,
                {
                  id: 'sess-dup-candidate',
                  teamAgentId: 'team-alpha',
                  name: '新同事',
                  activeSessionId: 'sess-dup-candidate',
                  archivedSessionIds: [],
                  createdAt: '2026-12-15T14:00:59.000Z',
                  updatedAt: '2026-12-15T14:00:59.000Z',
                },
                {
                  id: 'emp-other-real',
                  teamAgentId: 'team-alpha',
                  name: '新同事',
                  activeSessionId: 'sess-other-real',
                  archivedSessionIds: [],
                  createdAt: '2026-12-15T14:01:00.000Z',
                  updatedAt: '2026-12-15T14:01:00.000Z',
                },
              ],
            },
            { homeDir },
          );
          return {
            status: 202,
            response: { accepted: true, sessionId: 'sess-dup-candidate', messageId: 'm1', replyBack: false },
          };
        }) as unknown as Parameters<typeof handleEmployeeHire>[1]['startSession'],
      },
    );
    expect(dupRaceRes.success).toBe(false);
    expect(dupRaceRes.code).toBe('EMPLOYEE_NAME_DUPLICATE');
    expect(existsSync(resolveEmployeeIdentityPath(workspacePath, 'emp-dup-race')!)).toBe(false);
    expect(getEmployeeById('emp-other-real', { homeDir })?.activeSessionId).toBe('sess-other-real');
    expect(getEmployeeById('sess-dup-candidate', { homeDir })).toBeUndefined();
    const afterDupStore = readEmployeesStoreStrict({ homeDir });
    expect(afterDupStore.employees.map((e) => e.id).sort()).toEqual(['emp-other-real', 'emp-real-01']);
    expect(afterDupStore.deletedEmployeeIds).toEqual([]);
    expect(afterDupStore.deletedSessionIds).toEqual([]);
    const afterDupList = await handleEmployeeList({ teamId: 'team-alpha' }, { homeDir });
    expect((afterDupList.employees as Array<{ name: string }>).map((e) => e.name).sort()).toEqual([
      '新同事',
      '验收助理',
    ]);

    // 3. startSession returns HTTP 500 WITH a sessionId after a bare ghost record was promoted ->
    //    both the bare ghost record and orphan IDENTITY.md must be rolled back.
    const startFailRes = await handleEmployeeHire(
      {
        teamId: 'team-alpha',
        employeeId: 'emp-start-fail',
        name: '启动失败测试',
        runtime: 'antigravity',
        model: 'gemini-4-neon',
        persona: '# 启动失败后应被清理',
        prompt: 'hello',
      },
      {
        callerSessionId: 'leader-sess',
        sourceKind: 'external-cli',
        homeDir,
        resolveRegistry: vi.fn(async () => registry),
        startSession: vi.fn(async () => {
          upsertEmployee(
            {
              id: 'sess-start-fail-500',
              teamAgentId: 'team-alpha',
              name: '启动失败测试',
              activeSessionId: 'sess-start-fail-500',
              archivedSessionIds: [],
              createdAt: '2026-12-15T14:02:00.000Z',
              updatedAt: '2026-12-15T14:02:00.000Z',
            },
            { homeDir },
          );
          return {
            status: 500,
            response: {
              accepted: false,
              sessionId: 'sess-start-fail-500',
              error: { code: 'runtime_boot_failed', message: 'boom' },
            },
          };
        }) as unknown as Parameters<typeof handleEmployeeHire>[1]['startSession'],
      },
    );
    expect(startFailRes.success).toBe(false);
    expect(startFailRes.code).toBe('runtime_boot_failed');
    expect(existsSync(resolveEmployeeIdentityPath(workspacePath, 'emp-start-fail')!)).toBe(false);
    expect(getEmployeeById('emp-start-fail', { homeDir })).toBeUndefined();
    expect(getEmployeeById('sess-start-fail-500', { homeDir })).toBeUndefined();

    // 4. saveMetadata throws in no-prompt path -> both employees.json and IDENTITY.md must be rolled back.
    await expect(
      handleEmployeeHire(
        {
          teamId: 'team-alpha',
          employeeId: 'emp-save-fail',
          name: '落盘失败测试',
          runtime: 'antigravity',
          model: 'gemini-4-neon',
          persona: '# 落盘失败后应被清理',
        },
        {
          callerSessionId: 'leader-sess',
          sourceKind: 'external-cli',
          homeDir,
          resolveRegistry: vi.fn(async () => registry),
          saveMetadata: vi.fn(() => {
            throw new Error('disk full');
          }) as unknown as Parameters<typeof handleEmployeeHire>[1]['saveMetadata'],
        },
      ),
    ).rejects.toThrow('disk full');
    expect(existsSync(resolveEmployeeIdentityPath(workspacePath, 'emp-save-fail')!)).toBe(false);
    expect(getEmployeeById('emp-save-fail', { homeDir })).toBeUndefined();
    expect(getEmployeeById('emp-real-01', { homeDir })?.roleTitle).toBe('原验收助理');
  });
});

describe('legacy employee records without teamAgentId', () => {
  it('preserves missing and empty teamAgentId records instead of dropping or trimming-crashing', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'agenteam-employees-legacy-'));
    tempDirs.push(homeDir);
    await mkdir(homeDir, { recursive: true });
    await writeFile(
      resolveEmployeesFilePath({ homeDir }),
      JSON.stringify({
        version: 1,
        employees: [
          {
            id: 'emp-legacy-missing',
            name: '缺字段旧员工',
            activeSessionId: 'sess-legacy-missing',
            archivedSessionIds: [],
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'emp-legacy-empty',
            teamAgentId: '   ',
            name: '空字段旧员工',
            activeSessionId: 'sess-legacy-empty',
            archivedSessionIds: [],
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
      'utf8',
    );

    const employees = readEmployees({ homeDir, readOnly: true });
    expect(employees.map((emp) => emp.id).sort()).toEqual(['emp-legacy-empty', 'emp-legacy-missing']);
    expect(employees.every((emp) => emp.teamAgentId === '')).toBe(true);
  });

  it('syncEmployeeConfigForSession updates every visible Employee bound to the Session in place and preserves canonical version:1 store shape', async () => {
    const homeDir = await makeTempDir();
    const baseEmployee = {
      teamAgentId: 'team-alpha',
      defaultTarget: {
        executor: 'agy-acp' as const,
        providerId: 'antigravity-cli',
        modelId: 'gemini-4-neon-medium',
        reasoningEffort: 'medium',
      },
      permissionMode: 'dangerously-skip-permissions',
      archivedSessionIds: ['sess-old-0'],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    writeEmployeesStore(
      {
        version: 1,
        employees: [
          { ...baseEmployee, id: 'emp-cross-rt', name: '跨引擎员工', activeSessionId: 'sess-bound-1' },
          {
            ...baseEmployee,
            id: 'emp-cross-rt-2',
            name: '跨引擎员工二号',
            activeSessionId: 'sess-bound-1',
            archivedSessionIds: [],
          },
          { ...baseEmployee, id: 'emp-other', name: '其他会话员工', activeSessionId: 'sess-other' },
          { ...baseEmployee, id: 'emp-deleted-session', name: '已删除会话', activeSessionId: 'sess-deleted-by-session' },
          { ...baseEmployee, id: 'emp-deleted-row', name: '已删除员工', activeSessionId: 'sess-bound-1' },
        ],
        deletedEmployeeIds: ['emp-deleted-row'],
        deletedSessionIds: ['sess-deleted-by-session', 'sess-bound-deleted-marker'],
      },
      { homeDir },
    );

    const synced = await syncEmployeeConfigForSession(
      'sess-bound-1',
      {
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        providerId: 'codex-sub',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'high',
        permissionMode: 'no-restrictions',
      },
      { homeDir },
    );

    expect(synced).toEqual({
      ok: true,
      matched: 2,
      updatedIds: expect.arrayContaining(['emp-cross-rt', 'emp-cross-rt-2']),
    });
    expect(synced.updatedIds).toHaveLength(2);

    const rawStore = JSON.parse(readFileSync(resolveEmployeesFilePath({ homeDir }), 'utf8')) as {
      version: number;
      schemaVersion?: unknown;
      employees: Array<{
        id: string;
        activeSessionId: string;
        archivedSessionIds: string[];
        permissionMode?: string;
        defaultTarget?: Record<string, unknown>;
      }>;
      deletedEmployeeIds?: string[];
      deletedSessionIds?: string[];
    };
    expect(rawStore.version).toBe(1);
    expect(rawStore.schemaVersion).toBeUndefined();
    const persisted = rawStore.employees.find((emp) => emp.id === 'emp-cross-rt');
    expect(persisted?.activeSessionId).toBe('sess-bound-1');
    expect(persisted?.archivedSessionIds).toEqual(['sess-old-0']);
    expect(persisted?.permissionMode).toBe('no-restrictions');
    expect(persisted?.defaultTarget).toMatchObject({
      executor: 'managed-codex',
      runtime: 'codex',
      providerId: 'codex-sub',
      model: 'gpt-6.3-astra',
      modelId: 'gpt-6.3-astra',
      reasoningEffort: 'high',
    });
    const persistedSecond = rawStore.employees.find((emp) => emp.id === 'emp-cross-rt-2');
    expect(persistedSecond?.activeSessionId).toBe('sess-bound-1');
    expect(persistedSecond?.archivedSessionIds).toEqual([]);
    expect(persistedSecond?.defaultTarget).toMatchObject({
      executor: 'managed-codex',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'high',
    });
    expect(rawStore.employees.find((emp) => emp.id === 'emp-other')?.defaultTarget).toMatchObject({
      executor: 'agy-acp',
      modelId: 'gemini-4-neon-medium',
    });
    expect(rawStore.employees.find((emp) => emp.id === 'emp-deleted-row')?.permissionMode).toBe(
      'dangerously-skip-permissions',
    );
    expect(rawStore.deletedEmployeeIds).toEqual(['emp-deleted-row']);

    // No Employee bound to the Session is a successful no-op receipt, not a throw.
    const unbound = await syncEmployeeConfigForSession(
      'sess-unbound',
      { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-chat' },
      { homeDir },
    );
    expect(unbound).toEqual({ ok: true, matched: 0, updatedIds: [] });
  });

  it('distinguishes omitted permissionMode (keep) from explicit null (clear) and excludes deleted Session rows', async () => {
    const homeDir = await makeTempDir();
    writeEmployeesStore(
      {
        version: 1,
        employees: [
          {
            id: 'emp-keep',
            teamAgentId: 'team-alpha',
            name: '保持权限员工',
            activeSessionId: 'sess-bound-2',
            archivedSessionIds: [],
            permissionMode: 'auto',
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
          {
            id: 'emp-deleted-session',
            teamAgentId: 'team-alpha',
            name: '已删除会话行',
            activeSessionId: 'sess-deleted',
            archivedSessionIds: [],
            permissionMode: 'auto',
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
        deletedEmployeeIds: [],
        deletedSessionIds: ['sess-deleted'],
      },
      { homeDir },
    );

    const kept = await syncEmployeeConfigForSession(
      'sess-bound-2',
      { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-chat' },
      { homeDir },
    );
    expect(kept).toEqual({ ok: true, matched: 1, updatedIds: ['emp-keep'] });
    let store = readEmployeesStoreStrict({ homeDir });
    expect(store.employees.find((emp) => emp.id === 'emp-keep')?.permissionMode).toBe('auto');
    expect(store.employees.find((emp) => emp.id === 'emp-keep')?.defaultTarget).toMatchObject({
      executor: 'claude-sdk',
      providerId: 'deepseek',
      model: 'deepseek-chat',
    });

    const cleared = await syncEmployeeConfigForSession(
      'sess-bound-2',
      { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-chat', permissionMode: null },
      { homeDir },
    );
    expect(cleared).toEqual({ ok: true, matched: 1, updatedIds: ['emp-keep'] });
    store = readEmployeesStoreStrict({ homeDir });
    expect(store.employees.find((emp) => emp.id === 'emp-keep')).not.toHaveProperty('permissionMode');
    // Row with deleted activeSessionId is never matched or rewritten.
    expect(store.employees.find((emp) => emp.id === 'emp-deleted-session')?.permissionMode).toBe('auto');

    const deletedTarget = await syncEmployeeConfigForSession(
      'sess-deleted',
      { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-chat' },
      { homeDir },
    );
    expect(deletedTarget).toEqual({ ok: true, matched: 0, updatedIds: [] });
  });

  it('rebindEmployeeForContinuationSession atomically archives the predecessor id, points activeSessionId at the continuation, and patches config under the store lock', async () => {
    const homeDir = await makeTempDir();
    writeEmployeesStore(
      {
        version: 1,
        employees: [
          {
            id: 'emp-bind-1',
            teamAgentId: 'team-alpha',
            name: '接续员工一',
            activeSessionId: 'sess-old',
            archivedSessionIds: ['sess-ancient'],
            permissionMode: 'dangerously-skip-permissions',
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
          {
            id: 'emp-bind-2',
            teamAgentId: 'team-alpha',
            name: '接续员工二',
            activeSessionId: 'sess-old',
            archivedSessionIds: ['sess-old'],
            permissionMode: 'dangerously-skip-permissions',
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
          {
            id: 'emp-untouched',
            teamAgentId: 'team-alpha',
            name: '未绑定员工',
            activeSessionId: 'sess-other',
            archivedSessionIds: [],
            permissionMode: 'auto',
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
        deletedEmployeeIds: [],
        deletedSessionIds: [],
      },
      { homeDir },
    );

    const receipt = await rebindEmployeeForContinuationSession(
      'sess-old',
      'sess-new',
      {
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        providerId: 'codex-sub',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'xhigh',
        permissionMode: 'no-restrictions',
      },
      { homeDir },
    );
    expect(receipt).toEqual({
      ok: true,
      matched: 2,
      updatedIds: expect.arrayContaining(['emp-bind-1', 'emp-bind-2']),
    });
    expect(receipt.updatedIds).toHaveLength(2);

    const rawStore = JSON.parse(readFileSync(resolveEmployeesFilePath({ homeDir }), 'utf8')) as {
      version: number;
      schemaVersion?: unknown;
      employees: Array<{
        id: string;
        activeSessionId: string;
        archivedSessionIds: string[];
        permissionMode?: string;
        defaultTarget?: Record<string, unknown>;
      }>;
    };
    expect(rawStore.version).toBe(1);
    expect(rawStore.schemaVersion).toBeUndefined();
    const first = rawStore.employees.find((emp) => emp.id === 'emp-bind-1');
    expect(first?.activeSessionId).toBe('sess-new');
    expect(first?.archivedSessionIds).toEqual(['sess-ancient', 'sess-old']);
    expect(first?.permissionMode).toBe('no-restrictions');
    expect(first?.defaultTarget).toMatchObject({
      executor: 'managed-codex',
      runtime: 'codex',
      providerId: 'codex-sub',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'xhigh',
    });
    const second = rawStore.employees.find((emp) => emp.id === 'emp-bind-2');
    expect(second?.activeSessionId).toBe('sess-new');
    // Archiving is idempotent: source already present is not duplicated.
    expect(second?.archivedSessionIds).toEqual(['sess-old']);
    const untouched = rawStore.employees.find((emp) => emp.id === 'emp-untouched');
    expect(untouched?.activeSessionId).toBe('sess-other');
    expect(untouched?.permissionMode).toBe('auto');

    // Re-running the same rebind is a no-op receipt (source no longer bound).
    const repeat = await rebindEmployeeForContinuationSession(
      'sess-old',
      'sess-new',
      { runtime: 'codex', model: 'gpt-6.3-astra' },
      { homeDir },
    );
    expect(repeat).toEqual({ ok: true, matched: 0, updatedIds: [] });
    expect(readEmployeesStoreStrict({ homeDir }).employees.find((emp) => emp.id === 'emp-bind-1')?.activeSessionId).toBe(
      'sess-new',
    );

    // Explicit null clears permission mode on rebind while undefined keeps it.
    await rebindEmployeeForContinuationSession(
      'sess-new',
      'sess-newer',
      { runtime: 'codex', runtimeSource: 'managed-provider', model: 'gpt-6.3-astra', permissionMode: null },
      { homeDir },
    );
    expect(readEmployeesStoreStrict({ homeDir }).employees.find((emp) => emp.id === 'emp-bind-1')).not.toHaveProperty(
      'permissionMode',
    );
  });

  it('serializes concurrent employee sync transactions under the file lock without losing or tearing fields, and returns receipts on failure', async () => {
    const homeDir = await makeTempDir();
    upsertEmployee(
      {
        id: 'emp-concurrent',
        teamAgentId: 'team-alpha',
        name: '并发员工',
        activeSessionId: 'sess-concurrent',
        archivedSessionIds: [],
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      { homeDir },
    );

    const patchA = {
      runtime: 'codex' as const,
      runtimeSource: 'managed-provider' as const,
      providerId: 'codex-sub',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'xhigh',
      permissionMode: 'no-restrictions',
    };
    const patchB = {
      runtime: 'builtin' as const,
      providerId: 'deepseek',
      model: 'deepseek-reasoner',
      reasoningEffort: 'max',
      permissionMode: 'smartAuto',
    };
    const results = await Promise.all([
      syncEmployeeConfigForSession('sess-concurrent', patchA, { homeDir }),
      syncEmployeeConfigForSession('sess-concurrent', patchB, { homeDir }),
    ]);
    for (const receipt of results) {
      expect(receipt.ok).toBe(true);
      expect(receipt.matched).toBe(1);
      expect(receipt.updatedIds).toEqual(['emp-concurrent']);
    }
    const persisted = readEmployeesStoreStrict({ homeDir }).employees.find((emp) => emp.id === 'emp-concurrent');
    expect(persisted?.activeSessionId).toBe('sess-concurrent');
    const matchesA =
      persisted?.permissionMode === 'no-restrictions' &&
      persisted?.defaultTarget?.providerId === 'codex-sub' &&
      persisted?.defaultTarget?.modelId === 'gpt-6.3-astra' &&
      persisted?.defaultTarget?.reasoningEffort === 'xhigh';
    const matchesB =
      persisted?.permissionMode === 'smartAuto' &&
      persisted?.defaultTarget?.providerId === 'deepseek' &&
      persisted?.defaultTarget?.modelId === 'deepseek-reasoner' &&
      persisted?.defaultTarget?.reasoningEffort === 'max';
    expect(matchesA || matchesB).toBe(true);

    expect(await syncEmployeeConfigForSession('   ', patchA, { homeDir })).toMatchObject({
      ok: false,
      matched: 0,
      updatedIds: [],
    });
    expect(
      await rebindEmployeeForContinuationSession('sess-same', 'sess-same', patchA, { homeDir }),
    ).toEqual({
      ok: false,
      matched: 0,
      updatedIds: [],
      error: 'invalid_rebind_sessions',
    });

    const blockerDir = await makeTempDir();
    const fileAsHome = join(blockerDir, 'not-a-directory');
    await writeFile(fileAsHome, 'x', 'utf8');
    const writeFailure = await syncEmployeeConfigForSession('sess-concurrent', patchA, {
      homeDir: fileAsHome,
    });
    expect(writeFailure.ok).toBe(false);
    expect(writeFailure.error).toBeTruthy();
    const rebindFailure = await rebindEmployeeForContinuationSession(
      'sess-concurrent',
      'sess-next',
      patchA,
      { homeDir: fileAsHome },
    );
    expect(rebindFailure.ok).toBe(false);
    expect(rebindFailure.error).toBeTruthy();
  });

  it('serializes legacy sync writers (renameEmployee, resetEmployeeActiveSession) with async sync/rebind under the same lock without lost updates or tmp/lock leaks', async () => {
    const homeDir = await makeTempDir();
    upsertEmployee(
      {
        id: 'emp-interleave-1',
        teamAgentId: 'team-alpha',
        name: '原名一号',
        activeSessionId: 'sess-a',
        archivedSessionIds: [],
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      { homeDir },
    );
    upsertEmployee(
      {
        id: 'emp-interleave-2',
        teamAgentId: 'team-alpha',
        name: '原名二号',
        activeSessionId: 'sess-b',
        archivedSessionIds: [],
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      { homeDir },
    );

    const [syncReceipt, renamed, resetResult] = await Promise.all([
      syncEmployeeConfigForSession(
        'sess-a',
        {
          runtime: 'codex',
          runtimeSource: 'managed-provider',
          providerId: 'codex-sub',
          model: 'gpt-6.3-astra',
          reasoningEffort: 'xhigh',
          permissionMode: 'no-restrictions',
        },
        { homeDir },
      ),
      Promise.resolve().then(() => renameEmployee('emp-interleave-1', '改名一号', { homeDir })),
      Promise.resolve().then(() => resetEmployeeActiveSession('emp-interleave-2', 'sess-b-2', { homeDir })),
    ]);

    expect(syncReceipt).toEqual({ ok: true, matched: 1, updatedIds: ['emp-interleave-1'] });
    expect(renamed?.name).toBe('改名一号');
    expect(resetResult?.employee.activeSessionId).toBe('sess-b-2');

    const finalStore = readEmployeesStoreStrict({ homeDir });
    const emp1 = finalStore.employees.find((emp) => emp.id === 'emp-interleave-1');
    const emp2 = finalStore.employees.find((emp) => emp.id === 'emp-interleave-2');
    expect(emp1?.name).toBe('改名一号');
    expect(emp1?.defaultTarget).toMatchObject({
      executor: 'managed-codex',
      runtime: 'codex',
      providerId: 'codex-sub',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'xhigh',
    });
    expect(emp1?.permissionMode).toBe('no-restrictions');
    expect(emp2?.activeSessionId).toBe('sess-b-2');
    expect(emp2?.archivedSessionIds).toEqual(['sess-b']);

    // Lock directory and temporary write files must be cleanly removed after all writers finish.
    const entries = await readdir(homeDir);
    expect(entries.filter((entry) => entry.endsWith('.lock') || entry.endsWith('.tmp'))).toEqual([]);
  });

  it('enforces the shared employees.json.lock on legacy sync writers against an active external/Rust lock holder', async () => {
    const homeDir = await makeTempDir();
    upsertEmployee(
      {
        id: 'emp-locked',
        teamAgentId: 'team-alpha',
        name: '锁测试员工',
        activeSessionId: 'sess-locked',
        archivedSessionIds: [],
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      { homeDir },
    );

    // Simulate a live Rust process holding the exact same employees.json.lock
    // directory using the shared v1 owner token (`rust:<livePid>:<startMs>`).
    const lockPath = `${resolveEmployeesFilePath({ homeDir })}.lock`;
    await mkdir(lockPath);
    await writeFile(join(lockPath, 'owner'), `rust:${process.pid}:${Date.now()}\n`, 'utf8');

    // Sync lock acquisition must reject with FileBusyError rather than bypassing
    // a live Rust owner, leaving employees.json untouched.
    expect(() =>
      withFileLockSync(
        { lockPath, timeoutMs: 60, staleMs: 30000, pollMs: 10 },
        () => 'should-not-run',
      ),
    ).toThrow(FileBusyError);
    expect(readEmployeesStoreStrict({ homeDir }).employees.find((e) => e.id === 'emp-locked')?.name).toBe(
      '锁测试员工',
    );

    // Once the external lock owner is a confirmed-dead PID, legacy sync writers
    // reclaim it safely and remove the lock directory on release.
    await writeFile(join(lockPath, 'owner'), 'rust:2147483000:1\n', 'utf8');
    const reclaimed = renameEmployee('emp-locked', '回收锁后改名', { homeDir });
    expect(reclaimed?.name).toBe('回收锁后改名');
    expect(existsSync(lockPath)).toBe(false);
  });

  it('rebindEmployeeForContinuationSession atomically syncs optional title in the same lock and warns on team name collision without rolling back rebind', async () => {
    const homeDir = await makeTempDir();
    upsertEmployee(
      {
        id: 'emp-rebind-title',
        teamAgentId: 'team-alpha',
        name: '旧名称',
        activeSessionId: 'sess-prev',
        archivedSessionIds: [],
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      { homeDir },
    );
    upsertEmployee(
      {
        id: 'emp-sibling',
        teamAgentId: 'team-alpha',
        name: '已占用名称',
        activeSessionId: 'sess-sibling',
        archivedSessionIds: [],
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      { homeDir },
    );

    const renamedReceipt = await rebindEmployeeForContinuationSession(
      'sess-prev',
      'sess-cont-1',
      {
        runtime: 'codex',
        runtimeSource: 'system-cli',
        model: 'gpt-5.4',
        title: '新名称',
      },
      { homeDir },
    );
    expect(renamedReceipt).toEqual({
      ok: true,
      matched: 1,
      updatedIds: ['emp-rebind-title'],
    });
    const afterFirst = readEmployeesStoreStrict({ homeDir }).employees.find((e) => e.id === 'emp-rebind-title');
    expect(afterFirst?.activeSessionId).toBe('sess-cont-1');
    expect(afterFirst?.archivedSessionIds).toEqual(['sess-prev']);
    expect(afterFirst?.name).toBe('新名称');

    const collisionReceipt = await rebindEmployeeForContinuationSession(
      'sess-cont-1',
      'sess-cont-2',
      {
        runtime: 'antigravity',
        runtimeSource: 'system-cli',
        model: 'gemini-4-neon',
        title: '已占用名称',
      },
      { homeDir },
    );
    expect(collisionReceipt.ok).toBe(true);
    expect(collisionReceipt.matched).toBe(1);
    expect(collisionReceipt.updatedIds).toEqual(['emp-rebind-title']);
    expect(collisionReceipt.nameSyncWarning).toBeTruthy();
    const afterCollision = readEmployeesStoreStrict({ homeDir }).employees.find((e) => e.id === 'emp-rebind-title');
    expect(afterCollision?.activeSessionId).toBe('sess-cont-2');
    expect(afterCollision?.archivedSessionIds).toEqual(['sess-prev', 'sess-cont-1']);
    expect(afterCollision?.name).toBe('新名称');

    const entries = await readdir(homeDir);
    expect(entries.filter((entry) => entry.endsWith('.lock') || entry.endsWith('.tmp'))).toEqual([]);
  });

  it('rebindEmployeeForContinuationSession removes a same-team shadow shell holding the target session and tombstones only the shadow employee', async () => {
    const homeDir = await makeTempDir();
    const target = 'bc0226b8-7cda-4d7e-90c7-c0242a717799';
    const formal = {
      id: 'emp-f9fdf4cf',
      teamAgentId: 'team-invoice',
      name: '发票管家',
      activeSessionId: 'sess-old',
      archivedSessionIds: ['sess-ancient'],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const shadow = {
      id: target,
      teamAgentId: 'team-invoice',
      name: 'New Chat',
      activeSessionId: target,
      archivedSessionIds: [],
      createdAt: '2026-12-01T00:00:01.000Z',
      updatedAt: '2026-12-01T00:00:01.000Z',
    };
    writeEmployeesStore(
      { version: 1, employees: [shadow, formal], deletedEmployeeIds: [], deletedSessionIds: [] },
      { homeDir },
    );
    const sessions = [{ id: target, agentDir: homeDir, title: 'New Chat' }];
    writeFileSync(join(homeDir, 'sessions.json'), JSON.stringify(sessions));

    const receipt = await rebindEmployeeForContinuationSession(
      'sess-old',
      target,
      { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-chat' },
      { homeDir },
    );
    expect(receipt).toEqual({ ok: true, matched: 1, updatedIds: ['emp-f9fdf4cf'] });
    const store = readEmployeesStoreStrict({ homeDir });
    expect(store.employees).toEqual([
      expect.objectContaining({
        id: 'emp-f9fdf4cf',
        activeSessionId: target,
        archivedSessionIds: ['sess-ancient', 'sess-old'],
      }),
    ]);
    expect(store.deletedEmployeeIds).toContain(target);
    expect(store.deletedSessionIds).not.toContain(target);
    expect(JSON.parse(readFileSync(join(homeDir, 'sessions.json'), 'utf8'))).toEqual(sessions);
    expect(findEmployeeByActiveSessionId(target, { homeDir })?.id).toBe('emp-f9fdf4cf');

    const repeat = await rebindEmployeeForContinuationSession(
      'sess-old',
      target,
      { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-chat' },
      { homeDir },
    );
    expect(repeat).toEqual({ ok: true, matched: 0, updatedIds: [] });
    expect(readEmployeesStoreStrict({ homeDir }).employees).toHaveLength(1);
  });

  it.each([
    ['named formal employee', { id: 'emp-other', name: '另一个正式员工', teamAgentId: 'team-invoice', archivedSessionIds: ['prev'] }],
    ['customized shadow with roleTitle', { id: 'bc0226b8-7cda-4d7e-90c7-c0242a717799', name: 'New Chat', teamAgentId: 'team-invoice', roleTitle: '审校' }],
    ['renamed shadow', { id: 'bc0226b8-7cda-4d7e-90c7-c0242a717799', name: '发票管家 (2)', teamAgentId: 'team-invoice' }],
    ['cross-team shadow', { id: 'bc0226b8-7cda-4d7e-90c7-c0242a717799', name: 'New Chat', teamAgentId: 'team-other' }],
    ['shadow with archived turn', { id: 'bc0226b8-7cda-4d7e-90c7-c0242a717799', name: 'New Chat', teamAgentId: 'team-invoice', archivedSessionIds: ['prev'] }],
  ])('rebindEmployeeForContinuationSession refuses an occupied target held by %s without mutating the roster', async (_label, occupant) => {
    const homeDir = await makeTempDir();
    const target = 'bc0226b8-7cda-4d7e-90c7-c0242a717799';
    const formal = {
      id: 'emp-f9fdf4cf',
      teamAgentId: 'team-invoice',
      name: '发票管家',
      activeSessionId: 'sess-old',
      archivedSessionIds: ['sess-ancient'],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const other = {
      ...occupant,
      activeSessionId: target,
      archivedSessionIds: (occupant as { archivedSessionIds?: string[] }).archivedSessionIds ?? [],
      createdAt: '2026-12-01T00:00:01.000Z',
      updatedAt: '2026-12-01T00:00:01.000Z',
    };
    writeEmployeesStore(
      { version: 1, employees: [formal, other], deletedEmployeeIds: [], deletedSessionIds: [] },
      { homeDir },
    );
    const before = readFileSync(resolveEmployeesFilePath({ homeDir }), 'utf8');
    const receipt = await rebindEmployeeForContinuationSession(
      'sess-old',
      target,
      { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-chat' },
      { homeDir },
    );
    expect(receipt.ok).toBe(false);
    expect(receipt.matched).toBe(0);
    expect(receipt.error).toBeTruthy();
    expect(readFileSync(resolveEmployeesFilePath({ homeDir }), 'utf8')).toBe(before);
  });

  it('rebindEmployeeForContinuationSession refuses a target shared by two shadow shells', async () => {
    const homeDir = await makeTempDir();
    const target = 'bc0226b8-7cda-4d7e-90c7-c0242a717799';
    const formal = {
      id: 'emp-f9fdf4cf',
      teamAgentId: 'team-invoice',
      name: '发票管家',
      activeSessionId: 'sess-old',
      archivedSessionIds: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const shadowA = {
      id: target,
      teamAgentId: 'team-invoice',
      name: 'New Chat',
      activeSessionId: target,
      archivedSessionIds: [],
      createdAt: '2026-12-01T00:00:01.000Z',
      updatedAt: '2026-12-01T00:00:01.000Z',
    };
    const shadowB = {
      ...shadowA,
      id: 'target-shadow',
      name: '新对话',
      createdAt: '2026-12-01T00:00:02.000Z',
      updatedAt: '2026-12-01T00:00:02.000Z',
    };
    writeEmployeesStore(
      { version: 1, employees: [formal, shadowA, shadowB], deletedEmployeeIds: [], deletedSessionIds: [] },
      { homeDir },
    );
    const before = readFileSync(resolveEmployeesFilePath({ homeDir }), 'utf8');
    const receipt = await rebindEmployeeForContinuationSession(
      'sess-old',
      target,
      { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-chat' },
      { homeDir },
    );
    expect(receipt.ok).toBe(false);
    expect(receipt.matched).toBe(0);
    expect(receipt.error).toBeTruthy();
    expect(readFileSync(resolveEmployeesFilePath({ homeDir }), 'utf8')).toBe(before);
  });

  it.each([
    ['channel binding', async (homeDir: string, target: string) => {
      writeFileSync(
        join(homeDir, 'config.json'),
        JSON.stringify({ agents: [{ id: 'team-invoice', channels: [{ id: 'channel', boundEmployeeId: target }] }] }),
      );
    }],
    ['explicit session owner', async (homeDir: string, target: string) => {
      writeFileSync(
        join(homeDir, 'sessions.json'),
        JSON.stringify([{ id: target, agentDir: homeDir, title: 'New Chat', employeeId: 'emp-f9fdf4cf' }]),
      );
    }],
    ['workspace persona directory', async (homeDir: string, target: string) => {
      await mkdir(join(homeDir, 'workspace', 'employees', target), { recursive: true });
    }],
  ])('rebindEmployeeForContinuationSession refuses to evict a shadow protected by %s', async (_label, mutate) => {
    const homeDir = await makeTempDir();
    const target = 'bc0226b8-7cda-4d7e-90c7-c0242a717799';
    const formal = {
      id: 'emp-f9fdf4cf',
      teamAgentId: 'team-invoice',
      name: '发票管家',
      activeSessionId: 'sess-old',
      archivedSessionIds: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const shadow = {
      id: target,
      teamAgentId: 'team-invoice',
      name: 'New Chat',
      activeSessionId: target,
      archivedSessionIds: [],
      createdAt: '2026-12-01T00:00:01.000Z',
      updatedAt: '2026-12-01T00:00:01.000Z',
    };
    writeEmployeesStore(
      { version: 1, employees: [shadow, formal], deletedEmployeeIds: [], deletedSessionIds: [] },
      { homeDir },
    );
    await mutate(homeDir, target);
    const before = readFileSync(resolveEmployeesFilePath({ homeDir }), 'utf8');
    const receipt = await rebindEmployeeForContinuationSession(
      'sess-old',
      target,
      { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-chat' },
      { homeDir },
    );
    expect(receipt.ok).toBe(false);
    expect(receipt.matched).toBe(0);
    expect(receipt.error).toBe('target_session_conflict');
    expect(readFileSync(resolveEmployeesFilePath({ homeDir }), 'utf8')).toBe(before);
  });
});
