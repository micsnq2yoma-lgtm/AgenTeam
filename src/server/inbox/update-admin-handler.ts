import type { AgentConfig } from '../../shared/types/agent';
import type { RuntimeType } from '../../shared/types/runtime';
import { getSessionMetadata, updateSessionMetadata } from '../SessionStore';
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
  model?: unknown;
  reasoningEffort?: unknown;
}

export interface LiveSessionConfigSyncPayload {
  sessionId: string;
  title?: string;
  model?: string;
  reasoningEffort?: string;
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
}

export interface AdminSessionUpdateResponse extends Record<string, unknown> {
  success: boolean;
  session?: {
    id: string;
    title: string;
    titleSource?: SessionMetadata['titleSource'];
    runtime?: SessionMetadata['runtime'];
    model?: string;
    reasoningEffort?: string;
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
        error: `session update does not accept caller override '${forbidden}'; only title, model, and reasoningEffort may be updated.`,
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

  const { title, model: modelOverride, reasoningEffort: reasoningEffortOverride } = parsed.overrides;

  let updated: SessionMetadata | null = null;
  let resolvedModelToSync: string | undefined;
  let resolvedEffortToSync: string | undefined;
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
    const currentProviderId = existingMeta.providerId ?? baseSnapshot?.providerId;
    const currentProviderExecutionIdentity =
      existingMeta.providerExecutionIdentity ?? baseSnapshot?.providerExecutionIdentity;

    const resolvedOverrides = resolveRuntimeSessionOverrides({
      runtime: effectiveRuntime,
      currentModel,
      currentReasoningEffort,
      providerId: currentProviderId,
      providerExecutionIdentity: currentProviderExecutionIdentity,
      modelOverride,
      reasoningEffortOverride,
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

    const snapshotPayload: {
      model?: string;
      reasoningEffort?: string;
      providerRoute?: SessionMetadata['providerRoute'];
      providerExecutionIdentity?: SessionMetadata['providerExecutionIdentity'];
    } = {};

    if (resolvedOverrides.resolved.modelChanged && resolvedOverrides.resolved.model !== undefined) {
      snapshotPayload.model = resolvedOverrides.resolved.model;
    }
    if (
      resolvedOverrides.resolved.reasoningEffortChanged
      && resolvedOverrides.resolved.reasoningEffort !== undefined
    ) {
      snapshotPayload.reasoningEffort = resolvedOverrides.resolved.reasoningEffort;
    }
    if (resolvedOverrides.resolved.providerRoute !== undefined) {
      snapshotPayload.providerRoute = resolvedOverrides.resolved.providerRoute;
    }
    if (resolvedOverrides.resolved.providerExecutionIdentity !== undefined) {
      snapshotPayload.providerExecutionIdentity = resolvedOverrides.resolved.providerExecutionIdentity;
    }

    if (Object.keys(snapshotPayload).length > 0) {
      Object.assign(
        updates,
        buildSessionSnapshotPatchUpdates({
          existing: existingMeta,
          payload: snapshotPayload,
          baseSnapshot,
          nowIso,
        }),
      );
    }

    const expectedConfigSnapshotAt = existingMeta.configSnapshotAt;
    updated = await updateSessionMetadata(
      sessionId,
      updates,
      current => current.configSnapshotAt === expectedConfigSnapshotAt,
    );
    if (updated) {
      resolvedModelToSync = resolvedOverrides.resolved.modelChanged
        ? resolvedOverrides.resolved.model
        : undefined;
      resolvedEffortToSync = resolvedOverrides.resolved.reasoningEffortChanged
        ? resolvedOverrides.resolved.reasoningEffort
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

  const syncPayload: LiveSessionConfigSyncPayload = {
    sessionId,
    ...(title !== undefined ? { title: updated.title } : {}),
    ...(resolvedModelToSync !== undefined ? { model: resolvedModelToSync } : {}),
    ...(resolvedEffortToSync !== undefined ? { reasoningEffort: resolvedEffortToSync } : {}),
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
        ...(updated.model ? { model: updated.model } : {}),
        ...(updated.reasoningEffort ? { reasoningEffort: updated.reasoningEffort } : {}),
      },
      liveSynced,
    },
  };
}
