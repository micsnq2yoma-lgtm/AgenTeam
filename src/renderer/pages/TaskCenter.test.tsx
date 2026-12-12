import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Project, Provider } from '@/config/types';
import type { Task } from '../../shared/types/task';

const mocks = vi.hoisted(() => ({
  taskCenterAvailable: vi.fn(() => true),
  taskList: vi.fn<() => Promise<Task[]>>(),
  taskCreateDirect: vi.fn(),
  taskRun: vi.fn(),
  taskRerun: vi.fn(),
  taskUpdate: vi.fn(),
  taskUpdateStatus: vi.fn(),
  taskDelete: vi.fn(),
  taskReadDoc: vi.fn(async () => '每天整理 AI 新闻'),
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

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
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
        id: 'team-legacy',
        name: '产品研发团队',
        path: '/work/product-team',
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
        id: 'task-legacy-team',
        name: '旧团队存量任务',
        workspaceId: 'team-legacy',
        workspacePath: '/work/product-team',
        status: 'todo',
      }),
    ]);
  });

  it('shows only independent automation task agents and hides legacy team tasks', async () => {
    render(<TaskCenter isActive={true} />);

    await waitFor(() => {
      expect(screen.getByText('每日 AI 简报')).toBeInTheDocument();
    });
    expect(screen.getByText('竞品价格巡检')).toBeInTheDocument();
    expect(screen.queryByText('旧团队存量任务')).toBeNull();
    expect(screen.getByText('2 个独立智能体 · 互不相通')).toBeInTheDocument();
    expect(screen.getByText('Gemini 2.5 Pro')).toBeInTheDocument();
  });

  it('filters cards by status pills and search query', async () => {
    render(<TaskCenter isActive={true} />);

    await waitFor(() => {
      expect(screen.getByText('每日 AI 简报')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('tab', { name: /已暂停/ }));
    expect(screen.queryByText('每日 AI 简报')).toBeNull();
    expect(screen.getByText('竞品价格巡检')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /全部/ }));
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
      expect(screen.getByRole('alert')).toHaveTextContent('Pause failed');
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
      expect(screen.getByRole('alert')).toHaveTextContent('Disk full');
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
    expect(screen.getByText('将自动创建独立智能体，不显示在团队管理，彼此互不相通')).toBeInTheDocument();
    expect(onCreateIntentConsumed).toHaveBeenCalledWith(42);
  });
});
