import { join } from '@tauri-apps/api/path';
import { mkdir } from '@tauri-apps/plugin-fs';

import {
  createSession,
  deleteSession,
  getSessionDetails,
  updateSession,
  type SessionMetadata,
} from '@/api/sessionClient';
import {
  taskAppendSession,
  taskCreateDirect,
  taskDelete,
  taskRerun,
  taskRun,
  taskUpdate,
  taskUpdateStatus,
} from '@/api/taskCenter';
import { releaseSessionSidecar } from '@/api/tauriClient';
import { isProviderAvailable } from '@/config/configService';
import { getConfigDir, isBrowserDevMode } from '@/config/services/configStore';
import {
  CODEX_SUBSCRIPTION_PROVIDER_ID,
  isAutomationTaskAgentProject,
  type AppConfig,
  type Project,
  type Provider,
  type ProviderVerifyStatus,
} from '@/config/types';
import { filterVisibleProvidersForModelMenu } from '@/utils/antigravityCatalog';
import { projectTaskExecutionOverrides } from '@/utils/taskProviderProjection';
import { executionTargetFromLegacyMetadata } from '../../../shared/executionTarget';
import { isManagedScheduledJob } from '../../../shared/managedScheduledJob';
import { toProviderExecutionIntent } from '../../../shared/providerExecution';
import { createConcreteProviderRoute } from '../../../shared/providerRoute';
import type {
  Task,
  TaskCreateDirectInput,
  TaskExecutionMode,
  TaskTrigger,
  TaskUpdateInput,
} from '../../../shared/types/task';
import type { RuntimeType } from '../../../shared/types/runtime';
import { workspacePathsEqual } from '../../../shared/workspacePath';

export const GLOBAL_DEFAULT_MODEL_VALUE = '__global_default__';
export const AUTOMATION_TASK_AGENT_TAG = 'automation-agent';
export const AUTOMATION_SOURCE_ALL = 'all';
export const AUTOMATION_SOURCE_INDEPENDENT = 'independent';

/**
 * Normalize raw automation task instructions / `task.md` content into a clean
 * single-paragraph summary suitable for the 2-line clamped card preview.
 */
export function summarizeAutomationInstructions(raw?: string | null, maxChars = 180): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/\r\n/g, '\n')
    .replace(/^\s*---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '')
    .split('\n')
    .map((line) =>
      line
        .trim()
        .replace(/^#{1,6}\s+/, '')
        .replace(/^[-*+]\s+/, '')
        .replace(/^\d+\.\s+/, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1'),
    )
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('').trimEnd()}…`;
}

export type AutomationScheduleKind = 'daily' | 'interval' | 'condition' | 'once';
export type AutomationStatusFilter = 'all' | 'running' | 'scheduled' | 'paused';
export type AutomationStatusBucket = 'running' | 'scheduled' | 'paused';
export type AutomationTaskSourceKind = 'independent' | 'team';

export interface AutomationTaskSource {
  kind: AutomationTaskSourceKind;
  key: string;
  label: string;
  project?: Project;
}

export interface AutomationModelOption {
  value: string;
  label: string;
  providerId?: string;
  providerName?: string;
  model?: string;
  isGlobalDefault: boolean;
}

export interface AutomationScheduleFormInput {
  kind: AutomationScheduleKind;
  /** HH:mm for daily mode */
  dailyTime: string;
  /** Interval in minutes for interval / condition modes */
  intervalMinutes: number;
  /** Shell command line for condition detector mode */
  conditionCommand: string;
  /** Optional ISO / datetime-local string for scheduled one-shot mode */
  onceAt: string;
}

export interface CreateIndependentAutomationTaskInput {
  name: string;
  instructions: string;
  modelValue: string;
  schedule: AutomationScheduleFormInput;
}

export interface CreateIndependentAutomationTaskDeps {
  config: AppConfig;
  providers: readonly Provider[];
  apiKeys?: Record<string, string>;
  providerVerifyStatus?: Record<string, ProviderVerifyStatus>;
  addProject: (path: string) => Promise<Project>;
  patchProject: (projectId: string, updates: Partial<Omit<Project, 'id'>>) => Promise<void>;
  createWorkspaceDir?: (slug: string) => Promise<string>;
}

export function findTaskOwnerProject(
  task: Pick<Task, 'workspaceId' | 'workspacePath'>,
  projects: readonly Project[],
): Project | undefined {
  if (task.workspaceId) {
    const byId = projects.find((project) => project.id === task.workspaceId);
    if (byId) return byId;
  }
  if (task.workspacePath) {
    return projects.find((project) => workspacePathsEqual(project.path, task.workspacePath));
  }
  return undefined;
}

export function findAutomationTaskProject(
  task: Pick<Task, 'workspaceId' | 'workspacePath'>,
  projects: readonly Project[],
): Project | undefined {
  return projects.find((project) => {
    if (!isAutomationTaskAgentProject(project)) return false;
    if (task.workspaceId && project.id === task.workspaceId) return true;
    if (task.workspacePath && workspacePathsEqual(project.path, task.workspacePath)) return true;
    return false;
  });
}

export function isIndependentAutomationTask(
  task: Task,
  projects: readonly Project[],
): boolean {
  if (task.deleted) return false;
  if (isManagedScheduledJob(task)) return false;
  return Boolean(findAutomationTaskProject(task, projects));
}

function hasScheduledOrMonitoringTrigger(task: Task): boolean {
  if (
    task.executionMode === 'recurring'
    || task.executionMode === 'scheduled'
    || task.executionMode === 'loop'
  ) {
    return true;
  }
  if (typeof task.cronExpression === 'string' && task.cronExpression.trim().length > 0) {
    return true;
  }
  if (typeof task.intervalMinutes === 'number' && task.intervalMinutes > 0) {
    return true;
  }
  if (typeof task.dispatchAt === 'number' && Number.isFinite(task.dispatchAt) && task.dispatchAt > 0) {
    return true;
  }
  if (task.trigger?.detector?.type === 'command') {
    return true;
  }
  return false;
}

function isActivelyRunningTask(task: Task): boolean {
  return (
    task.status === 'running'
    || task.status === 'verifying'
    || task.executionState === 'running'
    || task.executionState === 'checking'
  );
}

/**
 * Determines whether a task should appear in the global Automation Task Center.
 * - Independent automation task agents keep full visibility.
 * - Team workspace tasks appear if they are currently active/running OR are
 *   recurring/scheduled/monitoring tasks that have not reached a terminal state
 *   (`done`, `archived`, or `stopped` after exhausting `endConditions.maxExecutions`),
 *   filtering out historical completed/exhausted internal team tasks so they don't
 *   flood the card wall.
 */
export function isVisibleInAutomationTaskCenter(
  task: Task,
  projects: readonly Project[],
): boolean {
  if (task.deleted) return false;
  if (isManagedScheduledJob(task)) return false;
  if (isIndependentAutomationTask(task, projects)) return true;
  if (isActivelyRunningTask(task)) return true;
  if (task.status === 'archived' || task.status === 'done') return false;
  const maxExecutions = task.endConditions?.maxExecutions;
  const exhausted =
    maxExecutions != null && (task.executionCount ?? 0) >= maxExecutions;
  if ((task.status === 'stopped' || task.status === 'blocked') && exhausted) {
    return false;
  }
  const lastTransition = task.statusHistory?.at(-1);
  if (
    task.status === 'stopped'
    && lastTransition
    && lastTransition.actor !== 'user'
  ) {
    return false;
  }
  return hasScheduledOrMonitoringTrigger(task);
}

function extractWorkspaceBasename(workspacePath?: string): string | null {
  if (!workspacePath) return null;
  const trimmed = workspacePath.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return null;
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : null;
}

export function resolveAutomationTaskSource(
  task: Task,
  projects: readonly Project[],
  labels: {
    independentLabel: string;
    fallbackTeamLabel: string;
  },
): AutomationTaskSource {
  const { independentLabel, fallbackTeamLabel } = labels;
  const autoProject = findAutomationTaskProject(task, projects);
  if (autoProject) {
    return {
      kind: 'independent',
      key: AUTOMATION_SOURCE_INDEPENDENT,
      label: independentLabel,
      project: autoProject,
    };
  }
  const teamProject = findTaskOwnerProject(task, projects);
  const label =
    teamProject?.displayName?.trim()
    || teamProject?.name?.trim()
    || extractWorkspaceBasename(task.workspacePath)
    || fallbackTeamLabel;
  const key = teamProject
    ? `team:${teamProject.id}`
    : task.workspaceId?.trim()
      ? `team:${task.workspaceId.trim()}`
      : task.workspacePath?.trim()
        ? `team:path:${task.workspacePath.trim().toLowerCase()}`
        : 'team:unknown';
  return {
    kind: 'team',
    key,
    label,
    project: teamProject,
  };
}

export function resolveAutomationTaskSessionId(
  task: Pick<Task, 'preselectedSessionId' | 'sessionIds'>,
): string | null {
  const preselected = task.preselectedSessionId?.trim();
  if (preselected) return preselected;
  const first = task.sessionIds?.find((id) => typeof id === 'string' && id.trim().length > 0);
  return first?.trim() ?? null;
}

export function resolveTaskNavigationSessionId(
  task: Pick<Task, 'lastExecution' | 'preselectedSessionId' | 'sessionIds'>,
): string | null {
  const lastExecSession = task.lastExecution?.sessionId?.trim();
  if (lastExecSession) return lastExecSession;
  if (Array.isArray(task.sessionIds)) {
    for (let i = task.sessionIds.length - 1; i >= 0; i -= 1) {
      const candidate = task.sessionIds[i];
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate.trim();
      }
    }
  }
  const preselected = task.preselectedSessionId?.trim();
  return preselected || null;
}

export function resolveAutomationTaskStatusBucket(
  task: Pick<Task, 'status' | 'executionState'>,
): AutomationStatusBucket {
  if (
    task.executionState === 'running'
    || task.executionState === 'checking'
    || task.status === 'running'
    || task.status === 'verifying'
  ) {
    return 'running';
  }
  if (
    task.status === 'stopped'
    || task.status === 'blocked'
    || task.status === 'done'
    || task.status === 'archived'
  ) {
    return 'paused';
  }
  return 'scheduled';
}

export function isAutomationTaskEnabled(
  task: Pick<Task, 'status' | 'executionState'>,
): boolean {
  return resolveAutomationTaskStatusBucket(task) !== 'paused';
}

export function buildModelSelectionValue(providerId: string, model: string): string {
  return `${providerId}::${model}`;
}

export function parseModelSelectionValue(
  value: string,
): { isGlobalDefault: true } | { isGlobalDefault: false; providerId: string; model: string } {
  const trimmed = value.trim();
  if (!trimmed || trimmed === GLOBAL_DEFAULT_MODEL_VALUE) {
    return { isGlobalDefault: true };
  }
  const sepIndex = trimmed.indexOf('::');
  if (sepIndex <= 0 || sepIndex >= trimmed.length - 2) {
    return { isGlobalDefault: true };
  }
  return {
    isGlobalDefault: false,
    providerId: trimmed.slice(0, sepIndex),
    model: trimmed.slice(sepIndex + 2),
  };
}

export function resolveAutomationModelOptions(params: {
  providers: readonly Provider[];
  apiKeys?: Record<string, string>;
  providerVerifyStatus?: Record<string, ProviderVerifyStatus>;
  config: AppConfig;
}): {
  globalDefault: { providerId?: string; providerName?: string; model?: string; label: string };
  options: AutomationModelOption[];
} {
  const visibleProviders = filterVisibleProvidersForModelMenu(
    params.providers.filter(
      (provider) =>
        provider.models.length > 0
        && (!params.apiKeys || isProviderAvailable(provider, params.apiKeys, params.providerVerifyStatus ?? {})),
    ),
  );

  const globalProviderId =
    params.config.defaultModelSelection?.providerId
    ?? params.config.defaultProviderId
    ?? visibleProviders[0]?.id;
  const globalProvider =
    visibleProviders.find((provider) => provider.id === globalProviderId)
    ?? visibleProviders[0];
  const preferredModelId =
    params.config.defaultModelSelection?.model
    ?? globalProvider?.primaryModel
    ?? globalProvider?.models[0]?.model;
  const globalModelEntry =
    globalProvider?.models.find((entry) => entry.model === preferredModelId)
    ?? globalProvider?.models[0];

  const globalModelLabel = globalModelEntry
    ? (globalModelEntry.modelName || globalModelEntry.model)
    : '未配置默认模型';

  const globalDefault = {
    providerId: globalProvider?.id,
    providerName: globalProvider?.name,
    model: globalModelEntry?.model,
    label: globalModelLabel,
  };

  const options: AutomationModelOption[] = [
    {
      value: GLOBAL_DEFAULT_MODEL_VALUE,
      label: globalModelEntry ? `全局默认 · ${globalModelLabel}` : '全局默认',
      providerId: globalProvider?.id,
      providerName: globalProvider?.name,
      model: globalModelEntry?.model,
      isGlobalDefault: true,
    },
  ];

  for (const provider of visibleProviders) {
    for (const modelEntry of provider.models) {
      const displayName = modelEntry.modelName || modelEntry.model;
      options.push({
        value: buildModelSelectionValue(provider.id, modelEntry.model),
        label: `${displayName} · ${provider.name}`,
        providerId: provider.id,
        providerName: provider.name,
        model: modelEntry.model,
        isGlobalDefault: false,
      });
    }
  }

  return { globalDefault, options };
}

export function resolveTaskModelValue(
  task: Pick<Task, 'providerId' | 'model' | 'runtime' | 'runtimeConfig'>,
  project?: Pick<Project, 'providerId' | 'model'>,
): string {
  if (task.providerId && task.model) {
    return buildModelSelectionValue(task.providerId, task.model);
  }
  const runtimeModel = typeof task.runtimeConfig?.model === 'string'
    ? task.runtimeConfig.model.trim()
    : '';
  if (task.runtime === 'codex' && runtimeModel) {
    return buildModelSelectionValue(CODEX_SUBSCRIPTION_PROVIDER_ID, runtimeModel);
  }
  if (project?.providerId && project.model) {
    return buildModelSelectionValue(project.providerId, project.model);
  }
  return GLOBAL_DEFAULT_MODEL_VALUE;
}

export function resolveTaskModelDisplay(params: {
  task: Pick<Task, 'providerId' | 'model' | 'runtime' | 'runtimeConfig'>;
  project?: Pick<Project, 'providerId' | 'model'>;
  providers: readonly Provider[];
  config: AppConfig;
  apiKeys?: Record<string, string>;
  providerVerifyStatus?: Record<string, ProviderVerifyStatus>;
}): string {
  const value = resolveTaskModelValue(params.task, params.project);
  const { globalDefault, options } = resolveAutomationModelOptions({
    providers: params.providers,
    apiKeys: params.apiKeys,
    providerVerifyStatus: params.providerVerifyStatus,
    config: params.config,
  });
  if (value === GLOBAL_DEFAULT_MODEL_VALUE) {
    return globalDefault.model ? `全局默认 · ${globalDefault.label}` : '全局默认';
  }
  const matched = options.find((option) => option.value === value);
  if (matched) {
    const provider = params.providers.find((candidate) => candidate.id === matched.providerId);
    const modelEntry = provider?.models.find((entry) => entry.model === matched.model);
    return modelEntry?.modelName || matched.model || matched.label;
  }
  const parsed = parseModelSelectionValue(value);
  return parsed.isGlobalDefault ? globalDefault.label : parsed.model;
}

function splitCommandLine(raw: string): { executable: string; args: string[] } {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  const [executable = '', ...args] = tokens;
  return { executable, args };
}

export function buildAutomationSchedulePayload(
  input: AutomationScheduleFormInput,
): {
  executionMode: TaskExecutionMode;
  intervalMinutes?: number;
  cronExpression?: string;
  cronTimezone?: string;
  dispatchAt?: number;
  trigger?: TaskTrigger;
} {
  if (input.kind === 'daily') {
    const match = /^(\d{1,2}):(\d{2})$/.exec(input.dailyTime.trim());
    if (!match) {
      throw new Error('请输入有效的每日执行时间（格式 HH:mm，例如 09:00）');
    }
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      throw new Error('每日执行时间超出有效范围（00:00 - 23:59）');
    }
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
    return {
      executionMode: 'recurring',
      cronExpression: `${minute} ${hour} * * *`,
      cronTimezone: timezone,
      trigger: { source: { type: 'time' }, detector: { type: 'always' } },
    };
  }

  if (input.kind === 'interval') {
    const minutes = Math.floor(Number(input.intervalMinutes));
    if (!Number.isFinite(minutes) || minutes < 1) {
      throw new Error('周期循环间隔至少为 1 分钟');
    }
    return {
      executionMode: 'recurring',
      intervalMinutes: minutes,
      trigger: { source: { type: 'time' }, detector: { type: 'always' } },
    };
  }

  if (input.kind === 'condition') {
    const minutes = Math.floor(Number(input.intervalMinutes));
    if (!Number.isFinite(minutes) || minutes < 1) {
      throw new Error('条件检测间隔至少为 1 分钟');
    }
    const parsed = splitCommandLine(input.conditionCommand.trim());
    if (!parsed.executable) {
      throw new Error('请填写条件检测命令（例如 node check.js）');
    }
    return {
      executionMode: 'recurring',
      intervalMinutes: minutes,
      trigger: {
        source: { type: 'time' },
        detector: {
          type: 'command',
          command: {
            executable: parsed.executable,
            args: parsed.args,
          },
        },
      },
    };
  }

  // kind === 'once'
  const trimmedOnceAt = input.onceAt.trim();
  if (trimmedOnceAt) {
    const ms = new Date(trimmedOnceAt).getTime();
    if (!Number.isFinite(ms)) {
      throw new Error('请输入有效的单次定时时间');
    }
    return {
      executionMode: 'scheduled',
      dispatchAt: ms,
      trigger: { source: { type: 'time' }, detector: { type: 'always' } },
    };
  }

  return {
    executionMode: 'once',
    trigger: { source: { type: 'time' }, detector: { type: 'always' } },
  };
}

export function parseTaskScheduleForEditor(task: Task): AutomationScheduleFormInput {
  if (task.trigger?.detector.type === 'command') {
    const cmd = task.trigger.detector.command;
    const commandLine = [cmd.executable, ...cmd.args].filter(Boolean).join(' ');
    return {
      kind: 'condition',
      dailyTime: '09:00',
      intervalMinutes: task.intervalMinutes ?? 15,
      conditionCommand: commandLine,
      onceAt: '',
    };
  }
  if (task.executionMode === 'recurring' && task.cronExpression) {
    const dailyMatch = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(task.cronExpression.trim());
    if (dailyMatch) {
      const mm = dailyMatch[1].padStart(2, '0');
      const hh = dailyMatch[2].padStart(2, '0');
      return {
        kind: 'daily',
        dailyTime: `${hh}:${mm}`,
        intervalMinutes: 30,
        conditionCommand: '',
        onceAt: '',
      };
    }
  }
  if (task.executionMode === 'recurring' || task.executionMode === 'loop') {
    return {
      kind: 'interval',
      dailyTime: '09:00',
      intervalMinutes: task.intervalMinutes ?? 30,
      conditionCommand: '',
      onceAt: '',
    };
  }
  const onceAt = task.dispatchAt
    ? new Date(task.dispatchAt - new Date(task.dispatchAt).getTimezoneOffset() * 60_000)
      .toISOString()
      .slice(0, 16)
    : '';
  return {
    kind: 'once',
    dailyTime: '09:00',
    intervalMinutes: 30,
    conditionCommand: '',
    onceAt,
  };
}

export function formatAutomationScheduleLabel(task: Pick<
  Task,
  'executionMode' | 'cronExpression' | 'intervalMinutes' | 'dispatchAt' | 'trigger'
>): string {
  if (task.trigger?.detector.type === 'command') {
    const mins = task.intervalMinutes;
    return mins ? `条件触发 · 每 ${mins} 分钟` : '条件触发';
  }
  if (task.cronExpression) {
    const dailyMatch = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(task.cronExpression.trim());
    if (dailyMatch) {
      const mm = dailyMatch[1].padStart(2, '0');
      const hh = dailyMatch[2].padStart(2, '0');
      return `每天 ${hh}:${mm}`;
    }
    return task.cronExpression;
  }
  if (task.executionMode === 'recurring' || task.executionMode === 'loop') {
    const mins = task.intervalMinutes ?? 30;
    if (mins % 60 === 0 && mins >= 60) {
      return `每 ${mins / 60} 小时`;
    }
    return `每 ${mins} 分钟`;
  }
  if (task.executionMode === 'scheduled' && task.dispatchAt) {
    const d = new Date(task.dispatchAt);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `定时 ${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return '仅执行一次';
}

export async function createIsolatedAutomationWorkspaceDir(slug: string): Promise<string> {
  const safeSlug = slug.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || `task-${Date.now()}`;
  if (isBrowserDevMode()) {
    return `~/.agenteam/automation-agents/${safeSlug}`;
  }
  const configDir = await getConfigDir();
  const rootDir = await join(configDir, 'automation-agents');
  const workspacePath = await join(rootDir, safeSlug);
  await mkdir(workspacePath, { recursive: true });
  return workspacePath;
}

function buildSessionModelInit(params: {
  modelValue: string;
  providers: readonly Provider[];
  config: AppConfig;
  apiKeys?: Record<string, string>;
  providerVerifyStatus?: Record<string, ProviderVerifyStatus>;
}): {
  runtime?: RuntimeType;
  runtimeSource?: 'managed-provider';
  providerId?: string;
  model?: string;
  providerExecutionIdentity?: ReturnType<typeof toProviderExecutionIntent> extends infer T
    ? Extract<T, { kind: 'runtime-backed-provider' }>
    : never;
  taskOverrides: ReturnType<typeof projectTaskExecutionOverrides>;
  projectProviderId: string | null;
  projectModel: string | null;
} {
  const parsed = parseModelSelectionValue(params.modelValue);
  if (parsed.isGlobalDefault) {
    const { globalDefault } = resolveAutomationModelOptions({
      providers: params.providers,
      apiKeys: params.apiKeys,
      providerVerifyStatus: params.providerVerifyStatus,
      config: params.config,
    });
    const provider = globalDefault.providerId
      ? params.providers.find((candidate) => candidate.id === globalDefault.providerId)
      : undefined;
    const intent = provider && globalDefault.model
      ? toProviderExecutionIntent(provider, globalDefault.model)
      : undefined;
    if (intent?.kind === 'runtime-backed-provider') {
      return {
        runtime: intent.runtime,
        runtimeSource: intent.runtimeSource,
        providerId: intent.providerId,
        model: intent.model,
        providerExecutionIdentity: intent,
        taskOverrides: {},
        projectProviderId: null,
        projectModel: null,
      };
    }
    return {
      providerId: globalDefault.providerId,
      model: globalDefault.model,
      taskOverrides: {},
      projectProviderId: null,
      projectModel: null,
    };
  }

  const taskOverrides = projectTaskExecutionOverrides({
    providers: params.providers,
    providerId: parsed.providerId,
    model: parsed.model,
  });
  const provider = params.providers.find((candidate) => candidate.id === parsed.providerId);
  const intent = provider ? toProviderExecutionIntent(provider, parsed.model) : undefined;
  if (intent?.kind === 'runtime-backed-provider') {
    return {
      runtime: intent.runtime,
      runtimeSource: intent.runtimeSource,
      providerId: intent.providerId,
      model: intent.model,
      providerExecutionIdentity: intent,
      taskOverrides,
      projectProviderId: parsed.providerId,
      projectModel: parsed.model,
    };
  }

  return {
    providerId: parsed.providerId,
    model: parsed.model,
    taskOverrides,
    projectProviderId: parsed.providerId,
    projectModel: parsed.model,
  };
}

export async function createIndependentAutomationTask(
  input: CreateIndependentAutomationTaskInput,
  deps: CreateIndependentAutomationTaskDeps,
): Promise<{ task: Task; project: Project; session: SessionMetadata }> {
  const trimmedName = input.name.trim();
  const trimmedInstructions = input.instructions.trim();
  if (!trimmedName) {
    throw new Error('请输入自动化任务名称');
  }
  if (!trimmedInstructions) {
    throw new Error('请输入任务指令');
  }

  const schedulePayload = buildAutomationSchedulePayload(input.schedule);
  const slug = `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const workspacePath = deps.createWorkspaceDir
    ? await deps.createWorkspaceDir(slug)
    : await createIsolatedAutomationWorkspaceDir(slug);

  const modelInit = buildSessionModelInit({
    modelValue: input.modelValue,
    providers: deps.providers,
    config: deps.config,
    apiKeys: deps.apiKeys,
    providerVerifyStatus: deps.providerVerifyStatus,
  });

  const project = await deps.addProject(workspacePath);
  await deps.patchProject(project.id, {
    displayName: trimmedName,
    hidden: true,
    automationTaskAgent: true,
    providerId: modelInit.projectProviderId,
    model: modelInit.projectModel,
  });
  const patchedProject: Project = {
    ...project,
    displayName: trimmedName,
    hidden: true,
    automationTaskAgent: true,
    providerId: modelInit.projectProviderId,
    model: modelInit.projectModel,
  };

  const session = await createSession(
    project.path,
    modelInit.runtime,
    {
      ...(modelInit.runtimeSource ? { runtimeSource: modelInit.runtimeSource } : {}),
      ...(modelInit.providerExecutionIdentity
        ? { providerExecutionIdentity: modelInit.providerExecutionIdentity }
        : {}),
      ...(modelInit.providerId ? { providerId: modelInit.providerId } : {}),
      ...(modelInit.model ? { model: modelInit.model } : {}),
      origin: { kind: 'automation', surface: 'task_run' },
      seedMaxPermission: true,
    },
  );

  await updateSession(session.id, {
    title: trimmedName,
    titleSource: 'user',
  }).catch(() => null);

  const summaryDescription = summarizeAutomationInstructions(trimmedInstructions);
  const createPayload: TaskCreateDirectInput & { taskMdContent: string } = {
    name: trimmedName,
    executor: 'agent',
    ...(summaryDescription ? { description: summaryDescription } : {}),
    workspaceId: project.id,
    workspacePath: project.path,
    taskMdContent: trimmedInstructions,
    executionMode: schedulePayload.executionMode,
    runMode: 'single-session',
    preselectedSessionId: session.id,
    ...(schedulePayload.intervalMinutes !== undefined
      ? { intervalMinutes: schedulePayload.intervalMinutes }
      : {}),
    ...(schedulePayload.cronExpression ? { cronExpression: schedulePayload.cronExpression } : {}),
    ...(schedulePayload.cronTimezone ? { cronTimezone: schedulePayload.cronTimezone } : {}),
    ...(schedulePayload.dispatchAt !== undefined ? { dispatchAt: schedulePayload.dispatchAt } : {}),
    ...(schedulePayload.trigger ? { trigger: schedulePayload.trigger } : {}),
    ...(modelInit.taskOverrides.runtime ? { runtime: modelInit.taskOverrides.runtime } : {}),
    ...(modelInit.taskOverrides.providerId ? { providerId: modelInit.taskOverrides.providerId } : {}),
    ...(modelInit.taskOverrides.model ? { model: modelInit.taskOverrides.model } : {}),
    ...(modelInit.taskOverrides.runtimeConfig
      ? { runtimeConfig: modelInit.taskOverrides.runtimeConfig as Record<string, unknown> }
      : {}),
    tags: [AUTOMATION_TASK_AGENT_TAG],
  };

  const createdTask = await taskCreateDirect(createPayload);

  if (schedulePayload.executionMode === 'once') {
    await taskRun(createdTask.id);
  }

  return { task: createdTask, project: patchedProject, session };
}

export async function ensureAutomationTaskSession(params: {
  task: Task;
  project?: Project;
  providers: readonly Provider[];
  config: AppConfig;
  apiKeys?: Record<string, string>;
  providerVerifyStatus?: Record<string, ProviderVerifyStatus>;
}): Promise<{ sessionId: string; agentDir: string; created: boolean }> {
  const agentDir = params.project?.path || params.task.workspacePath || '';
  if (!agentDir) {
    throw new Error('该自动化任务缺少独立工作区路径，无法打开对话');
  }

  const existingSessionId = resolveAutomationTaskSessionId(params.task);
  if (existingSessionId) {
    // Verify the persisted session still exists before reusing it; if it was
    // deleted or corrupted, fall through and auto-provision a fresh session.
    const existingDetails = await getSessionDetails(existingSessionId);
    if (existingDetails) {
      return { sessionId: existingSessionId, agentDir, created: false };
    }
  }

  const modelValue = resolveTaskModelValue(params.task, params.project);
  const modelInit = buildSessionModelInit({
    modelValue,
    providers: params.providers,
    config: params.config,
    apiKeys: params.apiKeys,
    providerVerifyStatus: params.providerVerifyStatus,
  });

  const session = await createSession(agentDir, modelInit.runtime, {
    ...(modelInit.runtimeSource ? { runtimeSource: modelInit.runtimeSource } : {}),
    ...(modelInit.providerExecutionIdentity
      ? { providerExecutionIdentity: modelInit.providerExecutionIdentity }
      : {}),
    ...(modelInit.providerId ? { providerId: modelInit.providerId } : {}),
    ...(modelInit.model ? { model: modelInit.model } : {}),
    origin: { kind: 'automation', surface: 'task_run' },
    seedMaxPermission: true,
  });

  await updateSession(session.id, {
    title: params.task.name,
    titleSource: 'user',
  }).catch(() => null);

  await taskAppendSession(params.task.id, session.id);
  await taskUpdate({
    id: params.task.id,
    runMode: 'single-session',
    preselectedSessionId: session.id,
  });

  return { sessionId: session.id, agentDir, created: true };
}

export async function updateAutomationTaskModel(params: {
  task: Task;
  project?: Project;
  sessionId?: string | null;
  owner?: { type: 'tab' | 'companion'; id: string };
  modelValue: string;
  providers: readonly Provider[];
  config: AppConfig;
  apiKeys?: Record<string, string>;
  providerVerifyStatus?: Record<string, ProviderVerifyStatus>;
  patchProject: (projectId: string, updates: Partial<Omit<Project, 'id'>>) => Promise<void>;
}): Promise<Task> {
  const parsed = parseModelSelectionValue(params.modelValue);
  const modelInit = buildSessionModelInit({
    modelValue: params.modelValue,
    providers: params.providers,
    config: params.config,
    apiKeys: params.apiKeys,
    providerVerifyStatus: params.providerVerifyStatus,
  });

  const taskPatch: TaskUpdateInput = { id: params.task.id };
  if (parsed.isGlobalDefault) {
    taskPatch.clearProviderOverride = true;
    taskPatch.clearRuntimeOverride = true;
  } else if (modelInit.taskOverrides.runtime) {
    taskPatch.clearProviderOverride = true;
    taskPatch.runtime = modelInit.taskOverrides.runtime;
    taskPatch.runtimeConfig = modelInit.taskOverrides.runtimeConfig as Record<string, unknown> | undefined;
  } else {
    taskPatch.clearRuntimeOverride = true;
    taskPatch.providerId = modelInit.taskOverrides.providerId;
    taskPatch.model = modelInit.taskOverrides.model;
  }

  const updatedTask = await taskUpdate(taskPatch);

  if (params.project) {
    await params.patchProject(params.project.id, {
      providerId: modelInit.projectProviderId,
      model: modelInit.projectModel,
    });
  }

  if (params.sessionId) {
    const activeTarget = modelInit.providerId && modelInit.model
      ? executionTargetFromLegacyMetadata({
          runtime: modelInit.runtime ?? 'builtin',
          providerId: modelInit.providerId,
          model: modelInit.model,
        })
      : null;

    await updateSession(
      params.sessionId,
      modelInit.providerExecutionIdentity
        ? {
            providerId: modelInit.providerExecutionIdentity.providerId,
            model: modelInit.providerExecutionIdentity.model,
            providerExecutionIdentity: modelInit.providerExecutionIdentity,
            providerRoute: null,
            activeTarget,
          }
        : {
            providerId: modelInit.providerId ?? null,
            model: modelInit.model ?? null,
            providerExecutionIdentity: null,
            providerRoute:
              modelInit.providerId && modelInit.model
                ? createConcreteProviderRoute(modelInit.providerId, modelInit.model)
                : null,
            activeTarget,
          },
      params.owner,
    );
  }

  return updatedTask;
}

export async function toggleAutomationTaskEnabled(
  task: Task,
  nextEnabled: boolean,
): Promise<void> {
  if (nextEnabled) {
    if (task.status === 'todo') {
      await taskRun(task.id);
    } else {
      await taskRerun(task.id);
    }
    return;
  }
  await taskUpdateStatus({
    id: task.id,
    status: 'stopped',
    message: 'Paused by user',
  });
}

export async function deleteAutomationTaskAgent(params: {
  task: Task;
  project?: Project;
  sessionId?: string | null;
  tabId?: string;
  removeProject: (projectId: string) => Promise<void>;
}): Promise<void> {
  // 1. Delete the Task from TaskStore first so the scheduler stops firing.
  await taskDelete(params.task.id);

  // 2. Release any attached sidecar owner and delete associated isolated sessions.
  const sessionIds = Array.from(
    new Set(
      [
        params.sessionId,
        params.task.preselectedSessionId,
        ...(params.task.sessionIds ?? []),
      ].filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
    ),
  );
  const releasableTabIds = params.tabId ? [params.tabId] : [];
  for (const sid of sessionIds) {
    if (params.tabId) {
      await releaseSessionSidecar(sid, 'tab', params.tabId).catch(() => false);
    }
    await deleteSession(sid, releasableTabIds);
  }

  // 3. Remove the isolated hidden Project ONLY if explicitly marked as an
  // independent automation task agent (never touch regular user teams).
  if (params.project && isAutomationTaskAgentProject(params.project)) {
    await params.removeProject(params.project.id);
  }
}
