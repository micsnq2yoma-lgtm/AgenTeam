import type { AgentConfig } from '../../shared/types/agent';
import {
  isPermissionModeForRuntimeIdentity,
  type RuntimeBackedProviderIdentity,
} from '../../shared/providerExecution';
import type { RuntimeSource, RuntimeType } from '../../shared/types/runtime';
import {
  createSession,
  deleteSession,
  getSessionMetadata,
  publishSessionForHandoff,
  updateSessionMetadata,
} from '../SessionStore';
import {
  assertUniqueEmployeeNameForSessionRename,
  DuplicateEmployeeNameError,
  findEmployeeByActiveSessionId,
  rebindEmployeeForContinuationSession,
  syncEmployeeConfigForSession,
  syncEmployeeNameForSession,
  type EmployeeConfigSyncReceipt,
} from '../employees/employee-store';
import type { SessionMetadata } from '../types/session';
import { cancellableFetch } from '../utils/cancellation';
import { managementRequestHeaders } from '../utils/management-api-client';
import {
  continuationBirthFields,
  snapshotForForkedSession,
  snapshotForOwnedSession,
  type SessionSnapshotPermissionPolicy,
} from '../utils/session-snapshot';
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

export type SessionUpdateActivityState =
  | 'idle'
  | 'running'
  | 'waiting_user_action'
  | 'starting'
  | 'background'
  | 'unavailable';

export interface AdminSessionUpdateDeps {
  currentSessionId: string;
  isSystemMaintenanceSession: (meta: SessionMetadata) => boolean;
  resolveBaselineSnapshot: (meta: SessionMetadata) => {
    agent?: AgentConfig;
    managedCodexProviderReady?: boolean;
    permissionPolicy?: SessionSnapshotPermissionPolicy;
    providerApiProtocol?: 'anthropic' | 'openai';
  };
  /** Optional provider-protocol lookup for an explicit providerId target. */
  resolveProviderApiProtocol?: (providerId: string | undefined) => 'anthropic' | 'openai' | undefined;
  syncCurrentSidecar: (payload: LiveSessionConfigSyncPayload) => Promise<boolean>;
  /**
   * Activity probe used before a cross-runtime continuation. Fail closed: a
   * missing dependency, thrown error, null, or unknown state rejects the
   * switch instead of mutating/publishing runtime identity mid-turn.
   */
  getSessionActivity?: (sessionId: string) => Promise<SessionUpdateActivityState | string | null>;
  /**
   * Global invalidation for desktop surfaces. Cross-runtime continuation also
   * notifies the newly created continuation Session so the sidebar and task
   * center discover it immediately.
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
    runtimeSource?: RuntimeSource;
    providerId?: string;
    model?: string;
    reasoningEffort?: string;
    permissionMode?: string;
  };
  liveSynced?: boolean;
  runtimeChanged?: boolean;
  runtimeSourceChanged?: boolean;
  /** Present when a cross-runtime switch created a continuation Session. */
  continuationOf?: { sessionId: string; at: string };
  previousSessionId?: string;
  employeeSync?: EmployeeConfigSyncReceipt;
  code?: string;
  error?: string;
}

type ActivityProbe =
  | { kind: 'idle' }
  | { kind: 'busy'; state: string }
  | { kind: 'unavailable'; reason: string };

async function probeSessionIdle(
  deps: AdminSessionUpdateDeps,
  sessionId: string,
): Promise<ActivityProbe> {
  if (typeof deps.getSessionActivity !== 'function') {
    return { kind: 'unavailable', reason: 'activity_probe_dependency_missing' };
  }
  let state: string | null | undefined;
  try {
    state = await deps.getSessionActivity(sessionId);
  } catch (error) {
    return {
      kind: 'unavailable',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (state === 'idle') return { kind: 'idle' };
  if (
    state === 'running'
    || state === 'waiting_user_action'
    || state === 'starting'
    || state === 'background'
  ) {
    return { kind: 'busy', state };
  }
  return {
    kind: 'unavailable',
    reason: state === null || state === undefined
      ? 'activity_state_null'
      : `activity_state_unknown:${String(state)}`,
  };
}

function busyResponse(
  sessionId: string,
  state: string,
): { status: number; response: AdminSessionUpdateResponse } {
  return {
    status: 409,
    response: {
      success: false,
      code: 'session_running_runtime_switch_rejected',
      error: `Cannot switch runtime while Session '${sessionId}' is '${state}'. Wait until it is idle and retry.`,
    },
  };
}

function unavailableResponse(
  sessionId: string,
  reason: string,
): { status: number; response: AdminSessionUpdateResponse } {
  return {
    status: 503,
    response: {
      success: false,
      code: 'session_activity_unavailable',
      error: `Cannot verify Session '${sessionId}' is idle before switching runtime (${reason}); retry when the Session activity can be observed.`,
    },
  };
}

function toSessionResponse(meta: SessionMetadata): NonNullable<AdminSessionUpdateResponse['session']> {
  return {
    id: meta.id,
    title: meta.title,
    ...(meta.titleSource ? { titleSource: meta.titleSource } : {}),
    ...(meta.runtime ? { runtime: meta.runtime } : {}),
    ...(meta.runtimeSource ? { runtimeSource: meta.runtimeSource } : {}),
    ...(meta.providerId ? { providerId: meta.providerId } : {}),
    ...(meta.model ? { model: meta.model } : {}),
    ...(meta.reasoningEffort ? { reasoningEffort: meta.reasoningEffort } : {}),
    ...(meta.permissionMode ? { permissionMode: meta.permissionMode } : {}),
  };
}

async function rollbackContinuation(sessionId: string): Promise<void> {
  try {
    await deleteSession(sessionId, { kind: 'user-delete' });
  } catch (error) {
    console.warn(`[session-update] failed to roll back continuation Session ${sessionId}:`, error);
  }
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

  const checkUniqueRename = (targetSessionId: string, nextTitle: string | undefined) => {
    if (nextTitle === undefined) return null;
    try {
      assertUniqueEmployeeNameForSessionRename(targetSessionId, nextTitle);
      return null;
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
  };

  let updated: SessionMetadata | null = null;
  let resolvedRuntimeSwitched = false;
  let resolvedRuntimeSourceSwitched = false;
  let resolvedProviderIdToSync: string | undefined;
  let resolvedModelToSync: string | undefined;
  let resolvedEffortToSync: string | undefined;
  let resolvedPermissionModeToSync: string | undefined;
  let sawExistingSession = false;
  let sawSnapshotCasChange = false;
  let sameRuntimeEmployeeSync: EmployeeConfigSyncReceipt | undefined;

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

    const baselineInfo = deps.resolveBaselineSnapshot(existingMeta);
    const baseSnapshot = existingMeta.configSnapshotAt || !baselineInfo.agent
      ? undefined
      : snapshotForOwnedSession(baselineInfo.agent, {
          runtimeOverride: existingMeta.runtime as RuntimeType | undefined,
          managedCodexProviderReady: baselineInfo.managedCodexProviderReady,
          permissionPolicy: baselineInfo.permissionPolicy,
        });

    const existingRuntime = (existingMeta.runtime ?? baseSnapshot?.runtime ?? 'builtin') as RuntimeType;
    const currentRuntimeSource = existingMeta.runtimeSource ?? baseSnapshot?.runtimeSource;
    const currentModel = existingMeta.model ?? baseSnapshot?.model;
    const currentReasoningEffort = existingMeta.reasoningEffort ?? baseSnapshot?.reasoningEffort;
    const currentPermissionMode = existingMeta.permissionMode ?? baseSnapshot?.permissionMode;
    const currentProviderId = existingMeta.providerId ?? baseSnapshot?.providerId;
    const currentProviderExecutionIdentity =
      existingMeta.providerExecutionIdentity ?? baseSnapshot?.providerExecutionIdentity;

    const protocolProviderId = providerIdOverride ?? currentProviderId;
    const providerApiProtocol = deps.resolveProviderApiProtocol?.(protocolProviderId)
      ?? baselineInfo.providerApiProtocol;

    const resolvedOverrides = resolveRuntimeSessionOverrides({
      runtime: existingRuntime,
      currentRuntimeSource,
      runtimeBinding: existingMeta.runtimeBinding ?? baseSnapshot?.runtimeBinding,
      activeTarget: existingMeta.activeTarget ?? null,
      currentModel,
      currentReasoningEffort,
      currentPermissionMode,
      providerId: currentProviderId,
      providerExecutionIdentity: currentProviderExecutionIdentity,
      providerApiProtocol,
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
    const resolved = resolvedOverrides.resolved;

    // Target permission must be valid for the exact target execution identity
    // (including managed Codex's provider-level restriction on `full-auto`).
    if (
      resolved.permissionMode !== undefined
      && !isPermissionModeForRuntimeIdentity(
        resolved.permissionMode,
        resolved.runtime,
        resolved.runtimeSource,
      )
    ) {
      return {
        status: 400,
        response: {
          success: false,
          code: 'invalid_permission_mode',
          error: `permissionMode '${resolved.permissionMode}' is not valid for runtime '${resolved.runtime}'${resolved.runtimeSource === 'managed-provider' ? ' (managed-provider)' : ''}`,
        },
      };
    }

    const crossRuntimeSwitch = resolved.runtimeChanged || resolved.runtimeSourceChanged;
    // `undefined` keeps the Employee value when the Session carries no
    // permission mode and none was explicitly changed; `null` is reserved for
    // an explicit clear of a previously resolved mode.
    const resolvedEmployeePermissionMode: string | null | undefined =
      resolved.permissionMode !== undefined || resolved.permissionModeChanged
        ? (resolved.permissionMode ?? null)
        : undefined;

    if (crossRuntimeSwitch) {
      if (
        resolved.runtime === 'codex'
        && resolved.runtimeSource === 'managed-provider'
        && baselineInfo.managedCodexProviderReady === false
      ) {
        return {
          status: 400,
          response: {
            success: false,
            code: 'managed_codex_not_ready',
            error: 'Managed Codex provider is not ready; configure/log in to Codex before switching this Session to managed-provider.',
          },
        };
      }
      if (resolved.runtime === 'codex' && resolved.runtimeSource === 'managed-provider' && !resolved.model) {
        return {
          status: 400,
          response: {
            success: false,
            code: 'invalid_model',
            error: 'Managed Codex requires a non-empty model; provide --model.',
          },
        };
      }

      // Fail-closed activity gate BEFORE any side effect (session birth / rebind).
      const firstProbe = await probeSessionIdle(deps, sessionId);
      if (firstProbe.kind === 'busy') return busyResponse(sessionId, firstProbe.state);
      if (firstProbe.kind === 'unavailable') {
        return unavailableResponse(sessionId, firstProbe.reason);
      }

      const duplicate = checkUniqueRename(sessionId, title);
      if (duplicate) return duplicate as { status: number; response: AdminSessionUpdateResponse };

      const nowIso = new Date().toISOString();
      const forked = snapshotForForkedSession(existingMeta, baseSnapshot);
      const {
        runtimeBinding: _predecessorBinding,
        runtimeBindingCompatibility: _predecessorCompatibility,
        ...forkBase
      } = forked;

      const managedTargetIdentity: RuntimeBackedProviderIdentity | undefined =
        resolved.runtime === 'codex' && resolved.runtimeSource === 'managed-provider'
          ? (resolved.providerExecutionIdentity
              ?? (currentProviderExecutionIdentity?.kind === 'runtime-backed-provider'
                && currentProviderExecutionIdentity.providerId === 'codex-sub'
                && currentProviderExecutionIdentity.runtimeSource === 'managed-provider'
                && currentProviderExecutionIdentity.model === resolved.model
                && resolved.model
                ? currentProviderExecutionIdentity
                : undefined))
          : undefined;

      const continuationEmployeeId = existingMeta.employeeId
        ?? findEmployeeByActiveSessionId(existingMeta.id, { readOnly: true })?.id;
      const continuationSnapshot: Partial<SessionMetadata> = {
        ...forkBase,
        runtime: resolved.runtime,
        runtimeSource: resolved.runtimeSource,
        providerId: resolved.providerId,
        model: resolved.model,
        reasoningEffort: resolved.reasoningEffort,
        permissionMode: resolved.permissionMode,
        providerRoute: resolved.providerRoute,
        providerExecutionIdentity: managedTargetIdentity,
        // Preserve product ownership facts so the continuation keeps its
        // Employee persona/guardrails and product origin projection.
        origin: existingMeta.origin,
        employeeId: continuationEmployeeId,
        // Cross-runtime continuation never projects predecessor env/secrets.
        providerEnvJson: undefined,
        configSnapshotAt: nowIso,
        ...continuationBirthFields(existingMeta, nowIso),
      };
      // Strip stale keys that either do not belong on a fresh target-runtime
      // Session or would let Rust reuse the predecessor's active target.
      delete continuationSnapshot.activeTarget;
      delete continuationSnapshot.sdkSessionId;
      delete continuationSnapshot.runtimeSessionId;
      delete continuationSnapshot.runtimeBinding;
      delete continuationSnapshot.runtimeBindingCompatibility;
      delete continuationSnapshot.providerEnvJson;
      if (continuationSnapshot.runtimeSource === undefined) delete continuationSnapshot.runtimeSource;
      if (continuationSnapshot.providerId === undefined) delete continuationSnapshot.providerId;
      if (continuationSnapshot.model === undefined) delete continuationSnapshot.model;
      if (continuationSnapshot.reasoningEffort === undefined) delete continuationSnapshot.reasoningEffort;
      if (continuationSnapshot.permissionMode === undefined) delete continuationSnapshot.permissionMode;
      if (continuationSnapshot.providerRoute === undefined) delete continuationSnapshot.providerRoute;
      if (continuationSnapshot.providerExecutionIdentity === undefined) {
        delete continuationSnapshot.providerExecutionIdentity;
      }
      if (title !== undefined) {
        continuationSnapshot.title = title;
        continuationSnapshot.titleSource = 'user';
      }
      if (continuationSnapshot.origin === undefined) delete continuationSnapshot.origin;
      if (continuationSnapshot.employeeId === undefined) delete continuationSnapshot.employeeId;

      const created = await createSession(existingMeta.agentDir, continuationSnapshot);
      let published = false;
      try {
        published = await publishSessionForHandoff(created.id);
      } catch (error) {
        console.warn('[session-update] continuation publish failed:', error);
        published = false;
      }
      if (!published) {
        await rollbackContinuation(created.id);
        return {
          status: 503,
          response: {
            success: false,
            code: 'continuation_publish_failed',
            error: 'Failed to publish the continuation Session baseline; the original Session was left unchanged.',
          },
        };
      }

      // Re-probe immediately before committing the employee rebind. If the
      // predecessor started working while the continuation was published,
      // roll the continuation back and leave predecessor/employees untouched.
      const finalProbe = await probeSessionIdle(deps, sessionId);
      if (finalProbe.kind === 'busy') {
        await rollbackContinuation(created.id);
        return busyResponse(sessionId, finalProbe.state);
      }
      if (finalProbe.kind === 'unavailable') {
        await rollbackContinuation(created.id);
        return unavailableResponse(sessionId, finalProbe.reason);
      }

      let employeeSync: EmployeeConfigSyncReceipt;
      try {
        employeeSync = await rebindEmployeeForContinuationSession(
          sessionId,
          created.id,
          {
            runtime: resolved.runtime,
            runtimeSource: resolved.runtimeSource,
            providerId: resolved.providerId,
            model: resolved.model,
            reasoningEffort: resolved.reasoningEffort,
            ...(resolvedEmployeePermissionMode !== undefined
              ? { permissionMode: resolvedEmployeePermissionMode }
              : {}),
            ...(title !== undefined ? { title: created.title } : {}),
          },
        );
      } catch (error) {
        employeeSync = {
          ok: false,
          matched: 0,
          updatedIds: [],
          error: error instanceof Error ? error.message : String(error),
        };
      }
      if (!employeeSync.ok) {
        await rollbackContinuation(created.id);
        return {
          status: 500,
          response: {
            success: false,
            code: 'employee_rebind_failed',
            error: `Failed to rebind bound Employee(s) to the continuation Session: ${employeeSync.error ?? 'unknown error'}. Original Session was left unchanged.`,
            employeeSync,
          },
        };
      }

      if (employeeSync.nameSyncWarning) {
        console.warn(
          '[session-update] employee name sync during continuation rebind skipped:',
          employeeSync.nameSyncWarning,
        );
      }

      // Invalidate both the unchanged predecessor row and the new continuation
      // row so the sidebar/task center surfaces the continuation bound to the
      // target runtime. The predecessor's open Tab keeps its true old runtime.
      for (const targetMeta of [existingMeta, created]) {
        try {
          await deps.notifySessionMetadataChanged({
            sessionId: targetMeta.id,
            agentDir: targetMeta.agentDir,
            title: targetMeta.title,
          });
        } catch (error) {
          console.warn('[session-update] metadata invalidation not delivered:', error);
        }
      }

      return {
        status: 200,
        response: {
          success: true,
          session: toSessionResponse(created),
          liveSynced: false,
          runtimeChanged: resolved.runtimeChanged,
          runtimeSourceChanged: resolved.runtimeSourceChanged,
          previousSessionId: existingMeta.id,
          continuationOf: { sessionId: existingMeta.id, at: nowIso },
          employeeSync,
        },
      };
    }

    // ---------- Same-runtime (or title-only) update ----------
    const nowIso = new Date().toISOString();
    const updates: Record<string, unknown> = {};
    if (title !== undefined) {
      updates.title = title;
      updates.titleSource = 'user';
    }

    const snapshotPayload: {
      runtime?: RuntimeType;
      runtimeSource?: RuntimeSource | null;
      providerId?: string | null;
      model?: string | null;
      reasoningEffort?: string;
      permissionMode?: string | null;
      providerRoute?: SessionMetadata['providerRoute'] | null;
      providerExecutionIdentity?: SessionMetadata['providerExecutionIdentity'] | null;
    } = {};

    if (resolved.providerIdChanged) {
      snapshotPayload.providerId = resolved.providerId ?? null;
    }
    if (resolved.modelChanged) {
      snapshotPayload.model = resolved.model ?? null;
    }
    if (resolved.reasoningEffortChanged && resolved.reasoningEffort !== undefined) {
      snapshotPayload.reasoningEffort = resolved.reasoningEffort;
    }
    if (resolved.permissionModeChanged) {
      snapshotPayload.permissionMode = resolved.permissionMode ?? null;
    }
    if (resolved.providerRoute !== undefined) {
      snapshotPayload.providerRoute = resolved.providerRoute;
    } else if (resolved.providerIdChanged) {
      snapshotPayload.providerRoute = null;
    }
    if (resolved.providerExecutionIdentity !== undefined) {
      snapshotPayload.providerExecutionIdentity = resolved.providerExecutionIdentity;
    } else if (resolved.providerIdChanged) {
      snapshotPayload.providerExecutionIdentity = null;
    }

    const configFieldsChanged = Object.keys(snapshotPayload).length > 0;
    if (configFieldsChanged) {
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
    const duplicate = checkUniqueRename(sessionId, title);
    if (duplicate) return duplicate as { status: number; response: AdminSessionUpdateResponse };
    updated = await updateSessionMetadata(
      sessionId,
      updates,
      current => current.configSnapshotAt === expectedConfigSnapshotAt,
    );
    if (updated) {
      if (title !== undefined) {
        try {
          syncEmployeeNameForSession(sessionId, updated.title);
        } catch (error) {
          console.warn('[session-update] employee name sync failed:', error);
        }
      }
      if (configFieldsChanged) {
        // Same resolved target/permission result as the Session. `null`
        // explicitly clears an employee permissionMode that the Session no
        // longer carries; undefined is never passed for permissionMode here.
        sameRuntimeEmployeeSync = await syncEmployeeConfigForSession(sessionId, {
          runtime: resolved.runtime,
          runtimeSource: resolved.runtimeSource,
          providerId: resolved.providerId,
          model: resolved.model,
          reasoningEffort: resolved.reasoningEffort,
          ...(resolvedEmployeePermissionMode !== undefined
            ? { permissionMode: resolvedEmployeePermissionMode }
            : {}),
        });
        if (!sameRuntimeEmployeeSync.ok) {
          console.warn(
            `[session-update] employee config sync failed for Session ${sessionId}: ${sameRuntimeEmployeeSync.error ?? 'unknown error'}`,
          );
        }
      }
      resolvedRuntimeSwitched = false;
      resolvedRuntimeSourceSwitched = false;
      resolvedProviderIdToSync = resolved.providerIdChanged ? resolved.providerId : undefined;
      resolvedModelToSync = resolved.modelChanged ? resolved.model : undefined;
      resolvedEffortToSync = resolved.reasoningEffortChanged ? resolved.reasoningEffort : undefined;
      resolvedPermissionModeToSync = resolved.permissionModeChanged ? resolved.permissionMode : undefined;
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

  try {
    await deps.notifySessionMetadataChanged({
      sessionId,
      agentDir: updated.agentDir,
      title: updated.title,
    });
  } catch (error) {
    console.warn('[session-update] metadata invalidation not delivered:', error);
  }

  // The Node sidecar `/api/session/sync-config` path only consumes title,
  // model, and reasoningEffort. providerId / permissionMode / runtime changes
  // are persisted for the next turn/reopen via metadata and are NOT reported
  // as live-synced. When a non-hot field changed, skip the partial live push.
  const nonHotRequested = resolvedProviderIdToSync !== undefined
    || resolvedPermissionModeToSync !== undefined
    || resolvedRuntimeSwitched
    || resolvedRuntimeSourceSwitched;
  const hotPayload: LiveSessionConfigSyncPayload = { sessionId };
  let hasHotField = false;
  if (title !== undefined) {
    hotPayload.title = updated.title;
    hasHotField = true;
  }
  if (resolvedModelToSync !== undefined) {
    hotPayload.model = resolvedModelToSync;
    hasHotField = true;
  }
  if (resolvedEffortToSync !== undefined) {
    hotPayload.reasoningEffort = resolvedEffortToSync;
    hasHotField = true;
  }

  let liveSynced = false;
  if (!nonHotRequested && hasHotField) {
    if (deps.currentSessionId && deps.currentSessionId === sessionId) {
      liveSynced = await deps.syncCurrentSidecar(hotPayload).catch(() => false);
    } else {
      liveSynced = await syncRemoteSidecarConfig(hotPayload);
    }
  }

  return {
    status: 200,
    response: {
      success: true,
      session: toSessionResponse(updated),
      liveSynced,
      ...(sameRuntimeEmployeeSync ? { employeeSync: sameRuntimeEmployeeSync } : {}),
    },
  };
}
