import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Project, Provider } from '@/config/types';
import { CUSTOM_EVENTS } from '../../shared/constants';
import type { Task } from '../../shared/types/task';
import zhTaskLocale from '@/i18n/locales/zh-CN/task.json';

const mocks = vi.hoisted(() => ({
  taskCenterAvailable: vi.fn(() => true),
  taskList: vi.fn<() => Promise<Task[]>>(),
  taskCreateDirect: vi.fn(),
  taskRun: vi.fn(),
  taskRerun: vi.fn(),
  taskUpdate: vi.fn(),
  taskUpdateStatus: vi.fn(),
  taskDelete: vi.fn(),
  taskSetAudience: vi.fn(),
  taskReadDoc: vi.fn(async (_taskId: string, _docName?: string) => '每天整理 AI 新闻'),
  taskAppendSession: vi.fn(),
  createSession: vi.fn(),
  deleteSession: vi.fn(async () => ({ deleted: true })),
  getSessionDetails: vi.fn(async (id: string) => ({ id, agentDir: '/home/.agenteam/automation-agents/proj-auto-1' })),
  updateSession: vi.fn(),
  ensureSessionSidecar: vi.fn(async (..._args: unknown[]) => ({ port: 12345 })),
  releaseSessionSidecar: vi.fn(async () => true),
  addProject: vi.fn(),
  patchProject: vi.fn(async () => undefined),
  removeProject: vi.fn(async () => undefined),
  projects: [] as Project[],
  tabProviderMountOrder: [] as string[],
}));

function resolveLocaleKey(source: Record<string, unknown>, key: string): string | undefined {
  const parts = key.split('.');
  let current: unknown = source;
  for (const part of parts) {
    if (!current || typeof current !== 'object' || !(part in current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === 'string' ? current : undefined;
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: string | Record<string, unknown>) => {
      const template =
        resolveLocaleKey(zhTaskLocale as unknown as Record<string, unknown>, key)
        ?? (typeof options === 'string' ? options : undefined)
        ?? (typeof options === 'object' && typeof options?.defaultValue === 'string'
          ? options.defaultValue
          : key);
      if (options && typeof options === 'object') {
        return template.replace(/\{\{(\w+)\}\}/g, (_, token: string) =>
          options[token] !== undefined ? String(options[token]) : `{{${token}}}`,
        );
      }
      return template;
    },
  }),
}));

vi.mock('@tauri-apps/api/path', () => ({
  join: vi.fn(async (...parts: string[]) => parts.join('/')),
}));

vi.mock('@tauri-apps/plugin-fs', () => ({
  mkdir: vi.fn(async () => undefined),
}));

vi.mock('@/api/taskCenter', () => ({
  taskCenterAvailable: mocks.taskCenterAvailable,
  taskList: mocks.taskList,
  taskCreateDirect: mocks.taskCreateDirect,
  taskRun: mocks.taskRun,
  taskRerun: mocks.taskRerun,
  taskUpdate: mocks.taskUpdate,
  taskUpdateStatus: mocks.taskUpdateStatus,
  taskDelete: mocks.taskDelete,
  taskSetAudience: mocks.taskSetAudience,
  taskReadDoc: mocks.taskReadDoc,
  taskAppendSession: mocks.taskAppendSession,
}));

vi.mock('@/api/sessionClient', () => ({
  createSession: mocks.createSession,
  deleteSession: mocks.deleteSession,
  getSessionDetails: mocks.getSessionDetails,
  updateSession: mocks.updateSession,
}));

vi.mock('@/api/tauriClient', () => ({
  ensureSessionSidecar: (...args: unknown[]) => {
    mocks.tabProviderMountOrder.push('ensureSessionSidecar');
    return mocks.ensureSessionSidecar(...args);
  },
  releaseSessionSidecar: mocks.releaseSessionSidecar,
}));

vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: vi.fn(async () => undefined),
}));

vi.mock('@/context/TabProvider', () => ({
  default: ({ children, sessionId, tabId }: { children: React.ReactNode; sessionId: string; tabId: string }) => {
    mocks.tabProviderMountOrder.push('TabProvider');
    return (
      <div data-testid="mock-tab-provider" data-session-id={sessionId} data-tab-id={tabId}>
        {children}
      </div>
    );
  },
}));

vi.mock('@/pages/Chat', () => ({
  default: ({ sessionTitle }: { sessionTitle?: string }) => (
    <div data-testid="mock-chat">Chat for {sessionTitle}</div>
  ),
}));

vi.mock('@/components/task-center/TaskDetailOverlay', () => ({
  TaskDetailOverlay: ({ task, onClose }: { task: Task; onClose: () => void }) => (
    <div role="dialog" data-testid="mock-team-task-detail" aria-label={task.name}>
      <span>团队任务详情: {task.name}</span>
      <button type="button" onClick={onClose}>关闭详情</button>
    </div>
  ),
}));

const testProviders: Provider[] = [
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
    ],
  },
  {
    id: 'gemini',
    name: 'Gemini',
    vendor: 'Google',
    cloudProvider: 'Google',
    type: 'api',
    primaryModel: 'gemini-2.5-pro',
    isBuiltin: true,
    config: { baseUrl: 'https://generativelanguage.googleapis.com' },
    models: [
      { model: 'gemini-2.5-pro', modelName: 'Gemini 2.5 Pro', modelSeries: 'gemini' },
    ],
  },
];

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: {
      defaultProviderId: 'deepseek',
      defaultModelSelection: { providerId: 'deepseek', model: 'deepseek-chat' },
    },
    projects: mocks.projects,
    providers: testProviders,
    apiKeys: { deepseek: 'sk-ds', gemini: 'sk-gem' },
    providerVerifyStatus: {},
    addProject: mocks.addProject,
    patchProject: mocks.patchProject,
    removeProject: mocks.removeProject,
  }),
}));

import TaskCenter from './TaskCenter';

function makeAutoProject(id: string, name: string): Project {
  return {
    id,
    name,
    displayName: name,
    path: `/home/.agenteam/automation-agents/${id}`,
    providerId: null,
    permissionMode: null,
    hidden: true,
    automationTaskAgent: true,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    name: '每日 AI 简报',
    description: '每天上午 9 点汇总 AI 行业动态',
    executor: 'agent',
    workspaceId: 'proj-auto-1',
    workspacePath: '/home/.agenteam/automation-agents/proj-auto-1',
    executionMode: 'recurring',
    runMode: 'single-session',
    effectiveAudience: 'user_automation',
    cronExpression: '0 9 * * *',
    preselectedSessionId: 'sess-auto-1',
    sessionIds: ['sess-auto-1'],
    status: 'todo',
    tags: ['automation-agent'],
    createdAt: 1000,
    updatedAt: 2000,
    statusHistory: [],
    dispatchOrigin: 'direct',
    ...overrides,
  };
}

describe('TaskCenter independent automation task card wall', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tabProviderMountOrder = [];
    mocks.projects = [
      makeAutoProject('proj-auto-1', '每日 AI 简报'),
      makeAutoProject('proj-auto-2', '竞品价格巡检'),
      {
        id: 'team-steward',
        name: 'steward',
        displayName: '管家团队',
        path: '/work/steward-team',
        providerId: null,
        permissionMode: null,
        hidden: false,
      },
      {
        id: 'team-empty',
        name: 'empty-team',
        displayName: '空团队',
        path: '/work/empty-team',
        providerId: null,
        permissionMode: null,
        hidden: false,
      },
    ];
    mocks.taskList.mockResolvedValue([
      makeTask({
        id: 'task-1',
        name: '每日 AI 简报',
        workspaceId: 'proj-auto-1',
        workspacePath: '/home/.agenteam/automation-agents/proj-auto-1',
        status: 'running',
        providerId: 'gemini',
        model: 'gemini-2.5-pro',
      }),
      makeTask({
        id: 'task-2',
        name: '竞品价格巡检',
        workspaceId: 'proj-auto-2',
        workspacePath: '/home/.agenteam/automation-agents/proj-auto-2',
        status: 'stopped',
        preselectedSessionId: 'sess-auto-2',
        sessionIds: ['sess-auto-2'],
      }),
      makeTask({
        id: 'task-team-brief',
        name: '行业简报定时汇总',
        workspaceId: 'team-steward',
        workspacePath: '/work/steward-team',
        executionMode: 'recurring',
        cronExpression: '0 8 * * *',
        status: 'todo',
        preselectedSessionId: 'sess-team-brief',
        sessionIds: ['sess-team-brief'],
      }),
      makeTask({
        id: 'task-team-renewal',
        name: '订阅续费提醒',
        workspaceId: 'team-steward',
        workspacePath: '/work/steward-team',
        executionMode: 'scheduled',
        cronExpression: undefined,
        dispatchAt: Date.parse('2026-12-20T09:00:00Z'),
        status: 'stopped',
        preselectedSessionId: undefined,
        sessionIds: [],
      }),
      makeTask({
        id: 'task-team-noise-done',
        name: '已完成的一次性旧任务',
        workspaceId: 'team-steward',
        workspacePath: '/work/steward-team',
        executionMode: 'once',
        cronExpression: undefined,
        intervalMinutes: undefined,
        dispatchAt: undefined,
        status: 'done',
      }),
    ]);
  });

  it('shows independent agents and team scheduled tasks with attribution badges while filtering completed one-shot team noise', async () => {
    render(<TaskCenter isActive={true} />);

    await waitFor(() => {
      expect(screen.getByText('每日 AI 简报')).toBeInTheDocument();
    });
    expect(screen.getByText('竞品价格巡检')).toBeInTheDocument();
    expect(screen.getByText('行业简报定时汇总')).toBeInTheDocument();
    expect(screen.getByText('订阅续费提醒')).toBeInTheDocument();
    expect(screen.queryByText('已完成的一次性旧任务')).toBeNull();
    expect(screen.getByText('Gemini 2.5 Pro')).toBeInTheDocument();

    const independentCard = screen.getByText('每日 AI 简报').closest('article')!;
    expect(within(independentCard).getByText('独立智能体')).toBeInTheDocument();

    const teamCard = screen.getByText('行业简报定时汇总').closest('article')!;
    expect(within(teamCard).getByText('管家团队')).toBeInTheDocument();
  });

  it('filters by source pills (all / independent / team) composed with status pills and search', async () => {
    render(<TaskCenter isActive={true} />);

    await waitFor(() => {
      expect(screen.getByText('行业简报定时汇总')).toBeInTheDocument();
    });

    const sourceTablist = screen.getByRole('tablist', { name: '按来源筛选自动化任务' });
    // Empty teams without visible tasks should not clutter the source filter bar
    expect(within(sourceTablist).queryByRole('tab', { name: /空团队/ })).toBeNull();

    // Filter to 管家团队
    fireEvent.click(within(sourceTablist).getByRole('tab', { name: /管家团队/ }));
    expect(screen.queryByText('每日 AI 简报')).toBeNull();
    expect(screen.getByText('行业简报定时汇总')).toBeInTheDocument();
    expect(screen.getByText('订阅续费提醒')).toBeInTheDocument();

    // Compose with status filter: 已暂停 -> only 订阅续费提醒
    const statusTablist = screen.getByRole('tablist', { name: '按状态筛选自动化任务' });
    fireEvent.click(within(statusTablist).getByRole('tab', { name: /已暂停/ }));
    expect(screen.queryByText('行业简报定时汇总')).toBeNull();
    expect(screen.getByText('订阅续费提醒')).toBeInTheDocument();

    // Switch back to 独立智能体 while 已暂停 is still active -> only 竞品价格巡检
    fireEvent.click(within(sourceTablist).getByRole('tab', { name: /独立智能体/ }));
    expect(screen.getByText('竞品价格巡检')).toBeInTheDocument();
    expect(screen.queryByText('订阅续费提醒')).toBeNull();

    // Back to 全部来源 + 全部状态, search by team name
    fireEvent.click(within(sourceTablist).getByRole('tab', { name: /全部/ }));
    fireEvent.click(within(statusTablist).getByRole('tab', { name: /全部/ }));
    const search = screen.getByLabelText('搜索自动化任务');
    fireEvent.change(search, { target: { value: '管家团队' } });
    expect(screen.getByText('行业简报定时汇总')).toBeInTheDocument();
    expect(screen.getByText('订阅续费提醒')).toBeInTheDocument();
    expect(screen.queryByText('每日 AI 简报')).toBeNull();
  });

  it('supports toggling team scheduled tasks (including restarting stopped via taskRerun) and navigating to team session or detail fallback', async () => {
    mocks.taskRerun.mockResolvedValueOnce(
      makeTask({
        id: 'task-team-renewal',
        name: '订阅续费提醒',
        workspaceId: 'team-steward',
        workspacePath: '/work/steward-team',
        status: 'todo',
      }),
    );

    const openedEvents: Array<Record<string, unknown>> = [];
    const onOpenSession = (event: Event) => {
      openedEvents.push((event as CustomEvent<Record<string, unknown>>).detail);
    };
    window.addEventListener(CUSTOM_EVENTS.OPEN_SESSION_IN_NEW_TAB, onOpenSession);

    try {
      render(<TaskCenter isActive={true} />);

      await waitFor(() => {
        expect(screen.getByText('订阅续费提醒')).toBeInTheDocument();
      });

      // Pause a `todo` scheduled team task via switch -> calls taskUpdateStatus('stopped') cleanly
      mocks.taskUpdateStatus.mockResolvedValueOnce(
        makeTask({
          id: 'task-team-brief',
          name: '行业简报定时汇总',
          workspaceId: 'team-steward',
          workspacePath: '/work/steward-team',
          status: 'stopped',
        }),
      );
      const pauseTodoToggle = screen.getByRole('switch', { name: '暂停任务 行业简报定时汇总' });
      fireEvent.click(pauseTodoToggle);
      await waitFor(() => {
        expect(mocks.taskUpdateStatus).toHaveBeenCalledWith({
          id: 'task-team-brief',
          status: 'stopped',
          message: 'Paused by user',
        });
      });
      expect(screen.queryByRole('alert')).toBeNull();

      // Restart stopped team scheduled task via switch -> calls taskRerun
      const restartToggle = screen.getByRole('switch', { name: '启用任务 订阅续费提醒' });
      fireEvent.click(restartToggle);
      await waitFor(() => {
        expect(mocks.taskRerun).toHaveBeenCalledWith('task-team-renewal');
      });
      expect(screen.queryByTestId('mock-tab-provider')).toBeNull();

      // Click team task with activeSessionId -> dispatches OPEN_SESSION_IN_NEW_TAB, does NOT open independent chat modal
      const briefCard = screen.getByText('行业简报定时汇总').closest('article')!;
      fireEvent.click(briefCard);
      expect(openedEvents).toEqual([
        expect.objectContaining({
          sessionId: 'sess-team-brief',
          workspacePath: '/work/steward-team',
          historyEntrySource: 'task_run_history',
        }),
      ]);
      expect(screen.queryByTestId('mock-tab-provider')).toBeNull();

      // Click team task with no session yet -> graceful detail overlay fallback, never independent chat modal
      const renewalCard = screen.getByText('订阅续费提醒').closest('article')!;
      fireEvent.click(renewalCard);
      expect(await screen.findByTestId('mock-team-task-detail')).toBeInTheDocument();
      expect(screen.queryByTestId('mock-tab-provider')).toBeNull();
    } finally {
      window.removeEventListener(CUSTOM_EVENTS.OPEN_SESSION_IN_NEW_TAB, onOpenSession);
    }
  });

  it('filters cards by status pills and search query', async () => {
    render(<TaskCenter isActive={true} />);

    await waitFor(() => {
      expect(screen.getByText('每日 AI 简报')).toBeInTheDocument();
    });

    const statusTablist = screen.getByRole('tablist', { name: '按状态筛选自动化任务' });
    fireEvent.click(within(statusTablist).getByRole('tab', { name: /已暂停/ }));
    expect(screen.queryByText('每日 AI 简报')).toBeNull();
    expect(screen.getByText('竞品价格巡检')).toBeInTheDocument();

    fireEvent.click(within(statusTablist).getByRole('tab', { name: /全部/ }));
    const search = screen.getByLabelText('搜索自动化任务');
    fireEvent.change(search, { target: { value: 'Gemini' } });
    expect(screen.getByText('每日 AI 简报')).toBeInTheDocument();
    expect(screen.queryByText('竞品价格巡检')).toBeNull();
  });

  it('toggles task switch without opening chat modal and pairs error display/clear', async () => {
    mocks.taskUpdateStatus.mockRejectedValueOnce(new Error('Pause failed'));
    render(<TaskCenter isActive={true} />);

    await waitFor(() => {
      expect(screen.getByText('每日 AI 简报')).toBeInTheDocument();
    });

    const toggle = screen.getByRole('switch', { name: '暂停任务 每日 AI 简报' });
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('操作未完成');
    });
    // Must not have opened chat modal when clicking switch
    expect(screen.queryByRole('dialog')).toBeNull();

    // Retry succeeds and clears error
    mocks.taskUpdateStatus.mockResolvedValueOnce(makeTask({ id: 'task-1', status: 'stopped' }));
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });

  it('opens centered chat modal, attaches sidecar BEFORE TabProvider, and releases on close', async () => {
    render(<TaskCenter isActive={true} />);

    await waitFor(() => {
      expect(screen.getByText('每日 AI 简报')).toBeInTheDocument();
    });

    const card = screen.getByText('每日 AI 简报').closest('article')!;
    fireEvent.click(card);

    await waitFor(() => {
      expect(screen.getByTestId('mock-tab-provider')).toBeInTheDocument();
    });

    expect(mocks.ensureSessionSidecar).toHaveBeenCalledWith(
      'sess-auto-1',
      '/home/.agenteam/automation-agents/proj-auto-1',
      'tab',
      'automation-task-task-1',
    );
    expect(mocks.tabProviderMountOrder).toEqual(['ensureSessionSidecar', 'TabProvider']);

    // Close modal -> releases sidecar owner
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    await waitFor(() => {
      expect(screen.queryByTestId('mock-tab-provider')).toBeNull();
    });
    expect(mocks.releaseSessionSidecar).toHaveBeenCalledWith(
      'sess-auto-1',
      'tab',
      'automation-task-task-1',
    );
  });

  it('opens create modal without team picker, preserves form on error, and clears error on edit', async () => {
    mocks.addProject.mockRejectedValueOnce(new Error('Disk full'));
    render(<TaskCenter isActive={true} />);

    await waitFor(() => {
      expect(screen.getByText('每日 AI 简报')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '新建自动化任务' }));
    const nameInput = screen.getByLabelText(/任务名称/);
    const instructionsInput = screen.getByLabelText(/任务指令/);

    fireEvent.change(nameInput, { target: { value: 'CI 构建巡检' } });
    fireEvent.change(instructionsInput, { target: { value: '每小时检查一次 CI 状态' } });
    fireEvent.click(screen.getByRole('button', { name: '创建并启动' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('操作未完成');
    });
    // Form values preserved
    expect((nameInput as HTMLInputElement).value).toBe('CI 构建巡检');

    // Editing clears previous error
    fireEvent.change(nameInput, { target: { value: 'CI 构建巡检 v2' } });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('deterministically opens CreateAutomationTaskModal from pendingCreateIntent and marks consumed (P1-2)', async () => {
    const onCreateIntentConsumed = vi.fn();
    render(
      <TaskCenter
        isActive={true}
        pendingCreateIntent={{ openCreateModal: true, nonce: 42, consumed: false }}
        onCreateIntentConsumed={onCreateIntentConsumed}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });
    expect(within(screen.getByRole('dialog')).getByRole('heading', { name: '新建自动化任务' })).toBeVisible();
    expect(screen.getByRole('button', { name: '创建并启动' })).toBeVisible();
    expect(onCreateIntentConsumed).toHaveBeenCalledWith(42);
  });

  it('keeps watchers out, separates legacy rules and never reads prompts for summaries', async () => {
    mocks.taskList.mockResolvedValueOnce([
      makeTask({ name: '周报', description: 'workspace/private', status: 'running', nextExecutionAt: 1893456000000,
        lastExecution: { at: 123, trigger: 'scheduled', durationMs: 1, success: false, error: 'Execution stopped: stack trace' } }),
      makeTask({ id: 'watch', name: 'hidden watcher', effectiveAudience: 'internal_watcher' }),
      makeTask({ id: 'sys', name: 'hidden system', effectiveAudience: 'system' }),
      makeTask({ id: 'old', name: '旧规则', effectiveAudience: 'unclassified', humanSummary: '汇总动态' }),
    ]);
    render(<TaskCenter isActive />);
    const card = (await screen.findByText('周报')).closest('article')!;
    expect(card).toHaveAttribute('data-automation-task-status', 'scheduled');
    expect(card).toHaveTextContent('上次已中止');
    expect(card).toHaveTextContent('下次');
    expect(screen.queryByText(/hidden|private|stack trace/)).toBeNull();
    expect(screen.getByText(/整理已有规则/)).toBeInTheDocument();
    expect(screen.getByText('汇总动态')).toBeInTheDocument();
    expect(mocks.taskReadDoc).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText(/整理已有规则/));
    fireEvent.click(screen.getByText('归为后台跟进'));
    await waitFor(() => expect(mocks.taskSetAudience).toHaveBeenCalledWith('old', 'internal_watcher', undefined));
    expect(mocks.taskUpdateStatus).not.toHaveBeenCalled();
  });

  it('renames a weekly rule without forwarding a schedule, trigger or prompt', async () => {
    const rule = makeTask({ name: '每周摘要', cronExpression: '55 8 * * 1', cronTimezone: 'Asia/Shanghai',
      preselectedSessionId: 'sess-auto-1', sessionIds: ['sess-auto-1'] });
    mocks.taskList.mockResolvedValue([rule]);
    mocks.taskUpdate.mockResolvedValue({ ...rule, name: '新版周报' });
    render(<TaskCenter isActive />);
    fireEvent.click(await screen.findByText('每周摘要'));
    fireEvent.click(await screen.findByText('任务配置'));
    expect(await screen.findByDisplayValue('55 8 * * 1')).toBeInTheDocument();
    await screen.findByDisplayValue('每天整理 AI 新闻');
    fireEvent.change(screen.getByDisplayValue('每周摘要'), { target: { value: '新版周报' } });
    fireEvent.click(screen.getByText('保存配置'));
    await waitFor(() => expect(mocks.taskUpdate).toHaveBeenCalledWith({ id: rule.id, name: '新版周报' }));
  });

  it('anchors create and chat modals inside the right main content pane with absolute inset-0 (not fixed) and supports ESC/backdrop close', async () => {
    const { container } = render(<TaskCenter isActive={true} />);

    await waitFor(() => {
      expect(screen.getByText('每日 AI 简报')).toBeInTheDocument();
    });

    const wall = container.querySelector('[data-automation-task-wall]');
    expect(wall).not.toBeNull();
    expect(wall).toHaveClass('relative', 'overflow-hidden');

    // Open CreateAutomationTaskModal -> anchored inside main pane via absolute inset-0 (never fixed)
    fireEvent.click(screen.getByRole('button', { name: '新建自动化任务' }));
    const createDialog = container.querySelector('[data-create-automation-modal]') as HTMLElement;
    expect(createDialog).not.toBeNull();
    expect(createDialog).toHaveClass('absolute', 'inset-0', 'flex', 'items-center', 'justify-center');
    expect(createDialog).not.toHaveClass('fixed');

    // Backdrop click closes CreateAutomationTaskModal
    fireEvent.click(createDialog);
    expect(container.querySelector('[data-create-automation-modal]')).toBeNull();

    // Reopen and verify ESC closes CreateAutomationTaskModal
    fireEvent.click(screen.getByRole('button', { name: '新建自动化任务' }));
    expect(container.querySelector('[data-create-automation-modal]')).not.toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(container.querySelector('[data-create-automation-modal]')).toBeNull();

    // Open AutomationTaskChatModal -> also anchored via absolute inset-0 (never fixed)
    const card = screen.getByText('每日 AI 简报').closest('article')!;
    fireEvent.click(card);
    await waitFor(() => {
      expect(container.querySelector('[data-automation-chat-modal="task-1"]')).not.toBeNull();
    });
    const chatDialog = container.querySelector('[data-automation-chat-modal="task-1"]') as HTMLElement;
    expect(chatDialog).toHaveClass('absolute', 'inset-0', 'flex', 'items-center', 'justify-center');
    expect(chatDialog).not.toHaveClass('fixed');

    // ESC closes AutomationTaskChatModal
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(container.querySelector('[data-automation-chat-modal="task-1"]')).toBeNull();
    });
  });
});
