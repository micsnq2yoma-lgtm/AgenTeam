/**
 * Renderer API client for Project Management sidecar persistence
 * (`/api/admin/project-management/*`).
 */

import { apiPostJson } from '@/api/apiFetch';
import type {
  CreateProjectItemInput,
  ProjectAutoOverride,
  ProjectItem,
  ProjectManagementDocument,
  UpdateProjectItemInput,
} from '../../shared/types/projectManagement';

interface AdminResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

export const PROJECT_MANAGEMENT_CHANGED_EVENT = 'agenteam:project-management-changed';

export function emitProjectManagementChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(PROJECT_MANAGEMENT_CHANGED_EVENT));
  }
}

export function subscribeProjectManagementChanged(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener(PROJECT_MANAGEMENT_CHANGED_EVENT, listener);
  return () => {
    window.removeEventListener(PROJECT_MANAGEMENT_CHANGED_EVENT, listener);
  };
}

async function postProjectManagement<T>(
  path: string,
  body: Record<string, unknown> = {},
): Promise<T> {
  const result = await apiPostJson<AdminResponse<T>>(path, body);
  if (!result.success) {
    throw new Error(result.error ?? `${path} failed`);
  }
  return result.data as T;
}

export async function listProjectManagementItems(): Promise<ProjectManagementDocument> {
  return await postProjectManagement<ProjectManagementDocument>(
    '/api/admin/project-management/list',
    {},
  );
}

export async function createProjectManagementItem(
  input: CreateProjectItemInput,
): Promise<ProjectItem> {
  const item = await postProjectManagement<ProjectItem>(
    '/api/admin/project-management/create',
    input as unknown as Record<string, unknown>,
  );
  emitProjectManagementChanged();
  return item;
}

export async function updateProjectManagementItem(
  id: string,
  patch: UpdateProjectItemInput,
): Promise<ProjectItem> {
  const item = await postProjectManagement<ProjectItem>(
    '/api/admin/project-management/update',
    { id, patch },
  );
  emitProjectManagementChanged();
  return item;
}

export async function deleteProjectManagementItem(
  id: string,
): Promise<{ deleted: boolean; id: string }> {
  const result = await postProjectManagement<{ deleted: boolean; id: string }>(
    '/api/admin/project-management/delete',
    { id },
  );
  emitProjectManagementChanged();
  return result;
}

export async function acknowledgeProjectManagementItem(
  id: string,
  nextStatus: 'in_progress' | 'done' = 'in_progress',
): Promise<ProjectItem | ProjectAutoOverride> {
  const item = await postProjectManagement<ProjectItem | ProjectAutoOverride>(
    '/api/admin/project-management/acknowledge',
    { id, nextStatus },
  );
  emitProjectManagementChanged();
  return item;
}

export async function snoozeProjectManagementItem(
  id: string,
  minutes = 30,
): Promise<ProjectItem | ProjectAutoOverride> {
  const item = await postProjectManagement<ProjectItem | ProjectAutoOverride>(
    '/api/admin/project-management/snooze',
    { id, minutes },
  );
  emitProjectManagementChanged();
  return item;
}

export async function markProjectManagementItemNotified(
  id: string,
  notifiedAt?: string,
): Promise<ProjectItem | ProjectAutoOverride> {
  const item = await postProjectManagement<ProjectItem | ProjectAutoOverride>(
    '/api/admin/project-management/mark-notified',
    { id, ...(notifiedAt ? { notifiedAt } : {}) },
  );
  emitProjectManagementChanged();
  return item;
}

export async function overrideAutoProjectManagementItem(
  autoKey: string,
  patch: ProjectAutoOverride,
): Promise<ProjectAutoOverride> {
  const override = await postProjectManagement<ProjectAutoOverride>(
    '/api/admin/project-management/override-auto',
    { autoKey, patch },
  );
  emitProjectManagementChanged();
  return override;
}

export async function hideAutoProjectManagementItem(
  autoKey: string,
  hidden = true,
): Promise<{ autoKey: string; hidden: boolean; hiddenAutoKeys: string[] }> {
  const result = await postProjectManagement<{
    autoKey: string;
    hidden: boolean;
    hiddenAutoKeys: string[];
  }>('/api/admin/project-management/hide-auto', { autoKey, hidden });
  emitProjectManagementChanged();
  return result;
}
