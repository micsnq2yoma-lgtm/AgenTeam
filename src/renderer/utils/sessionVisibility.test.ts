import { describe, expect, it } from 'vitest';

import {
  collapseAutomationSessionsByTask,
  collectArchivedEmployeeSessionIds,
  filterVisibleSessions,
  isAutomationSession,
  isSessionVisible,
  type SessionVisibilityCandidate,
} from './sessionVisibility';

type TestStatus = 'working' | 'scheduled' | 'on-call' | 'idle' | 'resting';
const STATUS_ORDER: readonly TestStatus[] = ['working', 'scheduled', 'on-call', 'idle', 'resting'];
const compareStatus = (a: TestStatus, b: TestStatus) => STATUS_ORDER.indexOf(a) - STATUS_ORDER.indexOf(b);

describe('sessionVisibility', () => {
  const ordinary: SessionVisibilityCandidate = {
    id: 'ordinary',
    origin: { kind: 'desktop', surface: 'new_chat_button' },
  };
  const ordinaryWithCron: SessionVisibilityCandidate = {
    id: 'ordinary-with-cron',
    origin: { kind: 'desktop', surface: 'new_chat_button' },
    cronTaskId: 'attached-cron',
  };
  const imWithCron: SessionVisibilityCandidate = {
    id: 'im-with-cron',
    origin: { kind: 'agent-channel', surface: 'channel_message' },
    cronTaskId: 'attached-im-cron',
  };
  const archivedEmployee: SessionVisibilityCandidate = {
    id: 'emp-archived',
    origin: { kind: 'desktop', surface: 'new_chat_button' },
  };
  const maintenanceGardener: SessionVisibilityCandidate = {
    id: 'maint-gardener',
    origin: { kind: 'automation', surface: 'cron' },
    systemMaintenanceKind: 'memory_gardener',
  };
  const maintenanceMolt: SessionVisibilityCandidate = {
    id: 'maint-molt',
    systemMaintenanceKind: 'memory_molt',
  };
  const runningAutomation: SessionVisibilityCandidate = {
    id: 'auto-running',
    origin: { kind: 'automation', surface: 'cron' },
    cronTaskId: 'task-1',
  };
  const finishedAutomation: SessionVisibilityCandidate = {
    id: 'auto-finished',
    origin: { kind: 'automation', surface: 'task_run' },
    cronTaskId: 'task-2',
  };
  const legacyAutomation: SessionVisibilityCandidate = {
    id: 'auto-legacy',
    cronTaskId: 'legacy-task',
  };
  const automationWithoutTaskId: SessionVisibilityCandidate = {
    id: 'auto-no-task-id',
    origin: { kind: 'automation', surface: 'task_run' },
  };
  const meetingSession: SessionVisibilityCandidate = {
    id: 'meeting-room-1',
    origin: { kind: 'desktop', surface: 'new_chat_button' },
    sessionKind: 'meeting',
  };

  it('keeps an active desk visible despite an older archive reference', () => {
    const ids = collectArchivedEmployeeSessionIds([
      { archivedSessionIds: ['past', 'shared'] },
      { activeSessionId: 'shared' },
    ]);
    expect([...ids]).toEqual(['past']);
  });

  it('collects archived employee session ids cleanly', () => {
    const ids = collectArchivedEmployeeSessionIds([
      { archivedSessionIds: ['a1', 'a2'] },
      { archivedSessionIds: [] },
      {},
      { archivedSessionIds: ['a2', 'a3'] },
    ]);
    expect([...ids].sort()).toEqual(['a1', 'a2', 'a3']);
  });

  it('identifies automation sessions without misclassifying ordinary sessions with cronTaskId', () => {
    expect(isAutomationSession(ordinary)).toBe(false);
    expect(isAutomationSession(ordinaryWithCron)).toBe(false);
    expect(isAutomationSession(imWithCron)).toBe(false);
    expect(isAutomationSession(runningAutomation)).toBe(true);
    expect(isAutomationSession(finishedAutomation)).toBe(true);
    expect(isAutomationSession(legacyAutomation)).toBe(true);
    expect(isAutomationSession(automationWithoutTaskId)).toBe(true);
  });

  it('hides system maintenance, archived employee, and all automation sessions when showAutomationSessions is false', () => {
    const policy = {
      showAutomationSessions: false,
      archivedEmployeeSessionIds: new Set(['emp-archived']),
    };
    const all = [
      ordinary,
      ordinaryWithCron,
      imWithCron,
      archivedEmployee,
      maintenanceGardener,
      maintenanceMolt,
      runningAutomation,
      finishedAutomation,
      legacyAutomation,
      automationWithoutTaskId,
      meetingSession,
    ];

    expect(filterVisibleSessions(all, policy).map((s) => s.id)).toEqual([
      'ordinary',
      'ordinary-with-cron',
      'im-with-cron',
    ]);
    expect(isSessionVisible({ id: 'temp', sessionKind: 'ephemeral' }, policy)).toBe(false);
    expect(isSessionVisible(runningAutomation, policy)).toBe(false);
    expect(isSessionVisible(archivedEmployee, policy)).toBe(false);
    expect(isSessionVisible(maintenanceGardener, policy)).toBe(false);
    expect(isSessionVisible(maintenanceMolt, policy)).toBe(false);
    expect(isSessionVisible({ id: 'atm-assistant', sessionKind: 'assistant' }, policy)).toBe(false);
    expect(isSessionVisible({ id: 'hidden-sess', hidden: true }, policy)).toBe(false);
  });

  it('includes all automation sessions while still hiding system maintenance and archived employee sessions when showAutomationSessions is true', () => {
    const policy = {
      showAutomationSessions: true,
      archivedEmployeeSessionIds: new Set(['emp-archived']),
    };
    const all = [
      ordinary,
      ordinaryWithCron,
      archivedEmployee,
      maintenanceGardener,
      runningAutomation,
      finishedAutomation,
      legacyAutomation,
      automationWithoutTaskId,
      meetingSession,
    ];

    expect(filterVisibleSessions(all, policy).map((s) => s.id)).toEqual([
      'ordinary',
      'ordinary-with-cron',
      'auto-running',
      'auto-finished',
      'auto-legacy',
      'auto-no-task-id',
    ]);
  });

  it('collapses automation runs sharing a cronTaskId for TeamOffice while keeping distinct seats for automation without cronTaskId', () => {
    const runLatest: SessionVisibilityCandidate = {
      id: 'run-latest',
      origin: { kind: 'automation', surface: 'cron' },
      cronTaskId: 'task-daily',
    };
    const runOlderRunning: SessionVisibilityCandidate = {
      id: 'run-older-running',
      origin: { kind: 'automation', surface: 'cron' },
      cronTaskId: 'task-daily',
    };
    const runStandaloneA: SessionVisibilityCandidate = {
      id: 'standalone-a',
      origin: { kind: 'automation', surface: 'task_run' },
    };
    const runStandaloneB: SessionVisibilityCandidate = {
      id: 'standalone-b',
      origin: { kind: 'automation', surface: 'task_run' },
    };

    const statuses = new Map<string, TestStatus>([
      ['ordinary', 'idle'],
      ['run-latest', 'idle'],
      ['run-older-running', 'working'],
      ['standalone-a', 'resting'],
      ['standalone-b', 'idle'],
    ]);

    const collapsed = collapseAutomationSessionsByTask(
      [ordinary, runLatest, runOlderRunning, runStandaloneA, runStandaloneB],
      (s) => statuses.get(s.id) ?? 'idle',
      compareStatus,
    );

    expect(collapsed.map((e) => ({ id: e.session.id, status: e.status, isAutomation: e.isAutomation }))).toEqual([
      { id: 'ordinary', status: 'idle', isAutomation: false },
      { id: 'run-latest', status: 'working', isAutomation: true },
      { id: 'standalone-a', status: 'resting', isAutomation: true },
      { id: 'standalone-b', status: 'idle', isAutomation: true },
    ]);
  });
});
