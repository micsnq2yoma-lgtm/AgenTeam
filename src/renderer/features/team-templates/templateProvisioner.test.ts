import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppConfig, Project } from '@/config/types';
import type { SessionMetadata } from '@/api/sessionClient';
import { BUILTIN_TEAM_TEMPLATES, type TemplateMemberDraft } from './builtinTemplates';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  createSession: vi.fn(),
  updateSession: vi.fn(),
  createEmployee: vi.fn(),
  atomicModifyConfig: vi.fn(),
  refreshSessions: vi.fn(),
  config: { agents: [] } as unknown as AppConfig,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}));
vi.mock('@/utils/browserMock', () => ({
  isBrowserDevMode: () => false,
  isTauriEnvironment: () => true,
}));
vi.mock('@/api/sessionClient', () => ({
  createSession: (...args: unknown[]) => mocks.createSession(...args),
  updateSession: (...args: unknown[]) => mocks.updateSession(...args),
}));
vi.mock('@/config/services/employeeService', () => ({
  createEmployee: (...args: unknown[]) => mocks.createEmployee(...args),
}));
vi.mock('@/config/services/appConfigService', () => ({
  atomicModifyConfig: (modifier: (cfg: AppConfig) => AppConfig) => mocks.atomicModifyConfig(modifier),
}));
vi.mock('@/config/services/agentConfigService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config/services/agentConfigService')>();
  return {
    ...actual,
    reconcilePersistedAgentWorkspaceIdentities: vi.fn().mockResolvedValue({ projects: [], agentProjections: [] }),
  };
});
vi.mock('@/hooks/taskCenterStore', () => ({
  actions: {
    refreshSessions: () => mocks.refreshSessions(),
  },
}));

import { provisionEmployeeSession, provisionTeamFromTemplate } from './templateProvisioner';

describe('templateProvisioner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.invoke.mockResolvedValue(undefined);
    mocks.config = { agents: [] } as unknown as AppConfig;

    let sessionSeq = 0;
    mocks.createSession.mockImplementation(async (agentDir: string, runtime?: string, opts?: Record<string, unknown>) => {
      sessionSeq += 1;
      const now = '2026-12-08T03:00:00.000Z';
      return {
        id: `real-sess-${sessionSeq}`,
        agentDir,
        title: 'New Chat',
        createdAt: now,
        lastActiveAt: now,
        ...(runtime ? { runtime } : {}),
        ...(opts?.providerId ? { providerId: opts.providerId } : {}),
        ...(opts?.model ? { model: opts.model } : {}),
        ...(opts?.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
        ...(opts?.permissionMode ? { permissionMode: opts.permissionMode } : {}),
      } as SessionMetadata;
    });

    mocks.updateSession.mockImplementation(async (sessionId: string, patch: Record<string, unknown>) => {
      const now = '2026-12-08T03:00:00.000Z';
      return {
        id: sessionId,
        agentDir: '/Users/me/.agenteam/projects/项目执行团队',
        title: String(patch.title ?? 'New Chat'),
        titleSource: patch.titleSource,
        ...(patch.pinned ? { pinnedAt: now } : {}),
        createdAt: now,
        lastActiveAt: now,
      } as SessionMetadata;
    });

    let empSeq = 0;
    mocks.createEmployee.mockImplementation(async (input: Record<string, unknown>) => {
      empSeq += 1;
      return {
        id: `emp-${empSeq}`,
        teamAgentId: input.teamAgentId,
        name: input.name,
        roleTitle: input.roleTitle,
        defaultTarget: input.defaultTarget,
        permissionMode: input.permissionMode,
        activeSessionId: String(input.activeSessionId),
        archivedSessionIds: [],
        createdAt: '2026-12-08T03:00:00.000Z',
        updatedAt: '2026-12-08T03:00:00.000Z',
      };
    });

    mocks.atomicModifyConfig.mockImplementation(async (modifier: (cfg: AppConfig) => AppConfig) => {
      mocks.config = modifier(mocks.config);
      return mocks.config;
    });
  });

  it('creates persisted sessions for every template member, binds 1:1 activeSessionId, pins lead, and refreshes taskCenterStore', async () => {
    const template = BUILTIN_TEAM_TEMPLATES.find((item) => item.id === 'project-execution')!;
    const members: TemplateMemberDraft[] = [
      {
        localId: 'project-lead',
        roleKind: 'lead',
        name: '项目负责人',
        roleTitle: '负责人',
        avatarBadge: '负',
        imDefaultReceiver: true,
        removable: false,
        runtime: 'antigravity',
        providerId: 'antigravity-cli',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
        permissionMode: 'full_access',
        identityPrompt: '# 项目负责人',
      },
      {
        localId: 'executor-1',
        roleKind: 'member',
        name: '智能体一号',
        roleTitle: '执行智能体',
        avatarBadge: '执',
        imDefaultReceiver: false,
        removable: true,
        runtime: 'builtin',
        providerId: 'deepseek',
        model: 'deepseek-chat',
        reasoningEffort: 'medium',
        permissionMode: 'auto',
        identityPrompt: '# 智能体一号',
      },
    ];

    const destPath = '/Users/me/.agenteam/projects/项目执行团队';
    const addProject = vi.fn(async (): Promise<Project> => ({
      id: 'proj-1',
      agentId: 'agent-team-1',
      name: '项目执行团队',
      displayName: '项目执行团队',
      path: destPath,
      lastOpened: '',
      providerId: null,
      permissionMode: null,
    }));

    const result = await provisionTeamFromTemplate({
      template,
      destPath,
      displayName: '项目执行团队',
      teamMd: '# TEAM.md',
      soulMd: '# SOUL.md',
      memoryMd: '# MEMORY.md',
      members,
      language: 'zh-CN',
      addProject,
    });

    // Two persisted sessions created with each member's own runtime/model/effort/permission.
    expect(mocks.createSession).toHaveBeenCalledTimes(2);
    expect(mocks.createSession).toHaveBeenNthCalledWith(
      1,
      destPath,
      'antigravity',
      expect.objectContaining({
        runtimeSource: 'system-cli',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
        permissionMode: 'dangerously-skip-permissions',
        origin: { kind: 'desktop', surface: 'agent_setup' },
      }),
    );
    expect(mocks.createSession).toHaveBeenNthCalledWith(
      2,
      destPath,
      'builtin',
      expect.objectContaining({
        providerId: 'deepseek',
        model: 'deepseek-chat',
        reasoningEffort: 'medium',
        permissionMode: 'auto',
        origin: { kind: 'desktop', surface: 'agent_setup' },
      }),
    );

    // Lead session is titled and pinned; regular member is titled without pin.
    expect(mocks.updateSession).toHaveBeenNthCalledWith(1, 'real-sess-1', {
      title: '项目负责人',
      titleSource: 'user',
      pinned: true,
    });
    expect(mocks.updateSession).toHaveBeenNthCalledWith(2, 'real-sess-2', {
      title: '智能体一号',
      titleSource: 'user',
    });

    // EmployeeRecord.activeSessionId matches real persisted session IDs 1:1.
    expect(mocks.createEmployee).toHaveBeenCalledTimes(2);
    expect(mocks.createEmployee.mock.calls[0][0]).toMatchObject({
      teamAgentId: 'agent-team-1',
      name: '项目负责人',
      activeSessionId: 'real-sess-1',
    });
    expect(mocks.createEmployee.mock.calls[1][0]).toMatchObject({
      teamAgentId: 'agent-team-1',
      name: '智能体一号',
      activeSessionId: 'real-sess-2',
    });

    expect(result.sessions).toHaveLength(2);
    expect(result.leadEmployee?.activeSessionId).toBe('real-sess-1');
    expect(result.leadSession?.id).toBe('real-sess-1');
    expect(result.leadSession?.title).toBe('项目负责人');
    expect(mocks.refreshSessions).toHaveBeenCalledTimes(1);
  });

  it('rolls back the freshly created folder when project registration is rejected', async () => {
    const template = BUILTIN_TEAM_TEMPLATES.find((item) => item.id === 'project-execution')!;
    const destPath = '/Users/me/.agenteam/projects/项目执行团队';
    const addProject = vi.fn(async (): Promise<Project> => {
      throw new Error('Workspace name already exists: 项目执行团队');
    });

    await expect(provisionTeamFromTemplate({
      template,
      destPath,
      displayName: '项目执行团队',
      teamMd: '# TEAM.md',
      soulMd: '# SOUL.md',
      memoryMd: '# MEMORY.md',
      members: [],
      language: 'zh-CN',
      addProject,
    })).rejects.toThrow('already exists');

    // The folder was created by this attempt, so a rejected registration must
    // remove it — otherwise a retry allocates `-2` and duplicates the team.
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_prepare_team_folder', {
      destPath,
      adoptExisting: false,
      assistantTemplateId: 'atmer',
    });
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_remove_bot_workspace', { workspacePath: destPath });
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_remove_bot_workspace')).toHaveLength(1);

    // Nothing downstream of registration may run for a rejected team.
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.createEmployee).not.toHaveBeenCalled();
    expect(mocks.refreshSessions).not.toHaveBeenCalled();
  });

  it('builds valid managed-codex execution identity and permission when provisioning codex-sub employee session', async () => {
    const session = await provisionEmployeeSession({
      agentDir: '/Users/me/.agenteam/projects/CodexTeam',
      name: 'Codex 专家',
      runtime: 'codex',
      providerId: 'codex-sub',
      model: 'gpt-5.4-codex',
      reasoningEffort: 'high',
      permissionMode: 'full_access',
    });

    expect(mocks.createSession).toHaveBeenCalledWith(
      '/Users/me/.agenteam/projects/CodexTeam',
      'codex',
      expect.objectContaining({
        runtimeSource: 'managed-provider',
        providerId: 'codex-sub',
        providerExecutionIdentity: {
          kind: 'runtime-backed-provider',
          providerId: 'codex-sub',
          runtime: 'codex',
          runtimeSource: 'managed-provider',
          model: 'gpt-5.4-codex',
        },
        model: 'gpt-5.4-codex',
        reasoningEffort: 'high',
        permissionMode: 'no-restrictions',
      }),
    );
    expect(session.id).toBe('real-sess-1');
    expect(session.title).toBe('Codex 专家');
  });

  it('preserves full reasoning effort tiers (max / xhigh / default) in agent defaults and employee target', async () => {
    const { buildEmployeeDefaultTarget, buildTemplateTeamAgentDefaults } = await import('./templateProvisioner');
    const baseMember = {
      localId: 'm1',
      roleKind: 'lead' as const,
      name: '负责人',
      roleTitle: '负责人',
      avatarBadge: '负',
      imDefaultReceiver: true,
      removable: false,
      permissionMode: 'auto' as const,
      identityPrompt: '',
    };

    expect(
      buildEmployeeDefaultTarget({
        ...baseMember,
        runtime: 'builtin',
        providerId: 'deepseek',
        model: 'deepseek-flash',
        reasoningEffort: 'max',
      }),
    ).toEqual({
      runtime: 'builtin',
      providerId: 'deepseek',
      model: 'deepseek-flash',
      reasoningEffort: 'max',
    });

    expect(
      buildEmployeeDefaultTarget({
        ...baseMember,
        runtime: 'codex',
        providerId: 'system-codex-cli',
        model: 'gpt-5.3-codex',
        reasoningEffort: 'xhigh',
      }),
    ).toEqual({
      runtime: 'codex',
      providerId: 'system-codex-cli',
      model: 'gpt-5.3-codex',
      reasoningEffort: 'xhigh',
    });

    expect(
      buildTemplateTeamAgentDefaults(undefined, {
        ...baseMember,
        runtime: 'claude-code',
        providerId: 'claude-code-cli',
        model: 'claude-sonnet-4-6',
        reasoningEffort: 'default',
      }),
    ).toMatchObject({
      runtime: 'claude-code',
      runtimeConfig: {
        source: 'system-cli',
        model: 'claude-sonnet-4-6',
        reasoningEffort: 'default',
      },
    });
  });
});
