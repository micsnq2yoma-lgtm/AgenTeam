import { i18n } from '@/i18n';
import { beforeAll, describe, expect, it } from 'vitest';

import type { SessionMetadata } from '@/api/sessionClient';
import type { EmployeeRecord } from '@/config/services/employeeService';
import type { Project } from '@/config/types';
import type { SessionActivity } from '@/hooks/useSessionActivity';
import type { CronTask } from '@/types/cronTask';
import type { ProjectItem } from '../../../shared/types/projectManagement';
import type { Task } from '../../../shared/types/task';
import { aggregateProjectManagementItems } from './autoSyncAggregator';

const NOW_ISO = '2026-12-15T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

/**
 * Build an ISO timestamp anchored at local noon so deadline fixtures keep the
 * same local calendar date in every timezone (DEF-002: UTC midnight could fall
 * on the previous local day in negative-offset zones).
 */
function localNoonIso(year: number, month: number, day: number): string {
  return new Date(year, month - 1, day, 12, 0, 0).toISOString();
}

const PROJECTS: Project[] = [
  { id: 'proj-atm', name: 'ATM修改', path: '/work/atm', agentId: 'agent-atm', providerId: 'default', permissionMode: 'auto' },
  { id: 'proj-hidden', name: '隐藏项目', path: '/work/hidden', agentId: 'agent-hidden', hidden: true, providerId: 'default', permissionMode: 'auto' },
];

const EMPLOYEES: EmployeeRecord[] = [
  {
    id: 'emp-1',
    teamAgentId: 'agent-atm',
    name: '智能体一号',
    activeSessionId: 'sess-recent-idle',
    archivedSessionIds: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-15T10:00:00.000Z',
  },
];

function makeSession(overrides: Partial<SessionMetadata> = {}): SessionMetadata {
  return {
    id: 'sess-1',
    agentDir: '/work/atm',
    title: '默认会话',
    createdAt: '2026-12-15T08:00:00.000Z',
    lastActiveAt: '2026-12-15T11:30:00.000Z',
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    name: '每日构建巡检',
    description: '',
    status: 'running',
    workspaceId: 'proj-atm',
    workspacePath: '/work/atm',
    sessionIds: ['sess-task-1'],
    createdAt: Date.parse('2026-12-15T06:00:00.000Z'),
    updatedAt: Date.parse('2026-12-15T11:00:00.000Z'),
    ...overrides,
  } as Task;
}

beforeAll(async () => { await i18n.changeLanguage('zh-CN'); });

describe('aggregateProjectManagementItems', () => {
  it('surfaces missing proof and distinguishes dormant threads', () => {
    const binding = { platform: 'github', containerId: 'Org/R', threadId: 'pr#1', role: 'owner', status: 'active', boundAt: 1, updatedAt: 1 } as const;
    const project = (task: Task) => aggregateProjectManagementItems({
      projects: [], employees: [], sessions: [], sessionActivity: new Map(), tasks: [task],
      manualItems: [], nowMs: NOW_MS,
    })[0];
    const pending = project(makeTask({ status: 'blocked', externalThreads: [binding], missingEvidence: ['live'],
      completionEvidence: [{ id: 'live', label: '线上验收', kind: 'verification', status: 'pending', required: true }] }));
    expect(pending.status).toBe('waiting_user');
    expect(pending.blockerNote).toContain('缺 1 项完成证据：线上验收');
    expect(pending.blockerNote).toContain('github Org/R pr#1');
    expect(project(makeTask({ status: 'done', dormant: true })).blockerNote).toContain('休眠');
  });
  it('resolves stable identity and normalized path while retaining deleted team snapshots', () => {
    const manualItems = [
      { teamAgentId: 'agent-atm' }, { workspacePath: '/work/atm/' }, { teamId: 'proj-atm' },
      { teamAgentId: 'deleted', workspacePath: '/work/atm' },
    ].map((link, index) => ({
      ...link, id: String(index), title: 'T', teamName: '旧名', status: 'in_progress',
      startDate: '2026-12-14', dueDate: '2026-12-18', updatedAt: NOW_ISO,
    } as ProjectItem));
    const items = aggregateProjectManagementItems({
      projects: [{ ...PROJECTS[0], displayName: '当前团队' }], employees: EMPLOYEES,
      agents: [{ id: 'agent-atm', name: '不同的智能体名' }],
      sessions: [makeSession()], sessionActivity: new Map([['sess-1', 'running']]),
      tasks: [makeTask()], manualItems, nowMs: NOW_MS,
    });
    expect(items).toHaveLength(6);
    for (const row of items) expect(row.teamName).toBe(row.id === '3' ? '旧名' : '当前团队');
  });

  it('prefers a task workspace ID when the creation path now belongs to another team', () => {
    const items = aggregateProjectManagementItems({
      projects: [
        { ...PROJECTS[0], id: 'other', agentId: 'other', displayName: '占用旧路径' },
        { ...PROJECTS[0], path: '/work/new', displayName: '当前团队' },
      ],
      tasks: [makeTask()], employees: [], sessions: [], sessionActivity: new Map(),
      manualItems: [], nowMs: NOW_MS,
    });
    expect(items[0]).toMatchObject({ teamName: '当前团队', workspacePath: '/work/new' });
  });

  it('maps live sessions and tasks, filters maintenance/meeting/managed noise, and deduplicates shared sessions', () => {
    const activity = new Map<string, SessionActivity>([
      ['sess-running', 'running'],
      ['sess-waiting', 'waiting_for_user'],
      ['sess-old-done', 'completed'],
    ]);

    const sessions: SessionMetadata[] = [
      makeSession({ id: 'sess-running', title: '开发自动同步功能' }),
      makeSession({ id: 'sess-waiting', title: '等你确认发版方案' }),
      makeSession({ id: 'sess-task-1', title: '与任务关联的会话（应被去重）' }),
      makeSession({ id: 'sess-maint', title: '维护会话', systemMaintenanceKind: 'memory_auto_update' }),
      makeSession({ id: 'sess-meeting', title: '早朝会议', sessionKind: 'meeting' } as Partial<SessionMetadata>),
      makeSession({ id: 'sess-hidden', agentDir: '/work/hidden', title: '隐藏团队会话' }),
      makeSession({ id: 'sess-old-done', title: '10天前完成', lastActiveAt: '2026-12-01T00:00:00.000Z' }),
      makeSession({ id: 'sess-recent-idle', title: '今天刚完成的员工会话', lastActiveAt: '2026-12-15T09:00:00.000Z' }),
    ];

    const tasks: Task[] = [
      makeTask({ id: 'task-1', name: '每日构建巡检', status: 'running', sessionIds: ['sess-task-1'] }),
      makeTask({ id: 'task-blocked', name: '待审批发布任务', status: 'blocked', sessionIds: [] }),
      makeTask({ id: 'task-managed', name: '系统记忆更新', managedKind: 'memory_auto_update_batch' }),
    ];

    const items = aggregateProjectManagementItems({
      projects: PROJECTS,
      employees: EMPLOYEES,
      sessions,
      sessionActivity: activity,
      tasks,
      manualItems: [],
      nowMs: NOW_MS,
    });

    const keys = items.map((i) => i.autoKey);
    expect(keys).toEqual([
      'session:sess-waiting',
      'task:task-blocked',
      'session:sess-running',
      'task:task-1',
      'session:sess-recent-idle',
    ]);

    // Waiting items come first and have waiting_user status; auto items default reminderEnabled = false.
    expect(items[0].status).toBe('waiting_user');
    expect(items[0].reminderEnabled).toBe(false);
    expect(items[1].status).toBe('waiting_user');
    expect(items[2].status).toBe('in_progress');
    expect(items[3].source).toBe('auto-task');
    expect(items[3].targetSessionId).toBe('sess-task-1');
    expect(items[4].status).toBe('done');
  });

  it('applies hiddenAutoKeys, autoOverrides, and merges cleanly with manual items', () => {
    const activity = new Map<string, SessionActivity>([
      ['sess-a', 'waiting_for_user'],
      ['sess-b', 'running'],
    ]);
    const manual: ProjectItem = {
      id: 'pm-manual-1',
      title: '手动里程碑',
      source: 'manual',
      teamName: 'ATM修改',
      status: 'in_progress',
      startDate: '2026-12-14',
      dueDate: '2026-12-18',
      reminderEnabled: true,
      remindAfterHours: 2,
      progressPercent: 40,
      updates: [],
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-15T10:00:00.000Z',
    };

    const items = aggregateProjectManagementItems({
      projects: PROJECTS,
      employees: EMPLOYEES,
      sessions: [
        makeSession({ id: 'sess-a', title: '待处理 A' }),
        makeSession({ id: 'sess-b', title: '隐藏项 B' }),
      ],
      sessionActivity: activity,
      tasks: [],
      manualItems: [manual],
      hiddenAutoKeys: ['session:sess-b'],
      autoOverrides: {
        'session:sess-a': {
          status: 'in_progress',
          reminderEnabled: true,
          dueDate: '2026-12-22',
        },
      },
      nowMs: NOW_MS,
    });

    expect(items.map((i) => i.id)).toEqual(['session:sess-a', 'pm-manual-1']);
    expect(items[0].status).toBe('in_progress');
    expect(items[0].reminderEnabled).toBe(true);
    expect(items[0].dueDate).toBe('2026-12-22');
  });

  it('lets live running/waiting/error states supersede a historical done override with live progress and blockers', () => {
    const doneOverride = {
      status: 'done' as const,
      progressPercent: 100,
      blockerNote: null,
      snoozedUntil: null,
    };
    const autoOverrides = {
      'session:sess-reactivated': doneOverride,
      'session:sess-reactivated-wait': doneOverride,
      'session:sess-reactivated-error': doneOverride,
      'session:sess-still-done': doneOverride,
      'task:task-reactivated': doneOverride,
    };
    const activity = new Map<string, SessionActivity>([
      ['sess-reactivated', 'running'],
      ['sess-reactivated-wait', 'waiting_for_user'],
      ['sess-reactivated-error', 'error'],
      ['sess-still-done', 'completed'],
    ]);

    const items = aggregateProjectManagementItems({
      projects: PROJECTS,
      employees: EMPLOYEES,
      sessions: [
        makeSession({ id: 'sess-reactivated', title: '重新活跃的会话' }),
        makeSession({ id: 'sess-reactivated-wait', title: '重新等待的会话' }),
        makeSession({ id: 'sess-reactivated-error', title: '重新报错的会话' }),
        makeSession({ id: 'sess-still-done', title: '仍然完成的会话' }),
      ],
      sessionActivity: activity,
      tasks: [
        makeTask({
          id: 'task-reactivated',
          name: '重新运行的任务',
          status: 'running',
          sessionIds: [],
        }),
      ],
      manualItems: [],
      autoOverrides,
      nowMs: NOW_MS,
    });

    const byKey = new Map(items.map((item) => [item.autoKey, item]));
    const reactivated = byKey.get('session:sess-reactivated')!;
    expect(reactivated.status).toBe('in_progress');
    expect(reactivated.progressPercent).toBe(55);
    expect(reactivated.blockerNote).toBeUndefined();

    const waiting = byKey.get('session:sess-reactivated-wait')!;
    expect(waiting.status).toBe('waiting_user');
    expect(waiting.progressPercent).toBe(80);
    expect(waiting.blockerNote).toBe('该会话正在等待你确认或输入');

    const errored = byKey.get('session:sess-reactivated-error')!;
    expect(errored.status).toBe('waiting_user');
    expect(errored.progressPercent).toBe(70);
    expect(errored.blockerNote).toBe('该会话上次运行出错，请查看处理');

    const task = byKey.get('task:task-reactivated')!;
    expect(task.status).toBe('in_progress');
    expect(task.progressPercent).toBe(55);

    // A completed source still honors the persisted done override.
    const stillDone = byKey.get('session:sess-still-done')!;
    expect(stillDone.status).toBe('done');
    expect(stillDone.progressPercent).toBe(100);
    expect(stillDone.blockerNote).toBeUndefined();
  });

  it('uses canonical session visibility (keeps desktop session with cronTaskId, filters assistant/prepared/archived/automation)', () => {
    const employeesWithArchived: EmployeeRecord[] = [
      {
        ...EMPLOYEES[0],
        archivedSessionIds: ['sess-archived'],
      },
    ];
    const activity = new Map<string, SessionActivity>([
      ['sess-desktop-with-cron', 'running'],
      ['sess-pure-automation', 'running'],
      ['sess-assistant', 'running'],
      ['sess-prepared', 'running'],
      ['sess-archived', 'running'],
    ]);

    const items = aggregateProjectManagementItems({
      projects: PROJECTS,
      employees: employeesWithArchived,
      sessions: [
        makeSession({
          id: 'sess-desktop-with-cron',
          title: '负责人普通对话（曾挂过定时任务）',
          origin: { kind: 'desktop', surface: 'new_chat_button' },
          cronTaskId: 'cron-legacy-x',
        }),
        makeSession({
          id: 'sess-pure-automation',
          title: '纯自动化运行历史',
          origin: { kind: 'automation', surface: 'cron' },
          cronTaskId: 'cron-legacy-y',
        }),
        makeSession({
          id: 'sess-assistant',
          title: '内置助理会话',
          sessionKind: 'assistant' as unknown as SessionMetadata['sessionKind'],
        }),
        makeSession({
          id: 'sess-prepared',
          title: '尚未物化会话',
          materializationState: 'prepared',
        }),
        makeSession({
          id: 'sess-archived',
          title: '已归档员工旧轮次',
        }),
      ],
      sessionActivity: activity,
      tasks: [],
      manualItems: [],
      nowMs: NOW_MS,
    });

    expect(items.map((i) => i.autoKey)).toEqual(['session:sess-desktop-with-cron']);
    expect(items[0].status).toBe('in_progress');
  });

  it('syncs legacy cronTasks (running/recent stopped/managed filter/dedup) and handles ISO task deadlines safely', () => {
    const activity = new Map<string, SessionActivity>([
      ['sess-cron-internal', 'running'],
    ]);

    const cronTasks: CronTask[] = [
      {
        id: 'cron-run-1',
        name: '旧版定时巡检',
        workspacePath: '/work/atm',
        sessionId: 'sidecar-sess-1',
        internalSessionId: 'sess-cron-internal',
        prompt: '检查服务状态',
        intervalMinutes: 30,
        endConditions: { aiCanExit: false, deadline: localNoonIso(2026, 12, 20) },
        runMode: 'single_session',
        status: 'running',
        executionCount: 3,
        createdAt: '2026-12-14T08:00:00.000Z',
        lastExecutedAt: '2026-12-15T11:00:00.000Z',
        updatedAt: '2026-12-15T11:00:00.000Z',
        notifyEnabled: true,
      },
      {
        id: 'cron-recent-stop',
        name: '刚完成的旧版定时任务',
        workspacePath: '/work/atm',
        sessionId: 'sess-cron-stop',
        prompt: '一次性汇总',
        intervalMinutes: 60,
        endConditions: { aiCanExit: true },
        runMode: 'single_session',
        status: 'stopped',
        executionCount: 1,
        createdAt: '2026-12-14T08:00:00.000Z',
        updatedAt: '2026-12-15T09:00:00.000Z',
        notifyEnabled: false,
      },
      {
        id: 'cron-old-stop',
        name: '15天前已停止',
        workspacePath: '/work/atm',
        sessionId: 'sess-cron-old',
        prompt: '过期任务',
        intervalMinutes: 60,
        endConditions: { aiCanExit: true },
        runMode: 'single_session',
        status: 'stopped',
        executionCount: 1,
        createdAt: '2026-11-20T08:00:00.000Z',
        updatedAt: '2026-11-25T08:00:00.000Z',
        notifyEnabled: false,
      },
      {
        id: 'cron-managed',
        name: '系统托管定时任务',
        workspacePath: '/work/atm',
        sessionId: 'sess-cron-managed',
        prompt: 'memory gardener',
        intervalMinutes: 60,
        endConditions: { aiCanExit: true },
        runMode: 'single_session',
        status: 'running',
        executionCount: 1,
        createdAt: '2026-12-15T08:00:00.000Z',
        managedKind: 'memory_gardener',
        notifyEnabled: false,
      },
      {
        // Same ID as modern Task `task-iso-deadline`: must be deduplicated and never emit `cron:task-iso-deadline`.
        id: 'task-iso-deadline',
        name: '已被 Task 接管的定时任务（不应重复）',
        workspacePath: '/work/atm',
        sessionId: 'sess-dup-task',
        prompt: 'dup',
        intervalMinutes: 60,
        endConditions: { aiCanExit: false },
        runMode: 'single_session',
        status: 'running',
        executionCount: 1,
        createdAt: '2026-12-15T08:00:00.000Z',
        notifyEnabled: false,
      },
    ];

    const tasks: Task[] = [
      makeTask({
        id: 'task-iso-deadline',
        name: '带 ISO 截止日期的任务',
        status: 'running',
        sessionIds: [],
        endConditions: { aiCanExit: false, deadline: localNoonIso(2026, 12, 24) as unknown as number },
      }),
    ];

    const items = aggregateProjectManagementItems({
      projects: [{ ...PROJECTS[0], displayName: '当前团队' }],
      employees: EMPLOYEES,
      sessions: [
        // Should be deduplicated because cron-run-1 claimed internalSessionId
        makeSession({
          id: 'sess-cron-internal',
          title: '应被 cron 去重',
          origin: { kind: 'desktop', surface: 'new_chat_button' },
        }),
      ],
      sessionActivity: activity,
      tasks,
      cronTasks,
      manualItems: [],
      nowMs: NOW_MS,
    });

    expect(items.map((i) => i.autoKey)).toEqual([
      'task:task-iso-deadline',
      'cron:cron-run-1',
      'cron:cron-recent-stop',
    ]);
    const cronRunning = items.find((i) => i.autoKey === 'cron:cron-run-1')!;
    expect(cronRunning.teamName).toBe('当前团队');
    expect(cronRunning.source).toBe('auto-cron');
    expect(cronRunning.status).toBe('in_progress');
    expect(cronRunning.targetSessionId).toBe('sess-cron-internal');
    expect(cronRunning.reminderEnabled).toBe(false);
    expect(cronRunning.dueDate).toBe('2026-12-20');

    const cronDone = items.find((i) => i.autoKey === 'cron:cron-recent-stop')!;
    expect(cronDone.status).toBe('done');
    expect(cronDone.progressPercent).toBe(100);

    const isoTask = items.find((i) => i.autoKey === 'task:task-iso-deadline')!;
    expect(isoTask.dueDate).toBe('2026-12-24');
  });

  it('hides deleted-team orphan sessions and tasks at a reused path while keeping live teams intact', () => {
    const projects: Project[] = [
      { id: 'team-new', name: 'AAA', path: '/work/AAA', agentId: 'agent-new', providerId: 'default', permissionMode: 'auto' },
      { id: 'team-live', name: '在线团队', path: '/work/live', agentId: 'agent-live', providerId: 'default', permissionMode: 'auto' },
    ];
    const employees: EmployeeRecord[] = [
      {
        id: 'emp-old-lead',
        teamAgentId: 'agent-old-AAA',
        name: '项目负责人',
        activeSessionId: 'sess-old-lead',
        archivedSessionIds: ['sess-old-archived'],
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-15T10:00:00.000Z',
      },
      {
        id: 'emp-old-two',
        teamAgentId: 'agent-old-aaa',
        name: '智能体一号',
        activeSessionId: 'sess-old-two',
        archivedSessionIds: [],
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-15T10:00:00.000Z',
      },
      {
        id: 'emp-live',
        teamAgentId: 'agent-live',
        name: '在线负责人',
        activeSessionId: 'sess-live',
        archivedSessionIds: [],
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-15T10:00:00.000Z',
      },
    ];
    const sessions: SessionMetadata[] = [
      makeSession({ id: 'sess-old-lead', agentDir: '/work/AAA', title: '旧项目负责人', employeeId: 'emp-old-lead' }),
      makeSession({ id: 'sess-old-archived', agentDir: '/work/AAA', title: '旧归档会话' }),
      makeSession({ id: 'sess-old-two', agentDir: '/work/aaa', title: '旧智能体一号' }),
      makeSession({ id: 'sess-new', agentDir: '/work/AAA', title: '新团队普通会话' }),
      makeSession({ id: 'sess-live', agentDir: '/work/live', title: '在线团队会话', employeeId: 'emp-live' }),
      makeSession({ id: 'sess-live-ordinary', agentDir: '/work/live', title: '在线团队普通会话' }),
    ];
    const activity = new Map<string, SessionActivity>([
      ['sess-old-lead', 'running'],
      ['sess-old-archived', 'running'],
      ['sess-old-two', 'running'],
      ['sess-new', 'running'],
      ['sess-live', 'running'],
      ['sess-live-ordinary', 'running'],
    ]);
    const tasks: Task[] = [
      makeTask({ id: 'task-old-team', name: '旧团队任务', workspaceId: 'agent-old-AAA', workspacePath: '/work/AAA', sessionIds: [] }),
      makeTask({ id: 'task-old-project', name: '旧项目任务', workspaceId: 'old-project-id', workspacePath: '/work/AAA', sessionIds: [] }),
      makeTask({ id: 'task-new', name: '新团队任务', workspaceId: 'team-new', workspacePath: '/work/AAA', sessionIds: [] }),
      makeTask({ id: 'task-live', name: '在线团队任务', workspaceId: 'agent-live', workspacePath: '/work/live', sessionIds: [] }),
    ];

    const items = aggregateProjectManagementItems({
      projects,
      employees,
      sessions,
      sessionActivity: activity,
      tasks,
      manualItems: [],
      nowMs: NOW_MS,
    });

    const keys = items.map((item) => item.autoKey).sort();
    expect(keys).toEqual([
      'session:sess-live',
      'session:sess-live-ordinary',
      'session:sess-new',
      'task:task-live',
      'task:task-new',
    ]);
    expect(items.every((item) => item.teamName !== undefined)).toBe(true);
  });

  it('keeps employees bound to legacy project.id or missing teamAgentId while rejecting explicit dead teams', () => {
    const projects: Project[] = [PROJECTS[0]];
    const employees = [
      { ...EMPLOYEES[0], id: 'emp-legacy-id', teamAgentId: 'proj-atm', activeSessionId: 'sess-legacy-id' },
      { id: 'emp-missing-team', name: '缺团队字段员工', activeSessionId: 'sess-missing-team', archivedSessionIds: [] },
      { ...EMPLOYEES[0], id: 'emp-dead', teamAgentId: 'dead-team', activeSessionId: 'sess-dead' },
    ] as EmployeeRecord[];
    const sessions = [
      makeSession({ id: 'sess-legacy-id', agentDir: '/work/atm', employeeId: 'emp-legacy-id' }),
      makeSession({ id: 'sess-missing-team', agentDir: '/work/atm', employeeId: 'emp-missing-team' }),
      makeSession({ id: 'sess-dead', agentDir: '/work/atm', employeeId: 'emp-dead' }),
    ].map((session, index) => ({
      ...session,
      // Legacy persisted session metadata carried project/team identity in `agentId`.
      ...(index === 0 ? { agentId: 'proj-atm' } : index === 2 ? { agentId: 'dead-team' } : {}),
    })) as unknown as SessionMetadata[];
    const manualItems = [
      { id: 'legacy-id-only', title: '旧ID人工项', teamAgentId: 'proj-atm', teamName: '旧名', status: 'in_progress', startDate: '2026-12-14', dueDate: '2026-12-18', updatedAt: NOW_ISO },
      { id: 'dead-team-only', title: '死团队人工项', teamAgentId: 'dead-team', workspacePath: '/work/atm', teamName: '旧名', status: 'in_progress', startDate: '2026-12-14', dueDate: '2026-12-18', updatedAt: NOW_ISO },
    ].map((link) => ({ ...link, source: 'manual', updates: [] } as unknown as ProjectItem));

    const items = aggregateProjectManagementItems({
      projects,
      employees,
      sessions,
      sessionActivity: new Map(),
      tasks: [],
      manualItems,
      nowMs: NOW_MS,
    });

    const keys = items.map((item) => item.autoKey ?? item.id).sort();
    expect(keys).toEqual(['dead-team-only', 'legacy-id-only', 'session:sess-legacy-id', 'session:sess-missing-team']);
    expect(items.find((item) => item.id === 'dead-team-only')?.teamName).toBe('旧名');
  });
});
