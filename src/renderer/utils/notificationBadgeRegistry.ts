export type NotificationBadgeTarget =
  | { type: 'session'; sessionId: string; workspacePath?: string }
  | {
      type: 'task-center';
      taskId?: string;
      /** Execution result the notification navigates to, when known. */
      sessionId?: string;
    };

export interface NotificationBadgeItem {
  id: string;
  source: string;
  createdAt: number;
  target: NotificationBadgeTarget;
}

export interface NotificationBadgeIncrementPayload {
  id?: unknown;
  source?: unknown;
  createdAt?: unknown;
  target?: unknown;
}

export interface NotificationBadgeVisibleSurface {
  view?: string | null;
  sessionId?: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeCreatedAt(value: unknown, fallbackCreatedAt: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallbackCreatedAt;
  return value;
}

function normalizeTarget(value: unknown): NotificationBadgeTarget | null {
  if (!isRecord(value)) return null;

  const type = cleanString(value.type);
  if (type === 'session') {
    const sessionId = cleanString(value.sessionId);
    if (!sessionId) return null;
    const workspacePath = cleanString(value.workspacePath);
    return workspacePath
      ? { type: 'session', sessionId, workspacePath }
      : { type: 'session', sessionId };
  }

  if (type === 'task-center') {
    const taskId = cleanString(value.taskId);
    const sessionId = cleanString(value.sessionId);
    return {
      type: 'task-center',
      ...(taskId ? { taskId } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
  }

  return null;
}

export function normalizeNotificationBadgeIncrementPayload(
  payload: unknown,
  fallbackId: string,
  fallbackCreatedAt: number,
): NotificationBadgeItem | null {
  const record = isRecord(payload) ? payload as NotificationBadgeIncrementPayload : {};
  const target = normalizeTarget(record.target);
  if (!target) return null;
  return {
    id: cleanString(record.id) ?? fallbackId,
    source: cleanString(record.source) ?? 'unknown',
    createdAt: normalizeCreatedAt(record.createdAt, fallbackCreatedAt),
    target,
  };
}

export function upsertNotificationBadgeItem(
  items: readonly NotificationBadgeItem[],
  item: NotificationBadgeItem,
): NotificationBadgeItem[] {
  const existingIndex = items.findIndex((current) => current.id === item.id);
  return existingIndex >= 0
    ? items.map((current, index) => index === existingIndex ? item : current)
    : [...items, item];
}

export function countNotificationBadgeItems(items: readonly NotificationBadgeItem[]): number {
  return items.length;
}

export function buildSessionNotificationBadgeCounts(
  items: readonly NotificationBadgeItem[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    // A Task notification that navigates to its result Session contributes to
    // that Session's unread count too.
    const sessionId = item.target.sessionId;
    if (!sessionId) continue;
    counts.set(sessionId, (counts.get(sessionId) ?? 0) + 1);
  }
  return counts;
}

function matchesAckTarget(item: NotificationBadgeItem, target: NotificationBadgeTarget): boolean {
  if (target.type === 'session') {
    if (item.target.type === 'session') {
      return item.target.sessionId === target.sessionId;
    }
    // A Task notification that navigates to this execution Session belongs to
    // the result the user just viewed, even though it is grouped under Task
    // Center. Without this, viewing the result leaves a "stray 1" behind.
    return item.target.type === 'task-center'
      && item.target.sessionId === target.sessionId;
  }

  if (target.type === 'task-center') {
    if (item.target.type !== 'task-center') return false;
    if (!target.taskId) return true;
    return item.target.taskId === target.taskId;
  }

  return false;
}

export function acknowledgeNotificationBadgeTarget(
  items: readonly NotificationBadgeItem[],
  target: NotificationBadgeTarget,
): NotificationBadgeItem[] {
  const next = items.filter((item) => !matchesAckTarget(item, target));
  return next.length === items.length ? items as NotificationBadgeItem[] : next;
}

export function isNotificationBadgeTargetVisible(
  target: NotificationBadgeTarget,
  surface: NotificationBadgeVisibleSurface | null | undefined,
): boolean {
  if (target.type === 'session') {
    return surface?.view === 'chat' && surface.sessionId === target.sessionId;
  }

  if (target.type === 'task-center') {
    if (surface?.view === 'taskcenter') return true;
    return Boolean(
      target.sessionId
      && surface?.view === 'chat'
      && surface.sessionId === target.sessionId,
    );
  }

  return false;
}

/** A Tab's boolean unread dot and a native badge event can describe the same
 * result. Count each Session once, while still counting multiple badge events
 * for that Session (for example two completed turns). */
export function countNotificationBadgeItemsWithTabs(
  items: readonly NotificationBadgeItem[],
  tabs: readonly { sessionId?: string | null; hasUnread?: boolean }[],
): number {
  const representedSessionIds = new Set<string>();
  for (const item of items) {
    if (item.target.type === 'session') representedSessionIds.add(item.target.sessionId);
    else if (item.target.sessionId) representedSessionIds.add(item.target.sessionId);
  }
  let count = items.length;
  for (const tab of tabs) {
    if (!tab.hasUnread) continue;
    const sessionId = tab.sessionId?.trim();
    if (sessionId && representedSessionIds.has(sessionId)) continue;
    count += 1;
  }
  return count;
}

/**
 * Ack watermarks suppress delayed or replayed increments for a surface the
 * user has already viewed. They key on event identity/target, never on the
 * notification body.
 */
export type NotificationBadgeAckWatermarks = ReadonlyMap<string, number>;

export function notificationBadgeTargetAckKeys(target: NotificationBadgeTarget): string[] {
  if (target.type === 'session') return [`session:${target.sessionId}`];
  if (target.taskId) return [`task-center:${target.taskId}`];
  return ['task-center:all'];
}

/** Identity keys for one event. Used when the event is already visible, so a
 * delayed replay cannot re-add it, without acknowledging unrelated Tasks. */
export function notificationBadgeItemIdentityKeys(item: NotificationBadgeItem): string[] {
  if (item.target.type === 'session') return [`session:${item.target.sessionId}`];
  return [
    ...(item.target.taskId ? [`task-center:${item.target.taskId}`] : []),
    ...(item.target.sessionId ? [`session:${item.target.sessionId}`] : []),
  ];
}

export function notificationBadgeItemAckKeys(item: NotificationBadgeItem): string[] {
  if (item.target.type === 'session') return [`session:${item.target.sessionId}`];
  return [...notificationBadgeItemIdentityKeys(item), 'task-center:all'];
}

export function isNotificationBadgeItemAcknowledged(
  item: NotificationBadgeItem,
  watermarks: NotificationBadgeAckWatermarks | null | undefined,
): boolean {
  if (!watermarks || watermarks.size === 0) return false;
  return notificationBadgeItemAckKeys(item).some((key) => {
    const acknowledgedAt = watermarks.get(key);
    return acknowledgedAt !== undefined && item.createdAt <= acknowledgedAt;
  });
}
