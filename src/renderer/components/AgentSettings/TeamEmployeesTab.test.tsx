import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { EmployeeRecord } from '@/config/services/employeeService';
import { CUSTOM_EVENTS } from '../../../shared/constants';
import TeamEmployeesTab from './TeamEmployeesTab';

const mocks = vi.hoisted(() => ({
  listEmployees: vi.fn(),
  createEmployee: vi.fn(),
  updateEmployee: vi.fn(),
  deleteEmployee: vi.fn(),
  createSession: vi.fn(),
  getSessions: vi.fn(),
  updateSession: vi.fn(),
  refreshSessions: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  toastInfo: vi.fn(),
  invoke: vi.fn(),
  apiFetch: vi.fn(),
  teamAgentConfig: null as Record<string, unknown> | null,
  projects: [{
    id: 'proj-1',
    agentId: 'team-agent-1',
    name: 'AgenTeam',
    path: '/Users/boss/.agenteam/projects/AgenTeam',
  }] as Array<{ id: string; agentId?: string; name: string; path: string }>,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}));

vi.mock('@/api/apiFetch', () => ({
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
}));

vi.mock('@/config/services/employeeService', () => ({
  listEmployees: (...args: unknown[]) => mocks.listEmployees(...args),
  createEmployee: (...args: unknown[]) => mocks.createEmployee(...args),
  updateEmployee: (...args: unknown[]) => mocks.updateEmployee(...args),
  deleteEmployee: (...args: unknown[]) => mocks.deleteEmployee(...args),
}));

vi.mock('@/api/sessionClient', () => ({
  createSession: (...args: unknown[]) => mocks.createSession(...args),
  getSessions: (...args: unknown[]) => mocks.getSessions(...args),
  updateSession: (...args: unknown[]) => mocks.updateSession(...args),
}));

vi.mock('@/hooks/taskCenterStore', () => ({
  actions: {
    refreshSessions: () => mocks.refreshSessions(),
  },
}));

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: mocks.teamAgentConfig ? { agents: [mocks.teamAgentConfig] } : undefined,
    projects: mocks.projects,
    providers: [
      {
        id: 'anthropic',
        name: 'Anthropic',
        models: [{ model: 'claude-sonnet-4-5' }],
      },
      {
        id: 'deepseek',
        name: 'DeepSeek',
        models: [{ model: 'deepseek-flash', modelName: 'DeepSeek V4.1 Flash 1214', supportsThinking: true }],
      },
    ],
  }),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    success: mocks.toastSuccess,
    error: mocks.toastError,
    warning: mocks.toastWarning,
    info: mocks.toastInfo,
  }),
}));

const INITIAL_EMPLOYEES: EmployeeRecord[] = [
  {
    id: 'emp-1',
    teamAgentId: 'team-agent-1',
    name: '员工一号',
    roleTitle: '前端工程',
    defaultTarget: { runtime: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'medium' },
    permissionMode: 'auto',
    activeSessionId: 'sess-1',
    archivedSessionIds: [],
    createdAt: '2026-12-06T00:00:00Z',
    updatedAt: '2026-12-06T00:00:00Z',
  },
];

describe('TeamEmployeesTab', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.teamAgentConfig = null;
    mocks.projects = [{
      id: 'proj-1',
      agentId: 'team-agent-1',
      name: 'AgenTeam',
      path: '/Users/boss/.agenteam/projects/AgenTeam',
    }];
    await i18n.changeLanguage('zh-CN');
    mocks.listEmployees.mockResolvedValue([...INITIAL_EMPLOYEES]);
    mocks.getSessions.mockResolvedValue([]);
    mocks.createSession.mockImplementation(async (agentDir: string) => ({
      id: 'sess-created-2',
      agentDir,
      title: 'New Chat',
      createdAt: '2026-12-06T01:00:00Z',
      lastActiveAt: '2026-12-06T01:00:00Z',
    }));
    mocks.updateSession.mockImplementation(async (sessionId: string, patch: Record<string, unknown>) => ({
      id: sessionId,
      agentDir: '/Users/boss/.agenteam/projects/AgenTeam',
      title: String(patch.title ?? 'New Chat'),
      createdAt: '2026-12-06T01:00:00Z',
      lastActiveAt: '2026-12-06T01:00:00Z',
    }));
    mocks.createEmployee.mockImplementation(async (input) => ({
      id: 'emp-2',
      teamAgentId: input.teamAgentId,
      name: input.name,
      roleTitle: input.roleTitle,
      defaultTarget: input.defaultTarget,
      permissionMode: input.permissionMode,
      activeSessionId: input.activeSessionId ?? 'sess-2',
      archivedSessionIds: [],
      createdAt: '2026-12-06T01:00:00Z',
      updatedAt: '2026-12-06T01:00:00Z',
    }));
    mocks.updateEmployee.mockImplementation(async (id, patch) => ({
      ...INITIAL_EMPLOYEES[0],
      id,
      coordinatorGuardrails: patch.coordinatorGuardrails,
      name: patch.name ?? INITIAL_EMPLOYEES[0].name,
      roleTitle: patch.roleTitle ?? undefined,
      defaultTarget: patch.defaultTarget ?? undefined,
      permissionMode: patch.permissionMode ?? undefined,
    }));
    mocks.deleteEmployee.mockResolvedValue(true);
    mocks.invoke.mockResolvedValue({
      builtin: { installed: true },
      antigravity: { installed: true, version: '2.4.0' },
      'claude-code': { installed: false },
      codex: { installed: true },
    });
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (String(path).includes('type=antigravity')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            models: [
              { value: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)' },
              { value: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)', isDefault: true },
              { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
              { value: 'gemini-pro-orchestrator', displayName: 'Antigravity Orchestrator' },
            ],
          }),
          text: async () => '',
        };
      }
      if (String(path).includes('type=codex')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            models: [{ value: 'gpt-5.3-codex', displayName: 'GPT-5.3-Codex', isDefault: true }],
          }),
          text: async () => '',
        };
      }
      return { ok: true, status: 200, json: async () => ({ models: [] }), text: async () => '' };
    });
  });

  it('lists employees and creates, edits, and deletes an employee via employeeService', async () => {
    render(<TeamEmployeesTab agentDir="/Users/boss/.agenteam/projects/AgenTeam" />);

    expect(await screen.findByText('员工一号')).toBeInTheDocument();
    expect(screen.getByText('前端工程')).toBeInTheDocument();
    expect(screen.getByText(/Gemini 4 Neon/)).toBeInTheDocument();
    expect(mocks.listEmployees).toHaveBeenCalledWith();

    // Create new employee
    fireEvent.click(screen.getByRole('button', { name: '新建智能体' }));
    fireEvent.change(screen.getByLabelText('智能体名称'), { target: { value: '员工二号' } });
    fireEvent.change(screen.getByLabelText('岗位头衔'), { target: { value: '架构师' } });
    fireEvent.click(screen.getByRole('button', { name: '运行环境' }));
    fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
    fireEvent.click(screen.getByRole('button', { name: '权限' }));
    fireEvent.click(screen.getByRole('button', { name: '规划模式' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(mocks.createEmployee).toHaveBeenCalledWith({
      teamAgentId: 'team-agent-1',
      name: '员工二号',
      roleTitle: '架构师',
      defaultTarget: { runtime: 'codex' },
      permissionMode: 'plan',
      activeSessionId: 'sess-created-2',
    }));
    expect(mocks.createSession).toHaveBeenCalledWith(
      '/Users/boss/.agenteam/projects/AgenTeam',
      'codex',
      expect.objectContaining({
        runtimeSource: 'system-cli',
        permissionMode: 'suggest',
      }),
    );
    expect(mocks.updateSession).toHaveBeenCalledWith('sess-created-2', {
      title: '员工二号',
      titleSource: 'user',
    });
    expect(mocks.refreshSessions).toHaveBeenCalled();
    expect(await screen.findByText('员工二号')).toBeInTheDocument();

    // Edit existing employee
    fireEvent.click(screen.getByRole('button', { name: '编辑 员工一号' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '禁直写业务仓' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '异步派发' }));
    fireEvent.change(screen.getByLabelText('岗位头衔'), { target: { value: '资深前端' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(mocks.updateEmployee).toHaveBeenCalledWith('emp-1', expect.objectContaining({
      name: '员工一号',
      roleTitle: '资深前端',
      coordinatorGuardrails: { forbidDirectCodeWrites: true, noWaitDispatch: true },
    })));
    expect(await screen.findByText('资深前端')).toBeInTheDocument();

    const openEdit = () => fireEvent.click(screen.getByRole('button', { name: '编辑 员工一号' }));
    const toggle = (name: string) => screen.getByRole('checkbox', { name });
    openEdit();
    expect(toggle('禁直写业务仓')).toBeChecked();
    fireEvent.click(toggle('禁直写业务仓'));
    fireEvent.click(screen.getAllByRole('button', { name: '取消' })[0]!);
    openEdit();
    for (const name of ['禁直写业务仓', '异步派发']) {
      expect(toggle(name)).toBeChecked();
      fireEvent.click(toggle(name));
    }
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(mocks.updateEmployee).toHaveBeenCalledWith('emp-1', expect.objectContaining({
      coordinatorGuardrails: { forbidDirectCodeWrites: false, noWaitDispatch: false },
    })));
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: '异步派发' })).toBeNull());
    openEdit();
    expect(toggle('异步派发')).not.toBeChecked();
    expect(toggle('禁直写业务仓')).not.toBeChecked();
    fireEvent.click(screen.getAllByRole('button', { name: '取消' })[0]!);

    // Delete employee
    fireEvent.click(screen.getByRole('button', { name: '删除 员工一号' }));
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    await waitFor(() => expect(mocks.deleteEmployee).toHaveBeenCalledWith('emp-1'));
    expect(screen.queryByText('员工一号')).not.toBeInTheDocument();
  });

  it('uses unified ChatModelPickerPopover for Antigravity and Codex models and auto-syncs runtime', async () => {
    render(<TeamEmployeesTab agentDir="/Users/boss/.agenteam/projects/AgenTeam" />);
    expect(await screen.findByText('员工一号')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '新建智能体' }));
    fireEvent.change(screen.getByLabelText('智能体名称'), { target: { value: 'Antigravity 研发' } });

    // Open unified ChatModelPickerPopover and pick Antigravity Gemini 4 Neon via two-step confirmation -> auto-sets runtime to antigravity.
    fireEvent.click(document.querySelector('[data-employee-model-trigger]')!);
    expect(document.querySelector('[data-model-picker-panel]')).not.toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Antigravity' }));
    fireEvent.click(await screen.findByRole('button', { name: /Gemini 4 Neon/ }));
    const effortGroup = await screen.findByRole('group', { name: String(i18n.t('chat:input.reasoningEffort')) });
    fireEvent.click(within(effortGroup).getByRole('button', { name: /^默认/ }));
    expect(document.querySelector('[data-employee-model-trigger]')).toHaveTextContent('Gemini 4 Neon');

    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(mocks.createEmployee).toHaveBeenCalledWith({
      teamAgentId: 'team-agent-1',
      name: 'Antigravity 研发',
      defaultTarget: {
        runtime: 'antigravity',
        providerId: 'antigravity-cli',
        model: 'gemini-4-neon',
      },
      activeSessionId: 'sess-created-2',
    }));

    // Verify Codex CLI dynamic models are also selectable through the unified picker
    // and expose real Codex effort choices (minimal..xhigh) instead of a hardcoded 3-tier list.
    fireEvent.click(screen.getByRole('button', { name: '新建智能体' }));
    fireEvent.change(screen.getByLabelText('智能体名称'), { target: { value: 'Codex 专家' } });
    fireEvent.click(document.querySelector('[data-employee-model-trigger]')!);
    fireEvent.click(await screen.findByRole('button', { name: 'Codex CLI' }));
    fireEvent.click(await screen.findByRole('button', { name: /GPT-5\.3-Codex/ }));
    const codexEffortGroup = await screen.findByRole('group', { name: String(i18n.t('chat:input.reasoningEffort')) });
    const codexEffortLevels = Array.from(within(codexEffortGroup).getAllByRole('button')).map((btn) =>
      btn.getAttribute('data-effort'),
    );
    expect(codexEffortLevels).toEqual(['default', 'minimal', 'low', 'medium', 'high', 'xhigh']);
    fireEvent.click(within(codexEffortGroup).getByRole('button', { name: /XHigh/ }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(mocks.createEmployee).toHaveBeenCalledWith({
      teamAgentId: 'team-agent-1',
      name: 'Codex 专家',
      defaultTarget: {
        runtime: 'codex',
        providerId: 'codex-cli',
        model: 'gpt-5.3-codex',
        reasoningEffort: 'xhigh',
      },
      activeSessionId: 'sess-created-2',
    }));
  });

  it('supports creating a new team leader (auto-pins and demotes previous leader) and unsetting an existing leader', async () => {
    const existingLeader: EmployeeRecord = {
      id: 'emp-old-leader',
      teamAgentId: 'team-agent-1',
      name: '项目负责人',
      roleTitle: '负责人',
      activeSessionId: 'sess-old-leader',
      archivedSessionIds: [],
      createdAt: '2026-12-06T00:00:00Z',
      updatedAt: '2026-12-06T00:00:00Z',
    };
    mocks.listEmployees.mockResolvedValue([existingLeader]);
    mocks.updateEmployee.mockImplementation(async (id, patch) => {
      if (id === 'emp-old-leader') {
        return {
          ...existingLeader,
          name: patch.name ?? existingLeader.name,
          roleTitle: patch.roleTitle ?? undefined,
        };
      }
      return {
        ...INITIAL_EMPLOYEES[0],
        id,
        name: patch.name ?? INITIAL_EMPLOYEES[0].name,
        roleTitle: patch.roleTitle ?? undefined,
      };
    });

    render(<TeamEmployeesTab agentDir="/Users/boss/.agenteam/projects/AgenTeam" />);
    expect(await screen.findByText('项目负责人')).toBeInTheDocument();

    // 1. Create a new leader via checkbox
    fireEvent.click(screen.getByRole('button', { name: '新建智能体' }));
    fireEvent.change(screen.getByLabelText('智能体名称'), { target: { value: '研发总监' } });
    const leaderCheckbox = screen.getByLabelText('设为团队负责人') as HTMLInputElement;
    expect(leaderCheckbox.checked).toBe(false);
    fireEvent.click(leaderCheckbox);
    expect(leaderCheckbox.checked).toBe(true);
    expect((screen.getByLabelText('岗位头衔') as HTMLInputElement).value).toBe('负责人');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(mocks.createEmployee).toHaveBeenCalledWith(expect.objectContaining({
      teamAgentId: 'team-agent-1',
      name: '研发总监',
      roleTitle: '负责人',
      activeSessionId: 'sess-created-2',
    })));
    await waitFor(() => expect(mocks.updateSession).toHaveBeenCalledWith('sess-created-2', { pinned: true }));
    await waitFor(() => expect(mocks.updateEmployee).toHaveBeenCalledWith('emp-old-leader', { roleTitle: '执行智能体' }));
    await waitFor(() => expect(mocks.updateSession).toHaveBeenCalledWith('sess-old-leader', { pinned: false }));
    expect(mocks.refreshSessions).toHaveBeenCalled();

    // 2. Edit the newly created leader and uncheck "设为团队负责人" -> unpins its session
    mocks.updateSession.mockClear();
    mocks.updateEmployee.mockClear();
    mocks.updateEmployee.mockImplementation(async (id, patch) => ({
      id,
      teamAgentId: 'team-agent-1',
      name: patch.name ?? '研发总监',
      roleTitle: patch.roleTitle ?? undefined,
      activeSessionId: 'sess-created-2',
      archivedSessionIds: [],
      createdAt: '2026-12-06T01:00:00Z',
      updatedAt: '2026-12-06T02:00:00Z',
    }));

    fireEvent.click(screen.getByRole('button', { name: '编辑 研发总监' }));
    const editLeaderCheckbox = screen.getByLabelText('设为团队负责人') as HTMLInputElement;
    expect(editLeaderCheckbox.checked).toBe(true);
    fireEvent.click(editLeaderCheckbox);
    expect(editLeaderCheckbox.checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(mocks.updateSession).toHaveBeenCalledWith('sess-created-2', { pinned: false }));
  });

  it('blocks creating a duplicate agent name within the same team with immediate alert', async () => {
    mocks.listEmployees.mockResolvedValue([
      {
        id: 'emp-existing',
        teamAgentId: 'team-agent-1',
        name: 'Claude 顾问',
        activeSessionId: 'sess-existing',
        archivedSessionIds: [],
        createdAt: '2026-12-06T00:00:00Z',
        updatedAt: '2026-12-06T00:00:00Z',
      },
    ]);

    render(<TeamEmployeesTab agentDir="/Users/boss/.agenteam/projects/AgenTeam" />);
    await screen.findByText('Claude 顾问');

    fireEvent.click(screen.getByRole('button', { name: '新建智能体' }));
    fireEvent.change(screen.getByLabelText('智能体名称'), { target: { value: '  claude   顾问 ' } });

    expect(screen.getByRole('alert')).toHaveTextContent('当前团队已存在同名智能体');
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    expect(mocks.createEmployee).not.toHaveBeenCalled();
  });

  it('allows per-employee inline model and reasoning effort override and syncs to activeSessionId, plus resetting to inherit team default', async () => {
    render(<TeamEmployeesTab agentDir="/Users/boss/.agenteam/projects/AgenTeam" />);
    expect(await screen.findByText('员工一号')).toBeInTheDocument();

    // 1. Click row model trigger directly on the employee card
    const rowTrigger = screen.getByRole('button', { name: '模型 员工一号' });
    fireEvent.click(rowTrigger);

    // Change reasoning effort directly in the popover
    const highBtn = await screen.findByRole('button', { name: 'High' });
    fireEvent.click(highBtn);

    await waitFor(() => expect(mocks.updateEmployee).toHaveBeenCalledWith('emp-1', {
      defaultTarget: expect.objectContaining({
        runtime: 'antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
      }),
    }));
    await waitFor(() => expect(mocks.updateSession).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      activeTarget: expect.objectContaining({
        executor: 'agy-acp',
        modelId: 'gemini-4-neon',
        reasoningEffort: 'high',
      }),
    })));

    // 2. Reset employee back to inherit team default (clears runtime/runtimeSource as well)
    mocks.updateEmployee.mockClear();
    mocks.updateSession.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '模型 员工一号' }));
    const inheritBtn = await screen.findByRole('button', { name: '跟随团队默认' });
    fireEvent.click(inheritBtn);

    await waitFor(() => expect(mocks.updateEmployee).toHaveBeenCalledWith('emp-1', {
      defaultTarget: null,
    }));
    await waitFor(() => expect(mocks.updateSession).toHaveBeenCalledWith('sess-1', {
      runtime: null,
      runtimeSource: null,
      activeTarget: null,
      providerId: null,
      model: null,
      reasoningEffort: null,
      providerExecutionIdentity: null,
    }));

    // 3. Pick a new model + reasoning effort atomically from "inherit team default" state
    mocks.updateEmployee.mockClear();
    mocks.updateSession.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '模型 员工一号' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Antigravity' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Gemini 4 Neon' }));
    const lowBtn = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>('button[data-effort="low"]');
      expect(btn).not.toBeNull();
      return btn!;
    });
    fireEvent.click(lowBtn);

    await waitFor(() => expect(mocks.updateEmployee).toHaveBeenCalledTimes(1));
    expect(mocks.updateEmployee).toHaveBeenCalledWith('emp-1', {
      defaultTarget: expect.objectContaining({
        runtime: 'antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'low',
      }),
    });
    await waitFor(() => expect(mocks.updateSession).toHaveBeenCalledWith('sess-1', expect.objectContaining({
      model: 'gemini-4-neon',
      reasoningEffort: 'low',
    })));
  });

  it('renders high-density compact roster list and dispatches SESSION_CONFIG_CHANGED on inline update', async () => {
    const configEvents: Array<{ sessionId?: string; patch?: Record<string, unknown> }> = [];
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string; patch?: Record<string, unknown> }>).detail;
      if (detail) configEvents.push(detail);
    };
    window.addEventListener(CUSTOM_EVENTS.SESSION_CONFIG_CHANGED, listener);

    try {
      render(<TeamEmployeesTab agentDir="/Users/boss/.agenteam/projects/AgenTeam" />);
      expect(await screen.findByText('员工一号')).toBeInTheDocument();

      // Compact single-container list with dense rows and inline model pill
      const listContainer = document.querySelector('[data-employee-roster-list]');
      expect(listContainer).not.toBeNull();
      const row = document.querySelector('[data-employee-row="emp-1"]');
      expect(row).not.toBeNull();
      const pill = document.querySelector('[data-employee-row-model-trigger="emp-1"]');
      expect(pill).not.toBeNull();
      expect(pill).toHaveClass('whitespace-nowrap');

      // Change effort inline -> emits SESSION_CONFIG_CHANGED for live Chat Tab sync
      fireEvent.click(pill!);
      fireEvent.click(await screen.findByRole('button', { name: 'High' }));

      await waitFor(() => expect(configEvents.length).toBeGreaterThanOrEqual(1));
      expect(configEvents[0]?.sessionId).toBe('sess-1');
      expect(configEvents[0]?.patch).toEqual(expect.objectContaining({
        runtime: 'antigravity',
        runtimeSource: 'system-cli',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
      }));
    } finally {
      window.removeEventListener(CUSTOM_EVENTS.SESSION_CONFIG_CHANGED, listener);
    }
  });

  it('surfaces warning toast on session sync failure, maps external runtime permissions, and renders provider-only & truncated role pills cleanly', async () => {
    mocks.listEmployees.mockResolvedValue([
      {
        id: 'emp-provider-only',
        teamAgentId: 'team-agent-1',
        name: '提供商覆写智能体',
        roleTitle: '超长自定义首席系统架构与跨平台基础设施顾问',
        defaultTarget: { providerId: 'anthropic' },
        permissionMode: 'accept-edits',
        activeSessionId: 'sess-po',
        archivedSessionIds: [],
        createdAt: '2026-12-06T00:00:00Z',
        updatedAt: '2026-12-06T00:00:00Z',
      },
    ]);
    mocks.updateEmployee.mockResolvedValue({
      id: 'emp-provider-only',
      teamAgentId: 'team-agent-1',
      name: '提供商覆写智能体',
      roleTitle: '超长自定义首席系统架构与跨平台基础设施顾问',
      defaultTarget: { runtime: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' },
      permissionMode: 'accept-edits',
      activeSessionId: 'sess-po',
      archivedSessionIds: [],
      createdAt: '2026-12-06T00:00:00Z',
      updatedAt: '2026-12-06T00:00:00Z',
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.updateSession.mockRejectedValueOnce(new Error('HTTP 500'));

    render(<TeamEmployeesTab agentDir="/Users/boss/.agenteam/projects/AgenTeam" />);
    expect(await screen.findByText('提供商覆写智能体')).toBeInTheDocument();

    // 1. Long roleTitle has truncate + title tooltip
    const roleChip = screen.getByText('超长自定义首席系统架构与跨平台基础设施顾问');
    expect(roleChip).toHaveClass('truncate');
    expect(roleChip).toHaveAttribute('title', '超长自定义首席系统架构与跨平台基础设施顾问');

    // 2. Provider-only override displays provider name ("Anthropic"), not "跟随团队默认"
    const pill = document.querySelector('[data-employee-row-model-trigger="emp-provider-only"]');
    expect(pill).toHaveTextContent('Anthropic');

    // 3. Antigravity permission enum 'accept-edits' renders localized Chinese label, not raw enum
    expect(screen.queryByText('accept-edits')).not.toBeInTheDocument();
    expect(screen.getByText(String(i18n.t('settings:agentSettings.permission.auto')))).toBeInTheDocument();

    // 4. Session PATCH failure surfaces warning toast instead of silently showing success
    fireEvent.click(pill!);
    fireEvent.click(await screen.findByRole('button', { name: 'Antigravity' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Gemini 4 Neon' }));
    const highBtn = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>('button[data-effort="high"]');
      expect(btn).not.toBeNull();
      return btn!;
    });
    fireEvent.click(highBtn);

    await waitFor(() => expect(mocks.toastWarning).toHaveBeenCalledWith('智能体已保存，但主会话同步失败，请稍后重试'));
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('displays actual active session models across all 4 runtimes instead of falling back to team default', async () => {
    mocks.teamAgentConfig = {
      id: 'team-agent-1',
      name: 'AgenTeam',
      workspacePath: '/Users/boss/.agenteam/projects/AgenTeam',
      runtime: 'antigravity',
      runtimeConfig: {
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
      },
    };
    mocks.listEmployees.mockResolvedValue([
      {
        id: 'emp-agy',
        teamAgentId: 'team-agent-1',
        name: 'Gemini 员工',
        activeSessionId: 'sess-agy',
        archivedSessionIds: [],
        createdAt: '2026-12-06T00:00:00Z',
        updatedAt: '2026-12-06T00:00:00Z',
      },
      {
        id: 'emp-ds',
        teamAgentId: 'team-agent-1',
        name: 'DeepSeek 员工',
        activeSessionId: 'sess-ds',
        archivedSessionIds: [],
        createdAt: '2026-12-06T00:00:00Z',
        updatedAt: '2026-12-06T00:00:00Z',
      },
      {
        id: 'emp-cc',
        teamAgentId: 'team-agent-1',
        name: 'Claude Code 员工',
        activeSessionId: 'sess-cc',
        archivedSessionIds: [],
        createdAt: '2026-12-06T00:00:00Z',
        updatedAt: '2026-12-06T00:00:00Z',
      },
      {
        id: 'emp-codex',
        teamAgentId: 'team-agent-1',
        name: 'Codex 员工',
        activeSessionId: 'sess-codex',
        archivedSessionIds: [],
        createdAt: '2026-12-06T00:00:00Z',
        updatedAt: '2026-12-06T00:00:00Z',
      },
      {
        id: 'emp-default',
        teamAgentId: 'team-agent-1',
        name: '默认配置员工',
        activeSessionId: 'sess-default',
        archivedSessionIds: [],
        createdAt: '2026-12-06T00:00:00Z',
        updatedAt: '2026-12-06T00:00:00Z',
      },
    ]);
    mocks.getSessions.mockResolvedValue([
      {
        id: 'sess-agy',
        agentDir: '/Users/boss/.agenteam/projects/AgenTeam',
        title: 'Gemini 员工',
        runtime: 'antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'medium',
        createdAt: '2026-12-06T00:00:00Z',
        lastActiveAt: '2026-12-06T00:00:00Z',
      },
      {
        id: 'sess-ds',
        agentDir: '/Users/boss/.agenteam/projects/AgenTeam',
        title: 'DeepSeek 员工',
        runtime: 'builtin',
        providerId: 'deepseek',
        model: 'deepseek-flash',
        reasoningEffort: 'high',
        createdAt: '2026-12-06T00:00:00Z',
        lastActiveAt: '2026-12-06T00:00:00Z',
      },
      {
        id: 'sess-cc',
        agentDir: '/Users/boss/.agenteam/projects/AgenTeam',
        title: 'Claude Code 员工',
        runtime: 'claude-code',
        model: 'claude-sonnet-4-5',
        createdAt: '2026-12-06T00:00:00Z',
        lastActiveAt: '2026-12-06T00:00:00Z',
      },
      {
        id: 'sess-codex',
        agentDir: '/Users/boss/.agenteam/projects/AgenTeam',
        title: 'Codex 员工',
        runtime: 'codex',
        model: 'gpt-5.3-codex',
        reasoningEffort: 'low',
        createdAt: '2026-12-06T00:00:00Z',
        lastActiveAt: '2026-12-06T00:00:00Z',
      },
      {
        id: 'sess-default',
        agentDir: '/Users/boss/.agenteam/projects/AgenTeam',
        title: '默认配置员工',
        runtime: 'builtin',
        createdAt: '2026-12-06T00:00:00Z',
        lastActiveAt: '2026-12-06T00:00:00Z',
      },
    ]);

    render(<TeamEmployeesTab agentDir="/Users/boss/.agenteam/projects/AgenTeam" />);
    expect(await screen.findByText('Gemini 员工')).toBeInTheDocument();

    const agyPill = document.querySelector('[data-employee-row-model-trigger="emp-agy"]');
    expect(agyPill).toHaveTextContent('Gemini 4 Neon · Medium');
    expect(agyPill).not.toHaveTextContent('沿用');

    const dsPill = document.querySelector('[data-employee-row-model-trigger="emp-ds"]');
    expect(dsPill).toHaveTextContent('DeepSeek V4.1 Flash 1214 · High');
    expect(dsPill).not.toHaveTextContent('Gemini 4 Neon');

    const ccPill = document.querySelector('[data-employee-row-model-trigger="emp-cc"]');
    expect(ccPill).toHaveTextContent('Claude Sonnet 4.5');
    expect(ccPill).not.toHaveTextContent('Gemini 4 Neon');

    const codexPill = document.querySelector('[data-employee-row-model-trigger="emp-codex"]');
    expect(codexPill).toHaveTextContent('GPT-5.3-Codex · Low');

    const defaultPill = document.querySelector('[data-employee-row-model-trigger="emp-default"]');
    expect(defaultPill).toHaveTextContent('Gemini 4 Neon · High');
  });

  it('hydrates edit form & inline picker from active session and syncs bidirectional updates without stale fallback', async () => {
    mocks.teamAgentConfig = {
      id: 'team-agent-1',
      name: 'AgenTeam',
      workspacePath: '/Users/boss/.agenteam/projects/AgenTeam',
      runtime: 'antigravity',
      runtimeConfig: {
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
      },
    };
    mocks.listEmployees.mockResolvedValue([
      {
        id: 'emp-ds-only-session',
        teamAgentId: 'team-agent-1',
        name: 'DeepSeek 会话员工',
        activeSessionId: 'sess-ds-live',
        archivedSessionIds: [],
        createdAt: '2026-12-06T00:00:00Z',
        updatedAt: '2026-12-06T00:00:00Z',
      },
    ]);
    mocks.getSessions.mockResolvedValue([
      {
        id: 'sess-ds-live',
        agentDir: '/Users/boss/.agenteam/projects/AgenTeam',
        title: 'DeepSeek 会话员工',
        runtime: 'builtin',
        providerId: 'deepseek',
        model: 'deepseek-flash',
        reasoningEffort: 'medium',
        createdAt: '2026-12-06T00:00:00Z',
        lastActiveAt: '2026-12-06T00:00:00Z',
      },
    ]);
    mocks.updateEmployee.mockImplementation(async (id, patch) => ({
      id,
      teamAgentId: 'team-agent-1',
      name: 'DeepSeek 会话员工',
      defaultTarget: patch.defaultTarget ?? undefined,
      activeSessionId: 'sess-ds-live',
      archivedSessionIds: [],
      createdAt: '2026-12-06T00:00:00Z',
      updatedAt: '2026-12-06T00:01:00Z',
    }));
    mocks.updateSession.mockImplementation(async (sessionId: string, patch: Record<string, unknown>) => ({
      id: sessionId,
      agentDir: '/Users/boss/.agenteam/projects/AgenTeam',
      title: 'DeepSeek 会话员工',
      runtime: (patch.runtime as string | undefined) ?? 'builtin',
      providerId: (patch.providerId as string | undefined) ?? undefined,
      model: (patch.model as string | undefined) ?? undefined,
      reasoningEffort: (patch.reasoningEffort as string | undefined) ?? undefined,
      createdAt: '2026-12-06T00:00:00Z',
      lastActiveAt: '2026-12-06T00:01:00Z',
    }));

    render(<TeamEmployeesTab agentDir="/Users/boss/.agenteam/projects/AgenTeam" />);
    expect(await screen.findByText('DeepSeek 会话员工')).toBeInTheDocument();

    // 1. Edit form hydrates actual session model instead of "跟随团队默认"
    fireEvent.click(screen.getByRole('button', { name: '编辑 DeepSeek 会话员工' }));
    const formTrigger = document.querySelector('[data-employee-model-trigger]');
    expect(formTrigger).toHaveTextContent('DeepSeek V4.1 Flash 1214');
    expect(formTrigger).toHaveTextContent('Medium');
    fireEvent.click(screen.getAllByRole('button', { name: '取消' })[0]!);

    // 2. Inline picker hydrates actual model and updating effort syncs both employee & activeSession
    const rowPill = document.querySelector('[data-employee-row-model-trigger="emp-ds-only-session"]');
    expect(rowPill).toHaveTextContent('DeepSeek V4.1 Flash 1214 · Medium');
    fireEvent.click(rowPill!);
    fireEvent.click(await screen.findByRole('button', { name: 'High' }));

    await waitFor(() => expect(mocks.updateEmployee).toHaveBeenCalledWith('emp-ds-only-session', {
      defaultTarget: expect.objectContaining({
        runtime: 'builtin',
        providerId: 'deepseek',
        model: 'deepseek-flash',
        reasoningEffort: 'high',
      }),
    }));
    await waitFor(() => expect(mocks.updateSession).toHaveBeenCalledWith('sess-ds-live', expect.objectContaining({
      runtime: 'builtin',
      providerId: 'deepseek',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
    })));
    await waitFor(() => expect(rowPill).toHaveTextContent('DeepSeek V4.1 Flash 1214 · High'));

    // 3. External SESSION_CONFIG_CHANGED (from Chat bottom picker) immediately refreshes roster display
    window.dispatchEvent(
      new CustomEvent(CUSTOM_EVENTS.SESSION_CONFIG_CHANGED, {
        detail: {
          sessionId: 'sess-ds-live',
          source: 'chat-tab',
          metadata: {
            id: 'sess-ds-live',
            agentDir: '/Users/boss/.agenteam/projects/AgenTeam',
            title: 'DeepSeek 会话员工',
            runtime: 'antigravity',
            model: 'gemini-4-neon',
            reasoningEffort: 'low',
            createdAt: '2026-12-06T00:00:00Z',
            lastActiveAt: '2026-12-06T00:02:00Z',
          },
        },
      }),
    );
    await waitFor(() => expect(rowPill).toHaveTextContent('Gemini 4 Neon · Low'));
  });

  it('does not flash duplicate-name alert while creating a new employee when roster refreshes mid-flight, and restores validation on failure', async () => {
    let resolvePin!: () => void;
    const pinPromise = new Promise<void>((resolve) => {
      resolvePin = resolve;
    });
    const newlyCreatedEmployee = {
      id: 'emp-new-race',
      teamAgentId: 'team-agent-1',
      name: '架构师小王',
      roleTitle: '负责人',
      activeSessionId: 'sess-new-race',
      archivedSessionIds: [],
      createdAt: '2026-12-15T00:00:00Z',
      updatedAt: '2026-12-15T00:00:00Z',
    };
    mocks.createSession.mockResolvedValueOnce({
      id: 'sess-new-race',
      agentDir: '/Users/boss/.agenteam/projects/AgenTeam',
      title: '架构师小王',
      createdAt: '2026-12-15T00:00:00Z',
      lastActiveAt: '2026-12-15T00:00:00Z',
    });
    mocks.createEmployee.mockImplementationOnce(async () => {
      // Pause post-create leader pin while an external refresh reloads employees containing the newly created member.
      mocks.updateSession.mockImplementationOnce(() => pinPromise);
      return newlyCreatedEmployee;
    });
    mocks.listEmployees.mockResolvedValueOnce(INITIAL_EMPLOYEES).mockResolvedValue([
      ...INITIAL_EMPLOYEES,
      newlyCreatedEmployee,
    ]);

    render(<TeamEmployeesTab agentDir="/Users/boss/.agenteam/projects/AgenTeam" />);
    await screen.findByText('员工一号');

    fireEvent.click(screen.getByRole('button', { name: '新建智能体' }));
    const nameInput = screen.getByLabelText('智能体名称');
    fireEvent.change(nameInput, { target: { value: '架构师小王' } });
    fireEvent.click(screen.getByLabelText('设为团队负责人'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(mocks.createEmployee).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.updateSession).toHaveBeenCalledWith('sess-new-race', { pinned: true }));

    // Trigger external roster reload while create is still in flight (saving === true).
    window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.SESSION_TITLE_CHANGED, { detail: { sessionId: 'sess-new-race' } }));
    await waitFor(() => expect(mocks.listEmployees.mock.calls.length).toBeGreaterThanOrEqual(2));

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(nameInput).not.toHaveAttribute('aria-invalid', 'true');

    resolvePin();
    await waitFor(() => expect(screen.queryByLabelText('智能体名称')).not.toBeInTheDocument());
  });

  it('keeps legacy project.id and missing-team employees visible while hiding explicit dead teams', async () => {
    const base = {
      createdAt: '2026-12-06T00:00:00Z',
      updatedAt: '2026-12-06T00:00:00Z',
    };
    const session = (id: string) => ({
      id,
      agentDir: '/Users/boss/.agenteam/projects/AgenTeam',
      title: id,
      createdAt: '2026-12-06T00:00:00Z',
      lastActiveAt: '2026-12-06T00:00:00Z',
    });
    mocks.listEmployees.mockResolvedValue([
      { ...base, id: 'emp-old-id', teamAgentId: 'proj-1', name: '旧ID员工', activeSessionId: 'sess-old-id', archivedSessionIds: [] },
      { ...base, id: 'emp-dead', teamAgentId: 'dead-team', name: '死团队员工', activeSessionId: 'sess-dead', archivedSessionIds: [] },
      { ...base, id: 'emp-missing', name: '缺字段旧员工', activeSessionId: 'sess-missing', archivedSessionIds: ['sess-missing-arch'] },
      { ...base, id: 'emp-empty', teamAgentId: '', name: '空字段旧员工', activeSessionId: 'sess-empty', archivedSessionIds: [] },
    ]);
    mocks.getSessions.mockResolvedValue([
      session('sess-old-id'),
      session('sess-dead'),
      session('sess-missing'),
      session('sess-missing-arch'),
      session('sess-empty'),
    ]);

    render(<TeamEmployeesTab agentDir="/Users/boss/.agenteam/projects/AgenTeam" />);

    expect(await screen.findByText('旧ID员工')).toBeInTheDocument();
    expect(screen.getByText('缺字段旧员工')).toBeInTheDocument();
    expect(screen.getByText('空字段旧员工')).toBeInTheDocument();
    expect(screen.queryByText('死团队员工')).not.toBeInTheDocument();
    expect(mocks.listEmployees).toHaveBeenCalledWith();
  });
});
