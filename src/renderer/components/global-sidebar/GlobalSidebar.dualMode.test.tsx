import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetEmployeeStoreForTest } from '@/config/services/employeeService';
import {
  __resetShowAutomationSessionsForTest,
  resolveChatModeReturnTarget,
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
    mocks.taskData.sessions = [
      {
        id: 'sess-alpha-1',
        agentDir: '/work/alpha',
        title: '需求讨论',
        createdAt: '2026-12-15T01:00:00.000Z',
        lastActiveAt: '2026-12-15T02:00:00.000Z',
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

  it('restores persisted meeting mode on remount', async () => {
    window.localStorage.setItem('agenteam:sidebar-workspace-mode:v1', 'meeting');
    renderSidebar();

    await waitFor(() => {
      expect(screen.getByText('Alpha 团队')).toBeInTheDocument();
    });

    const switchBtn = document.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-switch]')!;
    const flipper = document.querySelector<HTMLElement>('[data-sidebar-mode-flipper]')!;
    expect(switchBtn).toHaveAttribute('data-workspace-mode', 'meeting');
    expect(switchBtn).toHaveAttribute('aria-label', '智能体会话');
    expect(flipper).toHaveAttribute('data-workspace-mode', 'meeting');
    const teamCard = screen.getByText('Alpha 团队').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    expect(teamCard.classList.contains('global-sidebar-team-card')).toBe(true);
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
