import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, fireEvent, render, waitFor, within } from '@testing-library/react';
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

function workspaceListScope() {
  return within(document.querySelector<HTMLElement>('[data-global-sidebar-workspace-list]')!);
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

  it('defaults to 会话 mode with lightweight segmented switch, double-sided flipper, and 4 A3 nav entries', async () => {
    renderSidebar();

    await waitFor(() => {
      expect(workspaceListScope().getByText('Alpha 团队')).toBeInTheDocument();
    });

    const modeSwitch = document.querySelector<HTMLElement>('[data-global-sidebar-mode-switch]')!;
    expect(modeSwitch).toBeInTheDocument();
    expect(modeSwitch).toHaveAttribute('role', 'tablist');
    expect(modeSwitch).toHaveAttribute('data-workspace-mode', 'chat');

    const chatTab = modeSwitch.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-tab="chat"]')!;
    const meetingTab = modeSwitch.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-tab="meeting"]')!;
    expect(chatTab).toHaveAttribute('aria-selected', 'true');
    expect(chatTab).toHaveTextContent('会话');
    expect(meetingTab).toHaveAttribute('aria-selected', 'false');
    expect(meetingTab).toHaveTextContent('会议');

    // A3 four directory entries stay resident in fixed order
    const navCards = Array.from(document.querySelectorAll<HTMLElement>('[data-global-sidebar-nav-card]')).map(
      (el) => el.getAttribute('data-global-sidebar-nav-card'),
    );
    expect(navCards).toEqual(['create-session', 'project-management', 'tasks', 'knowledge']);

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

  it('flips 180deg to 会议 mode on tab click, isolates inactive face, settles cleanly, and flips back to 会话 without replaying on ordinary nav clicks', async () => {
    vi.useFakeTimers();
    const onOpenMeeting = vi.fn();
    const onSwitchToChatMode = vi.fn();
    const onOpenProjectManagement = vi.fn();
    renderSidebar({ onOpenMeeting, onSwitchToChatMode, onOpenProjectManagement });

    const modeSwitch = document.querySelector<HTMLElement>('[data-global-sidebar-mode-switch]')!;
    const chatTab = modeSwitch.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-tab="chat"]')!;
    const meetingTab = modeSwitch.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-tab="meeting"]')!;
    const flipper = document.querySelector<HTMLElement>('[data-sidebar-mode-flipper]')!;
    const chatFace = document.querySelector<HTMLElement>('[data-sidebar-face="chat"]')!;
    const meetingFace = document.querySelector<HTMLElement>('[data-sidebar-face="meeting"]')!;

    // Clicking an ordinary nav row or the already-active chat tab must NOT replay enter animation
    fireEvent.click(document.querySelector('[data-global-sidebar-nav-card="project-management"]')!);
    expect(onOpenProjectManagement).toHaveBeenCalledTimes(1);
    expect(modeSwitch.classList.contains('is-flipping')).toBe(false);
    expect(chatFace.classList.contains('is-entering')).toBe(false);

    fireEvent.click(chatTab);
    expect(modeSwitch.classList.contains('is-flipping')).toBe(false);
    expect(chatFace.classList.contains('is-entering')).toBe(false);

    // Switching to meeting triggers the 180deg flipper + stagger enter animation
    fireEvent.click(meetingTab);

    expect(modeSwitch).toHaveAttribute('data-workspace-mode', 'meeting');
    expect(meetingTab).toHaveAttribute('aria-selected', 'true');
    expect(chatTab).toHaveAttribute('aria-selected', 'false');
    expect(modeSwitch.classList.contains('is-flipping')).toBe(true);
    expect(flipper).toHaveAttribute('data-workspace-mode', 'meeting');
    expect(onOpenMeeting).toHaveBeenCalledTimes(1);

    // During flip: meeting face is active, chat face is isolated (aria-hidden + inert)
    expect(meetingFace).toHaveAttribute('aria-hidden', 'false');
    expect(meetingFace).toHaveAttribute('role', 'tree');
    expect(meetingFace.classList.contains('is-entering')).toBe(true);
    expect(chatFace).toHaveAttribute('aria-hidden', 'true');
    expect(chatFace.hasAttribute('inert')).toBe(true);

    // Four A3 nav entries remain resident
    expect(document.querySelector('[data-global-sidebar-nav-card="create-session"]')).toBeInTheDocument();
    expect(document.querySelector('[data-global-sidebar-nav-card="project-management"]')).toBeInTheDocument();
    expect(document.querySelector('[data-global-sidebar-nav-card="tasks"]')).toBeInTheDocument();
    expect(document.querySelector('[data-global-sidebar-nav-card="knowledge"]')).toBeInTheDocument();

    // After flip settles, inactive face unmounts its inner tree cleanly
    act(() => {
      vi.advanceTimersByTime(650);
    });
    expect(modeSwitch.classList.contains('is-flipping')).toBe(false);
    expect(chatFace.children.length).toBe(0);

    const teamCard = within(meetingFace).getByText('Alpha 团队').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    expect(teamCard.classList.contains('global-sidebar-team-card')).toBe(true);
    expect(teamCard.querySelector('[data-global-sidebar-team-add-member]')).toBeInTheDocument();
    expect(window.localStorage.getItem('agenteam:sidebar-workspace-mode:v1')).toBe('meeting');

    // Click 会话 tab to flip back to chat mode
    fireEvent.click(chatTab);
    expect(modeSwitch).toHaveAttribute('data-workspace-mode', 'chat');
    expect(chatTab).toHaveAttribute('aria-selected', 'true');
    expect(meetingTab).toHaveAttribute('aria-selected', 'false');
    expect(flipper).toHaveAttribute('data-workspace-mode', 'chat');
    expect(onSwitchToChatMode).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem('agenteam:sidebar-workspace-mode:v1')).toBe('chat');
  });

  it('handles rapid mode reversals cleanly across both segmented tabs', () => {
    const onSwitchToChatMode = vi.fn();
    renderSidebar({ onSwitchToChatMode });
    const modeSwitch = document.querySelector<HTMLElement>('[data-global-sidebar-mode-switch]')!;
    const chatTab = modeSwitch.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-tab="chat"]')!;
    const meetingTab = modeSwitch.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-tab="meeting"]')!;
    for (let i = 0; i < 20; i++) {
      fireEvent.click(i % 2 === 0 ? meetingTab : chatTab);
      expect(modeSwitch).toHaveAttribute('data-workspace-mode', i % 2 ? 'chat' : 'meeting');
    }
    expect(onSwitchToChatMode).toHaveBeenCalledTimes(10);
  });

  it('links a dedicated sliding thumb layer to the active mode while keeping tab buttons transparent', () => {
    renderSidebar();
    const modeSwitch = document.querySelector<HTMLElement>('[data-global-sidebar-mode-switch]')!;
    const chatTab = modeSwitch.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-tab="chat"]')!;
    const meetingTab = modeSwitch.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-tab="meeting"]')!;
    const slider = modeSwitch.querySelector<HTMLElement>('[data-global-sidebar-mode-slider]')!;

    expect(slider).toBeInTheDocument();
    expect(slider).toHaveAttribute('aria-hidden', 'true');
    expect(slider).toHaveAttribute('data-workspace-mode', 'chat');
    expect(slider).toHaveClass('global-sidebar-mode-seg-slider', 'pointer-events-none', 'motion-reduce:transition-none');
    expect(slider.style.transform).toBe('translateX(0%)');
    expect(slider).not.toHaveAttribute('tabindex');

    fireEvent.click(meetingTab);
    expect(slider).toHaveAttribute('data-workspace-mode', 'meeting');
    expect(slider.style.transform).toBe('translateX(100%)');
    expect(meetingTab).toHaveAttribute('aria-selected', 'true');

    fireEvent.click(chatTab);
    expect(slider).toHaveAttribute('data-workspace-mode', 'chat');
    expect(slider.style.transform).toBe('translateX(0%)');
    expect(chatTab).toHaveAttribute('aria-selected', 'true');
  });

  it('uses the dedicated SquarePenIcon on both expanded and collapsed create-session entries', () => {
    renderSidebar();
    const createBtn = document.querySelector<HTMLElement>('[data-global-sidebar-nav-card="create-session"]')!;
    const icon = createBtn.querySelector('svg')!;
    expect(icon).toHaveClass('app-icon', 'app-icon-square-pen');
    expect(icon).not.toHaveClass('app-icon-edit');
    const paths = [...icon.querySelectorAll('path')].map((path) => path.getAttribute('d'));
    expect(paths).toEqual([
      'M10.25 4H6.5A2.75 2.75 0 0 0 3.75 6.75v6.75A2.75 2.75 0 0 0 6.5 16.25h6.75A2.75 2.75 0 0 0 16 13.5V9.75',
      'M14.3 3.45a1.55 1.55 0 0 1 2.2 2.2l-5.7 5.7-2.7.65.65-2.7z',
    ]);

    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    const primaryNav = document.querySelector<HTMLElement>('[data-global-sidebar-primary-nav]')!;
    const collapsedCreateBtn = within(primaryNav).getByRole('button', { name: '创建新会话' });
    expect(collapsedCreateBtn.querySelector('svg')).toHaveClass('app-icon', 'app-icon-square-pen');
    expect(collapsedCreateBtn.querySelector('svg.app-icon-edit')).not.toBeInTheDocument();
  });

  it('keeps lightweight segmented mode switch styles and preserves 180deg team-list flipper rules', () => {
    const sidebarCss = readFileSync(resolve(import.meta.dirname, '../../index.css'), 'utf8');
    const rule = (selector: string) => sidebarCss.split(selector + ' {')[1]?.split('}')[0];
    const segmentedRule = rule('.global-sidebar-mode-segmented') ?? '';
    expect(segmentedRule).toContain('grid-template-columns: 1fr 1fr');
    expect(segmentedRule).toContain('position: relative');
    expect(segmentedRule).toContain('padding: 3px');
    expect(segmentedRule).toContain('gap: 0');
    expect(segmentedRule).toContain('height: 36px');
    expect(segmentedRule).toContain('border-radius: 10px');
    expect(segmentedRule).toContain('border: none');
    expect(rule('.global-sidebar-nav-row')).toContain('background: transparent');

    const sliderRule = rule('.global-sidebar-mode-seg-slider') ?? '';
    expect(sliderRule).toContain('position: absolute');
    expect(sliderRule).toContain('left: 3px');
    expect(sliderRule).toContain('top: 3px');
    expect(sliderRule).toContain('bottom: 3px');
    expect(sliderRule).toContain('border-radius: 7px');
    expect(sliderRule).toContain('width: calc(50% - 3px)');
    expect(sliderRule).toContain('background: #fff');
    expect(rule('.global-sidebar-nav-dot-accent')).toContain('background: var(--error)');
    expect(sliderRule).toContain('box-shadow: var(--theme-shadow-xs)');
    expect(sliderRule).toContain('transition: transform 210ms cubic-bezier(0.22, 1, 0.36, 1)');
    expect(sliderRule).toContain('pointer-events: none');

    const segBtnRule = rule('.global-sidebar-mode-seg-btn') ?? '';
    expect(segBtnRule).toContain('background: transparent');
    expect(segBtnRule).toContain('position: relative');
    expect(segBtnRule).toContain('border-radius: 7px');
    expect(segBtnRule).toContain('align-items: center');
    expect(segBtnRule).toContain('justify-content: center');

    const selectedBtnRule = rule(".global-sidebar-mode-seg-btn[aria-selected='true']") ?? '';
    expect(selectedBtnRule).toContain('color: var(--ink)');
    expect(selectedBtnRule).toContain('font-weight: 600');
    expect(selectedBtnRule).not.toContain('background:');
    expect(selectedBtnRule).not.toContain('box-shadow:');

    const reducedMotionStart = sidebarCss.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(reducedMotionStart).toBeGreaterThan(-1);
    const sidebarMotionBlock = sidebarCss.slice(reducedMotionStart);
    expect(sidebarMotionBlock).toContain('.global-sidebar-mode-seg-slider');
    expect(sidebarMotionBlock).toContain('transition: none');

    expect(rule('.global-sidebar-mode-flipper')).toContain('transform-style: preserve-3d');
    expect(rule(".global-sidebar-mode-flipper[data-workspace-mode='meeting']")).toContain('rotateY(180deg)');
    expect(rule('.global-sidebar-mode-face.is-entering .global-sidebar-mode-stagger-item')).toContain('global-sidebar-stagger-float');
  });

  it('aligns with active launcher tab on startup even when localStorage has stale meeting mode', async () => {
    window.localStorage.setItem('agenteam:sidebar-workspace-mode:v1', 'meeting');
    renderSidebar();

    await waitFor(() => {
      expect(workspaceListScope().getByText('Alpha 团队')).toBeInTheDocument();
    });

    const modeSwitch = document.querySelector<HTMLElement>('[data-global-sidebar-mode-switch]')!;
    const meetingTab = modeSwitch.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-tab="meeting"]')!;
    const flipper = document.querySelector<HTMLElement>('[data-sidebar-mode-flipper]')!;
    expect(modeSwitch).toHaveAttribute('data-workspace-mode', 'chat');
    expect(meetingTab).toHaveAttribute('aria-selected', 'false');
    expect(meetingTab).not.toHaveAttribute('aria-current');
    expect(flipper).toHaveAttribute('data-workspace-mode', 'chat');
    expect(window.localStorage.getItem('agenteam:sidebar-workspace-mode:v1')).toBe('chat');
  });

  it('starts in meeting mode when the active tab is already meeting regardless of localStorage', async () => {
    window.localStorage.setItem('agenteam:sidebar-workspace-mode:v1', 'chat');
    const meetingTabObj = { id: 'tab-meet', view: 'meeting', title: '智能体会议', agentDir: null, sessionId: null } as never;
    renderSidebar({ tabs: [meetingTabObj], activeTab: meetingTabObj });

    await waitFor(() => {
      expect(workspaceListScope().getByText('Alpha 团队')).toBeInTheDocument();
    });

    const modeSwitch = document.querySelector<HTMLElement>('[data-global-sidebar-mode-switch]')!;
    const meetingTab = modeSwitch.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-tab="meeting"]')!;
    const flipper = document.querySelector<HTMLElement>('[data-sidebar-mode-flipper]')!;
    expect(modeSwitch).toHaveAttribute('data-workspace-mode', 'meeting');
    expect(meetingTab).toHaveAttribute('aria-selected', 'true');
    expect(meetingTab).toHaveAttribute('aria-current', 'page');
    expect(flipper).toHaveAttribute('data-workspace-mode', 'meeting');
    const teamCard = workspaceListScope().getByText('Alpha 团队').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    expect(teamCard.classList.contains('global-sidebar-team-card')).toBe(true);
    expect(window.localStorage.getItem('agenteam:sidebar-workspace-mode:v1')).toBe('meeting');
  });

  it('syncs the top mode switch and sidebar list across tab switches in both expanded and rail modes', () => {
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
    const getModeSwitch = () => document.querySelector<HTMLElement>('[data-global-sidebar-mode-switch]')!;
    const getMeetingTab = () => document.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-tab="meeting"]')!;
    const getFlipper = () => document.querySelector<HTMLElement>('[data-sidebar-mode-flipper]')!;

    expect(getModeSwitch()).toHaveAttribute('data-workspace-mode', 'chat');
    expect(getMeetingTab()).toHaveAttribute('aria-selected', 'false');
    expect(getMeetingTab()).not.toHaveAttribute('aria-current');

    // Switch tab bar to meeting -> flips to meeting mode immediately
    rerender(<GlobalSidebar {...baseProps} activeTab={meetingTab} />);
    expect(getModeSwitch()).toHaveAttribute('data-workspace-mode', 'meeting');
    expect(getMeetingTab()).toHaveAttribute('aria-selected', 'true');
    expect(getMeetingTab()).toHaveAttribute('aria-current', 'page');
    expect(getFlipper()).toHaveAttribute('data-workspace-mode', 'meeting');

    // Switch tab bar to taskcenter -> flips back to chat mode, tasks row highlighted
    rerender(<GlobalSidebar {...baseProps} activeTab={taskCenterTab} />);
    expect(getModeSwitch()).toHaveAttribute('data-workspace-mode', 'chat');
    expect(getMeetingTab()).toHaveAttribute('aria-selected', 'false');
    expect(getMeetingTab()).not.toHaveAttribute('aria-current');
    expect(getFlipper()).toHaveAttribute('data-workspace-mode', 'chat');
    expect(document.querySelector('[data-global-sidebar-nav-card="tasks"]')).toHaveAttribute('aria-current', 'page');

    // Switch tab bar to projectmanagement -> stays chat mode, pm row highlighted
    rerender(<GlobalSidebar {...baseProps} activeTab={pmTab} />);
    expect(getModeSwitch()).toHaveAttribute('data-workspace-mode', 'chat');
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
    const modeSwitch = document.querySelector<HTMLElement>('[data-global-sidebar-mode-switch]')!;
    expect(modeSwitch).toHaveAttribute('data-workspace-mode', 'meeting');

    rerender(<GlobalSidebar {...baseProps} tabs={[launcherTab]} activeTab={launcherTab} />);
    expect(modeSwitch).toHaveAttribute('data-workspace-mode', 'chat');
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

    const modeSwitch = document.querySelector<HTMLElement>('[data-global-sidebar-mode-switch]')!;
    const meetingTab = modeSwitch.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-tab="meeting"]')!;
    fireEvent.click(meetingTab);
    expect(modeSwitch).toHaveAttribute('data-workspace-mode', 'meeting');

    await act(async () => {
      resolveOpen(false);
      await Promise.resolve();
    });

    expect(modeSwitch).toHaveAttribute('data-workspace-mode', 'chat');
    expect(meetingTab).toHaveAttribute('aria-selected', 'false');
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
