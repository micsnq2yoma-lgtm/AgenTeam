import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  acknowledgeProjectManagementItem,
  createProjectManagementItem,
  deleteProjectManagementItem,
  deliverProjectDecisionReply,
  hideAutoProjectManagementItem,
  listProjectManagementItems,
  overrideAutoProjectManagementItem,
  snoozeProjectManagementItem,
  subscribeProjectManagementChanged,
  updateProjectManagementItem,
} from '@/api/projectManagement';
import { getUnmigratedLegacyCronTasks } from '@/api/cronTaskClient';
import { listenWithCleanup } from '@/utils/tauriListen';
import { taskCenterAvailable, taskList } from '@/api/taskCenter';
import { isLeaderEmployee } from '@/components/global-sidebar/leaderEmployee';
import type { Project } from '@/config/types';
import { useConfig } from '@/hooks/useConfig';
import { useEmployees } from '@/hooks/useEmployees';
import { useSessionActivity } from '@/hooks/useSessionActivity';
import { usePassiveWorkspaceSessions } from '@/hooks/useTaskCenterData';
import type { CronTask } from '@/types/cronTask';
import {
  isProjectItemAlertable,
  type CreateProjectItemInput,
  type ProjectAutoOverride,
  type ProjectItem,
  type ProjectItemStatus,
} from '../../../shared/types/projectManagement';
import type { Task } from '../../../shared/types/task';
import { employeeTeamId, projectIdentityIds } from '../../../shared/teamOwnership';
import { aggregateProjectManagementItems, findItemProject, projectTeamName } from './autoSyncAggregator';
import { CreateProjectItemModal, type TeamOption } from './CreateProjectItemModal';
import { DecisionCardStack } from './DecisionCardStack';
import { ProjectDetailDrawer } from './ProjectDetailDrawer';
import { ProjectGanttView, type GanttTimeScale } from './ProjectGanttView';
import { ProjectKanbanView } from './ProjectKanbanView';
import { ProjectListView } from './ProjectListView';
import type { ProjectManagementBinding } from './tabModule';

export interface ProjectManagementPageProps extends ProjectManagementBinding {
  isActive?: boolean;
}

type ProjectViewMode = 'list' | 'board' | 'gantt';
type FocusFilter = 'all' | 'attention' | 'in_progress' | 'done';

/**
 * Hide background automation (recurring/scheduled/loop tasks & legacy crons unless explicitly
 * waiting for user) and completed auto-synced chat session history by default.
 */
function isBackgroundNoiseItem(item: ProjectItem): boolean {
  if (item.source === 'auto-session' && item.status === 'done') return true;
  if (item.isBackgroundAutomation && item.status !== 'waiting_user') return true;
  return false;
}

function matchesFocusFilter(item: ProjectItem, filter: FocusFilter): boolean {
  if (filter === 'all') return true;
  if (item.status === 'done') return filter === 'done';
  if (isProjectItemAlertable(item)) return filter === 'attention';
  return filter === 'in_progress';
}

export default function ProjectManagementPage({
  isActive = true,
  onOpenSession,
  onOpenWorkspace,
}: ProjectManagementPageProps) {
  const { t } = useTranslation('task');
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
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [viewMode, setViewMode] = useState<ProjectViewMode>('list');
  const [timeScale, setTimeScale] = useState<GanttTimeScale>('day');
  const [focusFilter, setFocusFilter] = useState<FocusFilter>('all');
  const [showBackgroundAutomation, setShowBackgroundAutomation] = useState(false);
  const [doneExpanded, setDoneExpanded] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [activeDecisionId, setActiveDecisionId] = useState<string | null>(null);
  const [flashingItemId, setFlashingItemId] = useState<string | null>(null);
  const [createModalOpen, setCreateModalOpen] = useState(false);

  const mountedRef = useRef(true);
  const exitingDecisionIdsRef = useRef<Set<string>>(new Set());
  const deferredReloadRef = useRef(false);
  const pendingResolvedManualRef = useRef<Map<string, ProjectItem>>(new Map());
  const flashTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
      }
    };
  }, []);

  const loadItems = useCallback(async () => {
    if (exitingDecisionIdsRef.current.size > 0) {
      deferredReloadRef.current = true;
      return;
    }
    try {
      const [docResult, tasksResult, legacyCronResult] = await Promise.allSettled([
        listProjectManagementItems(),
        taskCenterAvailable() ? taskList() : Promise.resolve([] as Task[]),
        taskCenterAvailable() ? getUnmigratedLegacyCronTasks() : Promise.resolve([] as CronTask[]),
      ]);
      if (!mountedRef.current) return;
      if (docResult.status === 'fulfilled') {
        const doc = docResult.value;
        setManualItems(Array.isArray(doc?.items) ? doc.items : []);
        setAutoOverrides(doc?.autoOverrides ?? {});
        setHiddenAutoKeys(doc?.hiddenAutoKeys ?? []);
        setLoadError(null);
      } else {
        const err = docResult.reason;
        setLoadError(err instanceof Error ? err.message : t('projectManagement.loadError'));
      }
      if (tasksResult.status === 'fulfilled' && Array.isArray(tasksResult.value)) {
        setLiveTasks(tasksResult.value);
      }
      if (legacyCronResult.status === 'fulfilled' && Array.isArray(legacyCronResult.value)) {
        setLegacyCronTasks(legacyCronResult.value);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setLoadError(err instanceof Error ? err.message : t('projectManagement.loadError'));
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [t]);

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
      }, t),
    [t, agents, autoOverrides, employees, hiddenAutoKeys, legacyCronTasks, liveTasks, manualItems, projects, sessionActivity, sessions],
  );

  useEffect(() => {
    if (!isActive) return;
    void loadItems();
  }, [isActive, loadItems]);

  useEffect(() => {
    const controller = new AbortController();
    if (taskCenterAvailable()) {
      void listenWithCleanup('task:status-changed', () => { void loadItems(); }, controller.signal);
    }
    const unsubscribe = subscribeProjectManagementChanged(() => {
      void loadItems();
    });
    const handleFocus = () => {
      void loadItems();
    };
    window.addEventListener('focus', handleFocus);
    return () => {
      controller.abort();
      unsubscribe();
      window.removeEventListener('focus', handleFocus);
    };
  }, [loadItems]);

  // Visible teams mapped with their resolved leader's activeSessionId.
  const teamOptions = useMemo<TeamOption[]>(() => {
    return projects
      .filter((project) => !project.hidden)
      .map((project) => {
        const identityIds = projectIdentityIds(project);
        const teamEmps = employees.filter((emp) =>
          identityIds.includes(employeeTeamId(emp)),
        );
        const leader = teamEmps.find((emp) => isLeaderEmployee(emp)) ?? teamEmps[0];
        return {
          id: project.id,
          name: projectTeamName(project, agents),
          agentId: project.agentId,
          workspacePath: project.path,
          leaderSessionId: leader?.activeSessionId,
        };
      });
  }, [agents, employees, projects]);

  const { visibleSourceItems, hiddenAutomationCount } = useMemo(() => {
    if (showBackgroundAutomation) {
      return { visibleSourceItems: items, hiddenAutomationCount: 0 };
    }
    const visible: ProjectItem[] = [];
    let hiddenCount = 0;
    for (const item of items) {
      if (isBackgroundNoiseItem(item)) {
        hiddenCount += 1;
      } else {
        visible.push(item);
      }
    }
    return { visibleSourceItems: visible, hiddenAutomationCount: hiddenCount };
  }, [items, showBackgroundAutomation]);

  const focusCounts = useMemo(() => {
    const counts = {
      all: visibleSourceItems.length,
      attention: 0,
      in_progress: 0,
      done: 0,
    };
    for (const item of visibleSourceItems) {
      if (item.status === 'done') counts.done += 1;
      else if (isProjectItemAlertable(item)) counts.attention += 1;
      else counts.in_progress += 1;
    }
    return counts;
  }, [visibleSourceItems]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return visibleSourceItems.filter((item) => {
      if (!matchesFocusFilter(item, focusFilter)) {
        return false;
      }
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q)
        || item.teamName.toLowerCase().includes(q)
        || (item.blockerNote?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [focusFilter, searchQuery, visibleSourceItems]);

  const decisionQueue = useMemo(
    () => visibleSourceItems.filter((item) => isProjectItemAlertable(item)),
    [visibleSourceItems],
  );

  const handleCapsuleClick = useCallback((key: FocusFilter) => {
    setFocusFilter((prev) => {
      const next = prev === key && key !== 'all' ? 'all' : key;
      if (next === 'done') {
        setDoneExpanded(true);
      }
      return next;
    });
  }, []);

  const selectedItem = useMemo(
    () => items.find((item) => item.id === selectedItemId) ?? null,
    [items, selectedItemId],
  );

  const liveSessionIds = useMemo(
    () => new Set(sessions.map((session) => session.id)),
    [sessions],
  );

  const resolveLeaderTarget = useCallback(
    (item: ProjectItem): { sessionId?: string; project?: Project } => {
      const matchedProject = findItemProject(item, projects)
        ?? (!item.teamId && !item.teamAgentId && !item.workspacePath
          ? projects.find((p) => projectTeamName(p, agents) === item.teamName)
          : undefined);
      const isLiveOrUnloaded = (sid: string) =>
        sessions.length === 0 || liveSessionIds.has(sid);
      // Auto-synced items only jump when their target session still exists in live sessions.
      if (item.source && item.source !== 'manual') {
        const sid = item.targetSessionId?.trim();
        if (sid && liveSessionIds.has(sid)) {
          return { sessionId: sid, project: matchedProject };
        }
        return {};
      }
      // Manual items prefer the team leader's current live activeSessionId over a potentially stale snapshot.
      if (matchedProject?.agentId) {
        const identityIds = projectIdentityIds(matchedProject);
        const teamEmps = employees.filter((e) =>
          identityIds.includes(employeeTeamId(e)),
        );
        const leader = teamEmps.find((e) => isLeaderEmployee(e)) ?? teamEmps[0];
        if (leader?.activeSessionId && isLiveOrUnloaded(leader.activeSessionId)) {
          return { sessionId: leader.activeSessionId, project: matchedProject };
        }
      }
      const manualSid = item.targetSessionId?.trim();
      if (manualSid && isLiveOrUnloaded(manualSid)) {
        return { sessionId: manualSid, project: matchedProject };
      }
      return { project: matchedProject };
    },
    [agents, employees, liveSessionIds, projects, sessions.length],
  );

  const resolveDecisionDeliveryTarget = useCallback(
    (item: ProjectItem): { sessionId: string; workspacePath: string } | null => {
      const target = resolveLeaderTarget(item);
      const sessionId = target.sessionId?.trim();
      const workspacePath = item.workspacePath?.trim() || target.project?.path?.trim();
      if (!sessionId || !workspacePath) {
        return null;
      }
      return { sessionId, workspacePath };
    },
    [resolveLeaderTarget],
  );

  const canOpenItemSession = useCallback(
    (item: ProjectItem) => Boolean(resolveLeaderTarget(item).sessionId),
    [resolveLeaderTarget],
  );

  const canDeliverItemDecision = useCallback(
    (item: ProjectItem) => Boolean(resolveDecisionDeliveryTarget(item)),
    [resolveDecisionDeliveryTarget],
  );

  const handleJumpToLeader = useCallback(
    (item: ProjectItem) => {
      const target = resolveLeaderTarget(item);
      if (target.sessionId) {
        onOpenSession(target.sessionId);
        return;
      }
      if (target.project) {
        onOpenWorkspace(target.project);
      }
    },
    [onOpenSession, onOpenWorkspace, resolveLeaderTarget],
  );

  const handleSelectListItem = useCallback((item: ProjectItem) => {
    if (isProjectItemAlertable(item)) {
      setActiveDecisionId(item.id);
      setSelectedItemId(null);
      return;
    }
    setSelectedItemId(item.id);
  }, []);

  const handleCreateItem = useCallback(async (input: CreateProjectItemInput) => {
    setBusy(true);
    setActionError(null);
    try {
      const created = await createProjectManagementItem(input);
      if (!mountedRef.current) return;
      setManualItems((prev) => [created, ...prev.filter((i) => i.id !== created.id)]);
      if (isProjectItemAlertable(created)) {
        setActiveDecisionId(created.id);
      } else {
        setSelectedItemId(created.id);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, []);

  const handleAcknowledge = useCallback(async (item: ProjectItem) => {
    setBusy(true);
    setActionError(null);
    try {
      const updated = await acknowledgeProjectManagementItem(item.id, 'in_progress');
      if (!mountedRef.current) return;
      if (item.autoKey) {
        setAutoOverrides((prev) => ({
          ...prev,
          [item.autoKey!]: {
            ...(prev[item.autoKey!] ?? {}),
            status: 'in_progress',
            blockerNote: null,
            snoozedUntil: null,
          },
        }));
      } else if ('id' in updated) {
        setManualItems((prev) => prev.map((entry) => (entry.id === updated.id ? updated : entry)));
      }
    } catch (err) {
      if (mountedRef.current) {
        setActionError(err instanceof Error ? err.message : t('projectManagement.confirmError'));
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [t]);

  /**
   * Real inline decision submission:
   * 1. Strictly require a live target session + workspace; refuse delivery otherwise (never fake success).
   * 2. Deliver the reply directly to that session via `/chat/send`.
   * 3. Persist status transition (`in_progress`) via projectManagement backend API.
   * 4. Hold local UI transition until Shatter exit finishes (`handleAfterDecisionExit`) to prevent mid-animation flicker.
   */
  const handleSubmitDecision = useCallback(
    async (item: ProjectItem, replyText: string) => {
      const deliveryTarget = resolveDecisionDeliveryTarget(item);
      if (!deliveryTarget) {
        throw new Error(t('projectManagement.decisionNoLiveSession'));
      }

      exitingDecisionIdsRef.current.add(item.id);
      try {
        await deliverProjectDecisionReply({
          sessionId: deliveryTarget.sessionId,
          workspacePath: deliveryTarget.workspacePath,
          text: replyText,
        });

        if (item.autoKey) {
          await acknowledgeProjectManagementItem(item.id, 'in_progress');
        } else {
          const updated = await updateProjectManagementItem(item.id, {
            status: 'in_progress',
            blockerNote: null,
            snoozedUntil: null,
            appendUpdate: { text: replyText },
          });
          pendingResolvedManualRef.current.set(item.id, updated);
        }
      } catch (err) {
        exitingDecisionIdsRef.current.delete(item.id);
        throw err;
      }
    },
    [resolveDecisionDeliveryTarget, t],
  );

  const handleAfterDecisionExit = useCallback(
    (item: ProjectItem) => {
      exitingDecisionIdsRef.current.delete(item.id);

      if (item.autoKey) {
        setAutoOverrides((prev) => ({
          ...prev,
          [item.autoKey!]: {
            ...(prev[item.autoKey!] ?? {}),
            status: 'in_progress',
            blockerNote: null,
            snoozedUntil: null,
          },
        }));
      } else {
        const updated = pendingResolvedManualRef.current.get(item.id);
        pendingResolvedManualRef.current.delete(item.id);
        setManualItems((prev) =>
          prev.map((entry) =>
            entry.id === item.id
              ? (updated ?? { ...entry, status: 'in_progress', blockerNote: undefined, snoozedUntil: null })
              : entry,
          ),
        );
      }

      setFlashingItemId(item.id);
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
      }
      flashTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) {
          setFlashingItemId((prev) => (prev === item.id ? null : prev));
        }
      }, 720);

      setActiveDecisionId((prev) => {
        if (prev && prev !== item.id) return prev;
        const nextItem = decisionQueue.find((entry) => entry.id !== item.id);
        return nextItem?.id ?? null;
      });

      if (deferredReloadRef.current && exitingDecisionIdsRef.current.size === 0) {
        deferredReloadRef.current = false;
        void loadItems();
      }
    },
    [decisionQueue, loadItems],
  );

  const handleSnooze = useCallback(async (item: ProjectItem, minutes: number) => {
    setBusy(true);
    setActionError(null);
    try {
      const updated = await snoozeProjectManagementItem(item.id, minutes);
      if (!mountedRef.current) return;
      if (item.autoKey) {
        const snoozedUntil =
          updated.snoozedUntil
          ?? new Date(Date.now() + minutes * 60_000).toISOString();
        setAutoOverrides((prev) => ({
          ...prev,
          [item.autoKey!]: {
            ...(prev[item.autoKey!] ?? {}),
            snoozedUntil,
          },
        }));
      } else if ('id' in updated) {
        setManualItems((prev) => prev.map((entry) => (entry.id === updated.id ? updated : entry)));
      }
    } catch (err) {
      if (mountedRef.current) {
        setActionError(err instanceof Error ? err.message : t('projectManagement.snoozeError'));
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [t]);

  const handleChangeStatus = useCallback(
    async (item: ProjectItem, nextStatus: ProjectItemStatus) => {
      setBusy(true);
      setActionError(null);
      try {
        if (item.autoKey) {
          const patch: ProjectAutoOverride =
            nextStatus === 'done'
              ? {
                  status: nextStatus,
                  progressPercent: 100,
                  blockerNote: null,
                  snoozedUntil: null,
                }
              : { status: nextStatus };
          const override = await overrideAutoProjectManagementItem(item.autoKey, patch);
          if (!mountedRef.current) return;
          setAutoOverrides((prev) => ({ ...prev, [item.autoKey!]: override }));
        } else {
          const updated = await updateProjectManagementItem(item.id, { status: nextStatus });
          if (!mountedRef.current) return;
          setManualItems((prev) => prev.map((entry) => (entry.id === updated.id ? updated : entry)));
        }
      } catch (err) {
        if (mountedRef.current) {
          setActionError(err instanceof Error ? err.message : t('projectManagement.statusError'));
        }
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    },
    [t],
  );

  const handleToggleReminder = useCallback(async (item: ProjectItem, enabled: boolean) => {
    setBusy(true);
    setActionError(null);
    try {
      if (item.autoKey) {
        const override = await overrideAutoProjectManagementItem(item.autoKey, { reminderEnabled: enabled });
        if (!mountedRef.current) return;
        setAutoOverrides((prev) => ({ ...prev, [item.autoKey!]: override }));
      } else {
        const updated = await updateProjectManagementItem(item.id, { reminderEnabled: enabled });
        if (!mountedRef.current) return;
        setManualItems((prev) => prev.map((entry) => (entry.id === updated.id ? updated : entry)));
      }
    } catch (err) {
      if (mountedRef.current) {
        setActionError(err instanceof Error ? err.message : t('projectManagement.reminderError'));
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [t]);

  const handleDelete = useCallback(async (item: ProjectItem) => {
    setBusy(true);
    setActionError(null);
    try {
      if (item.autoKey) {
        const res = await hideAutoProjectManagementItem(item.autoKey, true);
        if (!mountedRef.current) return;
        setHiddenAutoKeys(res.hiddenAutoKeys);
      } else {
        await deleteProjectManagementItem(item.id);
        if (!mountedRef.current) return;
        setManualItems((prev) => prev.filter((entry) => entry.id !== item.id));
      }
      setSelectedItemId((prev) => (prev === item.id ? null : prev));
      setActiveDecisionId((prev) => (prev === item.id ? null : prev));
    } catch (err) {
      if (mountedRef.current) {
        setActionError(err instanceof Error ? err.message : item.autoKey ? t('projectManagement.hideError') : t('projectManagement.deleteError'));
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [t]);

  const selectedLeaderTarget = selectedItem ? resolveLeaderTarget(selectedItem) : null;
  const canJumpToSelectedLeader = Boolean(
    selectedLeaderTarget?.sessionId || selectedLeaderTarget?.project,
  );

  const STATUS_CAPSULES: readonly {
    key: FocusFilter;
    label: string;
    count: number;
    highlight?: boolean;
  }[] = [
    { key: 'all', label: t('projectManagement.coreItems'), count: focusCounts.all },
    {
      key: 'attention',
      label: t('projectManagement.decisionNeeded'),
      count: focusCounts.attention,
      highlight: focusCounts.attention > 0,
    },
    { key: 'in_progress', label: t('projectManagement.progress'), count: focusCounts.in_progress },
    { key: 'done', label: t('projectManagement.done'), count: focusCounts.done },
  ];

  return (
    <div
      data-project-management-page
      className="relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--paper)] text-[var(--ink)]"
    >
      {/* Top Toolbar (strict 28px safe boundary: px-7) */}
      <header className="flex min-h-[60px] shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--line-subtle)] px-7 py-2.5">
        <div className="flex items-center gap-3">
          <h1 className="text-xl font-semibold text-[var(--ink)]">{t('projectManagement.title')}</h1>

          {/* View Mode Segmented Switch: List (Default) | Board | Timeline */}
          <div
            role="tablist"
            aria-label={t('projectManagement.switch')}
            className="inline-flex items-center gap-0.5 rounded-xl border border-[var(--line-subtle)] bg-[var(--paper-inset)] p-0.5"
          >
            {(
              [
                { id: 'list', label: t('projectManagement.list') },
                { id: 'board', label: t('projectManagement.kanban') },
                { id: 'gantt', label: t('projectManagement.timeline') },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                data-pm-view-tab={tab.id}
                aria-selected={viewMode === tab.id}
                onClick={() => setViewMode(tab.id)}
                className={`h-7 rounded-lg px-3 text-xs font-medium transition-colors ${
                  viewMode === tab.id
                    ? 'bg-[var(--ink)] text-[var(--paper)]'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink)]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {viewMode === 'gantt' && (
            <div
              role="group"
              aria-label={t('projectManagement.scale')}
              className="inline-flex items-center gap-0.5 rounded-lg border border-[var(--line-subtle)] bg-[var(--paper-inset)] p-0.5"
            >
              {(
                [
                  { id: 'day', label: t('projectManagement.day') },
                  { id: 'week', label: t('projectManagement.week') },
                  { id: 'month', label: t('projectManagement.month') },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={timeScale === opt.id}
                  onClick={() => setTimeScale(opt.id)}
                  className={`h-6 rounded-md px-2.5 text-xs font-medium transition-colors ${
                    timeScale === opt.id
                      ? 'bg-[var(--paper-elevated)] font-medium text-[var(--ink)] shadow-xs'
                      : 'text-[var(--ink-secondary)] hover:text-[var(--ink)]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}

          {/* Show background automation switch (default OFF) */}
          <button
            type="button"
            role="switch"
            aria-checked={showBackgroundAutomation}
            data-pm-automation-toggle
            onClick={() => setShowBackgroundAutomation((prev) => !prev)}
            className="inline-flex h-8 items-center gap-2 rounded-lg border border-[var(--line-subtle)] bg-[var(--paper-elevated)] px-2.5 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--line)] hover:text-[var(--ink)]"
          >
            <span
              aria-hidden="true"
              className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${
                showBackgroundAutomation ? 'bg-[var(--ink)]' : 'bg-[var(--line)]'
              }`}
            >
              <span
                className={`inline-block h-3 w-3 rounded-full bg-[var(--paper)] transition-transform ${
                  showBackgroundAutomation ? 'translate-x-3.5' : 'translate-x-0.5'
                }`}
              />
            </span>
            <span>{t('projectManagement.showAutomation')}</span>
          </button>

          <input
            type="search"
            aria-label={t('projectManagement.search')}
            placeholder={t('projectManagement.searchHint')}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="h-8 w-44 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-3 text-xs text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:border-[var(--accent)] focus:outline-none"
          />

          <button
            type="button"
            onClick={() => setCreateModalOpen(true)}
            className="inline-flex h-8 items-center gap-1 rounded-lg bg-[var(--ink)] px-3.5 text-xs font-medium text-[var(--paper)] transition-opacity hover:opacity-90"
          >
            <span>{t('projectManagement.add')}</span>
          </button>
        </div>
      </header>

      {/* Single-Row Lightweight Status Capsule Strip (strict 28px safe boundary: px-7) */}
      {items.length > 0 && (
        <div
          data-pm-capsule-strip
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-7 pb-2 pt-3"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {STATUS_CAPSULES.map((capsule) => {
              const isSelected = focusFilter === capsule.key;
              return (
                <button
                  key={capsule.key}
                  type="button"
                  data-pm-capsule={capsule.key}
                  data-pm-kpi={capsule.key === 'all' ? undefined : capsule.key}
                  aria-pressed={isSelected}
                  onClick={() => handleCapsuleClick(capsule.key)}
                  className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors ${
                    isSelected
                      ? 'border-[var(--ink)] bg-[var(--ink)] text-[var(--paper)]'
                      : 'border-[var(--line-subtle)] bg-[var(--paper-elevated)] text-[var(--ink-secondary)] hover:border-[var(--line)] hover:text-[var(--ink)]'
                  }`}
                >
                  {capsule.highlight && (
                    <span
                      aria-hidden="true"
                      className={`h-1.5 w-1.5 rounded-full ${
                        isSelected ? 'bg-[var(--paper)]' : 'bg-[var(--accent)]'
                      }`}
                    />
                  )}
                  <span>{capsule.label}</span>
                  <span
                    className={`tabular-nums ${
                      isSelected
                        ? 'text-[var(--paper)]/85'
                        : capsule.highlight
                          ? 'text-[var(--accent)]'
                          : 'text-[var(--ink-muted)]'
                    }`}
                  >
                    {capsule.key === 'attention' ? (
                      <span data-pm-waiting-count>{capsule.count}</span>
                    ) : (
                      capsule.count
                    )}
                  </span>
                </button>
              );
            })}
          </div>

          {hiddenAutomationCount > 0 && !showBackgroundAutomation && (
            <span
              data-pm-hidden-automation-note
              className="text-xs tabular-nums text-[var(--ink-muted)]"
            >
              {t('projectManagement.hiddenAutomation', { count: hiddenAutomationCount })}
            </span>
          )}
        </div>
      )}

      {/* Error banner */}
      {(loadError || actionError) && (
        <div className="mx-7 mt-2 flex items-center justify-between rounded-lg border border-[color-mix(in_srgb,var(--error)_40%,transparent)] bg-[var(--error-bg)] px-3 py-2 text-xs text-[var(--error)]">
          <span>{actionError ?? loadError}</span>
          <button
            type="button"
            onClick={() => {
              setActionError(null);
              void loadItems();
            }}
            className="font-medium underline"
          >
            {t('projectManagement.retry')}
          </button>
        </div>
      )}

      {/* Main Content + Optional Detail Drawer (strict 28px safe boundary: px-7) */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden px-7 pb-6 pt-1.5">
          {loading ? (
            <div className="flex flex-1 items-center justify-center text-xs text-[var(--ink-muted)]">
              {t('projectManagement.loading')}
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-xl border border-[var(--line-subtle)] bg-[var(--paper-elevated)] p-8 text-center">
              <div className="text-sm font-medium text-[var(--ink)]">
                {items.length === 0 ? t('projectManagement.none') : t('projectManagement.noMatch')}
              </div>
              {items.length === 0 && (
                <button
                  type="button"
                  onClick={() => setCreateModalOpen(true)}
                  className="mt-1 h-8 rounded-lg bg-[var(--ink)] px-4 text-xs font-medium text-[var(--paper)] hover:opacity-90"
                >
                  {t('projectManagement.first')}
                </button>
              )}
            </div>
          ) : viewMode === 'list' ? (
            <div
              data-pm-plan-a-layout
              className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-hidden lg:grid-cols-[minmax(0,1fr)_376px]"
            >
              <ProjectListView
                items={filteredItems}
                activeDecisionId={activeDecisionId ?? decisionQueue[0]?.id ?? null}
                selectedItemId={selectedItemId}
                flashingItemId={flashingItemId}
                showDone={doneExpanded}
                onToggleShowDone={() => setDoneExpanded((prev) => !prev)}
                onSelectItem={handleSelectListItem}
              />

              <DecisionCardStack
                items={decisionQueue}
                activeItemId={activeDecisionId}
                onSelectItemId={setActiveDecisionId}
                canOpenSession={canOpenItemSession}
                canDeliverDecision={canDeliverItemDecision}
                onOpenSession={handleJumpToLeader}
                onSubmitDecision={handleSubmitDecision}
                onAfterDecisionExit={handleAfterDecisionExit}
              />
            </div>
          ) : viewMode === 'gantt' ? (
            <ProjectGanttView
              items={filteredItems}
              scale={timeScale}
              selectedItemId={selectedItemId}
              showDone={doneExpanded}
              onToggleShowDone={() => setDoneExpanded((prev) => !prev)}
              onSelectItem={(item) => setSelectedItemId(item.id)}
            />
          ) : (
            <ProjectKanbanView
              items={filteredItems}
              selectedItemId={selectedItemId}
              onSelectItem={(item) => setSelectedItemId(item.id)}
              onChangeStatus={(item, nextStatus) => void handleChangeStatus(item, nextStatus)}
            />
          )}
        </div>

        {selectedItem && (
          <ProjectDetailDrawer
            item={selectedItem}
            busy={busy}
            canJumpToLeader={canJumpToSelectedLeader}
            onClose={() => setSelectedItemId(null)}
            onJumpToLeader={handleJumpToLeader}
            onAcknowledge={(item) => void handleAcknowledge(item)}
            onSnooze={(item, minutes) => void handleSnooze(item, minutes)}
            onChangeStatus={(item, nextStatus) => void handleChangeStatus(item, nextStatus)}
            onToggleReminder={(item, enabled) => void handleToggleReminder(item, enabled)}
            onDelete={(item) => void handleDelete(item)}
          />
        )}
      </div>

      {/* Create Modal anchored strictly to the right main content pane */}
      {createModalOpen && (
        <CreateProjectItemModal
          open={createModalOpen}
          teams={teamOptions}
          submitting={busy}
          onClose={() => setCreateModalOpen(false)}
          onSubmit={handleCreateItem}
        />
      )}
    </div>
  );
}
