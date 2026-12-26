import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetEmployeeStoreForTest, deleteEmployee, refreshEmployees } from '@/config/services/employeeService';
import type { SessionActivity } from '@/hooks/useSessionActivity';
import {
  __resetShowAutomationSessionsForTest,
} from '@/utils/globalSidebarPreference';

const mocks = vi.hoisted(() => ({
  getSessions: null as null | ((...args: unknown[]) => Promise<Array<Record<string, unknown>>>),
  config: { defaultWorkspacePath: null as string | null, agents: [] },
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
  addProject: vi.fn(),
  removeProject: vi.fn(),
  patchProject: vi.fn(),
  touchProject: vi.fn(),
  refreshConfig: vi.fn(),
  configError: null as string | null,
  forcedRail: true,
  isTauri: false,
  openExternal: vi.fn(async () => undefined),
  openPathExternal: vi.fn(async () => undefined),
  deleteSession: vi.fn(),
  deleteSessionClient: vi.fn(),
  createSession: vi.fn(),
  updateSession: vi.fn(),
  invoke: vi.fn(async (cmd: string, _args?: unknown): Promise<unknown> => (cmd === 'cmd_list_employees' ? [] : undefined)),
  managedProjectsRoot: '/Users/me/.agenteam/projects' as string | null,
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (cmd: string, args?: unknown) => mocks.invoke(cmd, args),
}));

vi.mock('@/utils/managedWorkspace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/managedWorkspace')>();
  return {
    ...actual,
    resolveManagedProjectsRoot: vi.fn(async () => mocks.managedProjectsRoot),
  };
});

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: mocks.config,
    projects: mocks.projects,
    isLoading: false,
    error: mocks.configError,
    addProject: mocks.addProject,
    removeProject: mocks.removeProject,
    patchProject: mocks.patchProject,
    touchProject: mocks.touchProject,
    refreshConfig: mocks.refreshConfig,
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
vi.mock('@/utils/tauriListen', { spy: true });
vi.mock('@/hooks/useSessionActivity', () => ({ useSessionActivity: () => mocks.activity }));

vi.mock('@/hooks/useWorkspaceFileService', () => ({
  useWorkspaceFileService: () => ({ openPathExternal: mocks.openPathExternal }),
}));

vi.mock('@/utils/browserMock', () => ({
  isBrowserDevMode: () => false,
  isTauriEnvironment: () => mocks.isTauri,
  pickFolderForDialog: vi.fn(),
}));

vi.mock('@/utils/openExternal', () => ({
  openExternal: mocks.openExternal,
}));

vi.mock('@/components/HistorySearchOverlayContent', () => ({
  default: ({
    onClose,
    onOpenSession,
    projects,
    taskCenterData,
  }: {
    onClose: () => void;
    onOpenSession: (session: Record<string, unknown>, project: Record<string, unknown>) => void;
    projects: Array<Record<string, unknown>>;
    taskCenterData: { sessions: Array<Record<string, unknown>> };
  }) => (
    <div data-testid="task-center-overlay">
      <button type="button" onClick={onClose}>Close search test overlay</button>
      {taskCenterData.sessions[0] && projects[0] && (
        <button
          type="button"
          onClick={() => onOpenSession(taskCenterData.sessions[0], projects[0])}
        >
          Open search session test
        </button>
      )}
    </div>
  ),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => mocks.toast,
}));

vi.mock('@/context/SessionDeletionContext', () => ({
  useSessionDeletion: () => mocks.deleteSession,
}));

vi.mock('@/api/sessionClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/sessionClient')>();
  return {
    ...actual,
    createSession: (...args: Parameters<typeof actual.createSession>) => mocks.createSession(...args),
    deleteSession: (...args: Parameters<typeof actual.deleteSession>) => mocks.deleteSessionClient(...args),
    updateSession: (...args: Parameters<typeof actual.updateSession>) => mocks.updateSession(...args),
    getSessions: (...args: Parameters<typeof actual.getSessions>) =>
      mocks.getSessions ? mocks.getSessions(...args) : actual.getSessions(...args),
  };
});

vi.mock('@/components/launcher', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/launcher')>()),
  // The panel has its own suite; here only its contract with the sidebar matters.
  NewAgentPanel: ({
    onCreated,
    onClose,
  }: {
    onCreated: (
      project: { id: string; name: string; path: string },
      meta?: { leadSession?: { id: string; agentDir: string; title: string; createdAt: string; lastActiveAt: string } | null },
    ) => void;
    onClose: () => void;
  }) => (
    <>
      <button
        type="button"
        data-testid="fake-new-agent-panel"
        onClick={() => {
          onCreated({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
          onClose();
        }}
      />
      <button
        type="button"
        data-testid="fake-new-agent-panel-template"
        onClick={() => {
          onCreated(
            { id: 'project-1', name: 'Project one', path: '/work/project-one' },
            {
              leadSession: {
                id: 'lead-session-1',
                agentDir: '/work/project-one',
                title: '项目负责人',
                createdAt: '2026-12-08T03:00:00.000Z',
                lastActiveAt: '2026-12-08T03:00:00.000Z',
              },
            },
          );
          onClose();
        }}
      />
    </>
  ),
}));

import { i18n } from '@/i18n';
import { CUSTOM_EVENTS } from '../../../shared/constants';
import type { ChatTab, Tab } from '@/types/tab';
import { GLOBAL_SIDEBAR_PREFERENCE_KEY } from '@/utils/globalSidebarPreference';
import GlobalSidebar, {
  isPointerWithinBounds,
  partitionWorkspaceSessions,
  SIDEBAR_HISTORY_FOLD_AGE_MS,
  sortWorkspaceSessions,
} from './GlobalSidebar';

const launcherTab: Tab = {
  id: 'launcher-tab',
  view: 'launcher',
  title: 'Launcher',
};

const meetingTab: Tab = {
  id: 'meeting-tab',
  view: 'meeting',
  title: 'Meeting',
} as Tab;

type SidebarProps = ComponentProps<typeof GlobalSidebar>;

function sidebar(overrides: Partial<SidebarProps> = {}) {
  return (
    <GlobalSidebar
      tabs={[launcherTab]}
      activeTab={launcherTab}
      activeWorkspacePath={null}
      onNewTab={vi.fn()}
      onOpenTaskCenter={vi.fn()}
      onOpenCapabilities={vi.fn()}
      onOpenSettings={vi.fn()}
      onOpenWorkspace={vi.fn(async () => true)}
      onOpenSession={vi.fn(async () => true)}
      onRenameSession={vi.fn(async () => null)}
      newAgentPanelOpen={false}
      onNewAgentPanelOpenChange={vi.fn()}
      {...overrides}
    />
  );
}

function workspaceListScope() {
  return within(document.querySelector<HTMLElement>('[data-global-sidebar-workspace-list]')!);
}

function renderSidebar(overrides: Partial<SidebarProps> = {}) {
  return render(sidebar(overrides));
}

function expandAllTeamCards() {
  const toggles = document.querySelectorAll<HTMLButtonElement>(
    '[data-global-sidebar-team-toggle][aria-expanded="false"]',
  );
  for (const toggle of toggles) {
    fireEvent.click(toggle);
  }
  if (toggles.length > 0 && vi.isFakeTimers()) {
    act(() => {
      vi.advanceTimersByTime(16);
    });
  }
}

describe('GlobalSidebar rail flyout', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ now: new Date('2026-07-21T12:00:00.000Z') });
    vi.clearAllMocks();
    window.localStorage.clear();
    __resetEmployeeStoreForTest();
    __resetShowAutomationSessionsForTest();
    mocks.projects.length = 0;
    mocks.activity = new Map();
    mocks.taskData.sessions.length = 0;
    mocks.taskData.sessionTagsMap.clear();
    mocks.taskData.workspaceSessionStates.clear();
    mocks.taskData.deleteProtectedSessionIds.clear();
    mocks.deleteSession.mockResolvedValue({ deleted: true });
    mocks.deleteSessionClient.mockResolvedValue({ deleted: true });
    mocks.createSession.mockReset();
    mocks.updateSession.mockReset();
    mocks.config.agents = [];
    mocks.getSessions = null;
    mocks.config.defaultWorkspacePath = null;
    mocks.configError = null;
    mocks.forcedRail = true;
    mocks.isTauri = false;
    mocks.invoke.mockImplementation(async (cmd: string): Promise<unknown> => (cmd === 'cmd_list_employees' ? [] : undefined));
    mocks.touchProject.mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn(() => ({
        matches: mocks.forcedRail,
        media: '(max-width: 1080px)',
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    await i18n.changeLanguage('zh-CN');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([{}, { agentId: 'agent' }])('aligns ordinary chat labels with the workspace title %j', (fields) => {
    mocks.forcedRail = false;
    const agentDir = '/work/plain';
    const now = new Date().toISOString();
    mocks.projects.push({ id: 'plain', name: 'Plain', path: agentDir, ...fields });
    mocks.taskData.sessions.push({ id: 'chat', agentDir, title: 'Ordinary', createdAt: now, lastActiveAt: now });
    renderSidebar({ activeTab: { id: 'chat', view: 'chat', sessionId: 'chat', agentDir } as never });
    const row = screen.getByText('Ordinary').closest('[data-global-sidebar-session-row]');
    expect(row).toHaveAttribute('aria-current', 'page');
    expect(row).toHaveClass('pl-2');
    // Title (4 + 4 + 4) and ordinary label (6 + 4 including the guide + 2) share column 12.
    expect(row?.parentElement).toHaveClass('ml-6', 'border-l', 'pl-[calc(1rem-1px)]');
    expect(document.querySelector('[data-global-sidebar-workspace-title]')?.parentElement).toHaveClass('pl-4', 'gap-4');
  });

  it.each([{}, { agentId: 'agent' }])('opens the reassigned desk with persisted fields %j', async (fields) => {
    mocks.forcedRail = false;
    mocks.isTauri = true;
    const agentDir = '/work/design';
    const now = new Date().toISOString();
    mocks.projects.push({ id: 'team', name: 'Design', displayName: 'Design', path: agentDir, agentId: 'agent' });
    const onOpenSession = vi.fn();
    for (const id of ['deleted', 'archive', 'shared', 'unbound']) {
      mocks.taskData.sessions.push({
        id, agentDir, title: id === 'unbound' ? 'Free' : 'Claude', createdAt: now,
        lastActiveAt: now, pinnedAt: now,
        ...(id === 'unbound' ? {} : { employeeId: 'old', ...fields }),
      });
    }
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_list_employees') return [{
        id: 'b', name: 'Claude', teamAgentId: 'team', activeSessionId: 'shared',
        archivedSessionIds: ['archive'], createdAt: now, updatedAt: now,
      }];
      if (cmd === 'cmd_list_deleted_employee_sessions') return ['deleted', 'shared', 'archive'];
    });
    const view = renderSidebar({ onOpenSession });
    expandAllTeamCards();
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText('Free')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Claude'));
    expect(onOpenSession.mock.calls[0][0].id).toBe('shared');
    view.unmount();
    mocks.projects = [...mocks.projects, {
      id: 'other', name: 'Other', displayName: 'Other', path: agentDir + '/', agentId: 'another',
    }];
    renderSidebar();
    expandAllTeamCards();
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText('Claude')).toBeNull();
  });

  it('removes deleted desks from eight retained desks across refresh and restart', async () => {
    mocks.forcedRail = false;
    mocks.isTauri = true;
    const agentDir = '/Users/me/.agenteam/projects/default';
    const now = new Date().toISOString();
    mocks.projects.push({ id: 'proj-plain', name: '研发团队', displayName: '研发团队', path: agentDir, agentId: 'agent-plain' });
    const names = ['Claude 一号', 'Claude 二号', 'Claude 一号', 'Claude 二号', '开发', '设计', '测试', '文档'];
    const records = names.map((name, i) => ({
      id: 'emp-' + i, name, teamAgentId: i % 2 ? 'agent-plain' : 'proj-plain',
      activeSessionId: 'desk-' + i, createdAt: now, updatedAt: now,
      archivedSessionIds: i === 0 ? ['past-a', 'past-b'] : i === 1 ? ['past-c'] : [],
    }));
    for (const record of records) {
      for (const id of record.archivedSessionIds) {
        mocks.taskData.sessions.push({ id, agentDir, title: '历史', createdAt: now, lastActiveAt: now, pinnedAt: now });
      }
      mocks.taskData.sessions.push({
        id: record.activeSessionId, agentDir, title: record.name,
        createdAt: now, lastActiveAt: now, pinnedAt: now,
      });
    }
    const deleted: string[] = [];
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_list_employees') return [...records];
      if (cmd === 'cmd_list_deleted_employee_sessions') return [...deleted];
      if (cmd === 'cmd_delete_employee') return null;
    });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1, preferredMode: 'expanded', collapsedWorkspaceKeys: [],
      showAutomationSessions: false, sessionView: 'all',
    }));
    const rows = () => document.querySelectorAll('[data-global-sidebar-session-row]');
    const view = renderSidebar();
    expandAllTeamCards();
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(document.querySelector('[data-global-sidebar-load-more]')!);
    expect(rows()).toHaveLength(8);
    mocks.invoke.mockRejectedValueOnce(new Error('write failed'));
    await expect(deleteEmployee(records[0].id)).rejects.toThrow('write failed');
    expect(rows()).toHaveLength(8);
    let resolveStale!: (value: typeof records) => void;
    const staleList = [...records];
    mocks.invoke.mockImplementationOnce(() => new Promise<typeof records>((resolve) => { resolveStale = resolve; }));
    const stale = refreshEmployees({ force: true });
    const first = records.shift()!;
    deleted.push(first.activeSessionId, ...first.archivedSessionIds);
    await act(async () => { await deleteEmployee(first.id); });
    expect(rows()).toHaveLength(7);
    await act(async () => { resolveStale(staleList); await stale; });
    expect(rows()).toHaveLength(7);
    expect(screen.getAllByText('Claude 一号')).toHaveLength(1);
    // Another process deletes a desk without rewriting sessions.json.
    const second = records.shift()!;
    deleted.push(second.activeSessionId, ...second.archivedSessionIds);
    await act(async () => { await refreshEmployees({ force: true }); });
    expect(rows()).toHaveLength(6);
    expect(mocks.taskData.sessions).toHaveLength(11);
    view.unmount();
    __resetEmployeeStoreForTest();
    renderSidebar();
    expandAllTeamCards();
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(document.querySelector('[data-global-sidebar-load-more]')!);
    expect(rows()).toHaveLength(6);
    expect(screen.getAllByText('Claude 一号')).toHaveLength(1);
    expect(screen.getAllByText('Claude 二号')).toHaveLength(1);
  });

  it('persists keyboard width across remounts, preserves mode and resets on double click', () => {
    mocks.forcedRail = false;
    const view = renderSidebar();
    fireEvent.keyDown(screen.getByRole('separator'), { key: 'End' });
    const saved = JSON.parse(localStorage.getItem('agenteam.globalSidebar.v1')!);
    expect(saved.expandedWidth).toBe(480);
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    const collapsedHandle = screen.getByRole('separator');
    expect(collapsedHandle).toBeVisible();
    expect(collapsedHandle.tabIndex).toBe(-1);
    expect(JSON.parse(localStorage.getItem('agenteam.globalSidebar.v1')!).expandedWidth).toBe(480);
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.expand')) }));
    expect(screen.getByRole('separator')).toHaveAttribute('aria-valuenow', '480');
    view.unmount();
    renderSidebar();
    expect(screen.getByRole('separator')).toHaveAttribute('aria-valuenow', '480');
    fireEvent.doubleClick(screen.getByRole('separator'));
    expect(JSON.parse(localStorage.getItem('agenteam.globalSidebar.v1')!).expandedWidth).toBe(256);
  });

  it('keeps drag motionSource across settle release to prevent content flash and restores button motion on click', () => {
    mocks.forcedRail = false;
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      expandedWidth: 256,
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    const { container } = render(<div data-app-shell>{sidebar()}</div>);
    const shell = container.querySelector('[data-app-shell]') as HTMLElement;
    const navigation = screen.getByRole('complementary', { name: String(i18n.t('app:globalSidebar.navigation')) });
    const handle = screen.getByRole('separator');
    Element.prototype.setPointerCapture = vi.fn();
    Element.prototype.hasPointerCapture = vi.fn(() => true);
    Element.prototype.releasePointerCapture = vi.fn();

    // 1. Snap-back drag from rail (< 115px) still marks motionSource='drag' so rail content does not replay entrance animation
    fireEvent.pointerDown(handle, { clientX: 64, pointerId: 1, button: 0 });
    fireEvent.pointerMove(window, { clientX: 90, pointerId: 1, button: 0 });
    fireEvent.pointerUp(window, { clientX: 90, pointerId: 1, button: 0 });
    act(() => { vi.advanceTimersByTime(260); });
    expect(shell).not.toHaveAttribute('data-sidebar-resizing');
    expect(shell).not.toHaveAttribute('data-sidebar-settling');
    expect(navigation).toHaveAttribute('data-global-sidebar-mode', 'rail');
    expect(navigation).toHaveAttribute('data-global-sidebar-motion-source', 'drag');
    expect(navigation).not.toHaveAttribute('data-global-sidebar-motion');

    // 2. Drag expand past 115px -> settles to expanded, motionSource stays 'drag' after settle completes
    fireEvent.pointerDown(handle, { clientX: 64, pointerId: 2, button: 0 });
    fireEvent.pointerMove(window, { clientX: 150, pointerId: 2, button: 0 });
    fireEvent.pointerUp(window, { clientX: 150, pointerId: 2, button: 0 });
    act(() => { vi.advanceTimersByTime(260); });
    expect(shell).not.toHaveAttribute('data-sidebar-settling');
    expect(navigation).toHaveAttribute('data-global-sidebar-mode', 'expanded');
    expect(navigation).toHaveAttribute('data-global-sidebar-motion-source', 'drag');
    expect(navigation).not.toHaveAttribute('data-global-sidebar-motion');

    // 3. Subsequent shortcut/button toggle restores button motion
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(navigation).toHaveAttribute('data-global-sidebar-mode', 'rail');
    expect(navigation).toHaveAttribute('data-global-sidebar-motion-source', 'button');
    expect(navigation).toHaveAttribute('data-global-sidebar-motion', 'collapse');

    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.expand')) }));
    expect(navigation).toHaveAttribute('data-global-sidebar-mode', 'expanded');
    expect(navigation).toHaveAttribute('data-global-sidebar-motion-source', 'button');
    expect(navigation).toHaveAttribute('data-global-sidebar-motion', 'expand');
  });

  it('keeps the new width in memory and reports a failed save, then permits retry', () => {
    mocks.forcedRail = false;
    renderSidebar();
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    fireEvent.keyDown(screen.getByRole('separator'), { key: 'End' });
    expect(screen.getByRole('separator')).toHaveAttribute('aria-valuenow', '480');
    expect(mocks.toast.warning).toHaveBeenCalledExactlyOnceWith(String(i18n.t('app:globalSidebar.resizeSaveFailed')));
    setItem.mockRestore();
    fireEvent.keyDown(screen.getByRole('separator'), { key: 'End' });
    expect(JSON.parse(localStorage.getItem('agenteam.globalSidebar.v1')!).expandedWidth).toBe(480);
  });

  it('shows account, plugins capsule, and settings in one expanded footer row without a notification center trigger or panel', () => {
    mocks.forcedRail = false;
    renderSidebar();
    const footer = document.querySelector('[data-global-sidebar-footer-actions]')!;
    const row = document.querySelector('[data-global-sidebar-account-row]') as HTMLElement;
    const account = document.querySelector('[data-global-account-trigger]')!;
    const plugins = document.querySelector('[data-global-sidebar-plugins-trigger]')!;
    const settings = screen.getByRole('button', { name: '设置' });
    expect(footer.lastElementChild).toBe(row);
    expect(within(row).getAllByRole('button')).toHaveLength(3);
    expect(row.contains(account)).toBe(true);
    expect(row.contains(plugins)).toBe(true);
    expect(row.contains(settings)).toBe(true);
    expect(document.querySelector('[data-notification-center-trigger]')).toBeNull();
    expect(document.querySelector('[data-notification-center-shell]')).toBeNull();
    expect(screen.queryByRole('button', { name: '助理' })).not.toBeInTheDocument();
  });

  it('stacks plugins, settings, and account vertically in rail mode without a notification center trigger', () => {
    renderSidebar();
    const row = document.querySelector('[data-global-sidebar-account-row]') as HTMLElement;
    const buttons = within(row).getAllByRole('button');
    expect(buttons).toHaveLength(3);
    expect(row.querySelector('[data-global-sidebar-plugins-trigger]')).not.toBeNull();
    expect(within(row).getByRole('button', { name: '设置' })).toBeInTheDocument();
    expect(row.querySelector('[data-global-account-trigger]')).not.toBeNull();
    expect(document.querySelector('[data-notification-center-trigger]')).toBeNull();
    expect(document.querySelector('[data-notification-center-shell]')).toBeNull();
    expect(screen.queryByRole('button', { name: '助理' })).not.toBeInTheDocument();
  });

  it('renders healthy workspaces alongside invalid persisted Project rows without modifying them', () => {
    mocks.forcedRail = false;
    mocks.projects = [
      { id: 'bad-path', name: 'Bad path', path: null },
      { id: '', name: 'Missing identity', path: '/missing' },
      { id: 'duplicate', name: 'Duplicate one', path: '/one' },
      { id: 'duplicate', name: 'Duplicate two', path: '/two' },
      { id: 'healthy', name: 'Healthy workspace', path: '/healthy' },
    ];
    const source = JSON.stringify(mocks.projects);
    renderSidebar();
    expect(workspaceListScope().getByText('Healthy workspace')).toBeInTheDocument();
    expect(screen.queryByText('Bad path')).not.toBeInTheDocument();
    expect(screen.queryByText('Duplicate one')).not.toBeInTheDocument();
    expect(JSON.stringify(mocks.projects)).toBe(source);
  });

  it('opens idempotently on click even after the hover delay has elapsed', () => {
    renderSidebar();
    const trigger = screen.getByRole('button', { name: '团队管理' });

    fireEvent.pointerEnter(trigger);
    act(() => vi.advanceTimersByTime(125));
    const region = screen.getByRole('region', { name: '团队管理' });
    expect(region).toBeInTheDocument();
    const shell = region.closest('[data-global-sidebar-flyout]');
    expect(shell).toHaveClass(
      'bg-[var(--paper-elevated)]',
      'shadow-xl',
      'rounded-xl',
      'border-[var(--line)]',
    );
    expect(shell).not.toHaveClass('bg-[var(--global-sidebar-bg)]', 'shadow-md');

    fireEvent.click(trigger);
    expect(screen.getByRole('region', { name: '团队管理' })).toBeInTheDocument();
  });

  it('displays the brand without opening an external website on click', () => {
    mocks.forcedRail = false;
    renderSidebar();

    const brand = screen.getByRole('img', { name: 'AgenTeam' });
    expect(brand.closest('button, a[href]')).toBeNull();
    fireEvent.click(brand);
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it('opens immediately from keyboard focus', () => {
    renderSidebar();
    const trigger = screen.getByRole('button', { name: '团队管理' });

    fireEvent.focus(trigger);

    expect(screen.getByRole('region', { name: '团队管理' })).toBeInTheDocument();
  });

  it('hands Tab focus from the rail trigger into the viewport-owned flyout', () => {
    renderSidebar();
    const trigger = screen.getByRole('button', { name: '团队管理' });
    fireEvent.focus(trigger);
    const region = screen.getByRole('region', { name: '团队管理' });

    fireEvent.keyDown(trigger, { key: 'Tab' });

    expect(within(region).getByRole('button', {
      name: String(i18n.t('app:globalSidebar.workspaceViewOptions')),
    })).toHaveFocus();
    act(() => vi.advanceTimersByTime(220));
    expect(region).toBeInTheDocument();
  });

  it('hands Shift+Tab focus from the first flyout action back to its rail trigger', () => {
    renderSidebar();
    const trigger = screen.getByRole('button', { name: '团队管理' });
    fireEvent.focus(trigger);
    const region = screen.getByRole('region', { name: '团队管理' });
    fireEvent.keyDown(trigger, { key: 'Tab' });
    const firstAction = within(region).getByRole('button', {
      name: String(i18n.t('app:globalSidebar.workspaceViewOptions')),
    });

    fireEvent.keyDown(firstAction, { key: 'Tab', shiftKey: true });

    expect(trigger).toHaveFocus();
    act(() => vi.advanceTimersByTime(220));
    expect(region).toBeInTheDocument();
  });

  it('opens the create team member modal from the + button and navigates to the team card fallback when clicked with no sessions', async () => {
    const onNewTaskInWorkspace = vi.fn(async () => true);
    const onOpenWorkspace = vi.fn(async () => true);
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    renderSidebar({ tabs: [meetingTab], activeTab: meetingTab, onNewTaskInWorkspace, onOpenWorkspace });
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));

    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.newChatHere')) }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('所属团队：Project one')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByText('Project one').closest('[data-global-sidebar-workspace-row]')!);
    });

    await vi.waitFor(() => expect(onNewTaskInWorkspace).toHaveBeenCalledTimes(1));
    expect(onNewTaskInWorkspace).toHaveBeenCalledWith(expect.objectContaining({ id: 'project-1', path: '/work/project-one' }));
    expect(onOpenWorkspace).not.toHaveBeenCalled();
    expect(mocks.touchProject).toHaveBeenCalledWith('project-1');
    expect(screen.queryByRole('region', { name: '团队管理' })).not.toBeInTheDocument();
  });

  it('closes on Escape from the rail trigger and restores trigger focus', () => {
    renderSidebar();
    const trigger = screen.getByRole('button', { name: '团队管理' });
    fireEvent.click(trigger);
    expect(screen.getByRole('region', { name: '团队管理' })).toBeInTheDocument();

    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Escape' });

    expect(screen.queryByRole('region', { name: '团队管理' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('closes on Escape from inside the viewport-owned flyout and restores trigger focus', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    renderSidebar();
    const trigger = screen.getByRole('button', { name: '团队管理' });
    fireEvent.click(trigger);
    const workspaceToggle = screen.getByText('Project one')
      .closest('[data-global-sidebar-workspace-row]')!
      .querySelector('button')!;

    workspaceToggle.focus();
    fireEvent.keyDown(workspaceToggle, { key: 'Escape' });

    expect(screen.queryByRole('region', { name: '团队管理' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('closes after the pointer leaves an otherwise idle flyout', () => {
    renderSidebar();
    const trigger = screen.getByRole('button', { name: '团队管理' });
    fireEvent.click(trigger);
    const region = screen.getByRole('region', { name: '团队管理' });

    fireEvent.pointerLeave(region);
    act(() => vi.advanceTimersByTime(219));
    expect(screen.getByRole('region', { name: '团队管理' })).toBeInTheDocument();

    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByRole('region', { name: '团队管理' })).not.toBeInTheDocument();
  });

  it('keeps the flyout open when collapsing a workspace only changes layout beneath the pointer', () => {
    const bounds = { left: 72, right: 392, top: 48, bottom: 700 };

    expect(isPointerWithinBounds(bounds, 200, 160)).toBe(true);
    expect(isPointerWithinBounds(bounds, 420, 160)).toBe(false);
    expect(isPointerWithinBounds(bounds, bounds.right, 160)).toBe(false);
    expect(isPointerWithinBounds(bounds, 200, bounds.bottom)).toBe(false);
    expect(isPointerWithinBounds({ left: 0, right: 0, top: 0, bottom: 0 }, 0, 0)).toBe(false);

  });

  it('keeps the flyout open when collapsing a workspace removes the focused Session under a stationary pointer', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'session-1',
      agentDir: '/work/project-one',
      title: 'Focused session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      collapsedWorkspaceKeys: [],
      expandedTeamCardKeys: ['/work/project-one'],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar({ tabs: [meetingTab], activeTab: meetingTab });
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    const region = screen.getByRole('region', { name: '团队管理' });
    const flyout = region.closest('[data-global-sidebar-flyout]')!;
    const session = screen.getByRole('button', { name: /Focused session/ });
    const workspaceToggle = screen.getByText('Project one').closest('[data-global-sidebar-workspace-row]')!
      .querySelector<HTMLButtonElement>('[data-global-sidebar-team-toggle]')!;
    const branch = screen.getByText('Focused session').closest('[data-global-sidebar-workspace-branch]')!;

    fireEvent.pointerEnter(flyout);
    session.focus();
    fireEvent.blur(session);
    fireEvent.click(workspaceToggle);

    expect(branch).toHaveAttribute('data-state', 'closed');
    expect(branch).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByRole('button', { name: /Focused session/, hidden: true })).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(199));
    expect(screen.getByRole('button', { name: /Focused session/, hidden: true })).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));

    expect(screen.getByRole('region', { name: '团队管理' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Focused session/ })).not.toBeInTheDocument();
  });

  it('uses the shared App Shell surface and invisible fixed-height placeholders in the rail flyout', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.workspaceSessionStates.set('/work/project-one', { isLoading: true, error: null });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      collapsedWorkspaceKeys: [],
      expandedTeamCardKeys: ['/work/project-one'],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));

    const region = screen.getByRole('region', { name: '团队管理' });
    const flyout = region.closest('[data-global-sidebar-flyout]');
    expect(flyout).toHaveClass('bg-[var(--paper-elevated)]', 'shadow-xl');
    expect(flyout).toHaveClass('fixed', 'top-32', 'bottom-28');
    expect(flyout).not.toHaveClass('absolute', 'top-12', 'bottom-3');
    expect(flyout).not.toHaveClass('bg-[var(--global-sidebar-bg)]', 'shadow-md');
    const placeholder = region.querySelector('[data-global-sidebar-session-placeholder]')!;
    expect(placeholder.children).toHaveLength(3);
    for (const row of Array.from(placeholder.children)) {
      expect(row).toHaveClass('h-8');
      expect(row).not.toHaveClass('animate-pulse', 'bg-[var(--paper-inset)]/60');
      expect(row).toHaveAttribute('aria-hidden', 'true');
    }
  });

  it('opens the single New Agent panel from the + button and the Scheme A dashed empty-team card', () => {
    const onNewAgentPanelOpenChange = vi.fn();
    renderSidebar({ onNewAgentPanelOpenChange });
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));

    const [headerAdd] = screen.getAllByRole('button', { name: String(i18n.t('launcher:newAgentPanel.title')) });
    const emptyState = document.querySelector('[data-global-sidebar-empty-projects]') as HTMLElement;
    const emptyStateAdd = emptyState.querySelector('[data-global-sidebar-empty-team-cta]') as HTMLElement;
    expect(emptyStateAdd).toBeInTheDocument();
    expect(emptyStateAdd).toHaveTextContent(String(i18n.t('app:globalSidebar.emptyCreateTeam')));
    expect(emptyStateAdd).toHaveClass('border-dashed', 'rounded-xl', 'w-full');
    expect(emptyState.querySelector('p')).toBeNull();
    fireEvent.click(headerAdd);
    fireEvent.click(emptyStateAdd);

    expect(onNewAgentPanelOpenChange.mock.calls).toEqual([[true], [true]]);
  });

  it('returns focus to the + entry after the panel it opened closes', () => {
    const onNewAgentPanelOpenChange = vi.fn();
    const view = renderSidebar({ onNewAgentPanelOpenChange });
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    const [addButton] = screen.getAllByRole('button', { name: String(i18n.t('launcher:newAgentPanel.title')) });

    fireEvent.click(addButton);
    view.rerender(sidebar({ onNewAgentPanelOpenChange, newAgentPanelOpen: true }));
    (document.activeElement as HTMLElement | null)?.blur();
    // The fake panel closes through its onClose prop, like every real close path.
    fireEvent.click(screen.getByTestId('fake-new-agent-panel'));

    expect(onNewAgentPanelOpenChange).toHaveBeenLastCalledWith(false);
    expect(addButton).toHaveFocus();
  });

  it('flashes the workspace created from the New Agent panel', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    const onNewAgentPanelOpenChange = vi.fn();
    renderSidebar({ newAgentPanelOpen: true, onNewAgentPanelOpenChange });
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));

    fireEvent.click(screen.getByTestId('fake-new-agent-panel'));

    const row = screen.getByText('Project one').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    expect(row).toHaveAttribute('data-recently-created');
    expect(onNewAgentPanelOpenChange).toHaveBeenCalledWith(false);
    act(() => {
      vi.advanceTimersByTime(1600);
    });
    expect(row).not.toHaveAttribute('data-recently-created');
  });

  it('opens the lead employee session immediately when a team is created from a template', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    const onOpenSession = vi.fn().mockResolvedValue(true);
    const onNewAgentPanelOpenChange = vi.fn();
    renderSidebar({ newAgentPanelOpen: true, onNewAgentPanelOpenChange, onOpenSession });

    fireEvent.click(screen.getByTestId('fake-new-agent-panel-template'));

    expect(onOpenSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'lead-session-1',
        agentDir: '/work/project-one',
        title: '项目负责人',
      }),
      expect.objectContaining({
        id: 'project-1',
        path: '/work/project-one',
      }),
    );
    expect(onNewAgentPanelOpenChange).toHaveBeenCalledWith(false);
  });

  it('still shows the search trigger outside the desktop app, disabled', () => {
    mocks.forcedRail = false;
    mocks.isTauri = false;
    const { container } = renderSidebar();

    const search = screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) });
    expect(container.querySelector('[data-global-sidebar-search-bar]')).toBeNull();
    expect(container.querySelector('[data-global-sidebar-workspace-header]')).toContainElement(search);
    expect(search).toBeDisabled();
    expect(search).toHaveAttribute('title', String(i18n.t('settings:about.desktopOnly')));
  });

  it('renders the redesigned C3 primary nav (meeting hero + tasks/knowledge cards + Plan A project management card) without teamOffice and adapts cleanly to rail mode', () => {
    mocks.forcedRail = false;
    const onOpenMeeting = vi.fn();
    const onOpenTaskCenter = vi.fn();
    const onOpenKnowledge = vi.fn();
    const onOpenProjectManagement = vi.fn();

    const { container, rerender } = renderSidebar({
      activeTab: meetingTab,
      onOpenMeeting,
      onOpenTaskCenter,
      onOpenKnowledge,
      onOpenProjectManagement,
      projectManagementAlertCount: 3,
    });

    const primaryNav = container.querySelector<HTMLElement>('[data-global-sidebar-primary-nav]')!;
    expect(primaryNav.querySelector('[data-global-sidebar-nav-tray]')).not.toBeNull();
    expect(within(primaryNav).queryByRole('button', { name: String(i18n.t('app:globalSidebar.teamOffice')) })).toBeNull();

    // Active meeting tab syncs the top segmented switch directly to meeting mode (aria-current="page").
    const modeSwitchOnMeeting = primaryNav.querySelector<HTMLElement>('[data-global-sidebar-mode-switch]')!;
    expect(modeSwitchOnMeeting).toHaveClass('global-sidebar-mode-segmented');
    expect(modeSwitchOnMeeting).toHaveAttribute('data-workspace-mode', 'meeting');
    const meetingTabOnMeeting = primaryNav.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-tab="meeting"]')!;
    expect(meetingTabOnMeeting).toHaveAttribute('aria-selected', 'true');
    expect(meetingTabOnMeeting).toHaveAttribute('aria-current', 'page');

    // Switching to launcher resets mode switch to chat, and clicking "会议" triggers onOpenMeeting.
    rerender(sidebar({
      activeTab: launcherTab,
      onOpenMeeting,
      onOpenTaskCenter,
      onOpenKnowledge,
      onOpenProjectManagement,
      projectManagementAlertCount: 3,
      runningTaskCount: 2,
      knowledgeItemCount: 24,
    }));
    const meetingTabBtn = primaryNav.querySelector<HTMLButtonElement>('[data-global-sidebar-mode-tab="meeting"]')!;
    expect(meetingTabBtn).toHaveAttribute('aria-selected', 'false');
    expect(meetingTabBtn).not.toHaveAttribute('aria-current');
    fireEvent.click(meetingTabBtn);
    expect(onOpenMeeting).toHaveBeenCalledTimes(1);

    const cardsStream = primaryNav.querySelector<HTMLElement>('[data-global-sidebar-nav-cards]')!;
    expect(cardsStream).toHaveClass('global-sidebar-nav-stream', 'mt-[11px]');
    const rows = cardsStream.querySelectorAll(':scope > .global-sidebar-nav-row');
    expect(rows).toHaveLength(4);
    rows.forEach((row) => {
      expect(row).not.toHaveClass('text-sm');
      const icon = row.querySelector('.global-sidebar-nav-row-icon');
      expect(icon).not.toHaveClass('h-4');
      expect(icon).not.toHaveClass('w-4');
    });
    const metadata = cardsStream.querySelectorAll('.global-sidebar-nav-meta');
    expect(metadata).toHaveLength(3);
    metadata.forEach((meta) => expect(meta).not.toHaveClass('text-xs'));
    expect(cardsStream.querySelector('.global-sidebar-nav-dot-accent')).toBeVisible();
    expect(cardsStream.querySelector('.global-sidebar-nav-dot-success')).toBeVisible();
    // A3 Directory Stream fixed order: 创建会话 -> 项目管理 -> 定时任务 -> 知识中心
    expect(
      Array.from(cardsStream.querySelectorAll<HTMLElement>('[data-global-sidebar-nav-card]')).map(
        (el) => el.getAttribute('data-global-sidebar-nav-card'),
      ),
    ).toEqual(['create-session', 'project-management', 'tasks', 'knowledge']);

    const createSessionRow = within(cardsStream).getByRole('button', { name: String(i18n.t('app:globalSidebar.createSession')) });
    expect(createSessionRow).toHaveClass('global-sidebar-nav-row', 'is-create');
    expect(createSessionRow.querySelector('[data-global-sidebar-create-target]')?.textContent).toBe(
      String(i18n.t('app:globalSidebar.defaultTeamFallback')),
    );

    const tasksCard = within(cardsStream).getByRole('button', { name: String(i18n.t('app:globalSidebar.tasks')) });
    expect(tasksCard).toHaveClass('global-sidebar-nav-row');
    expect(tasksCard).toHaveAttribute('title', String(i18n.t('app:globalSidebar.tasks')));
    expect(tasksCard.querySelector('[data-global-sidebar-tasks-badge]')?.textContent).toBe('2');
    fireEvent.click(tasksCard);
    expect(onOpenTaskCenter).toHaveBeenCalledTimes(1);

    expect(
      within(cardsStream).queryByRole('button', { name: String(i18n.t('app:globalSidebar.createTask')) }),
    ).toBeNull();

    const knowledgeCard = within(cardsStream).getByRole('button', { name: String(i18n.t('app:globalSidebar.knowledge')) });
    expect(knowledgeCard).toHaveClass('global-sidebar-nav-row');
    expect(knowledgeCard.querySelector('svg.app-icon-memory-brain')).toHaveClass('global-sidebar-nav-row-icon');
    expect(knowledgeCard).toHaveAttribute('title', String(i18n.t('app:globalSidebar.knowledge')));
    expect(knowledgeCard.querySelector('[data-global-sidebar-knowledge-badge]')).toBeNull();
    fireEvent.click(knowledgeCard);
    expect(onOpenKnowledge).toHaveBeenCalledTimes(1);

    const pmCard = within(cardsStream).getByRole('button', {
      name: String(i18n.t('app:globalSidebar.projectManagement')),
    });
    expect(pmCard).toHaveClass('global-sidebar-nav-row');
    expect(pmCard).toHaveAttribute('title', String(i18n.t('app:globalSidebar.projectManagement')));
    expect(pmCard.querySelector('[data-global-sidebar-pm-badge]')?.textContent).toBe('3');
    fireEvent.click(pmCard);
    expect(onOpenProjectManagement).toHaveBeenCalledTimes(1);

    // Active state on taskcenter highlights the tasks row, and zero counts hide all micro-badges.
    rerender(sidebar({
      activeTab: { id: 'tc-tab', view: 'taskcenter', title: 'Tasks' } as Tab,
      onOpenMeeting,
      onOpenTaskCenter,
      onOpenKnowledge,
      onOpenProjectManagement,
      projectManagementAlertCount: 0,
      runningTaskCount: 0,
      knowledgeItemCount: 0,
    }));
    expect(within(primaryNav).getByRole('button', { name: String(i18n.t('app:globalSidebar.tasks')) }))
      .toHaveAttribute('aria-current', 'page');
    expect(primaryNav.querySelector('[data-global-sidebar-pm-badge]')).toBeNull();
    expect(primaryNav.querySelector('[data-global-sidebar-tasks-badge]')).toBeNull();
    expect(primaryNav.querySelector('[data-global-sidebar-knowledge-badge]')).toBeNull();

    // Active state on projectmanagement highlights the Plan A card.
    rerender(sidebar({
      activeTab: { id: 'pm-tab', view: 'projectmanagement', title: 'Projects' } as Tab,
      onOpenMeeting,
      onOpenTaskCenter,
      onOpenKnowledge,
      onOpenProjectManagement,
      projectManagementAlertCount: 2,
    }));
    expect(within(primaryNav).getByRole('button', { name: String(i18n.t('app:globalSidebar.projectManagement')) }))
      .toHaveAttribute('aria-current', 'page');

    // Active state on launcher knowledge mode highlights the knowledge card even after navigationIntent is consumed.
    rerender(sidebar({
      activeTab: { id: 'kb-tab', view: 'launcher', title: 'New Tab', launcherMode: 'knowledge' } as Tab,
      onOpenMeeting,
      onOpenTaskCenter,
      onOpenKnowledge,
      onOpenProjectManagement,
    }));
    expect(within(primaryNav).getByRole('button', { name: String(i18n.t('app:globalSidebar.knowledge')) }))
      .toHaveAttribute('aria-current', 'page');

    // Collapsed rail mode cancels the tray and renders 5 compact icon buttons in A3 order.
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(primaryNav.querySelector('[data-global-sidebar-nav-tray]')).toBeNull();
    expect(primaryNav).toHaveClass('global-sidebar-rail-stack');
    const railButtons = within(primaryNav).getAllByRole('button');
    expect(railButtons.map((btn) => btn.getAttribute('aria-label'))).toEqual([
      String(i18n.t('app:globalSidebar.meeting')),
      String(i18n.t('app:globalSidebar.createSession')),
      String(i18n.t('app:globalSidebar.projectManagement')),
      String(i18n.t('app:globalSidebar.tasks')),
      String(i18n.t('app:globalSidebar.knowledge')),
    ]);
    expect(railButtons[4]).toHaveClass('h-10', 'w-10');
    expect(railButtons[4].querySelector('svg.app-icon-memory-brain')).toHaveClass('h-4', 'w-4');
    fireEvent.click(railButtons[2]);
    expect(onOpenProjectManagement).toHaveBeenCalledTimes(2);
    fireEvent.click(railButtons[3]);
    expect(onOpenTaskCenter).toHaveBeenCalledTimes(2);
    fireEvent.click(railButtons[4]);
    expect(onOpenKnowledge).toHaveBeenCalledTimes(2);
  });

  it('uses instant portaled tooltips for workspace header and row actions', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    renderSidebar({ tabs: [meetingTab], activeTab: meetingTab });
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));

    const addButton = screen.getByRole('button', { name: String(i18n.t('launcher:newAgentPanel.title')) });
    const viewOptionsButton = screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.workspaceViewOptions')) });
    const workspaceRow = workspaceListScope().getByText('Project one').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const newChatButton = within(workspaceRow).getByRole('button', { name: String(i18n.t('app:globalSidebar.newChatHere')) });
    const moreButton = within(workspaceRow).getByRole('button', { name: String(i18n.t('launcher:workspaceCard.more')) });

    expect(Boolean(viewOptionsButton.compareDocumentPosition(addButton) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(moreButton.compareDocumentPosition(newChatButton) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(viewOptionsButton).toHaveAttribute('aria-label', '筛选');
    expect(String(i18n.t('app:globalSidebar.workspaceViewOptions', { lng: 'en-US' }))).toBe('Filter');
    expect(viewOptionsButton.querySelector('.app-icon-list-filter')).toBeInTheDocument();
    expect(viewOptionsButton.querySelector('.app-icon-more')).toBeNull();

    for (const [button, label] of [
      [addButton, String(i18n.t('launcher:newAgentPanel.title'))],
      [viewOptionsButton, '筛选'],
      [newChatButton, '新建成员'],
      [moreButton, '更多'],
    ] as const) {
      expect(button).not.toHaveAttribute('title');
      fireEvent.mouseEnter(button.parentElement!);
      const tip = screen.getByRole('tooltip', { name: label });
      expect(tip).toHaveClass('bg-[var(--button-dark-bg)]/90');
      expect(tip).not.toHaveClass('delay-500', 'transition-opacity');
      expect(button.parentElement).not.toContainElement(tip);
      fireEvent.mouseLeave(button.parentElement!);
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    }
  });

  it('opens a workspace context menu without allowing right-click text selection', () => {
    const workspacePath = 'D:\\work\\project-one';
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: workspacePath });
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));

    const workspaceRow = workspaceListScope().getByText('Project one').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    expect(workspaceRow).toHaveClass('select-none');

    const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 });
    fireEvent(workspaceRow, mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);

    const contextMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    fireEvent(workspaceRow, contextMenu);
    expect(contextMenu.defaultPrevented).toBe(true);
    const pinItem = screen.getByRole('button', { name: String(i18n.t('launcher:workspaceCard.pin')) });
    const menu = pinItem.closest<HTMLElement>('.global-sidebar-nested-layer')!;
    expect(within(menu).getAllByRole('button').map((item) => item.textContent)).toEqual([
      String(i18n.t('launcher:workspaceCard.agentSettings')),
      String(i18n.t('launcher:workspaceCard.openFolder')),
      String(i18n.t('launcher:workspaceCard.pin')),
      String(i18n.t('launcher:workspaceCard.archive')),
      String(i18n.t('launcher:workspaceCard.remove')),
    ]);

    fireEvent.click(within(menu).getByRole('button', {
      name: String(i18n.t('launcher:workspaceCard.openFolder')),
    }));
    expect(mocks.openPathExternal).toHaveBeenCalledWith({
      fullPath: workspacePath,
      workspace: workspacePath,
    });
  });

  it('opens a Session context menu without allowing right-click text selection', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'session-1',
      agentDir: '/work/project-one',
      title: 'Selectable session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expandAllTeamCards();

    const sessionRow = screen.getByText('Selectable session').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    expect(sessionRow).toHaveClass('select-none');

    const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 });
    fireEvent(sessionRow, mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);

    const contextMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    fireEvent(sessionRow, contextMenu);
    expect(contextMenu.defaultPrevented).toBe(true);
    expect(screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.rename')) })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.pin')) })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.copySessionId')) })).toBeInTheDocument();
  });

  it('renames a sidebar Session through the shared dialog with the current title prefilled', async () => {
    const current = {
      id: 'session-rename',
      agentDir: '/work/project-one',
      title: 'Before rename',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    };
    const onRenameSession = vi.fn(async (_sessionId: string, title: string) => ({ ...current, title }));
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push(current);
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar({ onRenameSession });
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expandAllTeamCards();

    const row = screen.getByText('Before rename').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.rename')) }));
    const input = screen.getByLabelText(String(i18n.t('launcher:rightRail.renameDialogLabel')));
    expect(input).toHaveValue('Before rename');
    fireEvent.change(input, { target: { value: 'After rename' } });
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('common:actions.save')) }));

    await vi.waitFor(() => expect(onRenameSession).toHaveBeenCalledWith('session-rename', 'After rename'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it.each([false, true])('shows the persisted user title with duplicate active bindings (reverse=%s)', async reverse => {
    mocks.isTauri = true;
    const time = '2026-07-21T11:59:00.000Z';
    const current = {
      id: 'round-next', agentDir: '/work/round', title: '校对组长', titleSource: 'user' as const,
      createdAt: time, lastActiveAt: time,
    };
    const formal = {
      id: 'emp-a', teamAgentId: 'round-team', name: current.title, activeSessionId: current.id,
      archivedSessionIds: ['round-old'], createdAt: time, updatedAt: time,
    };
    const other = { ...formal, id: current.id, name: 'New Chat', archivedSessionIds: [] };
    const rows = reverse ? [other, formal] : [formal, other];
    mocks.invoke.mockImplementation(async (cmd: string): Promise<unknown> =>
      cmd === 'cmd_list_employees' ? rows : undefined);
    mocks.projects.push({ id: 'round-team', agentId: 'round-team', name: '校对团队', path: current.agentDir });
    mocks.taskData.sessions.push(current, { ...current, id: 'round-unrelated' });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1, preferredMode: 'rail', collapsedWorkspaceKeys: [], showAutomationSessions: true, sessionView: 'all',
    }));
    const tab: Tab = { id: 'round-tab', view: 'chat', sessionId: current.id, agentDir: current.agentDir,
      title: current.title, sidecarConfigDisposition: 'adopt' };
    renderSidebar({ tabs: [tab], activeTab: tab, activeWorkspacePath: current.agentDir });
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expandAllTeamCards();
    // aria-current is assigned by activeTab.sessionId, independently of the rendered title.
    const active = '[data-global-sidebar-session-row][aria-current="page"]';
    async function checkRows() {
      await act(async () => { await vi.advanceTimersByTimeAsync(32); });
      const target = document.querySelector(active);
      expect(document.querySelectorAll(active)).toHaveLength(1);
      expect(target).toBeVisible();
      expect(document.querySelector('[data-global-sidebar-session-row]:not([aria-current])'))
        .toHaveTextContent(current.title);
      expect.soft(target).toHaveTextContent(current.title);
      expect.soft(target).not.toHaveTextContent(other.name);
    }
    await checkRows();
    const calls = () => mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_list_employees').length;
    const before = calls();
    expect(before).toBeGreaterThan(0);
    await act(async () => {
      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.SESSION_TITLE_CHANGED, {
        detail: { sessionId: current.id, title: current.title },
      }));
      await Promise.resolve();
    });
    await checkRows();
    expect(calls()).toBeGreaterThan(before);
  });

  it('renames an employee-bound sidebar row immediately with displayed employee name prefilled and survives listEmployees reload', async () => {
    mocks.isTauri = true;
    const storedEmployee = {
      id: 'session-butler',
      teamAgentId: 'team-butlers',
      name: '邮箱管家身份确认与报到',
      activeSessionId: 'session-butler',
      archivedSessionIds: [],
      createdAt: '2026-12-08T10:45:13.194Z',
      updatedAt: '2026-12-08T10:45:23.511Z',
    };
    mocks.invoke.mockImplementation(async (cmd: string): Promise<unknown> => {
      if (cmd === 'cmd_list_employees') return [{ ...storedEmployee }];
      return undefined;
    });

    const current = {
      id: 'session-butler',
      agentDir: '/work/butlers',
      title: '旧会话标题',
      createdAt: '2026-12-08T10:45:13.194Z',
      lastActiveAt: '2026-12-08T10:45:23.511Z',
    };
    const onRenameSession = vi.fn(async (_sessionId: string, title: string) => {
      storedEmployee.name = title;
      return { ...current, title, titleSource: 'user' as const };
    });

    mocks.projects.push({ id: 'team-butlers', agentId: 'team-butlers', name: '管家团队', path: '/work/butlers' });
    mocks.taskData.sessions.push(current);
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));

    renderSidebar({ onRenameSession });
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expandAllTeamCards();
    await act(async () => {
      await Promise.resolve();
    });

    const row = screen.getByText('邮箱管家身份确认与报到')
      .closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.rename')) }));
    const input = screen.getByLabelText(String(i18n.t('launcher:rightRail.renameDialogLabel')));
    expect(input).toHaveValue('邮箱管家身份确认与报到');

    fireEvent.change(input, { target: { value: '邮箱管家' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: String(i18n.t('common:actions.save')) }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onRenameSession).toHaveBeenCalledWith('session-butler', '邮箱管家');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText('邮箱管家')).toBeInTheDocument();
    expect(screen.queryByText('邮箱管家身份确认与报到')).not.toBeInTheDocument();

    // External rename event (e.g. from Chat header or roster tab) also refreshes sidebar immediately
    storedEmployee.name = '首席邮箱管家';
    await act(async () => {
      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.SESSION_TITLE_CHANGED, {
        detail: { sessionId: 'session-butler', title: '首席邮箱管家' },
      }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText('首席邮箱管家')).toBeInTheDocument();
  });

  it('keeps the leader and desktop peers, without promoting group history to sidebar rows', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    const base = { agentDir: '/work/project-one', createdAt: '', lastActiveAt: '2026-09-02T12:00:00.000Z' };
    const origin = { kind: 'agent-channel', surface: 'channel_message' };
    mocks.taskData.sessions.push(
      { ...base, id: 'dm', title: 'Leader', origin, source: 'wecom_private' },
      { ...base, id: 'g', title: 'Group A', origin, source: 'wecom_group' },
      { ...base, id: 'g2', title: 'Group B', origin: { ...origin, imGroup: true } },
      { ...base, id: 'manual', title: 'Manual', origin: { kind: 'desktop', surface: 'launcher_input' } },
    );
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expandAllTeamCards();
    const titles = Array.from(document.querySelectorAll('[data-global-sidebar-session-title]'))
      .map(element => element.textContent);
    expect(titles.sort()).toEqual(['Leader', 'Manual']);
    expect(mocks.taskData.sessions).toHaveLength(4);
  });

  it('keeps pinned Sessions ahead of recency and orders later pins first', () => {
    const ordered = sortWorkspaceSessions([
      { id: 'recent', agentDir: '/work', title: 'Recent', createdAt: '', lastActiveAt: '2026-09-02T12:00:00.000Z' },
      { id: 'pin-old', agentDir: '/work', title: 'Old pin', createdAt: '', lastActiveAt: '2026-01-01T00:00:00.000Z', pinnedAt: '2026-09-02T08:00:00.000Z' },
      { id: 'pin-new', agentDir: '/work', title: 'New pin', createdAt: '', lastActiveAt: '2025-01-01T00:00:00.000Z', pinnedAt: '2026-09-02T09:00:00.000Z' },
      { id: 'older', agentDir: '/work', title: 'Older', createdAt: '', lastActiveAt: '2026-09-01T12:00:00.000Z' },
    ]);

    expect(ordered.map((session) => session.id)).toEqual(['pin-new', 'pin-old', 'recent', 'older']);
  });

  it('places running sessions ahead of idle sessions while preserving pin priority and recency order within each group', () => {
    const activity = new Map<string, SessionActivity>([
      ['run-older', 'running'],
      ['run-newer', 'running'],
      ['idle-waiting', 'waiting_for_user'],
    ]);
    const ordered = sortWorkspaceSessions([
      { id: 'idle-newest', agentDir: '/work', title: 'Idle newest', createdAt: '', lastActiveAt: '2026-09-02T15:00:00.000Z' },
      { id: 'idle-waiting', agentDir: '/work', title: 'Idle waiting', createdAt: '', lastActiveAt: '2026-09-02T14:00:00.000Z' },
      { id: 'run-older', agentDir: '/work', title: 'Run older', createdAt: '', lastActiveAt: '2026-09-02T10:00:00.000Z' },
      { id: 'pin-idle', agentDir: '/work', title: 'Pin idle', createdAt: '', lastActiveAt: '2026-01-01T00:00:00.000Z', pinnedAt: '2026-09-02T08:00:00.000Z' },
      { id: 'run-newer', agentDir: '/work', title: 'Run newer', createdAt: '', lastActiveAt: '2026-09-02T12:00:00.000Z' },
    ], activity);

    expect(ordered.map((session) => session.id)).toEqual([
      'pin-idle',
      'run-newer',
      'run-older',
      'idle-newest',
      'idle-waiting',
    ]);
  });

  it('orders running agents ahead of idle agents under lead and pinned rows and re-sorts live on status change', async () => {
    const baseMs = Date.now();
    const minutesAgo = (mins: number) => new Date(baseMs - mins * 60_000).toISOString();
    const nowIso = minutesAgo(0);
    mocks.forcedRail = false;
    mocks.isTauri = true;
    mocks.projects.push({ id: 'project-team', agentId: 'agent-team', name: 'Alpha Team', path: '/work/alpha' });
    mocks.taskData.sessions.push(
      { id: 'sess-lead', agentDir: '/work/alpha', title: '项目负责人', createdAt: nowIso, lastActiveAt: minutesAgo(60) },
      { id: 'sess-pinned', agentDir: '/work/alpha', title: '星标置顶', createdAt: nowIso, lastActiveAt: minutesAgo(50), favorite: true, pinnedAt: minutesAgo(50) },
      { id: 'sess-idle-latest', agentDir: '/work/alpha', title: '空闲最新', createdAt: nowIso, lastActiveAt: minutesAgo(1) },
      { id: 'sess-run-early', agentDir: '/work/alpha', title: '运行较早', createdAt: nowIso, lastActiveAt: minutesAgo(30) },
      { id: 'sess-run-late', agentDir: '/work/alpha', title: '运行较新', createdAt: nowIso, lastActiveAt: minutesAgo(15) },
    );
    mocks.invoke.mockImplementation((async (cmd: string) => {
      if (cmd === 'cmd_list_employees') {
        return [
          {
            id: 'emp-lead',
            teamAgentId: 'agent-team',
            name: '项目负责人',
            roleTitle: '负责人',
            activeSessionId: 'sess-lead',
            archivedSessionIds: [],
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          {
            id: 'emp-pinned',
            teamAgentId: 'agent-team',
            name: '星标置顶',
            roleTitle: '执行智能体',
            activeSessionId: 'sess-pinned',
            archivedSessionIds: [],
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          {
            id: 'emp-idle-latest',
            teamAgentId: 'agent-team',
            name: '空闲最新',
            roleTitle: '执行智能体',
            activeSessionId: 'sess-idle-latest',
            archivedSessionIds: [],
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          {
            id: 'emp-run-early',
            teamAgentId: 'agent-team',
            name: '运行较早',
            roleTitle: '执行智能体',
            activeSessionId: 'sess-run-early',
            archivedSessionIds: [],
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          {
            id: 'emp-run-late',
            teamAgentId: 'agent-team',
            name: '运行较新',
            roleTitle: '执行智能体',
            activeSessionId: 'sess-run-late',
            archivedSessionIds: [],
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ];
      }
      return undefined;
    }) as never);
    mocks.activity = new Map([
      ['sess-run-early', 'running'],
      ['sess-run-late', 'running'],
    ]);
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));

    const view = renderSidebar();
    expandAllTeamCards();
    await act(async () => {
      await Promise.resolve();
    });
    const readOrder = () => Array.from(document.querySelectorAll('[data-global-sidebar-session-title]'))
      .map((element) => element.textContent);

    expect(readOrder()).toEqual(['项目负责人', '星标置顶', '运行较新', '运行较早', '空闲最新']);

    // When '运行较新' finishes running and becomes idle, it automatically drops behind '运行较早' and '空闲最新'.
    mocks.activity = new Map([['sess-run-early', 'running']]);
    view.rerender(sidebar());

    expect(readOrder()).toEqual(['项目负责人', '星标置顶', '运行较早', '空闲最新', '运行较新']);
  });

  it('keeps pinned favorites first without leaking non-favorites into the favorites view', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push(
      { id: 'favorite-recent', agentDir: '/work/project-one', title: 'Favorite recent', createdAt: '', lastActiveAt: '2026-09-02T12:00:00.000Z', favorite: true },
      { id: 'favorite-pin-old', agentDir: '/work/project-one', title: 'Favorite pin old', createdAt: '', lastActiveAt: '2026-01-01T00:00:00.000Z', favorite: true, pinnedAt: '2026-09-02T08:00:00.000Z' },
      { id: 'favorite-pin-new', agentDir: '/work/project-one', title: 'Favorite pin new', createdAt: '', lastActiveAt: '2025-01-01T00:00:00.000Z', favorite: true, pinnedAt: '2026-09-02T09:00:00.000Z' },
      { id: 'non-favorite-pin', agentDir: '/work/project-one', title: 'Non favorite pin', createdAt: '', lastActiveAt: '2026-09-02T13:00:00.000Z', pinnedAt: '2026-09-02T10:00:00.000Z' },
    );
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'favorites',
    }));
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expandAllTeamCards();

    const titles = Array.from(document.querySelectorAll('[data-global-sidebar-session-title]'))
      .map((element) => element.textContent);
    expect(titles).toEqual(['Favorite pin new', 'Favorite pin old', 'Favorite recent']);
    expect(screen.queryByText('Non favorite pin')).not.toBeInTheDocument();
    expect(screen.getAllByRole('img', { name: String(i18n.t('launcher:rightRail.pinned')) })).toHaveLength(2);
  });

  it('persists a sidebar pin intent and publishes the canonical Session response', async () => {
    const current = {
      id: 'session-pin',
      agentDir: '/work/project-one',
      title: 'Pin me',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    };
    const updated = { ...current, pinnedAt: '2026-09-02T08:00:00.000Z' };
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push(current);
    mocks.updateSession.mockResolvedValue(updated);
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expandAllTeamCards();

    const row = screen.getByText('Pin me').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.pin')) }));

    await vi.waitFor(() => expect(mocks.updateSession).toHaveBeenCalledWith('session-pin', { pinned: true }));
    expect(mocks.taskData.actions.beginSessionMetadataMutation).toHaveBeenCalledWith('session-pin');
    expect(mocks.taskData.actions.applySessionMetadata).toHaveBeenCalledWith(updated, 1);
  });

  it('shows a truncated Session title only after a one-second hover', () => {
    const title = 'A very long historical conversation title that cannot fit in the sidebar';
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'session-1',
      agentDir: '/work/project-one',
      title,
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expandAllTeamCards();

    const trigger = document.querySelector<HTMLElement>('[data-global-sidebar-session-title]')!;
    expect(trigger).not.toHaveTextContent(title);
    expect(trigger.textContent).toMatch(/\.\.\.$/);
    Object.defineProperty(trigger, 'clientWidth', { configurable: true, value: 360 });
    Object.defineProperty(trigger, 'scrollWidth', { configurable: true, value: 200 });
    fireEvent.pointerEnter(trigger);
    act(() => vi.advanceTimersByTime(999));
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole('tooltip')).toHaveTextContent(title);
  });

  it('routes sidebar Session deletion through the App-owned lifecycle capability', async () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'deletable-session',
      agentDir: '/work/project-one',
      title: 'Deletable session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expandAllTeamCards();

    const row = screen.getByText('Deletable session').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    fireEvent.click(within(row).getByRole('button', { name: String(i18n.t('launcher:rightRail.more')) }));
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.delete')) }));

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '删除' }));
      await Promise.resolve();
    });

    expect(mocks.deleteSession).toHaveBeenCalledWith('deletable-session');
    expect(mocks.toast.success).toHaveBeenCalledWith(String(i18n.t('launcher:rightRail.deleted')));
  });

  it('lets the Rust authority decide protected sidebar deletion and explains its refusal', async () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'protected-session',
      agentDir: '/work/project-one',
      title: 'Protected session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    mocks.taskData.deleteProtectedSessionIds.add('protected-session');
    mocks.deleteSession.mockResolvedValue({ deleted: false, reason: 'in-use' });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expandAllTeamCards();

    const row = screen.getByText('Protected session').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    fireEvent.click(within(row).getByRole('button', { name: String(i18n.t('launcher:rightRail.more')) }));
    const deleteButton = screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.delete')) });
    expect(deleteButton).not.toBeDisabled();
    fireEvent.click(deleteButton);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '删除' }));
      await Promise.resolve();
    });

    expect(mocks.deleteSession).toHaveBeenCalledWith('protected-session');
    expect(mocks.toast.warning).toHaveBeenCalledWith(String(i18n.t('launcher:rightRail.deleteBlockedByOwner')));
  });

  it('copies the Session ID from the Session resource menu', async () => {
    const sessionId = '642ea003-5219-4af7-a812-a9812d6e79de';
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: sessionId,
      agentDir: '/work/project-one',
      title: 'Copyable session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expandAllTeamCards();

    const sessionRow = screen.getByText('Copyable session').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    fireEvent.click(within(sessionRow).getByRole('button', { name: String(i18n.t('launcher:rightRail.more')) }));
    const copyButton = screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.copySessionId')) });
    const menu = copyButton.closest<HTMLElement>('.global-sidebar-nested-layer')!;
    const menuButtons = within(menu).getAllByRole('button');
    expect(menuButtons[0]).toBe(copyButton);
    expect(menuButtons[1]).toHaveAccessibleName(String(i18n.t('launcher:rightRail.rename')));

    await act(async () => {
      fireEvent.click(copyButton);
      await Promise.resolve();
    });

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(`SessionID: ${sessionId}`);
    expect(mocks.toast.success).toHaveBeenCalledWith(String(i18n.t('launcher:rightRail.copySessionIdSuccess')));
  });

  it('reserves tooltips for non-workspace rail actions', () => {
    renderSidebar();

    expect(screen.queryByRole('tooltip', { name: '团队管理' })).not.toBeInTheDocument();
    const taskButton = screen.getByRole('button', { name: '自动化任务' });
    fireEvent.mouseEnter(taskButton.parentElement!);
    const taskTip = screen.getByRole('tooltip', { name: '自动化任务' });
    expect(taskTip).toHaveClass('bg-[var(--button-dark-bg)]/90');
    expect(taskTip).not.toHaveClass('delay-500', 'transition-opacity');

    fireEvent.mouseLeave(taskButton.parentElement!);
  });

  it('renders the tasks card symmetrically without the inline + create-task button', () => {
    mocks.forcedRail = false;
    window.localStorage.setItem(
      GLOBAL_SIDEBAR_PREFERENCE_KEY,
      JSON.stringify({
        version: 1,
        preferredMode: 'expanded',
        collapsedWorkspaceKeys: [],
        showAutomationSessions: true,
        sessionView: 'all',
      }),
    );
    renderSidebar();

    expect(screen.queryByRole('button', { name: '创建任务' })).toBeNull();
    expect(screen.getByRole('button', { name: '自动化任务' })).toHaveClass('global-sidebar-nav-row');
  });

  it('keeps the workspace surface open when Session navigation is rejected', async () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'rejected-session',
      agentDir: '/work/project-one',
      title: 'Rejected session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    const onOpenSession = vi.fn(async () => false);
    renderSidebar({ onOpenSession });
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expandAllTeamCards();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Rejected session/ }));
    });

    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('region', { name: '团队管理' })).toBeInTheDocument();
  });

  it('keeps the workspace surface open when Session navigation throws', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'failed-session',
      agentDir: '/work/project-one',
      title: 'Failed session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    const onOpenSession = vi.fn(async () => {
      throw new Error('navigation failed');
    });
    renderSidebar({ onOpenSession });
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expandAllTeamCards();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Failed session/ }));
    });

    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('region', { name: '团队管理' })).toBeInTheDocument();
    expect(errorSpy).toHaveBeenCalledWith(
      '[GlobalSidebar] Failed to open Session:',
      expect.any(Error),
    );
    errorSpy.mockRestore();
  });

  it('closes the workspace surface when the authoritative active Tab changes', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    const view = renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expect(screen.getByRole('region', { name: '团队管理' })).toBeInTheDocument();

    const activeSessionTab: Tab = {
      id: 'active-session-tab',
      agentDir: '/work/project-one',
      sessionId: 'active-session',
      view: 'chat',
      title: 'Active Session',
      sidecarConfigDisposition: 'adopt',
    };
    view.rerender(sidebar({
      tabs: [launcherTab, activeSessionTab],
      activeTab: activeSessionTab,
      activeWorkspacePath: '/work/project-one',
    }));

    expect(screen.queryByRole('region', { name: '团队管理' })).not.toBeInTheDocument();
  });

  it('does not let an old Session completion close a newly reopened flyout', async () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'slow-session',
      agentDir: '/work/project-one',
      title: 'Slow session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    let resolveOpen!: (opened: boolean) => void;
    const onOpenSession = vi.fn(() => new Promise<boolean>((resolve) => {
      resolveOpen = resolve;
    }));
    const view = renderSidebar({ onOpenSession });
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expandAllTeamCards();
    fireEvent.click(screen.getByRole('button', { name: /Slow session/ }));

    const activeSessionTab: Tab = {
      id: 'slow-session-tab',
      agentDir: '/work/project-one',
      sessionId: 'slow-session',
      view: 'chat',
      title: 'Slow session',
      sidecarConfigDisposition: 'pending',
    };
    view.rerender(sidebar({
      tabs: [launcherTab, activeSessionTab],
      activeTab: activeSessionTab,
      activeWorkspacePath: '/work/project-one',
      onOpenSession,
    }));
    expect(screen.queryByRole('region', { name: '团队管理' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expect(screen.getByRole('region', { name: '团队管理' })).toBeInTheDocument();

    await act(async () => {
      resolveOpen(true);
      await Promise.resolve();
    });

    expect(screen.getByRole('region', { name: '团队管理' })).toBeInTheDocument();
  });

  it('does not let an old workspace completion close a newly reopened flyout', async () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    let resolveOpen!: (opened: boolean) => void;
    const onNewTaskInWorkspace = vi.fn(() => new Promise<boolean>((resolve) => {
      resolveOpen = resolve;
    }));
    const view = renderSidebar({ tabs: [meetingTab], activeTab: meetingTab, onNewTaskInWorkspace });
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    fireEvent.click(screen.getByText('Project one').closest('[data-global-sidebar-workspace-row]')!);

    const nextLauncherTab: Tab = {
      id: 'next-launcher-tab',
      view: 'launcher',
      title: 'Launcher',
      launcherWorkspacePath: '/work/project-one',
    };
    view.rerender(sidebar({
      tabs: [launcherTab, nextLauncherTab],
      activeTab: nextLauncherTab,
      activeWorkspacePath: '/work/project-one',
      onNewTaskInWorkspace,
    }));
    expect(screen.queryByRole('region', { name: '团队管理' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expect(screen.getByRole('region', { name: '团队管理' })).toBeInTheDocument();

    await act(async () => {
      resolveOpen(true);
      await Promise.resolve();
    });

    expect(mocks.touchProject).toHaveBeenCalledWith('project-1');
    expect(screen.getByRole('region', { name: '团队管理' })).toBeInTheDocument();
  });

  it('keeps rail expand, search and notification mounted across manual modes and replaces the rail website entry', () => {
    mocks.forcedRail = false;
    mocks.isTauri = true;
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    const first = renderSidebar();
    const navigation = screen.getByRole('complementary', { name: String(i18n.t('app:globalSidebar.navigation')) });
    expect(navigation).toHaveAttribute('data-global-sidebar-mode', 'rail');
    expect(navigation).not.toHaveAttribute('data-global-sidebar-motion');
    expect(navigation).toHaveAttribute('data-global-sidebar-tabbar-toggle', 'true');
    expect(navigation).toHaveClass('[--global-sidebar-surface:var(--global-sidebar-bg)]');
    expect(navigation).not.toHaveClass('bg-[var(--global-sidebar-bg)]');
    expect(navigation).not.toHaveClass('bg-[var(--paper)]', 'bg-[var(--paper-elevated)]', 'border-r');
    expect(navigation).not.toHaveClass('border-[var(--line)]');
    const brandIcon = navigation.querySelector('[data-global-sidebar-brand-icon]');
    const brand = navigation.querySelector('[data-global-sidebar-brand]');
    const brandName = navigation.querySelector('[data-global-sidebar-brand-name]');
    const brandRow = navigation.querySelector('[data-global-sidebar-brand-row]');
    const search = screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) });
    const settings = screen.getByRole('button', { name: '设置' });
    const primaryNav = navigation.querySelector('[data-global-sidebar-primary-nav]');
    const workspaceRail = navigation.querySelector('[data-global-sidebar-workspace-rail]');
    const footerActions = navigation.querySelector('[data-global-sidebar-footer-actions]');
    expect(brandIcon).not.toBeNull();
    expect(brand).toHaveClass('w-10', 'overflow-hidden');
    expect(brand).toHaveAttribute('inert');
    expect(brand).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByRole('img', { name: 'AgenTeam' })).not.toBeInTheDocument();
    expect(brandRow).toContainElement(search);
    expect(primaryNav).not.toContainElement(search);
    expect(brandName).toHaveAttribute('aria-hidden', 'true');
    expect(brandRow).toHaveClass('global-sidebar-brand-row');
    expect(primaryNav).toHaveClass('global-sidebar-rail-stack');
    expect(primaryNav).not.toHaveClass('items-center', 'px-2', 'border-t', 'space-y-1');
    expect(workspaceRail).toHaveClass('global-sidebar-rail-stack');
    expect(workspaceRail).not.toHaveClass('items-center', 'px-2', 'border-t', 'border-[var(--line-subtle)]');
    expect(footerActions).toHaveClass('global-sidebar-rail-stack');
    expect(footerActions).not.toHaveClass('items-center', 'px-2', 'space-y-1', 'border-t', 'border-[var(--line-subtle)]');
    const expand = screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.expand')) });
    expect(navigation).toHaveAttribute('data-global-sidebar-toggle-visible', 'true');
    expect(expand).toHaveAttribute('data-global-sidebar-toggle');
    expect(expand).not.toHaveAttribute('title');
    const toggleSlot = expand.closest('.absolute');
    expect(toggleSlot).toHaveClass('left-[var(--global-sidebar-toggle-left)]');
    expect(expand.querySelector('[data-global-sidebar-toggle-icon]')).toHaveClass('app-icon-sidebar');
    fireEvent.mouseEnter(expand.parentElement!);
    expect(screen.getByRole('tooltip', { name: String(i18n.t('app:globalSidebar.expand')) }))
      .toHaveClass('bg-[var(--button-dark-bg)]/90');
    fireEvent.click(expand);
    expect(navigation.querySelector('[data-global-sidebar-toggle]')).toBeNull();
    expect(navigation).toHaveAttribute('data-global-sidebar-toggle-visible', 'false');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(navigation).toHaveAttribute('data-global-sidebar-mode', 'expanded');
    expect(navigation).toHaveAttribute('data-global-sidebar-motion', 'expand');
    expect(navigation).toHaveAttribute('data-global-sidebar-motion-source', 'button');
    expect(navigation).toHaveAttribute('data-global-sidebar-tabbar-toggle', 'false');
    expect(navigation.querySelector('[data-global-sidebar-brand-icon]')).toBe(brandIcon);
    expect(navigation.querySelector('[data-global-sidebar-brand]')).toBe(brand);
    expect(brand).not.toHaveClass('w-10', 'overflow-hidden');
    expect(brand).not.toHaveAttribute('inert');
    expect(brand).toHaveAttribute('aria-hidden', 'false');
    // Expanded search is the bar under the brand; the brand-row icon stays mounted but inert.
    expect(brandRow?.querySelector('[data-global-sidebar-search-trigger]')).toBe(search);
    expect(search).toHaveAttribute('aria-hidden', 'true');
    expect(search).toHaveAttribute('inert');
    expect(screen.getByRole('button', { name: '设置' })).toBe(settings);
    expect(navigation.querySelector('[data-global-sidebar-brand-row]')).toBe(brandRow);
    expect(brandRow).toHaveClass('h-14');
    expect(navigation.querySelector('[data-global-sidebar-primary-nav]')).not.toHaveClass('global-sidebar-rail-stack');
    expect(navigation.querySelector('[data-global-sidebar-primary-nav]')).toHaveClass('px-3', 'pb-0', 'pt-0');
    expect(navigation.querySelector('[data-global-sidebar-nav-tray]')).toHaveClass('flex-col');
    expect(navigation.querySelector('[data-global-sidebar-divider]')).toHaveClass('mt-2');
    expect(navigation.querySelector('[data-global-sidebar-workspace-rail]')).not.toBeInTheDocument();
    expect(navigation.querySelector('[data-global-sidebar-workspace-region]')).not.toHaveClass('border-t', 'border-[var(--line-subtle)]');
    expect(navigation.querySelector('[data-global-sidebar-footer-actions]')).not.toHaveClass('global-sidebar-rail-stack');
    expect(within(brandName as HTMLElement).getByRole('img', { name: 'AgenTeam' })).toBeInTheDocument();
    expect(brandName?.querySelector('.agenteam-wordmark-tail')).toHaveTextContent('M');
    expect(brandName).toHaveClass('theme-product-wordmark', 'text-sm', 'font-medium');
    expect(brandName).not.toHaveClass('font-semibold', 'tracking-wide', 'theme-launcher-hero-title');
    expect(brandName).toHaveAttribute('aria-hidden', 'false');

    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(navigation).toHaveAttribute('data-global-sidebar-mode', 'rail');
    expect(navigation).toHaveAttribute('data-global-sidebar-motion', 'collapse');
    expect(navigation).toHaveAttribute('data-global-sidebar-motion-source', 'button');
    expect(brand).toHaveAttribute('inert');
    expect(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) })).toBe(search);
    expect(screen.getByRole('button', { name: '设置' })).toBe(settings);
    expect(navigation.querySelector('[data-global-sidebar-workspace-region]'))
      .toHaveAttribute('aria-hidden', 'true');
    expect(navigation.querySelector('[data-global-sidebar-workspace-rail]')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.expand')) }));
    expect(navigation).toHaveAttribute('data-global-sidebar-mode', 'expanded');
    expect(navigation).toHaveAttribute('data-global-sidebar-motion', 'expand');
    act(() => { vi.advanceTimersByTime(260); });
    expect(navigation.querySelector('[data-global-sidebar-workspace-region]')).toBeInTheDocument();
    const headerSearch = screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) });
    expect(headerSearch).not.toBe(search);
    expect(navigation.querySelector('[data-global-sidebar-search-bar]')).toBeNull();
    expect(navigation.querySelector('[data-global-sidebar-workspace-header]')).toContainElement(headerSearch);
    expect(search).toHaveAttribute('aria-hidden', 'true');

    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    act(() => { vi.advanceTimersByTime(260); });
    expect(navigation.querySelector('[data-global-sidebar-workspace-region]')).not.toBeInTheDocument();
    first.unmount();

    mocks.forcedRail = true;
    renderSidebar();
    expect(screen.queryByRole('button', { name: String(i18n.t('app:globalSidebar.expand')) })).not.toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'AgenTeam' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) })).toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: String(i18n.t('app:globalSidebar.navigation')) }))
      .toHaveAttribute('data-global-sidebar-toggle-visible', 'false');
  });

  it('keeps compact geometry and stable workspace weight across selection and menus', () => {
    mocks.forcedRail = false;
    mocks.projects.push(
      { id: 'project-1', name: 'Project one', path: '/work/project-one' },
      { id: 'project-2', name: 'Project two', path: '/work/project-two' },
    );
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: ['/work/project-one', '/work/project-two'],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar({ tabs: [meetingTab], activeTab: meetingTab, activeWorkspacePath: '/work/project-one' });

    const modeSwitch = document.querySelector<HTMLElement>('[data-global-sidebar-mode-switch]')!;
    expect(modeSwitch).toHaveClass('global-sidebar-mode-segmented');
    for (const label of [
      i18n.t('app:globalSidebar.createSession'),
      i18n.t('app:globalSidebar.projectManagement'),
      i18n.t('app:globalSidebar.tasks'),
      i18n.t('app:globalSidebar.knowledge'),
    ]) {
      const action = screen.getAllByRole('button', { name: String(label) }).find(button => button.hasAttribute('data-global-sidebar-nav-button'))!;
      expect(action).toHaveClass('global-sidebar-nav-row');
    }
    const footerPluginsButton = document.querySelector<HTMLElement>('[data-global-sidebar-plugins-trigger]');
    expect(footerPluginsButton).toHaveClass('sidebar-island-plugins', 'h-[34px]', 'flex-1');

    const activeRow = workspaceListScope().getByText('Project one').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const inactiveRow = screen.getByText('Project two').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const activeTitle = activeRow.querySelector('[data-global-sidebar-workspace-title]');
    const inactiveTitle = inactiveRow.querySelector('[data-global-sidebar-workspace-title]');
    expect(activeRow).toHaveClass('global-sidebar-team-card', 'rounded-xl');
    expect(inactiveRow).toHaveClass('global-sidebar-team-card', 'rounded-xl');
    expect(activeTitle).toHaveClass('font-semibold');
    expect(inactiveTitle).toHaveClass('font-semibold');
    expect(inactiveTitle?.className).not.toContain('group-hover/workspace:font-medium');
    expect(inactiveTitle?.className).not.toContain('group-focus-within/workspace:font-medium');
    const settingsButton = screen.getByRole('button', { name: '设置' });
    expect(settingsButton.querySelector('.global-sidebar-nav-label')).not.toBeInTheDocument();
    expect(settingsButton).toHaveClass('sidebar-island-settings', 'w-[34px]', 'h-[34px]');
    expect(document.querySelector('[data-notification-center-trigger]')).toBeNull();
    const workspaceFade = document.querySelector<HTMLElement>('[data-global-sidebar-workspace-fade]');
    expect(workspaceFade).toHaveClass('pointer-events-none', 'absolute', 'inset-x-0', 'bottom-0', 'h-6');
    expect(workspaceFade?.style.background).toContain('linear-gradient(to bottom');
    expect(workspaceFade?.style.background).toContain('var(--global-sidebar-bg-a0)');
    expect(workspaceFade?.style.background).toContain('var(--global-sidebar-bg)');
    expect(document.querySelector('[role="tree"]')).toHaveClass('pt-2', 'pb-6');
    const workspaceFadeTop = document.querySelector<HTMLElement>('[data-global-sidebar-workspace-fade-top]');
    expect(workspaceFadeTop).toHaveClass('pointer-events-none', 'absolute', 'inset-x-0', 'top-8', 'h-2');
    expect(workspaceFadeTop?.style.background).toContain('linear-gradient(to bottom');
    expect(workspaceFadeTop?.style.background).toContain('var(--global-sidebar-bg)');
    expect(workspaceFadeTop?.style.background).toContain('var(--global-sidebar-bg-a0)');
    const workspaceSectionTitle = screen.getByText(String(i18n.t('app:globalSidebar.workspaceSection')));
    expect(workspaceSectionTitle).toHaveClass('text-sm', 'font-semibold', 'text-[var(--ink)]');
    expect(workspaceSectionTitle).not.toHaveClass('text-xs');
    const workspaceSectionHeader = workspaceSectionTitle.closest('div');
    expect(workspaceSectionHeader).toHaveClass('h-8', 'pl-6', 'pr-2');
    const footerActions = document.querySelector<HTMLElement>('[data-global-sidebar-footer-actions]');
    expect(footerActions).toHaveClass('px-3', 'pt-2', 'pb-2.5');
    const workspaceToggle = inactiveRow.querySelector<HTMLElement>('[data-global-sidebar-team-toggle]');
    const workspaceActions = inactiveRow.querySelector<HTMLElement>('[data-global-sidebar-workspace-actions]');
    expect(inactiveRow).toHaveClass('relative');
    expect(workspaceToggle).toHaveClass('global-sidebar-team-member-pill');
    expect(workspaceActions).toHaveClass('pointer-events-none', 'absolute', 'right-0');
    expect(workspaceActions).toHaveClass('global-sidebar-workspace-actions');

    fireEvent.click(within(inactiveRow).getByRole('button', { name: String(i18n.t('launcher:workspaceCard.more')) }));
    expect(inactiveTitle).toHaveClass('font-semibold');
    expect(inactiveTitle).not.toHaveClass('font-normal');
    expect(inactiveRow).toHaveAttribute('data-menu-open', 'true');
    expect(inactiveRow).not.toHaveAttribute('aria-current');
    expect(activeRow).toHaveAttribute('aria-current', 'page');
  });

  it('animates workspace branches in the expanded sidebar and cancels a pending collapse when reopened', () => {
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'session-1',
      agentDir: '/work/project-one',
      title: 'Animated session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: ['/work/project-one'],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar({ tabs: [meetingTab], activeTab: meetingTab });

    const workspaceRow = workspaceListScope().getByText('Project one').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const workspaceToggle = workspaceRow.querySelector<HTMLButtonElement>('[data-global-sidebar-team-toggle]')!;
    const branch = workspaceRow.nextElementSibling as HTMLElement;
    const toggleChevron = workspaceToggle.querySelector('svg');
    expect(branch).toHaveAttribute('data-global-sidebar-workspace-branch');
    expect(branch).toHaveAttribute('data-state', 'closed');
    expect(workspaceToggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggleChevron).not.toHaveClass('rotate-180');
    expect(screen.queryByText('Animated session')).not.toBeInTheDocument();

    fireEvent.click(workspaceToggle);
    act(() => vi.advanceTimersByTime(16));
    expect(branch).toHaveAttribute('data-state', 'open');
    expect(branch).toHaveClass('grid-rows-[1fr]', 'duration-200', 'motion-reduce:transition-none');
    expect(toggleChevron).toHaveClass('rotate-180');
    expect(branch.querySelector('[data-global-sidebar-team-sublist]')).toHaveClass('global-sidebar-team-sublist');
    expect(screen.getByText('Animated session')).toHaveClass('text-sm');

    fireEvent.click(workspaceToggle);
    expect(branch).toHaveAttribute('data-state', 'closed');
    expect(screen.getByText('Animated session')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(100));
    fireEvent.click(workspaceToggle);
    act(() => vi.advanceTimersByTime(200));

    expect(branch).toHaveAttribute('data-state', 'open');
    expect(screen.getByText('Animated session')).toBeInTheDocument();
  });

  it('opens the global search overlay with one stable lazy-loaded shell', async () => {
    mocks.isTauri = true;
    const { container } = renderSidebar();

    const search = screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) });
    expect(container.querySelector('[data-global-sidebar-brand-row]')).toContainElement(search);
    expect(container.querySelector('[data-global-sidebar-primary-nav]')).not.toContainElement(search);
    fireEvent.click(search);
    expect(search).toHaveAttribute('aria-expanded', 'true');
    const coldPanel = document.querySelector('[data-history-search-overlay-panel]');
    expect(coldPanel).toBeInTheDocument();
    const coldFilters = document.querySelector('[data-history-search-fallback-filters]');
    expect(coldFilters).toHaveTextContent(String(i18n.t('app:historyOverlay.filters.all')));
    expect(coldFilters).toHaveTextContent(String(i18n.t('app:historyOverlay.filters.favorite')));
    expect(document.querySelector('[data-history-search-fallback-compact]')).toBeInTheDocument();

    const backdrop = coldPanel?.parentElement ?? null;
    expect(container).not.toContainElement(backdrop);
    expect(backdrop?.parentElement).toBe(document.body);

    await act(async () => {
      await vi.dynamicImportSettled();
    });

    expect(screen.getByTestId('task-center-overlay')).toBeInTheDocument();
    expect(document.querySelector('[data-history-search-overlay-panel]')).toBe(coldPanel);
  });

  it('keeps account, plugins, and settings mounted in one flex row across mode switches', () => {
    mocks.forcedRail = false;
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    const { container } = renderSidebar();

    const row = container.querySelector('[data-global-sidebar-account-row]')!;
    const account = row.querySelector('[data-global-account-trigger]')!;
    const plugins = row.querySelector('[data-global-sidebar-plugins-trigger]')!;
    const settings = row.querySelector('[data-global-sidebar-settings-trigger]')!;
    expect(account).not.toBeNull();
    expect(plugins).not.toBeNull();
    expect(settings).not.toBeNull();
    expect(row.querySelector('[data-notification-center-trigger]')).toBeNull();
    expect(container.querySelector('.global-sidebar-notification-slot')).toBeNull();

    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(row.querySelector('[data-global-account-trigger]')).toBe(account);
    expect(row.querySelector('[data-global-sidebar-plugins-trigger]')).toBe(plugins);
    expect(row.querySelector('[data-global-sidebar-settings-trigger]')).toBe(settings);
  });

  it('shows search as a bar under the brand, above the primary nav, when expanded', () => {
    mocks.isTauri = true;
    mocks.forcedRail = false;
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    const { container } = renderSidebar();

    const search = screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) });
    const header = container.querySelector('[data-global-sidebar-workspace-header]')!;
    expect(container.querySelector('[data-global-sidebar-search-bar]')).toBeNull();
    expect(header).toContainElement(search);
    expect(container.querySelector('[data-global-sidebar-workspace-region]')).toContainElement(search);
    const headerButtons = [...header.querySelectorAll('button')];
    expect(headerButtons.map((button) => button.getAttribute('aria-label'))).toEqual([
      String(i18n.t('app:globalSidebar.search')),
      String(i18n.t('app:globalSidebar.workspaceViewOptions')),
      String(i18n.t('launcher:newAgentPanel.title')),
    ]);
    for (const button of headerButtons) {
      expect(button).toHaveClass('h-6', 'w-6');
    }
  });

  it('consumes a Tag navigation intent when the search surface closes before content handles it', async () => {
    mocks.isTauri = true;
    const onHistoryTagIntentConsumed = vi.fn();
    renderSidebar({
      historyTagIntent: { id: 41, tag: 'Alpha' },
      onHistoryTagIntentConsumed,
    });

    await act(async () => {
      await vi.dynamicImportSettled();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Close search test overlay' }));
    expect(onHistoryTagIntentConsumed).toHaveBeenCalledWith(41);
  });

  it('does not let an old Session completion close a newly reopened search overlay', async () => {
    mocks.isTauri = true;
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push({
      id: 'slow-search-session',
      agentDir: '/work/project-one',
      title: 'Slow search session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    let resolveOpen!: (opened: boolean) => void;
    const onOpenSession = vi.fn(() => new Promise<boolean>((resolve) => {
      resolveOpen = resolve;
    }));
    renderSidebar({ onOpenSession });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) }));
      await vi.dynamicImportSettled();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Open search session test' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close search test overlay' }));
    expect(screen.queryByTestId('task-center-overlay')).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) }));
      await vi.dynamicImportSettled();
    });
    expect(screen.getByTestId('task-center-overlay')).toBeInTheDocument();

    await act(async () => {
      resolveOpen(true);
      await Promise.resolve();
    });

    expect(screen.getByTestId('task-center-overlay')).toBeInTheDocument();
  });

  it('opens the continuation chain tail for a search hit in an earlier segment', async () => {
    mocks.isTauri = true;
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    const base = { agentDir: '/work/project-one', title: 'Plan', createdAt: '2026-07-20T00:00:00.000Z', lastActiveAt: '2026-07-20T00:00:00.000Z' };
    mocks.taskData.sessions.push({ ...base, id: 'segment-1' });
    const tail = { ...base, id: 'segment-2', continuationOf: { sessionId: 'segment-1', at: '2026-07-20T01:00:00.000Z' } };
    mocks.getSessions = vi.fn(async () => [{ ...base, id: 'segment-1' }, tail]);
    const onOpenSession = vi.fn(async () => true);
    renderSidebar({ onOpenSession });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.search')) }));
      await vi.dynamicImportSettled();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open search session test' }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.getSessions).toHaveBeenCalledWith('/work/project-one', { includeContinued: true });
    expect(onOpenSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'segment-2' }), expect.objectContaining({ id: 'project-1' }));
  });

  it('keeps archived workspaces reachable when there are no active workspaces', () => {
    const workspacePath = 'E:\\work\\archived';
    mocks.projects.push({
      id: 'archived-1',
      name: 'Archived project',
      path: workspacePath,
      archivedAt: '2026-07-20T00:00:00.000Z',
    });
    renderSidebar();

    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    const archived = screen.getByRole('button', { name: /已归档/ });
    expect(archived).toBeInTheDocument();
    fireEvent.click(archived);
    const archivedRow = screen.getByText('Archived project').parentElement!;
    fireEvent.click(within(archivedRow).getByRole('button', {
      name: String(i18n.t('launcher:workspaceCard.more')),
    }));
    fireEvent.click(screen.getByRole('button', {
      name: String(i18n.t('launcher:workspaceCard.openFolder')),
    }));
    expect(mocks.openPathExternal).toHaveBeenCalledWith({
      fullPath: workspacePath,
      workspace: workspacePath,
    });
  });

  it('keeps the flyout alive while a menu-launched confirmation owns focus', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    renderSidebar();

    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    const region = screen.getByRole('region', { name: '团队管理' });
    const workspaceRow = workspaceListScope().getByText('Project one').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const moreButton = within(workspaceRow).getByRole('button', { name: String(i18n.t('launcher:workspaceCard.more')) });
    fireEvent.click(moreButton);
    fireEvent.click(screen.getByText(String(i18n.t('launcher:workspaceCard.remove'))));

    fireEvent.pointerLeave(region);
    act(() => vi.advanceTimersByTime(220));
    expect(screen.getByRole('region', { name: '团队管理' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /取消/ }));
    expect(moreButton).toHaveFocus();
  });

  it('returns focus to a nested menu anchor when Escape dismisses the portal', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    renderSidebar();

    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    const region = screen.getByRole('region', { name: '团队管理' });
    const workspaceRow = workspaceListScope().getByText('Project one').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const moreButton = within(workspaceRow).getByRole('button', { name: String(i18n.t('launcher:workspaceCard.more')) });
    fireEvent.click(moreButton);
    const pinItem = screen.getByText(String(i18n.t('launcher:workspaceCard.pin')));
    pinItem.focus();
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(moreButton).toHaveFocus();
    fireEvent.pointerLeave(region);
    act(() => vi.advanceTimersByTime(220));
    expect(screen.getByRole('region', { name: '团队管理' })).toBeInTheDocument();
  });

  it('pages 11 sessions as 5 → 10 → 11, exposes every tag, and leaves no icon spacer for a closed session', () => {
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    for (let index = 1; index <= 11; index += 1) {
      mocks.taskData.sessions.push({
        id: `session-${index}`,
        agentDir: '/work/project-one',
        title: `Session ${index}`,
        createdAt: `2026-07-20T${String(23 - index).padStart(2, '0')}:00:00.000Z`,
        lastActiveAt: `2026-07-20T${String(23 - index).padStart(2, '0')}:00:00.000Z`,
      });
    }
    mocks.taskData.workspaceSessionStates.set('/work/project-one', { isLoading: false, error: null });
    mocks.taskData.sessionTagsMap.set('session-1', [
      { type: 'im', platform: 'Telegram' },
      { type: 'cron' },
      { type: 'background', status: 'running' },
    ]);
    mocks.taskData.sessionTagsMap.set('session-2', [
      { type: 'background', status: 'running' },
    ]);
    mocks.activity.set('session-1', 'completed');
    mocks.activity.set('session-2', 'running');

    renderSidebar({ activeWorkspacePath: '/work/project-one' });
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expandAllTeamCards();

    expect(document.querySelector('[data-global-sidebar-workspace-list]')).not.toHaveClass('space-y-1');
    const workspaceRow = workspaceListScope().getByText('Project one').closest('[data-global-sidebar-workspace-row]');
    expect(workspaceRow).toHaveAttribute('aria-current', 'page');
    expect(workspaceRow).not.toHaveClass('bg-[var(--paper-elevated)]', 'shadow-sm');
    expect(workspaceRow?.querySelector('[data-global-sidebar-workspace-actions]')).toHaveClass('global-sidebar-workspace-actions');
    const firstSession = screen.getByRole('button', { name: /Session 1/ });
    expect(firstSession.className).toContain('focus-visible:ring-2');
    expect(firstSession.firstElementChild?.textContent).toBe('Session 1');
    expect(within(firstSession.closest<HTMLElement>('[data-global-sidebar-session-row]')!).getByRole('img', { name: 'Telegram' })).toHaveAttribute('data-session-tag', 'im');
    expect(within(firstSession.closest<HTMLElement>('[data-global-sidebar-session-row]')!).getByRole('img', { name: String(i18n.t('app:sessionTags.cron')) })).toHaveAttribute('data-session-tag', 'cron');
    // Completed background session removes its background badge immediately while keeping completion state intact.
    expect(firstSession.closest('[data-global-sidebar-session-row]')!.querySelector('[data-session-tag="background"]')).toBeNull();
    const secondSession = screen.getByRole('button', { name: /Session 2/ });
    const runningBgBadge = within(secondSession.closest<HTMLElement>('[data-global-sidebar-session-row]')!).getByRole('img', { name: String(i18n.t('app:sessionTags.backgroundRunning')) });
    expect(runningBgBadge).toHaveAttribute('data-session-tag', 'background');
    expect(runningBgBadge).toHaveAttribute('data-session-tag-status', 'running');
    expect(secondSession.closest('[data-global-sidebar-session-row]')?.querySelectorAll('svg.app-icon-background-progress')).toHaveLength(1);
    expect(runningBgBadge.querySelector('svg.app-icon-background-progress')).toHaveClass('animate-spin');
    expect(secondSession.closest('[data-global-sidebar-session-row]')?.querySelector('[data-session-spinner]')).toBeNull();
    const firstSessionRow = firstSession.closest('[data-global-sidebar-session-row]');
    expect(firstSessionRow).toHaveClass('h-8', 'pl-2', 'gap-1.5');
    expect(firstSessionRow?.querySelector('[data-global-sidebar-session-status-slot]')).toBeNull();
    expect(firstSessionRow).toHaveAttribute('data-session-activity', 'completed');

    expect(firstSessionRow?.querySelector('[data-global-sidebar-session-title]')).toHaveClass('text-sm');
    expect(firstSessionRow?.querySelector('[data-global-sidebar-session-title]')).not.toHaveClass('text-xs');
    expect(screen.getByRole('img', { name: 'Telegram' })).toHaveClass('h-5', 'w-5', 'rounded-md');
    expect(firstSession).toHaveClass('w-full', 'gap-1.5');
    expect(firstSessionRow?.querySelector('[data-global-sidebar-session-date]')).toHaveClass('sidebar-value');
    const dateText = firstSessionRow?.querySelector('[data-global-sidebar-session-date-text]');
    expect(dateText).toHaveClass('inline-flex', 'items-center', 'justify-end', 'whitespace-nowrap', 'text-right');
    const actionOverlay = firstSessionRow?.querySelector('[data-global-sidebar-session-action-overlay]');
    expect(actionOverlay).not.toHaveClass('absolute');
    expect(actionOverlay).toHaveClass('shrink-0', 'items-center');
    const sessionDate = firstSessionRow?.querySelector('[data-global-sidebar-session-date]');
    expect(sessionDate?.closest('.sidebar-tail')).toHaveClass('text-xs');
    const sessionMore = within(firstSessionRow as HTMLElement).getByRole('button', { name: String(i18n.t('launcher:rightRail.more')) });
    expect(firstSessionRow).not.toHaveAttribute('data-menu-open', 'true');
    fireEvent.click(sessionMore);
    expect(firstSessionRow).toHaveAttribute('data-menu-open', 'true');
    fireEvent.click(sessionMore!);
    expect(firstSessionRow).not.toHaveAttribute('data-menu-open', 'true');
    expect(screen.queryByText('Session 6')).not.toBeInTheDocument();
    expect(screen.queryByText('Session 11')).not.toBeInTheDocument();

    const loadMorePattern = new RegExp(String(i18n.t('app:globalSidebar.loadMore')));
    fireEvent.click(screen.getByRole('button', { name: loadMorePattern }));
    expect(screen.getByText('Session 10')).toBeInTheDocument();
    expect(screen.queryByText('Session 11')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: loadMorePattern }));
    expect(screen.getByText('Session 11')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: loadMorePattern })).not.toBeInTheDocument();
  });

  it('projects five prioritized session states and keeps them after the active Tab is replaced', () => {
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    const sessionSpecs = [
      { id: 'active-session', title: 'Active session' },
      { id: 'open-session', title: 'Open session' },
      { id: 'unread-session', title: 'Unread session' },
      { id: 'generating-session', title: 'Generating session' },
      { id: 'waiting-session', title: 'Waiting session' },
      { id: 'failed-session', title: 'Failed session' },
    ];
    sessionSpecs.forEach((session, index) => {
      mocks.taskData.sessions.push({
        ...session,
        agentDir: '/work/project-one',
        createdAt: `2026-07-2${index}T00:00:00.000Z`,
        lastActiveAt: `2026-07-2${index}T00:00:00.000Z`,
      });
    });
    mocks.taskData.workspaceSessionStates.set('/work/project-one', { isLoading: false, error: null });

    const activeSessionTab: Tab = {
      id: 'active-tab',
      agentDir: '/work/project-one',
      sessionId: 'active-session',
      view: 'chat',
      title: 'Active session',
      sidecarConfigDisposition: 'adopt',
    };
    const openSessionTab: Tab = {
      ...activeSessionTab,
      id: 'open-tab',
      sessionId: 'open-session',
      title: 'Open session',
    };
    const unreadSessionTab: Tab = {
      ...activeSessionTab,
      id: 'unread-tab',
      sessionId: 'unread-session',
      title: 'Unread session',
      hasUnread: true,
    };
    const generatingSessionTab: Tab = {
      ...activeSessionTab,
      id: 'generating-tab',
      sessionId: 'generating-session',
      title: 'Generating session',
      isGenerating: true,
      hasUnread: true,
    };

    mocks.activity = new Map([
      ['active-session', 'waiting_for_user'],
      ['waiting-session', 'waiting_for_user'],
      ['generating-session', 'running'],
      ['failed-session', 'error'],
    ]);
    const view = renderSidebar({
      tabs: [launcherTab, activeSessionTab, openSessionTab, unreadSessionTab, generatingSessionTab],
      sessionNotificationBadgeCounts: new Map([
        ['unread-session', 1], ['generating-session', 2], ['active-session', 3], ['failed-session', 4],
      ]),
      activeTab: activeSessionTab,
      activeWorkspacePath: '/work/project-one',
    });
    expandAllTeamCards();
    fireEvent.click(screen.getByRole('button', { name: new RegExp(String(i18n.t('app:globalSidebar.loadMore'))) }));

    const rowFor = (title: string) => screen.getByText(title).closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    const activeRow = rowFor('Active session');
    const workspaceRow = workspaceListScope().getByText('Project one').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    expect(workspaceRow).not.toHaveAttribute('aria-current');
    expect(workspaceRow).not.toHaveClass('bg-[var(--hover-bg)]');
    expect(workspaceRow.querySelector('[data-global-sidebar-workspace-title]')).toHaveClass('font-semibold');
    expect(activeRow).toHaveClass('global-sidebar-resource-row');
    expect(activeRow).toHaveAttribute('aria-current', 'page');
    expect(activeRow).toHaveAttribute('data-session-activity', 'waiting_for_user');
    expect(within(activeRow).getByText('待确认')).toBeInTheDocument();
    expect(activeRow.querySelector('[data-global-sidebar-session-date]')).not.toHaveClass('pr-16');
    expect(activeRow.querySelector('[data-global-sidebar-session-date-text]')).toBeNull();
    expect(within(activeRow).getByRole('button', { name: /Active session/ })).toHaveAccessibleDescription('需要你处理');
    expect(rowFor('Open session').querySelector('[data-tab-activity-indicator]')).toBeNull();

    expect(rowFor('Unread session')).toHaveAttribute('data-session-activity', 'unread');
    expect(rowFor('Unread session').querySelector('[data-global-sidebar-session-date]')).toHaveTextContent('1');
    expect(rowFor('Unread session').querySelector('[data-global-sidebar-session-date-text]')).toBeNull();
    expect(rowFor('Open session')).toHaveAttribute('data-session-activity', 'idle');
    expect(rowFor('Generating session')).toHaveAttribute('data-session-activity', 'running');
    expect(rowFor('Failed session')).toHaveAttribute('data-session-activity', 'error');
    expect(rowFor('Failed session').querySelector('[data-session-status-dot]')).toBeNull();
    expect(within(rowFor('Failed session')).getByRole('button', { name: /Failed session/ })).toHaveAccessibleDescription('上次运行出错');

    // Replacing the active Tab leaves the SessionEngine's waiting state and the rest
    // of the registry projection intact.
    view.rerender(sidebar({ tabs: [launcherTab], activeTab: launcherTab }));
    expect(rowFor('Active session')).toHaveAttribute('data-session-activity', 'waiting_for_user');
    expect(rowFor('Active session')).not.toHaveAttribute('aria-current');
    expect(rowFor('Generating session')).toHaveAttribute('data-session-activity', 'running');

    // Switching to the meeting tab flips to team cards with the aggregated running status dot.
    view.rerender(sidebar({ tabs: [launcherTab, meetingTab], activeTab: meetingTab, activeWorkspacePath: '/work/project-one' }));
    const meetingFace = document.querySelector<HTMLElement>('[data-sidebar-face="meeting"]')!;
    const meetingWorkspaceRow = within(meetingFace).getByText('Project one').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    expect(meetingWorkspaceRow).toHaveAttribute('aria-current', 'page');
    expect(meetingWorkspaceRow.querySelector('[data-team-card-status="running"]')).not.toBeNull();
  });

  it.each(['expanded', 'rail'] as const)('keeps collapsed workspace activity live without history in %s mode', (preferredMode) => {
    mocks.forcedRail = false;
    mocks.projects.push(
      { id: 'project-a', name: 'Project A', path: 'C:\\Work\\Agent' },
      { id: 'project-b', name: 'Project B', path: '/work/b' },
      { id: 'project-empty', name: 'Empty project', path: '/work/empty' },
    );
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1, preferredMode, collapsedWorkspaceKeys: ['C:/Work/Agent', '/work/b', '/work/empty'],
    }));
    const running: ChatTab = {
      id: 'running-tab', view: 'chat', title: 'New session', agentDir: 'c:/work/agent/',
      sessionId: 'pending-session', sidecarConfigDisposition: 'push',
    };
    const session = {
      id: 'waiting-session', title: 'Waiting', agentDir: '/work/b',
      createdAt: '2026-07-21T00:00:00.000Z', lastActiveAt: '2026-07-21T00:00:00.000Z',
    };
    mocks.taskData.sessions.push(session);
    mocks.activity = new Map([['pending-session', 'running'], ['waiting-session', 'waiting_for_user']]);
    const view = renderSidebar({ tabs: [meetingTab, running], activeTab: meetingTab });
    if (preferredMode === 'rail') fireEvent.click(screen.getByRole('button', { name: '团队管理' }));

    const workspaceRow = (name: string) => workspaceListScope().getByText(name).closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const statusDot = (name: string) => workspaceRow(name).querySelector('[data-team-card-status]');
    expect(workspaceRow('Project A')).toHaveAttribute('aria-expanded', 'false');
    expect(document.querySelector('[data-global-sidebar-session-row]')).toBeNull();
    expect(statusDot('Project A')).toHaveAttribute('data-team-card-status', 'running');
    expect(within(workspaceRow('Project B')).getByRole('img', { name: '1 个会话待确认' })).toBeInTheDocument();
    expect(statusDot('Empty project')).toBeNull();

    view.rerender(sidebar({ tabs: [meetingTab], activeTab: meetingTab }));
    expect(within(workspaceRow('Project B')).getByRole('img', { name: '1 个会话待确认' })).toBeInTheDocument();

    mocks.activity = new Map([['waiting-session', 'running']]);
    view.rerender(sidebar({ tabs: [meetingTab], activeTab: meetingTab }));
    expect(statusDot('Project B')).toHaveAttribute('data-team-card-status', 'running');
  });

  it('includes activity beyond the session page and behind favorites or automation filters', () => {
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'project-a', name: 'Project A', path: '/work/a' });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1, preferredMode: 'expanded', collapsedWorkspaceKeys: [], showAutomationSessions: true, sessionView: 'all',
    }));
    for (let index = 0; index < 6; index++) {
      mocks.taskData.sessions.push({
        id: `session-${index}`, title: `Session ${index}`, agentDir: '/work/a',
        createdAt: '2026-10-29T00:00:00.000Z', lastActiveAt: `2026-10-${20 - index}T00:00:00.000Z`,
        ...(index < 5 ? { pinnedAt: `2026-10-${20 - index}T00:00:00.000Z` } : {}),
        origin: { kind: 'automation', surface: 'task_run' },
      });
    }
    mocks.activity.set('session-5', 'running');
    renderSidebar({ tabs: [meetingTab], activeTab: meetingTab });
    expandAllTeamCards();
    const workspaceRow = workspaceListScope().getByText('Project A').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const expectRunning = () => expect(workspaceRow.querySelector('[data-team-card-status]'))
      .toHaveAttribute('data-team-card-status', 'running');
    expect(document.querySelectorAll('[data-global-sidebar-session-row]')).toHaveLength(5);
    expect(screen.getByText('Session 5')).toBeVisible();
    expectRunning();

    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.workspaceViewOptions')) }));
    fireEvent.click(screen.getByText(String(i18n.t('app:globalSidebar.favoriteSessions'))));
    expect(document.querySelector('[data-global-sidebar-session-row]')).toBeNull();
    expectRunning();

    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.workspaceViewOptions')) }));
    fireEvent.click(screen.getByText(String(i18n.t('app:globalSidebar.allSessions'))));
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.workspaceViewOptions')) }));
    fireEvent.click(screen.getByText(String(i18n.t('app:globalSidebar.hideAutomationHistory'))));
    expect(document.querySelector('[data-global-sidebar-session-row]')).toBeNull();
    expectRunning();

    fireEvent.click(workspaceRow.querySelector<HTMLButtonElement>('[data-global-sidebar-team-toggle]')!);
    expect(workspaceRow).toHaveAttribute('aria-expanded', 'false');
    expectRunning();
  });

  it('keeps one workspace failure local while another workspace remains usable', () => {
    mocks.projects.push(
      { id: 'project-a', name: 'Project A', path: '/work/a' },
      { id: 'project-b', name: 'Project B', path: '/work/b' },
    );
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'rail',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    mocks.taskData.sessions.push({
      id: 'session-b',
      agentDir: '/work/b',
      title: 'Healthy session',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:00:00.000Z',
    });
    mocks.taskData.workspaceSessionStates.set('/work/a', { isLoading: false, error: 'A failed' });
    mocks.taskData.workspaceSessionStates.set('/work/b', { isLoading: false, error: null });

    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expandAllTeamCards();

    expect(screen.getByText('A failed')).toBeInTheDocument();
    expect(screen.getByText('Healthy session')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: String(i18n.t('launcher:rightRail.retry')) })).toHaveLength(1);
  });

  it('shows config loading failures with an explicit retry action', () => {
    mocks.configError = 'config unavailable';
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));

    expect(screen.getByText('config unavailable')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.retry')) }));
    expect(mocks.refreshConfig).toHaveBeenCalled();
  });

  it('exposes activity without a leading dot slot, marks only completed rows at the tail, and excludes completed from workspace running summary', () => {
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push(
      { id: 's-run', agentDir: '/work/project-one', title: 'Running', createdAt: '2026-07-20T00:00:00.000Z', lastActiveAt: '2026-07-20T00:05:00.000Z' },
      { id: 's-wait', agentDir: '/work/project-one', title: 'Waiting', createdAt: '2026-07-20T00:00:00.000Z', lastActiveAt: '2026-07-20T00:04:00.000Z' },
      { id: 's-done', agentDir: '/work/project-one', title: 'Completed', createdAt: '2026-07-20T00:00:00.000Z', lastActiveAt: '2026-07-20T00:03:00.000Z' },
      { id: 's-err', agentDir: '/work/project-one', title: 'Errored', createdAt: '2026-07-20T00:00:00.000Z', lastActiveAt: '2026-07-20T00:02:00.000Z' },
      { id: 's-idle', agentDir: '/work/project-one', title: 'Idle', createdAt: '2026-07-20T00:00:00.000Z', lastActiveAt: '2026-07-20T00:01:00.000Z' },
    );
    mocks.activity = new Map([
      ['s-run', 'running'],
      ['s-wait', 'waiting_for_user'],
      ['s-done', 'completed'],
      ['s-err', 'error'],
    ]);

    const view = renderSidebar({ tabs: [meetingTab], activeTab: meetingTab });
    expandAllTeamCards();
    const rows = view.container.querySelectorAll('[data-global-sidebar-session-row]');
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(row.querySelector('[data-global-sidebar-session-status-slot], [data-tab-activity-indicator]')).toBeNull();
      expect(row.querySelectorAll('[data-session-status-dot]')).toHaveLength(
        row.getAttribute('data-session-activity') === 'completed' ? 1 : 0,
      );
    }

    const rowByActivity = (name: string) =>
      view.container.querySelector(`[data-global-sidebar-session-row][data-session-activity="${name}"]`)!;

    const runningRow = rowByActivity('running');
    const runningSpinner = runningRow.querySelector('.sidebar-badges [data-session-spinner]');
    expect(runningSpinner).toBeInTheDocument();
    const progress = runningSpinner?.querySelector('svg.app-icon-background-progress');
    expect(progress).toHaveClass('animate-spin', 'motion-reduce:animate-none');
    expect(progress).toHaveAttribute('width', '13');
    expect(runningSpinner).toHaveClass('h-5', 'w-5', 'shrink-0', 'items-center', 'justify-center', 'bg-[var(--paper-elevated)]');
    expect(runningSpinner).toHaveAttribute('aria-hidden', 'true');
    const waitRow = rowByActivity('waiting_for_user');

    expect(within(waitRow as HTMLElement).getByText(String(i18n.t('app:globalSidebar.activity.waitingLabel')))).toBeInTheDocument();

    expect(rowByActivity('completed')).toBeInTheDocument();
    const errRow = rowByActivity('error');
    expect(errRow).toBeInTheDocument();

    expect(errRow.querySelector('[data-global-sidebar-session-date] svg')).toBeNull();

    // Workspace summary: completed-only activity renders green done dot, NOT running dot.
    mocks.activity = new Map([['s-done', 'completed']]);
    view.rerender(sidebar({ tabs: [meetingTab], activeTab: meetingTab }));
    const workspaceRow = view.container.querySelector('[data-global-sidebar-workspace-row]') as HTMLElement;
    fireEvent.click(workspaceRow.querySelector<HTMLButtonElement>('[data-global-sidebar-team-toggle]')!);
    expect(workspaceRow.querySelector('[data-team-card-status="running"]')).toBeNull();
    expect(workspaceRow.querySelector('[data-team-card-status="done"]')).not.toBeNull();
  });

  describe('completed-unread markers', () => {
    const stamp = '2026-07-20T00:05:00.000Z';
    const label = () => String(i18n.t('app:globalSidebar.activity.completedUnread'));
    const row = (title: string) =>
      screen.getByText(title).closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    const dot = (title: string) => row(title).querySelector('[data-session-status-dot="completed"]');

    function seed() {
      mocks.forcedRail = false;
      mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
      for (const id of ['done', 'other']) {
        mocks.taskData.sessions.push({
          id, title: id, agentDir: '/work/project-one', createdAt: stamp, lastActiveAt: stamp,
        });
      }
    }
    const chatTab = (sessionId: string) => ({
      ...meetingTab, id: `tab-${sessionId}`, view: 'chat', agentDir: '/work/project-one', sessionId,
    }) as unknown as Tab;

    it('centers the completed dot and timestamp together without shifting ordinary dates', () => {
      seed();
      mocks.activity = new Map([['done', 'completed']]);
      renderSidebar();
      expandAllTeamCards();
      for (const title of ['done', 'other']) {
        const date = row(title).querySelector('[data-global-sidebar-session-date-text]')!;
        expect(date).toHaveClass('inline-flex', 'items-center', 'justify-end', 'whitespace-nowrap', 'text-right');
        expect(date).not.toHaveClass('inline-block');
        expect(date).not.toHaveClass('align-middle');
        expect(date.lastElementChild).toHaveTextContent(/\S/);
        if (title === 'done') {
          expect(date.closest('.sidebar-tail')?.querySelector('.sidebar-dot > span')).toBe(dot(title));
          expect(dot(title)).not.toHaveClass('align-middle');
          expect(dot(title)).not.toHaveClass('mr-1');
        } else {
          expect(dot(title)).toBeNull();
        }
      }
    });

    it('signals completed-unread with the dot alone and keeps the title at normal weight until the row is read', () => {
      seed();
      mocks.activity = new Map([['done', 'completed']]);
      const view = renderSidebar();
      expandAllTeamCards();
      expect(dot('done')).toHaveClass('h-1.5', 'w-1.5', 'rounded-full', 'bg-[var(--success)]');
      expect(dot('done')).toHaveAttribute('aria-label', label());
      expect(dot('done')).toHaveAttribute('title', label());
      expect(dot('done')!.closest('.sidebar-dot')).not.toBeNull();
      expect(dot('done')!.closest('.sidebar-tail')).not.toBeNull();
      const title = () => row('done').querySelector('[data-global-sidebar-session-title]');
      // Completed-unread rows keep the same normal weight (and ink) as any other inactive session.
      expect(title()).not.toHaveClass('font-semibold');
      expect(title()).not.toHaveClass('text-[var(--ink)]');
      expect(row('done')).toHaveClass('text-[var(--ink-secondary)]');
      expect(dot('other')).toBeNull();

      mocks.activity = new Map();
      view.rerender(sidebar());
      expect(dot('done')).toBeNull();
      expect(title()).not.toHaveClass('font-semibold');
      expect(row('done')).toHaveClass('text-[var(--ink-secondary)]');
    });

    it('shows no marker on the session being viewed', () => {
      seed();
      mocks.activity = new Map([['done', 'completed']]);
      const tab = chatTab('done');
      renderSidebar({ tabs: [tab], activeTab: tab });
      expandAllTeamCards();
      expect(dot('done')).toBeNull();
    });

    it('merges the notification count into one marker and keeps the plain count otherwise', () => {
      seed();
      mocks.activity = new Map([['done', 'completed']]);
      renderSidebar({ sessionNotificationBadgeCounts: new Map([['done', 3], ['other', 2]]) });
      expandAllTeamCards();
      const date = (title: string) => row(title).querySelector('[data-global-sidebar-session-date]')!;
      expect(dot('done')).not.toBeNull();
      expect(date('done').querySelector('[data-global-sidebar-session-date-text]')).not.toBeNull();
      expect(dot('other')).toBeNull();
      expect(date('other')).toHaveTextContent(/^2$/);
    });

    function renderCollapsed(props: Parameters<typeof renderSidebar>[0] = {}) {
      window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
        version: 1, preferredMode: 'expanded', collapsedWorkspaceKeys: ['/work/project-one'],
        showAutomationSessions: false, sessionView: 'all',
      }));
      const view = renderSidebar(props);
      const headerDot = () => view.container.querySelector('[data-workspace-completed-dot="true"]');
      return { view, headerDot };
    }

    it('marks a collapsed classic project, yielding to running and waiting', () => {
      seed();
      mocks.activity = new Map([['done', 'completed']]);
      const { view, headerDot } = renderCollapsed();
      expect(headerDot()).toHaveClass('h-1.5', 'w-1.5', 'rounded-full', 'bg-[var(--success)]');
      expect(headerDot()!.closest('[data-global-sidebar-workspace-activity]')).toHaveClass('flex', 'items-center');
      for (const status of ['running', 'waiting_for_user'] as const) {
        mocks.activity = new Map<string, SessionActivity>([['done', 'completed'], ['other', status]]);
        view.rerender(sidebar());
        expect(headerDot()).toBeNull();
      }
    });

    it('ignores the viewed session in the project marker', () => {
      seed();
      mocks.activity = new Map([['done', 'completed']]);
      const tab = chatTab('done');
      const { view, headerDot } = renderCollapsed({ tabs: [tab], activeTab: tab });
      expect(headerDot()).toBeNull();
      view.rerender(sidebar({ tabs: [tab], activeTab: meetingTab }));
      expect(headerDot()).not.toBeNull();
    });

    it('ignores hidden automation sessions in the project marker', () => {
      seed();
      mocks.taskData.sessions[0].origin = { kind: 'automation', surface: 'cron' };
      mocks.activity = new Map([['done', 'completed']]);
      const { view, headerDot } = renderCollapsed();
      expect(headerDot()).toBeNull();
      mocks.activity = new Map([['done', 'completed'], ['other', 'completed']]);
      view.rerender(sidebar());
      expect(headerDot()).not.toBeNull();
    });
  });

  it('clears completion on an IM-bound team lead row once completed activity is acknowledged while keeping its IM tag badge', () => {
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'project-1', name: 'EENT', path: '/work/eent' });
    mocks.taskData.sessions.push({
      id: 'lead-im',
      agentDir: '/work/eent',
      title: '团队负责人',
      createdAt: '2026-07-20T00:00:00.000Z',
      lastActiveAt: '2026-07-20T00:05:00.000Z',
    });
    mocks.taskData.sessionTagsMap.set('lead-im', [
      { type: 'im', platform: '微信' },
    ]);
    mocks.activity = new Map([['lead-im', 'completed']]);

    const view = renderSidebar();
    expandAllTeamCards();
    const getLeadRow = () => screen.getByText('团队负责人').closest<HTMLElement>('[data-global-sidebar-session-row]')!;

    expect(getLeadRow()).toHaveAttribute('data-session-activity', 'completed');
    expect(getLeadRow().querySelector('[data-session-status-dot="completed"]')).not.toBeNull();
    expect(getLeadRow().querySelector('[data-session-status-dot="idle"]')).toBeNull();

    // Acknowledging completion restores the idle state without an IM dot.

    mocks.activity = new Map();
    view.rerender(sidebar());
    expect(getLeadRow().querySelector('[data-session-status-dot="completed"]')).toBeNull();
    expect(getLeadRow().querySelector('[data-session-status-dot="im-on-call"]')).toBeNull();
    expect(getLeadRow()).toHaveAttribute('data-session-activity', 'idle');

  });

  it('moves the sidebar IM icon from the old team lead to the target team lead after /team switch even before any new IM message arrives', async () => {
    const { computeSessionTagsMap } = await import('@/hooks/taskCenterStore');
    mocks.forcedRail = false;
    mocks.projects.push(
      { id: 'team-a', agentId: 'team-a', name: '团队甲', path: '/work/team-a' },
      { id: 'team-b', agentId: 'team-b', name: '团队乙', path: '/work/team-b' },
    );
    const sessions = [
      {
        id: 'sess-lead-a',
        agentDir: '/work/team-a',
        title: '甲负责人',
        createdAt: '2026-12-13T00:00:00.000Z',
        lastActiveAt: '2026-12-13T00:05:00.000Z',
      },
      {
        id: 'sess-lead-b',
        agentDir: '/work/team-b',
        title: '乙负责人',
        createdAt: '2026-12-13T00:00:00.000Z',
        lastActiveAt: '2026-12-13T00:04:00.000Z',
      },
      {
        id: 'sess-member-b',
        agentDir: '/work/team-b',
        title: '乙成员',
        createdAt: '2026-12-13T00:00:00.000Z',
        lastActiveAt: '2026-12-13T00:03:00.000Z',
      },
    ];
    mocks.taskData.sessions.push(...sessions);

    // Before /team switch: WeChat is bound and active on Team A's lead.
    mocks.taskData.sessionTagsMap = computeSessionTagsMap(sessions, [], [], {
      'team-a': {
        agentId: 'team-a',
        agentName: '团队甲',
        enabled: true,
        channels: [{
          channelId: 'ch-wx',
          channelType: 'openclaw:openclaw-weixin',
          status: 'online',
          uptimeSeconds: 60,
          restartCount: 0,
          bufferedMessages: 0,
          defaultSessionId: 'sess-lead-a',
          activeSessions: [{
            sessionKey: 'agent:team-a:openclaw-weixin:private:u1',
            sessionId: 'sess-lead-a',
            sourceType: 'private',
            workspacePath: '/work/team-a',
            messageCount: 2,
            lastActive: '2026-12-13T00:05:00.000Z',
          }],
        }],
      },
      'team-b': { agentId: 'team-b', agentName: '团队乙', enabled: true, channels: [] },
    });

    const view = renderSidebar();
    expandAllTeamCards();
    // Expand Team B so both teams' sessions are rendered in the sidebar.
    const teamBHeader = screen.getByRole('button', { name: /团队乙/ });
    if (teamBHeader.getAttribute('aria-expanded') === 'false') {
      fireEvent.click(teamBHeader);
    }

    const rowFor = (title: string) =>
      screen.getByText(title).closest<HTMLElement>('[data-global-sidebar-session-row]')!;

    expect(rowFor('甲负责人').querySelector('[data-session-tag="im"]')).not.toBeNull();
    expect(rowFor('乙负责人').querySelector('[data-session-tag="im"]')).toBeNull();
    expect(rowFor('乙成员').querySelector('[data-session-tag="im"]')).toBeNull();

    // After /team switch: Team A has no channel, Team B's WeChat is online with empty activeSessions + defaultSessionId.
    mocks.taskData.sessionTagsMap = computeSessionTagsMap(sessions, [], [], {
      'team-a': { agentId: 'team-a', agentName: '团队甲', enabled: true, channels: [] },
      'team-b': {
        agentId: 'team-b',
        agentName: '团队乙',
        enabled: true,
        channels: [{
          channelId: 'ch-wx',
          channelType: 'openclaw:openclaw-weixin',
          status: 'online',
          uptimeSeconds: 1,
          restartCount: 0,
          bufferedMessages: 0,
          activeSessions: [],
          defaultSessionId: 'sess-lead-b',
        }],
      },
    });
    view.rerender(sidebar());

    expect(rowFor('甲负责人').querySelector('[data-session-tag="im"]')).toBeNull();
    const targetBadge = rowFor('乙负责人').querySelector('[data-session-tag="im"]');
    expect(targetBadge).not.toBeNull();
    expect(targetBadge?.getAttribute('aria-label')).toBe('微信');
    expect(rowFor('乙成员').querySelector('[data-session-tag="im"]')).toBeNull();
  });

  it('toggles session favorite from the dedicated star button without opening the session', async () => {
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    mocks.taskData.sessions.push(
      { id: 's-unfav', agentDir: '/work/project-one', title: 'Unfav', favorite: false, createdAt: '2026-07-20T00:00:00.000Z', lastActiveAt: '2026-07-20T00:02:00.000Z' },
      { id: 's-fav', agentDir: '/work/project-one', title: 'Fav', favorite: true, createdAt: '2026-07-20T00:00:00.000Z', lastActiveAt: '2026-07-20T00:01:00.000Z' },
    );
    const onOpenSession = vi.fn(async () => true);

    renderSidebar({ onOpenSession });
    expandAllTeamCards();

    const favLabel = String(i18n.t('launcher:rightRail.favorite'));
    const unfavLabel = String(i18n.t('launcher:rightRail.unfavorite'));
    const addFavBtn = screen.getByRole('button', { name: favLabel });
    const removeFavBtn = screen.getByRole('button', { name: unfavLabel });

    expect(addFavBtn).toHaveAttribute('aria-pressed', 'false');
    expect(removeFavBtn).toHaveAttribute('aria-pressed', 'true');
    // Both actions sit inside the whole-group hover/focus action flip container.
    expect(removeFavBtn.closest('[data-global-sidebar-session-action-overlay]')).not.toBeNull();
    expect(removeFavBtn).toHaveClass('text-[var(--accent)]');
    const favRow = screen.getByText('Fav').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    expect(favRow.querySelector('[data-global-sidebar-session-date]')).not.toHaveClass('pr-8');
    expect(favRow.querySelector('[data-global-sidebar-session-date-text]')).toHaveClass(
      'inline-flex',
      'items-center',
      'justify-end',
      'whitespace-nowrap',
      'text-right',
    );

    await act(async () => {
      fireEvent.click(addFavBtn);
    });
    expect(mocks.taskData.actions.setSessionFavorite).toHaveBeenCalledWith('s-unfav', true);
    expect(onOpenSession).not.toHaveBeenCalled();

    // Keyboard focus + click on favorited star toggles unfavorite without opening session.
    removeFavBtn.focus();
    expect(removeFavBtn).toHaveFocus();
    await act(async () => {
      fireEvent.click(removeFavBtn);
    });
    expect(mocks.taskData.actions.setSessionFavorite).toHaveBeenCalledWith('s-fav', false);
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it('partitions sessions older than 3 days into earlier while keeping pinned, active, running, completed, and unread sessions visible', () => {
    const nowMs = Date.parse('2026-12-05T12:00:00.000Z');
    const boundaryIso = new Date(nowMs - SIDEBAR_HISTORY_FOLD_AGE_MS).toISOString();
    const justOverIso = new Date(nowMs - SIDEBAR_HISTORY_FOLD_AGE_MS - 1).toISOString();
    const oldIso = new Date(nowMs - 5 * 24 * 60 * 60 * 1000).toISOString();

    const { recent, earlier } = partitionWorkspaceSessions(
      [
        { id: 'at-boundary', agentDir: '/work', title: 'Boundary', createdAt: boundaryIso, lastActiveAt: boundaryIso },
        { id: 'just-over', agentDir: '/work', title: 'Just over', createdAt: justOverIso, lastActiveAt: justOverIso },
        { id: 'pinned-old', agentDir: '/work', title: 'Pinned old', createdAt: oldIso, lastActiveAt: oldIso, pinnedAt: oldIso },
        { id: 'active-old', agentDir: '/work', title: 'Active old', createdAt: oldIso, lastActiveAt: oldIso },
        { id: 'running-old', agentDir: '/work', title: 'Running old', createdAt: oldIso, lastActiveAt: oldIso },
        { id: 'waiting-old', agentDir: '/work', title: 'Waiting old', createdAt: oldIso, lastActiveAt: oldIso },
        { id: 'unread-old', agentDir: '/work', title: 'Unread old', createdAt: oldIso, lastActiveAt: oldIso },
        { id: 'notified-old', agentDir: '/work', title: 'Notified old', createdAt: oldIso, lastActiveAt: oldIso },
        { id: 'completed-old', agentDir: '/work', title: 'Completed old', createdAt: oldIso, lastActiveAt: oldIso },
        { id: 'invalid-time', agentDir: '/work', title: 'Invalid time', createdAt: '', lastActiveAt: '' },
      ],
      nowMs,
      {
        activeSessionId: 'active-old',
        activity: new Map([
          ['running-old', 'running'],
          ['waiting-old', 'waiting_for_user'],
          ['completed-old', 'completed'],
        ]),
        attentionSessionIds: new Set(['unread-old']),
        sessionNotificationBadgeCounts: new Map([['notified-old', 2]]),
      },
    );

    expect(recent.map((session) => session.id)).toEqual([
      'at-boundary',
      'pinned-old',
      'active-old',
      'running-old',
      'waiting-old',
      'unread-old',
      'notified-old',
      'completed-old',
      'invalid-time',
    ]);
    expect(earlier.map((session) => session.id)).toEqual(['just-over']);
  });

  it('folds sessions older than 3 days by default, preserves toggle state across refreshes and mode switches, and supports pagination', () => {
    vi.setSystemTime(new Date('2026-12-05T12:00:00.000Z'));
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    mocks.taskData.sessions.push(
      { id: 'recent-1', agentDir: '/work/project-one', title: 'Today task', createdAt: '2026-12-05T09:00:00.000Z', lastActiveAt: '2026-12-05T09:00:00.000Z' },
      { id: 'recent-2', agentDir: '/work/project-one', title: 'Two days ago task', createdAt: '2026-12-03T12:00:00.000Z', lastActiveAt: '2026-12-03T12:00:00.000Z' },
      { id: 'old-1', agentDir: '/work/project-one', title: 'Old task 1', createdAt: '2026-12-01T12:00:00.000Z', lastActiveAt: '2026-12-01T12:00:00.000Z' },
      { id: 'old-2', agentDir: '/work/project-one', title: 'Old task 2', createdAt: '2026-11-30T12:00:00.000Z', lastActiveAt: '2026-11-30T12:00:00.000Z' },
      { id: 'old-3', agentDir: '/work/project-one', title: 'Old task 3', createdAt: '2026-11-29T12:00:00.000Z', lastActiveAt: '2026-11-29T12:00:00.000Z' },
      { id: 'old-4', agentDir: '/work/project-one', title: 'Old task 4', createdAt: '2026-11-28T12:00:00.000Z', lastActiveAt: '2026-11-28T12:00:00.000Z' },
      { id: 'old-5', agentDir: '/work/project-one', title: 'Old task 5', createdAt: '2026-11-27T12:00:00.000Z', lastActiveAt: '2026-11-27T12:00:00.000Z' },
      { id: 'old-6', agentDir: '/work/project-one', title: 'Old task 6', createdAt: '2026-11-26T12:00:00.000Z', lastActiveAt: '2026-11-26T12:00:00.000Z' },
    );
    mocks.taskData.workspaceSessionStates.set('/work/project-one', { isLoading: false, error: null });

    const view = renderSidebar();
    expandAllTeamCards();
    // 2 recent + 6 earlier = 8 total -> unified single-track pagination shows first 5, with 3 hidden under load-more
    expect(screen.getByText('Today task')).toBeInTheDocument();
    expect(screen.getByText('Two days ago task')).toBeInTheDocument();
    expect(screen.getByText('Old task 1')).toBeInTheDocument();
    expect(screen.getByText('Old task 3')).toBeInTheDocument();
    expect(screen.queryByText('Old task 4')).not.toBeInTheDocument();
    expect(document.querySelector('[data-global-sidebar-earlier-section]')).toBeNull();
    expect(document.querySelector('[data-global-sidebar-earlier-toggle]')).toBeNull();

    const loadMoreBtn = document.querySelector<HTMLButtonElement>('[data-global-sidebar-load-more]')!;
    expect(loadMoreBtn).toHaveClass('pl-2', 'pr-2', 'text-sm', 'font-normal');
    expect(loadMoreBtn.firstElementChild?.tagName).toBe('SPAN');
    expect(loadMoreBtn.firstElementChild).toHaveTextContent(String(i18n.t('app:globalSidebar.loadMore')));
    expect(loadMoreBtn).toHaveTextContent(String(i18n.t('app:globalSidebar.earlierCount', { count: 3 })));

    fireEvent.click(loadMoreBtn);
    expect(screen.getByText('Old task 4')).toBeInTheDocument();
    expect(screen.getByText('Old task 6')).toBeInTheDocument();
    expect(document.querySelector('[data-global-sidebar-load-more]')).toBeNull();
    expect(document.querySelector('[data-global-sidebar-earlier-toggle]')).toBeNull();

    // Refreshing session data keeps expanded limit intact.
    mocks.taskData.sessions = [
      ...mocks.taskData.sessions,
      {
        id: 'recent-3',
        agentDir: '/work/project-one',
        title: 'Brand new task',
        createdAt: '2026-12-05T11:30:00.000Z',
        lastActiveAt: '2026-12-05T11:30:00.000Z',
      },
    ];
    view.rerender(sidebar());
    expect(screen.getByText('Brand new task')).toBeInTheDocument();
    expect(screen.getByText('Old task 5')).toBeInTheDocument();

    // Collapsing and re-expanding the sidebar also retains the expanded limit.
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    act(() => { vi.advanceTimersByTime(200); });
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:globalSidebar.expand')) }));
    expect(screen.getByText('Old task 5')).toBeInTheDocument();
  });

  it('shows historical sessions directly without an empty-state message or separate earlier toggle when every session is older than 3 days', () => {
    vi.setSystemTime(new Date('2026-12-05T12:00:00.000Z'));
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    mocks.taskData.sessions.push(
      { id: 'old-only-1', agentDir: '/work/project-one', title: 'Last week task', createdAt: '2026-11-28T10:00:00.000Z', lastActiveAt: '2026-11-28T10:00:00.000Z' },
    );
    mocks.taskData.workspaceSessionStates.set('/work/project-one', { isLoading: false, error: null });

    renderSidebar();
    expandAllTeamCards();
    expect(screen.queryByText(String(i18n.t('app:globalSidebar.emptyWorkspaceSessions')))).not.toBeInTheDocument();
    expect(screen.getByText('Last week task')).toBeInTheDocument();
    expect(document.querySelector('[data-global-sidebar-earlier-toggle]')).toBeNull();
    expect(document.querySelector('[data-global-sidebar-load-more]')).toBeNull();
  });

  it('keeps an active historical session visible in the main list and does not hide older tasks from search', async () => {
    vi.setSystemTime(new Date('2026-12-05T12:00:00.000Z'));
    mocks.forcedRail = false;
    mocks.isTauri = true;
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    mocks.taskData.sessions.push(
      { id: 'old-active', agentDir: '/work/project-one', title: 'Active old task', createdAt: '2026-11-20T10:00:00.000Z', lastActiveAt: '2026-11-20T10:00:00.000Z' },
      { id: 'old-folded', agentDir: '/work/project-one', title: 'Folded old task', createdAt: '2026-11-19T10:00:00.000Z', lastActiveAt: '2026-11-19T10:00:00.000Z' },
    );
    mocks.taskData.workspaceSessionStates.set('/work/project-one', { isLoading: false, error: null });

    const activeOldTab: ChatTab = {
      id: 'tab-old',
      view: 'chat',
      agentDir: '/work/project-one',
      sessionId: 'old-active',
      title: 'Active old task',
      sidecarConfigDisposition: 'adopt',
    };
    renderSidebar({ tabs: [launcherTab, activeOldTab], activeTab: activeOldTab, activeWorkspacePath: '/work/project-one' });
    expandAllTeamCards();

    expect(screen.getByText('Active old task')).toBeInTheDocument();
    expect(screen.getByText('Folded old task')).toBeInTheDocument();
    expect(document.querySelector('[data-global-sidebar-earlier-toggle]')).toBeNull();

    // Opening search still opens the search overlay cleanly without mutating full session history.
    const searchTrigger = document.querySelector<HTMLButtonElement>('[data-global-sidebar-workspace-header] [data-global-sidebar-search-trigger]')!;
    await act(async () => {
      fireEvent.click(searchTrigger);
    });
    expect(screen.getByTestId('task-center-overlay')).toBeInTheDocument();
  });

  describe('live session folding', () => {
    function setup(count = 8, old = false) {
      vi.setSystemTime(new Date('2026-12-05T12:00:00.000Z'));
      mocks.forcedRail = false;
      const path = '/work/project-one';
      mocks.projects.push({ id: 'project-1', name: 'Project one', path, agentId: 'project-1' });
      window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
        version: 1, preferredMode: 'expanded', collapsedWorkspaceKeys: [],
        showAutomationSessions: true, sessionView: 'all',
      }));
      for (let i = 1; i <= count; i++) {
        const stamp = new Date(Date.now() - i * 60000).toISOString();
        mocks.taskData.sessions.push({
          id: 'row-' + i, title: 'Row ' + i, agentDir: path, createdAt: stamp,
          lastActiveAt: old && i === count ? '2026-11-01T00:00:00Z' : stamp,
          pinnedAt: i <= 5 ? stamp : undefined,
        });
      }
      mocks.taskData.workspaceSessionStates.set(path, { isLoading: false, error: null });
      const view = renderSidebar();
      expandAllTeamCards();
      return () => view.rerender(sidebar());
    }

    const rows = () => Array.from(document.querySelectorAll('[data-global-sidebar-session-row]'));
    const more = () => document.querySelector('[data-global-sidebar-load-more]');
    const remaining = (count: number) => expect(more()).toHaveTextContent(
      String(i18n.t('app:globalSidebar.earlierCount', { count })),
    );

    it('reserves space beyond pins and keeps an unread completion until it is acknowledged', () => {
      const refresh = setup();
      expect(screen.queryByText('Row 8')).toBeNull();
      mocks.activity = new Map([['row-8', 'running'], ['row-7', 'waiting_for_user']]);
      refresh();
      expect(screen.getByText('Row 8')).toBeVisible();
      expect(screen.getByText('Row 7')).toBeVisible();
      expect(rows()).toHaveLength(5);
      remaining(3);
      mocks.activity = new Map([['row-8', 'completed']]);
      refresh();
      expect(screen.getByText('Row 8')).toBeVisible();
      expect(rows()).toHaveLength(5);
      remaining(3);
      mocks.activity = new Map();
      refresh();
      expect(screen.queryByText('Row 8')).toBeNull();
      expect(rows()).toHaveLength(5);
    });

    it.each([7, 8, 13])('shows all seven running rows of %i with the correct final branch', (count) => {
      mocks.activity = new Map(Array.from({ length: 7 }, (_, i) => ['row-' + (count - i), 'running']));
      setup(count);
      expect(rows()).toHaveLength(7);
      expect(rows().every(row => row.getAttribute('data-session-activity') === 'running')).toBe(true);
      expect(rows()[6].nextElementSibling?.matches('[data-global-sidebar-session-row]')).toBeFalsy();
      if (count === 7) expect(more()).toBeNull();
      else {
        remaining(count - 7);
        fireEvent.click(more()!);
        expect(rows()).toHaveLength(Math.min(count, 12));
      }
    });

    it('keeps a working employee outside earlier and reduces the hidden count on the sixth live row', async ({ onTestFinished }) => {
      const events = await import('@/utils/tauriListen');
      const listener = vi.mocked(events.listenWithCleanup).mockResolvedValue({
        isRegistered: () => true, unlisten: () => undefined,
      });
      onTestFinished(() => { listener.mockReset(); });
      mocks.isTauri = true;
      const stamp = '2026-12-05T00:00:00Z';
      mocks.taskData.sessions.push({
        id: 'lead', agentDir: '/work/project-one', title: '项目负责人', createdAt: stamp, lastActiveAt: stamp,
      });
      mocks.invoke.mockImplementation((async (cmd: string) => {
        if (cmd === 'cmd_employee_capsules') return { 'row-8': { status: 'working', count: 0, matterId: null } };
        if (cmd === 'cmd_list_employees') return [{
          id: 'emp-lead', teamAgentId: 'project-1', activeSessionId: 'lead',
          name: '项目负责人', roleTitle: '负责人', archivedSessionIds: [], createdAt: stamp, updatedAt: stamp,
        }, {
          id: 'emp-eight', teamAgentId: 'project-1', activeSessionId: 'row-8',
          name: 'Row 8', roleTitle: '执行智能体', archivedSessionIds: [],
          createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
        }];
        return undefined;
      }) as never);
      mocks.activity = new Map(Array.from({ length: 4 }, (_, i) => ['row-' + (i + 1), 'running']));
      const refresh = setup(8, true);
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByText('Row 8')).toBeVisible();
      remaining(3);
      mocks.activity = new Map([...mocks.activity, ['row-5', 'running']]);
      refresh();
      expect(rows()).toHaveLength(7);
      remaining(2);
      expect(document.querySelectorAll('[data-global-sidebar-member-tree] [data-global-sidebar-session-row]')).toHaveLength(6);
    });

    it('promotes old background work until its completion is acknowledged', () => {
      mocks.taskData.sessionTagsMap.set('row-8', [{ type: 'background' }]);
      const refresh = setup(8, true);
      expect(screen.getByText('Row 8')).toBeVisible();
      expect(document.querySelector('[data-global-sidebar-earlier-toggle]')).toBeNull();
      mocks.activity = new Map([['row-8', 'completed']]);
      refresh();
      expect(screen.getByText('Row 8')).toBeVisible();
      expect(document.querySelector('[data-global-sidebar-earlier-toggle]')).toBeNull();
      mocks.taskData.sessionTagsMap.delete('row-8');
      mocks.activity = new Map();
      refresh();
      expect(screen.queryByText('Row 8')).toBeNull();
      expect(document.querySelector('[data-global-sidebar-earlier-section]')).toBeNull();
      expect(document.querySelector('[data-global-sidebar-load-more]')).toHaveTextContent(
        String(i18n.t('app:globalSidebar.earlierCount', { count: 3 })),
      );
      fireEvent.click(document.querySelector('[data-global-sidebar-load-more]')!);
      expect(screen.getByText('Row 8')).toBeVisible();
      expect(document.querySelector('[data-global-sidebar-earlier-toggle]')).toBeNull();
      expect(document.querySelector('[data-global-sidebar-load-more]')).toBeNull();
    });

    it('unifies recent and earlier sessions into a single load-more button across all click states (28 recent + 5 earlier, #66)', () => {
      vi.setSystemTime(new Date('2026-12-05T12:00:00.000Z'));
      mocks.forcedRail = false;
      const path = '/work/project-one';
      mocks.projects.push({ id: 'project-1', name: 'Project one', path, agentId: 'project-1' });
      window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
        version: 1, preferredMode: 'expanded', collapsedWorkspaceKeys: [],
        showAutomationSessions: true, sessionView: 'all',
      }));
      // 28 recent sessions (within 72h) + 5 earlier sessions (> 72h) = 33 total
      for (let i = 1; i <= 28; i++) {
        const stamp = new Date(Date.now() - i * 60_000).toISOString();
        mocks.taskData.sessions.push({
          id: `recent-${i}`, title: `Recent ${i}`, agentDir: path, createdAt: stamp, lastActiveAt: stamp,
        });
      }
      for (let i = 1; i <= 5; i++) {
        const stamp = new Date(Date.now() - (5 + i) * 86_400_000).toISOString();
        mocks.taskData.sessions.push({
          id: `earlier-${i}`, title: `Earlier ${i}`, agentDir: path, createdAt: stamp, lastActiveAt: stamp,
        });
      }
      mocks.taskData.workspaceSessionStates.set(path, { isLoading: false, error: null });

      renderSidebar();
      expandAllTeamCards();

      // Initial state: 5 visible, 28 hidden, zero "earlier" toggle
      expect(rows()).toHaveLength(5);
      remaining(28);
      expect(document.querySelector('[data-global-sidebar-earlier-section]')).toBeNull();
      expect(document.querySelector('[data-global-sidebar-earlier-toggle]')).toBeNull();

      // Click 1: 10 visible, 23 hidden (18 recent + 5 earlier unified), still zero "earlier" toggle
      fireEvent.click(more()!);
      expect(rows()).toHaveLength(10);
      remaining(23);
      expect(document.querySelector('[data-global-sidebar-earlier-section]')).toBeNull();
      expect(document.querySelector('[data-global-sidebar-earlier-toggle]')).toBeNull();

      // Click 2: 15 visible, 18 hidden, still zero "earlier" toggle
      fireEvent.click(more()!);
      expect(rows()).toHaveLength(15);
      remaining(18);
      expect(document.querySelector('[data-global-sidebar-earlier-section]')).toBeNull();
      expect(document.querySelector('[data-global-sidebar-earlier-toggle]')).toBeNull();
    });
  });

  it('aligns the recent load-more row with Plan A typography and shows the remaining count', () => {
    vi.setSystemTime(new Date('2026-12-05T12:00:00.000Z'));
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    for (let index = 1; index <= 7; index += 1) {
      const hour = String(12 - index).padStart(2, '0');
      mocks.taskData.sessions.push({
        id: `recent-${index}`,
        agentDir: '/work/project-one',
        title: `Recent task ${index}`,
        createdAt: `2026-12-05T${hour}:00:00.000Z`,
        lastActiveAt: `2026-12-05T${hour}:00:00.000Z`,
      });
    }
    mocks.taskData.workspaceSessionStates.set('/work/project-one', { isLoading: false, error: null });

    renderSidebar();
    expandAllTeamCards();
    const loadMore = document.querySelector<HTMLButtonElement>('[data-global-sidebar-load-more]')!;
    expect(loadMore).toBeInTheDocument();
    expect(loadMore).toHaveClass('pl-2', 'pr-2', 'text-sm', 'font-normal');
    expect(loadMore.firstElementChild?.tagName).toBe('SPAN');
    expect(loadMore.firstElementChild).toHaveTextContent(String(i18n.t('app:globalSidebar.loadMore')));
    expect(loadMore).toHaveTextContent(String(i18n.t('app:globalSidebar.earlierCount', { count: 2 })));
    expect(loadMore.querySelector('svg')).toBeTruthy();

    fireEvent.click(loadMore);
    expect(screen.getByText('Recent task 7')).toBeInTheDocument();
    expect(document.querySelector('[data-global-sidebar-load-more]')).toBeNull();
  });

  describe('folded earlier sessions under expand-more', () => {
    function setupGroupedPaging(recentCount: number, earlierCount: number) {
      vi.setSystemTime(new Date('2026-12-05T12:00:00.000Z'));
      mocks.forcedRail = false;
      mocks.projects.push({ id: 'project-1', name: 'Project one', path: '/work/project-one' });
      window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
        version: 1,
        preferredMode: 'expanded',
        collapsedWorkspaceKeys: [],
        showAutomationSessions: true,
        sessionView: 'all',
      }));
      const recentBaseMs = Date.parse('2026-12-05T12:00:00.000Z');
      for (let index = 1; index <= recentCount; index += 1) {
        const stamp = new Date(recentBaseMs - index * 60000).toISOString();
        mocks.taskData.sessions.push({
          id: `recent-${index}`,
          agentDir: '/work/project-one',
          title: `Recent task ${index}`,
          createdAt: stamp,
          lastActiveAt: stamp,
        });
      }
      const earlierBaseMs = Date.parse('2026-12-01T12:00:00.000Z');
      for (let index = 1; index <= earlierCount; index += 1) {
        const stamp = new Date(earlierBaseMs - index * 60000).toISOString();
        mocks.taskData.sessions.push({
          id: `earlier-${index}`,
          agentDir: '/work/project-one',
          title: `Earlier task ${index}`,
          createdAt: stamp,
          lastActiveAt: stamp,
        });
      }
      mocks.taskData.workspaceSessionStates.set('/work/project-one', { isLoading: false, error: null });
      renderSidebar();
      expandAllTeamCards();
    }

    const rows = () => document.querySelectorAll('[data-global-sidebar-session-row]');
    const countLabel = (count: number) => String(i18n.t('app:globalSidebar.earlierCount', { count }));

    it('renders one unified expand-more row across recent and earlier sessions without a separate earlier toggle', () => {
      setupGroupedPaging(8, 5);

      const loadMore = document.querySelector<HTMLButtonElement>('[data-global-sidebar-load-more]')!;
      expect(loadMore).toBeInTheDocument();
      expect(document.querySelectorAll('[data-global-sidebar-load-more]')).toHaveLength(1);
      expect(loadMore).toHaveTextContent(String(i18n.t('app:globalSidebar.loadMore')));
      expect(loadMore).toHaveTextContent(countLabel(8));
      expect(loadMore).toHaveClass('pl-2', 'pr-2', 'text-sm', 'font-normal');
      expect(loadMore.firstElementChild?.tagName).toBe('SPAN');
      expect(loadMore.querySelector('svg')).toBeTruthy();
      expect(document.querySelector('[data-global-sidebar-earlier-section]')).toBeNull();
      expect(rows()).toHaveLength(5);
      expect(screen.queryByText('Earlier task 1')).not.toBeInTheDocument();

      // Click 1: 5 -> 10 visible (8 recent + 2 earlier), 3 remaining under single load-more
      fireEvent.click(loadMore);

      expect(screen.getByText('Recent task 6')).toBeInTheDocument();
      expect(screen.getByText('Recent task 8')).toBeInTheDocument();
      expect(screen.getByText('Earlier task 1')).toBeInTheDocument();
      expect(screen.getByText('Earlier task 2')).toBeInTheDocument();
      expect(screen.queryByText('Earlier task 3')).not.toBeInTheDocument();
      expect(rows()).toHaveLength(10);
      expect(document.querySelector('[data-global-sidebar-earlier-section]')).toBeNull();
      expect(document.querySelector('[data-global-sidebar-earlier-toggle]')).toBeNull();
      expect(document.querySelector('[data-global-sidebar-load-more]')).toHaveTextContent(countLabel(3));

      // Click 2: all 13 sessions visible, load-more disappears
      fireEvent.click(document.querySelector('[data-global-sidebar-load-more]')!);
      expect(screen.getByText('Earlier task 5')).toBeInTheDocument();
      expect(rows()).toHaveLength(13);
      expect(document.querySelector('[data-global-sidebar-load-more]')).toBeNull();
      expect(document.querySelector('[data-global-sidebar-earlier-section]')).toBeNull();
    });

    it('conserves the unified count across multiple pages without ever rendering a second earlier button', () => {
      setupGroupedPaging(24, 5);

      let loadMore = document.querySelector<HTMLButtonElement>('[data-global-sidebar-load-more]')!;
      expect(loadMore).toHaveTextContent(String(i18n.t('app:globalSidebar.loadMore')));
      expect(loadMore).toHaveTextContent(countLabel(24));
      expect(document.querySelector('[data-global-sidebar-earlier-section]')).toBeNull();
      expect(rows()).toHaveLength(5);

      fireEvent.click(loadMore);

      expect(screen.getByText('Recent task 10')).toBeInTheDocument();
      expect(screen.queryByText('Recent task 11')).not.toBeInTheDocument();
      expect(rows()).toHaveLength(10);
      loadMore = document.querySelector<HTMLButtonElement>('[data-global-sidebar-load-more]')!;
      // 29 total - 10 visible = 19 remaining (14 recent + 5 earlier unified)
      expect(loadMore).toHaveTextContent(countLabel(19));
      expect(document.querySelector('[data-global-sidebar-earlier-section]')).toBeNull();
      expect(document.querySelector('[data-global-sidebar-earlier-toggle]')).toBeNull();

      fireEvent.click(loadMore);
      expect(screen.getByText('Recent task 15')).toBeInTheDocument();
      expect(rows()).toHaveLength(15);
      expect(document.querySelector('[data-global-sidebar-load-more]')).toHaveTextContent(countLabel(14));
      expect(document.querySelector('[data-global-sidebar-earlier-toggle]')).toBeNull();
    });

    it('pages seamlessly from recent into earlier under the single load-more button when recent count is below page size', () => {
      setupGroupedPaging(3, 5);

      // 3 recent + 5 earlier = 8 total -> 5 visible initially (3 recent + 2 earlier), 3 hidden
      expect(document.querySelectorAll('[data-global-sidebar-load-more]')).toHaveLength(1);
      expect(document.querySelector('[data-global-sidebar-load-more]')).toHaveTextContent(countLabel(3));
      expect(document.querySelector('[data-global-sidebar-earlier-section]')).toBeNull();
      expect(document.querySelector('[data-global-sidebar-earlier-toggle]')).toBeNull();
      expect(rows()).toHaveLength(5);
      expect(screen.getByText('Earlier task 1')).toBeInTheDocument();
      expect(screen.getByText('Earlier task 2')).toBeInTheDocument();
      expect(screen.queryByText('Earlier task 3')).not.toBeInTheDocument();

      fireEvent.click(document.querySelector('[data-global-sidebar-load-more]')!);
      expect(screen.getByText('Earlier task 3')).toBeInTheDocument();
      expect(screen.getByText('Earlier task 5')).toBeInTheDocument();
      expect(rows()).toHaveLength(8);
      expect(document.querySelector('[data-global-sidebar-load-more]')).toBeNull();
      expect(document.querySelector('[data-global-sidebar-earlier-section]')).toBeNull();
    });
  });

  it('does not render the auto-dispatch row under an expanded team in the sidebar', async () => {
    mocks.isTauri = true;
    mocks.projects.push({
      id: 'team-dispatch',
      agentId: 'team-dispatch',
      name: '派单团队',
      path: '/work/dispatch-team',
    });
    mocks.taskData.sessions.push({
      id: 'sess-dispatch',
      agentDir: '/work/dispatch-team',
      title: '项目负责人',
      createdAt: '2026-07-21T11:00:00.000Z',
      lastActiveAt: '2026-07-21T11:30:00.000Z',
    });
    mocks.invoke.mockImplementation(async (cmd: string): Promise<unknown> => {
      if (cmd === 'cmd_list_employees') return [];
      if (cmd === 'cmd_dispatch_team_status') {
        return {
          enabled: true,
          paused: false,
          active: 1,
          queueLength: 2,
          metered: null,
          pools: [{ name: 'Codex', state: 'limited' }],
          assistants: [{ id: 'temp', title: '检查文档', pending: true, running: true, pinned: false }],
        };
      }
      return undefined;
    });

    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: '团队管理' }));
    expandAllTeamCards();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByText('自动调度')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /自动调度|进行中|排队中/ })).not.toBeInTheDocument();
  });

  it('opens the workspace filter menu on primary-button press even when no click event follows', () => {
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'project-a', name: 'Project A', path: '/work/a' });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1, preferredMode: 'expanded', collapsedWorkspaceKeys: [], showAutomationSessions: true, sessionView: 'all',
    }));
    renderSidebar({ tabs: [meetingTab], activeTab: meetingTab });

    const trigger = document.querySelector<HTMLButtonElement>('[data-global-sidebar-filter-trigger]')!;
    expect(trigger).toBe(screen.getByRole('button', { name: '筛选' }));
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).not.toHaveAttribute('aria-controls');

    // Hovering shows the hint (tooltip), so a press that lands on the button
    // proves the pointer reached it. Activation must not depend on a trailing
    // click event: WebView2 automation / UIA can deliver the press alone.
    fireEvent.mouseEnter(trigger.parentElement!);
    expect(screen.getByRole('tooltip', { name: '筛选' })).toBeInTheDocument();
    fireEvent.mouseDown(trigger, { button: 0 });

    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const menu = screen.getByRole('menu', { name: '筛选' });
    expect(trigger).toHaveAttribute('aria-controls', menu.id);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(within(menu).getByRole('button', {
      name: String(i18n.t('app:globalSidebar.favoriteSessions')),
    })).toBeInTheDocument();

    // The click trailing the same press must not toggle the menu back shut.
    fireEvent.click(trigger, { detail: 1 });
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('menu', { name: '筛选' })).toBeInTheDocument();

    // A second primary-button press closes it again.
    fireEvent.mouseDown(trigger, { button: 0 });
    fireEvent.click(trigger, { detail: 1 });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menu', { name: '筛选' })).not.toBeInTheDocument();
  });

  it('opens the workspace filter menu from keyboard activation and dismisses it with Escape or an outside press', () => {
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'project-a', name: 'Project A', path: '/work/a' });
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1, preferredMode: 'expanded', collapsedWorkspaceKeys: [], showAutomationSessions: true, sessionView: 'all',
    }));
    renderSidebar({ tabs: [meetingTab], activeTab: meetingTab });

    const trigger = document.querySelector<HTMLButtonElement>('[data-global-sidebar-filter-trigger]')!;
    // Keyboard Enter/Space and programmatic activation arrive as a click
    // without detail; they must still toggle the menu.
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('menu', { name: '筛选' })).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menu', { name: '筛选' })).not.toBeInTheDocument();

    fireEvent.click(trigger);
    expect(screen.getByRole('menu', { name: '筛选' })).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menu', { name: '筛选' })).not.toBeInTheDocument();
  });
});

describe('Symmetric footer toolbar (Plan D, #57) and retired primary nav entries (req #44)', () => {
  beforeEach(() => { vi.useRealTimers(); vi.clearAllMocks(); mocks.projects = []; window.localStorage.clear(); __resetEmployeeStoreForTest(); __resetShowAutomationSessionsForTest(); });
  it('renders Account, Plugins, and Settings as one symmetric Plan D toolbar without legacy badge stack or dashed avatar', () => {
    mocks.forcedRail = false;
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    const onOpenSettings = vi.fn();
    const onOpenCapabilities = vi.fn();
    const settingsTab: Tab = { id: 'settings-tab', view: 'settings', title: 'Settings' };
    renderSidebar({ onOpenSettings, onOpenCapabilities, tabs: [settingsTab], activeTab: settingsTab });

    const primaryNav = document.querySelector('[data-global-sidebar-primary-nav]') as HTMLElement;
    expect(within(primaryNav).queryByRole('button', { name: '聊天机器人' })).not.toBeInTheDocument();
    expect(within(primaryNav).queryByRole('button', { name: '插件' })).not.toBeInTheDocument();

    const footer = document.querySelector('[data-global-sidebar-footer-actions]') as HTMLElement;
    const island = footer.querySelector('[data-global-sidebar-dynamic-island]') as HTMLElement;
    const accountBtn = footer.querySelector('[data-global-account-trigger]') as HTMLElement;
    const pluginsBtn = footer.querySelector('[data-global-sidebar-plugins-trigger]') as HTMLElement;
    const settingsBtn = footer.querySelector('[data-global-sidebar-settings-trigger]') as HTMLElement;
    const toolbarButtons = footer.querySelectorAll('[data-global-sidebar-footer-button]');

    expect(island).not.toBeNull();
    expect(island).toHaveClass('sidebar-dynamic-island', 'h-9');
    expect(island).not.toHaveClass('rounded-full', 'p-1', 'h-11');
    expect(toolbarButtons).toHaveLength(3);
    for (const button of [accountBtn, pluginsBtn, settingsBtn]) {
      expect(button).toHaveAttribute('data-global-sidebar-footer-button');
      expect(button).toHaveClass('h-[34px]');
      expect(button).not.toHaveClass('rounded-full');
      expect(button).not.toHaveClass('rounded-lg');
    }

    // Left (Account): scroll-reveal button showing signed-out "登录" label inside the scroll slot.
    expect(accountBtn).toHaveClass('sidebar-island-account');
    expect(accountBtn.querySelector('.border-dashed')).toBeNull();
    const scrollLabel = accountBtn.querySelector('[data-global-account-scroll-label]') as HTMLElement;
    expect(scrollLabel).not.toBeNull();
    expect(scrollLabel).toHaveClass('sidebar-island-account-label');
    expect(scrollLabel).toHaveTextContent(String(i18n.t('settings:account.signIn')));

    // Center (Plugins): Feishu / Notion / GitHub official icons expanded side-by-side by default + label.
    expect(pluginsBtn).toHaveClass('sidebar-island-plugins', 'flex-1', 'min-w-0', 'justify-center');
    expect(pluginsBtn).toHaveTextContent('插件');
    const pluginsLabel = pluginsBtn.querySelector('[data-global-sidebar-plugins-label]') as HTMLElement;
    expect(pluginsLabel).not.toBeNull();
    expect(pluginsLabel).toHaveClass('sidebar-island-plugin-label', 'shrink-0', 'whitespace-nowrap');
    expect(pluginsLabel).not.toHaveClass('truncate');
    expect(footer).toHaveAttribute('data-global-sidebar-footer-actions');
    const stack = pluginsBtn.querySelector('[data-sidebar-plugin-icon-stack]') as HTMLElement;
    expect(stack).not.toBeNull();
    expect(stack).toHaveAttribute('data-plugin-stack-expanded', 'true');
    expect(stack).toHaveClass('w-[68px]');
    expect(stack.closest('[data-global-sidebar-account-row]')).toHaveClass('gap-1.5');
    expect(document.querySelector('[data-global-sidebar-footer-divider]')).toHaveClass('h-px');
    expect(stack).not.toHaveClass('w-[34px]');
    const tiles = [...stack.querySelectorAll<HTMLElement>('[data-plugin-stack-tile]')];
    expect(tiles.map((tile) => tile.getAttribute('data-plugin-stack-tile'))).toEqual(['feishu', 'notion', 'github']);
    expect(tiles[0]).toHaveClass('z-30', 'sidebar-island-tile-feishu');
    expect(tiles[1]).toHaveClass('z-20', 'sidebar-island-tile-notion');
    expect(tiles[2]).toHaveClass('z-10', 'sidebar-island-tile-github');
    for (const tile of tiles) {
      const img = tile.querySelector('img');
      expect(img).not.toBeNull();
      expect(img?.getAttribute('src')).toBeTruthy();
    }

    // Right (Settings): circular button with rotating gear icon and active indicator.
    expect(settingsBtn).toHaveClass('sidebar-island-settings', 'w-[34px]', 'h-[34px]');
    expect(settingsBtn.querySelector('.app-icon-settings')).toHaveClass('sidebar-island-settings-icon');
    expect(settingsBtn).toHaveAttribute('aria-current', 'page');
    expect(settingsBtn).toHaveAttribute('data-island-active', 'true');

    // Clicking account opens the login dialog when signed out; clicking plugins/settings fires callbacks.
    fireEvent.click(accountBtn);
    expect(accountBtn).toHaveAttribute('aria-expanded', 'true');
    expect(accountBtn).toHaveAttribute('data-island-open', 'true');

    fireEvent.click(pluginsBtn);
    expect(onOpenCapabilities).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).not.toHaveBeenCalled();

    fireEvent.click(settingsBtn);
    expect(onOpenSettings).toHaveBeenLastCalledWith();
  });

  it('marks the footer plugins control active and keeps the shared neutral baseline for optional themes', () => {
    mocks.forcedRail = false;
    window.localStorage.setItem('agenteam:global-sidebar-v2', JSON.stringify({
      manualMode: 'expanded',
      width: 260,
      expandedWorkspaces: {},
      archivedExpanded: false,
      sessionView: 'all',
    }));
    const capabilitiesTab: Tab = { id: 'cap-tab', view: 'capabilities', title: 'Plugins' };
    renderSidebar({ tabs: [capabilitiesTab], activeTab: capabilitiesTab });

    const footer = document.querySelector('[data-global-sidebar-footer-actions]') as HTMLElement;
    const accountBtn = footer.querySelector('[data-global-account-trigger]') as HTMLElement;
    const pluginsBtn = footer.querySelector('[data-global-sidebar-plugins-trigger]') as HTMLElement;
    const settingsBtn = footer.querySelector('[data-global-sidebar-settings-trigger]') as HTMLElement;

    expect(pluginsBtn).toHaveAttribute('aria-current', 'page');
    expect(pluginsBtn).toHaveAttribute('data-island-active', 'true');
    expect(settingsBtn).not.toHaveAttribute('data-island-active');
    for (const btn of [accountBtn, pluginsBtn, settingsBtn]) {
      expect(btn).toHaveClass('h-[34px]');
    }

    const indexCss = readFileSync(resolve(process.cwd(), 'src/renderer/index.css'), 'utf8').replace(/\r\n/g, '\n');
    const islandSectionStart = indexCss.indexOf('.global-sidebar,\n.sidebar-dynamic-island {');
    const islandSectionEnd = indexCss.indexOf('.meeting-stage-shell {', islandSectionStart);
    expect(islandSectionStart).toBeGreaterThanOrEqual(0);
    expect(islandSectionEnd).toBeGreaterThan(islandSectionStart);

    const islandCss = indexCss.slice(islandSectionStart, islandSectionEnd);
    expect(islandCss).toContain('--sidebar-footer-ctrl-bg:');
    expect(islandCss).toContain('border-radius: var(--radius-control)');
    expect(islandCss).toContain('border: 1px solid transparent');
    expect(islandCss).toContain('background: transparent');
    expect(islandCss).toContain('box-shadow: none');
    expect(islandCss).toContain('font-weight: 500');
    expect(islandCss).toContain('260ms cubic-bezier(0.22, 1, 0.36, 1)');
    expect(islandCss).toContain('140ms cubic-bezier(0.165, 0.84, 0.44, 1)');
    expect(islandCss).not.toContain('--peer-review-');
    expect(islandCss).not.toContain('transition: all');
  });

  it('keeps rail footer buttons stacked vertically without expanded toolbar framing', () => {
    mocks.forcedRail = true;
    const onOpenSettings = vi.fn();
    const onOpenCapabilities = vi.fn();
    renderSidebar({ onOpenSettings, onOpenCapabilities });

    const footer = document.querySelector('[data-global-sidebar-footer-actions]') as HTMLElement;
    const accountBtn = footer.querySelector('[data-global-account-trigger]') as HTMLElement;
    const pluginsBtn = footer.querySelector('[data-global-sidebar-plugins-trigger]') as HTMLElement;
    const settingsBtn = footer.querySelector('[data-global-sidebar-settings-trigger]') as HTMLElement;

    expect(footer.querySelectorAll('[data-global-sidebar-footer-button]')).toHaveLength(0);
    expect(accountBtn).toHaveClass('w-10', 'h-8');
    expect(pluginsBtn).toHaveClass('w-10', 'h-9');
    expect(settingsBtn).toHaveClass('w-10', 'h-8');

    fireEvent.click(pluginsBtn);
    fireEvent.click(settingsBtn);
    expect(onOpenCapabilities).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('shows only the brand below a compact Windows drag region', () => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
    try {
      mocks.forcedRail = false;
      window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
        version: 1, preferredMode: 'expanded', collapsedWorkspaceKeys: [],
      }));
      renderSidebar();
      const row = document.querySelector('[data-global-sidebar-brand-row]') as HTMLElement;
      expect(row.previousElementSibling).toHaveClass('h-3');
      expect(row).toHaveClass('items-center', 'h-14');
      expect(row.querySelector('[data-global-sidebar-brand]')).toHaveClass('items-center');
      expect(row.querySelector('[data-global-sidebar-toggle]')).toBeNull();
      fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
      expect(row.previousElementSibling).toHaveClass('h-11');
    } finally {
      platform.mockRestore();
    }
  });

  it('keeps the expanded brand full width and aligns symmetric footer toolbar with nav horizontal inset', () => {
    mocks.forcedRail = false;
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    renderSidebar();

    const header = document.querySelector('[data-global-sidebar-header]') as HTMLElement;
    const titlebarSpacer = header.querySelector('[data-global-sidebar-titlebar-spacer]') as HTMLElement;
    const brandRow = header.querySelector('[data-global-sidebar-brand-row]') as HTMLElement;
    const footerActions = document.querySelector('[data-global-sidebar-footer-actions]') as HTMLElement;
    const workspaceHeader = document.querySelector('[data-global-sidebar-workspace-header]') as HTMLElement;

    expect(header).toContainElement(titlebarSpacer);
    expect(titlebarSpacer).toHaveClass(
      'custom-titlebar',
      navigator.platform?.includes('Win') ? 'h-3' : 'h-11',
      'shrink-0',
    );
    expect(titlebarSpacer).not.toHaveClass('h-2');
    expect(titlebarSpacer).toHaveAttribute('data-tauri-drag-region');
    expect(header).toContainElement(brandRow);
    expect(header.querySelector('[data-global-sidebar-toggle]')).toBeNull();
    const css = readFileSync(resolve(process.cwd(), 'src/renderer/index.css'), 'utf8');
    expect(css).toContain('--global-sidebar-brand-icon-size: 36.1px;');
    expect(css).not.toContain(".global-sidebar[data-global-sidebar-mode='expanded'] .global-sidebar-brand {");
    expect(css).toMatch(/\.global-sidebar-brand\s*\{[^}]*left: var\(--global-sidebar-rail-button-left\);[^}]*right: var\(--global-sidebar-rail-button-left\);/);
    expect(css).toMatch(/\.global-sidebar-brand-static-wordmark\s*\{[^}]*justify-content: space-between;[^}]*letter-spacing: 0;/);
    expect(css).toContain('font-size: clamp(21.66px, calc(28.12px - (256px - var(--global-sidebar-expanded-width)) * 0.1577), 28.12px);');
    expect(brandRow).toHaveAttribute('data-tauri-drag-region');
    expect(footerActions).toHaveClass('px-3', 'pt-2', 'pb-2.5');
    expect(workspaceHeader).toHaveClass('pr-2');
  });

  it('hides automation sessions while keeping ordinary desktop and IM employees with attached cronTaskId visible, and consolidates Team Settings under the more menu (#56, #60)', () => {
    mocks.forcedRail = false;
    // These three must stay on the live side of the 3-day history fold. Fixed
    // timestamps age out of it (the suite went red on 2026-12-09), so anchor
    // them to the current clock instead.
    const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    mocks.projects.push({ id: 'team-1', name: 'AgenTeam', path: '/work/agenteam', agentId: 'agent-1' });
    mocks.taskData.sessions.push(
      {
        id: 'emp-session-1',
        agentDir: '/work/agenteam',
        title: '员工一号',
        createdAt: recent,
        lastActiveAt: recent,
      },
      {
        id: 'emp-im-lead',
        agentDir: '/work/agenteam',
        title: '项目负责人',
        origin: { kind: 'agent-channel', surface: 'channel_message' },
        source: 'openclaw-weixin_private',
        cronTaskId: 'e2c78b00-attached',
        createdAt: recent,
        lastActiveAt: recent,
      },
      {
        id: 'emp-desktop-6',
        agentDir: '/work/agenteam',
        title: 'Gemini 员工六号',
        origin: { kind: 'desktop', surface: 'launcher_input' },
        cronTaskId: '41e89bf6-attached',
        createdAt: recent,
        lastActiveAt: recent,
      },
      {
        id: 'cron-session-1',
        agentDir: '/work/agenteam',
        title: '后台定时巡检',
        cronTaskId: 'cron-job-99',
        createdAt: '2026-12-06T09:10:00.000Z',
        lastActiveAt: '2026-12-06T09:15:00.000Z',
      },
      {
        id: 'auto-session-1',
        agentDir: '/work/agenteam',
        title: '自动化任务流水',
        origin: { kind: 'automation', surface: 'task_run' },
        cronTaskId: 'cron-job-100',
        createdAt: '2026-12-06T09:11:00.000Z',
        lastActiveAt: '2026-12-06T09:16:00.000Z',
      },
    );
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: [],
      expandedTeamCardKeys: ['/work/agenteam'],
      showAutomationSessions: false,
      sessionView: 'all',
    }));
    renderSidebar();

    expect(screen.getByText('员工一号')).toBeInTheDocument();
    expect(screen.getByText('项目负责人')).toBeInTheDocument();
    expect(screen.getByText('Gemini 员工六号')).toBeInTheDocument();
    expect(screen.queryByText('后台定时巡检')).not.toBeInTheDocument();
    expect(screen.queryByText('自动化任务流水')).not.toBeInTheDocument();
    expect(document.querySelector('[data-global-sidebar-empty-team-cta]')).toBeNull();
    expect(document.querySelector('[data-session-status-dot="idle"]')).toBeNull();

    // No standalone hover gear button on the team row; keep only More (...) and New (+).
    expect(document.querySelector('[data-global-sidebar-team-settings-trigger]')).toBeNull();
    const teamRow = workspaceListScope().getByText('AgenTeam').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const hoverActions = teamRow.querySelector<HTMLElement>('[data-global-sidebar-workspace-actions]')!;
    expect(within(hoverActions).getAllByRole('button').map((btn) => btn.getAttribute('aria-label'))).toEqual([
      '更多',
      '新建智能体',
    ]);
    expect(String(i18n.t('app:globalSidebar.newChatHere', { lng: 'en-US' }))).toBe('New agent');

    // Team Settings is consolidated as the first entry in the ... menu.
    fireEvent.click(within(hoverActions).getByRole('button', { name: String(i18n.t('launcher:workspaceCard.more')) }));
    const teamSettingsItem = screen.getByRole('button', { name: '团队设置' });
    expect(teamSettingsItem).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Agent 设置' })).not.toBeInTheDocument();
    fireEvent.click(teamSettingsItem);
    // Clicking closes the menu cleanly after dispatching onAgentSettings.
    expect(screen.queryByRole('button', { name: '团队设置' })).not.toBeInTheDocument();
  });

  it('defaults to cleaning up managed team folder under ~/.agenteam/projects/, respects unchecking, and never deletes external folders', async () => {
    await i18n.changeLanguage('zh-CN');
    mocks.forcedRail = false;
    mocks.managedProjectsRoot = '/Users/me/.agenteam/projects';
    mocks.invoke.mockClear();
    mocks.removeProject.mockClear();

    const managedProject = {
      id: 'proj-managed',
      name: '项目执行团队',
      displayName: '项目执行团队',
      path: '/Users/me/.agenteam/projects/项目执行团队',
      agentId: 'agent-managed',
    };
    const externalProject = {
      id: 'proj-external',
      name: 'my-repo',
      displayName: 'my-repo',
      path: '/Users/me/Desktop/my-repo',
      agentId: 'agent-external',
    };
    mocks.projects.push(managedProject, externalProject);
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: false,
      sessionView: 'all',
    }));

    const onBeforeRemoveProject = vi.fn(async () => undefined);
    renderSidebar({ onBeforeRemoveProject });
    await act(async () => {
      await Promise.resolve();
    });

    const openRemoveDialogFor = (name: string) => {
      const row = workspaceListScope().getByText(name).closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
      const actions = row.querySelector<HTMLElement>('[data-global-sidebar-workspace-actions]')!;
      fireEvent.click(within(actions).getByRole('button', { name: '更多' }));
      fireEvent.click(screen.getByRole('button', { name: '移除' }));
    };

    // 1. Managed team: checkbox is visible & checked by default; confirming stops tabs, removes project, and cleans up folder.
    openRemoveDialogFor('项目执行团队');
    const checkbox1 = document.querySelector<HTMLInputElement>('[data-remove-workspace-delete-folder]');
    expect(checkbox1).not.toBeNull();
    expect(checkbox1?.checked).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '移除' }));
    });
    expect(onBeforeRemoveProject).toHaveBeenCalledWith(expect.objectContaining({ id: 'proj-managed' }));
    expect(mocks.removeProject).toHaveBeenCalledWith('proj-managed', { preserveIdentity: false });
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_remove_bot_workspace', {
      workspacePath: '/Users/me/.agenteam/projects/项目执行团队',
      teamAgentId: 'agent-managed',
    });

    // 2. Managed team with checkbox unchecked: removes project but does NOT call cmd_remove_bot_workspace.
    mocks.invoke.mockClear();
    mocks.removeProject.mockClear();
    openRemoveDialogFor('项目执行团队');
    const checkbox2 = document.querySelector<HTMLInputElement>('[data-remove-workspace-delete-folder]')!;
    expect(checkbox2.checked).toBe(true);
    fireEvent.click(checkbox2);
    expect(checkbox2.checked).toBe(false);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '移除' }));
    });
    expect(mocks.removeProject).toHaveBeenCalledWith('proj-managed', { preserveIdentity: true });
    expect(mocks.invoke).not.toHaveBeenCalledWith('cmd_remove_bot_workspace', expect.anything());

    // 3. External imported folder: checkbox is NOT rendered and cmd_remove_bot_workspace is NEVER called.
    mocks.invoke.mockClear();
    mocks.removeProject.mockClear();
    openRemoveDialogFor('my-repo');
    expect(document.querySelector('[data-remove-workspace-delete-folder]')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '移除' }));
    });
    expect(mocks.removeProject).toHaveBeenCalledWith('proj-external', { preserveIdentity: true });
    expect(mocks.invoke).not.toHaveBeenCalledWith('cmd_remove_bot_workspace', expect.anything());
  });

  it('keeps empty team copy at full muted contrast', async () => {
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'empty', name: '默认项目', path: '/work/empty' });
    renderSidebar();
    expandAllTeamCards();
    const empty = await screen.findByText(String(i18n.t('app:globalSidebar.emptyWorkspaceSessions')));
    expect(empty).toHaveClass('text-[var(--ink-muted)]');
  });

  it('promotes the team leader row above the member tree while keeping members inside the tree line', async () => {
    mocks.forcedRail = false;
    mocks.isTauri = true;
    const nowIso = new Date().toISOString();
    mocks.projects.push({
      id: 'proj-team',
      name: 'ATM修改',
      displayName: 'ATM修改',
      path: '/Users/me/.agenteam/projects/ATM',
      agentId: 'agent-team',
    });
    mocks.taskData.sessions.push(
      {
        id: 'sess-leader',
        agentDir: '/Users/me/.agenteam/projects/ATM',
        title: '项目负责人',
        createdAt: nowIso,
        lastActiveAt: nowIso,
        pinnedAt: nowIso,
      },
      {
        id: 'sess-member-1',
        agentDir: '/Users/me/.agenteam/projects/ATM',
        title: '智能体一号',
        createdAt: nowIso,
        lastActiveAt: nowIso,
      },
      {
        id: 'sess-pinned-plain',
        agentDir: '/Users/me/.agenteam/projects/ATM',
        title: '普通置顶会话',
        createdAt: nowIso,
        lastActiveAt: nowIso,
        pinnedAt: nowIso,
      },
    );
    mocks.invoke.mockImplementation((async (cmd: string) => {
      if (cmd === 'cmd_list_employees') {
        return [
          {
            id: 'emp-leader',
            teamAgentId: 'agent-team',
            name: '项目负责人',
            roleTitle: '负责人',
            activeSessionId: 'sess-leader',
            archivedSessionIds: [],
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          {
            id: 'emp-member-1',
            teamAgentId: 'agent-team',
            name: '智能体一号',
            roleTitle: '执行智能体',
            activeSessionId: 'sess-member-1',
            archivedSessionIds: [],
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ];
      }
      return undefined;
    }) as never);
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: false,
      sessionView: 'all',
    }));

    const { rerender } = renderSidebar({
      activeTab: { id: 'tab-leader', view: 'chat', sessionId: 'sess-leader', agentDir: '/Users/me/.agenteam/projects/ATM' } as never,
    });
    expandAllTeamCards();
    await act(async () => {
      await Promise.resolve();
    });

    const branch = document.querySelector<HTMLElement>('[data-global-sidebar-workspace-branch]')!;
    const leaderSection = branch.querySelector<HTMLElement>('[data-global-sidebar-leader-section]');
    const memberTree = branch.querySelector<HTMLElement>('[data-global-sidebar-member-tree]');
    expect(leaderSection).not.toBeNull();
    expect(memberTree).not.toBeNull();
    expect(memberTree).not.toHaveClass('border-l');

    const leaderRow = screen.getByText('项目负责人').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    expect(leaderSection!.contains(leaderRow)).toBe(true);
    expect(memberTree!.contains(leaderRow)).toBe(false);
    expect(leaderRow).toHaveAttribute('data-global-sidebar-leader-row', 'true');
    expect(leaderRow).toHaveAttribute('aria-current', 'page');
    expect(leaderRow).toHaveClass('global-sidebar-resource-row', 'h-8', 'pl-2', 'pr-2');
    expect(leaderRow).not.toHaveClass('global-sidebar-leader-row');
    expect(leaderRow.querySelector('.tabular-nums')).toHaveClass('text-[var(--ink-muted)]');
    expect(leaderSection).toHaveClass('ml-2', 'gap-0.5', 'pt-0.5');
    expect(memberTree).toHaveClass('global-sidebar-branches', 'gap-0.5');
    expect(leaderRow.querySelector('[data-global-sidebar-session-status-slot]')).toBeNull();
    expect(leaderRow.querySelector('[data-global-sidebar-session-title]')).toHaveClass('font-semibold');
    expect(leaderRow.querySelector('[data-global-sidebar-session-pinned]')).not.toBeNull();
    expect(leaderRow.querySelector('[data-session-status-dot]')).toBeNull();

    // Member and manually pinned plain session stay inside the member tree.
    const memberRow = screen.getByText('智能体一号').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    const pinnedPlainRow = screen.getByText('普通置顶会话').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    expect(memberTree!.contains(memberRow)).toBe(true);
    expect(memberTree!.contains(pinnedPlainRow)).toBe(true);
    expect(memberRow).not.toHaveAttribute('data-global-sidebar-leader-row');
    expect(memberRow).toHaveClass('h-8', 'global-sidebar-resource-row', 'gap-1.5', 'pl-2', 'pr-2');
    expect(memberRow.querySelector('[data-global-sidebar-session-status-slot]')).toBeNull();

    for (const row of [leaderRow, memberRow, pinnedPlainRow]) {
      const slots = row.querySelector('.sidebar-tail')!.children;
      expect(Array.from(slots, slot => slot.className)).toEqual(['sidebar-badges', 'sidebar-dot', 'sidebar-value']);
    }
    expect(pinnedPlainRow).not.toHaveAttribute('data-global-sidebar-leader-row');
    expect(pinnedPlainRow).toHaveClass('global-sidebar-resource-row');

    // Switching active session away from leader drops aria-current and font-semibold, while running indicator stays intact.
    mocks.activity.set('sess-leader', 'running');
    rerender(
      sidebar({
        activeTab: { id: 'tab-member', view: 'chat', sessionId: 'sess-member-1', agentDir: '/Users/me/.agenteam/projects/ATM' } as never,
      }),
    );
    const updatedLeaderRow = screen.getByText('项目负责人').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    const activeMemberRow = screen.getByText('智能体一号').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    expect(updatedLeaderRow).not.toHaveAttribute('aria-current');
    expect(updatedLeaderRow).toHaveClass('h-8', 'global-sidebar-leader-row');
    expect(updatedLeaderRow.querySelector('[data-global-sidebar-session-title]')).toHaveClass('font-medium');
    expect(updatedLeaderRow.querySelector('[data-global-sidebar-session-title]')).not.toHaveClass('font-semibold');
    expect(activeMemberRow).toHaveAttribute('aria-current', 'page');
    expect(activeMemberRow.querySelector('[data-global-sidebar-session-title]')).toHaveClass('font-semibold');
    expect(updatedLeaderRow).toHaveAttribute('data-session-activity', 'running');
    expect(updatedLeaderRow.querySelector('[data-session-status-dot="idle"]')).toBeNull();
    expect(updatedLeaderRow.querySelector('[data-tab-activity-indicator]')).toBeNull();
  });

  it('keeps the original branch structure unchanged for workspaces without a leader employee', async () => {
    mocks.forcedRail = false;
    mocks.isTauri = true;
    const nowIso = new Date().toISOString();
    mocks.projects.push({
      id: 'proj-plain',
      name: '默认项目',
      displayName: '默认项目',
      path: '/Users/me/.agenteam/projects/default',
      agentId: 'agent-plain',
    });
    mocks.taskData.sessions.push({
      id: 'sess-plain',
      agentDir: '/Users/me/.agenteam/projects/default',
      title: '普通会话',
      createdAt: nowIso,
      lastActiveAt: nowIso,
      pinnedAt: nowIso,
    });
    mocks.invoke.mockImplementation(async (cmd: string) => (cmd === 'cmd_list_employees' ? [] : undefined));
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: false,
      sessionView: 'all',
    }));

    renderSidebar();
    expandAllTeamCards();
    await act(async () => {
      await Promise.resolve();
    });

    const branch = document.querySelector<HTMLElement>('[data-global-sidebar-workspace-branch]')!;
    expect(branch.querySelector('[data-global-sidebar-leader-section]')).toBeNull();
    expect(branch.querySelector('[data-global-sidebar-member-tree]')).toBeNull();
    const row = screen.getByText('普通会话').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    expect(row).toHaveClass('global-sidebar-resource-row', 'gap-1.5', 'pl-2');
    expect(row).not.toHaveAttribute('data-global-sidebar-leader-row');
    expect(row.querySelector('[data-global-sidebar-session-status-slot]')).toBeNull();

  });

  it('opens a standalone popout window on double-click, context menu action, or dragging out of the sidebar', async () => {
    await i18n.changeLanguage('zh-CN');
    mocks.forcedRail = false;
    mocks.isTauri = true;
    mocks.invoke.mockClear();

    const project = {
      id: 'proj-popout',
      name: 'ATM修改',
      displayName: 'ATM修改',
      path: '/Users/me/.agenteam/projects/ATM修改',
      agentId: 'agent-popout',
    };
    const nowIso = new Date().toISOString();
    const session = {
      id: 'sess-popout-1',
      title: '项目负责人',
      agentDir: project.path,
      createdAt: nowIso,
      lastActiveAt: nowIso,
    };
    mocks.projects.push(project);
    mocks.taskData.sessions.push(session);
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: false,
      sessionView: 'all',
    }));

    const onOpenSession = vi.fn();
    const { container } = renderSidebar({ onOpenSession });
    expandAllTeamCards();
    await act(async () => {
      await Promise.resolve();
    });

    const row = container.querySelector<HTMLElement>('[data-global-sidebar-session-row]')!;
    expect(row).not.toBeNull();
    const sessionButton = within(row).getByRole('button', { name: /项目负责人/ });

    // 1. Single-click preserves normal main-window session switching.
    fireEvent.click(sessionButton);
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).not.toHaveBeenCalledWith('cmd_open_session_window', expect.anything());

    // 2. Double-click opens the session popout window.
    fireEvent.doubleClick(sessionButton);
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_open_session_window', {
      sessionId: 'sess-popout-1',
      projectId: 'proj-popout',
      agentDir: project.path,
      title: 'ATM修改 / 项目负责人',
      x: null,
      y: null,
    });

    // 3. Context menu exposes "在独立窗口打开" and invokes popout command.
    mocks.invoke.mockClear();
    fireEvent.contextMenu(row);
    const popoutMenuItem = screen.getByRole('button', { name: '在独立窗口打开' });
    fireEvent.click(popoutMenuItem);
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_open_session_window', {
      sessionId: 'sess-popout-1',
      projectId: 'proj-popout',
      agentDir: project.path,
      title: 'ATM修改 / 项目负责人',
      x: null,
      y: null,
    });

    // 4. Dragging out of the sidebar shows the ghost and pops out on release; dropping inside does not.
    mocks.invoke.mockClear();
    const aside = container.querySelector('aside')!;
    vi.spyOn(aside, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 256,
      top: 0,
      bottom: 800,
      width: 256,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.pointerDown(row, { button: 0, clientX: 120, clientY: 160 });
    fireEvent.pointerMove(window, { clientX: 180, clientY: 162 });
    const ghostInside = document.querySelector('[data-global-sidebar-popout-drag-ghost]');
    expect(ghostInside).not.toBeNull();
    expect(ghostInside?.getAttribute('data-drag-outside')).toBe('false');
    fireEvent.pointerUp(window, { clientX: 180, clientY: 162, screenX: 180, screenY: 162 });
    expect(document.querySelector('[data-global-sidebar-popout-drag-ghost]')).toBeNull();
    expect(mocks.invoke).not.toHaveBeenCalledWith('cmd_open_session_window', expect.anything());

    fireEvent.pointerDown(row, { button: 0, clientX: 120, clientY: 160 });
    fireEvent.pointerMove(window, { clientX: 320, clientY: 165 });
    const ghostOutside = document.querySelector('[data-global-sidebar-popout-drag-ghost]');
    expect(ghostOutside).not.toBeNull();
    expect(ghostOutside?.getAttribute('data-drag-outside')).toBe('true');
    fireEvent.pointerUp(window, { clientX: 320, clientY: 165, screenX: 420, screenY: 224 });
    expect(document.querySelector('[data-global-sidebar-popout-drag-ghost]')).toBeNull();
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_open_session_window', {
      sessionId: 'sess-popout-1',
      projectId: 'proj-popout',
      agentDir: project.path,
      title: 'ATM修改 / 项目负责人',
      x: 300,
      y: 200,
    });
  });

  it('promotes a plain session to team leader (single-leader + pin), unsets leader, hides menu on automation sessions, and keeps unpinned old leaders promoted', async () => {
    await i18n.changeLanguage('zh-CN');
    mocks.forcedRail = false;
    mocks.isTauri = true;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const tenDaysAgoIso = new Date(nowMs - 10 * 24 * 60 * 60 * 1000).toISOString();
    const project = {
      id: 'proj-team-lead',
      agentId: 'agent-team-lead',
      name: 'ATM修改',
      displayName: 'ATM修改',
      path: '/Users/me/.agenteam/projects/ATM-lead',
    };
    mocks.projects = [project];
    mocks.taskData.sessions = [
      {
        id: 'sess-old-leader',
        agentDir: project.path,
        title: '项目负责人',
        createdAt: tenDaysAgoIso,
        lastActiveAt: tenDaysAgoIso,
        // Unpinned and older than 3 days -> tests earlier defensive promotion too
      },
      {
        id: 'sess-plain',
        agentDir: project.path,
        title: '架构评审讨论',
        createdAt: nowIso,
        lastActiveAt: nowIso,
      },
      {
        id: 'sess-auto',
        agentDir: project.path,
        title: '每日巡检任务',
        createdAt: nowIso,
        lastActiveAt: nowIso,
        origin: { kind: 'automation', surface: 'cron' },
      },
    ];

    const employeeStore: Array<{
      id: string;
      teamAgentId: string;
      name: string;
      roleTitle?: string;
      activeSessionId: string;
      archivedSessionIds: string[];
      createdAt: string;
      updatedAt: string;
    }> = [
      {
        id: 'emp-old-leader',
        teamAgentId: 'agent-team-lead',
        name: '项目负责人',
        roleTitle: '负责人',
        activeSessionId: 'sess-old-leader',
        archivedSessionIds: [],
        createdAt: tenDaysAgoIso,
        updatedAt: tenDaysAgoIso,
      },
    ];

    mocks.invoke.mockImplementation((async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'cmd_list_employees') {
        return [...employeeStore];
      }
      if (cmd === 'cmd_create_employee') {
        const input = args?.input as {
          teamAgentId: string;
          name: string;
          roleTitle?: string;
          activeSessionId: string;
        };
        const created = {
          id: 'emp-new-leader',
          teamAgentId: input.teamAgentId,
          name: input.name,
          roleTitle: input.roleTitle,
          activeSessionId: input.activeSessionId,
          archivedSessionIds: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        employeeStore.push(created);
        return created;
      }
      if (cmd === 'cmd_update_employee') {
        const employeeId = String(args?.employeeId ?? '');
        const patch = (args?.patch ?? {}) as { roleTitle?: string | null };
        const idx = employeeStore.findIndex((item) => item.id === employeeId);
        if (idx >= 0) {
          employeeStore[idx] = {
            ...employeeStore[idx],
            roleTitle: patch.roleTitle ?? undefined,
            updatedAt: nowIso,
          };
          return employeeStore[idx];
        }
      }
      return undefined;
    }) as never);

    mocks.updateSession.mockImplementation(async (sessionId: string, updates: { pinned?: boolean }) => {
      const target = mocks.taskData.sessions.find((s) => s.id === sessionId);
      if (!target) return null;
      const next = {
        ...target,
        pinnedAt: updates.pinned ? nowIso : undefined,
      };
      mocks.taskData.sessions = mocks.taskData.sessions.map((s) => (s.id === sessionId ? next : s));
      return next;
    });

    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: [],
      expandedTeamCardKeys: [project.path],
      showAutomationSessions: true,
      sessionView: 'all',
    }));

    renderSidebar({
      activeTab: { id: 'tab-plain', view: 'chat', sessionId: 'sess-plain', agentDir: project.path } as never,
    });
    await act(async () => {
      await Promise.resolve();
    });

    // 1. Old unpinned leader (>3 days) is still promoted at top and NOT duplicated in earlier section.
    const branch = document.querySelector<HTMLElement>('[data-global-sidebar-workspace-branch]')!;
    const leaderSection = branch.querySelector<HTMLElement>('[data-global-sidebar-leader-section]')!;
    expect(leaderSection).not.toBeNull();
    expect(within(leaderSection).getByText('项目负责人')).toBeInTheDocument();
    expect(branch.querySelector('[data-global-sidebar-earlier-section]')).toBeNull();

    // 2. Automation session does NOT show "设为负责人" in context menu.
    const autoRow = screen.getByText('每日巡检任务').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    fireEvent.contextMenu(autoRow);
    expect(screen.queryByRole('button', { name: String(i18n.t('launcher:rightRail.setAsTeamLeader')) })).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });

    // 3. Plain session "架构评审讨论" -> "设为负责人" creates bound leader preserving name, pins it, and demotes 项目负责人.
    const plainRow = screen.getByText('架构评审讨论').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    fireEvent.contextMenu(plainRow);
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.setAsTeamLeader')) }));

    await waitFor(() => {
      const updatedLeaderSection = branch.querySelector<HTMLElement>('[data-global-sidebar-leader-section]');
      expect(updatedLeaderSection).not.toBeNull();
      expect(within(updatedLeaderSection!).getByText('架构评审讨论')).toBeInTheDocument();
      expect(within(updatedLeaderSection!).queryByText('项目负责人')).toBeNull();
    }, { timeout: 3000 });
    expect(mocks.updateSession).toHaveBeenCalledWith('sess-plain', { pinned: true });
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_update_employee', {
      employeeId: 'emp-old-leader',
      patch: { roleTitle: '执行智能体' },
    });

    // 4. Current leader "架构评审讨论" -> "取消负责人" demotes it back into member tree and unpins it.
    const promotedRow = screen.getByText('架构评审讨论').closest<HTMLElement>('[data-global-sidebar-session-row]')!;
    fireEvent.contextMenu(promotedRow);
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('launcher:rightRail.removeAsTeamLeader')) }));

    await waitFor(() => {
      expect(branch.querySelector('[data-global-sidebar-leader-section]')).toBeNull();
    });
    expect(mocks.updateSession).toHaveBeenCalledWith('sess-plain', { pinned: false });
  });

  it('sizes expanded navigation labels with var(--text-sm) (14px default) and coordinated icons', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/renderer/index.css'), 'utf8');
    const row = css.match(/\.global-sidebar-nav-row\s*\{([^}]*)\}/)?.[1];
    expect(row).toContain('font-size: var(--text-sm);');
    expect(row).not.toContain('0.9375rem');
    expect(row).not.toContain('15px');
    expect(row).toContain('height: 34px;');
    const icon = css.match(/\.global-sidebar-nav-row-icon\s*\{([^}]*)\}/)?.[1];
    expect(icon).toContain('width: 17px;');
    expect(icon).toContain('height: 17px;');
    expect(css).toMatch(/\.global-sidebar-nav-meta\s*\{[^}]*font-size: 0\.8125rem;/);
  });

  it('uses the brand accent only for the create-session team name, keeping nav counts secondary', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/renderer/index.css'), 'utf8');
    expect(css).toMatch(/\.global-sidebar-nav-meta\[data-global-sidebar-create-target\]\s*\{\s*color: var\(--accent-text\);\s*\}/);
    expect(css).toMatch(/\.global-sidebar-nav-meta\s*\{[^}]*color: var\(--ink-secondary\);/);
  });

  it('truncates the create-session team name inside its badge so long names end with an ellipsis instead of a hard clip', () => {
    mocks.forcedRail = false;
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));
    mocks.projects.push({ id: 'team-long', name: 'AgenTeam 测评团队', path: '/work/qa' });
    renderSidebar({ activeWorkspacePath: '/work/qa', tabs: [meetingTab], activeTab: meetingTab });

    const target = document.querySelector<HTMLElement>('[data-global-sidebar-create-target]')!;
    expect(target.textContent).toBe('AgenTeam 测评团队');
    expect(target).toHaveClass('min-w-0');
    // `.global-sidebar-nav-meta` is an inline-flex box, so `text-overflow:
    // ellipsis` on it has no effect on an anonymous text child; the name must
    // live in its own shrinkable, truncating box.
    const label = target.querySelector<HTMLElement>('span');
    expect(label).not.toBeNull();
    expect(label).toHaveTextContent('AgenTeam 测评团队');
    expect(label).toHaveClass('min-w-0', 'truncate');
  });

  it('defines A3 lightweight segmented mode switch and 1B soft-inset nav rows in index.css', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/renderer/index.css'), 'utf8');
    expect(css).toContain('.global-sidebar-mode-segmented {');
    expect(css).toContain('.global-sidebar-nav-stream {');
    const navRowActive = css.match(/\.global-sidebar-nav-row\[aria-current='page'\]\s*\{([^}]*)\}/)?.[1];
    expect(navRowActive).toContain('background: var(--selected-bg);');
    expect(navRowActive).toContain('font-weight: 600;');
  });

  it('creates a session in the active team on click, opens team picker on Shift+click, and auto-creates a default team when none exist', async () => {
    mocks.forcedRail = false;
    window.localStorage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify({
      version: 1,
      preferredMode: 'expanded',
      collapsedWorkspaceKeys: [],
      showAutomationSessions: true,
      sessionView: 'all',
    }));

    const teamA = { id: 'team-a', name: '星图研发组', path: '/work/star' };
    const teamB = { id: 'team-b', name: '青禾设计组', path: '/work/qinghe' };
    mocks.projects.push(teamA, teamB);
    const onNewTaskInWorkspace = vi.fn(async () => true);

    const { rerender } = renderSidebar({
      activeWorkspacePath: '/work/qinghe',
      onNewTaskInWorkspace,
    });

    const createBtn = document.querySelector<HTMLButtonElement>('[data-global-sidebar-nav-card="create-session"]')!;
    expect(createBtn.querySelector('[data-global-sidebar-create-target]')?.textContent).toBe('青禾设计组');

    // Plain click creates a session in the currently selected team and dispatches launcher input focus event
    const focusHandler = vi.fn();
    window.addEventListener(CUSTOM_EVENTS.FOCUS_LAUNCHER_INPUT, focusHandler);
    try {
      fireEvent.click(createBtn);
      await waitFor(() => {
        expect(onNewTaskInWorkspace).toHaveBeenCalledWith(expect.objectContaining({ id: 'team-b', path: '/work/qinghe' }));
        expect(focusHandler).toHaveBeenCalledTimes(1);
      });
    } finally {
      window.removeEventListener(CUSTOM_EVENTS.FOCUS_LAUNCHER_INPUT, focusHandler);
    }

    // Shift+click opens the target team picker popover and lets the user pick another team
    onNewTaskInWorkspace.mockClear();
    fireEvent.click(createBtn, { shiftKey: true });
    const picker = document.querySelector<HTMLElement>('[data-global-sidebar-create-team-picker]')!;
    expect(picker).toBeInTheDocument();
    fireEvent.click(picker.querySelector<HTMLButtonElement>('[data-global-sidebar-pick-team="team-a"]')!);
    await waitFor(() => {
      expect(onNewTaskInWorkspace).toHaveBeenCalledWith(expect.objectContaining({ id: 'team-a', path: '/work/star' }));
    });
    expect(document.querySelector('[data-global-sidebar-create-team-picker]')).toBeNull();

    // Empty-team fallback: auto-creates a Default Team and opens a new session under it
    mocks.projects = [];
    onNewTaskInWorkspace.mockClear();
    const autoCreatedTeam = { id: 'team-default-auto', name: '默认团队', path: '/Users/me/.agenteam/projects/default-team' };
    mocks.addProject.mockResolvedValueOnce(autoCreatedTeam);
    rerender(sidebar({ activeWorkspacePath: null, onNewTaskInWorkspace }));

    const createBtnEmpty = document.querySelector<HTMLButtonElement>('[data-global-sidebar-nav-card="create-session"]')!;
    expect(createBtnEmpty.querySelector('[data-global-sidebar-create-target]')?.textContent).toBe('默认团队');
    // Original empty-team CTA button under 团队管理 stays preserved alongside top Create New Chat auto-fallback
    expect(document.querySelector('[data-global-sidebar-empty-team-cta]')).toBeInTheDocument();
    fireEvent.click(createBtnEmpty);
    await waitFor(() => {
      expect(mocks.addProject).toHaveBeenCalledTimes(1);
      expect(onNewTaskInWorkspace).toHaveBeenCalledWith(expect.objectContaining({ id: 'team-default-auto' }));
    });
  });

  it('preserves active nav-card styling on hover/focus and removes dead reduced-motion selectors in index.css', () => {
    const indexCss = readFileSync(resolve(process.cwd(), 'src/renderer/index.css'), 'utf8').replace(/\r\n/g, '\n');
    const activeHoverSelector =
      ".global-sidebar-nav-card[aria-current='page']:hover:not(:disabled),\n.global-sidebar-nav-card[aria-current='page']:focus-visible:not(:disabled)";
    const activeHoverIdx = indexCss.indexOf(activeHoverSelector);
    expect(activeHoverIdx).toBeGreaterThan(-1);

    const activeHoverBlock = indexCss.slice(activeHoverIdx, activeHoverIdx + 360);
    expect(activeHoverBlock).toContain('background: var(--paper-elevated);');
    expect(activeHoverBlock).toContain('border-color: color-mix(in srgb, var(--line-strong) 45%, transparent);');
    expect(activeHoverBlock).toContain('box-shadow: 0 1px 3px color-mix(in srgb, var(--ink) 8%, transparent);');
    expect(activeHoverBlock).toContain('color: var(--ink);');

    expect(indexCss).not.toContain('.global-sidebar-nav-card::after');

    const reducedMotionStart = indexCss.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(reducedMotionStart).toBeGreaterThan(-1);
    const reducedMotionBlock = indexCss.slice(reducedMotionStart, reducedMotionStart + 800);
    expect(reducedMotionBlock).not.toContain('.global-sidebar-nav-card:hover:not(:disabled)');
    expect(reducedMotionBlock).not.toContain('.global-sidebar-nav-card:active:not(:disabled)');

    // Width-adaptive 3-column nav row driven by CSS Container Query on .global-sidebar-nav-tray.
    const trayIdx = indexCss.indexOf('.global-sidebar-nav-tray {');
    expect(trayIdx).toBeGreaterThan(-1);
    const trayBlock = indexCss.slice(trayIdx, trayIdx + 160);
    expect(trayBlock).toContain('container-type: inline-size;');
    expect(trayBlock).toContain('container-name: global-sidebar-nav;');
    expect(indexCss).toContain('@container global-sidebar-nav (min-width: 262px)');
    expect(indexCss).toContain('@container global-sidebar-nav (min-width: 332px)');

    // Plan B Segmented Bar: unified warm-gray outer bar (with darker inset in dark mode),
    // 1px vertical hairlines, pure warm-white active slider, zero hardcoded hex anywhere in segmented/PM rules.
    const segStart = indexCss.indexOf('.global-sidebar-nav-segmented {');
    expect(segStart).toBeGreaterThan(-1);
    const segEnd = indexCss.indexOf('.global-sidebar-resource-row[data-recently-created]', segStart);
    expect(segEnd).toBeGreaterThan(segStart);
    const segBlock = indexCss.slice(segStart, segEnd);
    expect(segBlock).toContain(":is(.dark, html[data-color-scheme='dark']) .global-sidebar-nav-segmented {");
    expect(segBlock).toContain(
      '.global-sidebar-nav-segmented > .global-sidebar-nav-card + .global-sidebar-nav-card::before',
    );
    expect(segBlock).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(segBlock).not.toContain('.global-sidebar-pm-icon');

    // Active session highlight: elevated card without a left accent bar, calm unselected leader row, zero hardcoded hex.
    const activeStart = indexCss.indexOf("[data-global-sidebar-session-row][aria-current='page'],");
    expect(activeStart).toBeGreaterThan(-1);
    const activeEnd = indexCss.indexOf('.global-sidebar-branches {', activeStart);
    expect(activeEnd).toBeGreaterThan(activeStart);
    const activeBlock = indexCss.slice(activeStart, activeEnd);
    expect(activeBlock).toContain('--global-sidebar-row-bg: var(--paper-elevated);');
    expect(indexCss).not.toContain("[data-global-sidebar-session-row][aria-current='page']::before");
    expect(activeBlock).not.toContain('width: 3px;');
    expect(activeBlock).toContain('box-shadow:');
    expect(activeBlock).toContain(":is(.dark, html[data-color-scheme='dark']) [data-global-sidebar-session-row][aria-current='page'],");
    expect(activeBlock).toContain('.global-sidebar-leader-row {\n  --global-sidebar-row-bg: transparent;');
    expect(activeBlock).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    // Team card avatar status dot anchored to top-left corner (not bottom-right).
    const activitySlotIdx = indexCss.indexOf('.global-sidebar-team-activity-slot {');
    expect(activitySlotIdx).toBeGreaterThan(-1);
    const activitySlotBlock = indexCss.slice(activitySlotIdx, activitySlotIdx + 200);
    expect(activitySlotBlock).toContain('left: -1px;');
    expect(activitySlotBlock).toContain('top: -1px;');
    expect(activitySlotBlock).not.toContain('right: -1px;');
    expect(activitySlotBlock).not.toContain('bottom: -1px;');
  });

  it('defaults team cards to collapsed, opens leader session on card click, expands avatar-free members via count pill, and creates a real member via confirmation modal', async () => {
    mocks.forcedRail = false;
    mocks.isTauri = true;
    const onOpenSession = vi.fn(async () => true);

    const now = Date.now();
    const pinnedIso = new Date(now - 4 * 60 * 60 * 1000).toISOString();
    const leaderCreatedIso = new Date(now - 2 * 60 * 60 * 1000).toISOString();
    const leaderActiveIso = new Date(now - 60 * 60 * 1000).toISOString();
    const workerCreatedIso = new Date(now - 110 * 60 * 1000).toISOString();
    const workerUpdatedIso = new Date(now - 50 * 60 * 1000).toISOString();
    const createdIso = new Date(now - 60_000).toISOString();

    mocks.projects.push({
      id: 'team-chat',
      agentId: 'agent-team-chat',
      name: 'ATM修改-Gemini',
      path: '/work/atm-chat',
      pinnedAt: pinnedIso,
    });

    const leaderSession = {
      id: 'sess-leader',
      agentDir: '/work/atm-chat',
      title: '项目负责人',
      lastMessagePreview: '请推进侧栏对话模式 v3 落地',
      createdAt: leaderCreatedIso,
      lastActiveAt: leaderActiveIso,
    };
    const workerSession = {
      id: 'sess-worker',
      agentDir: '/work/atm-chat',
      title: '智能体二号',
      lastMessagePreview: '正在开发中',
      createdAt: workerCreatedIso,
      lastActiveAt: new Date(now).toISOString(),
    };
    mocks.taskData.sessions.push(leaderSession, workerSession);

    const employees = [
      {
        id: 'emp-leader',
        teamAgentId: 'agent-team-chat',
        name: '项目负责人',
        roleTitle: '项目负责人',
        activeSessionId: 'sess-leader',
        archivedSessionIds: [],
        createdAt: leaderCreatedIso,
        updatedAt: leaderActiveIso,
      },
      {
        id: 'emp-worker',
        teamAgentId: 'agent-team-chat',
        name: '智能体二号',
        roleTitle: '执行智能体',
        activeSessionId: 'sess-worker',
        archivedSessionIds: [],
        createdAt: workerCreatedIso,
        updatedAt: workerUpdatedIso,
      },
    ];
    mocks.invoke.mockImplementation(async (cmd: string, args?: unknown): Promise<unknown> => {
      if (cmd === 'cmd_list_employees') return employees;
      if (cmd === 'cmd_create_employee') {
        const input = (args as { input: Record<string, unknown> }).input;
        return {
          id: 'emp-created',
          teamAgentId: input.teamAgentId,
          name: input.name,
          roleTitle: input.roleTitle,
          permissionMode: input.permissionMode,
          activeSessionId: input.activeSessionId,
          archivedSessionIds: [],
          createdAt: createdIso,
          updatedAt: createdIso,
        };
      }
      return undefined;
    });

    const createdSession = {
      id: 'sess-new-member',
      agentDir: '/work/atm-chat',
      title: 'New Chat',
      createdAt: createdIso,
      lastActiveAt: createdIso,
    };
    mocks.createSession.mockResolvedValue(createdSession);
    mocks.updateSession.mockResolvedValue({ ...createdSession, title: '美杜莎' });

    renderSidebar({ tabs: [meetingTab], activeTab: meetingTab, onOpenSession });

    await waitFor(() => {
      expect(workspaceListScope().getByText('ATM修改-Gemini')).toBeInTheDocument();
    });

    const teamCard = workspaceListScope().getByText('ATM修改-Gemini').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    const togglePill = teamCard.querySelector<HTMLButtonElement>('[data-global-sidebar-team-toggle]')!;

    // 1. Collapsed by default with pure minister head avatar, pinned icon, summary, and member count pill
    expect(teamCard).toHaveAttribute('aria-expanded', 'false');
    expect(togglePill).toHaveTextContent('2');
    expect(teamCard.querySelector('.global-sidebar-team-avatar-img')).not.toBeNull();
    expect(teamCard.querySelector('[data-global-sidebar-team-pinned]')).not.toBeNull();
    expect(teamCard.querySelector('[data-global-sidebar-team-summary]')).toHaveTextContent('请推进侧栏对话模式 v3 落地');
    expect(document.querySelector('[data-global-sidebar-session-row]')).toBeNull();

    // 2. Clicking team card body opens the team leader session directly
    await act(async () => {
      fireEvent.click(teamCard);
    });
    expect(onOpenSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'sess-leader' }),
      expect.objectContaining({ id: 'team-chat' }),
    );
    expect(teamCard).toHaveAttribute('aria-expanded', 'false');

    // 3. Clicking the count pill expands avatar-free member rows without switching chat
    onOpenSession.mockClear();
    fireEvent.click(togglePill);
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(teamCard).toHaveAttribute('aria-expanded', 'true');
    await waitFor(() => {
      expect(document.querySelectorAll('[data-global-sidebar-session-row]')).toHaveLength(2);
    });
    expect(document.querySelectorAll('[data-global-sidebar-team-sublist] .global-sidebar-team-avatar-img')).toHaveLength(0);

    // Collapse back before testing modal auto-expand
    fireEvent.click(togglePill);
    expect(teamCard).toHaveAttribute('aria-expanded', 'false');

    // 4. Clicking + opens CreateTeamMemberModal and persists session + employee end-to-end
    fireEvent.click(teamCard.querySelector<HTMLButtonElement>('[data-global-sidebar-team-add-member]')!);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('所属团队：ATM修改-Gemini')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/成员名称/), { target: { value: '美杜莎' } });
    fireEvent.click(screen.getByRole('button', { name: '独立复核' }));
    fireEvent.click(screen.getByRole('button', { name: '重要操作需确认' }));

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '创建并对话' }));
    });

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith('/work/atm-chat', 'builtin', expect.objectContaining({
        permissionMode: 'auto',
      }));
    });
    expect(mocks.updateSession).toHaveBeenCalledWith('sess-new-member', {
      title: '美杜莎',
      titleSource: 'user',
    });
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_create_employee', {
      input: expect.objectContaining({
        teamAgentId: 'agent-team-chat',
        name: '美杜莎',
        roleTitle: '独立复核',
        permissionMode: 'auto',
        activeSessionId: 'sess-new-member',
      }),
    });
    expect(teamCard).toHaveAttribute('aria-expanded', 'true');
    expect(onOpenSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'sess-new-member', title: '美杜莎' }),
      expect.objectContaining({ id: 'team-chat' }),
    );
  });

  it('propagates team external runtime & native permissionMode, rolls back orphan session on createEmployee failure, and auto-expands team on search hit without mutating persisted keys', async () => {
    mocks.forcedRail = false;
    mocks.isTauri = true;
    const onOpenSession = vi.fn(async () => true);

    mocks.config.agents = [
      {
        id: 'agent-agy-team',
        name: 'Agy 团队',
        workspacePath: '/work/agy-team',
        runtime: 'antigravity',
      } as never,
    ];
    mocks.projects.push({
      id: 'team-agy',
      agentId: 'agent-agy-team',
      name: 'Agy 团队',
      path: '/work/agy-team',
    });

    const now = Date.now();
    const existingSession = {
      id: 'sess-agy-1',
      agentDir: '/work/agy-team',
      title: '现有成员',
      createdAt: new Date(now - 2 * 60 * 60 * 1000).toISOString(),
      lastActiveAt: new Date(now - 60 * 60 * 1000).toISOString(),
    };
    mocks.taskData.sessions.push(existingSession);

    const createdIso = new Date(now - 60_000).toISOString();
    const createdSession = {
      id: 'sess-agy-orphan',
      agentDir: '/work/agy-team',
      title: 'New Chat',
      createdAt: createdIso,
      lastActiveAt: createdIso,
    };
    mocks.deleteSessionClient.mockResolvedValue({ deleted: true });
    mocks.createSession.mockResolvedValue(createdSession);
    mocks.updateSession.mockResolvedValue({ ...createdSession, title: '海波东', titleSource: 'user' });
    mocks.invoke.mockImplementation(async (cmd: string): Promise<unknown> => {
      if (cmd === 'cmd_list_employees') return [];
      if (cmd === 'cmd_create_employee') {
        return Promise.reject('磁盘写入失败：员工配置只读');
      }
      return undefined;
    });

    renderSidebar({ tabs: [meetingTab], activeTab: meetingTab, onOpenSession });

    await waitFor(() => {
      expect(workspaceListScope().getByText('Agy 团队')).toBeInTheDocument();
    });

    const teamCard = workspaceListScope().getByText('Agy 团队').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    expect(teamCard).toHaveAttribute('aria-expanded', 'false');

    // 1. Create member on an antigravity team: verifies runtime + runtimeSource + native permissionMode
    //    AND verifies orphan session rollback + raw Tauri string error display when createEmployee rejects.
    fireEvent.click(teamCard.querySelector<HTMLButtonElement>('[data-global-sidebar-team-add-member]')!);
    fireEvent.change(screen.getByLabelText(/成员名称/), { target: { value: '海波东' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '创建并对话' }));
    });

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith('/work/agy-team', 'antigravity', expect.objectContaining({
        runtimeSource: 'system-cli',
        permissionMode: 'dangerously-skip-permissions',
      }));
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('磁盘写入失败：员工配置只读');
    expect(mocks.deleteSessionClient).toHaveBeenCalledWith('sess-agy-orphan');
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // 2. Opening a matched session from search overlay temporarily expands the collapsed team card
    //    without mutating persisted expandedTeamCardKeys, and manual toggle collapses it cleanly.
    const searchButtons = screen.getAllByRole('button', { name: String(i18n.t('app:globalSidebar.search')) });
    const visibleSearchBtn = searchButtons.find((btn) => !btn.hasAttribute('inert'))!;
    fireEvent.click(visibleSearchBtn);
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Open search session test' }));
    });

    expect(teamCard).toHaveAttribute('aria-expanded', 'true');
    const persistedRaw = window.localStorage.getItem(GLOBAL_SIDEBAR_PREFERENCE_KEY);
    if (persistedRaw) {
      const parsed = JSON.parse(persistedRaw) as { expandedTeamCardKeys?: string[] };
      expect(parsed.expandedTeamCardKeys ?? []).not.toContain('/work/agy-team');
    }

    fireEvent.click(teamCard.querySelector<HTMLButtonElement>('[data-global-sidebar-team-toggle]')!);
    expect(teamCard).toHaveAttribute('aria-expanded', 'false');
  });

  it('preserves managed-provider identity when creating a member with global default on a managed Codex (codex-sub) team', async () => {
    mocks.forcedRail = false;
    mocks.isTauri = true;
    const onOpenSession = vi.fn(async () => true);

    mocks.config.agents = [
      {
        id: 'agent-codex-managed',
        name: 'Codex 托管团队',
        workspacePath: '/work/codex-managed',
        runtime: 'codex',
        providerId: 'codex-sub',
        model: 'gpt-5.3-codex',
        runtimeConfig: { source: 'managed-provider', model: 'gpt-5.3-codex' },
      } as never,
    ];
    mocks.projects.push({
      id: 'team-codex-managed',
      agentId: 'agent-codex-managed',
      name: 'Codex 托管团队',
      path: '/work/codex-managed',
    });

    const createdIso = new Date(Date.now() - 60_000).toISOString();
    const createdSession = {
      id: 'sess-codex-managed-1',
      agentDir: '/work/codex-managed',
      title: 'New Chat',
      createdAt: createdIso,
      lastActiveAt: createdIso,
    };
    mocks.createSession.mockResolvedValue(createdSession);
    mocks.updateSession.mockResolvedValue({ ...createdSession, title: '云韵', titleSource: 'user' });
    mocks.invoke.mockImplementation(async (cmd: string, args?: unknown): Promise<unknown> => {
      if (cmd === 'cmd_list_employees') return [];
      if (cmd === 'cmd_create_employee') {
        const input = (args as { input: Record<string, unknown> }).input;
        return {
          id: 'emp-codex-managed-1',
          teamAgentId: input.teamAgentId,
          name: input.name,
          roleTitle: input.roleTitle,
          permissionMode: input.permissionMode,
          activeSessionId: input.activeSessionId,
          archivedSessionIds: [],
          createdAt: createdIso,
          updatedAt: createdIso,
        };
      }
      return undefined;
    });

    renderSidebar({ tabs: [meetingTab], activeTab: meetingTab, onOpenSession });

    await waitFor(() => {
      expect(workspaceListScope().getByText('Codex 托管团队')).toBeInTheDocument();
    });

    const teamCard = workspaceListScope().getByText('Codex 托管团队').closest<HTMLElement>('[data-global-sidebar-workspace-row]')!;
    fireEvent.click(teamCard.querySelector<HTMLButtonElement>('[data-global-sidebar-team-add-member]')!);
    fireEvent.change(screen.getByLabelText(/成员名称/), { target: { value: '云韵' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '创建并对话' }));
    });

    await waitFor(() => {
      expect(mocks.createSession).toHaveBeenCalledWith('/work/codex-managed', 'codex', expect.objectContaining({
        runtimeSource: 'managed-provider',
        providerId: 'codex-sub',
        model: 'gpt-5.3-codex',
        providerExecutionIdentity: {
          kind: 'runtime-backed-provider',
          providerId: 'codex-sub',
          runtime: 'codex',
          runtimeSource: 'managed-provider',
          model: 'gpt-5.3-codex',
        },
        permissionMode: 'no-restrictions',
      }));
    });
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_create_employee', {
      input: expect.objectContaining({
        teamAgentId: 'agent-codex-managed',
        name: '云韵',
        permissionMode: 'no-restrictions',
        activeSessionId: 'sess-codex-managed-1',
      }),
    });
  });

  it('keeps the running badge after the title in the Scheme A badge slot', () => {
    mocks.forcedRail = false;
    mocks.projects.push({ id: 'project-scheme-c', name: 'SchemeC', path: '/work/scheme-c' });
    const now = Date.now();
    mocks.taskData.sessions.push(
      {
        id: 'sess-dense-run',
        agentDir: '/work/scheme-c',
        title: '管家负责人',
        pinnedAt: new Date(now - 10_000).toISOString(),
        favorite: true,
        createdAt: new Date(now - 60_000).toISOString(),
        lastActiveAt: new Date(now - 5_000).toISOString(),
      },
      {
        id: 'sess-wait-high',
        agentDir: '/work/scheme-c',
        title: '等待拍板',
        createdAt: new Date(now - 60_000).toISOString(),
        lastActiveAt: new Date(now - 15_000).toISOString(),
      },
    );
    mocks.taskData.sessionTagsMap = new Map([
      ['sess-dense-run', [
        { type: 'im', platform: '微信', icon: '/weixin.jpeg', warning: true },
        { type: 'background', status: 'running' },
      ]],
    ]);
    mocks.activity = new Map([
      ['sess-dense-run', 'running'],
      ['sess-wait-high', 'waiting_for_user'],
    ]);

    renderSidebar({ activeWorkspacePath: '/work/scheme-c' });
    expandAllTeamCards();

    const denseRow = screen.getByRole('button', { name: /管家负责人/ }).closest('[data-global-sidebar-session-row]') as HTMLElement;
    const titleEl = denseRow.querySelector('[data-global-sidebar-session-title]') as HTMLElement;
    expect(denseRow.querySelector('[data-global-sidebar-running-anchor]')).toBeNull();
    expect(denseRow.querySelector('button')?.firstElementChild).toBe(titleEl);
    const bgBadge = denseRow.querySelector('[data-session-tag="background"]') as HTMLElement;
    expect(bgBadge).toHaveAttribute('data-session-tag-status', 'running');
    expect(bgBadge.querySelector('svg.app-icon-background-progress.animate-spin')).toBeInTheDocument();
    expect(titleEl.compareDocumentPosition(bgBadge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bgBadge.closest('.sidebar-tail')).not.toBeNull();
    expect(denseRow.title).toContain('微信 · 微信推送额度已耗尽，请在微信发任意消息续期');
    expect(denseRow.title).toContain('后台运行中');
    expect(denseRow.querySelectorAll('[data-session-tag="background"]')).toHaveLength(1);

    // Scheme A reserves the ordinary tail width while actions overlay its three slots.
    const pinEl = denseRow.querySelector('[data-global-sidebar-session-pinned]') as HTMLElement;
    const imBadgeEl = denseRow.querySelector('[data-session-tag="im"]') as HTMLElement;
    const dateEl = denseRow.querySelector('[data-global-sidebar-session-date]') as HTMLElement;
    expect(pinEl.closest('.sidebar-tail')).not.toBeNull();
    expect(imBadgeEl.closest('.sidebar-tail')).not.toBeNull();
    expect(dateEl.closest('.sidebar-tail')).not.toBeNull();

    // CSS places actions over the reserved idle tail, and in flow before priority text.
    const actionsEl = denseRow.querySelector('[data-global-sidebar-session-action-overlay]') as HTMLElement;
    expect(actionsEl).not.toHaveClass('absolute');
    const moreBtn = within(actionsEl).getByRole('button', { name: String(i18n.t('launcher:rightRail.more')) });
    const favBtn = within(actionsEl).getByRole('button', { name: String(i18n.t('launcher:rightRail.unfavorite')) });
    expect(favBtn).toHaveAttribute('aria-pressed', 'true');
    expect(favBtn).toHaveClass('text-[var(--accent)]');
    fireEvent.click(moreBtn);
    expect(denseRow).toHaveAttribute('data-menu-open', 'true');

    const waitRow = screen.getByRole('button', { name: /等待拍板/ }).closest('[data-global-sidebar-session-row]') as HTMLElement;
    expect(waitRow).toHaveAttribute('data-priority', 'true');
    expect(waitRow.querySelector('[data-global-sidebar-session-title]')).toHaveClass('min-w-0', 'flex-1', 'truncate');
    expect(waitRow.querySelector('.sidebar-value')).toHaveTextContent('待确认');
    expect(waitRow.querySelector('.sidebar-value .truncate')).toBeNull();
    expect(pinEl.closest('.sidebar-pin')).toBe(denseRow.querySelector('.sidebar-badges')?.firstElementChild);
    const indexCss = readFileSync(resolve(import.meta.dirname, '../../index.css'), 'utf8');
    expect(indexCss).toContain('&:not([data-priority]) > .sidebar-tail { visibility: hidden; }');
    expect(indexCss).toContain('&[data-priority] :is(.sidebar-badges, .sidebar-dot) { display: none; }');
    expect(indexCss).toContain('position: static; z-index: 1');
  });

  it('shows 220ms silent hover preview card for non-active rows, cancels on early leave, closes on Escape, and coexists with #573 completed unread dot', () => {
    vi.useFakeTimers();
    try {
      mocks.forcedRail = false;
      const now = Date.now();
      mocks.projects.push({
        id: 'proj-hover-preview',
        name: 'AgenTeam',
        path: '/work/hover-preview',
      });
      mocks.taskData.sessions.push(
        {
          id: 'sess-active-leader',
          agentDir: '/work/hover-preview',
          title: '项目负责人',
          lastMessagePreview: '当前活跃会话内容',
          createdAt: new Date(now - 60_000).toISOString(),
          lastActiveAt: new Date(now - 5_000).toISOString(),
        },
        {
          id: 'sess-completed-worker',
          agentDir: '/work/hover-preview',
          title: 'GPT 员工一号',
          lastMessagePreview: '记忆导入回归测试全部通过',
          createdAt: new Date(now - 60_000).toISOString(),
          lastActiveAt: new Date(now - 10_000).toISOString(),
        },
      );
      mocks.activity = new Map([
        ['sess-completed-worker', 'completed'],
      ]);

      const onOpenSession = vi.fn();
      renderSidebar({
        activeWorkspacePath: '/work/hover-preview',
        activeTab: {
          id: 'tab-hover-leader',
          agentDir: '/work/hover-preview',
          sessionId: 'sess-active-leader',
          view: 'chat',
          title: '项目负责人',
          isGenerating: false,
          hasUnread: false,
          sidecarConfigDisposition: 'adopt',
        },
        onOpenSession,
      });
      expandAllTeamCards();

      const activeRow = screen.getByRole('button', { name: /项目负责人/ }).closest('[data-global-sidebar-session-row]') as HTMLElement;
      const workerRow = screen.getByRole('button', { name: /GPT 员工一号/ }).closest('[data-global-sidebar-session-row]') as HTMLElement;

      // PR #573 completed unread green dot remains intact on the non-active completed session row.
      expect(workerRow.querySelector('[data-session-status-dot="completed"]')).not.toBeNull();

      // Active session row does not trigger hover preview even after 220ms.
      fireEvent.mouseEnter(activeRow);
      act(() => { vi.advanceTimersByTime(260); });
      expect(screen.queryByTestId('session-hover-preview-card')).toBeNull();
      fireEvent.mouseLeave(activeRow);

      // Leaving before 220ms cancels the hover preview.
      fireEvent.mouseEnter(workerRow);
      act(() => { vi.advanceTimersByTime(150); });
      fireEvent.mouseLeave(workerRow);
      act(() => { vi.advanceTimersByTime(200); });
      expect(screen.queryByTestId('session-hover-preview-card')).toBeNull();

      // Staying 220ms on non-active row opens pure in-memory preview card.
      fireEvent.mouseEnter(workerRow);
      act(() => { vi.advanceTimersByTime(220); });
      const card = screen.getByTestId('session-hover-preview-card');
      expect(card).toBeInTheDocument();
      expect(within(card).getByText('记忆导入回归测试全部通过')).toBeInTheDocument();

      // Escape closes the card via useCloseLayer.
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByTestId('session-hover-preview-card')).toBeNull();

      // Re-open and click jump button navigates to the session and closes card.
      fireEvent.mouseEnter(workerRow);
      act(() => { vi.advanceTimersByTime(220); });
      const jumpBtn = within(screen.getByTestId('session-hover-preview-card')).getByRole('button', {
        name: String(i18n.t('app:globalSidebar.hoverPreview.jumpToSession')),
      });
      fireEvent.click(jumpBtn);
      expect(onOpenSession).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('session-hover-preview-card')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

it('aligns session, team and paging tails without moving titles on hover', () => {
  const styles = readFileSync('src/renderer/index.css', 'utf8');
  const source = readFileSync('src/renderer/components/global-sidebar/GlobalSidebar.tsx', 'utf8');
  const narrow = styles.split('@container sidebar-list (max-width: 240px) {')[1].split('\n}')[0];
  expect(narrow).toContain('[data-global-sidebar-session-row][data-priority] > [data-global-sidebar-session-action-overlay] > :not(:first-child) { display: none; }');
  for (const rule of ['auto 6px var(--tail-w)', '--tail-w: 3.4em', '--tail-w: 5em', 'column-gap: 6px', 'gap: 4px', 'visibility: hidden', 'max-width: 240px', 'nth-last-child(n + 2)', 'nth-last-child(n + 3)']) expect(styles).toContain(rule);
  expect(source).toContain('${pagingInset} pr-2');
  expect(source).toContain('pl-4 pr-2');
  expect(source).toContain('pl-2.5 pr-2');
  expect(source).toMatch(/globalSidebar.loadMore[\s\S]*?ChevronDownIcon[\s\S]*?globalSidebar.earlierCount/);
});

it('limits K1 resting borders to the three footer controls', () => {
  const css = readFileSync(resolve(process.cwd(), 'src/renderer/index.css'), 'utf8').replace(/\r\n/g, '\n');
  const controls = css.slice(css.indexOf('/* Keep the same box'), css.indexOf('.sidebar-island-account:hover .sidebar-island-account-label'));
  const footer = '[data-global-sidebar-footer-actions] :is(.sidebar-island-account, .sidebar-island-plugins, .sidebar-island-settings)';
  expect(controls).toContain(footer + ' {\n  border-color: var(--dock-idle-border, transparent);');
  expect(controls).toContain('border-color: var(--dock-hover-border, transparent)');
  expect(controls).toContain('border-color: var(--dock-active-border, transparent)');
  const launcher = controls.slice(controls.indexOf('.launcher-composer-band .workspace-selector-trigger,'));
  expect(launcher).toContain('border: 1px solid transparent');
  expect(launcher.split('}')[0]).not.toContain('--dock-idle-border');
  expect(controls).not.toContain('--peer-review-active-');
  expect(css).toContain('@container sidebar-footer-island (max-width: 231px)');
  expect(css).toContain('.sidebar-island-plugin-stack {\n  width: 36px;');
  expect(css).toContain('width: 20px;\n  height: 20px;\n  border-radius: 6px;');
});
