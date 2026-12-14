import { createRef } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMetadata } from '@/api/sessionClient';
import type { Project } from '@/config/types';
import type { SessionTag } from '@/hooks/useTaskCenterData';

const mocks = vi.hoisted(() => ({
  config: { defaultWorkspacePath: null as string | null, agents: [], teamOfficeSkin: 'office' as string | undefined },
  projects: [] as Project[],
  activity: new Map<string, string>(),
  taskData: {
    sessions: [] as SessionMetadata[],
    isSessionsLoading: false,
    error: null as string | null,
    sessionTagsMap: new Map<string, SessionTag[]>(),
    workspaceSessionStates: new Map<string, { isLoading: boolean; error: string | null }>(),
    deleteProtectedSessionIds: new Set<string>(),
    refresh: vi.fn(),
    actions: {
      deleteSession: vi.fn(async () => ({ deleted: true as const })),
      setSessionFavorite: vi.fn(async () => true),
      beginSessionMetadataMutation: vi.fn(() => 1),
      applySessionMetadata: vi.fn(() => true),
      refreshSessions: vi.fn(),
    },
  },
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: mocks.config,
    projects: mocks.projects,
    isLoading: false,
    error: null,
    addProject: vi.fn(),
    removeProject: vi.fn(),
    patchProject: vi.fn(),
    touchProject: vi.fn(),
    refreshConfig: vi.fn(),
    updateConfig: vi.fn(async () => undefined),
  }),
}));

vi.mock('@/hooks/useTaskCenterData', () => ({
  useGlobalSidebarTaskCenterData: () => mocks.taskData,
  usePassiveWorkspaceSessions: () => mocks.taskData,
}));

vi.mock('@/hooks/taskCenterStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/taskCenterStore')>();
  return {
    ...actual,
    ensureWorkspaceSessions: vi.fn(),
    registerPassiveWorkspaceSessionDemand: vi.fn(() => () => undefined),
  };
});

vi.mock('@/hooks/useSessionActivity', () => ({
  useSessionActivity: () => mocks.activity,
}));

vi.mock('@/hooks/useWorkspaceFileService', () => ({
  useWorkspaceFileService: () => ({ openPathExternal: vi.fn(async () => undefined) }),
}));

vi.mock('@/utils/browserMock', () => ({
  isBrowserDevMode: () => false,
  isTauriEnvironment: () => false,
  pickFolderForDialog: vi.fn(),
}));

vi.mock('@/utils/openExternal', () => ({
  openExternal: vi.fn(async () => undefined),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => mocks.toast,
  useToastOptional: () => mocks.toast,
}));

vi.mock('@/context/SessionDeletionContext', () => ({
  useSessionDeletion: () => vi.fn(async () => ({ deleted: true })),
}));

vi.mock('@/theme', () => ({
  useResolvedTheme: () => ({ resolvedColorScheme: 'light' }),
}));

vi.mock('@/components/TeamSoulPanel', () => ({
  default: () => null,
}));

vi.mock('@/components/HistorySearchOverlayContent', () => ({
  default: () => null,
}));

vi.mock('@/api/sessionClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/sessionClient')>();
  return {
    ...actual,
    getSessions: vi.fn(async () => mocks.taskData.sessions),
    updateSession: vi.fn(async () => null),
  };
});

vi.mock('@/api/cronTaskClient', () => ({
  getWorkspaceCronTasks: vi.fn(async () => []),
  getBackgroundSessions: vi.fn(async () => []),
}));

vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: vi.fn(() => Promise.resolve({ unlisten: () => {}, isRegistered: () => true })),
}));

vi.mock('@/utils/sessionExport', () => ({
  exportSessionAsMarkdown: vi.fn(),
}));

import GlobalSidebar from '@/components/global-sidebar/GlobalSidebar';
import SessionHistoryDropdown from '@/components/SessionHistoryDropdown';
import {
  createEmployee,
  resetEmployeeTurn,
  resetFallbackEmployeeStore,
} from '@/config/services/employeeService';
import {
  __resetShowAutomationSessionsForTest,
  GLOBAL_SIDEBAR_PREFERENCE_KEY,
} from '@/utils/globalSidebarPreference';

import TeamOffice from './TeamOffice';

const PROJECT: Project = {
  id: 'app',
  name: 'app',
  path: '/work/app',
  displayName: 'App',
  providerId: null,
  permissionMode: null,
};

function makeSession(
  id: string,
  title: string,
  extra: Partial<SessionMetadata> = {},
): SessionMetadata {
  return {
    id,
    agentDir: PROJECT.path,
    title,
    createdAt: '2026-11-18T10:00:00.000Z',
    lastActiveAt: '2026-11-18T11:00:00.000Z',
    ...extra,
  };
}

function buildSidebarProps(): ComponentProps<typeof GlobalSidebar> {
  return {
    tabs: [],
    activeTab: undefined,
    activeWorkspacePath: null,
    onNewTab: vi.fn(),
    onOpenTaskCenter: vi.fn(),
    onOpenTeamOffice: vi.fn(),
    onOpenCapabilities: vi.fn(),
    onOpenSettings: vi.fn(),
    onOpenBots: vi.fn(),
    onOpenWorkspace: vi.fn(async () => true),
    onOpenSession: vi.fn(async () => true),
    onRenameSession: vi.fn(async () => null),
    newAgentPanelOpen: false,
    onNewAgentPanelOpenChange: vi.fn(),
  };
}

function collectSidebarTitles(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('[data-global-sidebar-session-title]'))
    .map((el) => el.textContent?.trim() ?? '')
    .filter(Boolean)
    .sort();
}

function collectTeamOfficeSessionIds(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('[data-team-office-person]'))
    .map((el) => el.getAttribute('data-team-office-person')?.replace(/^session:/, '') ?? '')
    .filter(Boolean)
    .sort();
}

function setSidebarPreference(showAutomationSessions: boolean): void {
  window.localStorage.setItem(
    GLOBAL_SIDEBAR_PREFERENCE_KEY,
    JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      expandedWidth: 256,
      collapsedWorkspaceKeys: [],
      expandedTeamCardKeys: [PROJECT.path],
      showAutomationSessions,
      sessionView: 'all',
    }),
  );
  __resetShowAutomationSessionsForTest();
}

describe('GlobalSidebar and TeamOffice session visibility consistency', () => {
  const now = Date.now();
  const minutesAgo = (mins: number) => new Date(now - mins * 60_000).toISOString();

  const SESSIONS: SessionMetadata[] = [
    // Ordinary desktop session
    makeSession('s-ordinary', '普通会话', {
      origin: { kind: 'desktop', surface: 'new_chat_button' },
      lastActiveAt: minutesAgo(5),
    }),
    // Ordinary session that once had a cron task attached (NOT automation)
    makeSession('s-ordinary-with-cron', '挂过定时的普通会话', {
      origin: { kind: 'desktop', surface: 'new_chat_button' },
      cronTaskId: 'attached-cron',
      lastActiveAt: minutesAgo(10),
    }),
    // Employee active session
    makeSession('s-emp-active', '员工当前轮次', {
      origin: { kind: 'desktop', surface: 'new_chat_button' },
      lastActiveAt: minutesAgo(15),
    }),
    // Employee archived session (must be hidden in BOTH)
    makeSession('s-emp-archived', '员工归档轮次', {
      origin: { kind: 'desktop', surface: 'new_chat_button' },
      lastActiveAt: minutesAgo(20),
    }),
    // System maintenance session (must be hidden in BOTH)
    makeSession('s-maintenance', '记忆维护', {
      systemMaintenanceKind: 'memory_gardener',
      origin: { kind: 'automation', surface: 'cron' },
      lastActiveAt: minutesAgo(25),
    }),
    // Running automation task (2 runs sharing cronTaskId)
    makeSession('s-auto-running-new', '巡检任务（最新运行）', {
      origin: { kind: 'automation', surface: 'cron' },
      cronTaskId: 'cron-live',
      lastActiveAt: minutesAgo(30),
    }),
    makeSession('s-auto-running-old', '巡检任务（旧运行）', {
      origin: { kind: 'automation', surface: 'cron' },
      cronTaskId: 'cron-live',
      lastActiveAt: minutesAgo(40),
    }),
    // Finished automation task
    makeSession('s-auto-done', '已完成自动化任务', {
      origin: { kind: 'automation', surface: 'task_run' },
      cronTaskId: 'cron-done',
      lastActiveAt: minutesAgo(50),
    }),
  ];

  const TITLE_BY_ID = new Map(SESSIONS.map((s) => [s.id, s.title]));

  beforeEach(async () => {
    vi.clearAllMocks();
    window.localStorage.clear();
    __resetShowAutomationSessionsForTest();
    resetFallbackEmployeeStore();
    // Ensure viewport width is wide enough so GlobalSidebar does not force rail mode.
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 });
    window.dispatchEvent(new Event('resize'));

    const emp = await createEmployee({
      teamAgentId: PROJECT.id,
      name: '员工当前轮次',
      activeSessionId: 's-emp-archived',
    });
    await resetEmployeeTurn(emp.id, 's-emp-active');

    mocks.projects = [PROJECT];
    mocks.taskData.sessions = SESSIONS;
    mocks.taskData.sessionTagsMap = new Map<string, SessionTag[]>([
      ['s-auto-running-old', [{ type: 'cron' }]],
    ]);
  });

  it('shows the exact same session set in GlobalSidebar and TeamOffice when showAutomationSessions is false (default)', async () => {
    setSidebarPreference(false);

    const sidebarView = render(<GlobalSidebar {...buildSidebarProps()} />);
    const officeView = render(
      <TeamOffice projects={[PROJECT]} onOpenEmployee={vi.fn()} onHireEmployee={vi.fn()} />,
    );

    // Wait for employee records to load so archived session filtering applies.
    await waitFor(() => {
      expect(collectSidebarTitles(sidebarView.container)).toEqual([
        '员工当前轮次',
        '挂过定时的普通会话',
        '普通会话',
      ]);
    });

    const officeIds = collectTeamOfficeSessionIds(officeView.container);
    const officeTitles = officeIds.map((id) => TITLE_BY_ID.get(id) ?? id).sort();

    expect(officeTitles).toEqual(collectSidebarTitles(sidebarView.container));
    expect(officeIds).toEqual(['s-emp-active', 's-ordinary', 's-ordinary-with-cron']);
  });

  it('aligns TeamOffice with GlobalSidebar collapsed by cronTaskId when showAutomationSessions is true', async () => {
    setSidebarPreference(true);

    const sidebarView = render(<GlobalSidebar {...buildSidebarProps()} />);
    const officeView = render(
      <TeamOffice projects={[PROJECT]} onOpenEmployee={vi.fn()} onHireEmployee={vi.fn()} />,
    );

    // Expand sidebar pagination if more than the initial 5 rows are visible.
    await waitFor(() => {
      expect(collectSidebarTitles(sidebarView.container).length).toBeGreaterThan(0);
    });
    const loadMoreButton = sidebarView.container.querySelector('[data-global-sidebar-load-more]') as HTMLButtonElement | null;
    if (loadMoreButton) loadMoreButton.click();

    await waitFor(() => {
      expect(collectSidebarTitles(sidebarView.container)).toEqual([
        '员工当前轮次',
        '已完成自动化任务',
        '巡检任务（最新运行）',
        '巡检任务（旧运行）',
        '挂过定时的普通会话',
        '普通会话',
      ].sort());
    });

    const officeIds = collectTeamOfficeSessionIds(officeView.container);
    // Sidebar has both runs of cron-live; TeamOffice collapses cron-live to its latest run (s-auto-running-new).
    expect(officeIds).toEqual([
      's-auto-done',
      's-auto-running-new',
      's-emp-active',
      's-ordinary',
      's-ordinary-with-cron',
    ]);
  });

  it('removes an archived session from both GlobalSidebar and TeamOffice immediately after resetEmployeeTurn', async () => {
    setSidebarPreference(false);
    const emp = await createEmployee({
      teamAgentId: PROJECT.id,
      name: '普通会话',
      activeSessionId: 's-ordinary',
    });

    const sidebarView = render(<GlobalSidebar {...buildSidebarProps()} />);
    const officeView = render(
      <TeamOffice projects={[PROJECT]} onOpenEmployee={vi.fn()} onHireEmployee={vi.fn()} />,
    );

    await waitFor(() => {
      expect(collectTeamOfficeSessionIds(officeView.container)).toContain('s-ordinary');
      expect(collectSidebarTitles(sidebarView.container)).toContain('普通会话');
    });

    await resetEmployeeTurn(emp.id, 's-ordinary-next');

    await waitFor(() => {
      expect(collectTeamOfficeSessionIds(officeView.container)).not.toContain('s-ordinary');
      expect(collectSidebarTitles(sidebarView.container)).not.toContain('普通会话');
    });
  });

  it('keeps TeamOffice unaffected when GlobalSidebar switches to favorites view', async () => {
    window.localStorage.setItem(
      GLOBAL_SIDEBAR_PREFERENCE_KEY,
      JSON.stringify({
        version: 1,
        preferredMode: 'expanded',
        expandedWidth: 256,
        collapsedWorkspaceKeys: [],
        expandedTeamCardKeys: [PROJECT.path],
        showAutomationSessions: false,
        sessionView: 'favorites',
      }),
    );
    mocks.taskData.sessions = SESSIONS.map((session) =>
      session.id === 's-ordinary' ? { ...session, favorite: true } : session,
    );

    const sidebarView = render(<GlobalSidebar {...buildSidebarProps()} />);
    const officeView = render(
      <TeamOffice projects={[PROJECT]} onOpenEmployee={vi.fn()} onHireEmployee={vi.fn()} />,
    );

    await waitFor(() => {
      expect(collectSidebarTitles(sidebarView.container)).toEqual(['普通会话']);
    });

    expect(collectTeamOfficeSessionIds(officeView.container)).toEqual([
      's-emp-active',
      's-ordinary',
      's-ordinary-with-cron',
    ]);
  });

  it('syncs toggling showAutomationSessions across SessionHistoryDropdown, GlobalSidebar, and TeamOffice', async () => {
    setSidebarPreference(false);
    const triggerRef = createRef<HTMLButtonElement>();

    const sidebarView = render(<GlobalSidebar {...buildSidebarProps()} />);
    const officeView = render(
      <TeamOffice projects={[PROJECT]} onOpenEmployee={vi.fn()} onHireEmployee={vi.fn()} />,
    );
    render(
      <>
        <button ref={triggerRef}>历史</button>
        <SessionHistoryDropdown
          agentDir={PROJECT.path}
          currentSessionId={null}
          onSelectSession={vi.fn()}
          isOpen
          onClose={vi.fn()}
          triggerRef={triggerRef}
        />
      </>,
    );

    // Initially automation is hidden across all three surfaces.
    await waitFor(() => {
      expect(collectSidebarTitles(sidebarView.container)).toEqual([
        '员工当前轮次',
        '挂过定时的普通会话',
        '普通会话',
      ]);
      expect(collectTeamOfficeSessionIds(officeView.container)).toEqual([
        's-emp-active',
        's-ordinary',
        's-ordinary-with-cron',
      ]);
      expect(screen.getByRole('button', { name: '自动化运行的任务已隐藏' })).toBeInTheDocument();
    });

    // Toggle ON from SessionHistoryDropdown → GlobalSidebar and TeamOffice update immediately.
    fireEvent.click(screen.getByRole('button', { name: '自动化运行的任务已隐藏' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '自动化运行的任务已显示' })).toBeInTheDocument();
      expect(collectTeamOfficeSessionIds(officeView.container)).toEqual([
        's-auto-done',
        's-auto-running-new',
        's-emp-active',
        's-ordinary',
        's-ordinary-with-cron',
      ]);
      expect(collectSidebarTitles(sidebarView.container)).toContain('巡检任务（最新运行）');
    });

    // Toggle OFF from SessionHistoryDropdown → all three hide automation again.
    fireEvent.click(screen.getByRole('button', { name: '自动化运行的任务已显示' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '自动化运行的任务已隐藏' })).toBeInTheDocument();
      expect(collectTeamOfficeSessionIds(officeView.container)).toEqual([
        's-emp-active',
        's-ordinary',
        's-ordinary-with-cron',
      ]);
      expect(collectSidebarTitles(sidebarView.container)).not.toContain('巡检任务（最新运行）');
    });
  });

  it('updates cached showAutomationSessions across surfaces on cross-window storage events (R1)', async () => {
    setSidebarPreference(false);

    const sidebarView = render(<GlobalSidebar {...buildSidebarProps()} />);
    const officeView = render(
      <TeamOffice projects={[PROJECT]} onOpenEmployee={vi.fn()} onHireEmployee={vi.fn()} />,
    );

    await waitFor(() => {
      expect(collectTeamOfficeSessionIds(officeView.container)).not.toContain('s-auto-running-new');
    });

    // Simulate another window writing the unified preference to localStorage and firing a storage event.
    window.localStorage.setItem(
      GLOBAL_SIDEBAR_PREFERENCE_KEY,
      JSON.stringify({
        version: 1,
        preferredMode: 'expanded',
        expandedWidth: 256,
        collapsedWorkspaceKeys: [],
        expandedTeamCardKeys: [PROJECT.path],
        showAutomationSessions: true,
        sessionView: 'all',
      }),
    );
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: GLOBAL_SIDEBAR_PREFERENCE_KEY }));
    });

    await waitFor(() => {
      expect(collectTeamOfficeSessionIds(officeView.container)).toContain('s-auto-running-new');
      expect(collectSidebarTitles(sidebarView.container)).toContain('巡检任务（最新运行）');
    });
  });

  it('refreshes employee list when GlobalSidebar activeTab changes so external CLI resets take effect (R3)', async () => {
    setSidebarPreference(false);
    const props = buildSidebarProps();
    const tabA = { id: 'tab-a', view: 'launcher' as const, title: 'A', agentDir: PROJECT.path };
    const tabB = { id: 'tab-b', view: 'launcher' as const, title: 'B', agentDir: PROJECT.path };

    const employeeService = await import('@/config/services/employeeService');
    const refreshSpy = vi.spyOn(employeeService, 'refreshEmployees');

    const sidebarView = render(<GlobalSidebar {...props} tabs={[tabA, tabB]} activeTab={tabA} />);
    const officeView = render(
      <TeamOffice projects={[PROJECT]} onOpenEmployee={vi.fn()} onHireEmployee={vi.fn()} />,
    );

    await waitFor(() => {
      expect(collectSidebarTitles(sidebarView.container)).toContain('普通会话');
      expect(collectTeamOfficeSessionIds(officeView.container)).toContain('s-ordinary');
    });

    const callsBeforeSwitch = refreshSpy.mock.calls.length;

    // Switch activeTab — GlobalSidebar must trigger refreshEmployees() to pick up any external CLI/Admin changes.
    sidebarView.rerender(<GlobalSidebar {...props} tabs={[tabA, tabB]} activeTab={tabB} />);

    await waitFor(() => {
      expect(refreshSpy.mock.calls.length).toBeGreaterThan(callsBeforeSwitch);
    });
    refreshSpy.mockRestore();
  });
});
