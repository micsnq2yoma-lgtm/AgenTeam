import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentConfig } from '../../shared/types/agent';
import { resolveSessionConfig } from '../utils/resolve-session-config';
import {
  handleEmployeeHire,
  handleEmployeeList,
  handleEmployeeReset,
  handleEmployeeSend,
  handleEmployeeShow,
  handleTeamList,
  handleTeamShow,
} from './admin-handlers';
import {
  findEmployeeBySessionId,
  getEmployeeById,
  readEmployees,
  resolveEmployeeIdentityPath,
  resolveEmployeesFilePath,
  syncEmployeeNameForSession,
  upsertEmployee,
} from './employee-store';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeRegistry(workspacePath: string, agentOverrides: Partial<AgentConfig> = {}) {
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
    config: { providers: [] },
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
    const hired = await handleEmployeeHire(
      {
        teamId: 'team-alpha',
        name: 'Gemini 四号',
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

    // send routes to employee.activeSessionId
    const sent = await handleEmployeeSend({ employeeId, prompt: 'Start Phase 2A' }, deps);
    expect(sent.success).toBe(true);
    expect(sent.sessionId).toBe(firstSessionId);
    expect(deps.sendInbox).toHaveBeenCalledWith(
      'coord-session',
      expect.objectContaining({ toSessionId: firstSessionId, prompt: 'Start Phase 2A' }),
      'internal-session',
    );

    // reset archives firstSessionId and mints a fresh activeSessionId while keeping identity & overrides
    const reset = await handleEmployeeReset({ employeeId }, deps);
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
});
