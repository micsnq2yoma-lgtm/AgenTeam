import type { AgentConfig } from '../../shared/types/agent';
import type { RuntimeType } from '../../shared/types/runtime';
import { getSessionMetadata, updateSessionMetadata } from '../SessionStore';
import {
  assertUniqueEmployeeNameForSessionRename,
  DuplicateEmployeeNameError,
  syncEmployeeNameForSession,
} from '../employees/employee-store';
import type { SessionMetadata } from '../types/session';
import { cancellableFetch } from '../utils/cancellation';
import { managementRequestHeaders } from '../utils/management-api-client';
import { snapshotForOwnedSession, type SessionSnapshotPermissionPolicy } from '../utils/session-snapshot';
import { buildSessionSnapshotPatchUpdates } from '../utils/session-snapshot-patch';
import {
  findForbiddenSessionOverrideField,
  parseSessionOverrideFields,
  resolveRuntimeSessionOverrides,
} from './session-overrides';

export interface AdminSessionUpdateRequest extends Record<string, unknown> {
  sessionId?: unknown;
  title?: unknown;
  runtime?: unknown;
  providerId?: unknown;
  model?: unknown;
  reasoningEffort?: unknown;
  permissionMode?: unknown;
}

export interface LiveSessionConfigSyncPayload {
  sessionId: string;
  title?: string;
  runtime?: RuntimeType;
  providerId?: string;
  model?: string;
  reasoningEffort?: string;
  permissionMode?: string;
}

export interface AdminSessionUpdateDeps {
  currentSessionId: string;
  isSystemMaintenanceSession: (meta: SessionMetadata) => boolean;
  resolveBaselineSnapshot: (meta: SessionMetadata) => {
    agent?: AgentConfig;
    managedCodexProviderReady?: boolean;
    permissionPolicy?: SessionSnapshotPermissionPolicy;
  };
  syncCurrentSidecar: (payload: LiveSessionConfigSyncPayload) => Promise<boolean>;
  /**
   * Global invalidation for every desktop surface. It deliberately does not
   * depend on a live target Sidecar; persisted metadata must still reach the
   * sidebar when the Session is idle.
   */
  notifySessionMetadataChanged: (payload: {
    agentDir?: string;
    sessionId?: string;
    title?: string;
  }) => Promise<unknown> | unknown;
}

export interface AdminSessionUpdateResponse extends Record<string, unknown> {
  success: boolean;
  session?: {
    id: string;
    title: string;
    titleSource?: SessionMetadata['titleSource'];
    runtime?: SessionMetadata['runtime'];
    providerId?: string;
    model?: string;
    reasoningEffort?: string;
    permissionMode?: string;
  };
  liveSynced?: boolean;
  code?: string;
  error?: string;
}

async function syncRemoteSidecarConfig(
  payload: LiveSessionConfigSyncPayload,
): Promise<boolean> {
  const managementPort = process.env.AGENTEAM_MANAGEMENT_PORT;
  if (!managementPort) return false;
  try {
    const response = await cancellableFetch(
      `http://127.0.0.1:${managementPort}/api/session/sync-config`,
      {
        method: 'POST',
        headers: managementRequestHeaders(),
        body: JSON.stringify(payload),
      },
      { timeoutMs: 12_000 },
    );
    if (!response.ok) return false;
    const json = (await response.json().catch(() => null)) as {
      ok?: boolean;
      synced?: boolean;
    } | null;
    return json?.ok === true && json.synced === true;
  } catch {
    return false;
  }
}

export async function handleAdminSessionUpdate(
  body: AdminSessionUpdateRequest,
  deps: AdminSessionUpdateDeps,
): Promise<{ status: number; response: AdminSessionUpdateResponse }> {
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  if (!sessionId) {
    return {
      status: 400,
      response: {
        success: false,
        code: 'ARGUMENT_INVALID',
        error: 'session update requires <sessionId>.',
      },
    };
  }
  if (sessionId.startsWith('ma-session:') || sessionId.startsWith('ma-agent:')) {
    return {
      status: 400,
      response: {
        success: false,
        code: 'remote_session_update_unsupported',
        error: 'session update only supports local Sessions; remote ma-session:1 targets are owned by their remote device.',
      },
    };
  }

  const forbidden = findForbiddenSessionOverrideField(body);
  if (forbidden) {
    return {
      status: 400,
      response: {
        success: false,
        code: 'target_config_override_forbidden',
        error: `session update does not accept caller override '${forbidden}'; only title, runtime, providerId, model, reasoningEffort, and permissionMode may be updated.`,
      },
    };
  }

  const parsed = parseSessionOverrideFields(body, { requireAtLeastOne: true });
  if (!parsed.ok) {
    return {
      status: 400,
      response: {
        success: false,
        code: parsed.code,
        error: parsed.message,
      },
    };
  }

  const {
    title,
    runtime: runtimeOverride,
    providerId: providerIdOverride,
    model: modelOverride,
    reasoningEffort: reasoningEffortOverride,
    permissionMode: permissionModeOverride,
  } = parsed.overrides;

  let updated: SessionMetadata | null = null;
  let resolvedRuntimeToSync: RuntimeType | undefined;
  let resolvedProviderIdToSync: string | undefined;
  let resolvedModelToSync: string | undefined;
  let resolvedEffortToSync: string | undefined;
  let resolvedPermissionModeToSync: string | undefined;
  let sawExistingSession = false;
  let sawSnapshotCasChange = false;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const existingMeta = getSessionMetadata(sessionId);
    if (!existingMeta) {
      if (!sawExistingSession) {
        return {
          status: 404,
          response: {
            success: false,
            code: 'session_not_found',
            error: `Session '${sessionId}' not found.`,
          },
        };
      }
      break;
    }
    if (deps.isSystemMaintenanceSession(existingMeta)) {
      return {
        status: 403,
        response: {
          success: false,
          code: 'session_not_editable',
          error: 'System maintenance session is not user-editable.',
        },
      };
    }
    sawExistingSession = true;

    const baseSnapshot = existingMeta.configSnapshotAt
      ? undefined
      : (() => {
          const baselineInfo = deps.resolveBaselineSnapshot(existingMeta);
          return baselineInfo.agent
            ? snapshotForOwnedSession(baselineInfo.agent, {
                runtimeOverride: existingMeta.runtime as RuntimeType | undefined,
                managedCodexProviderReady: baselineInfo.managedCodexProviderReady,
                permissionPolicy: baselineInfo.permissionPolicy,
              })
            : undefined;
        })();

    const effectiveRuntime = (existingMeta.runtime ?? baseSnapshot?.runtime ?? 'builtin') as RuntimeType;
    const currentModel = existingMeta.model ?? baseSnapshot?.model;
    const currentReasoningEffort = existingMeta.reasoningEffort ?? baseSnapshot?.reasoningEffort;
    const currentPermissionMode = existingMeta.permissionMode ?? baseSnapshot?.permissionMode;
    const currentProviderId = existingMeta.providerId ?? baseSnapshot?.providerId;
    const currentProviderExecutionIdentity =
      existingMeta.providerExecutionIdentity ?? baseSnapshot?.providerExecutionIdentity;

    const resolvedOverrides = resolveRuntimeSessionOverrides({
      runtime: effectiveRuntime,
      currentModel,
      currentReasoningEffort,
      currentPermissionMode,
      providerId: currentProviderId,
      providerExecutionIdentity: currentProviderExecutionIdentity,
      runtimeOverride,
      providerIdOverride,
      modelOverride,
      reasoningEffortOverride,
      permissionModeOverride,
    });
    if (!resolvedOverrides.ok) {
      return {
        status: 400,
        response: {
          success: false,
          code: resolvedOverrides.code,
          error: resolvedOverrides.message,
        },
      };
    }

    const nowIso = new Date().toISOString();
    const updates: Record<string, unknown> = {};
    if (title !== undefined) {
      updates.title = title;
      updates.titleSource = 'user';
    }
    if (resolvedOverrides.resolved.runtimeChanged) {
      updates.runtime = resolvedOverrides.resolved.runtime;
      updates.runtimeSource = resolvedOverrides.resolved.runtime === 'builtin'
        ? undefined
        : 'system-cli';
    }

    const snapshotPayload: {
      providerId?: string | null;
      model?: string | null;
      reasoningEffort?: string;
      permissionMode?: string | null;
      providerRoute?: SessionMetadata['providerRoute'] | null;
      providerExecutionIdentity?: SessionMetadata['providerExecutionIdentity'] | null;
    } = {};

    if (resolvedOverrides.resolved.providerIdChanged) {
      snapshotPayload.providerId = resolvedOverrides.resolved.providerId ?? null;
    }
    if (resolvedOverrides.resolved.modelChanged) {
      snapshotPayload.model = resolvedOverrides.resolved.model ?? null;
    }
    if (
      resolvedOverrides.resolved.reasoningEffortChanged
      && resolvedOverrides.resolved.reasoningEffort !== undefined
    ) {
      snapshotPayload.reasoningEffort = resolvedOverrides.resolved.reasoningEffort;
    }
    if (resolvedOverrides.resolved.permissionModeChanged) {
      snapshotPayload.permissionMode = resolvedOverrides.resolved.permissionMode ?? null;
    }
    if (resolvedOverrides.resolved.providerRoute !== undefined) {
      snapshotPayload.providerRoute = resolvedOverrides.resolved.providerRoute;
    } else if (resolvedOverrides.resolved.runtimeChanged && resolvedOverrides.resolved.runtime !== 'builtin') {
      snapshotPayload.providerRoute = null;
    }
    if (resolvedOverrides.resolved.providerExecutionIdentity !== undefined) {
      snapshotPayload.providerExecutionIdentity = resolvedOverrides.resolved.providerExecutionIdentity;
    }

    if (Object.keys(snapshotPayload).length > 0 || resolvedOverrides.resolved.runtimeChanged) {
      Object.assign(
        updates,
        buildSessionSnapshotPatchUpdates({
          existing: existingMeta,
          payload: snapshotPayload,
          baseSnapshot,
          nowIso,
        }),
      );
      if (resolvedOverrides.resolved.runtimeChanged) {
        updates.runtime = resolvedOverrides.resolved.runtime;
        updates.runtimeSource = resolvedOverrides.resolved.runtime === 'builtin'
          ? undefined
          : 'system-cli';
      }
    }

    const expectedConfigSnapshotAt = existingMeta.configSnapshotAt;
    if (title !== undefined) {
      try {
        assertUniqueEmployeeNameForSessionRename(sessionId, title);
      } catch (dupError) {
        if (dupError instanceof DuplicateEmployeeNameError) {
          return {
            status: 409,
            response: {
              success: false,
              code: dupError.code,
              error: dupError.message,
            },
          };
        }
        throw dupError;
      }
    }
    updated = await updateSessionMetadata(
      sessionId,
      updates,
      current => current.configSnapshotAt === expectedConfigSnapshotAt,
    );
    if (updated) {
      if (title !== undefined) {
        try {
          syncEmployeeNameForSession(sessionId, updated.title);
        } catch {
          // Best-effort sync — session metadata is already persisted.
        }
      }
      resolvedRuntimeToSync = resolvedOverrides.resolved.runtimeChanged
        ? resolvedOverrides.resolved.runtime
        : undefined;
      resolvedProviderIdToSync = resolvedOverrides.resolved.providerIdChanged
        ? resolvedOverrides.resolved.providerId
        : undefined;
      resolvedModelToSync = resolvedOverrides.resolved.modelChanged
        ? resolvedOverrides.resolved.model
        : undefined;
      resolvedEffortToSync = resolvedOverrides.resolved.reasoningEffortChanged
        ? resolvedOverrides.resolved.reasoningEffort
        : undefined;
      resolvedPermissionModeToSync = resolvedOverrides.resolved.permissionModeChanged
        ? resolvedOverrides.resolved.permissionMode
        : undefined;
      break;
    }

    const latest = getSessionMetadata(sessionId);
    if (!latest) break;
    sawSnapshotCasChange = latest.configSnapshotAt !== expectedConfigSnapshotAt;
    if (!sawSnapshotCasChange) break;
  }

  if (!updated) {
    if (!getSessionMetadata(sessionId)) {
      return {
        status: 404,
        response: {
          success: false,
          code: 'session_not_found',
          error: `Session '${sessionId}' not found.`,
        },
      };
    }
    return {
      status: sawSnapshotCasChange ? 409 : 500,
      response: {
        success: false,
        code: sawSnapshotCasChange ? 'session_config_conflict' : 'session_update_failed',
        error: sawSnapshotCasChange
          ? 'Session config changed while applying metadata update; please retry.'
          : 'Failed to update session metadata.',
      },
    };
  }

  // The metadata write is already durable. Notify the desktop's global
  // invalidation channel BEFORE the Sidecar push: an idle Session has no
  // Sidecar to receive `/api/session/sync-config`, and the remote attempt can
  // wait on a 12s timeout. This is what actually refreshes the sidebar.
  try {
    await deps.notifySessionMetadataChanged({
      sessionId,
      agentDir: updated.agentDir,
      // Always carry the canonical title: the renderer uses this signal to
      // refresh Employee labels AND re-read the Session's model/config.
      title: updated.title,
    });
  } catch (error) {
    console.warn('[session-update] metadata invalidation not delivered:', error);
  }

  const syncPayload: LiveSessionConfigSyncPayload = {
    sessionId,
    ...(title !== undefined ? { title: updated.title } : {}),
    ...(resolvedRuntimeToSync !== undefined ? { runtime: resolvedRuntimeToSync } : {}),
    ...(resolvedProviderIdToSync !== undefined ? { providerId: resolvedProviderIdToSync } : {}),
    ...(resolvedModelToSync !== undefined ? { model: resolvedModelToSync } : {}),
    ...(resolvedEffortToSync !== undefined ? { reasoningEffort: resolvedEffortToSync } : {}),
    ...(resolvedPermissionModeToSync !== undefined ? { permissionMode: resolvedPermissionModeToSync } : {}),
  };

  let liveSynced = false;
  if (deps.currentSessionId && deps.currentSessionId === sessionId) {
    liveSynced = await deps.syncCurrentSidecar(syncPayload).catch(() => false);
  } else {
    liveSynced = await syncRemoteSidecarConfig(syncPayload);
  }

  return {
    status: 200,
    response: {
      success: true,
      session: {
        id: updated.id,
        title: updated.title,
        ...(updated.titleSource ? { titleSource: updated.titleSource } : {}),
        ...(updated.runtime ? { runtime: updated.runtime } : {}),
        ...(updated.providerId ? { providerId: updated.providerId } : {}),
        ...(updated.model ? { model: updated.model } : {}),
        ...(updated.reasoningEffort ? { reasoningEffort: updated.reasoningEffort } : {}),
        ...(updated.permissionMode ? { permissionMode: updated.permissionMode } : {}),
      },
      liveSynced,
    },
  };
}
