import { describe, expect, it } from 'vitest';

import {
  countProjectManagementActiveCoreItems,
  isProjectItemActiveCore,
  isProjectItemAlertable,
  isProjectItemHiddenInDefaultView,
  partitionProjectManagementDefaultView,
  type ProjectItem,
  type ProjectItemStatus,
} from './projectManagement';

function makeItem(overrides: Partial<ProjectItem> = {}): ProjectItem {
  return {
    id: 'pm-item',
    title: '事项',
    teamName: '团队',
    status: 'in_progress',
    startDate: '2026-12-13',
    dueDate: '2099-12-30',
    reminderEnabled: false,
    remindAfterHours: 2,
    progressPercent: 50,
    updates: [],
    createdAt: '2026-12-13T01:00:00.000Z',
    updatedAt: '2026-12-13T01:00:00.000Z',
    ...overrides,
  };
}

function makeAutoTask(
  status: ProjectItemStatus,
  overrides: Partial<ProjectItem> = {},
): ProjectItem {
  return makeItem({
    id: `auto-task-${status}`,
    source: 'auto-task',
    autoKey: `task:${status}`,
    isBackgroundAutomation: true,
    status,
    ...overrides,
  });
}

describe('projectManagement default-view helpers', () => {
  it('hides background automation unless explicitly waiting for user', () => {
    expect(isProjectItemHiddenInDefaultView(makeAutoTask('in_progress'))).toBe(true);
    expect(isProjectItemHiddenInDefaultView(makeAutoTask('due_soon'))).toBe(true);
    expect(isProjectItemHiddenInDefaultView(makeAutoTask('paused'))).toBe(true);
    expect(isProjectItemHiddenInDefaultView(makeAutoTask('done'))).toBe(true);
    expect(isProjectItemHiddenInDefaultView(makeAutoTask('waiting_user'))).toBe(false);
  });

  it('hides completed auto-session history but keeps active auto-sessions visible', () => {
    const doneSession = makeItem({ id: 's-done', source: 'auto-session', status: 'done' });
    const activeSession = makeItem({ id: 's-active', source: 'auto-session', status: 'in_progress' });
    expect(isProjectItemHiddenInDefaultView(doneSession)).toBe(true);
    expect(isProjectItemHiddenInDefaultView(activeSession)).toBe(false);
  });

  it('keeps manual items visible regardless of status', () => {
    for (const status of ['waiting_user', 'in_progress', 'due_soon', 'paused', 'done'] as const) {
      expect(isProjectItemHiddenInDefaultView(makeItem({ status }))).toBe(false);
    }
  });

  it('partitions mixed items into default-view visible list and hidden automation count', () => {
    const items: ProjectItem[] = [
      makeItem({ id: 'core-wait', status: 'waiting_user' }),
      makeItem({ id: 'core-progress', status: 'in_progress' }),
      makeItem({ id: 'core-done', status: 'done' }),
      makeAutoTask('in_progress', { id: 'bg-recurring' }),
      makeItem({ id: 'bg-legacy-cron', source: 'auto-cron', isBackgroundAutomation: true, status: 'in_progress' }),
      makeItem({ id: 'session-done', source: 'auto-session', status: 'done' }),
      makeAutoTask('waiting_user', { id: 'bg-waiting-approval' }),
    ];

    const { visibleItems, hiddenAutomationCount } = partitionProjectManagementDefaultView(items);
    expect(visibleItems.map((item) => item.id)).toEqual([
      'core-wait',
      'core-progress',
      'core-done',
      'bg-waiting-approval',
    ]);
    expect(hiddenAutomationCount).toBe(3);
  });

  it('counts only default-view active core items for the sidebar badge', () => {
    const items: ProjectItem[] = [
      makeItem({ id: 'core-wait', status: 'waiting_user' }),
      makeItem({ id: 'core-progress', status: 'in_progress' }),
      makeItem({ id: 'core-paused', status: 'paused' }),
      makeItem({ id: 'core-done', status: 'done' }),
      makeAutoTask('in_progress', { id: 'bg-recurring' }),
      makeItem({ id: 'bg-legacy-cron', source: 'auto-cron', isBackgroundAutomation: true, status: 'in_progress' }),
      makeAutoTask('done', { id: 'bg-done' }),
      makeItem({ id: 'session-done', source: 'auto-session', status: 'done' }),
      makeAutoTask('waiting_user', { id: 'bg-waiting-approval' }),
    ];

    const { visibleItems } = partitionProjectManagementDefaultView(items);
    const rightPanelActiveCore = visibleItems.filter((item) => item.status !== 'done');
    const rightPanelCapsules = visibleItems.reduce(
      (acc, item) => {
        if (item.status === 'done') acc.done += 1;
        else if (isProjectItemAlertable(item)) acc.attention += 1;
        else acc.in_progress += 1;
        return acc;
      },
      { attention: 0, in_progress: 0, done: 0 },
    );

    expect(countProjectManagementActiveCoreItems(items)).toBe(4);
    expect(countProjectManagementActiveCoreItems(items)).toBe(rightPanelActiveCore.length);
    expect(countProjectManagementActiveCoreItems(items)).toBe(
      rightPanelCapsules.attention + rightPanelCapsules.in_progress,
    );
    expect(rightPanelCapsules).toEqual({ attention: 2, in_progress: 2, done: 1 });
  });

  it('treats background automation awaiting user approval as active core (matches right panel)', () => {
    const waitingBackground = makeAutoTask('waiting_user');
    expect(isProjectItemActiveCore(waitingBackground)).toBe(true);
    expect(countProjectManagementActiveCoreItems([waitingBackground])).toBe(1);
  });

  it('returns zero for an empty list', () => {
    expect(countProjectManagementActiveCoreItems([])).toBe(0);
    expect(partitionProjectManagementDefaultView([])).toEqual({ visibleItems: [], hiddenAutomationCount: 0 });
  });
});
