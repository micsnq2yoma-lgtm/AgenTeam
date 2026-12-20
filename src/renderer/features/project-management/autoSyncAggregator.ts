import { i18n } from '@/i18n';
/**
 * Pure real-time aggregator that derives live Project Management items from
 * active team sessions, session activity states, and Task Center tasks, then
 * merges them with persisted manual items, autoOverrides, and hiddenAutoKeys.
 */

import type { SessionMetadata } from '@/api/sessionClient';
import type { EmployeeRecord } from '@/config/services/employeeService';
import type { Project } from '@/config/types';
import type { SessionActivity } from '@/hooks/useSessionActivity';
import type { CronTask } from '@/types/cronTask';
import {
  collectArchivedEmployeeSessionIds,
  isSessionVisible,
} from '@/utils/sessionVisibility';
import { isManagedScheduledJob } from '../../../shared/managedScheduledJob';
import {
  addCalendarDays,
  diffCalendarDays,
  formatLocalDateIso,
  isProjectItemOverdue,
  isValidCalendarDate,
  type ProjectAutoOverride,
  type ProjectItem,
  type ProjectItemStatus,
} from '../../../shared/types/projectManagement';
import type { Task } from '../../../shared/types/task';
import { resolveTeamDisplayName } from '../../../shared/projectDisplayName';
import { workspacePathsEqual } from '../../../shared/workspacePath';
import {
  createTeamOwnershipContext,
  employeeTeamId,
  isSessionOwnedByTeam,
} from '../../../shared/teamOwnership';

type TeamAgent = { id: string; name: string };

const defaultTranslate = i18n.getFixedT(null, 'task');

export function projectTeamName(project: Project, agents?: readonly TeamAgent[]): string {
  return resolveTeamDisplayName({
    project,
    agent: agents?.find((agent) => agent.id === project.agentId),
  });
}

/** Never rebind a deleted team to an unrelated project that reused its path. */
export function findItemProject(item: ProjectItem, projects: readonly Project[]): Project | undefined {
  const byId = item.teamId && projects.find((p) => p.id === item.teamId);
  if (byId) return byId;
  if (item.teamAgentId || item.teamId) {
    // Both `project.agentId` and the durable `project.id` are legal team identities
    // (parity with Rust live_agent_ids); a project stays live under either alias.
    const aliases = [item.teamAgentId, item.teamId].filter(
      (value): value is string => typeof value === 'string' && value.trim().length > 0,
    );
    return projects.find((p) =>
      aliases.includes(p.agentId ?? '') || aliases.includes(p.id),
    );
  }
  if (item.workspacePath) return projects.find((p) => workspacePathsEqual(p.path, item.workspacePath));
  return undefined;
}

export interface AutoSyncAggregateInput {
  agents?: readonly TeamAgent[];
  projects: readonly Project[];
  employees: readonly EmployeeRecord[];
  sessions: readonly SessionMetadata[];
  sessionActivity: ReadonlyMap<string, SessionActivity>;
  tasks: readonly Task[];
  cronTasks?: readonly CronTask[];
  manualItems: readonly ProjectItem[];
  autoOverrides?: Readonly<Record<string, ProjectAutoOverride>>;
  hiddenAutoKeys?: readonly string[];
  nowMs?: number;
  recentCompletedWindowDays?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const STATUS_SORT_WEIGHT: Record<ProjectItemStatus, number> = {
  waiting_user: 0,
  due_soon: 1,
  in_progress: 2,
  paused: 3,
  done: 4,
};

function toLocalDateOrFallback(value?: string | number | null, fallbackDate?: string): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return formatLocalDateIso(new Date(value));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) {
      if (isValidCalendarDate(trimmed)) return trimmed;
      const parsed = Date.parse(trimmed);
      if (!Number.isNaN(parsed)) {
        return formatLocalDateIso(new Date(parsed));
      }
    }
  }
  return fallbackDate ?? formatLocalDateIso();
}

function toIsoTimestamp(value: string | number | undefined | null, fallbackIso: string): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    return value;
  }
  return fallbackIso;
}

function clampActiveStartDate(rawStartDate: string, todayIso: string, maxLookbackDays = 7): string {
  const earliest = addCalendarDays(todayIso, -maxLookbackDays);
  return diffCalendarDays(rawStartDate, earliest) < 0 ? earliest : rawStartDate;
}

function ensureDueAfterStart(startDate: string, dueDate: string): string {
  return diffCalendarDays(dueDate, startDate) < 0 ? startDate : dueDate;
}

function applyAutoOverride(
  item: ProjectItem,
  override?: ProjectAutoOverride,
): ProjectItem {
  if (!override) return item;
  const next: ProjectItem = { ...item };
  // A historical "done" override must never mask live work: if the source
  // session/task is currently running, waiting, or errored, keep the
  // real-time status, progress, and blocker derived by the aggregator.
  const liveSupersedesDoneOverride =
    override.status === 'done'
    && (item.status === 'in_progress' || item.status === 'waiting_user');
  if (override.status !== undefined && !liveSupersedesDoneOverride) {
    next.status = override.status;
  }
  if (typeof override.reminderEnabled === 'boolean') {
    next.reminderEnabled = override.reminderEnabled;
  }
  if (override.remindAfterHours !== undefined) {
    next.remindAfterHours = override.remindAfterHours;
  }
  if (override.snoozedUntil !== undefined) {
    next.snoozedUntil = override.snoozedUntil;
  }
  if (override.lastNotifiedAt !== undefined) {
    next.lastNotifiedAt = override.lastNotifiedAt;
  }
  if (override.progressPercent !== undefined && !liveSupersedesDoneOverride) {
    next.progressPercent = override.progressPercent;
  }
  if (override.blockerNote !== undefined && !liveSupersedesDoneOverride) {
    if (override.blockerNote === null) delete next.blockerNote;
    else next.blockerNote = override.blockerNote;
  }
  if (override.dueDate && isValidCalendarDate(override.dueDate)) {
    next.dueDate = ensureDueAfterStart(next.startDate, override.dueDate);
  }
  if (override.title?.trim()) {
    next.title = override.title.trim();
  }
  return next;
}

function isWithinRecentWindow(value: string | number | undefined | null, nowMs: number, windowDays: number): boolean {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return nowMs - value <= windowDays * DAY_MS;
  }
  if (typeof value !== 'string' || !value) return false;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return false;
  return nowMs - parsed <= windowDays * DAY_MS;
}

function isBackgroundAutomationTask(task: Task): boolean {
  return (
    task.executionMode === 'recurring'
    || task.executionMode === 'scheduled'
    || task.executionMode === 'loop'
    || Boolean(task.cronExpression?.trim())
    || (typeof task.intervalMinutes === 'number' && task.intervalMinutes > 0)
  );
}

function hasExplicitUserApprovalBlocker(task: Task, liveSessionAct?: SessionActivity): boolean {
  if ((task.missingEvidence ?? []).length > 0) return true;
  if (
    task.completionEvidence?.some(
      (entry) => entry.required && entry.status === 'pending' && entry.kind === 'human_approval',
    )
  ) {
    return true;
  }
  return liveSessionAct === 'waiting_for_user';
}

export function aggregateProjectManagementItems({
  projects,
  agents,
  employees,
  sessions,
  sessionActivity,
  tasks,
  cronTasks = [],
  manualItems,
  autoOverrides = {},
  hiddenAutoKeys = [],
  nowMs = Date.now(),
  recentCompletedWindowDays = 7,
}: AutoSyncAggregateInput, t = defaultTranslate): ProjectItem[] {
  const nowDate = new Date(nowMs);
  const todayIso = formatLocalDateIso(nowDate);
  const hiddenSet = new Set(hiddenAutoKeys);

  const visibleProjects = projects.filter((p) => !p.hidden && !p.internal);
  const ownershipContext = createTeamOwnershipContext(projects, employees);
  const liveEmployees = employees.filter((emp) => {
    const teamId = employeeTeamId(emp);
    return !teamId || ownershipContext.liveTeamIds.has(teamId);
  });
  const findProjectByPath = (path?: string | null): Project | undefined => {
    if (!path?.trim()) return undefined;
    return visibleProjects.find((p) => workspacePathsEqual(p.path, path));
  };

  const employeeById = new Map<string, EmployeeRecord>();
  const activeEmployeeSessionIds = new Set<string>();
  for (const emp of liveEmployees) {
    employeeById.set(emp.id, emp);
    if (emp.activeSessionId) {
      activeEmployeeSessionIds.add(emp.activeSessionId);
    }
  }

  const liveSessionIds = new Set<string>();
  for (const session of sessions) {
    if (session.id) liveSessionIds.add(session.id);
  }
  const archivedEmployeeSessionIds = collectArchivedEmployeeSessionIds(liveEmployees);
  const isLiveTargetSession = (sessionId?: string | null): sessionId is string =>
    Boolean(
      sessionId
      && liveSessionIds.has(sessionId)
      && !archivedEmployeeSessionIds.has(sessionId),
    );

  const claimedSessionIds = new Set<string>();
  const taskIds = new Set<string>();
  const autoItems: ProjectItem[] = [];

  // 1. Task Center Tasks -> auto-task
  for (const task of tasks) {
    taskIds.add(task.id);
    if (task.managedKind) continue;
    if (task.status === 'archived') continue;

    const autoKey = `task:${task.id}`;
    const rawTargetSessionId =
      task.lastExecution?.sessionId
      ?? task.preselectedSessionId
      ?? task.sessionIds[0];

    if (rawTargetSessionId) {
      claimedSessionIds.add(rawTargetSessionId);
    }
    const targetSessionId = isLiveTargetSession(rawTargetSessionId)
      ? rawTargetSessionId
      : undefined;
    const hasDeadSessionRef = Boolean(rawTargetSessionId && !targetSessionId);
    const liveSessionAct = targetSessionId ? sessionActivity.get(targetSessionId) : undefined;
    const isBackgroundAuto = isBackgroundAutomationTask(task);

    const missing = task.missingEvidence ?? [];
    if (hiddenSet.has(autoKey) && !missing.length) continue;

    // The captured path may have been reused since the task was created.
    // Never fall back to path matching when the task names a workspace that
    // no longer matches the project owning its captured path: that is a
    // deleted team's leftover task. When the path belongs to no loaded project
    // (e.g. an external workspace or project list not yet hydrated), keep the
    // task visible as an unbound automation item instead of dropping it.
    const byWorkspaceId = projects.find(
      (p) => p.id === task.workspaceId || (Boolean(p.agentId) && p.agentId === task.workspaceId),
    );
    const byPath = task.workspacePath
      ? projects.find((p) => workspacePathsEqual(p.path, task.workspacePath))
      : undefined;
    if (!byWorkspaceId && task.workspaceId?.trim() && byPath) continue;
    const rawProject = byWorkspaceId ?? (!task.workspaceId?.trim() ? byPath : undefined);
    if (rawProject?.internal) continue;
    const matchedProject = rawProject?.hidden ? undefined : rawProject;

    let status: ProjectItemStatus;
    let progressPercent: number;
    let blockerNote: string | undefined;

    const sources = task.externalThreads?.filter((thread) => thread.status !== 'revoked')
      .map((thread) => [thread.platform, thread.containerId, thread.threadId].join(' ')).join(' · ');
    if (missing.length) {
      status = 'waiting_user';
      progressPercent = 85;
      const labels = missing.map((id) => task.completionEvidence?.find((entry) => entry.id === id)?.label ?? id);
      blockerNote = t('projectManagement.missing', { total: missing.length, labels: labels.join(t('projectManagement.separator')) });
    } else if (task.dormant && task.status === 'done') {
      status = 'done';
      progressPercent = 100;
      blockerNote = t('projectManagement.sleep');
    } else if (task.status === 'blocked') {
      const explicitApproval = hasExplicitUserApprovalBlocker(task, liveSessionAct);
      if ((isBackgroundAuto && !explicitApproval) || (hasDeadSessionRef && !explicitApproval)) {
        status = 'paused';
        progressPercent = 75;
        blockerNote = task.lastExecution?.error?.trim() || t('projectManagement.blocked');
      } else {
        status = 'waiting_user';
        progressPercent = 75;
        blockerNote = task.lastExecution?.error?.trim() || t('projectManagement.blocked');
      }
    } else if (task.status === 'running') {
      status = 'in_progress';
      progressPercent = 55;
    } else if (task.status === 'verifying') {
      status = 'in_progress';
      progressPercent = 85;
    } else if (task.status === 'todo') {
      status = 'in_progress';
      progressPercent = 15;
    } else if (task.status === 'stopped') {
      if (!isWithinRecentWindow(task.updatedAt, nowMs, recentCompletedWindowDays)) {
        continue;
      }
      status = 'paused';
      progressPercent = 30;
    } else {
      // 'done'
      const doneAt = task.lastExecutedAt ?? task.updatedAt;
      if (!isWithinRecentWindow(doneAt, nowMs, recentCompletedWindowDays)) {
        continue;
      }
      status = 'done';
      progressPercent = 100;
    }

    // Only live active tasks (never stopped/paused or done) can be elevated by live session activity.
    // Background recurring/scheduled/loop tasks only elevate on explicit waiting_for_user, never on transient error.
    if (!task.dormant && status !== 'done' && status !== 'paused') {
      if (liveSessionAct === 'waiting_for_user') {
        status = 'waiting_user';
        blockerNote = blockerNote ?? t('projectManagement.taskWait');
      } else if (liveSessionAct === 'error') {
        if (!isBackgroundAuto) {
          status = 'waiting_user';
        }
        blockerNote = blockerNote ?? t('projectManagement.taskError');
      }
    }

    const rawStart = toLocalDateOrFallback(task.lastExecutedAt ?? task.createdAt, todayIso);
    const startDate = status === 'done' ? rawStart : clampActiveStartDate(rawStart, todayIso);
    const rawDue =
      task.endConditions?.deadline
      ?? task.dispatchAt
      ?? (status === 'done' ? toLocalDateOrFallback(task.updatedAt, todayIso) : todayIso);
    const dueDate = ensureDueAfterStart(startDate, toLocalDateOrFallback(rawDue, todayIso));

    const derived: ProjectItem = {
      id: autoKey,
      autoKey,
      source: 'auto-task',
      ...(isBackgroundAuto ? { isBackgroundAutomation: true } : {}),
      title: task.name?.trim() || t('projectManagement.unnamed'),
      ...(matchedProject?.agentId ? { teamAgentId: matchedProject.agentId } : {}),
      teamId: matchedProject?.id,
      teamName: matchedProject ? projectTeamName(matchedProject, agents) : t('projectManagement.automation'),
      ...(matchedProject?.path
        ? { workspacePath: matchedProject.path }
        : task.workspacePath
          ? { workspacePath: task.workspacePath }
          : {}),
      ...(targetSessionId ? { targetSessionId } : {}),
      status,
      ...(blockerNote ? { blockerNote } : {}),
      startDate,
      dueDate,
      reminderEnabled: false,
      remindAfterHours: 2,
      snoozedUntil: null,
      lastNotifiedAt: null,
      progressPercent,
      updates: [],
      createdAt: toIsoTimestamp(task.createdAt, nowDate.toISOString()),
      updatedAt: toIsoTimestamp(task.updatedAt, nowDate.toISOString()),
    };

    const projected = applyAutoOverride(derived, autoOverrides[autoKey]);
    if (missing.length || task.dormant) {
      Object.assign(projected, { status, progressPercent, blockerNote });
    }
    if (task.dormant) projected.title += ' · ' + t('projectManagement.sleep');
    if (sources) projected.blockerNote = [projected.blockerNote, sources].filter(Boolean).join(' · ');
    autoItems.push(projected);
  }

  // 1b. Unmigrated Legacy CronTasks -> auto-cron
  for (const cron of cronTasks) {
    if (taskIds.has(cron.id)) continue;
    if (cron.managedKind || isManagedScheduledJob(cron)) continue;

    const autoKey = `cron:${cron.id}`;
    const rawTargetSessionId = cron.internalSessionId || cron.sessionId || undefined;
    if (rawTargetSessionId) {
      claimedSessionIds.add(rawTargetSessionId);
    }
    const targetSessionId = isLiveTargetSession(rawTargetSessionId)
      ? rawTargetSessionId
      : undefined;

    if (hiddenSet.has(autoKey)) continue;

    const matchedProject = findProjectByPath(cron.workspacePath);
    const rawProject = projects.find(
      (p) => cron.workspacePath && workspacePathsEqual(p.path, cron.workspacePath),
    );
    if (rawProject?.internal) continue;

    let status: ProjectItemStatus;
    let progressPercent: number;
    let blockerNote: string | undefined;

    if (cron.status === 'running') {
      status = 'in_progress';
      progressPercent = 55;
    } else {
      const doneAt = cron.updatedAt ?? cron.lastExecutedAt ?? cron.createdAt;
      if (!isWithinRecentWindow(doneAt, nowMs, recentCompletedWindowDays)) {
        continue;
      }
      status = 'done';
      progressPercent = 100;
    }

    const liveSessionAct = targetSessionId ? sessionActivity.get(targetSessionId) : undefined;
    if (liveSessionAct === 'waiting_for_user' && status !== 'done') {
      status = 'waiting_user';
      blockerNote = blockerNote ?? t('projectManagement.cronWait');
    } else if (liveSessionAct === 'error' && status !== 'done') {
      // Legacy cron tasks are background periodic automations: surface error context
      // without falsely elevating them into waiting_user.
      blockerNote = cron.lastError?.trim() || t('projectManagement.cronError');
    }

    const rawStart = toLocalDateOrFallback(cron.lastExecutedAt ?? cron.createdAt, todayIso);
    const startDate = status === 'done' ? rawStart : clampActiveStartDate(rawStart, todayIso);
    const rawDue =
      cron.endConditions?.deadline
      ?? cron.nextExecutionAt
      ?? (status === 'done' ? toLocalDateOrFallback(cron.updatedAt ?? cron.lastExecutedAt, todayIso) : todayIso);
    const dueDate = ensureDueAfterStart(startDate, toLocalDateOrFallback(rawDue, todayIso));

    const derived: ProjectItem = {
      id: autoKey,
      autoKey,
      source: 'auto-cron',
      isBackgroundAutomation: true,
      title: cron.name?.trim() || cron.prompt?.trim().slice(0, 60) || t('projectManagement.untitledCron'),
      ...(matchedProject?.agentId ? { teamAgentId: matchedProject.agentId } : {}),
      teamId: matchedProject?.id,
      teamName: matchedProject ? projectTeamName(matchedProject, agents) : t('projectManagement.cron'),
      ...(matchedProject?.path
        ? { workspacePath: matchedProject.path }
        : cron.workspacePath
          ? { workspacePath: cron.workspacePath }
          : {}),
      ...(targetSessionId ? { targetSessionId } : {}),
      status,
      ...(blockerNote ? { blockerNote } : {}),
      startDate,
      dueDate,
      reminderEnabled: false,
      remindAfterHours: 2,
      snoozedUntil: null,
      lastNotifiedAt: null,
      progressPercent,
      updates: [],
      createdAt: toIsoTimestamp(cron.createdAt, nowDate.toISOString()),
      updatedAt: toIsoTimestamp(
        cron.updatedAt ?? cron.lastExecutedAt ?? cron.createdAt,
        nowDate.toISOString(),
      ),
    };

    autoItems.push(applyAutoOverride(derived, autoOverrides[autoKey]));
  }

  // 2. Active / Recent Team Sessions -> auto-session
  const sessionVisibilityPolicy = {
    showAutomationSessions: false,
    archivedEmployeeSessionIds,
  };

  for (const session of sessions) {
    if (claimedSessionIds.has(session.id)) continue;
    if (session.materializationState === 'prepared') continue;
    if (!isSessionVisible(session, sessionVisibilityPolicy)) continue;

    const matchedProject = findProjectByPath(session.agentDir);
    if (!matchedProject) continue;
    if (!isSessionOwnedByTeam(session, matchedProject, ownershipContext)) continue;

    const autoKey = `session:${session.id}`;
    if (hiddenSet.has(autoKey)) continue;

    const activity = sessionActivity.get(session.id);
    const isRecent = isWithinRecentWindow(session.lastActiveAt, nowMs, recentCompletedWindowDays);
    const isEmployeeActive = activeEmployeeSessionIds.has(session.id);

    let status: ProjectItemStatus;
    let progressPercent: number;
    let blockerNote: string | undefined;

    if (activity === 'running') {
      status = 'in_progress';
      progressPercent = 55;
    } else if (activity === 'waiting_for_user') {
      status = 'waiting_user';
      progressPercent = 80;
      blockerNote = t('projectManagement.sessionWait');
    } else if (activity === 'error') {
      status = 'waiting_user';
      progressPercent = 70;
      blockerNote = t('projectManagement.sessionError');
    } else if (activity === 'completed' && isRecent) {
      status = 'done';
      progressPercent = 100;
    } else if (isRecent && isEmployeeActive) {
      // Recently active team member session (idle): surface as done so the Gantt chart reflects recent work.
      status = 'done';
      progressPercent = 100;
    } else {
      continue;
    }

    const emp = session.employeeId ? employeeById.get(session.employeeId) : undefined;
    const rawTitle =
      session.title?.trim()
      || session.lastMessagePreview?.trim()
      || emp?.name
      || t('projectManagement.unnamedChat');

    const rawStart = toLocalDateOrFallback(session.createdAt ?? session.lastActiveAt, todayIso);
    const startDate = status === 'done'
      ? toLocalDateOrFallback(session.lastActiveAt ?? session.createdAt, todayIso)
      : clampActiveStartDate(rawStart, todayIso);
    const dueDate = ensureDueAfterStart(
      startDate,
      status === 'done'
        ? toLocalDateOrFallback(session.lastActiveAt, todayIso)
        : todayIso,
    );

    const derived: ProjectItem = {
      id: autoKey,
      autoKey,
      source: 'auto-session',
      title: rawTitle,
      ...(matchedProject.agentId ? { teamAgentId: matchedProject.agentId } : {}),
      teamId: matchedProject.id,
      teamName: projectTeamName(matchedProject, agents),
      workspacePath: matchedProject.path,
      targetSessionId: session.id,
      status,
      ...(blockerNote ? { blockerNote } : {}),
      startDate,
      dueDate,
      reminderEnabled: false,
      remindAfterHours: 2,
      snoozedUntil: null,
      lastNotifiedAt: null,
      progressPercent,
      updates: [],
      createdAt: session.createdAt || session.lastActiveAt || nowDate.toISOString(),
      updatedAt: session.lastActiveAt || session.createdAt || nowDate.toISOString(),
    };

    autoItems.push(applyAutoOverride(derived, autoOverrides[autoKey]));
  }

  // 3. Merge manual items + auto items, deduplicating by autoKey.
  const manualAutoKeys = new Set<string>();
  const normalizedManual = manualItems.map((item) => {
    if (item.autoKey) manualAutoKeys.add(item.autoKey);
    const project = findItemProject(item, visibleProjects);
    const hasDeadManualTarget = Boolean(
      sessions.length > 0
      && item.targetSessionId?.trim()
      && !isLiveTargetSession(item.targetSessionId.trim()),
    );
    const normalized: ProjectItem = {
      ...item,
      ...(project ? { teamId: project.id, teamName: projectTeamName(project, agents) } : {}),
      source: item.source ?? ('manual' as const),
    };
    if (hasDeadManualTarget) {
      delete normalized.targetSessionId;
    }
    return normalized;
  });

  const merged = [
    ...normalizedManual,
    ...autoItems.filter((item) => !item.autoKey || !manualAutoKeys.has(item.autoKey)),
  ];

  // 4. Deterministic priority sort: waiting_user/overdue -> due_soon -> in_progress -> paused -> done, then updatedAt desc.
  merged.sort((a, b) => {
    const weightA =
      a.status !== 'done' && isProjectItemOverdue(a, nowDate)
        ? 0
        : STATUS_SORT_WEIGHT[a.status];
    const weightB =
      b.status !== 'done' && isProjectItemOverdue(b, nowDate)
        ? 0
        : STATUS_SORT_WEIGHT[b.status];
    if (weightA !== weightB) return weightA - weightB;
    return Date.parse(b.updatedAt || '') - Date.parse(a.updatedAt || '');
  });

  return merged;
}
