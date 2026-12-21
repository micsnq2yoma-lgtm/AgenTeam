import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import type { SessionMetadata } from '@/api/sessionClient';
import type { SessionActivity } from '@/hooks/useSessionActivity';
import type { CronTask } from '@/types/cronTask';
import type { Task } from '../../../shared/types/task';
import {
  addCalendarDays,
  formatLocalDateIso,
  isProjectItemDueSoon,
  isProjectItemOverdue,
  isProjectItemReminderDue,
  type ProjectAutoOverride,
  type ProjectItem,
} from '../../../shared/types/projectManagement';
import { aggregateProjectManagementItems } from './autoSyncAggregator';
import ProjectManagementPage from './ProjectManagementPage';
import {
  dispatchProjectManagementReminders,
  useProjectManagementReminders,
} from './useProjectManagementReminders';

const DAY_MS = 86_400_000;

/**
 * Anchor fixtures to a relative window around the real clock instead of fixed
 * calendar dates, so overdue/due-soon alert logic stays deterministic no matter
 * which year or UTC/local timezone the suite runs in. A hardcoded dueDate such
 * as 2026-12-20 silently turns in_progress/waiting fixtures overdue the next
 * UTC day and keeps them in the decision queue after acknowledgement.
 */
function relativeLocalDate(offsetDays: number): string {
  return formatLocalDateIso(new Date(Date.now() + offsetDays * DAY_MS));
}

function relativeIso(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

const mocks = vi.hoisted(() => ({
  displayName: '',
  items: [] as ProjectItem[],
  autoOverrides: {} as Record<string, ProjectAutoOverride>,
  hiddenAutoKeys: [] as string[],
  sessions: [] as SessionMetadata[],
  sessionActivity: new Map<string, SessionActivity>(),
  liveTasks: [] as Task[],
  listen: vi.fn(),
  legacyCronTasks: [] as CronTask[],
  passiveCronTasks: [] as CronTask[],
  listProjectManagementItems: vi.fn(),
  createProjectManagementItem: vi.fn(),
  updateProjectManagementItem: vi.fn(),
  deleteProjectManagementItem: vi.fn(),
  acknowledgeProjectManagementItem: vi.fn(),
  snoozeProjectManagementItem: vi.fn(),
  overrideAutoProjectManagementItem: vi.fn(),
  hideAutoProjectManagementItem: vi.fn(),
  deliverProjectDecisionReply: vi.fn(),
  markProjectManagementItemNotified: vi.fn(async () => undefined),
  subscribeProjectManagementChanged: vi.fn(() => () => {}),
  taskCenterAvailable: vi.fn(() => true),
  taskList: vi.fn(),
  getUnmigratedLegacyCronTasks: vi.fn(),
}));

vi.mock('@/api/projectManagement', () => ({
  listProjectManagementItems: mocks.listProjectManagementItems,
  createProjectManagementItem: mocks.createProjectManagementItem,
  updateProjectManagementItem: mocks.updateProjectManagementItem,
  deleteProjectManagementItem: mocks.deleteProjectManagementItem,
  acknowledgeProjectManagementItem: mocks.acknowledgeProjectManagementItem,
  snoozeProjectManagementItem: mocks.snoozeProjectManagementItem,
  overrideAutoProjectManagementItem: mocks.overrideAutoProjectManagementItem,
  hideAutoProjectManagementItem: mocks.hideAutoProjectManagementItem,
  deliverProjectDecisionReply: mocks.deliverProjectDecisionReply,
  markProjectManagementItemNotified: mocks.markProjectManagementItemNotified,
  subscribeProjectManagementChanged: mocks.subscribeProjectManagementChanged,
}));

vi.mock('@/utils/tauriListen', () => ({ listenWithCleanup: mocks.listen }));

vi.mock('@/api/taskCenter', () => ({
  taskCenterAvailable: mocks.taskCenterAvailable,
  taskList: mocks.taskList,
}));

vi.mock('@/api/cronTaskClient', () => ({
  getUnmigratedLegacyCronTasks: mocks.getUnmigratedLegacyCronTasks,
}));

vi.mock('@/hooks/useTaskCenterData', () => ({
  usePassiveWorkspaceSessions: () => ({
    sessions: mocks.sessions,
    cronTasks: mocks.passiveCronTasks,
    loading: false,
  }),
}));

vi.mock('@/hooks/useSessionActivity', () => ({
  useSessionActivity: () => mocks.sessionActivity,
}));

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    projects: [
      {
        id: 'proj-atm',
        name: 'ATM修改',
        displayName: mocks.displayName,
        path: '/work/atm',
        agentId: 'agent-atm',
      },
      {
        id: 'proj-course',
        name: 'AI教学课',
        path: '/work/course',
        agentId: 'agent-course',
      },
    ],
  }),
}));

vi.mock('@/hooks/useEmployees', () => ({
  useEmployees: () => [
    {
      id: 'emp-1',
      teamAgentId: 'agent-atm',
      name: '项目负责人',
      roleTitle: '项目负责人',
      activeSessionId: 'sess-atm-leader',
      archivedSessionIds: [],
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    },
  ],
}));

function makeItem(overrides: Partial<ProjectItem> = {}): ProjectItem {
  return {
    id: 'pm-1',
    title: '审批侧栏暖陶方案',
    teamAgentId: 'agent-atm',
    teamName: 'ATM修改',
    workspacePath: '/work/atm',
    targetSessionId: 'sess-atm-leader',
    status: 'waiting_user',
    blockerNote: '需要你拍板最终色值',
    startDate: relativeLocalDate(-7),
    dueDate: relativeLocalDate(7),
    reminderEnabled: true,
    remindAfterHours: 2,
    snoozedUntil: null,
    lastNotifiedAt: null,
    progressPercent: 40,
    updates: [],
    createdAt: relativeIso(-7 * DAY_MS),
    updatedAt: relativeIso(-7 * DAY_MS),
    ...overrides,
  };
}

function ProjectManagementBadgeProbe() {
  const { alertCount } = useProjectManagementReminders({
    osNotificationsEnabled: false,
    projectManagementTabId: null,
  });
  return <span data-testid="sidebar-pm-badge">{alertCount}</span>;
}

function readCapsuleCount(container: HTMLElement, key: 'attention' | 'in_progress' | 'done'): number {
  const text = container.querySelector(`[data-pm-kpi="${key}"]`)?.textContent ?? '';
  const match = /(\d+)\s*$/.exec(text);
  if (!match) throw new Error(`Unable to parse ${key} capsule count from "${text}"`);
  return Number(match[1]);
}

beforeAll(async () => { await i18n.changeLanguage('zh-CN'); });

describe('ProjectManagementPage', () => {
  const originalGetContext = HTMLCanvasElement.prototype.getContext;

  beforeAll(() => {
    // jsdom has no canvas: provide a deterministic 2D text measurer that honors
    // the real computed font size set on ctx.font so text-fit logic is exercised
    // through the same canvas measureText path as the browser.
    HTMLCanvasElement.prototype.getContext = function mockGetContext(contextId: string) {
      if (contextId !== '2d') return null;
      return {
        font: '600 12px sans-serif',
        measureText(this: { font: string }, text: string) {
          const sizeMatch = /(\d+(?:\.\d+)?)px/.exec(this.font);
          const fontSize = sizeMatch ? Number(sizeMatch[1]) : 12;
          let width = 0;
          for (const ch of text) {
            const code = ch.codePointAt(0) ?? 0;
            if (code >= 0x2e80) width += fontSize;
            else if (code >= 0x41 && code <= 0x5a) width += fontSize * 0.78;
            else if (ch === ' ') width += fontSize * 0.3;
            else width += fontSize * 0.58;
          }
          return { width } as TextMetrics;
        },
      } as unknown as CanvasRenderingContext2D;
    } as typeof HTMLCanvasElement.prototype.getContext;
  });

  afterAll(() => {
    HTMLCanvasElement.prototype.getContext = originalGetContext;
  });

  // The fixtures carry fixed calendar dates (due 2026-12-20). Pin "today"
  // inside that window so overdue alerts do not appear as the wall clock
  // moves on. Only Date is faked; timers and animation frames stay real.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-15T09:00:00Z') });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.displayName = '';
    mocks.autoOverrides = {};
    mocks.hiddenAutoKeys = [];
    mocks.sessions = [];
    mocks.sessionActivity = new Map();
    mocks.liveTasks = [];
    mocks.legacyCronTasks = [];
    mocks.passiveCronTasks = [];
    mocks.taskList.mockImplementation(async () => mocks.liveTasks);
    mocks.getUnmigratedLegacyCronTasks.mockImplementation(async () => mocks.legacyCronTasks);
    mocks.items = [
      makeItem({
        id: 'pm-waiting',
        title: '审批侧栏暖陶方案',
        status: 'waiting_user',
      }),
      makeItem({
        id: 'pm-progress',
        title: '接入甘特图时间轴',
        teamAgentId: 'agent-course',
        teamName: 'AI教学课',
        workspacePath: '/work/course',
        targetSessionId: undefined,
        status: 'in_progress',
        blockerNote: undefined,
        dueDate: '2099-12-30',
      }),
    ];

    mocks.listProjectManagementItems.mockImplementation(async () => ({
      version: 2,
      updatedAt: new Date().toISOString(),
      items: mocks.items,
      autoOverrides: mocks.autoOverrides,
      hiddenAutoKeys: mocks.hiddenAutoKeys,
    }));
    mocks.overrideAutoProjectManagementItem.mockImplementation(async (autoKey: string, patch: ProjectAutoOverride) => {
      const next = { ...(mocks.autoOverrides[autoKey] ?? {}), ...patch };
      mocks.autoOverrides = { ...mocks.autoOverrides, [autoKey]: next };
      return next;
    });
    mocks.hideAutoProjectManagementItem.mockImplementation(async (autoKey: string) => {
      mocks.hiddenAutoKeys = Array.from(new Set([...mocks.hiddenAutoKeys, autoKey]));
      return { autoKey, hidden: true, hiddenAutoKeys: mocks.hiddenAutoKeys };
    });
    mocks.acknowledgeProjectManagementItem.mockImplementation(async (id: string) => {
      const target = mocks.items.find((i) => i.id === id)!;
      const updated: ProjectItem = {
        ...target,
        status: 'in_progress',
        blockerNote: undefined,
        snoozedUntil: null,
      };
      mocks.items = mocks.items.map((i) => (i.id === id ? updated : i));
      return updated;
    });
    mocks.createProjectManagementItem.mockImplementation(async (input) => {
      const created = makeItem({
        id: 'pm-created',
        title: input.title,
        teamName: input.teamName,
        status: input.status ?? 'waiting_user',
      });
      mocks.items = [created, ...mocks.items];
      return created;
    });
    mocks.deliverProjectDecisionReply.mockResolvedValue({ success: true });
    mocks.updateProjectManagementItem.mockImplementation(async (id: string, patch) => {
      const target = mocks.items.find((i) => i.id === id)!;
      const updated: ProjectItem = {
        ...target,
        ...(patch.status ? { status: patch.status } : {}),
        ...(patch.blockerNote === null ? { blockerNote: undefined } : {}),
        ...(patch.snoozedUntil === null ? { snoozedUntil: null } : {}),
      };
      mocks.items = mocks.items.map((i) => (i.id === id ? updated : i));
      return updated;
    });
    mocks.snoozeProjectManagementItem.mockImplementation(async (id: string) => {
      const target = mocks.items.find((i) => i.id === id)!;
      const updated = {
        ...target,
        snoozedUntil: new Date(Date.now() + 30 * 60_000).toISOString(),
      };
      mocks.items = mocks.items.map((i) => (i.id === id ? updated : i));
      return updated;
    });
  });

  it('keeps only nonzero attention accented and dims completed work', async () => {
    mocks.items.push(makeItem({ id: 'closed', status: 'done', title: 'Closed' }));
    const { container } = render(<ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />);
    await waitFor(() => expect(container.querySelector('[data-project-list-view]')).not.toBeNull());
    fireEvent.click(screen.getByRole('tab', { name: '时间轴' }));
    await screen.findByText('需立即处理 / 逾期');
    const css = (selector: string) => container.querySelector(selector)!.className;
    expect(css('[data-project-today-line]')).toContain('w-0.5 bg-[var(--accent)]');
    expect(css('h1')).toContain('text-xl font-semibold');
    expect(css('[data-pm-kpi="attention"] > span:last-child')).toContain('tabular-nums');
    expect(css('[data-pm-kpi="attention"] > span:last-child')).toContain('text-[var(--accent)]');
    expect(css('[data-pm-kpi="attention"] [aria-hidden]')).toContain('bg-[var(--accent)]');
    expect(css('[data-project-gantt-bar="pm-progress"]')).toContain('bg-[var(--paper-inset)]');
    expect(css('[data-project-gantt-bar="pm-waiting"]')).toContain('var(--accent-warm-subtle)');
    fireEvent.click(container.querySelector('[data-project-gantt-done-toggle]')!);
    expect(css('[data-project-gantt-bar="closed"]')).toContain('border-dashed');
  });

  it('switches language in place in both views and dialogs, preserving column emoji', async () => {
    mocks.displayName = 'Design';
    mocks.items = [makeItem({ title: 'Review', teamName: 'Team', teamAgentId: '', workspacePath: '', blockerNote: '', dueDate: '2099-12-30', status: 'in_progress' })];
    const { container } = render(<ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />);
    await screen.findByText('项目管理');
    fireEvent.click(screen.getByRole('tab', { name: '时间轴' }));
    await waitFor(() => expect(container.querySelector('[data-project-gantt-bar]')).not.toBeNull());
    expect(container.querySelector('[data-pm-kpi="attention"] [aria-hidden]')).toBeNull();
    expect(container.querySelector('[data-pm-kpi="attention"]')!.textContent).toContain('0');
    try {
      await act(() => i18n.changeLanguage('en-US').then(() => {}));
      expect(screen.getByText('Project management')).toBeTruthy();
      fireEvent.click(container.querySelector('[data-project-gantt-bar]')!);
      expect(screen.getByLabelText('Item details')).toBeTruthy();
      expect(document.body.textContent).not.toMatch(/\p{Script=Han}/u);
      fireEvent.click(screen.getByLabelText('Close details'));
      fireEvent.click(screen.getByRole('tab', { name: 'Board' }));
      for (const title of ['⏳ Needs me', '🔥 In progress', '⏸ Paused', '✅ Done']) expect(screen.getByText(title)).toBeTruthy();
      fireEvent.click(screen.getByText('+ New item'));
      expect(screen.getByLabelText('New project item')).toBeTruthy();
      expect(document.body.textContent).not.toMatch(/\p{Script=Han}/u);
    } finally {
      await act(() => i18n.changeLanguage('zh-CN').then(() => {}));
    }
  });

  it('defaults to Plan A list view, switches to Plan C timeline and Kanban board, and filters via status capsules', async () => {
    const { container } = render(
      <ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-project-list-view]')).not.toBeNull();
      expect(container.querySelector('[data-pm-decision-stack]')).not.toBeNull();
    });
    expect(screen.getAllByText('审批侧栏暖陶方案').length).toBeGreaterThan(0);
    expect(screen.getAllByText('接入甘特图时间轴').length).toBeGreaterThan(0);
    expect(container.querySelector('[data-pm-waiting-count]')?.textContent).toBe('1');

    // Single-row status capsules.
    expect(container.querySelector('[data-pm-capsule="all"]')?.textContent).toContain('核心事项');
    expect(container.querySelector('[data-pm-kpi="attention"]')?.textContent).toContain('待我拍板');
    expect(container.querySelector('[data-pm-kpi="in_progress"]')?.textContent).toContain('进行中');
    expect(container.querySelector('[data-pm-kpi="done"]')?.textContent).toContain('已完成');

    // Switch to Plan C timeline view.
    fireEvent.click(screen.getByRole('tab', { name: '时间轴' }));
    await waitFor(() => {
      expect(container.querySelector('[data-project-gantt-card]')).not.toBeNull();
      expect(container.querySelector('[data-project-gantt-view]')).not.toBeNull();
    });
    expect(screen.getByText('需立即处理 / 逾期')).not.toBeNull();
    const rows = container.querySelectorAll('[data-project-gantt-row]');
    expect(rows[0]?.getAttribute('data-project-gantt-row')).toBe('pm-waiting');
    expect(rows[0]?.getAttribute('data-project-gantt-row-kind')).toBe('focus');
    expect(rows[1]?.getAttribute('data-project-gantt-row-kind')).toBe('team');
    expect(container.querySelector('[data-project-gantt-row] button')?.className).toContain('w-[368px]');

    // Toggle attention capsule focus filter and verify cooperation with search + time scale.
    const attentionCapsule = container.querySelector('[data-pm-kpi="attention"]') as HTMLElement;
    fireEvent.click(attentionCapsule);
    expect(attentionCapsule.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getAllByText('审批侧栏暖陶方案').length).toBeGreaterThan(0);
    expect(screen.queryByText('接入甘特图时间轴')).toBeNull();

    fireEvent.change(screen.getByLabelText('搜索项目事项'), {
      target: { value: '不存在的关键词' },
    });
    expect(screen.getByText('当前筛选条件下没有匹配事项')).not.toBeNull();
    fireEvent.change(screen.getByLabelText('搜索项目事项'), {
      target: { value: '' },
    });

    fireEvent.click(screen.getByRole('button', { name: '周' }));
    expect(screen.getByRole('button', { name: '周' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '日' }));

    // Click again cancels focus filter; click in-progress capsule focuses active work.
    fireEvent.click(attentionCapsule);
    expect(attentionCapsule.getAttribute('aria-pressed')).toBe('false');
    const progressCapsule = container.querySelector('[data-pm-kpi="in_progress"]') as HTMLElement;
    fireEvent.click(progressCapsule);
    expect(progressCapsule.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getAllByText('接入甘特图时间轴').length).toBeGreaterThan(0);
    expect(screen.queryByText('审批侧栏暖陶方案')).toBeNull();
    fireEvent.click(progressCapsule);

    // Switch to Kanban board.
    fireEvent.click(screen.getByRole('tab', { name: '看板' }));
    expect(container.querySelector('[data-project-kanban-view]')).not.toBeNull();
    expect(container.querySelector('[data-kanban-column="waiting"]')).not.toBeNull();
    expect(container.querySelector('[data-kanban-column="in_progress"]')).not.toBeNull();
    expect(container.querySelector('[data-kanban-column="paused"]')).not.toBeNull();
    expect(container.querySelector('[data-kanban-column="done"]')).not.toBeNull();
  });

  it('reflects a live rename across Gantt, search, drawer and Kanban without rewriting the snapshot', async () => {
    mocks.items = [makeItem({ status: 'in_progress', dueDate: '2099-12-30' })];
    const page = () => <ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />;
    const { container, rerender } = render(page());
    await waitFor(() => expect(container).toHaveTextContent('ATM修改'));
    fireEvent.click(screen.getByRole('tab', { name: '时间轴' }));
    const group = screen.getByRole('button', { name: /ATM修改/, expanded: true });
    const color = group.querySelector('[aria-hidden="true"]')?.getAttribute('style');
    expect(color).toContain('background-color');
    fireEvent.click(group);
    mocks.displayName = '当前团队';
    rerender(page());
    const renamed = screen.getByRole('button', { name: /当前团队/, expanded: false });
    expect(renamed.querySelector('[aria-hidden="true"]')?.getAttribute('style')).toBe(color);
    fireEvent.click(renamed);
    expect(container).toHaveTextContent('当前团队');
    expect(container).not.toHaveTextContent('ATM修改');
    const search = screen.getByLabelText('搜索项目事项');
    fireEvent.change(search, { target: { value: 'ATM修改' } });
    expect(container.querySelector('[data-project-gantt-bar]')).toBeNull();
    fireEvent.change(search, { target: { value: '当前团队' } });
    fireEvent.click(container.querySelector('[data-project-gantt-bar]')!);
    expect(container.querySelector('[data-project-detail-drawer]')).toHaveTextContent('当前团队');
    fireEvent.click(screen.getByRole('tab', { name: '看板' }));
    expect(container.querySelector('[data-project-kanban-view]')).toHaveTextContent('当前团队');
    expect(mocks.items[0].teamName).toBe('ATM修改');
  });

  it('opens detail drawer, jumps to leader session, and decrements alert badge on acknowledge', async () => {
    const onOpenSession = vi.fn();
    const { container } = render(
      <ProjectManagementPage onOpenSession={onOpenSession} onOpenWorkspace={vi.fn()} />,
    );

    await waitFor(() => expect(container.querySelector('[data-project-list-view]')).not.toBeNull());
    fireEvent.click(screen.getByRole('tab', { name: '时间轴' }));
    await waitFor(() => {
      expect(container.querySelector('[data-project-gantt-bar="pm-waiting"]')).not.toBeNull();
    });

    fireEvent.click(container.querySelector('[data-project-gantt-bar="pm-waiting"]')!);
    const drawer = container.querySelector('[data-project-detail-drawer="pm-waiting"]') as HTMLElement;
    expect(drawer).not.toBeNull();

    fireEvent.click(within(drawer).getByRole('button', { name: /跳去负责人对话/ }));
    expect(onOpenSession).toHaveBeenCalledWith('sess-atm-leader');

    fireEvent.click(within(drawer).getByRole('button', { name: '标记已确认' }));
    await waitFor(() => {
      expect(mocks.acknowledgeProjectManagementItem).toHaveBeenCalledWith('pm-waiting', 'in_progress');
      expect(container.querySelector('[data-pm-waiting-count]')?.textContent).toBe('0');
      expect(container.querySelector('[data-pm-reminder-banner]')).toBeNull();
      expect(container.querySelector('[data-pm-kpi="attention"]')?.getAttribute('aria-pressed')).toBe('false');
    });
  });

  it('anchors create modal inside right main pane (absolute inset-0) and creates a new item', async () => {
    mocks.displayName = '当前团队';
    const { container } = render(
      <ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-project-list-view]')).not.toBeNull();
    });

    fireEvent.click(screen.getByRole('button', { name: '+ 新建事项' }));
    const modal = container.querySelector('[data-create-project-item-modal]') as HTMLElement;
    expect(modal).not.toBeNull();
    expect(modal).toHaveTextContent('当前团队');
    expect(modal).toHaveClass('absolute', 'inset-0');
    expect(modal).not.toHaveClass('fixed');

    fireEvent.change(screen.getByPlaceholderText('例如：评审 V2 首页交互方案'), {
      target: { value: '上线前最终走查' },
    });
    fireEvent.click(within(modal).getByRole('button', { name: '创建事项' }));

    await waitFor(() => {
      expect(mocks.createProjectManagementItem).toHaveBeenCalledWith(expect.objectContaining({
        teamId: 'proj-atm', teamName: '当前团队', teamAgentId: 'agent-atm', workspacePath: '/work/atm',
      }));
      expect(screen.getAllByText('上线前最终走查').length).toBeGreaterThan(0);
    });
  });

  it('pins missing Task evidence and shows its thread in Kanban and the drawer', async () => {
    mocks.items = [];
    mocks.hiddenAutoKeys = ['task:proof'];
    const { container } = render(<ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />);
    await waitFor(() => expect(mocks.taskList).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('tab', { name: '时间轴' }));
    expect(container.querySelector('[data-project-gantt-row="task:proof"]')).toBeNull();
    mocks.liveTasks = [{
      executor: 'agent', executionMode: 'once', tags: [], statusHistory: [], dispatchOrigin: 'direct',
      id: 'proof', name: '部署', status: 'blocked', workspaceId: 'proj-course', sessionIds: [],
      createdAt: Date.now(), updatedAt: Date.now(), missingEvidence: ['prod'],
      completionEvidence: [{ id: 'prod', label: '线上验收', kind: 'deployment', required: true, status: 'pending' }],
      externalThreads: [{ platform: 'github', containerId: 'org/repo', threadId: 'pr#7', role: 'owner', boundAt: 1, updatedAt: 1, status: 'active' }],
    }];
    const statusChanged = mocks.listen.mock.calls.find(([name]) => name === 'task:status-changed')?.[1];
    expect(statusChanged).toBeTypeOf('function');
    statusChanged();
    await waitFor(() => expect(container.querySelector('[data-project-gantt-row="task:proof"]')?.getAttribute('data-project-gantt-row-kind')).toBe('focus'));
    fireEvent.click(screen.getByRole('tab', { name: '看板' }));
    const note = '缺 1 项完成证据：线上验收 · github org/repo pr#7';
    expect(container.querySelector('[data-kanban-column="waiting"]')?.textContent).toContain(note);
    fireEvent.click(screen.getByText(note));
    expect(screen.getAllByText(note)).toHaveLength(2);
  });

  it('auto-syncs live sessions and tasks when manual store is empty, jumps to live session, and hides auto items persistently', async () => {
    mocks.items = [];
    mocks.sessions = [
      {
        id: 'sess-live-wait',
        agentDir: '/work/atm',
        title: '实时等待确认的会话',
        createdAt: new Date().toISOString(),
        lastActiveAt: new Date().toISOString(),
      },
    ];
    mocks.sessionActivity = new Map<string, SessionActivity>([
      ['sess-live-wait', 'waiting_for_user'],
    ]);
    mocks.liveTasks = [
      {
        id: 'task-live-run',
        name: '实时运行中的自动化任务',
        description: '',
        status: 'running',
        workspaceId: 'proj-course',
        workspacePath: '/work/course',
        sessionIds: ['sess-task-live'],
        createdAt: Date.now(),
        updatedAt: Date.now(),
        executor: 'agent', executionMode: 'once', tags: [], statusHistory: [], dispatchOrigin: 'direct',
      },
    ];
    // Simulate TaskStore-backed passive cronTasks duplicating task-live-run: must NOT be consumed.
    mocks.passiveCronTasks = [
      {
        id: 'task-live-run',
        name: '来自被动 store 的重复定时任务',
        workspacePath: '/work/course',
        sessionId: 'sess-task-live',
        prompt: 'dup',
        intervalMinutes: 30,
        endConditions: { aiCanExit: false },
        runMode: 'single_session',
        status: 'running',
        executionCount: 1,
        createdAt: new Date().toISOString(),
        notifyEnabled: false,
      },
    ];
    // Real unmigrated legacy cron task from cmd_get_unmigrated_legacy_cron_tasks: MUST appear.
    mocks.legacyCronTasks = [
      {
        id: 'cron-legacy-live',
        name: '未迁移旧版定时巡检',
        workspacePath: '/work/atm',
        sessionId: 'sess-legacy-cron',
        prompt: '巡检',
        intervalMinutes: 60,
        endConditions: { aiCanExit: false },
        runMode: 'single_session',
        status: 'running',
        executionCount: 2,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        notifyEnabled: false,
      },
    ];

    const onOpenSession = vi.fn();
    const { container } = render(
      <ProjectManagementPage onOpenSession={onOpenSession} onOpenWorkspace={vi.fn()} />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-project-list-view]')).not.toBeNull();
    });
    // Enable background automation toggle so legacy cron appears alongside live task & session.
    fireEvent.click(container.querySelector('[data-pm-automation-toggle]')!);
    fireEvent.click(screen.getByRole('tab', { name: '时间轴' }));

    await waitFor(() => {
      expect(container.querySelector('[data-project-gantt-bar="session:sess-live-wait"]')).not.toBeNull();
      expect(container.querySelector('[data-project-gantt-bar="task:task-live-run"]')).not.toBeNull();
      expect(container.querySelector('[data-project-gantt-bar="cron:cron-legacy-live"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-project-gantt-bar="cron:task-live-run"]')).toBeNull();
    expect(container.querySelector('[data-pm-waiting-count]')?.textContent).toBe('1');

    // Open drawer for auto-synced session -> shows auto badge, jumps directly to live session, and can hide persistently.
    fireEvent.click(container.querySelector('[data-project-gantt-bar="session:sess-live-wait"]')!);
    const drawer = container.querySelector('[data-project-detail-drawer="session:sess-live-wait"]') as HTMLElement;
    expect(drawer).not.toBeNull();
    expect(drawer.querySelector('[data-pm-auto-badge]')?.textContent).toBe('自动同步');

    fireEvent.click(within(drawer).getByRole('button', { name: /跳去对应对话/ }));
    expect(onOpenSession).toHaveBeenCalledWith('sess-live-wait');

    // Marking an auto item done also sets progressPercent: 100 and clears blocker/snooze.
    fireEvent.click(within(drawer).getByRole('button', { name: '待我处理' }));
    fireEvent.click(screen.getByRole('button', { name: '已完成' }));
    await waitFor(() => {
      expect(mocks.overrideAutoProjectManagementItem).toHaveBeenCalledWith('session:sess-live-wait', {
        status: 'done',
        progressPercent: 100,
        blockerNote: null,
        snoozedUntil: null,
      });
    });

    fireEvent.click(within(drawer).getByRole('button', { name: '隐藏此自动项' }));
    await waitFor(() => {
      expect(mocks.hideAutoProjectManagementItem).toHaveBeenCalledWith('session:sess-live-wait', true);
      expect(container.querySelector('[data-project-gantt-bar="session:sess-live-wait"]')).toBeNull();
    });
  });

  it('counts all four KPI buckets and folds completed items by default until the done KPI expands them', async () => {
    mocks.items = [
      makeItem({ id: 'pm-waiting', title: '等待确认事项', status: 'waiting_user' }),
      makeItem({
        id: 'pm-progress',
        title: '进行中事项',
        status: 'in_progress',
        blockerNote: undefined,
        dueDate: '2099-12-30',
      }),
      makeItem({
        id: 'pm-paused',
        title: '暂缓事项',
        status: 'paused',
        blockerNote: undefined,
        dueDate: '2099-12-30',
      }),
      makeItem({
        id: 'pm-done',
        title: '已完成归档事项',
        status: 'done',
        blockerNote: undefined,
        progressPercent: 100,
        dueDate: relativeLocalDate(-3),
      }),
    ];

    const { container } = render(
      <ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-project-list-view]')).not.toBeNull();
    });
    fireEvent.click(screen.getByRole('tab', { name: '时间轴' }));

    await waitFor(() => {
      expect(container.querySelector('[data-project-gantt-row="pm-waiting"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-pm-kpi="attention"]')?.textContent).toContain('1');
    expect(container.querySelector('[data-pm-kpi="in_progress"]')?.textContent).toContain('2');
    expect(container.querySelector('[data-pm-kpi="done"]')?.textContent).toContain('1');

    // Completed rows are folded into a single bottom archive bar by default.
    expect(container.querySelector('[data-project-gantt-row="pm-done"]')).toBeNull();
    const archive = container.querySelector('[data-project-gantt-done-archive]');
    expect(archive?.textContent).toContain('已完成归档 · 1 项');
    expect(container.querySelector('[data-project-gantt-done-toggle]')?.getAttribute('aria-expanded')).toBe('false');

    // Clicking the done KPI focuses done items and auto-expands the archive.
    const doneKpi = container.querySelector('[data-pm-kpi="done"]') as HTMLElement;
    fireEvent.click(doneKpi);
    await waitFor(() => {
      expect(container.querySelector('[data-project-gantt-row="pm-done"]')).not.toBeNull();
    });
    expect(doneKpi.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-project-gantt-row="pm-done"]')?.getAttribute('data-project-gantt-row-kind')).toBe('done');
    expect(container.querySelector('[data-project-gantt-done-toggle]')?.getAttribute('aria-expanded')).toBe('true');

    // Archive bar also collapses completed rows again.
    fireEvent.click(container.querySelector('[data-project-gantt-done-toggle]')!);
    expect(container.querySelector('[data-project-gantt-row="pm-done"]')).toBeNull();

    // Clicking the done KPI again cancels the focus filter and restores active rows.
    fireEvent.click(doneKpi);
    await waitFor(() => {
      expect(doneKpi.getAttribute('aria-pressed')).toBe('false');
      expect(container.querySelector('[data-project-gantt-row="pm-progress"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-project-gantt-row="pm-done"]')).toBeNull();
  });

  it('denoises completed auto-sync sessions by default while keeping manual and active/waiting items', async () => {
    mocks.items = [
      makeItem({
        id: 'pm-manual-done',
        title: '手动已完成里程碑',
        source: 'manual',
        status: 'done',
        blockerNote: undefined,
        dueDate: '2099-12-30',
        progressPercent: 100,
      }),
    ];
    const nowIso = new Date().toISOString();
    mocks.sessions = [
      {
        id: 'sess-done-recent',
        agentDir: '/work/atm',
        title: '已完成的普通同步会话',
        createdAt: nowIso,
        lastActiveAt: nowIso,
      },
      {
        id: 'sess-run-running',
        agentDir: '/work/atm',
        title: '运行中的同步会话',
        createdAt: nowIso,
        lastActiveAt: nowIso,
      },
      {
        id: 'sess-wait-waiting',
        agentDir: '/work/atm',
        title: '等待确认的同步会话',
        createdAt: nowIso,
        lastActiveAt: nowIso,
      },
    ];
    mocks.sessionActivity = new Map<string, SessionActivity>([
      ['sess-done-recent', 'completed'],
      ['sess-run-running', 'running'],
      ['sess-wait-waiting', 'waiting_for_user'],
    ]);

    const { container } = render(
      <ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-project-list-view]')).not.toBeNull();
    });
    fireEvent.click(screen.getByRole('tab', { name: '时间轴' }));

    await waitFor(() => {
      expect(container.querySelector('[data-project-gantt-bar="session:sess-run-running"]')).not.toBeNull();
      expect(container.querySelector('[data-project-gantt-bar="session:sess-wait-waiting"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-pm-waiting-count]')?.textContent).toBe('1');
    expect(container.querySelector('[data-pm-kpi="done"]')?.textContent).toContain('1');

    const automationToggle = container.querySelector('[data-pm-automation-toggle]') as HTMLElement;
    expect(automationToggle.getAttribute('aria-checked')).toBe('false');

    // Focus done + expand archive: only the manual done item remains visible.
    const doneKpi = container.querySelector('[data-pm-kpi="done"]') as HTMLElement;
    fireEvent.click(doneKpi);
    await waitFor(() => {
      expect(container.querySelector('[data-project-gantt-row="pm-manual-done"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-project-gantt-row="session:sess-done-recent"]')).toBeNull();

    // Turning the automation toggle on restores the completed auto-session history.
    fireEvent.click(automationToggle);
    expect(automationToggle.getAttribute('aria-checked')).toBe('true');
    await waitFor(() => {
      expect(container.querySelector('[data-pm-kpi="done"]')?.textContent).toContain('2');
      expect(container.querySelector('[data-project-gantt-row="session:sess-done-recent"]')).not.toBeNull();
    });

    // Turning it back off hides only that done auto-session, never the manual item.
    fireEvent.click(automationToggle);
    expect(automationToggle.getAttribute('aria-checked')).toBe('false');
    await waitFor(() => {
      expect(container.querySelector('[data-pm-kpi="done"]')?.textContent).toContain('1');
      expect(container.querySelector('[data-project-gantt-row="session:sess-done-recent"]')).toBeNull();
      expect(container.querySelector('[data-project-gantt-row="pm-manual-done"]')).not.toBeNull();
    });
  });

  it('keeps re-activated, waiting, and errored auto-sessions visible despite historical done overrides', async () => {
    mocks.items = [];
    const nowIso = new Date().toISOString();
    mocks.sessions = [
      {
        id: 'sess-hist-run',
        agentDir: '/work/atm',
        title: '历史完成后重新运行的会话',
        createdAt: nowIso,
        lastActiveAt: nowIso,
      },
      {
        id: 'sess-hist-wait',
        agentDir: '/work/atm',
        title: '历史完成后重新等待的会话',
        createdAt: nowIso,
        lastActiveAt: nowIso,
      },
      {
        id: 'sess-hist-error',
        agentDir: '/work/atm',
        title: '历史完成后重新报错的会话',
        createdAt: nowIso,
        lastActiveAt: nowIso,
      },
    ];
    mocks.sessionActivity = new Map<string, SessionActivity>([
      ['sess-hist-run', 'running'],
      ['sess-hist-wait', 'waiting_for_user'],
      ['sess-hist-error', 'error'],
    ]);
    mocks.autoOverrides = {
      'session:sess-hist-run': {
        status: 'done',
        progressPercent: 100,
        blockerNote: null,
        snoozedUntil: null,
      },
      'session:sess-hist-wait': {
        status: 'done',
        progressPercent: 100,
        blockerNote: null,
        snoozedUntil: null,
      },
      'session:sess-hist-error': {
        status: 'done',
        progressPercent: 100,
        blockerNote: null,
        snoozedUntil: null,
      },
    };

    const { container } = render(
      <ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-project-list-view]')).not.toBeNull();
    });
    fireEvent.click(screen.getByRole('tab', { name: '时间轴' }));

    await waitFor(() => {
      expect(container.querySelector('[data-project-gantt-bar="session:sess-hist-run"]')).not.toBeNull();
      expect(container.querySelector('[data-project-gantt-bar="session:sess-hist-wait"]')).not.toBeNull();
      expect(container.querySelector('[data-project-gantt-bar="session:sess-hist-error"]')).not.toBeNull();
    });
    // Default denoise must not swallow live work hidden behind a persisted done override.
    expect(container.querySelector('[data-pm-automation-toggle]')?.getAttribute('aria-checked')).toBe('false');
    expect(container.querySelector('[data-pm-kpi="done"]')?.textContent).toContain('0');
    expect(container.querySelector('[data-pm-kpi="attention"]')?.textContent).toContain('2');
    expect(container.querySelector('[data-pm-kpi="in_progress"]')?.textContent).toContain('1');

    // The waiting session still surfaces its live blocker note in the detail drawer.
    fireEvent.click(container.querySelector('[data-project-gantt-bar="session:sess-hist-wait"]')!);
    expect(screen.getByText('该会话正在等待你确认或输入')).not.toBeNull();
  });

  it('uses measured text width for mixed CJK/Latin titles and switches to external labels in large font mode', async () => {
    const style = document.createElement('style');
    style.textContent = `
      .text-xs { font-size: 12px; }
      .font-medium { font-weight: 500; }
      .px-2 { padding-left: 8px; padding-right: 8px; }
      .border { border-left-width: 1px; border-right-width: 1px; border-style: solid; }
      html[data-font-size='xl'] .text-xs { font-size: 14px; }
    `;
    document.head.appendChild(style);
    document.documentElement.removeAttribute('data-font-size');
    try {
      const today = formatLocalDateIso();
      mocks.items = [
        makeItem({
          id: 'pm-mixed',
          title: '活动W',
          status: 'in_progress',
          blockerNote: undefined,
          startDate: today,
          dueDate: today,
          progressPercent: 55,
        }),
        makeItem({
          id: 'pm-latin',
          title: 'WWW',
          status: 'in_progress',
          blockerNote: undefined,
          startDate: today,
          dueDate: today,
          progressPercent: 55,
        }),
      ];

      const { container } = render(
        <ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />,
      );

      await waitFor(() => {
        expect(container.querySelector('[data-project-list-view]')).not.toBeNull();
      });
      fireEvent.click(screen.getByRole('tab', { name: '时间轴' }));

      // 12px: "活动W" is wider than the 30px inner width (48 - 8*2 - 1*2)
      // even though a fixed 6.5px/12px character estimate would call it fitting.
      await waitFor(() => {
        expect(container.querySelector('[data-project-gantt-bar="pm-mixed"]')).not.toBeNull();
        expect(container.querySelector('[data-project-gantt-bar="pm-latin"]')?.textContent).toContain('WWW');
      });
      expect(container.querySelector('[data-project-gantt-external-label="pm-mixed"]')?.textContent).toBe('活动W');
      const mixedBar = container.querySelector('[data-project-gantt-bar="pm-mixed"]')!;
      expect(mixedBar.textContent).not.toContain('活动W');
      expect(mixedBar.textContent).toContain('55%');
      expect(container.querySelector('[data-project-gantt-external-label="pm-latin"]')).toBeNull();

      // 14px large font: the same "WWW" title overflows the inner width and must externalize.
      document.documentElement.dataset.fontSize = 'xl';
      await waitFor(() => {
        expect(container.querySelector('[data-project-gantt-external-label="pm-latin"]')?.textContent).toBe('WWW');
      });
      const latinBar = container.querySelector('[data-project-gantt-bar="pm-latin"]')!;
      expect(latinBar.textContent).not.toContain('WWW');
      expect(latinBar.textContent).toContain('55%');
    } finally {
      document.documentElement.removeAttribute('data-font-size');
      style.remove();
    }
  });

  it('renders external titles for narrow Gantt bars and falls back to the left near the right boundary', async () => {
    const today = formatLocalDateIso();
    const farFuture = addCalendarDays(today, 200);
    const shortTitle = '这是一条无法塞进短甘特条内部的很长事项标题';
    const edgeTitle = '靠近时间轴右侧边界需要左侧外显的标题';
    mocks.items = [
      makeItem({
        id: 'pm-short',
        title: shortTitle,
        status: 'in_progress',
        blockerNote: undefined,
        startDate: today,
        dueDate: today,
        progressPercent: 55,
      }),
      makeItem({
        id: 'pm-edge',
        title: edgeTitle,
        status: 'in_progress',
        blockerNote: undefined,
        startDate: farFuture,
        dueDate: farFuture,
        progressPercent: 30,
      }),
    ];

    const { container } = render(
      <ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-project-list-view]')).not.toBeNull();
    });
    fireEvent.click(screen.getByRole('tab', { name: '时间轴' }));

    await waitFor(() => {
      expect(container.querySelector('[data-project-gantt-bar="pm-short"]')?.textContent).toContain('55%');
    });
    const shortBar = container.querySelector('[data-project-gantt-bar="pm-short"]')!;
    const shortExternal = container.querySelector('[data-project-gantt-external-label="pm-short"]') as HTMLElement;
    expect(shortExternal).not.toBeNull();
    expect(shortExternal.textContent).toBe(shortTitle);
    expect(shortBar.textContent).not.toContain(shortTitle);
    expect(shortBar.textContent).toContain('55%');
    expect(shortExternal.style.left).not.toBe('');

    const edgeExternal = container.querySelector('[data-project-gantt-external-label="pm-edge"]') as HTMLElement;
    expect(edgeExternal).not.toBeNull();
    expect(edgeExternal.textContent).toBe(edgeTitle);
    expect(edgeExternal.style.right).not.toBe('');
    expect(edgeExternal.style.left).toBe('');
  });

  it('places an external title on the left when the right gap exceeds 64px but cannot fit the measured title', async () => {
    const style = document.createElement('style');
    style.textContent = `
      .text-xs { font-size: 12px; }
      .font-medium { font-weight: 500; }
      .px-2 { padding-left: 8px; padding-right: 8px; }
      .border { border-left-width: 1px; border-right-width: 1px; border-style: solid; }
    `;
    document.head.appendChild(style);
    try {
      const today = formatLocalDateIso();
      // Single-day bar at today+118: timeline caps maxOffset at 120, leaving
      // 77px right of the bar (> 64px legacy threshold) but only 71px of label
      // space, while a 10-CJK-char title measures 120px at 12px font size.
      const nearRight = addCalendarDays(today, 118);
      const title = '右侧不足应放左侧标题';
      mocks.items = [
        makeItem({
          id: 'pm-right-gap',
          title,
          status: 'in_progress',
          blockerNote: undefined,
          startDate: nearRight,
          dueDate: nearRight,
          progressPercent: 55,
        }),
      ];

      const { container } = render(
        <ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />,
      );

      await waitFor(() => {
        expect(container.querySelector('[data-project-list-view]')).not.toBeNull();
      });
      fireEvent.click(screen.getByRole('tab', { name: '时间轴' }));

      await waitFor(() => {
        expect(container.querySelector('[data-project-gantt-bar="pm-right-gap"]')?.textContent).toContain('55%');
      });
      const external = container.querySelector(
        '[data-project-gantt-external-label="pm-right-gap"]',
      ) as HTMLElement;
      expect(external).not.toBeNull();
      expect(external.textContent).toBe(title);
      expect(external.style.right).not.toBe('');
      expect(external.style.left).toBe('');
      expect(Number.parseFloat(external.style.maxWidth)).toBeGreaterThanOrEqual(120);
    } finally {
      style.remove();
    }
  });

  it('hides dead session jump button when an auto-synced task points to a deleted session', async () => {
    const now = Date.now();
    const recentIso = new Date(now - 10 * 60_000).toISOString();
    mocks.items = [];
    mocks.sessions = [
      {
        id: 'sess-other-live',
        agentDir: '/work/atm',
        title: '其他存活会话',
        createdAt: recentIso,
        lastActiveAt: recentIso,
      },
    ];
    mocks.liveTasks = [
      {
        id: 'task-dead-link',
        name: '原对话已删除的任务',
        description: '',
        status: 'running',
        workspaceId: 'proj-atm',
        workspacePath: '/work/atm',
        sessionIds: ['sess-deleted-gone'],
        createdAt: now - 60 * 60_000,
        updatedAt: now - 5 * 60_000,
        executor: 'agent',
        executionMode: 'once',
        tags: [],
        statusHistory: [],
        dispatchOrigin: 'direct',
      },
    ];

    const onOpenSession = vi.fn();
    const onOpenWorkspace = vi.fn();
    const { container } = render(
      <ProjectManagementPage onOpenSession={onOpenSession} onOpenWorkspace={onOpenWorkspace} />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-project-list-view]')).not.toBeNull();
    });
    fireEvent.click(screen.getByRole('tab', { name: '时间轴' }));

    await waitFor(() => {
      expect(container.querySelector('[data-project-gantt-bar="task:task-dead-link"]')).not.toBeNull();
    });

    fireEvent.click(container.querySelector('[data-project-gantt-bar="task:task-dead-link"]')!);
    const drawer = container.querySelector('[data-project-detail-drawer="task:task-dead-link"]') as HTMLElement;
    expect(drawer).not.toBeNull();
    expect(within(drawer).queryByRole('button', { name: /跳去对应对话|跳去负责人对话/ })).toBeNull();
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it('hides background recurring tasks by default and reveals them via the automation switch', async () => {
    const now = Date.now();
    mocks.items = [makeItem({ id: 'pm-core', title: '核心里程碑', status: 'in_progress', dueDate: formatLocalDateIso(new Date(now + 3 * 86_400_000)) })];
    mocks.liveTasks = [
      {
        id: 'task-bg-cron',
        name: '后台巡检守护',
        description: '',
        status: 'running',
        workspaceId: 'proj-atm',
        workspacePath: '/work/atm',
        sessionIds: [],
        createdAt: now - 3600_000,
        updatedAt: now - 60_000,
        executor: 'agent',
        executionMode: 'recurring',
        cronExpression: '*/15 * * * *',
        tags: [],
        statusHistory: [],
        dispatchOrigin: 'direct',
      },
    ];

    const { container } = render(
      <ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-pm-list-row="pm-core"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-pm-list-row="task:task-bg-cron"]')).toBeNull();
    expect(container.querySelector('[data-pm-hidden-automation-note]')?.textContent).toContain('1');

    const toggle = container.querySelector('[data-pm-automation-toggle]') as HTMLElement;
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    await waitFor(() => {
      expect(container.querySelector('[data-pm-list-row="task:task-bg-cron"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-pm-hidden-automation-note]')).toBeNull();
  });

  it('delivers inline decision via real session API, runs 4x5 Warm Paper Shatter with cleanup, updates counts, and advances stack', async () => {
    const now = Date.now();
    const dueIso = formatLocalDateIso(new Date(now + 2 * 86_400_000));
    mocks.items = [
      makeItem({
        id: 'pm-dec-1',
        title: '拍板方案一',
        status: 'waiting_user',
        targetSessionId: 'sess-atm-leader',
        workspacePath: '/work/atm',
        blockerNote: '请选择发布策略：\nA. 立即灰度 20%\nB. 明日全量发布',
        dueDate: dueIso,
      }),
      makeItem({
        id: 'pm-dec-2',
        title: '拍板方案二',
        status: 'waiting_user',
        targetSessionId: 'sess-atm-leader',
        workspacePath: '/work/atm',
        blockerNote: '确认是否合并文档',
        dueDate: dueIso,
      }),
    ];

    // Mock Web Animations API so 4x5=20 shard animations resolve deterministically in jsdom.
    let shardsSeenDuringAnim = 0;
    const origAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = vi.fn(function mockAnimate(this: HTMLElement) {
      if (this.hasAttribute('data-pm-paper-shard')) {
        shardsSeenDuringAnim += 1;
      }
      return {
        finished: Promise.resolve(),
        cancel: vi.fn(),
      } as unknown as Animation;
    });

    try {
      const { container } = render(
        <ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />,
      );

      await waitFor(() => {
        expect(container.querySelector('[data-pm-decision-card="pm-dec-1"]')).not.toBeNull();
      });
      expect(container.querySelector('[data-pm-waiting-count]')?.textContent).toBe('2');
      expect(container.querySelector('[data-pm-stack-counter]')?.textContent).toBe('1 / 2');

      // Structured options extracted and selectable.
      const optionA = screen.getByRole('radio', { name: /A\. 立即灰度 20%/ });
      fireEvent.click(optionA);
      expect(optionA.getAttribute('aria-checked')).toBe('true');

      // Add inline note and submit.
      const input = container.querySelector('[data-pm-decision-input]') as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: '先看监控指标' } });
      fireEvent.click(container.querySelector('[data-pm-decision-submit]')!);

      await waitFor(() => {
        expect(mocks.deliverProjectDecisionReply).toHaveBeenCalledWith({
          sessionId: 'sess-atm-leader',
          workspacePath: '/work/atm',
          text: 'A. 立即灰度 20%\n先看监控指标',
        });
      });

      // Wait for Shatter exit to finish, advance to card 2, and clean up all 20 temporary shards.
      await waitFor(() => {
        expect(container.querySelector('[data-pm-decision-card="pm-dec-2"]')).not.toBeNull();
      });
      expect(shardsSeenDuringAnim).toBe(20);
      expect(container.querySelectorAll('[data-pm-paper-shard]')).toHaveLength(0);
      expect(container.querySelector('[data-pm-waiting-count]')?.textContent).toBe('1');
      expect(container.querySelector('[data-pm-stack-counter]')?.textContent).toBe('1 / 1');
      expect(container.querySelector('[data-pm-list-row="pm-dec-1"]')?.getAttribute('data-pm-list-group')).toBe('active');
    } finally {
      HTMLElement.prototype.animate = origAnimate;
    }
  });

  it('keeps decision card intact and surfaces error when real session delivery fails', async () => {
    mocks.deliverProjectDecisionReply.mockRejectedValueOnce(new Error('Sidecar unavailable'));
    const { container } = render(
      <ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-pm-decision-card="pm-waiting"]')).not.toBeNull();
    });

    const input = container.querySelector('[data-pm-decision-input]') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '同意方案' } });
    fireEvent.click(container.querySelector('[data-pm-decision-submit]')!);

    await waitFor(() => {
      expect(container.querySelector('[data-pm-decision-error]')?.textContent).toContain('Sidecar unavailable');
    });
    expect(container.querySelector('[data-pm-decision-card="pm-waiting"]')).not.toBeNull();
    expect(container.querySelector('[data-pm-waiting-count]')?.textContent).toBe('1');
  });

  it('degrades Shatter to reduced-motion fade, clears to empty state, and preserves light/dark theme tokens', async () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      const { container } = render(
        <ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />,
      );

      await waitFor(() => {
        expect(container.querySelector('[data-pm-decision-card="pm-waiting"]')).not.toBeNull();
      });

      // Light/dark theme variable classes & 28px safe boundary classes present.
      const pageEl = container.querySelector('[data-project-management-page]') as HTMLElement;
      expect(pageEl.className).toContain('bg-[var(--paper)]');
      expect(pageEl.className).toContain('text-[var(--ink)]');
      expect(container.querySelector('header')?.className).toContain('px-7');

      // Submit via Enter key under reduced motion.
      const input = container.querySelector('[data-pm-decision-input]') as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: '按默认执行' } });
      fireEvent.keyDown(input, { key: 'Enter' });

      await waitFor(() => {
        expect(container.querySelector('[data-pm-decision-empty]')).not.toBeNull();
      });
      expect(container.querySelectorAll('[data-pm-paper-shard]')).toHaveLength(0);
      expect(container.querySelector('[data-pm-waiting-count]')?.textContent).toBe('0');
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it('disables inline reply and hides open-session link when waiting item has only a project workspace and no live session', async () => {
    const now = Date.now();
    mocks.items = [
      makeItem({
        id: 'pm-no-session',
        title: '无存活会话的待拍板项',
        teamAgentId: 'agent-course',
        teamName: 'AI教学课',
        workspacePath: '/work/course',
        targetSessionId: undefined,
        status: 'waiting_user',
        blockerNote: '需要确认方案',
        dueDate: formatLocalDateIso(new Date(now + 2 * 86_400_000)),
      }),
    ];

    const { container } = render(
      <ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-pm-decision-card="pm-no-session"]')).not.toBeNull();
    });

    // P1-2: open-session button must NOT appear when only project exists without a live sessionId.
    expect(container.querySelector('[data-pm-open-session]')).toBeNull();

    // P1-1: inline reply is explicitly unavailable & disabled, never silently marking in_progress.
    expect(container.querySelector('[data-pm-decision-unavailable]')?.textContent).toContain('原会话不可用');
    const input = container.querySelector('[data-pm-decision-input]') as HTMLTextAreaElement;
    const submit = container.querySelector('[data-pm-decision-submit]') as HTMLButtonElement;
    expect(input.disabled).toBe(true);
    expect(submit.disabled).toBe(true);
    fireEvent.click(submit);
    expect(mocks.deliverProjectDecisionReply).not.toHaveBeenCalled();
    expect(mocks.acknowledgeProjectManagementItem).not.toHaveBeenCalled();
    expect(mocks.updateProjectManagementItem).not.toHaveBeenCalled();
    expect(container.querySelector('[data-pm-waiting-count]')?.textContent).toBe('1');
  });

describe('Project Management sidebar badge', () => {
  // These fixtures are relative to the real clock captured below.
  beforeEach(() => {
    vi.useRealTimers();
  });
  const now = Date.now();
  const futureDue = formatLocalDateIso(new Date(now + 2 * 86_400_000));

  function makeRunningRecurringTask(overrides: Partial<Task> = {}): Task {
    return {
      id: 'task-bg-cron',
      name: '后台巡检守护',
      description: '',
      status: 'running',
      workspaceId: 'proj-atm',
      workspacePath: '/work/atm',
      sessionIds: [],
      createdAt: now - 10 * 86_400_000,
      updatedAt: now - 60_000,
      executor: 'agent',
      executionMode: 'recurring',
      cronExpression: '*/15 * * * *',
      endConditions: { deadline: now - 3 * 86_400_000, aiCanExit: false },
      tags: [],
      statusHistory: [],
      dispatchOrigin: 'direct',
      ...overrides,
    };
  }

  function makeRunningLegacyCron(overrides: Partial<CronTask> = {}): CronTask {
    return {
      id: 'cron-bg-legacy',
      name: '旧版后台定时',
      workspacePath: '/work/atm',
      sessionId: 'sess-legacy-cron',
      prompt: '巡检旧项目状态',
      intervalMinutes: 60,
      endConditions: { aiCanExit: false },
      runMode: 'single_session',
      status: 'running',
      executionCount: 12,
      createdAt: new Date(now - 10 * 86_400_000).toISOString(),
      updatedAt: new Date(now - 10 * 86_400_000).toISOString(),
      nextExecutionAt: new Date(now - 3 * 86_400_000).toISOString(),
      notifyEnabled: false,
      ...overrides,
    };
  }

  it('excludes hidden background automation from the sidebar badge and matches the right-panel active core count', async () => {
    mocks.items = [
      makeItem({
        id: 'pm-core-wait',
        title: '核心待拍板事项',
        status: 'waiting_user',
        dueDate: futureDue,
      }),
      makeItem({
        id: 'pm-core-progress',
        title: '核心进行中事项',
        status: 'in_progress',
        dueDate: futureDue,
      }),
      makeItem({
        id: 'pm-core-done',
        title: '核心已完成事项',
        status: 'done',
        dueDate: futureDue,
      }),
    ];
    mocks.liveTasks = [
      makeRunningRecurringTask(),
      makeRunningRecurringTask({ id: 'task-archived', name: '已归档任务', status: 'archived' }),
    ];
    mocks.legacyCronTasks = [makeRunningLegacyCron()];

    const { container } = render(
      <>
        <ProjectManagementBadgeProbe />
        <ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />
      </>,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-pm-list-row="pm-core-wait"]')).not.toBeNull();
    });
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-pm-badge').textContent).not.toBe('0');
    });

    // Default view: hidden background recurring task + legacy cron, archived task skipped.
    expect(container.querySelector('[data-pm-list-row="task:task-bg-cron"]')).toBeNull();
    expect(container.querySelector('[data-pm-list-row="cron:cron-bg-legacy"]')).toBeNull();
    expect(container.querySelector('[data-pm-list-row="task:task-archived"]')).toBeNull();
    expect(container.querySelector('[data-pm-hidden-automation-note]')?.textContent).toContain('2');

    const rightAttention = readCapsuleCount(container, 'attention');
    const rightInProgress = readCapsuleCount(container, 'in_progress');
    const rightDone = readCapsuleCount(container, 'done');
    expect(rightAttention).toBe(1);
    expect(rightInProgress).toBe(1);
    expect(rightDone).toBe(1);

    // Sidebar badge must equal right-panel active core items (attention + in_progress).
    expect(screen.getByTestId('sidebar-pm-badge').textContent).toBe(String(rightAttention + rightInProgress));
    expect(screen.getByTestId('sidebar-pm-badge').textContent).toBe('2');
  });

  it('keeps the sidebar badge on the default-view active core count after revealing automation', async () => {
    mocks.items = [
      makeItem({
        id: 'pm-core-wait',
        title: '核心待拍板事项',
        status: 'waiting_user',
        dueDate: futureDue,
      }),
      makeItem({
        id: 'pm-core-progress',
        title: '核心进行中事项',
        status: 'in_progress',
        dueDate: futureDue,
      }),
    ];
    mocks.liveTasks = [makeRunningRecurringTask()];
    mocks.legacyCronTasks = [makeRunningLegacyCron()];

    const { container } = render(
      <>
        <ProjectManagementBadgeProbe />
        <ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />
      </>,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-pm-hidden-automation-note]')?.textContent).toContain('2');
    });
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-pm-badge').textContent).toBe('2');
    });

    fireEvent.click(container.querySelector('[data-pm-automation-toggle]')!);
    await waitFor(() => {
      expect(container.querySelector('[data-pm-list-row="task:task-bg-cron"]')).not.toBeNull();
      expect(container.querySelector('[data-pm-list-row="cron:cron-bg-legacy"]')).not.toBeNull();
    });
    // Revealed overdue automation lands in the right-panel attention capsule,
    // but the sidebar badge stays pinned to the default-view active core count.
    expect(readCapsuleCount(container, 'attention')).toBe(3);
    expect(readCapsuleCount(container, 'in_progress')).toBe(1);
    expect(screen.getByTestId('sidebar-pm-badge').textContent).toBe('2');
  });

  it('counts background automation explicitly waiting for user, matching the right panel default view', async () => {
    mocks.items = [
      makeItem({
        id: 'pm-core-progress',
        title: '核心进行中事项',
        status: 'in_progress',
        dueDate: futureDue,
      }),
    ];
    mocks.liveTasks = [
      makeRunningRecurringTask({
        id: 'task-bg-approval',
        name: '需人工审批的后台任务',
        missingEvidence: ['ev-approval'],
      }),
    ];

    const { container } = render(
      <>
        <ProjectManagementBadgeProbe />
        <ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />
      </>,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-pm-list-row="task:task-bg-approval"]')).not.toBeNull();
    });
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-pm-badge').textContent).toBe('2');
    });

    expect(container.querySelector('[data-pm-hidden-automation-note]')).toBeNull();
    const rightAttention = readCapsuleCount(container, 'attention');
    const rightInProgress = readCapsuleCount(container, 'in_progress');
    expect(rightAttention).toBe(1);
    expect(rightInProgress).toBe(1);
    expect(screen.getByTestId('sidebar-pm-badge').textContent).toBe(String(rightAttention + rightInProgress));
  });

  it('refreshes the sidebar badge in real time on task:status-changed and cleans up the listener on unmount', async () => {
    const onceTask: Task = {
      id: 'task-live-once',
      name: '核心交付任务',
      description: '',
      status: 'running',
      workspaceId: 'proj-atm',
      workspacePath: '/work/atm',
      sessionIds: [],
      createdAt: now - 3600_000,
      updatedAt: now - 60_000,
      executor: 'agent',
      executionMode: 'once',
      tags: [],
      statusHistory: [],
      dispatchOrigin: 'direct',
    };
    mocks.items = [
      makeItem({
        id: 'pm-core-progress',
        title: '核心进行中事项',
        status: 'in_progress',
        dueDate: futureDue,
      }),
    ];
    mocks.liveTasks = [onceTask];

    // The hook guards its Tauri event subscription with isTauriEnvironment();
    // simulate a desktop runtime for this test and restore jsdom afterwards.
    const originalTauriInternals = Object.getOwnPropertyDescriptor(window, '__TAURI_INTERNALS__');
    Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {}, configurable: true, writable: true });
    try {
      const { container, unmount } = render(
        <>
          <ProjectManagementBadgeProbe />
          <ProjectManagementPage onOpenSession={vi.fn()} onOpenWorkspace={vi.fn()} />
        </>,
      );

      await waitFor(() => {
        expect(container.querySelector('[data-pm-list-row="task:task-live-once"]')).not.toBeNull();
      });
      await waitFor(() => {
        expect(screen.getByTestId('sidebar-pm-badge').textContent).toBe('2');
      });
      expect(readCapsuleCount(container, 'in_progress')).toBe(2);

      const taskStatusHandlers = () =>
        mocks.listen.mock.calls.filter(([name]) => name === 'task:status-changed');
      await waitFor(() => {
        // One listener from ProjectManagementPage, one from useProjectManagementReminders.
        expect(taskStatusHandlers().length).toBeGreaterThanOrEqual(2);
      });

      // Task completes: right panel updates from the task:status-changed event;
      // the sidebar badge must follow immediately (no 60s poll lag).
      mocks.liveTasks = [{ ...onceTask, status: 'done', updatedAt: Date.now(), lastExecutedAt: Date.now() }];
      await act(async () => {
        for (const [, handler] of taskStatusHandlers()) {
          handler();
        }
      });

      await waitFor(() => {
        expect(readCapsuleCount(container, 'done')).toBe(1);
      });
      await waitFor(() => {
        expect(screen.getByTestId('sidebar-pm-badge').textContent).toBe('1');
      });
      expect(readCapsuleCount(container, 'in_progress')).toBe(1);

      const signals = taskStatusHandlers().map(([, , signal]) => signal as AbortSignal);
      expect(signals.every((signal) => !signal.aborted)).toBe(true);
      unmount();
      expect(signals.every((signal) => signal.aborted)).toBe(true);
    } finally {
      if (originalTauriInternals) {
        Object.defineProperty(window, '__TAURI_INTERNALS__', originalTauriInternals);
      } else {
        delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      }
    }
  });
});
});

describe('dispatchProjectManagementReminders', () => {
  it('uses the current project name in the actual notification payload', async () => {
    const invokeFn = vi.fn(async () => undefined);
    // Pin one explicit clock so the reminder is due regardless of the real date.
    const nowMs = Date.parse('2026-12-15T12:00:00Z');
    const items = aggregateProjectManagementItems({
      projects: [{ id: 'p', providerId: 'default', permissionMode: 'auto', name: 'ATM修改', displayName: '当前团队', path: '/work/atm', agentId: 'agent-atm' }],
      manualItems: [makeItem({ updatedAt: new Date(nowMs - 3 * 3_600_000).toISOString() })],
      sessions: [], tasks: [], employees: [], sessionActivity: new Map(),
      nowMs,
    });
    await dispatchProjectManagementReminders({
      items, nowMs, osNotificationsEnabled: true,
      isTauri: true, invokeFn: invokeFn as never, markNotifiedFn: vi.fn(async () => undefined),
    });
    expect(invokeFn).toHaveBeenCalledWith('cmd_show_notification', expect.objectContaining({
      body: '当前团队｜需要你拍板最终色值',
    }));
  });

  it('fires cmd_show_notification with paired sessionId+workspacePath and deduplicates repeat sweeps', async () => {
    const invokeFn = vi.fn(async () => undefined);
    const markNotifiedFn = vi.fn(async () => undefined);
    const dedup = new Map<string, number>();
    const nowMs = Date.parse('2026-12-14T12:00:00.000Z');

    const dueItem = makeItem({
      id: 'pm-due',
      status: 'waiting_user',
      updatedAt: new Date(nowMs - 4 * 3_600_000).toISOString(),
      remindAfterHours: 2,
      targetSessionId: 'sess-atm-leader',
      workspacePath: '/work/atm',
    });
    const snoozedItem = makeItem({
      id: 'pm-snoozed',
      status: 'waiting_user',
      updatedAt: new Date(nowMs - 4 * 3_600_000).toISOString(),
      snoozedUntil: new Date(nowMs + 3_600_000).toISOString(),
    });

    // Disabled osNotifications must not fire.
    const disabled = await dispatchProjectManagementReminders({
      items: [dueItem],
      osNotificationsEnabled: false,
      nowMs,
      inMemoryLastFired: dedup,
      isTauri: true,
      invokeFn: invokeFn as never,
      markNotifiedFn,
    });
    expect(disabled).toEqual([]);
    expect(invokeFn).not.toHaveBeenCalled();

    // Enabled osNotifications fires once with paired sessionId + workspacePath, skips snoozed item.
    const fired = await dispatchProjectManagementReminders({
      items: [dueItem, snoozedItem],
      osNotificationsEnabled: true,
      nowMs,
      inMemoryLastFired: dedup,
      isTauri: true,
      invokeFn: invokeFn as never,
      markNotifiedFn,
    });
    expect(fired).toEqual(['pm-due']);
    expect(invokeFn).toHaveBeenCalledTimes(1);
    expect(invokeFn).toHaveBeenCalledWith(
      'cmd_show_notification',
      expect.objectContaining({
        sessionId: 'sess-atm-leader',
        workspacePath: '/work/atm',
        tabId: null,
      }),
    );
    expect(markNotifiedFn).toHaveBeenCalledTimes(1);

    // Immediate second sweep within 30-min cooldown is deduplicated.
    const repeat = await dispatchProjectManagementReminders({
      items: [dueItem],
      osNotificationsEnabled: true,
      nowMs: nowMs + 5 * 60_000,
      inMemoryLastFired: dedup,
      isTauri: true,
      invokeFn: invokeFn as never,
      markNotifiedFn,
    });
    expect(repeat).toEqual([]);
    expect(invokeFn).toHaveBeenCalledTimes(1);
  });

  it('fires immediately when a 30-minute snooze expires even inside the 2-hour cooldown, and falls back to tabId when no session pair exists', async () => {
    const invokeFn = vi.fn(async () => undefined);
    const markNotifiedFn = vi.fn(async () => undefined);
    const dedup = new Map<string, number>();
    const t0 = Date.parse('2026-12-14T10:00:00.000Z');
    const snoozeExpiry = t0 + 30 * 60_000;

    // Item just notified at t0 with 2-hour remindAfterHours, then snoozed 30 min.
    const snoozedAfterNotify = makeItem({
      id: 'pm-snooze-expiry',
      status: 'waiting_user',
      updatedAt: new Date(t0 - 3 * 3_600_000).toISOString(),
      lastNotifiedAt: new Date(t0).toISOString(),
      snoozedUntil: new Date(snoozeExpiry).toISOString(),
      remindAfterHours: 2,
      targetSessionId: undefined,
      workspacePath: undefined,
    });

    // At t0 + 29m: still snoozed.
    expect(isProjectItemReminderDue(snoozedAfterNotify, snoozeExpiry - 60_000)).toBe(false);

    // At t0 + 30m: snooze expired -> must fire immediately despite 2h cooldown!
    expect(isProjectItemReminderDue(snoozedAfterNotify, snoozeExpiry)).toBe(true);
    const fired = await dispatchProjectManagementReminders({
      items: [snoozedAfterNotify],
      osNotificationsEnabled: true,
      activeProjectManagementTabId: 'tab-pm-1',
      nowMs: snoozeExpiry,
      inMemoryLastFired: dedup,
      isTauri: true,
      invokeFn: invokeFn as never,
      markNotifiedFn,
    });
    expect(fired).toEqual(['pm-snooze-expiry']);
    expect(invokeFn).toHaveBeenCalledWith(
      'cmd_show_notification',
      expect.objectContaining({
        tabId: 'tab-pm-1',
        sessionId: null,
        workspacePath: null,
      }),
    );

    // After marking notified at snoozeExpiry, 5 minutes later must NOT re-fire.
    const afterNotify = {
      ...snoozedAfterNotify,
      lastNotifiedAt: new Date(snoozeExpiry).toISOString(),
    };
    expect(isProjectItemReminderDue(afterNotify, snoozeExpiry + 5 * 60_000)).toBe(false);

    // Invalid calendar dates must never falsely trigger overdue/due-soon alerts.
    const badDateItem = makeItem({
      id: 'pm-bad-date',
      status: 'in_progress',
      dueDate: '2026-02-30',
    });
    expect(isProjectItemOverdue(badDateItem)).toBe(false);
    expect(isProjectItemDueSoon(badDateItem)).toBe(false);
  });
});
