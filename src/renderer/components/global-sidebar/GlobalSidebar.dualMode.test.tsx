import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetEmployeeStoreForTest } from '@/config/services/employeeService';
import {
  __resetShowAutomationSessionsForTest,
  resolveChatModeReturnTarget,
  resolveSidebarWorkspaceModeForView,
} from '@/utils/globalSidebarPreference';
import { i18n } from '@/i18n';
import GlobalSidebar from './GlobalSidebar';

const mocks = vi.hoisted(() => ({
  config: { defaultWorkspacePath: null as string | null, agents: [] as Array<Record<string, unknown>> },
  projects: [] as Array<Record<string, unknown>>,
  activity: new Map<string, string>(),
  taskData: {
    sessions: [] as Array<Record<string, unknown>>,
    isSessionsLoading: false,
    error: null as string | null,
    sessionTagsMap: new Map(),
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
  invoke: vi.fn(async (cmd: string): Promise<unknown> => (cmd === 'cmd_list_employees' ? [] : undefined)),
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (cmd: string) => mocks.invoke(cmd),
}));

vi.mock('@/utils/managedWorkspace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/managedWorkspace')>();
  return { ...actual, resolveManagedProjectsRoot: vi.fn(async () => '/Users/me/.agenteam/projects') };
});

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
  }),
}));

vi.mock('@/hooks/useTaskCenterData', () => ({
  useGlobalSidebarTaskCenterData: () => mocks.taskData,
}));

vi.mock('@/hooks/taskCenterStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/taskCenterStore')>();
  return {
    ...actual,
    ensureWorkspaceSessions: vi.fn(),
    registerPassiveWorkspaceSessionDemand: vi.fn(() => () => undefined),
  };
});

vi.mock('@/hooks/useSessionActivity', () => ({ useSessionActivity: () => mocks.activity }));
vi.mock('@/hooks/useWorkspaceFileService', () => ({
  useWorkspaceFileService: () => ({ openPathExternal: vi.fn() }),
}));
vi.mock('@/utils/browserMock', () => ({
  isBrowserDevMode: () => false,
  isTauriEnvironment: () => false,
  pickFolderForDialog: vi.fn(),
}));
vi.mock('@/utils/openExternal', () => ({ openExternal: vi.fn() }));
vi.mock('@/components/Toast', () => ({ useToast: () => mocks.toast }));
vi.mock('@/context/SessionDeletionContext', () => ({
  useSessionDeletion: () => vi.fn(),
}));
vi.mock('@/hooks/useGlobalSidebarViewport', () => ({
  useGlobalSidebarViewport: () => ({ forcedRail: false, isOverlay: false }),
}));

function renderSidebar(overrides: Partial<ComponentProps<typeof GlobalSidebar>> = {}) {
  const props: ComponentProps<typeof GlobalSidebar> = {
    newAgentPanelOpen: false,
    onNewAgentPanelOpenChange: vi.fn(),
    tabs: [{ id: 'tab-1', view: 'launcher', title: 'Home', agentDir: null, sessionId: null } as never],
    activeTab: { id: 'tab-1', view: 'launcher', title: 'Home', agentDir: null, sessionId: null } as never,
    activeWorkspacePath: null,
    sessionNotificationBadgeCounts: new Map(),
    onNewTab: vi.fn(),
    onOpenTaskCenter: vi.fn(),
    onOpenTeamOffice: vi.fn(),
    onOpenMeeting: vi.fn(),
    onOpenKnowledge: vi.fn(),
    onOpenProjectManagement: vi.fn(),
    onOpenBots: vi.fn(),
    onOpenCapabilities: vi.fn(),
    onOpenSettings: vi.fn(),
    onNewTaskInWorkspace: vi.fn(),
    onOpenWorkspace: vi.fn(),
    onOpenSession: vi.fn(async () => true),
    onRenameSession: vi.fn(),
    ...overrides,
  };
  return render(<GlobalSidebar {...props} />);
}

describe('GlobalSidebar dual-mode switch (智能体会话 ↔ 智能体会议)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    window.localStorage.clear();
    __resetEmployeeStoreForTest();
    __resetShowAutomationSessionsForTest();
    await i18n.changeLanguage('zh-CN');

    mocks.config = { defaultWorkspacePath: null, agents: [] };
    mocks.projects = [
      { id: 'proj-alpha', agentId: 'agent-alpha', name: 'Alpha 团队', path: '/work/alpha' },
    ];
    const now = Date.now();
    mocks.taskData.sessions = [
      {
        id: 'sess-alpha-1',
        agentDir: '/work/alpha',
        title: '需求讨论',
        createdAt: new Date(now - 60 * 60 * 1000).toISOString(),
        lastActiveAt: new Date(now - 60_000).toISOString(),
      },
    ];
  });

  afterEach(() => {
    vi.useRealTimers();
    window.localStorage.clear();
  });

  it('defaults to 智能体会话 mode with double-sided button, double-sided flipper, original sidebar, and 3 fixed nav entries', async () => {
    renderSidebar();

    await waitFor(() => {
      expect(screen.getByText('Alpha 团队')).toBeInTheDocument();
    });

    const switchBtn = document.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-switch]')!;
    expect(switchBtn).toBeInTheDocument();
    expect(switchBtn).toHaveAttribute('data-workspace-mode', 'chat');
    expect(switchBtn).toHaveAttribute('aria-label', '智能体会议');
    expect(switchBtn.style.willChange).toBe('');

    const frontFace = switchBtn.querySelector<HTMLElement>('[data-global-sidebar-mode-face="front"]')!;
    const backFace = switchBtn.querySelector<HTMLElement>('[data-global-sidebar-mode-face="back"]')!;
    expect(frontFace).toHaveAttribute('aria-hidden', 'false');
    expect(frontFace).toHaveTextContent('智能体会议');
    expect(backFace).toHaveAttribute('aria-hidden', 'true');
    expect(backFace).toHaveTextContent('智能体会话');

    // Three fixed nav entries stay resident
    expect(document.querySelector('[data-global-sidebar-nav-card="tasks"]')).toBeInTheDocument();
    expect(document.querySelector('[data-global-sidebar-nav-card="knowledge"]')).toBeInTheDocument();
    expect(document.querySelector('[data-global-sidebar-nav-card="project-management"]')).toBeInTheDocument();

    // Double-sided 180deg flipper structure & face isolation
    const flipper = document.querySelector<HTMLElement>('[data-sidebar-mode-flipper]')!;
    expect(flipper).toHaveAttribute('data-workspace-mode', 'chat');
    expect(flipper.style.willChange).toBe('');

    const chatFace = document.querySelector<HTMLElement>('[data-sidebar-face="chat"]')!;
    const meetingFace = document.querySelector<HTMLElement>('[data-sidebar-face="meeting"]')!;
    expect(chatFace).toHaveAttribute('aria-hidden', 'false');
    expect(chatFace).toHaveAttribute('role', 'tree');
    expect(meetingFace).toHaveAttribute('aria-hidden', 'true');
    expect(meetingFace.hasAttribute('inert')).toBe(true);
    expect(meetingFace.children.length).toBe(0);

    const row = within(chatFace).getByText('Alpha 团队').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    expect(row.classList.contains('global-sidebar-team-card')).toBe(false);
    expect(row).toHaveAttribute('aria-expanded', 'true');
    expect(within(chatFace).getByText('需求讨论')).toBeInTheDocument();
  });

  it('flips 180deg to 智能体会议 mode on click, isolates inactive face, settles cleanly, and flips back to 智能体会话', async () => {
    vi.useFakeTimers();
    const onOpenMeeting = vi.fn();
    const onSwitchToChatMode = vi.fn();
    renderSidebar({ onOpenMeeting, onSwitchToChatMode });

    const switchBtn = document.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-switch]')!;
    const flipper = document.querySelector<HTMLElement>('[data-sidebar-mode-flipper]')!;
    const chatFace = document.querySelector<HTMLElement>('[data-sidebar-face="chat"]')!;
    const meetingFace = document.querySelector<HTMLElement>('[data-sidebar-face="meeting"]')!;

    fireEvent.click(switchBtn);

    expect(switchBtn).toHaveAttribute('data-workspace-mode', 'meeting');
    expect(switchBtn).toHaveAttribute('aria-label', '智能体会话');
    expect(switchBtn.classList.contains('is-flipping')).toBe(true);
    expect(flipper).toHaveAttribute('data-workspace-mode', 'meeting');
    expect(onOpenMeeting).toHaveBeenCalledTimes(1);

    // During flip: meeting face is active, chat face is isolated (aria-hidden + inert)
    expect(meetingFace).toHaveAttribute('aria-hidden', 'false');
    expect(meetingFace).toHaveAttribute('role', 'tree');
    expect(meetingFace.classList.contains('is-entering')).toBe(true);
    expect(chatFace).toHaveAttribute('aria-hidden', 'true');
    expect(chatFace.hasAttribute('inert')).toBe(true);

    // Three fixed nav entries remain resident
    expect(document.querySelector('[data-global-sidebar-nav-card="tasks"]')).toBeInTheDocument();
    expect(document.querySelector('[data-global-sidebar-nav-card="knowledge"]')).toBeInTheDocument();
    expect(document.querySelector('[data-global-sidebar-nav-card="project-management"]')).toBeInTheDocument();

    // After flip settles, inactive face unmounts its inner tree cleanly
    act(() => {
      vi.advanceTimersByTime(650);
    });
    expect(switchBtn.classList.contains('is-flipping')).toBe(false);
    expect(chatFace.children.length).toBe(0);

    const teamCard = within(meetingFace).getByText('Alpha 团队').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    expect(teamCard.classList.contains('global-sidebar-team-card')).toBe(true);
    expect(teamCard.querySelector('[data-global-sidebar-team-add-member]')).toBeInTheDocument();
    expect(window.localStorage.getItem('agenteam:sidebar-workspace-mode:v1')).toBe('meeting');

    // Click again to flip back to 智能体会话 mode
    fireEvent.click(switchBtn);
    expect(switchBtn).toHaveAttribute('data-workspace-mode', 'chat');
    expect(switchBtn).toHaveAttribute('aria-label', '智能体会议');
    expect(flipper).toHaveAttribute('data-workspace-mode', 'chat');
    expect(onSwitchToChatMode).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem('agenteam:sidebar-workspace-mode:v1')).toBe('chat');
  });

  it('keeps both faces inside a decorative layer during rapid reversals', () => {
    const onSwitchToChatMode = vi.fn();
    renderSidebar({ onSwitchToChatMode });
    const button = document.querySelector('[data-global-sidebar-mode-switch]')!;
    expect(button.querySelectorAll(':scope > .global-sidebar-mode-btn-inner > [data-global-sidebar-mode-face]')).toHaveLength(2);
    for (let i = 0; i < 20; i++) {
      fireEvent.click(button);
      expect(button).toHaveAttribute('data-workspace-mode', i % 2 ? 'chat' : 'meeting');
    }
    expect(onSwitchToChatMode).toHaveBeenCalledTimes(10);
  });

  it('rotates only the non-interactive layer and keeps press feedback flat', () => {
    const sidebarCss = readFileSync(resolve(import.meta.dirname, '../../index.css'), 'utf8');
    const rule = (selector: string) => sidebarCss.split(selector + ' {')[1]?.split('}')[0];
    expect(rule('.global-sidebar-mode-btn')).not.toMatch(/transform|preserve-3d/);
    const meeting = ".global-sidebar-mode-btn[data-workspace-mode='meeting']";
    expect(rule(meeting)).toBeUndefined();
    expect(rule(meeting + ' .global-sidebar-mode-btn-inner')).toContain('rotateX(180deg)');
    for (const layer of ['inner', 'face']) {
      expect(rule('.global-sidebar-mode-btn-' + layer)).toContain('pointer-events: none');
    }
    expect(rule('.global-sidebar-mode-btn:active:not(:disabled) .global-sidebar-mode-btn-face')).not.toContain('filter');
  });

  it('aligns with active launcher tab on startup even when localStorage has stale meeting mode', async () => {
    window.localStorage.setItem('agenteam:sidebar-workspace-mode:v1', 'meeting');
    renderSidebar();

    await waitFor(() => {
      expect(screen.getByText('Alpha 团队')).toBeInTheDocument();
    });

    const switchBtn = document.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-switch]')!;
    const flipper = document.querySelector<HTMLElement>('[data-sidebar-mode-flipper]')!;
    expect(switchBtn).toHaveAttribute('data-workspace-mode', 'chat');
    expect(switchBtn).toHaveAttribute('aria-label', '智能体会议');
    expect(switchBtn).not.toHaveAttribute('aria-current');
    expect(flipper).toHaveAttribute('data-workspace-mode', 'chat');
    expect(window.localStorage.getItem('agenteam:sidebar-workspace-mode:v1')).toBe('chat');
  });

  it('starts in meeting mode when the active tab is already meeting regardless of localStorage', async () => {
    window.localStorage.setItem('agenteam:sidebar-workspace-mode:v1', 'chat');
    const meetingTab = { id: 'tab-meet', view: 'meeting', title: '智能体会议', agentDir: null, sessionId: null } as never;
    renderSidebar({ tabs: [meetingTab], activeTab: meetingTab });

    await waitFor(() => {
      expect(screen.getByText('Alpha 团队')).toBeInTheDocument();
    });

    const switchBtn = document.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-switch]')!;
    const flipper = document.querySelector<HTMLElement>('[data-sidebar-mode-flipper]')!;
    expect(switchBtn).toHaveAttribute('data-workspace-mode', 'meeting');
    expect(switchBtn).toHaveAttribute('aria-label', '智能体会话');
    expect(switchBtn).toHaveAttribute('aria-current', 'page');
    expect(flipper).toHaveAttribute('data-workspace-mode', 'meeting');
    const teamCard = screen.getByText('Alpha 团队').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    expect(teamCard.classList.contains('global-sidebar-team-card')).toBe(true);
    expect(window.localStorage.getItem('agenteam:sidebar-workspace-mode:v1')).toBe('meeting');
  });

  it('syncs the top mode button and sidebar list across tab switches in both expanded and rail modes', () => {
    const chatTab = { id: 'tab-chat', view: 'chat', title: 'Chat', agentDir: '/work/alpha', sessionId: 'sess-alpha-1' } as never;
    const meetingTab = { id: 'tab-meet', view: 'meeting', title: '智能体会议', agentDir: null, sessionId: null } as never;
    const taskCenterTab = { id: 'tab-tc', view: 'taskcenter', title: '自动化任务', agentDir: null, sessionId: null } as never;
    const pmTab = { id: 'tab-pm', view: 'projectmanagement', title: '项目管理', agentDir: null, sessionId: null } as never;
    const allTabs = [chatTab, meetingTab, taskCenterTab, pmTab];

    const baseProps: ComponentProps<typeof GlobalSidebar> = {
      newAgentPanelOpen: false,
      onNewAgentPanelOpenChange: vi.fn(),
      tabs: allTabs,
      activeTab: chatTab,
      activeWorkspacePath: '/work/alpha',
      sessionNotificationBadgeCounts: new Map(),
      onNewTab: vi.fn(),
      onOpenTaskCenter: vi.fn(),
      onOpenTeamOffice: vi.fn(),
      onOpenMeeting: vi.fn(),
      onSwitchToChatMode: vi.fn(),
      onOpenKnowledge: vi.fn(),
      onOpenProjectManagement: vi.fn(),
      onOpenBots: vi.fn(),
      onOpenCapabilities: vi.fn(),
      onOpenSettings: vi.fn(),
      onNewTaskInWorkspace: vi.fn(),
      onOpenWorkspace: vi.fn(),
      onOpenSession: vi.fn(async () => true),
      onRenameSession: vi.fn(),
    };

    const { rerender } = render(<GlobalSidebar {...baseProps} />);
    const getSwitchBtn = () => document.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-switch]')!;
    const getFlipper = () => document.querySelector<HTMLElement>('[data-sidebar-mode-flipper]')!;

    expect(getSwitchBtn()).toHaveAttribute('data-workspace-mode', 'chat');
    expect(getSwitchBtn()).toHaveAttribute('aria-label', '智能体会议');
    expect(getSwitchBtn()).not.toHaveAttribute('aria-current');

    // Switch tab bar to meeting -> flips to meeting mode immediately
    rerender(<GlobalSidebar {...baseProps} activeTab={meetingTab} />);
    expect(getSwitchBtn()).toHaveAttribute('data-workspace-mode', 'meeting');
    expect(getSwitchBtn()).toHaveAttribute('aria-label', '智能体会话');
    expect(getSwitchBtn()).toHaveAttribute('aria-current', 'page');
    expect(getFlipper()).toHaveAttribute('data-workspace-mode', 'meeting');

    // Switch tab bar to taskcenter -> flips back to chat mode, tasks card highlighted
    rerender(<GlobalSidebar {...baseProps} activeTab={taskCenterTab} />);
    expect(getSwitchBtn()).toHaveAttribute('data-workspace-mode', 'chat');
    expect(getSwitchBtn()).toHaveAttribute('aria-label', '智能体会议');
    expect(getSwitchBtn()).not.toHaveAttribute('aria-current');
    expect(getFlipper()).toHaveAttribute('data-workspace-mode', 'chat');
    expect(document.querySelector('[data-global-sidebar-nav-card="tasks"]')).toHaveAttribute('aria-current', 'page');

    // Switch tab bar to projectmanagement -> stays chat mode, pm card highlighted
    rerender(<GlobalSidebar {...baseProps} activeTab={pmTab} />);
    expect(getSwitchBtn()).toHaveAttribute('data-workspace-mode', 'chat');
    expect(document.querySelector('[data-global-sidebar-nav-card="project-management"]')).toHaveAttribute('aria-current', 'page');

    // Collapse to rail mode and switch to meeting -> rail button syncs to 智能体会话 + active
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    rerender(<GlobalSidebar {...baseProps} activeTab={meetingTab} />);
    const primaryNav = document.querySelector<HTMLElement>('[data-global-sidebar-primary-nav]')!;
    expect(within(primaryNav).getAllByRole('button')[0]).toHaveAttribute('aria-label', '智能体会话');
    expect(within(primaryNav).getAllByRole('button')[0]).toHaveAttribute('aria-current', 'page');

    // Switch back to chat in rail mode -> rail button syncs to 智能体会议 + inactive
    rerender(<GlobalSidebar {...baseProps} activeTab={chatTab} />);
    expect(within(primaryNav).getAllByRole('button')[0]).toHaveAttribute('aria-label', '智能体会议');
    expect(within(primaryNav).getAllByRole('button')[0]).not.toHaveAttribute('aria-current');
  });

  it('reconciles persisted fallback once activeTab arrives after an initially undefined mount', () => {
    window.localStorage.setItem('agenteam:sidebar-workspace-mode:v1', 'meeting');
    const launcherTab = { id: 'tab-1', view: 'launcher', title: 'Home', agentDir: null, sessionId: null } as never;
    const baseProps: ComponentProps<typeof GlobalSidebar> = {
      newAgentPanelOpen: false,
      onNewAgentPanelOpenChange: vi.fn(),
      tabs: [],
      activeTab: undefined,
      activeWorkspacePath: null,
      sessionNotificationBadgeCounts: new Map(),
      onNewTab: vi.fn(),
      onOpenTaskCenter: vi.fn(),
      onOpenTeamOffice: vi.fn(),
      onOpenMeeting: vi.fn(),
      onOpenKnowledge: vi.fn(),
      onOpenProjectManagement: vi.fn(),
      onOpenBots: vi.fn(),
      onOpenCapabilities: vi.fn(),
      onOpenSettings: vi.fn(),
      onNewTaskInWorkspace: vi.fn(),
      onOpenWorkspace: vi.fn(),
      onOpenSession: vi.fn(async () => true),
      onRenameSession: vi.fn(),
    };
    const { rerender } = render(<GlobalSidebar {...baseProps} />);
    const switchBtn = document.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-switch]')!;
    expect(switchBtn).toHaveAttribute('data-workspace-mode', 'meeting');

    rerender(<GlobalSidebar {...baseProps} tabs={[launcherTab]} activeTab={launcherTab} />);
    expect(switchBtn).toHaveAttribute('data-workspace-mode', 'chat');
    expect(switchBtn).toHaveAttribute('aria-label', '智能体会议');
    expect(window.localStorage.getItem('agenteam:sidebar-workspace-mode:v1')).toBe('chat');
  });

  it('rolls back optimistic meeting flip when onOpenMeeting resolves false', async () => {
    let resolveOpen!: (ok: boolean) => void;
    const onOpenMeeting = vi.fn(
      () => new Promise<boolean>((resolve) => {
        resolveOpen = resolve;
      }),
    );
    renderSidebar({ onOpenMeeting });

    const switchBtn = document.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-switch]')!;
    fireEvent.click(switchBtn);
    expect(switchBtn).toHaveAttribute('data-workspace-mode', 'meeting');

    await act(async () => {
      resolveOpen(false);
      await Promise.resolve();
    });

    expect(switchBtn).toHaveAttribute('data-workspace-mode', 'chat');
    expect(switchBtn).toHaveAttribute('aria-label', '智能体会议');
    expect(window.localStorage.getItem('agenteam:sidebar-workspace-mode:v1')).toBe('chat');
  });
});

describe('resolveSidebarWorkspaceModeForView', () => {
  it('maps meeting view to meeting mode and all other views to chat mode', () => {
    expect(resolveSidebarWorkspaceModeForView('meeting')).toBe('meeting');
    expect(resolveSidebarWorkspaceModeForView('chat')).toBe('chat');
    expect(resolveSidebarWorkspaceModeForView('launcher')).toBe('chat');
    expect(resolveSidebarWorkspaceModeForView('taskcenter')).toBe('chat');
    expect(resolveSidebarWorkspaceModeForView('projectmanagement')).toBe('chat');
    expect(resolveSidebarWorkspaceModeForView(undefined)).toBe('chat');
    expect(resolveSidebarWorkspaceModeForView(null)).toBe('chat');
  });
});

describe('resolveChatModeReturnTarget (never trapped on meeting page)', () => {
  it('returns noop when active tab is not meeting', () => {
    expect(
      resolveChatModeReturnTarget(
        [
          { id: 't1', view: 'chat' },
          { id: 't2', view: 'meeting' },
        ],
        't1',
      ),
    ).toEqual({ kind: 'noop' });
  });

  it('focuses an existing chat tab when leaving meeting view', () => {
    expect(
      resolveChatModeReturnTarget(
        [
          { id: 't-launch', view: 'launcher' },
          { id: 't-chat', view: 'chat' },
          { id: 't-meet', view: 'meeting' },
        ],
        't-meet',
      ),
    ).toEqual({ kind: 'focus', tabId: 't-chat' });
  });

  it('focuses launcher tab when no chat tab exists', () => {
    expect(
      resolveChatModeReturnTarget(
        [
          { id: 't-tc', view: 'taskcenter' },
          { id: 't-launch', view: 'launcher' },
          { id: 't-meet', view: 'meeting' },
        ],
        't-meet',
      ),
    ).toEqual({ kind: 'focus', tabId: 't-launch' });
  });

  it('focuses another non-meeting tab when neither chat nor launcher exists', () => {
    expect(
      resolveChatModeReturnTarget(
        [
          { id: 't-pm', view: 'projectmanagement' },
          { id: 't-meet', view: 'meeting' },
        ],
        't-meet',
      ),
    ).toEqual({ kind: 'focus', tabId: 't-pm' });
  });

  it('opens a new launcher tab when every open tab is a meeting tab', () => {
    expect(
      resolveChatModeReturnTarget([{ id: 't-meet', view: 'meeting' }], 't-meet'),
    ).toEqual({ kind: 'open-launcher' });
  });
});
