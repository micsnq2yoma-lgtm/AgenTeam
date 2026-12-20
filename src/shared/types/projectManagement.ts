/**
 * Shared types and pure domain helpers for Project Management
 * (Gantt / Kanban board + anti-forgetting reminder scheduling).
 */

export type ProjectItemStatus =
  | 'waiting_user'
  | 'in_progress'
  | 'due_soon'
  | 'paused'
  | 'done';

export const PROJECT_ITEM_STATUSES: readonly ProjectItemStatus[] = [
  'waiting_user',
  'in_progress',
  'due_soon',
  'paused',
  'done',
] as const;

export interface ProjectItemUpdate {
  id: string;
  text: string;
  createdAt: string;
  author?: string;
}

export type ProjectItemSource = 'manual' | 'auto-session' | 'auto-task' | 'auto-cron';

export interface ProjectAutoOverride {
  status?: ProjectItemStatus;
  reminderEnabled?: boolean;
  remindAfterHours?: number;
  snoozedUntil?: string | null;
  lastNotifiedAt?: string | null;
  progressPercent?: number;
  blockerNote?: string | null;
  dueDate?: string;
  title?: string;
}

export interface ProjectItem {
  id: string;
  title: string;
  source?: ProjectItemSource;
  /** Stable deterministic key for auto-synced items (e.g. `session:<id>`, `task:<id>`, `cron:<id>`). */
  autoKey?: string;
  /** True when derived from background scheduled/recurring/loop automation or completed auto history noise. */
  isBackgroundAutomation?: boolean;
  /** Stable project ID. Older snapshots may only have teamAgentId or workspacePath. */
  teamId?: string;
  teamAgentId?: string;
  teamName: string;
  workspacePath?: string;
  targetSessionId?: string;
  status: ProjectItemStatus;
  blockerNote?: string;
  /** Inclusive start date in YYYY-MM-DD format. */
  startDate: string;
  /** Target due date in YYYY-MM-DD format. */
  dueDate: string;
  reminderEnabled: boolean;
  /** Hours of inactivity / waiting before desktop reminder triggers. */
  remindAfterHours: number;
  /** ISO timestamp until which desktop reminders are snoozed. */
  snoozedUntil?: string | null;
  /** ISO timestamp of the last fired desktop reminder for deduplication. */
  lastNotifiedAt?: string | null;
  artifactPath?: string;
  progressPercent: number;
  updates: ProjectItemUpdate[];
  createdAt: string;
  updatedAt: string;
}

export interface ProjectManagementDocument {
  version: 1 | 2;
  updatedAt: string;
  items: ProjectItem[];
  autoOverrides?: Record<string, ProjectAutoOverride>;
  hiddenAutoKeys?: string[];
}

export interface CreateProjectItemInput {
  title: string;
  /** Stable project ID. Older snapshots may only have teamAgentId or workspacePath. */
  teamId?: string;
  teamAgentId?: string;
  teamName: string;
  workspacePath?: string;
  targetSessionId?: string;
  status?: ProjectItemStatus;
  blockerNote?: string;
  startDate: string;
  dueDate: string;
  reminderEnabled?: boolean;
  remindAfterHours?: number;
  artifactPath?: string;
  progressPercent?: number;
  initialUpdateText?: string;
}

export interface UpdateProjectItemInput {
  title?: string;
  teamId?: string | null;
  teamAgentId?: string | null;
  teamName?: string;
  workspacePath?: string | null;
  targetSessionId?: string | null;
  status?: ProjectItemStatus;
  blockerNote?: string | null;
  startDate?: string;
  dueDate?: string;
  reminderEnabled?: boolean;
  remindAfterHours?: number;
  snoozedUntil?: string | null;
  lastNotifiedAt?: string | null;
  artifactPath?: string | null;
  progressPercent?: number;
  appendUpdate?: { text: string; author?: string };
}

export const PROJECT_ITEM_LIMITS = {
  maxTitleLen: 200,
  maxTeamNameLen: 80,
  maxBlockerLen: 1000,
  maxUpdateTextLen: 500,
  maxArtifactPathLen: 500,
  maxUpdatesCount: 50,
  maxHiddenAutoKeys: 500,
  maxAutoOverrides: 500,
  maxAutoKeyLen: 160,
  minRemindAfterHours: 0.5,
  maxRemindAfterHours: 168,
  minSnoozeMinutes: 1,
  maxSnoozeMinutes: 1440,
} as const;

export const AUTO_KEY_PATTERN = /^(session|task|cron):[A-Za-z0-9._:-]{1,152}$/;

export function isValidAutoKey(key?: unknown): key is string {
  if (typeof key !== 'string') return false;
  const trimmed = key.trim();
  if (!trimmed || trimmed.length > PROJECT_ITEM_LIMITS.maxAutoKeyLen) return false;
  return AUTO_KEY_PATTERN.test(trimmed);
}

/** Validate that a value is a real calendar date string in YYYY-MM-DD format. */
export function isValidCalendarDate(dateStr?: unknown): dateStr is string {
  return typeof dateStr === 'string' && parseLocalDateMs(dateStr) !== null;
}

/** Format a local Date as YYYY-MM-DD. */
export function formatLocalDateIso(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Parse YYYY-MM-DD into a local midnight timestamp, or null if malformed. */
export function parseLocalDateMs(dateStr?: string | null): number | null {
  if (!dateStr) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const parsed = new Date(year, month, day);
  if (
    parsed.getFullYear() !== year
    || parsed.getMonth() !== month
    || parsed.getDate() !== day
  ) {
    return null;
  }
  return parsed.getTime();
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Difference in whole calendar days: target - base. */
export function diffCalendarDays(targetDate: string, baseDate: string): number {
  const targetMs = parseLocalDateMs(targetDate);
  const baseMs = parseLocalDateMs(baseDate);
  if (targetMs === null || baseMs === null) return 0;
  return Math.round((targetMs - baseMs) / DAY_MS);
}

/** Add `days` calendar days to a YYYY-MM-DD string. */
export function addCalendarDays(dateStr: string, days: number): string {
  const ms = parseLocalDateMs(dateStr);
  if (ms === null) return formatLocalDateIso();
  const next = new Date(ms + days * DAY_MS);
  return formatLocalDateIso(next);
}

/** True when a non-done item's dueDate is valid and strictly before today. */
export function isProjectItemOverdue(item: ProjectItem, now: Date = new Date()): boolean {
  if (item.status === 'done') return false;
  if (!isValidCalendarDate(item.dueDate)) return false;
  const today = formatLocalDateIso(now);
  return diffCalendarDays(item.dueDate, today) < 0;
}

/** True when a non-done item is due today or tomorrow (0..1 days left) or explicitly `due_soon`. */
export function isProjectItemDueSoon(item: ProjectItem, now: Date = new Date()): boolean {
  if (item.status === 'done') return false;
  if (item.status === 'due_soon') return true;
  if (!isValidCalendarDate(item.dueDate)) return false;
  const today = formatLocalDateIso(now);
  const delta = diffCalendarDays(item.dueDate, today);
  return delta >= 0 && delta <= 1;
}

/**
 * True when an item requires user attention (feeds the sidebar alert badge and
 * the "只看待我处理" quick filter):
 * - status is `waiting_user` or `due_soon`, OR
 * - item is overdue and not `done`.
 */
export function isProjectItemAlertable(item: ProjectItem, now: Date = new Date()): boolean {
  if (item.status === 'done') return false;
  return (
    item.status === 'waiting_user'
    || item.status === 'due_soon'
    || isProjectItemOverdue(item, now)
  );
}

export function countProjectManagementAlerts(items: readonly ProjectItem[], now: Date = new Date()): number {
  let count = 0;
  for (const item of items) {
    if (isProjectItemAlertable(item, now)) {
      count += 1;
    }
  }
  return count;
}

/**
 * True when an item is hidden from the Project Management default view:
 * - completed auto-synced chat-session history, OR
 * - background automation (recurring/scheduled/loop Task or legacy Cron)
 *   that is not explicitly waiting for the user.
 */
export function isProjectItemHiddenInDefaultView(item: ProjectItem): boolean {
  if (item.source === 'auto-session' && item.status === 'done') return true;
  if (item.isBackgroundAutomation && item.status !== 'waiting_user') return true;
  return false;
}

/** True when an item is an active core item visible in the default view (not hidden noise, not done). */
export function isProjectItemActiveCore(item: ProjectItem): boolean {
  return !isProjectItemHiddenInDefaultView(item) && item.status !== 'done';
}

export interface ProjectManagementDefaultViewPartition {
  visibleItems: ProjectItem[];
  hiddenAutomationCount: number;
}

/** Split aggregated items into the default-view visible list and the hidden background/bot noise count. */
export function partitionProjectManagementDefaultView(
  items: readonly ProjectItem[],
): ProjectManagementDefaultViewPartition {
  const visibleItems: ProjectItem[] = [];
  let hiddenAutomationCount = 0;
  for (const item of items) {
    if (isProjectItemHiddenInDefaultView(item)) {
      hiddenAutomationCount += 1;
    } else {
      visibleItems.push(item);
    }
  }
  return { visibleItems, hiddenAutomationCount };
}

/**
 * Count active core items shown in the default Project Management view (attention + in_progress).
 * Single source of truth for the GlobalSidebar "项目管理" badge so it matches the right panel
 * and never counts hidden background automation or completed items.
 */
export function countProjectManagementActiveCoreItems(items: readonly ProjectItem[]): number {
  let count = 0;
  for (const item of items) {
    if (isProjectItemActiveCore(item)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Determine whether an item should fire a Windows/OS desktop reminder right now.
 * Respects `reminderEnabled`, `snoozedUntil`, and `lastNotifiedAt` deduplication
 * using `remindAfterHours` (minimum 30-minute cooldown between repeat alerts).
 */
export function isProjectItemReminderDue(item: ProjectItem, nowMs: number = Date.now()): boolean {
  if (!item.reminderEnabled) return false;
  if (item.status === 'done' || item.status === 'paused') return false;

  const nowDate = new Date(nowMs);
  const needsAttention =
    item.status === 'waiting_user'
    || item.status === 'due_soon'
    || isProjectItemOverdue(item, nowDate)
    || isProjectItemDueSoon(item, nowDate);
  if (!needsAttention) return false;

  let snoozeMs: number | null = null;
  if (item.snoozedUntil) {
    const parsedSnooze = Date.parse(item.snoozedUntil);
    if (!Number.isNaN(parsedSnooze)) {
      if (nowMs < parsedSnooze) {
        return false;
      }
      snoozeMs = parsedSnooze;
    }
  }

  const lastMs = item.lastNotifiedAt ? Date.parse(item.lastNotifiedAt) : NaN;

  // If the user explicitly snoozed this item and the snooze window has now
  // elapsed without a subsequent notification, fire immediately without being
  // suppressed by the prior reminder cooldown or `waiting_user` initial wait.
  if (snoozeMs !== null && (Number.isNaN(lastMs) || lastMs < snoozeMs)) {
    return true;
  }

  const remindHours =
    Number.isFinite(item.remindAfterHours)
    && item.remindAfterHours >= PROJECT_ITEM_LIMITS.minRemindAfterHours
      ? Math.min(item.remindAfterHours, PROJECT_ITEM_LIMITS.maxRemindAfterHours)
      : 2;
  const cooldownMs = Math.max(30 * 60 * 1000, remindHours * 60 * 60 * 1000);

  if (!Number.isNaN(lastMs) && nowMs - lastMs < cooldownMs) {
    return false;
  }

  // Overdue or due-soon items trigger as soon as not snoozed / past cooldown;
  // waiting_user items trigger after waiting at least `remindAfterHours` since updatedAt
  // (or immediately if due_soon / overdue).
  if (item.status === 'waiting_user' && !isProjectItemOverdue(item, nowDate) && !isProjectItemDueSoon(item, nowDate)) {
    const updatedMs = Date.parse(item.updatedAt);
    if (!Number.isNaN(updatedMs) && nowMs - updatedMs < remindHours * 60 * 60 * 1000) {
      return false;
    }
  }

  return true;
}
