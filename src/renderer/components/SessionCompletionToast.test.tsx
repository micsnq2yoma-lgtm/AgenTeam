import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMetadata } from '@/api/sessionClient';
import type { EmployeeRecord } from '@/config/services/employeeService';
import type { Project } from '@/config/types';
import type { SessionActivity } from '@/hooks/useSessionActivity';
import { i18n } from '@/i18n';

import { SessionCompletionToastHost } from './SessionCompletionToast';

const mocks = vi.hoisted(() => ({
  activity: new Map<string, SessionActivity>(),
  listeners: new Set<() => void>(),
  sessions: [] as SessionMetadata[],
  employees: [] as EmployeeRecord[],
}));

vi.mock('@/hooks/useSessionActivity', async () => {
  const { useSyncExternalStore } = await import('react');
  const getSessionActivitySnapshot = () => mocks.activity;
  const subscribeSessionActivity = (notify: () => void) => {
    mocks.listeners.add(notify);
    return () => { mocks.listeners.delete(notify); };
  };
  return {
    getSessionActivitySnapshot,
    subscribeSessionActivity,
    useSessionActivity: () => useSyncExternalStore(subscribeSessionActivity, getSessionActivitySnapshot),
  };
});
vi.mock('@/hooks/taskCenterStore', () => ({
  subscribePassive: () => () => undefined,
  getSnapshot: () => ({ sessions: mocks.sessions }),
}));
vi.mock('@/hooks/useEmployees', () => {
  const none = new Set<string>();
  return { useEmployees: () => mocks.employees, useDeletedEmployeeSessions: () => none };
});

const projects = [
  { id: 'a', agentId: 'a', name: '团队甲', path: '/work/a' },
  { id: 'b', agentId: 'b', name: '团队乙', path: '/work/b' },
] as Project[];
const stamp = '2026-12-24T00:00:00.000Z';
const session = (id: string, dir: string): SessionMetadata => ({
  id, agentDir: dir, title: `会话 ${id}`, createdAt: stamp, lastActiveAt: stamp,
});
const employee = (id: string, activeSessionId: string, roleTitle: string) => ({
  id, teamAgentId: 'b', activeSessionId, name: roleTitle, roleTitle, archivedSessionIds: [], createdAt: stamp, updatedAt: stamp,
}) as unknown as EmployeeRecord;

const onOpenSession = vi.fn();
const host = (activeSessionId = 'viewing') => (
  <SessionCompletionToastHost
    activeTabId="tab"
    activeSessionId={activeSessionId}
    projects={projects}
    onOpenSession={onOpenSession}
  />
);
const toasts = () => Array.from(document.querySelectorAll<HTMLElement>('[data-session-completion-toast]'));
const ids = () => toasts().map((toast) => toast.dataset.sessionCompletionToast);
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

function setup() {
  const view = render(host());
  const set = (entries: [string, SessionActivity][], activeSessionId?: string) => {
    act(() => {
      mocks.activity = new Map(entries);
      mocks.listeners.forEach((notify) => notify());
    });
    view.rerender(host(activeSessionId));
  };
  const finish = (...sessionIds: string[]) => {
    set(sessionIds.map((id) => [id, 'running']));
    set(sessionIds.map((id) => [id, 'completed']));
  };
  return { set, finish };
}

describe('SessionCompletionToastHost', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    onOpenSession.mockReset();
    mocks.activity = new Map();
    mocks.employees = [employee('lead', 'leader', '项目负责人'), employee('dev', 'member', '执行智能体')];
    mocks.sessions = [
      session('viewing', '/work/a'), session('plain', '/work/a'), session('plain-2', '/work/a'),
      session('leader', '/work/b'), session('member', '/work/b'),
    ];
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('announces a leader and an ordinary session finished elsewhere', () => {
    const { finish } = setup();
    finish('leader');
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toHaveTextContent('团队乙 · 项目负责人');
    finish('plain');
    expect(ids()).toEqual(['plain']);
    expect(toasts()[0]).toHaveTextContent('团队甲 · 会话 plain');
  });

  it('opens the session and closes the toast', () => {
    const { finish } = setup();
    finish('leader');
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('app:sessionCompletionToast.view')) }));
    expect(onOpenSession).toHaveBeenCalledWith(mocks.sessions[3], projects[1]);
    expect(toasts()).toHaveLength(0);
  });

  it('closes after four seconds, or at once from the close button', () => {
    const { finish } = setup();
    finish('leader');
    advance(3_999);
    expect(toasts()[0]).not.toHaveAttribute('data-leaving');
    advance(1);
    expect(toasts()[0]).toHaveAttribute('data-leaving');
    advance(200);
    expect(toasts()).toHaveLength(0);

    finish('leader');
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('common:actions.close')) }));
    advance(200);
    expect(toasts()).toHaveLength(0);
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it('pauses while hovered or focused and resumes with the remaining time', () => {
    const { finish } = setup();
    finish('leader');
    advance(3_000);
    fireEvent.mouseEnter(toasts()[0]);
    advance(10_000);
    const view = screen.getByRole('button', { name: String(i18n.t('app:sessionCompletionToast.view')) });
    act(() => view.focus());
    fireEvent.mouseLeave(toasts()[0]);
    advance(10_000);
    expect(toasts()[0]).not.toHaveAttribute('data-leaving');
    act(() => view.blur());
    advance(999);
    expect(toasts()[0]).not.toHaveAttribute('data-leaving');
    advance(201);
    advance(200);
    expect(toasts()).toHaveLength(0);
  });

  it('stays silent for members, the viewed session and cold snapshots', () => {
    mocks.activity = new Map([['leader', 'completed']]);
    const { set, finish } = setup();
    expect(toasts()).toHaveLength(0);
    set([]);
    set([['leader', 'completed'], ['plain', 'completed']]);
    expect(toasts()).toHaveLength(0);
    finish('member');
    finish('viewing');
    expect(toasts()).toHaveLength(0);
  });

  it('stays silent when the window is hidden or unfocused, and does not replay later', () => {
    const { finish, set } = setup();
    vi.mocked(document.hasFocus).mockReturnValue(false);
    finish('leader');
    vi.mocked(document.hasFocus).mockReturnValue(true);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    finish('plain');
    visibility.mockReturnValue('visible');
    set([['leader', 'completed'], ['plain', 'completed']]);
    expect(toasts()).toHaveLength(0);
  });

  it('keeps the newest two and drops one once its result is read', () => {
    const { set } = setup();
    set([['leader', 'running'], ['plain', 'running'], ['plain-2', 'running']]);
    set([['leader', 'completed'], ['plain', 'running'], ['plain-2', 'running']]);
    set([['leader', 'completed'], ['plain', 'completed'], ['plain-2', 'running']]);
    set([['leader', 'completed'], ['plain', 'completed'], ['plain-2', 'completed']]);
    expect(ids()).toEqual(['plain-2', 'plain']);
    set([['leader', 'completed'], ['plain', 'completed'], ['plain-2', 'completed']], 'plain');
    expect(ids()).toEqual(['plain-2']);
    set([]);
    expect(toasts()).toHaveLength(0);
  });
});
