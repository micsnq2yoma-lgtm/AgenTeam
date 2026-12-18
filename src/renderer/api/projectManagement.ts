/**
 * Renderer API client for Project Management sidecar persistence
 * (`/api/admin/project-management/*`).
 */

import { apiPostJson } from '@/api/apiFetch';
import {
  ensureSessionSidecar,
  releaseSessionSidecar,
  sessionSidecarFetch,
} from '@/api/tauriClient';
import { listenWithCleanup } from '@/utils/tauriListen';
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

export interface DeliverProjectDecisionReplyInput {
  sessionId: string;
  workspacePath: string;
  text: string;
}

export interface DeliverProjectDecisionReplyResult {
  success: boolean;
  queued?: boolean;
}

function scheduleReleaseAfterTurnEnds(
  sessionId: string,
  owner: { type: 'companion'; id: string },
): void {
  const controller = new AbortController();
  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    controller.abort();
    void releaseSessionSidecar(sessionId, owner.type, owner.id).catch(() => false);
  };

  void listenWithCleanup<{ sessionId: string; activity: string | null }>(
    'session:activity-changed',
    (event) => {
      if (event.payload?.sessionId !== sessionId) return;
      const activity = event.payload.activity;
      if (activity === null || activity === 'completed' || activity === 'error') {
        releaseOnce();
      }
    },
    controller.signal,
  ).catch(() => {
    // Keep sidecar alive if listener cannot be attached; app shutdown reclaims owners.
  });
}

/**
 * Deliver a user's inline decision reply directly to the target session's sidecar
 * (`/chat/send`), waking the session sidecar if needed. Releases the transient
 * companion owner immediately on send failure, or after the session turn reaches a
 * terminal activity state (`completed` / `error` / `null`) on success so long turns
 * are never evicted by the idle linger pool.
 */
export async function deliverProjectDecisionReply(
  input: DeliverProjectDecisionReplyInput,
): Promise<DeliverProjectDecisionReplyResult> {
  const sessionId = input.sessionId.trim();
  const workspacePath = input.workspacePath.trim();
  const text = input.text.trim();
  if (!sessionId || !workspacePath || !text) {
    throw new Error('Missing sessionId, workspacePath, or reply text.');
  }

  const randomId =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const owner = {
    type: 'companion' as const,
    id: `pm-decision-${randomId}`,
  };

  await ensureSessionSidecar(sessionId, workspacePath, owner.type, owner.id);
  try {
    const clientRequestId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : undefined;
    const response = await sessionSidecarFetch(sessionId, owner, '/chat/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        sessionId,
        ...(clientRequestId ? { clientRequestId } : {}),
      }),
    });
    const body = (await response.json().catch(() => null)) as
      | { success?: boolean; queued?: boolean; error?: string }
      | null;
    if (!response.ok || body?.success === false) {
      throw new Error(body?.error || `HTTP ${response.status}`);
    }
    scheduleReleaseAfterTurnEnds(sessionId, owner);
    return { success: true, queued: body?.queued };
  } catch (err) {
    await releaseSessionSidecar(sessionId, owner.type, owner.id).catch(() => false);
    throw err;
  }
}
