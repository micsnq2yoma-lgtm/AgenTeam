/**
 * Sidecar-backed persistence store for Project Management (`~/.agenteam/project-management.json`).
 *
 * Uses cross-process `withFileLock` + `tmp` + `renameSync` atomic write so
 * concurrent UI mutations and external AI/CLI writes never corrupt or lose data.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { randomUUID } from 'crypto';

import {
  diffCalendarDays,
  formatLocalDateIso,
  isValidAutoKey,
  isValidCalendarDate,
  PROJECT_ITEM_LIMITS,
  PROJECT_ITEM_STATUSES,
  type CreateProjectItemInput,
  type ProjectAutoOverride,
  type ProjectItem,
  type ProjectItemStatus,
  type ProjectItemUpdate,
  type ProjectManagementDocument,
  type UpdateProjectItemInput,
} from '../../shared/types/projectManagement';
import { stripBom } from '../../shared/utils';
import { withFileLock } from '../utils/file-lock';
import { resolveAgenteamDataDir } from '../utils/data-root';

const PROJECT_MANAGEMENT_FILENAME = 'project-management.json';
const VALID_STATUS_SET = new Set<string>(PROJECT_ITEM_STATUSES);

export function resolveProjectManagementFilePath(overridePath?: string): string {
  if (overridePath) return resolve(overridePath);
  return join(resolveAgenteamDataDir(), PROJECT_MANAGEMENT_FILENAME);
}

function emptyDocument(): ProjectManagementDocument {
  return {
    version: 2,
    updatedAt: new Date().toISOString(),
    items: [],
    autoOverrides: {},
    hiddenAutoKeys: [],
  };
}

function normalizeAutoOverride(raw: unknown): ProjectAutoOverride | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const out: ProjectAutoOverride = {};
  if (typeof obj.status === 'string' && VALID_STATUS_SET.has(obj.status)) {
    out.status = obj.status as ProjectItemStatus;
  }
  if (typeof obj.reminderEnabled === 'boolean') {
    out.reminderEnabled = obj.reminderEnabled;
  }
  if (obj.remindAfterHours !== undefined) {
    out.remindAfterHours = clampRemindAfterHours(obj.remindAfterHours, 2);
  }
  if (obj.snoozedUntil === null) {
    out.snoozedUntil = null;
  } else if (typeof obj.snoozedUntil === 'string') {
    const normalized = normalizeIsoTimestamp(obj.snoozedUntil);
    if (normalized) out.snoozedUntil = normalized;
  }
  if (obj.lastNotifiedAt === null) {
    out.lastNotifiedAt = null;
  } else if (typeof obj.lastNotifiedAt === 'string') {
    const normalized = normalizeIsoTimestamp(obj.lastNotifiedAt);
    if (normalized) out.lastNotifiedAt = normalized;
  }
  if (obj.progressPercent !== undefined) {
    out.progressPercent = clampProgress(obj.progressPercent, 0);
  }
  if (obj.blockerNote === null) {
    out.blockerNote = null;
  } else if (typeof obj.blockerNote === 'string') {
    out.blockerNote = trimBounded(obj.blockerNote, PROJECT_ITEM_LIMITS.maxBlockerLen) || null;
  }
  if (isValidCalendarDate(obj.dueDate)) {
    out.dueDate = obj.dueDate.trim();
  }
  if (typeof obj.title === 'string') {
    const title = trimBounded(obj.title, PROJECT_ITEM_LIMITS.maxTitleLen);
    if (title) out.title = title;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function normalizeAutoOverrides(raw: unknown): Record<string, ProjectAutoOverride> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, ProjectAutoOverride> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= PROJECT_ITEM_LIMITS.maxAutoOverrides) break;
    if (!isValidAutoKey(key)) continue;
    const normalized = normalizeAutoOverride(value);
    if (!normalized) continue;
    result[key.trim()] = normalized;
    count += 1;
  }
  return result;
}

function normalizeHiddenAutoKeys(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const entry of raw) {
    if (keys.length >= PROJECT_ITEM_LIMITS.maxHiddenAutoKeys) break;
    if (!isValidAutoKey(entry)) continue;
    const trimmed = entry.trim();
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    keys.push(trimmed);
  }
  return keys;
}

function clampProgress(value: unknown, fallback = 0): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function normalizeStatus(value: unknown, fallback: ProjectItemStatus = 'in_progress'): ProjectItemStatus {
  if (typeof value === 'string' && VALID_STATUS_SET.has(value)) {
    return value as ProjectItemStatus;
  }
  return fallback;
}

function clampRemindAfterHours(value: unknown, fallback = 2): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(
    PROJECT_ITEM_LIMITS.minRemindAfterHours,
    Math.min(PROJECT_ITEM_LIMITS.maxRemindAfterHours, num),
  );
}

function trimBounded(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return Array.from(trimmed).slice(0, maxLen).join('');
}

function normalizeIsoTimestamp(value: unknown, options?: { rejectFutureMs?: number }): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return null;
  if (options?.rejectFutureMs !== undefined && parsed > Date.now() + options.rejectFutureMs) {
    return null;
  }
  return new Date(parsed).toISOString();
}

function normalizeUpdates(raw: unknown): ProjectItemUpdate[] {
  if (!Array.isArray(raw)) return [];
  const updates: ProjectItemUpdate[] = [];
  for (const entry of raw) {
    if (updates.length >= PROJECT_ITEM_LIMITS.maxUpdatesCount) break;
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const text = trimBounded(obj.text, PROJECT_ITEM_LIMITS.maxUpdateTextLen);
    if (!text) continue;
    updates.push({
      id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim().slice(0, 64) : randomUUID(),
      text,
      createdAt: normalizeIsoTimestamp(obj.createdAt) ?? new Date().toISOString(),
      ...(typeof obj.author === 'string' && obj.author.trim()
        ? { author: trimBounded(obj.author, 40) }
        : {}),
    });
  }
  return updates;
}

function normalizeItem(raw: unknown): ProjectItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim().slice(0, 64) : '';
  const title = trimBounded(obj.title, PROJECT_ITEM_LIMITS.maxTitleLen);
  if (!id || !title) return null;

  const today = formatLocalDateIso();
  const startDate = isValidCalendarDate(obj.startDate) ? obj.startDate.trim() : today;
  const rawDueDate = isValidCalendarDate(obj.dueDate) ? obj.dueDate.trim() : startDate;
  const dueDate = diffCalendarDays(rawDueDate, startDate) < 0 ? startDate : rawDueDate;
  const status = normalizeStatus(obj.status, 'in_progress');
  const nowIso = new Date().toISOString();
  const remindAfterHours = clampRemindAfterHours(obj.remindAfterHours, 2);
  const blockerNote = trimBounded(obj.blockerNote, PROJECT_ITEM_LIMITS.maxBlockerLen);
  const teamId = trimBounded(obj.teamId, 128) || trimBounded(obj.projectId, 128);
  const teamAgentId = trimBounded(obj.teamAgentId, 128) || trimBounded(obj.agentId, 128);
  const artifactPath = trimBounded(obj.artifactPath, PROJECT_ITEM_LIMITS.maxArtifactPathLen);

  return {
    id,
    title,
    ...(teamId ? { teamId } : {}),
    ...(teamAgentId ? { teamAgentId } : {}),
    teamName: trimBounded(obj.teamName, PROJECT_ITEM_LIMITS.maxTeamNameLen) || '未分配团队',
    ...(typeof obj.workspacePath === 'string' && obj.workspacePath.trim()
      ? { workspacePath: trimBounded(obj.workspacePath, PROJECT_ITEM_LIMITS.maxArtifactPathLen) }
      : {}),
    ...(typeof obj.targetSessionId === 'string' && obj.targetSessionId.trim()
      ? { targetSessionId: obj.targetSessionId.trim().slice(0, 128) }
      : {}),
    status,
    ...(blockerNote ? { blockerNote } : {}),
    startDate,
    dueDate,
    reminderEnabled: typeof obj.reminderEnabled === 'boolean' ? obj.reminderEnabled : true,
    remindAfterHours,
    snoozedUntil: normalizeIsoTimestamp(obj.snoozedUntil),
    lastNotifiedAt: normalizeIsoTimestamp(obj.lastNotifiedAt),
    ...(artifactPath ? { artifactPath } : {}),
    progressPercent: clampProgress(obj.progressPercent, status === 'done' ? 100 : 0),
    updates: normalizeUpdates(obj.updates),
    createdAt: normalizeIsoTimestamp(obj.createdAt) ?? nowIso,
    updatedAt: normalizeIsoTimestamp(obj.updatedAt) ?? nowIso,
  };
}

/**
 * Windows atomic rename with brief retry for transient Defender / sync-client
 * EPERM / EACCES / EBUSY locks (mirrors employee-store.ts).
 */
function renameWithWindowsRetry(src: string, dest: string): void {
  const maxAttempts = process.platform === 'win32' ? 5 : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      renameSync(src, dest);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const retryable = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
      if (!retryable || attempt === maxAttempts - 1) {
        throw error;
      }
      // Short bounded synchronous backoff (15ms, 30ms, 45ms, 60ms) inside file lock.
      const waitUntil = Date.now() + 15 * (attempt + 1);
      while (Date.now() < waitUntil) {
        // spin briefly
      }
    }
  }
}

function backupCorruptStoreFile(filePath: string): void {
  if (!existsSync(filePath)) return;
  const backupPath = `${filePath}.corrupt-${Date.now()}-${randomUUID().slice(0, 6)}`;
  try {
    renameWithWindowsRetry(filePath, backupPath);
    console.warn(`[project-management] Backed up corrupt store file to ${backupPath}`);
  } catch (backupErr) {
    console.warn('[project-management] Failed to back up corrupt store file:', backupErr);
  }
}

function readDocumentUnlocked(
  filePath: string,
  options?: { backupOnCorrupt?: boolean },
): ProjectManagementDocument {
  if (!existsSync(filePath)) {
    return emptyDocument();
  }
  try {
    const raw = stripBom(readFileSync(filePath, 'utf8')).trim();
    if (!raw) return emptyDocument();
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
    const items: ProjectItem[] = [];
    for (const entry of rawItems) {
      const normalized = normalizeItem(entry);
      if (normalized) items.push(normalized);
    }
    return {
      version: 2,
      updatedAt: normalizeIsoTimestamp(parsed.updatedAt) ?? new Date().toISOString(),
      items,
      autoOverrides: normalizeAutoOverrides(parsed.autoOverrides),
      hiddenAutoKeys: normalizeHiddenAutoKeys(parsed.hiddenAutoKeys),
    };
  } catch (error) {
    console.warn('[project-management] Failed to parse store file, falling back to empty:', error);
    if (options?.backupOnCorrupt) {
      backupCorruptStoreFile(filePath);
    }
    return emptyDocument();
  }
}

function writeDocumentAtomicUnlocked(filePath: string, doc: ProjectManagementDocument): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
  const payload = `${JSON.stringify(doc, null, 2)}\n`;
  try {
    writeFileSync(tmpPath, payload, 'utf8');
    renameWithWindowsRetry(tmpPath, filePath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failure
    }
    throw error;
  }
}

async function mutateDocument<T>(
  filePath: string,
  mutator: (doc: ProjectManagementDocument) => T,
): Promise<T> {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return await withFileLock({ lockPath: `${filePath}.lock` }, async () => {
    const doc = readDocumentUnlocked(filePath, { backupOnCorrupt: true });
    const result = mutator(doc);
    doc.updatedAt = new Date().toISOString();
    writeDocumentAtomicUnlocked(filePath, doc);
    return result;
  });
}

export async function listProjectItems(overridePath?: string): Promise<ProjectManagementDocument> {
  const filePath = resolveProjectManagementFilePath(overridePath);
  return readDocumentUnlocked(filePath);
}

export async function createProjectItem(
  input: CreateProjectItemInput,
  overridePath?: string,
): Promise<ProjectItem> {
  const title = trimBounded(input.title, PROJECT_ITEM_LIMITS.maxTitleLen);
  if (!title) {
    throw new Error('Project item title is required');
  }
  const teamName = trimBounded(input.teamName, PROJECT_ITEM_LIMITS.maxTeamNameLen) || '未分配团队';
  const today = formatLocalDateIso();
  const startDate =
    input.startDate === undefined || input.startDate === ''
      ? today
      : isValidCalendarDate(input.startDate)
        ? input.startDate.trim()
        : (() => {
            throw new Error(`Invalid startDate: ${String(input.startDate)}`);
          })();
  const dueDate =
    input.dueDate === undefined || input.dueDate === ''
      ? startDate
      : isValidCalendarDate(input.dueDate)
        ? input.dueDate.trim()
        : (() => {
            throw new Error(`Invalid dueDate: ${String(input.dueDate)}`);
          })();
  if (diffCalendarDays(dueDate, startDate) < 0) {
    throw new Error('dueDate must not be earlier than startDate');
  }
  const status = normalizeStatus(input.status, 'in_progress');
  const nowIso = new Date().toISOString();
  const initialUpdates: ProjectItemUpdate[] = [];
  const initialUpdateText = trimBounded(input.initialUpdateText, PROJECT_ITEM_LIMITS.maxUpdateTextLen);
  if (initialUpdateText) {
    initialUpdates.push({
      id: randomUUID(),
      text: initialUpdateText,
      createdAt: nowIso,
      author: '用户',
    });
  }

  const blockerNote = trimBounded(input.blockerNote, PROJECT_ITEM_LIMITS.maxBlockerLen);
  const artifactPath = trimBounded(input.artifactPath, PROJECT_ITEM_LIMITS.maxArtifactPathLen);
  const workspacePath = trimBounded(input.workspacePath, PROJECT_ITEM_LIMITS.maxArtifactPathLen);

  const item: ProjectItem = {
    id: `pm-${randomUUID().slice(0, 10)}`,
    title,
    ...(typeof input.teamId === 'string' && input.teamId.trim()
      ? { teamId: trimBounded(input.teamId, 128) }
      : {}),
    ...(typeof input.teamAgentId === 'string' && input.teamAgentId.trim()
      ? { teamAgentId: input.teamAgentId.trim().slice(0, 128) }
      : {}),
    teamName,
    ...(workspacePath ? { workspacePath } : {}),
    ...(typeof input.targetSessionId === 'string' && input.targetSessionId.trim()
      ? { targetSessionId: input.targetSessionId.trim().slice(0, 128) }
      : {}),
    status,
    ...(blockerNote ? { blockerNote } : {}),
    startDate,
    dueDate,
    reminderEnabled: typeof input.reminderEnabled === 'boolean' ? input.reminderEnabled : true,
    remindAfterHours: clampRemindAfterHours(input.remindAfterHours, 2),
    snoozedUntil: null,
    lastNotifiedAt: null,
    ...(artifactPath ? { artifactPath } : {}),
    progressPercent: clampProgress(input.progressPercent, status === 'done' ? 100 : 0),
    updates: initialUpdates,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const filePath = resolveProjectManagementFilePath(overridePath);
  return await mutateDocument(filePath, (doc) => {
    doc.items.unshift(item);
    return item;
  });
}

export async function updateProjectItem(
  id: string,
  patch: UpdateProjectItemInput,
  overridePath?: string,
  options?: { preserveUpdatedAt?: boolean },
): Promise<ProjectItem> {
  if (!patch || typeof patch !== 'object') {
    throw new Error('Invalid update patch');
  }
  const filePath = resolveProjectManagementFilePath(overridePath);
  return await mutateDocument(filePath, (doc) => {
    const idx = doc.items.findIndex((entry) => entry.id === id);
    if (idx === -1) {
      throw new Error(`Project item not found: ${id}`);
    }
    const prev = doc.items[idx];
    const nextStatus = patch.status !== undefined ? normalizeStatus(patch.status, prev.status) : prev.status;
    const nowIso = new Date().toISOString();

    let nextStartDate = prev.startDate;
    if (patch.startDate !== undefined) {
      if (!isValidCalendarDate(patch.startDate)) {
        throw new Error(`Invalid startDate: ${String(patch.startDate)}`);
      }
      nextStartDate = patch.startDate.trim();
    }

    let nextDueDate = prev.dueDate;
    if (patch.dueDate !== undefined) {
      if (!isValidCalendarDate(patch.dueDate)) {
        throw new Error(`Invalid dueDate: ${String(patch.dueDate)}`);
      }
      nextDueDate = patch.dueDate.trim();
    }

    if (diffCalendarDays(nextDueDate, nextStartDate) < 0) {
      throw new Error('dueDate must not be earlier than startDate');
    }

    let nextSnoozedUntil = prev.snoozedUntil ?? null;
    if (patch.snoozedUntil !== undefined) {
      if (patch.snoozedUntil === null) {
        nextSnoozedUntil = null;
      } else {
        const normalized = normalizeIsoTimestamp(patch.snoozedUntil);
        if (!normalized) throw new Error('Invalid snoozedUntil timestamp');
        nextSnoozedUntil = normalized;
      }
    }

    let nextLastNotifiedAt = prev.lastNotifiedAt ?? null;
    if (patch.lastNotifiedAt !== undefined) {
      if (patch.lastNotifiedAt === null) {
        nextLastNotifiedAt = null;
      } else {
        const normalized = normalizeIsoTimestamp(patch.lastNotifiedAt, {
          rejectFutureMs: 5 * 60 * 1000,
        });
        if (!normalized) throw new Error('Invalid lastNotifiedAt timestamp');
        nextLastNotifiedAt = normalized;
      }
    }

    const nextUpdates = [...prev.updates];
    const appendText = trimBounded(patch.appendUpdate?.text, PROJECT_ITEM_LIMITS.maxUpdateTextLen);
    if (appendText) {
      nextUpdates.unshift({
        id: randomUUID(),
        text: appendText,
        createdAt: nowIso,
        ...(typeof patch.appendUpdate?.author === 'string' && patch.appendUpdate.author.trim()
          ? { author: trimBounded(patch.appendUpdate.author, 40) }
          : {}),
      });
      if (nextUpdates.length > PROJECT_ITEM_LIMITS.maxUpdatesCount) {
        nextUpdates.length = PROJECT_ITEM_LIMITS.maxUpdatesCount;
      }
    }

    const nextTitle =
      patch.title !== undefined
        ? trimBounded(patch.title, PROJECT_ITEM_LIMITS.maxTitleLen) || prev.title
        : prev.title;
    const nextTeamName =
      patch.teamName !== undefined
        ? trimBounded(patch.teamName, PROJECT_ITEM_LIMITS.maxTeamNameLen) || prev.teamName
        : prev.teamName;

    const updated: ProjectItem = {
      ...prev,
      title: nextTitle,
      teamName: nextTeamName,
      status: nextStatus,
      startDate: nextStartDate,
      dueDate: nextDueDate,
      ...(typeof patch.reminderEnabled === 'boolean' ? { reminderEnabled: patch.reminderEnabled } : {}),
      ...(patch.remindAfterHours !== undefined
        ? { remindAfterHours: clampRemindAfterHours(patch.remindAfterHours, prev.remindAfterHours) }
        : {}),
      snoozedUntil: nextSnoozedUntil,
      lastNotifiedAt: nextLastNotifiedAt,
      progressPercent:
        patch.progressPercent !== undefined
          ? clampProgress(patch.progressPercent, prev.progressPercent)
          : nextStatus === 'done'
            ? 100
            : prev.status === 'done'
              ? 50
              : prev.progressPercent,
      updates: nextUpdates,
      updatedAt: options?.preserveUpdatedAt ? prev.updatedAt : nowIso,
    };

    if (patch.teamId === null) delete updated.teamId;
    else if (typeof patch.teamId === 'string' && patch.teamId.trim()) {
      updated.teamId = trimBounded(patch.teamId, 128);
    } else if (patch.teamAgentId !== undefined && patch.teamAgentId !== prev.teamAgentId) {
      // Older clients can reassign the agent without sending a project ID.
      delete updated.teamId;
    }

    if (patch.teamAgentId === null) delete updated.teamAgentId;
    else if (typeof patch.teamAgentId === 'string' && patch.teamAgentId.trim()) {
      updated.teamAgentId = patch.teamAgentId.trim().slice(0, 128);
    }

    if (patch.workspacePath === null) delete updated.workspacePath;
    else if (typeof patch.workspacePath === 'string' && patch.workspacePath.trim()) {
      updated.workspacePath = trimBounded(patch.workspacePath, PROJECT_ITEM_LIMITS.maxArtifactPathLen);
    }

    if (patch.targetSessionId === null) delete updated.targetSessionId;
    else if (typeof patch.targetSessionId === 'string' && patch.targetSessionId.trim()) {
      updated.targetSessionId = patch.targetSessionId.trim().slice(0, 128);
    }

    if (patch.blockerNote === null) delete updated.blockerNote;
    else if (typeof patch.blockerNote === 'string') {
      const bounded = trimBounded(patch.blockerNote, PROJECT_ITEM_LIMITS.maxBlockerLen);
      if (bounded) updated.blockerNote = bounded;
      else delete updated.blockerNote;
    }

    if (patch.artifactPath === null) delete updated.artifactPath;
    else if (typeof patch.artifactPath === 'string') {
      const bounded = trimBounded(patch.artifactPath, PROJECT_ITEM_LIMITS.maxArtifactPathLen);
      if (bounded) updated.artifactPath = bounded;
      else delete updated.artifactPath;
    }

    doc.items[idx] = updated;
    return updated;
  });
}

export async function deleteProjectItem(id: string, overridePath?: string): Promise<{ deleted: boolean; id: string }> {
  const filePath = resolveProjectManagementFilePath(overridePath);
  return await mutateDocument(filePath, (doc) => {
    const before = doc.items.length;
    doc.items = doc.items.filter((entry) => entry.id !== id);
    return { deleted: doc.items.length < before, id };
  });
}

const ALLOWED_AUTO_OVERRIDE_KEYS = new Set<string>([
  'status',
  'reminderEnabled',
  'remindAfterHours',
  'snoozedUntil',
  'lastNotifiedAt',
  'progressPercent',
  'blockerNote',
  'dueDate',
  'title',
]);

export async function setAutoProjectItemOverride(
  autoKey: string,
  patch: ProjectAutoOverride,
  overridePath?: string,
): Promise<ProjectAutoOverride> {
  if (!isValidAutoKey(autoKey)) {
    throw new Error(`Invalid autoKey: ${String(autoKey)}`);
  }
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Invalid auto override patch');
  }
  const patchRecord = patch as Record<string, unknown>;
  const patchKeys = Object.keys(patchRecord);
  if (patchKeys.length === 0) {
    throw new Error('Auto override patch must not be empty');
  }
  for (const field of patchKeys) {
    if (!ALLOWED_AUTO_OVERRIDE_KEYS.has(field)) {
      throw new Error(`Unknown auto override field: ${field}`);
    }
  }
  const key = autoKey.trim();
  const filePath = resolveProjectManagementFilePath(overridePath);
  return await mutateDocument(filePath, (doc) => {
    doc.version = 2;
    const overrides = doc.autoOverrides ?? {};
    const prev = overrides[key] ?? {};
    const next: ProjectAutoOverride = { ...prev };

    if (patch.status !== undefined) {
      if (typeof patch.status !== 'string' || !VALID_STATUS_SET.has(patch.status)) {
        throw new Error(`Invalid status: ${String(patch.status)}`);
      }
      next.status = patch.status as ProjectItemStatus;
    }
    if (patch.reminderEnabled !== undefined) {
      if (typeof patch.reminderEnabled !== 'boolean') {
        throw new Error('Invalid reminderEnabled value');
      }
      next.reminderEnabled = patch.reminderEnabled;
    }
    if (patch.remindAfterHours !== undefined) {
      if (typeof patch.remindAfterHours !== 'number' || !Number.isFinite(patch.remindAfterHours)) {
        throw new Error('Invalid remindAfterHours value');
      }
      next.remindAfterHours = clampRemindAfterHours(
        patch.remindAfterHours,
        prev.remindAfterHours ?? 2,
      );
    }
    if (patch.snoozedUntil !== undefined) {
      if (patch.snoozedUntil === null) {
        next.snoozedUntil = null;
      } else {
        const normalized = normalizeIsoTimestamp(patch.snoozedUntil);
        if (!normalized) throw new Error('Invalid snoozedUntil timestamp');
        next.snoozedUntil = normalized;
      }
    }
    if (patch.lastNotifiedAt !== undefined) {
      if (patch.lastNotifiedAt === null) {
        next.lastNotifiedAt = null;
      } else {
        const normalized = normalizeIsoTimestamp(patch.lastNotifiedAt, {
          rejectFutureMs: 5 * 60 * 1000,
        });
        if (!normalized) throw new Error('Invalid lastNotifiedAt timestamp');
        next.lastNotifiedAt = normalized;
      }
    }
    if (patch.progressPercent !== undefined) {
      if (typeof patch.progressPercent !== 'number' || !Number.isFinite(patch.progressPercent)) {
        throw new Error('Invalid progressPercent value');
      }
      next.progressPercent = clampProgress(patch.progressPercent, prev.progressPercent ?? 0);
    }
    if (patch.blockerNote !== undefined) {
      if (patch.blockerNote !== null && typeof patch.blockerNote !== 'string') {
        throw new Error('Invalid blockerNote value');
      }
      next.blockerNote =
        patch.blockerNote === null
          ? null
          : trimBounded(patch.blockerNote, PROJECT_ITEM_LIMITS.maxBlockerLen) || null;
    }
    if (patch.dueDate !== undefined) {
      if (!isValidCalendarDate(patch.dueDate)) {
        throw new Error(`Invalid dueDate: ${String(patch.dueDate)}`);
      }
      next.dueDate = patch.dueDate.trim();
    }
    if (patch.title !== undefined) {
      if (typeof patch.title !== 'string') {
        throw new Error('Invalid title value');
      }
      const bounded = trimBounded(patch.title, PROJECT_ITEM_LIMITS.maxTitleLen);
      if (!bounded) {
        throw new Error('Invalid title value');
      }
      next.title = bounded;
    }

    if (!(key in overrides) && Object.keys(overrides).length >= PROJECT_ITEM_LIMITS.maxAutoOverrides) {
      const oldestKey = Object.keys(overrides)[0];
      if (oldestKey) delete overrides[oldestKey];
    }
    overrides[key] = next;
    doc.autoOverrides = overrides;
    return next;
  });
}

export async function setAutoProjectItemHidden(
  autoKey: string,
  hidden = true,
  overridePath?: string,
): Promise<{ autoKey: string; hidden: boolean; hiddenAutoKeys: string[] }> {
  if (!isValidAutoKey(autoKey)) {
    throw new Error(`Invalid autoKey: ${String(autoKey)}`);
  }
  const key = autoKey.trim();
  const filePath = resolveProjectManagementFilePath(overridePath);
  return await mutateDocument(filePath, (doc) => {
    doc.version = 2;
    const current = new Set(doc.hiddenAutoKeys ?? []);
    if (hidden) {
      current.add(key);
    } else {
      current.delete(key);
    }
    const list = Array.from(current).slice(-PROJECT_ITEM_LIMITS.maxHiddenAutoKeys);
    doc.hiddenAutoKeys = list;
    return { autoKey: key, hidden, hiddenAutoKeys: list };
  });
}

export async function acknowledgeProjectItem(
  id: string,
  nextStatus: 'in_progress' | 'done' = 'in_progress',
  overridePath?: string,
): Promise<ProjectItem | ProjectAutoOverride> {
  if (isValidAutoKey(id)) {
    return await setAutoProjectItemOverride(
      id,
      {
        status: nextStatus,
        blockerNote: null,
        snoozedUntil: null,
        ...(nextStatus === 'done' ? { progressPercent: 100 } : {}),
      },
      overridePath,
    );
  }
  return await updateProjectItem(
    id,
    {
      status: nextStatus,
      blockerNote: null,
      snoozedUntil: null,
      ...(nextStatus === 'done' ? { progressPercent: 100 } : {}),
      appendUpdate: {
        text: nextStatus === 'done' ? '已确认完成' : '已确认卡点，恢复推进中',
        author: '用户',
      },
    },
    overridePath,
  );
}

export async function snoozeProjectItemReminder(
  id: string,
  minutes = 30,
  overridePath?: string,
): Promise<ProjectItem | ProjectAutoOverride> {
  if (
    typeof minutes !== 'number'
    || !Number.isFinite(minutes)
    || minutes < PROJECT_ITEM_LIMITS.minSnoozeMinutes
    || minutes > PROJECT_ITEM_LIMITS.maxSnoozeMinutes
  ) {
    throw new Error(
      `Snooze minutes must be between ${PROJECT_ITEM_LIMITS.minSnoozeMinutes} and ${PROJECT_ITEM_LIMITS.maxSnoozeMinutes}`,
    );
  }
  const snoozedUntil = new Date(Date.now() + minutes * 60 * 1000).toISOString();
  if (isValidAutoKey(id)) {
    return await setAutoProjectItemOverride(id, { snoozedUntil }, overridePath);
  }
  return await updateProjectItem(
    id,
    {
      snoozedUntil,
      appendUpdate: {
        text: `已延后桌面提醒 ${Math.round(minutes)} 分钟`,
        author: '用户',
      },
    },
    overridePath,
    { preserveUpdatedAt: true },
  );
}

export async function markProjectItemNotified(
  id: string,
  notifiedAtIso?: string,
  overridePath?: string,
): Promise<ProjectItem | ProjectAutoOverride> {
  const resolved =
    notifiedAtIso !== undefined
      ? normalizeIsoTimestamp(notifiedAtIso, { rejectFutureMs: 5 * 60 * 1000 })
      : new Date().toISOString();
  if (!resolved) {
    throw new Error('Invalid notifiedAt timestamp');
  }
  if (isValidAutoKey(id)) {
    return await setAutoProjectItemOverride(id, { lastNotifiedAt: resolved }, overridePath);
  }
  return await updateProjectItem(
    id,
    {
      lastNotifiedAt: resolved,
    },
    overridePath,
    { preserveUpdatedAt: true },
  );
}

/** Admin API dispatcher for `/api/admin/project-management/*`. */
export async function routeProjectManagementAdmin(
  route: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  try {
    if (route === 'project-management/list') {
      const data = await listProjectItems();
      return { success: true, data };
    }
    if (route === 'project-management/create') {
      const item = await createProjectItem(payload as unknown as CreateProjectItemInput);
      return { success: true, data: item };
    }
    if (route === 'project-management/update') {
      const id = typeof payload.id === 'string' ? payload.id : '';
      const patch = (payload.patch && typeof payload.patch === 'object'
        ? payload.patch
        : payload) as UpdateProjectItemInput;
      if (!id) return { success: false, error: 'Missing project item id' };
      const item = await updateProjectItem(id, patch);
      return { success: true, data: item };
    }
    if (route === 'project-management/delete') {
      const id = typeof payload.id === 'string' ? payload.id : '';
      if (!id) return { success: false, error: 'Missing project item id' };
      const result = await deleteProjectItem(id);
      return { success: true, data: result };
    }
    if (route === 'project-management/acknowledge') {
      const id = typeof payload.id === 'string' ? payload.id : '';
      if (!id) return { success: false, error: 'Missing project item id' };
      const nextStatus = payload.nextStatus === 'done' ? 'done' : 'in_progress';
      const item = await acknowledgeProjectItem(id, nextStatus);
      return { success: true, data: item };
    }
    if (route === 'project-management/snooze') {
      const id = typeof payload.id === 'string' ? payload.id : '';
      if (!id) return { success: false, error: 'Missing project item id' };
      const minutes = typeof payload.minutes === 'number' ? payload.minutes : 30;
      const item = await snoozeProjectItemReminder(id, minutes);
      return { success: true, data: item };
    }
    if (route === 'project-management/mark-notified') {
      const id = typeof payload.id === 'string' ? payload.id : '';
      if (!id) return { success: false, error: 'Missing project item id' };
      const notifiedAt = typeof payload.notifiedAt === 'string' ? payload.notifiedAt : undefined;
      const item = await markProjectItemNotified(id, notifiedAt);
      return { success: true, data: item };
    }
    if (route === 'project-management/override-auto') {
      const autoKey = typeof payload.autoKey === 'string' ? payload.autoKey : '';
      if (!autoKey) return { success: false, error: 'Missing autoKey' };
      const patch = payload.patch as ProjectAutoOverride;
      const override = await setAutoProjectItemOverride(autoKey, patch);
      return { success: true, data: override };
    }
    if (route === 'project-management/hide-auto') {
      const autoKey = typeof payload.autoKey === 'string' ? payload.autoKey : '';
      if (!autoKey) return { success: false, error: 'Missing autoKey' };
      const hidden = typeof payload.hidden === 'boolean' ? payload.hidden : true;
      const result = await setAutoProjectItemHidden(autoKey, hidden);
      return { success: true, data: result };
    }
    return { success: false, error: `Unknown project-management route: ${route}` };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
