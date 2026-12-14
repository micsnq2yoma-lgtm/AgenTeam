// TaskCenter — Unified Automation Task card grid wall.
// Displays both independent automation task agents and team workspace
// scheduled/recurring/active automation tasks with source attribution & filters.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PlusIcon, SearchIcon, TasksIcon } from '@/components/icons';
import {
  taskCenterAvailable,
  taskList,
  taskReadDoc,
} from '@/api/taskCenter';
import { AutomationTaskCard } from '@/components/task-center/AutomationTaskCard';
import { AutomationTaskChatModal } from '@/components/task-center/AutomationTaskChatModal';
import { CreateAutomationTaskModal } from '@/components/task-center/CreateAutomationTaskModal';
import { TaskDetailOverlay } from '@/components/task-center/TaskDetailOverlay';
import { extractErrorMessage } from '@/components/task-center/errors';
import {
  AUTOMATION_SOURCE_ALL,
  AUTOMATION_SOURCE_INDEPENDENT,
  findAutomationTaskProject,
  findTaskOwnerProject,
  formatAutomationScheduleLabel,
  isVisibleInAutomationTaskCenter,
  resolveAutomationTaskSource,
  resolveAutomationTaskStatusBucket,
  resolveTaskModelDisplay,
  resolveTaskNavigationSessionId,
  summarizeAutomationInstructions,
  toggleAutomationTaskEnabled,
  type AutomationStatusFilter,
  type AutomationTaskSource,
} from '@/features/task-center/automationTaskAgentService';
import { useConfig } from '@/hooks/useConfig';
import { listenWithCleanup } from '@/utils/tauriListen';
import type { PendingAppRoute } from '@/../shared/appRoute';
import { CUSTOM_EVENTS } from '@/../shared/constants';
import type { Task } from '@/../shared/types/task';

interface Props {
  isActive?: boolean;
  /** Canonical Session id of the Chat tab from which Task Center was opened. */
  currentSessionId?: string | null;
  pendingIntent?: {
    autofocusSearch?: boolean;
    nonce: number;
    consumed?: boolean;
  } | null;
  onSearchIntentConsumed?: (generation: number) => void;
  pendingCreateIntent?: {
    openCreateModal?: boolean;
    nonce: number;
    consumed?: boolean;
  } | null;
  onCreateIntentConsumed?: (generation: number) => void;
  pendingRoute?: PendingAppRoute | null;
  onRouteConsumed?: (generation: number) => void;
}

const FILTER_TAB_KEYS: AutomationStatusFilter[] = ['all', 'running', 'scheduled', 'paused'];

interface VisibleTaskEntry {
  task: Task;
  source: AutomationTaskSource;
}

export default function TaskCenter({
  isActive,
  pendingIntent,
  onSearchIntentConsumed,
  pendingCreateIntent,
  onCreateIntentConsumed,
}: Props) {
  const { t } = useTranslation('task');
  const { config, projects, providers, apiKeys, providerVerifyStatus } = useConfig();

  const [allTasks, setAllTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [sourceFilter, setSourceFilter] = useState<string>(AUTOMATION_SOURCE_ALL);
  const [statusFilter, setStatusFilter] = useState<AutomationStatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [pendingIds, setPendingIds] = useState<Set<string>>(() => new Set());
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [activeChatTaskId, setActiveChatTaskId] = useState<string | null>(null);
  const [activeDetailTaskId, setActiveDetailTaskId] = useState<string | null>(null);
  const [docSummaryByTaskId, setDocSummaryByTaskId] = useState<Record<string, string>>({});
  const docSummaryLoadedIdsRef = useRef<Set<string>>(new Set());
  const docSummaryInFlightIdsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const reloadInflightRef = useRef(false);
  const reloadPendingRef = useRef(false);

  const reload = useCallback(async () => {
    if (!taskCenterAvailable()) {
      setLoading(false);
      return;
    }
    if (reloadInflightRef.current) {
      reloadPendingRef.current = true;
      return;
    }
    reloadInflightRef.current = true;
    reloadPendingRef.current = false;
    setLoading(true);
    setLoadError(null);
    try {
      const list = await taskList({});
      setAllTasks(list);
      setLoadError(null);
    } catch (error) {
      setLoadError(extractErrorMessage(error));
    } finally {
      setLoading(false);
      reloadInflightRef.current = false;
      if (reloadPendingRef.current) {
        reloadPendingRef.current = false;
        void reloadRef.current?.();
      }
    }
  }, []);

  const reloadRef = useRef(reload);
  useEffect(() => {
    reloadRef.current = reload;
  }, [reload]);

  useEffect(() => {
    void reload();
  }, [reload, isActive]);

  // Listen to Tauri task mutation events so cards stay in sync with background runs.
  useEffect(() => {
    if (!taskCenterAvailable()) return;
    const ac = new AbortController();
    const events = [
      'task:created',
      'task:updated',
      'task:deleted',
      'task:status-changed',
      'task:execution-updated',
    ];
    for (const eventName of events) {
      void listenWithCleanup(
        eventName,
        () => {
          void reloadRef.current?.();
        },
        ac.signal,
      );
    }
    return () => ac.abort();
  }, []);

  // Deterministically consume createIntent even across React.lazy mounts (zero rAF race).
  const createIntentNonce = pendingCreateIntent?.nonce ?? 0;
  const createIntentOpen = pendingCreateIntent?.openCreateModal ?? false;
  const createIntentConsumed = pendingCreateIntent?.consumed ?? false;
  const lastHandledCreateNonceRef = useRef(0);
  useEffect(() => {
    if (!createIntentOpen || createIntentNonce === 0 || createIntentConsumed) return;
    if (lastHandledCreateNonceRef.current === createIntentNonce) return;
    lastHandledCreateNonceRef.current = createIntentNonce;
    const raf = requestAnimationFrame(() => {
      setCreateModalOpen(true);
      onCreateIntentConsumed?.(createIntentNonce);
    });
    return () => cancelAnimationFrame(raf);
  }, [createIntentConsumed, createIntentNonce, createIntentOpen, onCreateIntentConsumed]);

  // Support autofocus search intent when routed from Launcher.
  const intentNonce = pendingIntent?.nonce ?? 0;
  const intentAutofocus = pendingIntent?.autofocusSearch ?? false;
  const intentConsumed = pendingIntent?.consumed ?? false;
  useEffect(() => {
    if (!intentAutofocus || intentNonce === 0 || intentConsumed) return;
    const raf = requestAnimationFrame(() => {
      if (!searchInputRef.current) return;
      searchInputRef.current.focus();
      onSearchIntentConsumed?.(intentNonce);
    });
    return () => cancelAnimationFrame(raf);
  }, [intentAutofocus, intentConsumed, intentNonce, onSearchIntentConsumed]);

  const independentLabel = t('automation.sources.independent', '独立智能体');
  const unknownTeamLabel = t('automation.sources.unknownTeam', '未知团队');

  // Include both independent automation task agents and team scheduled/active automation tasks.
  const visibleEntries = useMemo<VisibleTaskEntry[]>(
    () =>
      allTasks
        .filter((task) => isVisibleInAutomationTaskCenter(task, projects))
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        .map((task) => ({
          task,
          source: resolveAutomationTaskSource(task, projects, {
            independentLabel,
            fallbackTeamLabel: unknownTeamLabel,
          }),
        })),
    [allTasks, independentLabel, projects, unknownTeamLabel],
  );

  // Fallback for legacy tasks created before `description` was populated: lazily read
  // `task.md` once per task id and derive a clean 2-line summary.
  useEffect(() => {
    if (!taskCenterAvailable()) return;
    const missing = visibleEntries
      .map((entry) => entry.task)
      .filter(
        (task) =>
          !task.lastExecution?.error
          && !task.description?.trim()
          && !docSummaryLoadedIdsRef.current.has(task.id)
          && !docSummaryInFlightIdsRef.current.has(task.id),
      );
    if (missing.length === 0) return;

    for (const task of missing) {
      const taskId = task.id;
      docSummaryInFlightIdsRef.current.add(taskId);
      void taskReadDoc(taskId, 'task')
        .then((content) => {
          docSummaryLoadedIdsRef.current.add(taskId);
          const summary = summarizeAutomationInstructions(content);
          if (!mountedRef.current || !summary) return;
          setDocSummaryByTaskId((prev) =>
            prev[taskId] === summary ? prev : { ...prev, [taskId]: summary },
          );
        })
        .catch(() => {
          // Leave taskId out of `docSummaryLoadedIdsRef` so a subsequent refresh can retry.
        })
        .finally(() => {
          docSummaryInFlightIdsRef.current.delete(taskId);
        });
    }
  }, [visibleEntries]);

  // Build dynamic source filter pills: All + Independent (if present) + teams with visible tasks.
  const sourceTabs = useMemo(() => {
    const countsByKey = new Map<string, { key: string; label: string; kind: AutomationTaskSource['kind']; count: number }>();
    for (const entry of visibleEntries) {
      const existing = countsByKey.get(entry.source.key);
      if (existing) {
        existing.count += 1;
      } else {
        countsByKey.set(entry.source.key, {
          key: entry.source.key,
          label: entry.source.label,
          kind: entry.source.kind,
          count: 1,
        });
      }
    }
    const independentTab = countsByKey.get(AUTOMATION_SOURCE_INDEPENDENT);
    const teamTabs = Array.from(countsByKey.values())
      .filter((item) => item.kind === 'team')
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

    return [
      {
        key: AUTOMATION_SOURCE_ALL,
        label: t('automation.sources.all', '全部'),
        count: visibleEntries.length,
      },
      ...(independentTab
        ? [{ key: independentTab.key, label: independentTab.label, count: independentTab.count }]
        : []),
      ...teamTabs.map((item) => ({ key: item.key, label: item.label, count: item.count })),
    ];
  }, [t, visibleEntries]);

  const effectiveSourceFilter = useMemo(() => {
    if (sourceFilter === AUTOMATION_SOURCE_ALL) return AUTOMATION_SOURCE_ALL;
    return sourceTabs.some((tab) => tab.key === sourceFilter)
      ? sourceFilter
      : AUTOMATION_SOURCE_ALL;
  }, [sourceFilter, sourceTabs]);

  const sourceScopedEntries = useMemo(() => {
    if (effectiveSourceFilter === AUTOMATION_SOURCE_ALL) return visibleEntries;
    return visibleEntries.filter((entry) => entry.source.key === effectiveSourceFilter);
  }, [effectiveSourceFilter, visibleEntries]);

  const counts = useMemo(() => {
    let running = 0;
    let scheduled = 0;
    let paused = 0;
    for (const { task } of sourceScopedEntries) {
      const bucket = resolveAutomationTaskStatusBucket(task);
      if (bucket === 'running') running += 1;
      else if (bucket === 'paused') paused += 1;
      else scheduled += 1;
    }
    return {
      all: sourceScopedEntries.length,
      running,
      scheduled,
      paused,
    };
  }, [sourceScopedEntries]);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return sourceScopedEntries.filter(({ task, source }) => {
      if (statusFilter !== 'all') {
        if (resolveAutomationTaskStatusBucket(task) !== statusFilter) {
          return false;
        }
      }
      if (!q) return true;
      const project = source.project ?? findTaskOwnerProject(task, projects);
      const modelLabel = resolveTaskModelDisplay({
        task,
        project,
        providers,
        config,
        apiKeys,
        providerVerifyStatus,
      });
      const scheduleLabel = formatAutomationScheduleLabel(task);
      const haystack = [
        task.name,
        task.description ?? '',
        docSummaryByTaskId[task.id] ?? '',
        task.lastExecution?.error ?? '',
        source.label,
        modelLabel,
        scheduleLabel,
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [
    apiKeys,
    config,
    docSummaryByTaskId,
    projects,
    providerVerifyStatus,
    providers,
    searchQuery,
    sourceScopedEntries,
    statusFilter,
  ]);

  const activeChatTask = useMemo(
    () =>
      visibleEntries.find(
        (entry) => entry.task.id === activeChatTaskId && entry.source.kind === 'independent',
      )?.task ?? null,
    [activeChatTaskId, visibleEntries],
  );

  const activeChatProject = useMemo(
    () => (activeChatTask ? findAutomationTaskProject(activeChatTask, projects) : undefined),
    [activeChatTask, projects],
  );

  const activeDetailTask = useMemo(
    () =>
      visibleEntries.find(
        (entry) => entry.task.id === activeDetailTaskId && entry.source.kind === 'team',
      )?.task ?? null,
    [activeDetailTaskId, visibleEntries],
  );

  const handleOpenTaskCard = useCallback(
    (entry: VisibleTaskEntry) => {
      if (entry.source.kind === 'independent') {
        setActiveChatTaskId(entry.task.id);
        return;
      }
      const sessionId = resolveTaskNavigationSessionId(entry.task);
      const workspacePath = entry.source.project?.path ?? entry.task.workspacePath;
      if (sessionId && workspacePath) {
        window.dispatchEvent(
          new CustomEvent(CUSTOM_EVENTS.OPEN_SESSION_IN_NEW_TAB, {
            detail: {
              sessionId,
              workspacePath,
              historyEntrySource: 'task_run_history',
            },
          }),
        );
        return;
      }
      setActiveDetailTaskId(entry.task.id);
    },
    [],
  );

  const handleToggleEnabled = useCallback(async (task: Task, nextEnabled: boolean) => {
    setActionError(null);
    setPendingIds((prev) => {
      const next = new Set(prev);
      next.add(task.id);
      return next;
    });
    try {
      await toggleAutomationTaskEnabled(task, nextEnabled);
      setAllTasks((prev) =>
        prev.map((item) =>
          item.id === task.id
            ? { ...item, status: nextEnabled ? 'todo' : 'stopped' }
            : item,
        ),
      );
      void reloadRef.current?.();
    } catch (error) {
      setActionError(extractErrorMessage(error));
    } finally {
      setPendingIds((prev) => {
        const next = new Set(prev);
        next.delete(task.id);
        return next;
      });
    }
  }, []);

  const handleTaskCreated = useCallback((created: Task) => {
    setCreateModalOpen(false);
    setActionError(null);
    setAllTasks((prev) => [created, ...prev.filter((item) => item.id !== created.id)]);
    void reloadRef.current?.();
  }, []);

  const handleTaskUpdated = useCallback((updated: Task) => {
    setAllTasks((prev) =>
      prev.map((item) => (item.id === updated.id ? updated : item)),
    );
    void reloadRef.current?.();
  }, []);

  const handleTaskDeleted = useCallback((deletedId: string) => {
    setAllTasks((prev) => prev.filter((item) => item.id !== deletedId));
    setActiveChatTaskId((prev) => (prev === deletedId ? null : prev));
    setActiveDetailTaskId((prev) => (prev === deletedId ? null : prev));
  }, []);

  const handleDetailChanged = useCallback((next: Task | null) => {
    if (!next) {
      setActiveDetailTaskId((currentId) => {
        if (currentId) {
          setAllTasks((prev) => prev.filter((item) => item.id !== currentId));
        }
        return null;
      });
      return;
    }
    setAllTasks((prev) => prev.map((item) => (item.id === next.id ? next : item)));
    void reloadRef.current?.();
  }, []);

  if (!taskCenterAvailable()) {
    return (
      <div className="flex h-full items-center justify-center bg-[var(--paper)] px-8 text-center">
        <div className="max-w-md text-sm leading-relaxed text-[var(--ink-muted)]">
          <p className="font-medium text-[var(--ink-secondary)]">
            {t('center.title')}
          </p>
          <p className="mt-2">{t('center.desktopOnly')}</p>
          <p className="mt-2 text-[var(--ink-muted)]/70">
            {t('center.desktopUnavailable')}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      data-automation-task-wall
      className="relative flex h-full flex-col overflow-hidden bg-[var(--paper)] text-[var(--ink)]"
    >
      {/* Top Header */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 px-6 pt-5 pb-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="text-xl font-semibold text-[var(--ink)]">
            {t('automation.title', '自动化任务')}
          </h1>
          <span
            data-automation-agent-count-pill
            className="rounded-full border border-[var(--line-subtle)] bg-[var(--paper-elevated)] px-2.5 py-0.5 text-xs font-medium text-[var(--ink-muted)]"
          >
            {t('automation.totalCount', { count: visibleEntries.length, defaultValue: `${visibleEntries.length} 项` })}
          </span>
        </div>

        <button
          type="button"
          data-automation-create-btn
          onClick={() => {
            setActionError(null);
            setCreateModalOpen(true);
          }}
          className="automation-primary-btn inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-medium transition-opacity hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
        >
          <PlusIcon className="h-4 w-4" />
          <span>{t('automation.newTask', '新建自动化任务')}</span>
        </button>
      </div>

      {/* Source filter pills (only shown when there are visible tasks) */}
      {visibleEntries.length > 0 && (
        <div
          className="flex shrink-0 flex-wrap items-center gap-1.5 px-6 pb-2.5"
          role="tablist"
          aria-label={t('automation.sourceFilterAria', '按来源筛选自动化任务')}
        >
          {sourceTabs.map((tab) => {
            const active = effectiveSourceFilter === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={active}
                data-automation-source-filter={tab.key}
                onClick={() => setSourceFilter(tab.key)}
                className={`automation-filter-pill rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                  active ? 'automation-filter-pill--active' : ''
                }`}
              >
                {tab.label}
                <span className="ml-1 opacity-75">{tab.count}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Status filter pills + Search bar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--line-subtle)] px-6 pb-3.5">
        <div
          className="flex flex-wrap items-center gap-1.5"
          role="tablist"
          aria-label={t('automation.statusFilterAria', '按状态筛选自动化任务')}
        >
          {FILTER_TAB_KEYS.map((key) => {
            const active = statusFilter === key;
            const count = counts[key];
            const label = t(`automation.filters.${key}`);
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={active}
                data-automation-filter={key}
                onClick={() => setStatusFilter(key)}
                className={`automation-filter-pill rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                  active ? 'automation-filter-pill--active' : ''
                }`}
              >
                {label}
                <span className="ml-1 opacity-75">{count}</span>
              </button>
            );
          })}
        </div>

        <div className="relative w-full max-w-[260px]">
          <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
          <input
            ref={searchInputRef}
            type="search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder={t('automation.searchPlaceholder', '搜索任务、团队或模型…')}
            aria-label={t('automation.searchAria', '搜索自动化任务')}
            data-automation-search-input
            className="w-full rounded-full border border-[var(--line)] bg-[var(--paper-elevated)] py-1.5 pl-8 pr-3 text-xs text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:border-[var(--accent)] focus:outline-none"
          />
        </div>
      </div>

      {/* Error banners (paired with retry/dismiss) */}
      {(loadError || actionError) && (
        <div
          role="alert"
          data-automation-wall-error
          className="mx-6 mt-3 flex items-center justify-between rounded-xl border border-[var(--error)]/30 bg-[var(--error-bg)] px-4 py-2.5 text-xs text-[var(--error)]"
        >
          <span>{loadError ?? actionError}</span>
          <div className="flex items-center gap-2">
            {loadError && (
              <button
                type="button"
                onClick={() => void reload()}
                className="rounded-md border border-[var(--error)]/40 px-2 py-0.5 font-medium hover:bg-[var(--error)]/10"
              >
                {t('automation.retry', '重试')}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setLoadError(null);
                setActionError(null);
              }}
              className="underline hover:opacity-80"
            >
              {t('automation.close', '关闭')}
            </button>
          </div>
        </div>
      )}

      {/* Main Card Grid Wall */}
      <div className="flex min-w-0 flex-1 flex-col overflow-y-auto px-6 py-5">
        {loading && visibleEntries.length === 0 ? (
          <div className="flex flex-1 items-center justify-center text-sm text-[var(--ink-muted)]">
            {t('automation.loading', '加载中…')}
          </div>
        ) : visibleEntries.length === 0 ? (
          <div
            data-automation-empty-state
            className="mx-auto my-auto flex max-w-md flex-col items-center rounded-2xl border border-dashed border-[var(--line)] bg-[var(--paper-elevated)] px-8 py-10 text-center"
          >
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--paper-inset)] text-[var(--ink-secondary)]">
              <TasksIcon className="h-6 w-6" />
            </div>
            <h2 className="mt-4 text-base font-semibold text-[var(--ink)]">
              {t('automation.emptyTitle', '暂无自动化任务')}
            </h2>
            <button
              type="button"
              onClick={() => setCreateModalOpen(true)}
              className="automation-primary-btn mt-5 inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-medium"
            >
              <PlusIcon className="h-4 w-4" />
              <span>{t('automation.newTask', '新建自动化任务')}</span>
            </button>
          </div>
        ) : filteredEntries.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center text-sm text-[var(--ink-muted)]">
            <p>{t('automation.emptyFiltered', '没有匹配的自动化任务')}</p>
            <button
              type="button"
              onClick={() => {
                setSourceFilter(AUTOMATION_SOURCE_ALL);
                setStatusFilter('all');
                setSearchQuery('');
              }}
              className="text-xs font-medium text-[var(--accent)] hover:underline"
            >
              {t('automation.clearFilters', '清除筛选条件')}
            </button>
          </div>
        ) : (
          <div
            data-automation-card-grid
            className="grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-3"
          >
            {filteredEntries.map((entry) => {
              const { task, source } = entry;
              const project = source.project ?? findTaskOwnerProject(task, projects);
              const modelLabel = resolveTaskModelDisplay({
                task,
                project,
                providers,
                config,
                apiKeys,
                providerVerifyStatus,
              });
              const summaryText =
                task.lastExecution?.error
                || summarizeAutomationInstructions(task.description)
                || docSummaryByTaskId[task.id]
                || '';
              const openLabel =
                source.kind === 'independent'
                  ? t('automation.card.openChat', '单击对话')
                  : resolveTaskNavigationSessionId(task)
                    ? t('automation.card.openSession', '进入会话')
                    : t('automation.card.openDetail', '查看详情');
              return (
                <AutomationTaskCard
                  key={task.id}
                  task={task}
                  modelLabel={modelLabel}
                  summaryText={summaryText}
                  sourceLabel={source.label}
                  sourceKind={source.kind}
                  openLabel={openLabel}
                  nowMs={nowMs}
                  busy={pendingIds.has(task.id)}
                  onOpenChat={() => handleOpenTaskCard(entry)}
                  onToggleEnabled={(target, nextEnabled) =>
                    void handleToggleEnabled(target, nextEnabled)
                  }
                />
              );
            })}
          </div>
        )}
      </div>

      {/* Create Modal (No team picker) */}
      <CreateAutomationTaskModal
        open={createModalOpen}
        onClose={() => setCreateModalOpen(false)}
        onCreated={handleTaskCreated}
      />

      {/* Click-to-Expand Centered Chat Modal (Independent Automation Agents) */}
      <AutomationTaskChatModal
        task={activeChatTask}
        project={activeChatProject}
        onClose={() => setActiveChatTaskId(null)}
        onTaskUpdated={handleTaskUpdated}
        onTaskDeleted={handleTaskDeleted}
      />

      {/* Graceful Detail Fallback Overlay (Team Scheduled Tasks without a session yet) */}
      {activeDetailTask && (
        <TaskDetailOverlay
          task={activeDetailTask}
          onClose={() => setActiveDetailTaskId(null)}
          onChanged={handleDetailChanged}
        />
      )}
    </div>
  );
}
