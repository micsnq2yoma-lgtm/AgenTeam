import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import CustomSelect, { type SelectOption } from '@/components/CustomSelect';
import { CloseIcon, SettingsIcon, TrashIcon } from '@/components/icons';
import {
  taskReadDoc,
  taskUpdate,
} from '@/api/taskCenter';
import {
  ensureSessionSidecar,
  releaseSessionSidecar,
} from '@/api/tauriClient';
import ChatBootOverlay from '@/components/ChatBootOverlay';
import TabProvider from '@/context/TabProvider';
import { useConfig } from '@/hooks/useConfig';
import {
  buildAutomationSchedulePayload,
  deleteAutomationTaskAgent,
  ensureAutomationTaskSession,
  formatAutomationScheduleLabel,
  isAutomationTaskEnabled,
  parseTaskScheduleForEditor,
  resolveAutomationModelOptions,
  resolveAutomationTaskStatusBucket,
  resolveTaskModelValue,
  summarizeAutomationInstructions,
  toggleAutomationTaskEnabled,
  updateAutomationTaskModel,
  type AutomationScheduleKind,
} from '@/features/task-center/automationTaskAgentService';
import {
  createInitialMainWindowPresentation,
  reduceMainWindowPresentation,
  type MainWindowPresentation,
} from '@/utils/mainWindowPresentation';
import type { Project } from '@/config/types';
import type { Task } from '../../../shared/types/task';
import { extractErrorMessage } from './errors';

const Chat = lazy(() => import('@/pages/Chat'));

export interface AutomationTaskChatModalProps {
  task: Task | null;
  project?: Project;
  onClose: () => void;
  onTaskUpdated: (task: Task) => void;
  onTaskDeleted: (taskId: string) => void;
}

type BootState =
  | { status: 'booting'; taskId: string; retrySeq: number }
  | { status: 'ready'; taskId: string; retrySeq: number; sessionId: string; agentDir: string }
  | { status: 'error'; taskId: string; retrySeq: number; message: string };

const TRIGGER_OPTIONS: Array<{ kind: AutomationScheduleKind; label: string }> = [
  { kind: 'daily', label: '每天定时' },
  { kind: 'interval', label: '周期循环' },
  { kind: 'condition', label: '条件触发' },
  { kind: 'once', label: '仅执行一次' },
];

export function AutomationTaskChatModal({
  task,
  project,
  onClose,
  onTaskUpdated,
  onTaskDeleted,
}: AutomationTaskChatModalProps) {
  const { config, providers, apiKeys, providerVerifyStatus, patchProject, removeProject } = useConfig();

  const [bootRetrySeq, setBootRetrySeq] = useState(0);
  const [bootState, setBootState] = useState<BootState | null>(null);
  const [modelUpdating, setModelUpdating] = useState(false);
  const [toggleUpdating, setToggleUpdating] = useState(false);
  const [headerError, setHeaderError] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Drawer form states
  const [editName, setEditName] = useState('');
  const [editScheduleKind, setEditScheduleKind] = useState<AutomationScheduleKind>('daily');
  const [editDailyTime, setEditDailyTime] = useState('09:00');
  const [editIntervalMinutes, setEditIntervalMinutes] = useState(30);
  const [editConditionCommand, setEditConditionCommand] = useState('');
  const [editOnceAt, setEditOnceAt] = useState('');
  const [editInstructions, setEditInstructions] = useState('');
  const [loadingDoc, setLoadingDoc] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [drawerError, setDrawerError] = useState<string | null>(null);

  const [windowPresentation, setWindowPresentation] =
    useState<MainWindowPresentation>(() =>
      createInitialMainWindowPresentation(
        typeof document === 'undefined'
          ? true
          : document.visibilityState !== 'hidden',
      ),
    );

  const tabId = task ? `automation-task-${task.id}` : '';

  useEffect(() => {
    const syncVisibility = () => {
      const available = document.visibilityState !== 'hidden';
      setWindowPresentation((prev) => reduceMainWindowPresentation(prev, available));
    };
    document.addEventListener('visibilitychange', syncVisibility);
    return () => document.removeEventListener('visibilitychange', syncVisibility);
  }, []);

  useEffect(() => {
    if (!task) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (drawerOpen) {
          setDrawerOpen(false);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [drawerOpen, onClose, task]);

  const bootContextRef = useRef({
    task,
    project,
    providers,
    config,
    apiKeys,
    providerVerifyStatus,
  });
  useEffect(() => {
    bootContextRef.current = {
      task,
      project,
      providers,
      config,
      apiKeys,
      providerVerifyStatus,
    };
  }, [apiKeys, config, project, providerVerifyStatus, providers, task]);

  const activeTaskId = task?.id ?? null;
  const activeProjectPath = project?.path ?? task?.workspacePath ?? '';

  // Multi-window/embedded Sidecar invariant:
  // Ensure a real session exists AND attach SidecarOwner::Tab(tabId) BEFORE mounting TabProvider,
  // and release it ONLY on task switch, explicit retry, or modal close.
  useEffect(() => {
    if (!activeTaskId) return;
    const snapshot = bootContextRef.current;
    if (!snapshot.task || snapshot.task.id !== activeTaskId) return;
    let cancelled = false;
    let acquiredSessionId: string | null = null;
    const currentTaskId = activeTaskId;
    const currentTabId = `automation-task-${currentTaskId}`;

    void (async () => {
      try {
        const ensured = await ensureAutomationTaskSession({
          task: snapshot.task!,
          project: snapshot.project,
          providers: snapshot.providers,
          config: snapshot.config,
          apiKeys: snapshot.apiKeys,
          providerVerifyStatus: snapshot.providerVerifyStatus,
        });
        if (cancelled) return;

        await ensureSessionSidecar(ensured.sessionId, ensured.agentDir, 'tab', currentTabId);
        if (cancelled) {
          void releaseSessionSidecar(ensured.sessionId, 'tab', currentTabId);
          return;
        }
        acquiredSessionId = ensured.sessionId;
        setBootState({
          status: 'ready',
          taskId: currentTaskId,
          retrySeq: bootRetrySeq,
          sessionId: ensured.sessionId,
          agentDir: ensured.agentDir,
        });
      } catch (error) {
        if (cancelled) return;
        setBootState({
          status: 'error',
          taskId: currentTaskId,
          retrySeq: bootRetrySeq,
          message: extractErrorMessage(error),
        });
      }
    })();

    return () => {
      cancelled = true;
      if (acquiredSessionId) {
        void releaseSessionSidecar(acquiredSessionId, 'tab', currentTabId);
      }
    };
  }, [activeProjectPath, activeTaskId, bootRetrySeq]);

  const { options: modelOptions } = useMemo(
    () =>
      resolveAutomationModelOptions({
        providers,
        apiKeys,
        providerVerifyStatus,
        config,
      }),
    [apiKeys, config, providerVerifyStatus, providers],
  );

  const modelSelectOptions = useMemo<SelectOption[]>(
    () =>
      modelOptions.map((option) => ({
        value: option.value,
        label: option.label,
      })),
    [modelOptions],
  );

  const currentModelValue = useMemo(
    () => (task ? resolveTaskModelValue(task, project) : ''),
    [project, task],
  );

  const activeReadyBoot =
    task
    && bootState?.status === 'ready'
    && bootState.taskId === task.id
    && bootState.retrySeq === bootRetrySeq
      ? bootState
      : null;

  const activeBootError =
    task
    && bootState?.status === 'error'
    && bootState.taskId === task.id
    && bootState.retrySeq === bootRetrySeq
      ? bootState.message
      : null;

  const handleRetryBoot = useCallback(() => {
    setBootRetrySeq((prev) => prev + 1);
  }, []);

  const handleModelChange = useCallback(
    async (nextValue: string) => {
      if (!task || modelUpdating) return;
      setHeaderError(null);
      setModelUpdating(true);
      try {
        const updated = await updateAutomationTaskModel({
          task,
          project,
          sessionId: activeReadyBoot?.sessionId ?? task.preselectedSessionId ?? task.sessionIds[0] ?? null,
          owner: activeReadyBoot ? { type: 'tab', id: tabId } : undefined,
          modelValue: nextValue,
          providers,
          config,
          apiKeys,
          providerVerifyStatus,
          patchProject,
        });
        onTaskUpdated(updated);
      } catch (error) {
        setHeaderError(extractErrorMessage(error));
      } finally {
        setModelUpdating(false);
      }
    },
    [
      activeReadyBoot,
      apiKeys,
      config,
      modelUpdating,
      onTaskUpdated,
      patchProject,
      project,
      providerVerifyStatus,
      providers,
      tabId,
      task,
    ],
  );

  const handleToggle = useCallback(async () => {
    if (!task || toggleUpdating) return;
    setHeaderError(null);
    setToggleUpdating(true);
    try {
      const nextEnabled = !isAutomationTaskEnabled(task);
      await toggleAutomationTaskEnabled(task, nextEnabled);
      onTaskUpdated({
        ...task,
        status: nextEnabled ? 'todo' : 'stopped',
      });
    } catch (error) {
      setHeaderError(extractErrorMessage(error));
    } finally {
      setToggleUpdating(false);
    }
  }, [onTaskUpdated, task, toggleUpdating]);

  const handleOpenDrawer = useCallback(() => {
    if (!task) return;
    const parsed = parseTaskScheduleForEditor(task);
    setEditName(task.name);
    setEditScheduleKind(parsed.kind);
    setEditDailyTime(parsed.dailyTime);
    setEditIntervalMinutes(parsed.intervalMinutes);
    setEditConditionCommand(parsed.conditionCommand);
    setEditOnceAt(parsed.onceAt);
    setDrawerError(null);
    setConfirmDelete(false);
    setDrawerOpen(true);
    setLoadingDoc(true);
    void taskReadDoc(task.id, 'task')
      .then((content) => {
        setEditInstructions(content || task.description || '');
      })
      .catch(() => {
        setEditInstructions(task.description || '');
      })
      .finally(() => {
        setLoadingDoc(false);
      });
  }, [task]);

  const handleSaveConfig = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      if (!task || savingConfig) return;
      const trimmedName = editName.trim();
      const trimmedPrompt = editInstructions.trim();
      if (!trimmedName) {
        setDrawerError('请输入任务名称');
        return;
      }
      if (!trimmedPrompt) {
        setDrawerError('请输入任务指令');
        return;
      }
      setDrawerError(null);
      setSavingConfig(true);
      try {
        const schedulePayload = buildAutomationSchedulePayload({
          kind: editScheduleKind,
          dailyTime: editDailyTime,
          intervalMinutes: editIntervalMinutes,
          conditionCommand: editConditionCommand,
          onceAt: editOnceAt,
        });
        const summaryDescription = summarizeAutomationInstructions(trimmedPrompt);
        const updated = await taskUpdate({
          id: task.id,
          name: trimmedName,
          ...(summaryDescription ? { description: summaryDescription } : {}),
          prompt: trimmedPrompt,
          executionMode: schedulePayload.executionMode,
          intervalMinutes: schedulePayload.intervalMinutes,
          cronExpression: schedulePayload.cronExpression ?? '',
          cronTimezone: schedulePayload.cronTimezone,
          dispatchAt: schedulePayload.dispatchAt,
          ...(schedulePayload.trigger
            ? { trigger: schedulePayload.trigger }
            : { clearTrigger: true }),
        });
        if (project && trimmedName !== project.displayName) {
          await patchProject(project.id, { displayName: trimmedName });
        }
        onTaskUpdated(updated);
        setDrawerOpen(false);
      } catch (error) {
        setDrawerError(extractErrorMessage(error));
      } finally {
        setSavingConfig(false);
      }
    },
    [
      editConditionCommand,
      editDailyTime,
      editInstructions,
      editIntervalMinutes,
      editName,
      editOnceAt,
      editScheduleKind,
      onTaskUpdated,
      patchProject,
      project,
      savingConfig,
      task,
    ],
  );

  const handleDeleteTask = useCallback(async () => {
    if (!task || deleting) return;
    setDrawerError(null);
    setDeleting(true);
    try {
      await deleteAutomationTaskAgent({
        task,
        project,
        sessionId: activeReadyBoot?.sessionId ?? null,
        tabId,
        removeProject,
      });
      setDrawerOpen(false);
      onTaskDeleted(task.id);
      onClose();
    } catch (error) {
      setDrawerError(extractErrorMessage(error));
    } finally {
      setDeleting(false);
    }
  }, [activeReadyBoot?.sessionId, deleting, onClose, onTaskDeleted, project, removeProject, tabId, task]);

  const noopGenerating = useCallback(() => {}, []);
  const noopTitleChange = useCallback(() => {}, []);
  const noopUnread = useCallback(() => {}, []);
  const claimNoop = useCallback(() => () => {}, []);

  if (!task) return null;

  const bucket = resolveAutomationTaskStatusBucket(task);
  const enabled = isAutomationTaskEnabled(task);
  const scheduleLabel = formatAutomationScheduleLabel(task);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`自动化任务对话：${task.name}`}
      data-automation-chat-modal={task.id}
      className="absolute inset-0 z-50 flex items-center justify-center bg-[var(--ink)]/35 p-4 backdrop-blur-[2px]"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="relative flex h-[min(90%,860px)] w-[min(94%,1180px)] flex-col overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)] shadow-2xl">
        {/* Modal Header */}
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--line-subtle)] bg-[var(--paper)] px-5 py-3">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <span
              aria-hidden="true"
              className={`automation-status-dot automation-status-dot--${bucket} h-2.5 w-2.5 shrink-0 rounded-full`}
            />
            <h2 className="min-w-0 truncate text-base font-semibold text-[var(--ink)]">
              {task.name}
            </h2>
            <span className="automation-schedule-pill shrink-0 rounded-md px-2 py-0.5 text-xs font-medium">
              {scheduleLabel}
            </span>

            {/* Inline model switcher */}
            <div className="max-w-[240px]" data-automation-chat-model-select>
              <CustomSelect
                value={currentModelValue}
                options={modelSelectOptions}
                disabled={modelUpdating}
                onChange={(next) => void handleModelChange(next)}
                ariaLabel="切换任务执行模型"
                compact={true}
                popoverMinWidth={240}
              />
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              aria-label={enabled ? '暂停自动化任务' : '启用自动化任务'}
              disabled={toggleUpdating}
              onClick={() => void handleToggle()}
              className={`automation-toggle-switch relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                enabled ? 'automation-toggle-switch--on' : 'automation-toggle-switch--off'
              }`}
            >
              <span
                className={`automation-toggle-thumb inline-block h-3.5 w-3.5 rounded-full transition-transform ${
                  enabled ? 'translate-x-[18px]' : 'translate-x-[3px]'
                }`}
              />
            </button>

            <button
              type="button"
              data-automation-open-config
              onClick={handleOpenDrawer}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
            >
              <SettingsIcon className="h-3.5 w-3.5" />
              <span>任务配置</span>
            </button>

            <button
              type="button"
              data-automation-close-chat
              onClick={onClose}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
            >
              <CloseIcon className="h-3.5 w-3.5" />
              <span>返回</span>
            </button>
          </div>
        </header>

        {headerError && (
          <div
            role="alert"
            data-automation-chat-header-error
            className="flex items-center justify-between border-b border-[var(--error)]/25 bg-[var(--error-bg)] px-5 py-2 text-xs text-[var(--error)]"
          >
            <span>{headerError}</span>
            <button
              type="button"
              onClick={() => setHeaderError(null)}
              className="ml-3 underline hover:opacity-80"
            >
              关闭
            </button>
          </div>
        )}

        {/* Chat Body */}
        <div className="relative min-h-0 flex-1 overflow-hidden">
          {activeReadyBoot ? (
            <TabProvider
              tabId={tabId}
              agentDir={activeReadyBoot.agentDir}
              sessionId={activeReadyBoot.sessionId}
              sessionTitle={task.name}
              sidecarConfigDisposition="adopt"
              isActive={true}
              onGeneratingChange={noopGenerating}
              onTitleChange={noopTitleChange}
              onUnreadChange={noopUnread}
              claimSessionOpeningTransition={claimNoop}
            >
              <Suspense fallback={<ChatBootOverlay show />}>
                <Chat
                  hideHeader={true}
                  windowPresentation={windowPresentation}
                  sidecarConfigDisposition="adopt"
                  sessionTitle={task.name}
                />
              </Suspense>
            </TabProvider>
          ) : (
            <ChatBootOverlay
              show
              error={activeBootError}
              onRetry={handleRetryBoot}
            />
          )}

          {/* Slide-over Task Config Drawer */}
          {drawerOpen && (
            <aside
              data-automation-config-drawer
              className="absolute inset-y-0 right-0 z-20 flex w-full max-w-[380px] flex-col border-l border-[var(--line)] bg-[var(--paper-elevated)] shadow-xl"
            >
              <div className="flex items-center justify-between border-b border-[var(--line-subtle)] px-5 py-3.5">
                <h3 className="text-sm font-semibold text-[var(--ink)]">任务配置</h3>
                <button
                  type="button"
                  onClick={() => setDrawerOpen(false)}
                  aria-label="关闭任务配置"
                  className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--ink-muted)] hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                >
                  <CloseIcon className="h-4 w-4" />
                </button>
              </div>

              <form
                onSubmit={(event) => void handleSaveConfig(event)}
                className="flex min-h-0 flex-1 flex-col"
              >
                <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
                  {drawerError && (
                    <div
                      role="alert"
                      data-automation-drawer-error
                      className="rounded-lg border border-[var(--error)]/30 bg-[var(--error-bg)] px-3 py-2 text-xs text-[var(--error)]"
                    >
                      {drawerError}
                    </div>
                  )}

                  <div>
                    <label className="block text-xs font-medium text-[var(--ink-secondary)]">
                      任务名称
                    </label>
                    <input
                      type="text"
                      value={editName}
                      onChange={(event) => {
                        setEditName(event.target.value);
                        if (drawerError) setDrawerError(null);
                      }}
                      className="mt-1.5 w-full rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-1.5 text-sm text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </div>

                  <div>
                    <span className="block text-xs font-medium text-[var(--ink-secondary)]">
                      触发方式
                    </span>
                    <div className="mt-1.5 grid grid-cols-2 gap-1.5">
                      {TRIGGER_OPTIONS.map((option) => {
                        const selected = editScheduleKind === option.kind;
                        return (
                          <button
                            key={option.kind}
                            type="button"
                            onClick={() => setEditScheduleKind(option.kind)}
                            className={`rounded-lg border px-2 py-1.5 text-xs font-medium transition-colors ${
                              selected
                                ? 'automation-segment-active'
                                : 'border-[var(--line)] bg-[var(--paper)] text-[var(--ink-secondary)] hover:bg-[var(--paper-inset)]'
                            }`}
                          >
                            {option.label}
                          </button>
                        );
                      })}
                    </div>

                    <div className="mt-2">
                      {editScheduleKind === 'daily' && (
                        <input
                          type="time"
                          aria-label="编辑每日时间"
                          value={editDailyTime}
                          onChange={(event) => setEditDailyTime(event.target.value)}
                          className="rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-1.5 text-sm text-[var(--ink)]"
                        />
                      )}
                      {editScheduleKind === 'interval' && (
                        <div className="flex items-center gap-2">
                          <input
                            type="number"
                            min={1}
                            aria-label="编辑循环间隔"
                            value={editIntervalMinutes}
                            onChange={(event) => setEditIntervalMinutes(Number(event.target.value))}
                            className="w-24 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-1.5 text-sm text-[var(--ink)]"
                          />
                          <span className="text-xs text-[var(--ink-muted)]">分钟</span>
                        </div>
                      )}
                      {editScheduleKind === 'condition' && (
                        <div className="space-y-2">
                          <input
                            type="text"
                            aria-label="编辑检测命令"
                            value={editConditionCommand}
                            onChange={(event) => setEditConditionCommand(event.target.value)}
                            placeholder="检测命令"
                            className="w-full rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-1.5 text-sm text-[var(--ink)]"
                          />
                          <div className="flex items-center gap-2">
                            <span className="text-xs text-[var(--ink-muted)]">每</span>
                            <input
                              type="number"
                              min={1}
                              value={editIntervalMinutes}
                              onChange={(event) => setEditIntervalMinutes(Number(event.target.value))}
                              className="w-20 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2 py-1 text-sm text-[var(--ink)]"
                            />
                            <span className="text-xs text-[var(--ink-muted)]">分钟检测一次</span>
                          </div>
                        </div>
                      )}
                      {editScheduleKind === 'once' && (
                        <input
                          type="datetime-local"
                          aria-label="编辑单次时间"
                          value={editOnceAt}
                          onChange={(event) => setEditOnceAt(event.target.value)}
                          className="w-full rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-1.5 text-xs text-[var(--ink)]"
                        />
                      )}
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-[var(--ink-secondary)]">
                      任务指令
                    </label>
                    <textarea
                      rows={6}
                      disabled={loadingDoc}
                      value={editInstructions}
                      onChange={(event) => {
                        setEditInstructions(event.target.value);
                        if (drawerError) setDrawerError(null);
                      }}
                      className="mt-1.5 w-full resize-y rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none disabled:opacity-60"
                    />
                  </div>

                  {/* Danger zone */}
                  <div className="border-t border-[var(--line-subtle)] pt-4">
                    {!confirmDelete ? (
                      <button
                        type="button"
                        data-automation-delete-trigger
                        onClick={() => setConfirmDelete(true)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--error)]/30 px-3 py-1.5 text-xs font-medium text-[var(--error)] transition-colors hover:bg-[var(--error-bg)]"
                      >
                        <TrashIcon className="h-3.5 w-3.5" />
                        <span>删除该自动化任务</span>
                      </button>
                    ) : (
                      <div className="rounded-lg border border-[var(--error)]/30 bg-[var(--error-bg)] p-3">
                        <p className="text-xs text-[var(--error)]">
                          确定删除「{task.name}」？删除后将停止定时调度。
                        </p>
                        <div className="mt-2.5 flex items-center gap-2">
                          <button
                            type="button"
                            disabled={deleting}
                            data-automation-delete-confirm
                            onClick={() => void handleDeleteTask()}
                            className="rounded-md bg-[var(--error)] px-3 py-1 text-xs font-medium text-[var(--paper-elevated)] disabled:opacity-60"
                          >
                            {deleting ? '删除中...' : '确认删除'}
                          </button>
                          <button
                            type="button"
                            disabled={deleting}
                            onClick={() => setConfirmDelete(false)}
                            className="rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] px-3 py-1 text-xs text-[var(--ink-secondary)]"
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex items-center justify-end gap-2 border-t border-[var(--line-subtle)] px-5 py-3">
                  <button
                    type="button"
                    disabled={savingConfig}
                    onClick={() => setDrawerOpen(false)}
                    className="rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3.5 py-1.5 text-xs font-medium text-[var(--ink-secondary)]"
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    disabled={savingConfig || loadingDoc}
                    data-automation-save-config
                    className="automation-primary-btn rounded-lg px-3.5 py-1.5 text-xs font-medium disabled:opacity-60"
                  >
                    {savingConfig ? '保存中...' : '保存配置'}
                  </button>
                </div>
              </form>
            </aside>
          )}
        </div>
      </div>
    </div>
  );
}
