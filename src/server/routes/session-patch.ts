import type { AgentConfig } from '../../shared/types/agent';
import type { OfficialToolId } from '../../shared/official-tools';
import type { ProviderRoute } from '../../shared/providerRoute';
import type { RuntimeBackedProviderIdentity } from '../../shared/providerExecution';
import type { RuntimeSource, RuntimeType } from '../../shared/types/runtime';
import {
  isSystemMaintenanceSession,
  normalizeSessionOrigin,
  type SessionOrigin,
} from '../../shared/session-origin';
import type { SessionMetadata } from '../types/session';
import {
  buildSessionSnapshotPatchUpdates,
  validateSessionPermissionModeForPatch,
  validateSessionRuntimeFieldsForPatch,
} from '../utils/session-snapshot-patch';
import { shouldBroadcastSessionConfigChanged } from './session-config-patch';

export interface SessionPatchPayload {
  title?: string;
  titleSource?: 'default' | 'auto' | 'user';
  favorite?: boolean;
  pinned?: boolean;
  runtime?: RuntimeType | null;
  runtimeSource?: RuntimeSource | null;
  model?: string | null;
  reasoningEffort?: string | null;
  permissionMode?: string | null;
  mcpEnabledServers?: string[] | null;
  enabledPluginIds?: string[] | null;
  enabledOfficialToolIds?: OfficialToolId[] | null;
  knowledgeBaseIds?: string[] | null;
  providerId?: string | null;
  providerRoute?: ProviderRoute | null;
  providerExecutionIdentity?: RuntimeBackedProviderIdentity | null;
  providerEnvJson?: string | null;
  activeTarget?: SessionMetadata['activeTarget'] | null;
  origin?: SessionOrigin | null;
}

export interface PatchSessionRouteDeps {
  sidecarMode: string;
  sidecarRole: string;
  getRuntimeSessionIdForRequest: () => string | null | undefined;
  jsonResponse: (body: unknown, status?: number) => Response;
  validateKnowledgeBindings: (
    ids: string[] | null | undefined,
  ) => Promise<{ ok: true; ids: string[] } | { ok: false; code?: string; error: string; status: number }>;
  shouldBumpSessionRecency: (payload: Record<string, unknown>) => boolean;
  getSessionMetadata: (sessionId: string) => SessionMetadata | null;
  getPersistedSessionMetadata: (sessionId: string) => SessionMetadata | null;
  updateSessionMetadata: (
    sessionId: string,
    updates: Record<string, unknown>,
    precondition?: (current: SessionMetadata) => boolean,
  ) => Promise<SessionMetadata | null>;
  buildLegacyBaseSnapshot: (existingMeta: SessionMetadata) => Partial<SessionMetadata> | undefined;
  toClientSessionMetadata: (meta: SessionMetadata) => unknown;
  broadcast?: (event: string, data: unknown) => void;
  assertUniqueEmployeeNameForSessionRename?: (sessionId: string, title: string) => unknown;
  syncEmployeeNameForSession?: (sessionId: string, title: string) => unknown;
}

/**
 * Production HTTP handler for `PATCH /sessions/:id`.
 *
 * Cross-process CAS safety:
 * A Session Sidecar keeps an in-memory `active.metadata` clone whose
 * `configSnapshotAt` can lag behind disk if Global Sidecar just wrote a newer
 * snapshot (e.g. TeamEmployeesTab Global PATCH followed by Chat owner PATCH).
 * We read the authoritative on-disk snapshot via `getPersistedSessionMetadata`
 * for CAS comparison so the owner PATCH succeeds and `updateSessionMetadata`
 * refreshes `active.adoptPublishedMetadata(result)` in memory instead of
 * deadlocking on a stale in-memory timestamp.
 */
export async function handlePatchSessionRoute(
  sessionId: string,
  request: Request,
  deps: PatchSessionRouteDeps,
): Promise<Response> {
  if (!sessionId) {
    return deps.jsonResponse({ success: false, error: 'Session ID required.' }, 400);
  }

  if (
    deps.sidecarMode === 'production' &&
    deps.sidecarRole === 'session' &&
    sessionId !== deps.getRuntimeSessionIdForRequest()
  ) {
    return deps.jsonResponse(
      { success: false, error: 'Session does not belong to this Sidecar.' },
      409,
    );
  }

  let payload: SessionPatchPayload;
  try {
    payload = (await request.json()) as SessionPatchPayload;
  } catch {
    return deps.jsonResponse({ success: false, error: 'Invalid JSON payload.' }, 400);
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return deps.jsonResponse({ success: false, error: 'Invalid JSON payload.' }, 400);
  }

  const runtimeFieldValidation = validateSessionRuntimeFieldsForPatch(
    payload as Record<string, unknown>,
  );
  if (!runtimeFieldValidation.ok) {
    return deps.jsonResponse({ success: false, error: runtimeFieldValidation.error }, 400);
  }

  if (
    payload.permissionMode !== undefined &&
    payload.permissionMode !== null &&
    typeof payload.permissionMode !== 'string'
  ) {
    return deps.jsonResponse(
      { success: false, error: 'permissionMode must be a string or null.' },
      400,
    );
  }

  if (payload.title !== undefined) {
    if (typeof payload.title !== 'string') {
      return deps.jsonResponse({ success: false, error: 'title must be a string.' }, 400);
    }
    payload.title = payload.title.trim();
    if (!payload.title) {
      return deps.jsonResponse({ success: false, error: 'title must not be empty.' }, 400);
    }
  }

  if (payload.pinned !== undefined && typeof payload.pinned !== 'boolean') {
    return deps.jsonResponse({ success: false, error: 'pinned must be a boolean.' }, 400);
  }

  if (payload.knowledgeBaseIds !== undefined) {
    const bindings = await deps.validateKnowledgeBindings(
      payload.knowledgeBaseIds === null ? [] : payload.knowledgeBaseIds,
    );
    if (!bindings.ok) {
      return deps.jsonResponse(
        { success: false, code: bindings.code, error: bindings.error },
        bindings.status,
      );
    }
    payload.knowledgeBaseIds = bindings.ids;
  }

  const touchedRecencyField = deps.shouldBumpSessionRecency(payload as Record<string, unknown>);

  let updated: SessionMetadata | null = null;
  let sawExistingSession = false;
  let sawSnapshotCasChange = false;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    // Prefer the authoritative on-disk snapshot for CAS so an active Session
    // Sidecar holding a stale in-memory clone after a Global Sidecar write
    // never deadlocks comparing T0 against disk T1.
    const persistedMeta = deps.getPersistedSessionMetadata(sessionId);
    const existingMeta = persistedMeta ?? deps.getSessionMetadata(sessionId);
    if (!existingMeta) {
      if (!sawExistingSession) {
        return deps.jsonResponse({ success: false, error: 'Session not found.' }, 404);
      }
      break;
    }
    if (isSystemMaintenanceSession(existingMeta)) {
      return deps.jsonResponse(
        { success: false, error: 'System maintenance session is not user-editable.' },
        403,
      );
    }
    sawExistingSession = true;
    const nowIso = new Date().toISOString();

    const updates: Record<string, unknown> = touchedRecencyField ? { lastActiveAt: nowIso } : {};
    if (payload.title !== undefined) updates.title = payload.title.slice(0, 100);
    if (payload.titleSource !== undefined) updates.titleSource = payload.titleSource;

    if (
      typeof updates.title === 'string' &&
      (payload.titleSource === 'user' ||
        (payload.titleSource === undefined && existingMeta.titleSource === 'user'))
    ) {
      try {
        if (deps.assertUniqueEmployeeNameForSessionRename) {
          deps.assertUniqueEmployeeNameForSessionRename(sessionId, updates.title);
        } else {
          const { assertUniqueEmployeeNameForSessionRename } = await import(
            '../employees/employee-store'
          );
          assertUniqueEmployeeNameForSessionRename(sessionId, updates.title);
        }
      } catch (dupError) {
        const errObj = dupError as { code?: string; message?: string; name?: string };
        if (errObj?.code === 'EMPLOYEE_OWNER_CONFLICT' || errObj?.name === 'DuplicateEmployeeNameError' || errObj?.code === 'EMPLOYEE_NAME_DUPLICATE') {
          return deps.jsonResponse(
            {
              success: false,
              code: errObj.code ?? 'EMPLOYEE_NAME_DUPLICATE',
              error: errObj.message ?? 'Duplicate employee name.',
            },
            409,
          );
        }
        throw dupError;
      }
    }

    if (payload.favorite !== undefined) {
      updates.favorite = payload.favorite === true ? true : undefined;
    }
    if (payload.pinned !== undefined) updates.pinned = payload.pinned;
    if (payload.origin !== undefined) {
      if (payload.origin === null) {
        updates.origin = undefined;
      } else {
        const nextOrigin = normalizeSessionOrigin(payload.origin);
        if (!nextOrigin) {
          return deps.jsonResponse({ success: false, error: 'Invalid session origin.' }, 400);
        }
        updates.origin = nextOrigin;
      }
    }

    const baseSnapshot = existingMeta.configSnapshotAt
      ? undefined
      : deps.buildLegacyBaseSnapshot(existingMeta);

    if (typeof payload.permissionMode === 'string') {
      const permissionValidation = validateSessionPermissionModeForPatch({
        existing: existingMeta,
        payload,
        baseSnapshot,
      });
      if (!permissionValidation.ok) {
        return deps.jsonResponse({ success: false, error: permissionValidation.error }, 400);
      }
      payload.permissionMode = permissionValidation.permissionMode;
    }

    Object.assign(
      updates,
      buildSessionSnapshotPatchUpdates({
        existing: existingMeta,
        payload,
        baseSnapshot,
        nowIso,
      }),
    );

    const expectedConfigSnapshotAt = existingMeta.configSnapshotAt;
    // When persisted on disk, guard with disk-authoritative CAS so concurrent
    // writers retry cleanly; when only an unpersisted prepared active session
    // exists in memory, omit disk CAS so `active.patchMetadata` handles it.
    updated = persistedMeta
      ? await deps.updateSessionMetadata(
          sessionId,
          updates,
          (current) => current.configSnapshotAt === expectedConfigSnapshotAt,
        )
      : await deps.updateSessionMetadata(sessionId, updates);
    if (updated) break;

    const latest = deps.getPersistedSessionMetadata(sessionId) ?? deps.getSessionMetadata(sessionId);
    if (!latest) break;
    sawSnapshotCasChange = latest.configSnapshotAt !== expectedConfigSnapshotAt;
    if (!sawSnapshotCasChange) break;
  }

  if (!updated) {
    if (!deps.getPersistedSessionMetadata(sessionId) && !deps.getSessionMetadata(sessionId)) {
      return deps.jsonResponse({ success: false, error: 'Session not found.' }, 404);
    }
    return deps.jsonResponse(
      {
        success: false,
        error: sawSnapshotCasChange
          ? 'Session config changed while applying metadata patch; please retry.'
          : 'Failed to update session metadata.',
      },
      sawSnapshotCasChange ? 409 : 500,
    );
  }

  if (payload.title !== undefined && updated.titleSource === 'user') {
    try {
      if (deps.syncEmployeeNameForSession) {
        deps.syncEmployeeNameForSession(sessionId, updated.title);
      } else {
        const { syncEmployeeNameForSession } = await import('../employees/employee-store');
        syncEmployeeNameForSession(sessionId, updated.title, { mode: 'user' });
      }
    } catch (syncError) {
      console.warn(
        '[PATCH /sessions] Failed to sync employee name for renamed session:',
        syncError,
      );
      return deps.jsonResponse({ success: false, error: 'Employee name sync failed. Reload and retry.' }, 500);
    }
  }

  if (shouldBroadcastSessionConfigChanged(payload as Record<string, unknown>)) {
    deps.broadcast?.('chat:session-config-changed', { sessionId: updated.id });
  }

  return deps.jsonResponse({
    success: true,
    session: deps.toClientSessionMetadata(updated),
  });
}

// Re-export AgentConfig reference cleanly for caller ergonomics if needed.
export type { AgentConfig };
