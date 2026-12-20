import { i18n } from '@/i18n';
/**
 * App-level resident Project Management state + anti-forgetting desktop reminder scheduler.
 *
 * Mounted at the top-level App so that:
 * 1. The GlobalSidebar badge (`alertCount`) stays up to date even when the user
 *    is on another tab.
 * 2. Due / waiting-for-user items fire native OS desktop notifications via Rust
 *    `invoke('cmd_show_notification', ...)` (never `@tauri-apps/plugin-notification`
 *    JS shim) with paired `sessionId + workspacePath` deep-link targets.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

import { getUnmigratedLegacyCronTasks } from '@/api/cronTaskClient';
import {
  listProjectManagementItems,
  markProjectManagementItemNotified,
  subscribeProjectManagementChanged,
} from '@/api/projectManagement';
import { taskCenterAvailable, taskList } from '@/api/taskCenter';
import { useConfig } from '@/hooks/useConfig';
import { useEmployees } from '@/hooks/useEmployees';
import { useSessionActivity } from '@/hooks/useSessionActivity';
import { usePassiveWorkspaceSessions } from '@/hooks/useTaskCenterData';
import type { CronTask } from '@/types/cronTask';
import { isTauriEnvironment } from '@/utils/browserMock';
import { listenWithCleanup } from '@/utils/tauriListen';
import {
  countProjectManagementActiveCoreItems,
  isProjectItemOverdue,
  isProjectItemReminderDue,
  type ProjectAutoOverride,
  type ProjectItem,
} from '../../../shared/types/projectManagement';
import type { Task } from '../../../shared/types/task';
import { aggregateProjectManagementItems } from './autoSyncAggregator';

const REMINDER_POLL_INTERVAL_MS = 60_000;
const LOCAL_DEDUP_COOLDOWN_MS = 30 * 60 * 1000;

const t = i18n.getFixedT(null, 'task');

export interface DispatchProjectRemindersOptions {
  items: readonly ProjectItem[];
  osNotificationsEnabled: boolean;
  activeProjectManagementTabId?: string | null;
  nowMs?: number;
  inMemoryLastFired?: Map<string, number>;
  isTauri?: boolean;
  invokeFn?: typeof invoke;
  markNotifiedFn?: (id: string, notifiedAt: string) => Promise<unknown>;
}

/**
 * Pure-friendly dispatcher for due project reminders.
 * Fires at most one OS notification per eligible item per cooldown window,
 * pairing `sessionId + workspacePath` when both exist (matching Rust
 * `NotificationNavigation::new` contract) and falling back to an already-open
 * `projectmanagement` `tabId`.
 */
export async function dispatchProjectManagementReminders({
  items,
  osNotificationsEnabled,
  activeProjectManagementTabId = null,
  nowMs = Date.now(),
  inMemoryLastFired,
  isTauri = isTauriEnvironment(),
  invokeFn = invoke,
  markNotifiedFn = markProjectManagementItemNotified,
}: DispatchProjectRemindersOptions): Promise<string[]> {
  if (!osNotificationsEnabled || !isTauri) {
    return [];
  }

  const firedIds: string[] = [];
  const nowIso = new Date(nowMs).toISOString();

  for (const item of items) {
    if (!isProjectItemReminderDue(item, nowMs)) {
      continue;
    }
    const lastLocal = inMemoryLastFired?.get(item.id);
    const snoozeMs = item.snoozedUntil ? Date.parse(item.snoozedUntil) : NaN;
    const isFreshSnoozeExpiry =
      !Number.isNaN(snoozeMs)
      && nowMs >= snoozeMs
      && (lastLocal === undefined || lastLocal < snoozeMs);
    if (
      !isFreshSnoozeExpiry
      && lastLocal !== undefined
      && nowMs - lastLocal < LOCAL_DEDUP_COOLDOWN_MS
    ) {
      continue;
    }

    const hasPairedSession = Boolean(item.targetSessionId?.trim() && item.workspacePath?.trim());
    const sessionId = hasPairedSession ? item.targetSessionId!.trim() : null;
    const workspacePath = hasPairedSession ? item.workspacePath!.trim() : null;
    const tabId = !hasPairedSession ? (activeProjectManagementTabId ?? null) : null;

    const overdue = isProjectItemOverdue(item, new Date(nowMs));
    const title = overdue
      ? t('projectManagement.lateTitle', { title: item.title })
      : item.status === 'waiting_user'
        ? t('projectManagement.waitTitle', { title: item.title })
        : t('projectManagement.soonTitle', { title: item.title });
    const body = item.blockerNote?.trim()
      ? `${item.teamName}｜${item.blockerNote.trim()}`
      : t('projectManagement.notify', { team: item.teamName, date: item.dueDate });

    // Record local dedup before awaiting IPC to prevent overlapping poll sweeps.
    inMemoryLastFired?.set(item.id, nowMs);

    try {
      await invokeFn('cmd_show_notification', {
        title,
        body,
        tabId,
        sessionId,
        workspacePath,
      });
      firedIds.push(item.id);
      try {
        await markNotifiedFn(item.id, nowIso);
      } catch (markErr) {
        console.warn('[ProjectManagement] Failed to persist lastNotifiedAt:', markErr);
      }
    } catch (error) {
      // Allow retry on next sweep if OS notification invocation itself failed.
      inMemoryLastFired?.delete(item.id);
      console.warn('[ProjectManagement] cmd_show_notification failed:', error);
    }
  }

  return firedIds;
}

export interface UseProjectManagementRemindersOptions {
  osNotificationsEnabled: boolean;
  projectManagementTabId: string | null;
}

export function useProjectManagementReminders({
  osNotificationsEnabled,
  projectManagementTabId,
}: UseProjectManagementRemindersOptions): {
  items: ProjectItem[];
  alertCount: number;
  refresh: () => Promise<void>;
} {
  const { projects, config } = useConfig();
  const agents = config?.agents;
  const employees = useEmployees();
  const visibleWorkspacePaths = useMemo(
    () => projects.filter((p) => !p.hidden && !p.internal).map((p) => p.path),
    [projects],
  );
  const { sessions } = usePassiveWorkspaceSessions(visibleWorkspacePaths);
  const sessionActivity = useSessionActivity();

  const [manualItems, setManualItems] = useState<ProjectItem[]>([]);
  const [autoOverrides, setAutoOverrides] = useState<Record<string, ProjectAutoOverride>>({});
  const [hiddenAutoKeys, setHiddenAutoKeys] = useState<string[]>([]);
  const [liveTasks, setLiveTasks] = useState<Task[]>([]);
  const [legacyCronTasks, setLegacyCronTasks] = useState<CronTask[]>([]);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const pendingRefreshRef = useRef(false);
  const lastFiredRef = useRef<Map<string, number>>(new Map());
  const osNotificationsRef = useRef(osNotificationsEnabled);
  const tabIdRef = useRef(projectManagementTabId);

  osNotificationsRef.current = osNotificationsEnabled;
  tabIdRef.current = projectManagementTabId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (inFlightRef.current) {
      pendingRefreshRef.current = true;
      return;
    }
    inFlightRef.current = true;
    try {
      const [docResult, tasksResult, legacyCronResult] = await Promise.allSettled([
        listProjectManagementItems(),
        taskCenterAvailable() ? taskList() : Promise.resolve([] as Task[]),
        taskCenterAvailable() ? getUnmigratedLegacyCronTasks() : Promise.resolve([] as CronTask[]),
      ]);
      if (!mountedRef.current) return;
      if (docResult.status === 'fulfilled' && docResult.value) {
        setManualItems(Array.isArray(docResult.value.items) ? docResult.value.items : []);
        setAutoOverrides(docResult.value.autoOverrides ?? {});
        setHiddenAutoKeys(docResult.value.hiddenAutoKeys ?? []);
      }
      if (tasksResult.status === 'fulfilled' && Array.isArray(tasksResult.value)) {
        setLiveTasks(tasksResult.value);
      }
      if (legacyCronResult.status === 'fulfilled' && Array.isArray(legacyCronResult.value)) {
        setLegacyCronTasks(legacyCronResult.value);
      }
    } catch {
      // Sidecar may not be ready yet during early app boot; ignore silently until next tick.
    } finally {
      inFlightRef.current = false;
      if (pendingRefreshRef.current && mountedRef.current) {
        pendingRefreshRef.current = false;
        void refresh();
      }
    }
  }, []);

  useEffect(() => {
    void refresh();
    const unsubscribe = subscribeProjectManagementChanged(() => {
      void refresh();
    });
    const handleFocus = () => {
      void refresh();
    };
    window.addEventListener('focus', handleFocus);
    const timer = window.setInterval(() => {
      void refresh();
    }, REMINDER_POLL_INTERVAL_MS);
    // Mirror ProjectManagementPage's real-time Task Center refresh so the sidebar badge
    // updates immediately when a core task completes or background automation flips to waiting_user,
    // instead of lagging up to one 60s poll interval. Guard on the shared Tauri env check
    // (same semantics as taskCenterAvailable) rather than calling the taskCenter mock surface.
    const taskListenerController = new AbortController();
    if (isTauriEnvironment()) {
      void listenWithCleanup('task:status-changed', () => {
        void refresh();
      }, taskListenerController.signal);
    }

    return () => {
      taskListenerController.abort();
      unsubscribe();
      window.removeEventListener('focus', handleFocus);
      window.clearInterval(timer);
    };
  }, [refresh]);

  const items = useMemo(
    () =>
      aggregateProjectManagementItems({
        projects,
        agents,
        employees,
        sessions,
        sessionActivity,
        tasks: liveTasks,
        cronTasks: legacyCronTasks,
        manualItems,
        autoOverrides,
        hiddenAutoKeys,
      }),
    [agents, autoOverrides, employees, hiddenAutoKeys, legacyCronTasks, liveTasks, manualItems, projects, sessionActivity, sessions],
  );

  useEffect(() => {
    if (items.length === 0) return;
    void dispatchProjectManagementReminders({
      items,
      osNotificationsEnabled: osNotificationsRef.current,
      activeProjectManagementTabId: tabIdRef.current,
      inMemoryLastFired: lastFiredRef.current,
    });
  }, [items]);

  // Sidebar badge mirrors the default Project Management view's active core items
  // (hidden background automation and completed items are excluded via the shared helper).
  const alertCount = useMemo(() => countProjectManagementActiveCoreItems(items), [items]);

  return { items, alertCount, refresh };
}
