import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  acknowledgeProjectManagementItem,
  createProjectManagementItem,
  deleteProjectManagementItem,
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
import { ProjectDetailDrawer } from './ProjectDetailDrawer';
import { ProjectGanttView, type GanttTimeScale } from './ProjectGanttView';
import { ProjectKanbanView } from './ProjectKanbanView';
import type { ProjectManagementBinding } from './tabModule';

export interface ProjectManagementPageProps extends ProjectManagementBinding {
  isActive?: boolean;
}

type ProjectViewMode = 'gantt' | 'board';
type FocusFilter = 'attention' | 'in_progress' | 'pending' | 'done';

/** Hide noisy completed auto-synced chat sessions while keeping every active/waiting auto item and all manual items. */
function isDenoisedAutoHistoryItem(item: ProjectItem): boolean {
  return item.source === 'auto-session' && item.status === 'done';
}

function matchesFocusFilter(item: ProjectItem, filter: FocusFilter): boolean {
  if (item.status === 'done') return filter === 'done';
  if (isProjectItemAlertable(item)) return filter === 'attention';
  if (item.status === 'in_progress') return filter === 'in_progress';
  return filter === 'pending';
}

export default function ProjectManagementPage({
  isActive = true,
  onOpenSession,
  onOpenWorkspace,
}: ProjectManagementPageProps) {
  const { t } = useTranslation('task');
  const FOCUS_KPI_DEFS: readonly {
    key: FocusFilter;
    label: string;
  }[] = [
    { key: 'attention', label: t('projectManagement.attention') },
    { key: 'in_progress', label: t('projectManagement.progress') },
    { key: 'pending', label: t('projectManagement.pending') },
    { key: 'done', label: t('projectManagement.done') },
  ];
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

  const [viewMode, setViewMode] = useState<ProjectViewMode>('gantt');
  const [timeScale, setTimeScale] = useState<GanttTimeScale>('day');
  const [focusFilter, setFocusFilter] = useState<FocusFilter | 'all'>('all');
  const [coreOnly, setCoreOnly] = useState(true);
  const [doneExpanded, setDoneExpanded] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [createModalOpen, setCreateModalOpen] = useState(false);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadItems = useCallback(async () => {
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

  const visibleSourceItems = useMemo(
    () => (coreOnly ? items.filter((item) => !isDenoisedAutoHistoryItem(item)) : items),
    [coreOnly, items],
  );

  const focusCounts = useMemo<Record<FocusFilter, number>>(() => {
    const counts: Record<FocusFilter, number> = {
      attention: 0,
      in_progress: 0,
      pending: 0,
      done: 0,
    };
    for (const item of visibleSourceItems) {
      if (item.status === 'done') counts.done += 1;
      else if (isProjectItemAlertable(item)) counts.attention += 1;
      else if (item.status === 'in_progress') counts.in_progress += 1;
      else counts.pending += 1;
    }
    return counts;
  }, [visibleSourceItems]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return visibleSourceItems.filter((item) => {
      if (focusFilter !== 'all' && !matchesFocusFilter(item, focusFilter)) {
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

  const handleKpiClick = useCallback(
    (key: FocusFilter) => {
      const next = focusFilter === key ? 'all' : key;
      setFocusFilter(next);
      if (next === 'done') {
        setDoneExpanded(true);
      }
    },
    [focusFilter],
  );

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

  const handleCreateItem = useCallback(async (input: CreateProjectItemInput) => {
    setBusy(true);
    setActionError(null);
    try {
      const created = await createProjectManagementItem(input);
      if (!mountedRef.current) return;
      setManualItems((prev) => [created, ...prev.filter((i) => i.id !== created.id)]);
      setSelectedItemId(created.id);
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

  return (
    <div
      data-project-management-page
      className="relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--paper)] text-[var(--ink)]"
    >
      {/* Top Toolbar */}
      <header className="flex min-h-[60px] shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--line-subtle)] px-5 py-2.5">
        <div className="flex items-center gap-3">
          <h1 className="text-xl font-semibold text-[var(--ink)]">{t('projectManagement.title')}</h1>

          {/* View Mode Segmented Switch (Default: Gantt) */}
          <div
            role="tablist"
            aria-label={t('projectManagement.switch')}
            className="inline-flex items-center gap-0.5 rounded-xl border border-[var(--line-subtle)] bg-[var(--paper-inset)] p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'gantt'}
              onClick={() => setViewMode('gantt')}
              className={`h-7 rounded-lg px-3 text-xs font-medium transition-colors ${
                viewMode === 'gantt'
                  ? 'bg-[var(--ink)] text-[var(--paper)]'
                  : 'text-[var(--ink-secondary)] hover:text-[var(--ink)]'
              }`}
            >
              {t('projectManagement.gantt')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'board'}
              onClick={() => setViewMode('board')}
              className={`h-7 rounded-lg px-3 text-xs font-medium transition-colors ${
                viewMode === 'board'
                  ? 'bg-[var(--ink)] text-[var(--paper)]'
                  : 'text-[var(--ink-secondary)] hover:text-[var(--ink)]'
              }`}
            >
              {t('projectManagement.board')}
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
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

      {/* Status Focus KPI Strip */}
      {items.length > 0 && (
        <div className="shrink-0 px-5 pt-2.5">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" data-pm-kpi-strip>
            {FOCUS_KPI_DEFS.map(({ key, label }) => {
              const isActive = focusFilter === key;
              const count = focusCounts[key];
              const highlight = key === 'attention' && count > 0;
              const countColor = highlight ? 'text-[var(--accent)]' : 'text-[var(--ink)]';
              return (
                <button
                  key={key}
                  type="button"
                  data-pm-kpi={key}
                  aria-pressed={isActive}
                  onClick={() => handleKpiClick(key)}
                  className={`flex min-w-0 flex-col items-start gap-0.5 rounded-xl border px-3 py-2 text-left transition-colors ${
                    isActive
                      ? 'border-[var(--ink-secondary)] bg-[var(--paper-elevated)]'
                      : 'border-[var(--line-subtle)] bg-[var(--paper-elevated)] hover:border-[var(--line)]'
                  }`}
                >
                  <span className={`text-[length:1.5rem] font-medium tabular-nums ${countColor}`}>
                    {key === 'attention' ? (
                      <span data-pm-waiting-count>{count}</span>
                    ) : (
                      count
                    )}
                  </span>
                  <span className="flex items-center gap-1.5 text-xs font-medium text-[var(--ink-secondary)]">
                    {highlight && <span aria-hidden="true" className="h-2 w-2 rounded-full bg-[var(--accent)]" />}
                    {label}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="mt-2 flex items-center justify-between gap-2">
            <span className="text-xs tabular-nums text-[var(--ink-muted)]">
              {t('projectManagement.showing', { visible: filteredItems.length, total: items.length })}
            </span>
            <button
              type="button"
              data-pm-core-only-toggle
              aria-pressed={coreOnly}
              onClick={() => setCoreOnly((prev) => !prev)}
              className={`inline-flex h-6 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors ${
                coreOnly
                  ? 'border-[color-mix(in_srgb,var(--accent)_35%,var(--line))] bg-[var(--accent-warm-subtle)] text-[var(--accent)]'
                  : 'border-[var(--line)] bg-[var(--paper-elevated)] text-[var(--ink-secondary)] hover:text-[var(--ink)]'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  coreOnly ? 'bg-[var(--accent)]' : 'bg-[var(--ink-muted)]'
                }`}
                aria-hidden="true"
              />
              {t('projectManagement.core')}
            </button>
          </div>
        </div>
      )}

      {/* Error banner */}
      {(loadError || actionError) && (
        <div className="mx-5 mt-2.5 flex items-center justify-between rounded-lg border border-[color-mix(in_srgb,var(--error)_40%,transparent)] bg-[var(--error-bg)] px-3 py-2 text-xs text-[var(--error)]">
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

      {/* Main Content + Right Detail Drawer */}
      <div className="mt-2.5 flex min-h-0 flex-1 overflow-hidden border-t border-[var(--line-subtle)]">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {loading ? (
            <div className="flex flex-1 items-center justify-center text-xs text-[var(--ink-muted)]">
              {t('projectManagement.loading')}
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
              <div className="text-sm font-medium text-[var(--ink)]">
                {items.length === 0 ? t('projectManagement.none') : t('projectManagement.noMatch')}
              </div>
              <p className="max-w-sm text-xs text-[var(--ink-muted)]">
                {items.length === 0
                  ? t('projectManagement.intro')
                  : t('projectManagement.clear')}
              </p>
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
