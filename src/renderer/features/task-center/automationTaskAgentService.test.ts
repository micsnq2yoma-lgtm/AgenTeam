import { formatCronExpression } from '@/types/cronTask';
import { countActiveRules, ruleTime, ruleSummary } from './automationDisplay';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createSession: vi.fn(),
  deleteSession: vi.fn(async () => ({ deleted: true })),
  getSessionDetails: vi.fn(),
  updateSession: vi.fn(),
  taskCreateDirect: vi.fn(),
  taskDelete: vi.fn(async () => undefined),
  taskRun: vi.fn(),
  taskRerun: vi.fn(),
  taskUpdate: vi.fn(),
  taskAppendSession: vi.fn(),
  taskUpdateStatus: vi.fn(),
  releaseSessionSidecar: vi.fn(async () => true),
}));

vi.mock('@tauri-apps/api/path', () => ({
  join: vi.fn(async (...parts: string[]) => parts.join('/')),
}));

vi.mock('@tauri-apps/plugin-fs', () => ({
  mkdir: vi.fn(async () => undefined),
}));

vi.mock('@/api/sessionClient', () => ({
  createSession: mocks.createSession,
  deleteSession: mocks.deleteSession,
  getSessionDetails: mocks.getSessionDetails,
  updateSession: mocks.updateSession,
}));

vi.mock('@/api/taskCenter', () => ({
  taskSetAudience: async (id: string) => makeTask({ id }),
  taskCreateDirect: mocks.taskCreateDirect,
  taskDelete: mocks.taskDelete,
  taskRun: mocks.taskRun,
  taskRerun: mocks.taskRerun,
  taskUpdate: mocks.taskUpdate,
  taskAppendSession: mocks.taskAppendSession,
  taskUpdateStatus: mocks.taskUpdateStatus,
}));

vi.mock('@/api/tauriClient', () => ({
  releaseSessionSidecar: mocks.releaseSessionSidecar,
}));

import {
  isAutomationTaskAgentProject,
  isProjectVisibleToUser,
  type AppConfig,
  type Project,
  type Provider,
} from '@/config/types';
import type { Task } from '../../../shared/types/task';
import {
  buildAutomationSchedulePayload,
  buildModelSelectionValue,
  createIndependentAutomationTask,
  deleteAutomationTaskAgent,
  ensureAutomationTaskSession,
  formatAutomationScheduleLabel,
  automationSchedulePatch,
  GLOBAL_DEFAULT_MODEL_VALUE,
  isIndependentAutomationTask,
  isVisibleInAutomationTaskCenter,
  parseTaskScheduleForEditor,
  resolveAutomationModelOptions,
  resolveAutomationTaskSource,
  resolveAutomationTaskStatusBucket,
  resolveTaskNavigationSessionId,
  updateAutomationTaskModel,
} from './automationTaskAgentService';

const baseProviders: Provider[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    vendor: 'DeepSeek',
    cloudProvider: 'DeepSeek',
    type: 'api',
    primaryModel: 'deepseek-chat',
    isBuiltin: true,
    config: { baseUrl: 'https://api.deepseek.com' },
    models: [
      { model: 'deepseek-chat', modelName: 'DeepSeek Chat', modelSeries: 'deepseek' },
      { model: 'deepseek-reasoner', modelName: 'DeepSeek Reasoner', modelSeries: 'deepseek' },
    ],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    vendor: 'Anthropic',
    cloudProvider: 'Anthropic',
    type: 'api',
    primaryModel: 'claude-sonnet-4-5',
    isBuiltin: true,
    config: { baseUrl: 'https://api.anthropic.com' },
    models: [
      { model: 'claude-sonnet-4-5', modelName: 'Claude Sonnet 4.5', modelSeries: 'claude' },
    ],
  },
];

const baseConfig = {
  defaultProviderId: 'deepseek',
  defaultModelSelection: { providerId: 'deepseek', model: 'deepseek-chat' },
} as unknown as AppConfig;

const apiKeys = {
  deepseek: 'sk-ds-test',
  anthropic: 'sk-ant-test',
};

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'proj-auto-1',
    name: 'task-1',
    displayName: '每日简报',
    path: '/home/.agenteam/automation-agents/task-1',
    providerId: null,
    permissionMode: null,
    hidden: true,
    automationTaskAgent: true,
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    name: '每日简报',
    executor: 'agent',
    workspaceId: 'proj-auto-1',
    workspacePath: '/home/.agenteam/automation-agents/task-1',
    executionMode: 'recurring',
    runMode: 'single-session',
    cronExpression: '0 9 * * *',
    preselectedSessionId: 'sess-1',
    sessionIds: ['sess-1'],
    status: 'todo',
    effectiveAudience: 'user_automation',
    tags: ['automation-agent'],
    createdAt: 1000,
    updatedAt: 2000,
    statusHistory: [],
    dispatchOrigin: 'direct',
    ...overrides,
  };
}

describe('automationTaskAgentService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('guarantees zero leakage of independent automation task agents into user-visible team lists', () => {
    const autoProjectHidden = makeProject({ hidden: true, automationTaskAgent: true });
    const autoProjectUnflaggedHidden = makeProject({ hidden: false, automationTaskAgent: true });
    const normalTeamProject = makeProject({
      id: 'team-1',
      hidden: false,
      automationTaskAgent: undefined,
    });

    expect(isAutomationTaskAgentProject(autoProjectHidden)).toBe(true);
    expect(isProjectVisibleToUser(autoProjectHidden)).toBe(false);
    expect(isProjectVisibleToUser(autoProjectUnflaggedHidden)).toBe(false);
    expect(isProjectVisibleToUser(normalTeamProject)).toBe(true);
  });

  it('filters TaskCenter strictly to independent automation tasks and excludes legacy team tasks', () => {
    const projects = [
      makeProject({ id: 'proj-auto-1', automationTaskAgent: true, hidden: true }),
      makeProject({ id: 'team-1', path: '/work/team-1', automationTaskAgent: undefined, hidden: false }),
    ];
    const independent = makeTask({ id: 't-auto', workspaceId: 'proj-auto-1' });
    const legacyTeamTask = makeTask({
      id: 't-legacy',
      workspaceId: 'team-1',
      workspacePath: '/work/team-1',
    });
    const managedTask = makeTask({
      id: 't-managed',
      workspaceId: 'proj-auto-1',
      managedKind: 'memory_gardener',
    });

    expect(isIndependentAutomationTask(independent, projects)).toBe(true);
    expect(isIndependentAutomationTask(legacyTeamTask, projects)).toBe(false);
    expect(isIndependentAutomationTask(managedTask, projects)).toBe(false);
  });

  it('resolves global default and real provider model options', () => {
    const { globalDefault, options } = resolveAutomationModelOptions({
      providers: baseProviders,
      apiKeys,
      config: baseConfig,
    });

    expect(globalDefault.providerId).toBe('deepseek');
    expect(globalDefault.model).toBe('deepseek-chat');
    expect(options[0]?.value).toBe(GLOBAL_DEFAULT_MODEL_VALUE);
    expect(options[0]?.label).toContain('DeepSeek Chat');
    expect(options.some((o) => o.value === 'anthropic::claude-sonnet-4-5')).toBe(true);
  });

  it('builds and parses all four schedule modes cleanly', () => {
    const daily = buildAutomationSchedulePayload({
      kind: 'daily',
      dailyTime: '08:30',
      intervalMinutes: 30,
      conditionCommand: '',
      onceAt: '',
    });
    expect(daily.executionMode).toBe('recurring');
    expect(daily.cronExpression).toBe('30 8 * * *');
    expect(formatAutomationScheduleLabel({ ...makeTask(), ...daily })).toBe('每天 08:30');

    const interval = buildAutomationSchedulePayload({
      kind: 'interval',
      dailyTime: '09:00',
      intervalMinutes: 15,
      conditionCommand: '',
      onceAt: '',
    });
    expect(interval.intervalMinutes).toBe(15);
    expect(formatAutomationScheduleLabel({ ...makeTask(), cronExpression: undefined, ...interval })).toBe('每 15 分钟');

    const condition = buildAutomationSchedulePayload({
      kind: 'condition',
      dailyTime: '09:00',
      intervalMinutes: 10,
      conditionCommand: 'node check.mjs --strict',
      onceAt: '',
    });
    expect(condition.trigger?.detector.type).toBe('command');
    const weekly = makeTask({ ...condition, cronExpression: '55 8 * * 1', cronTimezone: undefined });
    expect(formatAutomationScheduleLabel(weekly)).toBe('每周一 08:55');
    expect(automationSchedulePatch(weekly, parseTaskScheduleForEditor(weekly))).toEqual({});
    expect(parseTaskScheduleForEditor({ ...makeTask(), cronExpression: undefined, ...condition }).conditionCommand).toBe(
      'node check.mjs --strict',
    );

    const once = buildAutomationSchedulePayload({
      kind: 'once',
      dailyTime: '09:00',
      intervalMinutes: 30,
      conditionCommand: '',
      onceAt: '',
    });
    expect(once.executionMode).toBe('once');
  });

  it('creates an isolated automation task agent, session, and Task with explicit model propagation', async () => {
    const addProject = vi.fn(async (path: string) =>
      makeProject({ id: 'proj-new', path, hidden: false, automationTaskAgent: undefined }),
    );
    const patchProject = vi.fn(async () => undefined);
    mocks.createSession.mockResolvedValue({
      id: 'sess-new',
      agentDir: '/isolated/task-new',
      title: '竞品监控',
      createdAt: '2026-12-12T00:00:00Z',
      lastActiveAt: '2026-12-12T00:00:00Z',
    });
    mocks.updateSession.mockResolvedValue(null);
    mocks.taskCreateDirect.mockResolvedValue(
      makeTask({
        id: 'task-new',
        name: '竞品监控',
        workspaceId: 'proj-new',
        workspacePath: '/isolated/task-new',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-5',
        preselectedSessionId: 'sess-new',
      }),
    );

    const result = await createIndependentAutomationTask(
      {
        name: '竞品监控',
        instructions: '每天抓取竞品更新并总结',
        modelValue: buildModelSelectionValue('anthropic', 'claude-sonnet-4-5'),
        schedule: {
          kind: 'daily',
          dailyTime: '09:00',
          intervalMinutes: 30,
          conditionCommand: '',
          onceAt: '',
        },
      },
      {
        config: baseConfig,
        providers: baseProviders,
        apiKeys,
        addProject,
        patchProject,
        createWorkspaceDir: async () => '/isolated/task-new',
      },
    );

    expect(patchProject).toHaveBeenCalledWith('proj-new', {
      displayName: '竞品监控',
      hidden: true,
      automationTaskAgent: true,
      providerId: 'anthropic',
      model: 'claude-sonnet-4-5',
    });
    expect(mocks.createSession).toHaveBeenCalledWith(
      '/isolated/task-new',
      undefined,
      expect.objectContaining({
        providerId: 'anthropic',
        model: 'claude-sonnet-4-5',
        seedMaxPermission: true,
      }),
    );
    expect(mocks.taskCreateDirect).toHaveBeenCalledWith(
      expect.objectContaining({
        name: '竞品监控',
        workspaceId: 'proj-new',
        workspacePath: '/isolated/task-new',
        runMode: 'single-session',
        preselectedSessionId: 'sess-new',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-5',
      }),
    );
    expect(mocks.taskRun).not.toHaveBeenCalled();
    expect(result.task.id).toBe('task-new');
  });

  it('auto-creates and binds a real session when a task has no sessionId (never falls back to workspaceId)', async () => {
    mocks.createSession.mockResolvedValue({
      id: 'sess-created-real',
      agentDir: '/home/.agenteam/automation-agents/task-1',
      title: '每日简报',
      createdAt: '2026-12-12T00:00:00Z',
      lastActiveAt: '2026-12-12T00:00:00Z',
    });
    mocks.updateSession.mockResolvedValue(null);
    mocks.taskAppendSession.mockResolvedValue(makeTask());
    mocks.taskUpdate.mockResolvedValue(makeTask({ preselectedSessionId: 'sess-created-real' }));

    const ensured = await ensureAutomationTaskSession({
      task: makeTask({ preselectedSessionId: undefined, sessionIds: [] }),
      project: makeProject(),
      providers: baseProviders,
      config: baseConfig,
      apiKeys,
    });

    expect(ensured.created).toBe(true);
    expect(ensured.sessionId).toBe('sess-created-real');
    expect(ensured.sessionId).not.toBe('proj-auto-1');
    expect(mocks.taskAppendSession).toHaveBeenCalledWith('task-1', 'sess-created-real');
    expect(mocks.taskUpdate).toHaveBeenCalledWith({
      id: 'task-1',
      runMode: 'single-session',
      preselectedSessionId: 'sess-created-real',
    });
  });

  it('propagates inline model changes to Task, Project, and live Session', async () => {
    const patchProject = vi.fn(async () => undefined);
    mocks.taskUpdate.mockResolvedValue(
      makeTask({ providerId: 'anthropic', model: 'claude-sonnet-4-5' }),
    );
    mocks.updateSession.mockResolvedValue(null);

    await updateAutomationTaskModel({
      task: makeTask(),
      project: makeProject(),
      sessionId: 'sess-1',
      owner: { type: 'tab', id: 'automation-task-task-1' },
      modelValue: 'anthropic::claude-sonnet-4-5',
      providers: baseProviders,
      config: baseConfig,
      apiKeys,
      patchProject,
    });

    expect(mocks.taskUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'task-1',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-5',
        clearRuntimeOverride: true,
      }),
    );
    expect(patchProject).toHaveBeenCalledWith('proj-auto-1', {
      providerId: 'anthropic',
      model: 'claude-sonnet-4-5',
    });
    expect(mocks.updateSession).toHaveBeenCalledWith(
      'sess-1',
      expect.objectContaining({
        providerId: 'anthropic',
        model: 'claude-sonnet-4-5',
      }),
      { type: 'tab', id: 'automation-task-task-1' },
    );
  });

  it('maps status buckets accurately for running, scheduled, and paused tasks', () => {
    expect(resolveAutomationTaskStatusBucket({ status: 'running' })).toBe('scheduled');
    expect(resolveAutomationTaskStatusBucket({ status: 'todo', executionState: 'checking' })).toBe('running');
    expect(resolveAutomationTaskStatusBucket({ status: 'todo' })).toBe('scheduled');
    expect(resolveAutomationTaskStatusBucket({ status: 'stopped' })).toBe('paused');
  });

  it('auto-recreates and rebinds a fresh session when persisted sessionId is stale/deleted (P2-3)', async () => {
    mocks.getSessionDetails.mockResolvedValueOnce(null);
    mocks.createSession.mockResolvedValueOnce({
      id: 'sess-rebuilt',
      agentDir: '/home/.agenteam/automation-agents/task-1',
      title: '每日简报',
      createdAt: '2026-12-12T00:00:00Z',
      lastActiveAt: '2026-12-12T00:00:00Z',
    });
    mocks.updateSession.mockResolvedValueOnce(null);
    mocks.taskAppendSession.mockResolvedValueOnce(makeTask());
    mocks.taskUpdate.mockResolvedValueOnce(makeTask({ preselectedSessionId: 'sess-rebuilt' }));

    const ensured = await ensureAutomationTaskSession({
      task: makeTask({ preselectedSessionId: 'sess-stale-deleted', sessionIds: ['sess-stale-deleted'] }),
      project: makeProject(),
      providers: baseProviders,
      config: baseConfig,
      apiKeys,
    });

    expect(mocks.getSessionDetails).toHaveBeenCalledWith('sess-stale-deleted');
    expect(ensured.created).toBe(true);
    expect(ensured.sessionId).toBe('sess-rebuilt');
    expect(mocks.taskUpdate).toHaveBeenCalledWith({
      id: 'task-1',
      runMode: 'single-session',
      preselectedSessionId: 'sess-rebuilt',
    });
  });

  it('deletes task, sessions, and hidden automationTaskAgent project without touching regular team projects (P1-3)', async () => {
    const removeProject = vi.fn(async () => undefined);

    await deleteAutomationTaskAgent({
      task: makeTask({ id: 'task-1', preselectedSessionId: 'sess-1', sessionIds: ['sess-1', 'sess-2'] }),
      project: makeProject({ id: 'proj-auto-1', automationTaskAgent: true, hidden: true }),
      sessionId: 'sess-1',
      tabId: 'automation-task-task-1',
      removeProject,
    });

    expect(mocks.taskDelete).toHaveBeenCalledWith('task-1');
    expect(mocks.releaseSessionSidecar).toHaveBeenCalledWith('sess-1', 'tab', 'automation-task-task-1');
    expect(mocks.deleteSession).toHaveBeenCalledWith('sess-1', ['automation-task-task-1']);
    expect(mocks.deleteSession).toHaveBeenCalledWith('sess-2', ['automation-task-task-1']);
    expect(removeProject).toHaveBeenCalledWith('proj-auto-1');

    // Safety guard: NEVER remove a regular non-automation team project.
    removeProject.mockClear();
    await deleteAutomationTaskAgent({
      task: makeTask({ id: 'task-regular' }),
      project: makeProject({ id: 'team-regular', automationTaskAgent: undefined, hidden: false }),
      removeProject,
    });
    expect(removeProject).not.toHaveBeenCalled();
  });

  it('includes team scheduled/recurring/active tasks in Automation Task Center while filtering historical one-shot noise', () => {
    const projects = [
      makeProject({ id: 'proj-auto-1', automationTaskAgent: true, hidden: true }),
      makeProject({
        id: 'team-steward',
        name: 'steward',
        displayName: '管家团队',
        path: '/work/steward',
        automationTaskAgent: undefined,
        hidden: false,
      }),
    ];

    const independent = makeTask({ id: 't-auto', workspaceId: 'proj-auto-1' });
    const teamRecurring = makeTask({
      id: 't-team-recurring',
      workspaceId: 'team-steward',
      workspacePath: '/work/steward',
      executionMode: 'recurring',
      status: 'todo',
    });
    const teamScheduledStopped = makeTask({
      id: 't-team-scheduled',
      workspaceId: 'team-steward',
      workspacePath: '/work/steward',
      executionMode: 'scheduled',
      cronExpression: undefined,
      dispatchAt: Date.parse('2026-12-20T09:00:00Z'),
      status: 'stopped',
    });
    const teamRunningOnce = makeTask({
      id: 't-team-running-once',
      workspaceId: 'team-steward',
      workspacePath: '/work/steward',
      executionMode: 'once',
      cronExpression: undefined,
      status: 'running',
    });
    const teamDetector = makeTask({
      id: 't-team-detector',
      workspaceId: 'team-steward',
      workspacePath: '/work/steward',
      executionMode: 'once',
      cronExpression: undefined,
      status: 'todo',
      trigger: {
        source: { type: 'time' },
        detector: { type: 'command', command: { executable: 'node', args: ['check.mjs'] } },
      },
    });
    const teamDoneOnceNoise = makeTask({
      id: 't-team-done-once',
      workspaceId: 'team-steward',
      workspacePath: '/work/steward',
      executionMode: 'once',
      cronExpression: undefined,
      intervalMinutes: undefined,
      dispatchAt: undefined,
      status: 'done',
    });
    const teamArchivedRecurring = makeTask({
      id: 't-team-archived',
      workspaceId: 'team-steward',
      workspacePath: '/work/steward',
      executionMode: 'recurring',
      status: 'archived',
    });
    const teamDoneRecurringWithMaxExec = makeTask({
      id: 't-team-ci-watch-done',
      name: 'Watch AgenTeam 0.7.9 Windows release CI',
      workspaceId: 'team-steward',
      workspacePath: '/work/steward',
      executionMode: 'recurring',
      cronExpression: undefined,
      intervalMinutes: 5,
      endConditions: { aiCanExit: false, maxExecutions: 1 },
      executionCount: 1,
      status: 'done',
    });
    const teamDoneRecurringNoMax = makeTask({
      id: 't-team-recurring-done-no-max',
      workspaceId: 'team-steward',
      workspacePath: '/work/steward',
      executionMode: 'recurring',
      cronExpression: '0 9 * * *',
      status: 'done',
    });
    const teamExhaustedStoppedRecurring = makeTask({
      id: 't-team-ci-watch-exhausted-stopped',
      name: '盯守 PR #19 CI 终态',
      workspaceId: 'team-steward',
      workspacePath: '/work/steward',
      executionMode: 'recurring',
      cronExpression: undefined,
      intervalMinutes: 5,
      endConditions: { aiCanExit: false, maxExecutions: 1 },
      executionCount: 1,
      status: 'stopped',
    });
    const teamUserPausedRecurring = makeTask({
      id: 't-team-user-paused-brief',
      name: '行业简报 · 智能体与具身智能',
      workspaceId: 'team-steward',
      workspacePath: '/work/steward',
      executionMode: 'recurring',
      cronExpression: '0 8 * * *',
      status: 'stopped',
      statusHistory: [
        {
          from: 'todo',
          to: 'stopped',
          at: 3000,
          actor: 'user',
          source: 'ui',
          message: 'Paused by user',
        },
      ],
    });
    const teamAgentCliStoppedWatch = makeTask({
      id: 't-team-agent-cli-stopped-watch',
      name: 'CI 盯守（CLI 取消）',
      workspaceId: 'team-steward',
      workspacePath: '/work/steward',
      executionMode: 'recurring',
      cronExpression: undefined,
      intervalMinutes: 5,
      endConditions: { aiCanExit: false, maxExecutions: 1 },
      executionCount: 0,
      status: 'stopped',
      statusHistory: [
        {
          from: 'running',
          to: 'stopped',
          at: 3000,
          actor: 'agent',
          source: 'cli',
          message: 'Stopped via admin CLI',
        },
      ],
    });
    const teamExhaustedBlockedWatch = makeTask({
      id: 't-team-exhausted-blocked-watch',
      name: '已耗尽次数的阻塞盯守任务',
      workspaceId: 'team-steward',
      workspacePath: '/work/steward',
      executionMode: 'recurring',
      cronExpression: undefined,
      intervalMinutes: 5,
      endConditions: { aiCanExit: false, maxExecutions: 1 },
      executionCount: 1,
      status: 'blocked',
    });
    const teamActiveRenewal = makeTask({
      id: 't-team-renewal-reminder',
      name: '订阅续费提醒',
      workspaceId: 'team-steward',
      workspacePath: '/work/steward',
      executionMode: 'recurring',
      cronExpression: '0 9 1 * *',
      status: 'running',
    });
    const managedJob = makeTask({
      id: 't-managed',
      workspaceId: 'team-steward',
      workspacePath: '/work/steward',
      managedKind: 'memory_gardener',
    });

    expect(isVisibleInAutomationTaskCenter(independent, projects)).toBe(true);
    expect(isVisibleInAutomationTaskCenter(teamRecurring, projects)).toBe(true);
    expect(isVisibleInAutomationTaskCenter(teamScheduledStopped, projects)).toBe(true);
    expect(isVisibleInAutomationTaskCenter(teamRunningOnce, projects)).toBe(true);
    expect(isVisibleInAutomationTaskCenter(teamDetector, projects)).toBe(true);
    expect(isVisibleInAutomationTaskCenter(teamUserPausedRecurring, projects)).toBe(true);
    expect(isVisibleInAutomationTaskCenter(teamActiveRenewal, projects)).toBe(true);
    expect(isVisibleInAutomationTaskCenter(teamDoneOnceNoise, projects)).toBe(false);
    expect(isVisibleInAutomationTaskCenter(teamDoneRecurringWithMaxExec, projects)).toBe(false);
    expect(isVisibleInAutomationTaskCenter(teamDoneRecurringNoMax, projects)).toBe(false);
    expect(isVisibleInAutomationTaskCenter(teamExhaustedStoppedRecurring, projects)).toBe(false);
    expect(isVisibleInAutomationTaskCenter(teamAgentCliStoppedWatch, projects)).toBe(false);
    expect(isVisibleInAutomationTaskCenter(teamExhaustedBlockedWatch, projects)).toBe(false);
    expect(isVisibleInAutomationTaskCenter(teamArchivedRecurring, projects)).toBe(false);
    expect(isVisibleInAutomationTaskCenter(managedJob, projects)).toBe(false);
  });

  it('resolves source attribution for independent, known team, and missing-project fallback safely', () => {
    const projects = [
      makeProject({ id: 'proj-auto-1', automationTaskAgent: true, hidden: true }),
      makeProject({
        id: 'team-steward',
        name: 'steward',
        displayName: '管家团队',
        path: '/work/steward',
        automationTaskAgent: undefined,
        hidden: false,
      }),
    ];

    const sourceLabels = {
      independentLabel: '独立智能体',
      fallbackTeamLabel: '未知团队',
    };

    const autoSource = resolveAutomationTaskSource(
      makeTask({ workspaceId: 'proj-auto-1' }),
      projects,
      sourceLabels,
    );
    expect(autoSource.kind).toBe('independent');
    expect(autoSource.key).toBe('independent');
    expect(autoSource.label).toBe('独立智能体');

    const teamSource = resolveAutomationTaskSource(
      makeTask({ workspaceId: 'team-steward', workspacePath: '/work/steward' }),
      projects,
      sourceLabels,
    );
    expect(teamSource.kind).toBe('team');
    expect(teamSource.key).toBe('team:team-steward');
    expect(teamSource.label).toBe('管家团队');

    const orphanedSource = resolveAutomationTaskSource(
      makeTask({ workspaceId: 'deleted-team-id', workspacePath: '/work/archived-team' }),
      projects,
      sourceLabels,
    );
    expect(orphanedSource.kind).toBe('team');
    expect(orphanedSource.key).toBe('team:deleted-team-id');
    expect(orphanedSource.label).toBe('未知团队');

    const emptyPathSource = resolveAutomationTaskSource(
      makeTask({ workspaceId: '', workspacePath: '' }),
      projects,
      sourceLabels,
    );
    expect(emptyPathSource.kind).toBe('team');
    expect(emptyPathSource.key).toBe('team:unknown');
    expect(emptyPathSource.label).toBe('未知团队');

    expect(
      resolveTaskNavigationSessionId({
        lastExecution: { at: 1000, trigger: 'scheduled', success: true, durationMs: 10, sessionId: 'sess-active' },
        preselectedSessionId: 'sess-pre',
        sessionIds: ['sess-1', 'sess-2'],
      }),
    ).toBe('sess-active');
    expect(
      resolveTaskNavigationSessionId({
        lastExecution: undefined,
        preselectedSessionId: 'sess-pre',
        sessionIds: ['sess-1', 'sess-2'],
      }),
    ).toBe('sess-2');
    expect(
      resolveTaskNavigationSessionId({
        lastExecution: undefined,
        preselectedSessionId: 'sess-pre',
        sessionIds: [],
      }),
    ).toBe('sess-pre');
    expect(
      resolveTaskNavigationSessionId({
        lastExecution: undefined,
        preselectedSessionId: undefined,
        sessionIds: [],
      }),
    ).toBeNull();
  });

  it('uses only safe summaries and counts active user rules', () => {
    expect(ruleSummary(makeTask({ humanSummary: '周报', description: 'workspace/test' }))).toBe('周报');
    for (const description of ['workspace/test', 'a\nb', 'system: test', '55 8 * * 1',
      'a68f9de2-fd4c-3d49-2779-d6ed2652b7ec', 'Error: stack', 'Run node scripts/check-ci.mjs --json', '执行 /Users/agent/private', 'HTTP 429 Too Many Requests', '请执行以下步骤：检查仓库', 'at Object.run (file:///tmp/job.js:10:2)']) {
      expect(ruleSummary(makeTask({ description }))).toBe('');
    }
    const active = makeTask({ status: 'running' });
    expect(countActiveRules([active, { ...active, effectiveAudience: 'internal_watcher' },
      { ...active, effectiveAudience: 'system' }, { ...active, effectiveAudience: 'unclassified' },
      { ...active, status: 'stopped' }])).toBe(1);
  });
});

describe('human automation rules', () => {
  it.each([
    ['55 8 * * 1', '每周一 08:55'], ['0 9 * * 5', '每周五 09:00'],
    ['0 9 * * 1-5', '工作日 09:00'], ['0 9 * * *', '每天 09:00'],
    ['0 9 3 * *', '每月3日 09:00'], ['0 9 * * 1,3,5', '每周一、三、五 09:00'],
    ['*/15 * * * *', '每 15 分钟'], ['0 */2 * * *', '每 2 小时'],
    ['1,5 7-9 * 2 *', '自定义周期'],
  ])('formats %s', (cronExpression, expected) => {
    expect(formatAutomationScheduleLabel(makeTask({ cronExpression, cronTimezone: undefined }))).toBe(expected);
  });
  it('formats both language and timezone deterministically', () => {
    expect(formatAutomationScheduleLabel(makeTask({ cronExpression: '0 9 * * 0', cronTimezone: undefined }), 'en-US')).toBe('Sun 09:00');
    expect(ruleTime(Date.UTC(2026, 0, 1, 1, 30), 'Asia/Shanghai')).toContain('09:30');
  });

  it('does not expose a legacy schedule while the translator loads', () => {
    expect(formatCronExpression('55 8 * * 1')).toBe('每周一 08:55');
    expect(formatCronExpression('1,5 7-9 * 2 *')).not.toContain('7-9');
  });

  it('keeps weekly cron and detector intact on rename', () => {
    const task = makeTask({ cronExpression: '55 8 * * 1', cronTimezone: 'Asia/Shanghai' });
    const draft = parseTaskScheduleForEditor(task);
    expect(draft.cronExpression).toBe(task.cronExpression);
    expect(automationSchedulePatch(task, draft)).toEqual({});
  });
  it.each(['internal_watcher', 'system', 'unclassified', undefined] as const)('excludes %s even while executing', (effectiveAudience) => {
    expect(isVisibleInAutomationTaskCenter(makeTask({ effectiveAudience, executionState: 'running' }), [])).toBe(false);
  });
});
