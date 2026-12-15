import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetEmployeeStoreForTest } from '@/config/services/employeeService';
import { __resetShowAutomationSessionsForTest } from '@/utils/globalSidebarPreference';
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
    window.localStorage.clear();
  });

  it('defaults to 智能体会话 mode with original conversation sidebar, top button showing 智能体会议, and 3 fixed nav entries', async () => {
    renderSidebar();

    await waitFor(() => {
      expect(screen.getByText('Alpha 团队')).toBeInTheDocument();
    });

    const switchBtn = document.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-switch]');
    expect(switchBtn).toBeInTheDocument();
    expect(switchBtn).toHaveAttribute('data-workspace-mode', 'chat');
    expect(switchBtn).toHaveAttribute('aria-label', '智能体会议');

    // Three fixed nav entries stay resident
    expect(document.querySelector('[data-global-sidebar-nav-card="tasks"]')).toBeInTheDocument();
    expect(document.querySelector('[data-global-sidebar-nav-card="knowledge"]')).toBeInTheDocument();
    expect(document.querySelector('[data-global-sidebar-nav-card="project-management"]')).toBeInTheDocument();

    // Original conversation sidebar: classic row (not team card v3) and expanded by default
    const stage = document.querySelector('[data-global-sidebar-mode-stage]');
    expect(stage).toHaveAttribute('data-global-sidebar-mode-stage', 'chat');
    const row = screen.getByText('Alpha 团队').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    expect(row.classList.contains('global-sidebar-team-card')).toBe(false);
    expect(row).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('需求讨论')).toBeInTheDocument();
  });

  it('switches to 智能体会议 mode on click (team cards + button flips to 智能体会话 + opens meeting) and switches back cleanly', async () => {
    const onOpenMeeting = vi.fn();
    const onSwitchToChatMode = vi.fn();
    renderSidebar({ onOpenMeeting, onSwitchToChatMode } as never);

    await waitFor(() => {
      expect(screen.getByText('Alpha 团队')).toBeInTheDocument();
    });

    const switchBtn = document.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-switch]')!;
    fireEvent.click(switchBtn);

    expect(switchBtn).toHaveAttribute('data-workspace-mode', 'meeting');
    expect(switchBtn).toHaveAttribute('aria-label', '智能体会话');
    expect(onOpenMeeting).toHaveBeenCalledTimes(1);

    // Three fixed nav entries remain resident in meeting mode
    expect(document.querySelector('[data-global-sidebar-nav-card="tasks"]')).toBeInTheDocument();
    expect(document.querySelector('[data-global-sidebar-nav-card="knowledge"]')).toBeInTheDocument();
    expect(document.querySelector('[data-global-sidebar-nav-card="project-management"]')).toBeInTheDocument();

    // Team cards v3 sidebar rendered in meeting mode
    const stage = document.querySelector('[data-global-sidebar-mode-stage]');
    expect(stage).toHaveAttribute('data-global-sidebar-mode-stage', 'meeting');
    const teamCard = screen.getByText('Alpha 团队').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    expect(teamCard.classList.contains('global-sidebar-team-card')).toBe(true);
    expect(teamCard.querySelector('[data-global-sidebar-team-add-member]')).toBeInTheDocument();

    // Persisted in localStorage under new key
    expect(window.localStorage.getItem('agenteam:sidebar-workspace-mode:v1')).toBe('meeting');

    // Click again to switch back to 智能体会话 mode
    fireEvent.click(switchBtn);
    expect(switchBtn).toHaveAttribute('data-workspace-mode', 'chat');
    expect(switchBtn).toHaveAttribute('aria-label', '智能体会议');
    expect(onSwitchToChatMode).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem('agenteam:sidebar-workspace-mode:v1')).toBe('chat');
  });

  it('restores persisted meeting mode on remount', async () => {
    window.localStorage.setItem('agenteam:sidebar-workspace-mode:v1', 'meeting');
    renderSidebar();

    await waitFor(() => {
      expect(screen.getByText('Alpha 团队')).toBeInTheDocument();
    });

    const switchBtn = document.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-switch]')!;
    expect(switchBtn).toHaveAttribute('data-workspace-mode', 'meeting');
    expect(switchBtn).toHaveAttribute('aria-label', '智能体会话');
    const teamCard = screen.getByText('Alpha 团队').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    expect(teamCard.classList.contains('global-sidebar-team-card')).toBe(true);
  });

  it('defines Option A 3D flip + reduced-motion fallback in index.css with zero permanent will-change', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/renderer/index.css'), 'utf8');
    expect(css).toContain('.global-sidebar-mode-btn');
    expect(css).toContain('rotateX(180deg)');
    expect(css).toContain('backface-visibility: hidden');
    expect(css).toContain('.global-sidebar-mode-stage');
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.global-sidebar-mode-btn/);
    // Ensure no permanent will-change on the mode button or stage rules
    const modeBlockMatch = css.match(/\.global-sidebar-mode-btn\s*\{[^}]*\}/);
    expect(modeBlockMatch?.[0] ?? '').not.toContain('will-change');
  });
});
