import { describe, expect, it } from 'vitest';

import type { SessionMetadata } from '@/api/sessionClient';
import type { EmployeeRecord } from '@/config/services/employeeService';
import type { Project } from '@/config/types';
import type { SessionActivity } from '@/hooks/useSessionActivity';
import type { ProjectItem } from '../../../shared/types/projectManagement';
import type { Task } from '../../../shared/types/task';
import { aggregateProjectManagementItems } from './autoSyncAggregator';

const NOW_ISO = '2026-12-15T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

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

describe('aggregateProjectManagementItems', () => {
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
});
