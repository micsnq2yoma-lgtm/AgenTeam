// TaskCenter — Independent Automation Task Agents card grid wall.
// Each automation task runs in its own isolated hidden workspace/agent,
// completely decoupled from teams, sidebar, and meeting rosters.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PlusIcon, SearchIcon, TasksIcon } from '@/components/icons';
import {
  taskCenterAvailable,
  taskList,
} from '@/api/taskCenter';
import { AutomationTaskCard } from '@/components/task-center/AutomationTaskCard';
import { AutomationTaskChatModal } from '@/components/task-center/AutomationTaskChatModal';
import { CreateAutomationTaskModal } from '@/components/task-center/CreateAutomationTaskModal';
import { extractErrorMessage } from '@/components/task-center/errors';
import {
  findAutomationTaskProject,
  formatAutomationScheduleLabel,
  isIndependentAutomationTask,
  resolveAutomationTaskStatusBucket,
  resolveTaskModelDisplay,
  toggleAutomationTaskEnabled,
  type AutomationStatusFilter,
} from '@/features/task-center/automationTaskAgentService';
import { useConfig } from '@/hooks/useConfig';
import { listenWithCleanup } from '@/utils/tauriListen';
import type { PendingAppRoute } from '@/../shared/appRoute';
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

const FILTER_TABS: Array<{ key: AutomationStatusFilter; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'running', label: '运行中' },
  { key: 'scheduled', label: '已定时' },
  { key: 'paused', label: '已暂停' },
];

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
  const [statusFilter, setStatusFilter] = useState<AutomationStatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [pendingIds, setPendingIds] = useState<Set<string>>(() => new Set());
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [activeChatTaskId, setActiveChatTaskId] = useState<string | null>(null);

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

  // Strictly show ONLY independent automation task agents (filter out legacy team tasks).
  const independentTasks = useMemo(
    () =>
      allTasks
        .filter((task) => isIndependentAutomationTask(task, projects))
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)),
    [allTasks, projects],
  );

  const counts = useMemo(() => {
    let running = 0;
    let scheduled = 0;
    let paused = 0;
    for (const task of independentTasks) {
      const bucket = resolveAutomationTaskStatusBucket(task);
      if (bucket === 'running') running += 1;
      else if (bucket === 'paused') paused += 1;
      else scheduled += 1;
    }
    return {
      all: independentTasks.length,
      running,
      scheduled,
      paused,
    };
  }, [independentTasks]);

  const filteredTasks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return independentTasks.filter((task) => {
      if (statusFilter !== 'all') {
        if (resolveAutomationTaskStatusBucket(task) !== statusFilter) {
          return false;
        }
      }
      if (!q) return true;
      const project = findAutomationTaskProject(task, projects);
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
        task.lastExecution?.error ?? '',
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
    independentTasks,
    projects,
    providerVerifyStatus,
    providers,
    searchQuery,
    statusFilter,
  ]);

  const activeChatTask = useMemo(
    () => independentTasks.find((task) => task.id === activeChatTaskId) ?? null,
    [activeChatTaskId, independentTasks],
  );

  const activeChatProject = useMemo(
    () => (activeChatTask ? findAutomationTaskProject(activeChatTask, projects) : undefined),
    [activeChatTask, projects],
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
      className="flex h-full flex-col bg-[var(--paper)] text-[var(--ink)]"
    >
      {/* Top Header */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 px-6 pt-5 pb-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="text-xl font-semibold text-[var(--ink)]">
            自动化任务
          </h1>
          <span
            data-automation-agent-count-pill
            className="rounded-full border border-[var(--line-subtle)] bg-[var(--paper-elevated)] px-2.5 py-0.5 text-xs font-medium text-[var(--ink-muted)]"
          >
            {independentTasks.length} 个独立智能体 · 互不相通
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
          <span>新建自动化任务</span>
        </button>
      </div>

      {/* Filter pills + Search bar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--line-subtle)] px-6 pb-3.5">
        <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="按状态筛选自动化任务">
          {FILTER_TABS.map((tab) => {
            const active = statusFilter === tab.key;
            const count = counts[tab.key];
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={active}
                data-automation-filter={tab.key}
                onClick={() => setStatusFilter(tab.key)}
                className={`automation-filter-pill rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                  active ? 'automation-filter-pill--active' : ''
                }`}
              >
                {tab.label}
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
            placeholder="搜索任务名、指令或模型..."
            aria-label="搜索自动化任务"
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
                重试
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
              关闭
            </button>
          </div>
        </div>
      )}

      {/* Main Card Grid Wall */}
      <div className="flex min-w-0 flex-1 flex-col overflow-y-auto px-6 py-5">
        {loading && independentTasks.length === 0 ? (
          <div className="flex flex-1 items-center justify-center text-sm text-[var(--ink-muted)]">
            正在加载自动化任务...
          </div>
        ) : independentTasks.length === 0 ? (
          <div
            data-automation-empty-state
            className="mx-auto my-auto flex max-w-md flex-col items-center rounded-2xl border border-dashed border-[var(--line)] bg-[var(--paper-elevated)] px-8 py-10 text-center"
          >
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--paper-inset)] text-[var(--ink-secondary)]">
              <TasksIcon className="h-6 w-6" />
            </div>
            <h2 className="mt-4 text-base font-semibold text-[var(--ink)]">
              还没有独立自动化任务
            </h2>
            <p className="mt-1.5 text-xs leading-relaxed text-[var(--ink-muted)]">
              每个自动化任务都是一个独立智能体，拥有专属模型与对话记录，不显示在左侧团队管理中，彼此完全隔离。
            </p>
            <button
              type="button"
              onClick={() => setCreateModalOpen(true)}
              className="automation-primary-btn mt-5 inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-medium"
            >
              <PlusIcon className="h-4 w-4" />
              <span>新建自动化任务</span>
            </button>
          </div>
        ) : filteredTasks.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center text-sm text-[var(--ink-muted)]">
            <p>没有匹配的自动化任务</p>
            <button
              type="button"
              onClick={() => {
                setStatusFilter('all');
                setSearchQuery('');
              }}
              className="text-xs font-medium text-[var(--accent)] hover:underline"
            >
              清除筛选条件
            </button>
          </div>
        ) : (
          <div
            data-automation-card-grid
            className="grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-3"
          >
            {filteredTasks.map((task) => {
              const project = findAutomationTaskProject(task, projects);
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
                || task.description
                || '';
              return (
                <AutomationTaskCard
                  key={task.id}
                  task={task}
                  modelLabel={modelLabel}
                  summaryText={summaryText}
                  busy={pendingIds.has(task.id)}
                  onOpenChat={(target) => setActiveChatTaskId(target.id)}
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

      {/* Click-to-Expand Centered Chat Modal */}
      <AutomationTaskChatModal
        task={activeChatTask}
        project={activeChatProject}
        onClose={() => setActiveChatTaskId(null)}
        onTaskUpdated={handleTaskUpdated}
        onTaskDeleted={handleTaskDeleted}
      />
    </div>
  );
}
