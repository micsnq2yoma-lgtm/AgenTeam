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
  formatLocalDateIso,
  PROJECT_ITEM_STATUSES,
  type CreateProjectItemInput,
  type ProjectItem,
  type ProjectItemStatus,
  type ProjectItemUpdate,
  type ProjectManagementDocument,
  type UpdateProjectItemInput,
} from '../../shared/types/projectManagement';
import { stripBom } from '../../shared/utils';
import { withFileLock } from '../utils/file-lock';
import { getHomeDirOrNull } from '../utils/platform';

const PROJECT_MANAGEMENT_FILENAME = 'project-management.json';
const VALID_STATUS_SET = new Set<string>(PROJECT_ITEM_STATUSES);

export function resolveProjectManagementFilePath(overridePath?: string): string {
  if (overridePath) return resolve(overridePath);
  const envHome = process.env.AGENTEAM_HOME?.trim();
  if (envHome) {
    return join(resolve(envHome), PROJECT_MANAGEMENT_FILENAME);
  }
  const home = getHomeDirOrNull();
  return join(home ? resolve(home, '.agenteam') : resolve('.agenteam'), PROJECT_MANAGEMENT_FILENAME);
}

function emptyDocument(): ProjectManagementDocument {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    items: [],
  };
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

function normalizeUpdates(raw: unknown): ProjectItemUpdate[] {
  if (!Array.isArray(raw)) return [];
  const updates: ProjectItemUpdate[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const text = typeof obj.text === 'string' ? obj.text.trim() : '';
    if (!text) continue;
    updates.push({
      id: typeof obj.id === 'string' && obj.id.trim() ? obj.id : randomUUID(),
      text,
      createdAt:
        typeof obj.createdAt === 'string' && obj.createdAt.trim()
          ? obj.createdAt
          : new Date().toISOString(),
      ...(typeof obj.author === 'string' && obj.author.trim() ? { author: obj.author.trim() } : {}),
    });
  }
  return updates;
}

function normalizeItem(raw: unknown): ProjectItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : '';
  const title = typeof obj.title === 'string' ? obj.title.trim() : '';
  if (!id || !title) return null;

  const today = formatLocalDateIso();
  const startDate =
    typeof obj.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(obj.startDate.trim())
      ? obj.startDate.trim()
      : today;
  const dueDate =
    typeof obj.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(obj.dueDate.trim())
      ? obj.dueDate.trim()
      : startDate;
  const status = normalizeStatus(obj.status, 'in_progress');
  const nowIso = new Date().toISOString();
  const remindAfterHours =
    typeof obj.remindAfterHours === 'number' && Number.isFinite(obj.remindAfterHours) && obj.remindAfterHours > 0
      ? obj.remindAfterHours
      : 2;

  return {
    id,
    title,
    ...(typeof obj.teamAgentId === 'string' && obj.teamAgentId.trim()
      ? { teamAgentId: obj.teamAgentId.trim() }
      : {}),
    teamName:
      typeof obj.teamName === 'string' && obj.teamName.trim()
        ? obj.teamName.trim()
        : '未分配团队',
    ...(typeof obj.workspacePath === 'string' && obj.workspacePath.trim()
      ? { workspacePath: obj.workspacePath.trim() }
      : {}),
    ...(typeof obj.targetSessionId === 'string' && obj.targetSessionId.trim()
      ? { targetSessionId: obj.targetSessionId.trim() }
      : {}),
    status,
    ...(typeof obj.blockerNote === 'string' && obj.blockerNote.trim()
      ? { blockerNote: obj.blockerNote.trim() }
      : {}),
    startDate,
    dueDate,
    reminderEnabled: typeof obj.reminderEnabled === 'boolean' ? obj.reminderEnabled : true,
    remindAfterHours,
    snoozedUntil: typeof obj.snoozedUntil === 'string' ? obj.snoozedUntil : null,
    lastNotifiedAt: typeof obj.lastNotifiedAt === 'string' ? obj.lastNotifiedAt : null,
    ...(typeof obj.artifactPath === 'string' && obj.artifactPath.trim()
      ? { artifactPath: obj.artifactPath.trim() }
      : {}),
    progressPercent: clampProgress(obj.progressPercent, status === 'done' ? 100 : 0),
    updates: normalizeUpdates(obj.updates),
    createdAt: typeof obj.createdAt === 'string' && obj.createdAt.trim() ? obj.createdAt : nowIso,
    updatedAt: typeof obj.updatedAt === 'string' && obj.updatedAt.trim() ? obj.updatedAt : nowIso,
  };
}

function readDocumentUnlocked(filePath: string): ProjectManagementDocument {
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
      version: 1,
      updatedAt:
        typeof parsed.updatedAt === 'string' && parsed.updatedAt.trim()
          ? parsed.updatedAt
          : new Date().toISOString(),
      items,
    };
  } catch (error) {
    console.warn('[project-management] Failed to parse store file, falling back to empty:', error);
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
    renameSync(tmpPath, filePath);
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
    const doc = readDocumentUnlocked(filePath);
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
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title) {
    throw new Error('Project item title is required');
  }
  const teamName = typeof input.teamName === 'string' && input.teamName.trim()
    ? input.teamName.trim()
    : '未分配团队';
  const today = formatLocalDateIso();
  const startDate =
    typeof input.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.startDate.trim())
      ? input.startDate.trim()
      : today;
  const dueDate =
    typeof input.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.dueDate.trim())
      ? input.dueDate.trim()
      : startDate;
  const status = normalizeStatus(input.status, 'in_progress');
  const nowIso = new Date().toISOString();
  const initialUpdates: ProjectItemUpdate[] = [];
  if (typeof input.initialUpdateText === 'string' && input.initialUpdateText.trim()) {
    initialUpdates.push({
      id: randomUUID(),
      text: input.initialUpdateText.trim(),
      createdAt: nowIso,
      author: '用户',
    });
  }

  const item: ProjectItem = {
    id: `pm-${randomUUID().slice(0, 10)}`,
    title,
    ...(input.teamAgentId?.trim() ? { teamAgentId: input.teamAgentId.trim() } : {}),
    teamName,
    ...(input.workspacePath?.trim() ? { workspacePath: input.workspacePath.trim() } : {}),
    ...(input.targetSessionId?.trim() ? { targetSessionId: input.targetSessionId.trim() } : {}),
    status,
    ...(input.blockerNote?.trim() ? { blockerNote: input.blockerNote.trim() } : {}),
    startDate,
    dueDate,
    reminderEnabled: input.reminderEnabled ?? true,
    remindAfterHours:
      typeof input.remindAfterHours === 'number' && Number.isFinite(input.remindAfterHours) && input.remindAfterHours > 0
        ? input.remindAfterHours
        : 2,
    snoozedUntil: null,
    lastNotifiedAt: null,
    ...(input.artifactPath?.trim() ? { artifactPath: input.artifactPath.trim() } : {}),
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
): Promise<ProjectItem> {
  const filePath = resolveProjectManagementFilePath(overridePath);
  return await mutateDocument(filePath, (doc) => {
    const idx = doc.items.findIndex((entry) => entry.id === id);
    if (idx === -1) {
      throw new Error(`Project item not found: ${id}`);
    }
    const prev = doc.items[idx];
    const nextStatus = patch.status !== undefined ? normalizeStatus(patch.status, prev.status) : prev.status;
    const nowIso = new Date().toISOString();

    const nextUpdates = [...prev.updates];
    if (patch.appendUpdate?.text?.trim()) {
      nextUpdates.unshift({
        id: randomUUID(),
        text: patch.appendUpdate.text.trim(),
        createdAt: nowIso,
        ...(patch.appendUpdate.author?.trim() ? { author: patch.appendUpdate.author.trim() } : {}),
      });
    }

    const updated: ProjectItem = {
      ...prev,
      ...(patch.title !== undefined && patch.title.trim() ? { title: patch.title.trim() } : {}),
      ...(patch.teamName !== undefined && patch.teamName.trim() ? { teamName: patch.teamName.trim() } : {}),
      status: nextStatus,
      ...(patch.startDate && /^\d{4}-\d{2}-\d{2}$/.test(patch.startDate.trim())
        ? { startDate: patch.startDate.trim() }
        : {}),
      ...(patch.dueDate && /^\d{4}-\d{2}-\d{2}$/.test(patch.dueDate.trim())
        ? { dueDate: patch.dueDate.trim() }
        : {}),
      ...(typeof patch.reminderEnabled === 'boolean' ? { reminderEnabled: patch.reminderEnabled } : {}),
      ...(typeof patch.remindAfterHours === 'number' && Number.isFinite(patch.remindAfterHours) && patch.remindAfterHours > 0
        ? { remindAfterHours: patch.remindAfterHours }
        : {}),
      ...(patch.snoozedUntil !== undefined ? { snoozedUntil: patch.snoozedUntil } : {}),
      ...(patch.lastNotifiedAt !== undefined ? { lastNotifiedAt: patch.lastNotifiedAt } : {}),
      progressPercent:
        patch.progressPercent !== undefined
          ? clampProgress(patch.progressPercent, prev.progressPercent)
          : nextStatus === 'done'
            ? 100
            : prev.progressPercent,
      updates: nextUpdates,
      updatedAt: nowIso,
    };

    if (patch.teamAgentId === null) delete updated.teamAgentId;
    else if (typeof patch.teamAgentId === 'string' && patch.teamAgentId.trim()) {
      updated.teamAgentId = patch.teamAgentId.trim();
    }

    if (patch.workspacePath === null) delete updated.workspacePath;
    else if (typeof patch.workspacePath === 'string' && patch.workspacePath.trim()) {
      updated.workspacePath = patch.workspacePath.trim();
    }

    if (patch.targetSessionId === null) delete updated.targetSessionId;
    else if (typeof patch.targetSessionId === 'string' && patch.targetSessionId.trim()) {
      updated.targetSessionId = patch.targetSessionId.trim();
    }

    if (patch.blockerNote === null) delete updated.blockerNote;
    else if (typeof patch.blockerNote === 'string') {
      if (patch.blockerNote.trim()) updated.blockerNote = patch.blockerNote.trim();
      else delete updated.blockerNote;
    }

    if (patch.artifactPath === null) delete updated.artifactPath;
    else if (typeof patch.artifactPath === 'string') {
      if (patch.artifactPath.trim()) updated.artifactPath = patch.artifactPath.trim();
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

export async function acknowledgeProjectItem(
  id: string,
  nextStatus: 'in_progress' | 'done' = 'in_progress',
  overridePath?: string,
): Promise<ProjectItem> {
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
): Promise<ProjectItem> {
  const safeMinutes = Number.isFinite(minutes) && minutes > 0 ? minutes : 30;
  const snoozedUntil = new Date(Date.now() + safeMinutes * 60 * 1000).toISOString();
  return await updateProjectItem(
    id,
    {
      snoozedUntil,
      appendUpdate: {
        text: `已延后桌面提醒 ${Math.round(safeMinutes)} 分钟`,
        author: '用户',
      },
    },
    overridePath,
  );
}

export async function markProjectItemNotified(
  id: string,
  notifiedAtIso?: string,
  overridePath?: string,
): Promise<ProjectItem> {
  return await updateProjectItem(
    id,
    {
      lastNotifiedAt: notifiedAtIso ?? new Date().toISOString(),
    },
    overridePath,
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
    return { success: false, error: `Unknown project-management route: ${route}` };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
