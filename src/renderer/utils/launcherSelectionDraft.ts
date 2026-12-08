import type { PermissionMode } from '@/config/types';

/**
 * In-memory module-level draft store for Launcher composer selections
 * (provider / model / reasoning effort / permission mode), scoped to a single
 * workspace so navigating away to another Chat tab and returning to Launcher
 * preserves explicit user picks even across unmount/remount or config refreshes.
 *
 * Cleared when:
 * - the user explicitly switches to a different workspace,
 * - the user explicitly changes the workspace's saved runtime, or
 * - the user commits/sends the Launcher message.
 */
export interface LauncherSelectionDraft {
  workspaceId: string;
  hasProviderId?: boolean;
  providerId?: string;
  hasModel?: boolean;
  model?: string;
  hasReasoningEffort?: boolean;
  reasoningEffort?: string;
  hasPermissionMode?: boolean;
  permissionMode?: PermissionMode;
}

export interface LauncherSelectionDraftPatch {
  providerId?: string | undefined;
  setProviderId?: boolean;
  model?: string | undefined;
  setModel?: boolean;
  reasoningEffort?: string;
  permissionMode?: PermissionMode;
}

let activeDraft: LauncherSelectionDraft | null = null;

export function getLauncherSelectionDraft(workspaceId: string | undefined): LauncherSelectionDraft | null {
  if (!workspaceId || !activeDraft) return null;
  return activeDraft.workspaceId === workspaceId ? activeDraft : null;
}

export function saveLauncherSelectionDraft(
  workspaceId: string | undefined,
  patch: LauncherSelectionDraftPatch,
): void {
  if (!workspaceId) return;
  const base: LauncherSelectionDraft =
    activeDraft && activeDraft.workspaceId === workspaceId
      ? { ...activeDraft }
      : { workspaceId };

  if (patch.setProviderId || 'providerId' in patch) {
    base.hasProviderId = true;
    base.providerId = patch.providerId;
  }
  if (patch.setModel || 'model' in patch) {
    base.hasModel = true;
    base.model = patch.model;
  }
  if (patch.reasoningEffort !== undefined) {
    base.hasReasoningEffort = true;
    base.reasoningEffort = patch.reasoningEffort;
  }
  if (patch.permissionMode !== undefined) {
    base.hasPermissionMode = true;
    base.permissionMode = patch.permissionMode;
  }

  activeDraft = base;
}

export function clearLauncherSelectionDraft(workspaceId?: string): void {
  if (!activeDraft) return;
  if (!workspaceId || activeDraft.workspaceId === workspaceId) {
    activeDraft = null;
  }
}
