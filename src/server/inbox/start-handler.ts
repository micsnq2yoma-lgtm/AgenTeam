import type { AgentConfig } from '../../shared/types/agent';
import type { RuntimeSource, RuntimeType } from '../../shared/types/runtime';
import { deriveSessionTitle } from '../../shared/sessionTitle';
import {
  claimPreparedSessionForTurnAdmission,
  deleteSession,
  getSessionMetadata,
  saveSessionMetadata,
} from '../SessionStore';
import { createMaterializedSessionMetadata } from '../utils/session-materialization';
import type { SessionSnapshotPermissionPolicy } from '../utils/session-snapshot';
import type { InboxAdmissionResult } from '../session-engine/types';
import type { DispatchGuard } from '../session-core/turn-queue';
import { buildSessionEventPrompt, buildTurnMeta } from './drain-handler';
import {
  parseSessionOverrideFields,
  resolveRuntimeSessionOverrides,
  type SessionReasoningEffortInput,
} from './session-overrides';
import type { PendingInboxMessage } from './types';

export interface FreshSessionStartContext {
  sessionId: string;
  workspacePath: string;
  agent: AgentConfig;
  runtime: RuntimeType;
  runtimeSource?: RuntimeSource;
  managedCodexProviderReady?: boolean;
  permissionPolicy?: SessionSnapshotPermissionPolicy;
  titleOverride?: string;
  runtimeOverride?: RuntimeType | string;
  providerIdOverride?: string;
  modelOverride?: string;
  reasoningEffortOverride?: SessionReasoningEffortInput | string;
  permissionModeOverride?: string;
  employeeId?: string;
}

export type FreshSessionInjector = (
  text: string,
  options: {
    inboxMeta: ReturnType<typeof buildTurnMeta>;
    queueId: string;
    beforeDispatch: DispatchGuard;
  },
) => Promise<InboxAdmissionResult>;

export interface FreshSessionStartResponse {
  accepted: boolean | null;
  unconfirmed?: boolean;
  reason?: string;
  title?: string;
  runtime?: RuntimeType;
  providerId?: string;
  model?: string;
  reasoningEffort?: string;
  permissionMode?: string;
  employeeId?: string;
}

async function rollbackPreparedSession(sessionId: string, messageId: string): Promise<string | undefined> {
  const rollback = await deleteSession(sessionId, {
    kind: 'prepared-materialization-rollback',
    sourceSessionId: messageId,
  });
  if (rollback.deleted || rollback.reason === 'not-found') return undefined;
  return `prepared rollback refused: ${rollback.reason}`;
}

/**
 * Materialize a hidden owned Session and linearize success at Runtime dispatch
 * acceptance. It never waits for terminal output.
 */
export async function handleFreshSessionStart(
  message: PendingInboxMessage,
  context: FreshSessionStartContext,
  inject: FreshSessionInjector,
): Promise<FreshSessionStartResponse> {
  if (
    message.kind !== 'request'
    || !message.messageId
    || ((message.sourceKind ?? 'internal-session') === 'internal-session' && !message.fromSessionId)
    || !message.toSessionId
    || !message.text
  ) {
    return { accepted: false, reason: 'invalid fresh-session request envelope' };
  }
  if (message.toSessionId !== context.sessionId) {
    return { accepted: false, reason: 'target Session identity does not match this Sidecar' };
  }
  if (getSessionMetadata(context.sessionId)) {
    return { accepted: false, reason: 'target Session metadata already exists' };
  }

  const parsedOverrides = parseSessionOverrideFields({
    ...(context.titleOverride !== undefined ? { title: context.titleOverride } : {}),
    ...(context.runtimeOverride !== undefined ? { runtime: context.runtimeOverride } : {}),
    ...(context.providerIdOverride !== undefined ? { providerId: context.providerIdOverride } : {}),
    ...(context.modelOverride !== undefined ? { model: context.modelOverride } : {}),
    ...(context.reasoningEffortOverride !== undefined
      ? { reasoningEffort: context.reasoningEffortOverride }
      : {}),
    ...(context.permissionModeOverride !== undefined
      ? { permissionMode: context.permissionModeOverride }
      : {}),
    ...(context.employeeId !== undefined ? { employeeId: context.employeeId } : {}),
  });
  if (!parsedOverrides.ok) {
    return { accepted: false, reason: parsedOverrides.message };
  }
  const {
    title: explicitTitle,
    runtime: runtimeOverride,
    providerId: providerIdOverride,
    model: modelOverride,
    reasoningEffort: reasoningEffortOverride,
    permissionMode: permissionModeOverride,
    employeeId,
  } = parsedOverrides.overrides;

  const targetRuntime: RuntimeType = runtimeOverride ?? context.runtime;
  const targetRuntimeSource: RuntimeSource | undefined = runtimeOverride !== undefined && runtimeOverride !== context.runtime
    ? (runtimeOverride === 'builtin' ? undefined : 'system-cli')
    : context.runtimeSource;

  const origin = { kind: 'session-inbox', surface: 'session_send' } as const;
  const metadata = createMaterializedSessionMetadata({
    agentDir: context.workspacePath,
    sessionId: context.sessionId,
    scenario: 'desktop',
    agent: context.agent,
    runtimeOverride: targetRuntime,
    runtimeSourceOverride: targetRuntimeSource,
    managedCodexProviderReady: context.managedCodexProviderReady,
    permissionPolicy: context.permissionPolicy,
    title: explicitTitle ?? (deriveSessionTitle(message.text, 40) || 'New Chat'),
    ...(explicitTitle ? { titleSource: 'user' as const } : {}),
    origin,
  });

  if (employeeId) {
    metadata.employeeId = employeeId;
  }

  if (
    runtimeOverride !== undefined
    || providerIdOverride !== undefined
    || modelOverride !== undefined
    || reasoningEffortOverride !== undefined
    || permissionModeOverride !== undefined
  ) {
    const effectiveRuntime = (metadata.runtime ?? targetRuntime) as RuntimeType;
    const resolvedOverrides = resolveRuntimeSessionOverrides({
      runtime: effectiveRuntime,
      currentModel: metadata.model,
      currentReasoningEffort: metadata.reasoningEffort,
      currentPermissionMode: metadata.permissionMode,
      providerId: metadata.providerId,
      providerExecutionIdentity: metadata.providerExecutionIdentity,
      runtimeOverride,
      providerIdOverride,
      modelOverride,
      reasoningEffortOverride,
      permissionModeOverride,
    });
    if (!resolvedOverrides.ok) {
      return { accepted: false, reason: resolvedOverrides.message };
    }
    metadata.runtime = resolvedOverrides.resolved.runtime;
    if (resolvedOverrides.resolved.providerIdChanged) {
      metadata.providerId = resolvedOverrides.resolved.providerId;
    }
    if (resolvedOverrides.resolved.model !== undefined) {
      metadata.model = resolvedOverrides.resolved.model;
    } else if (resolvedOverrides.resolved.modelChanged) {
      delete metadata.model;
    }
    if (resolvedOverrides.resolved.reasoningEffort !== undefined) {
      metadata.reasoningEffort = resolvedOverrides.resolved.reasoningEffort;
    }
    if (resolvedOverrides.resolved.permissionMode !== undefined) {
      metadata.permissionMode = resolvedOverrides.resolved.permissionMode;
    }
    if (resolvedOverrides.resolved.providerRoute !== undefined) {
      metadata.providerRoute = resolvedOverrides.resolved.providerRoute;
    }
    if (resolvedOverrides.resolved.providerExecutionIdentity !== undefined) {
      metadata.providerExecutionIdentity = resolvedOverrides.resolved.providerExecutionIdentity;
    }
  }

  metadata.materializationState = 'prepared';
  metadata.materializationSourceSessionId = message.messageId;
  await saveSessionMetadata(metadata);

  const effectiveReceipt = {
    ...(metadata.title ? { title: metadata.title } : {}),
    ...(runtimeOverride !== undefined && metadata.runtime ? { runtime: metadata.runtime } : {}),
    ...(providerIdOverride !== undefined && metadata.providerId ? { providerId: metadata.providerId } : {}),
    ...(metadata.model ? { model: metadata.model } : {}),
    ...(metadata.reasoningEffort ? { reasoningEffort: metadata.reasoningEffort } : {}),
    ...(permissionModeOverride !== undefined && metadata.permissionMode
      ? { permissionMode: metadata.permissionMode }
      : {}),
    ...(metadata.employeeId ? { employeeId: metadata.employeeId } : {}),
  };

  const beforeDispatch = Object.assign(
    async () => {
      const claim = await claimPreparedSessionForTurnAdmission(
        context.sessionId,
        message.messageId,
        {
          title: metadata.title,
          origin,
          // Session Event requests intentionally keep the existing preview
          // policy; no new preview is synthesized for this feature.
          lastMessagePreview: undefined,
        },
      );
      if (claim.status === 'claimed') return { accepted: true as const };
      if (claim.status === 'already-committed') {
        return { accepted: true as const };
      }
      return { accepted: false as const, error: `prepared admission ${claim.status}` };
    },
    {
      cancel: async () => {
        const rollbackError = await rollbackPreparedSession(context.sessionId, message.messageId);
        if (rollbackError) console.warn(`[inbox/start] ${rollbackError}`);
      },
    },
  );

  try {
    const result = await inject(buildSessionEventPrompt(message), {
      inboxMeta: buildTurnMeta(message),
      queueId: message.messageId,
      beforeDispatch,
    });
    if (!result.dispatchAcceptance) {
      const rollbackError = await rollbackPreparedSession(context.sessionId, message.messageId);
      return {
        accepted: false,
        reason: rollbackError
          ? `Runtime did not expose dispatch acceptance; ${rollbackError}`
          : 'Runtime did not expose dispatch acceptance',
      };
    }
    const acceptance = await result.dispatchAcceptance;
    // Dispatch acceptance is the sole irreversible boundary. Adapter work may
    // still return an error after it has surfaced/persisted the accepted turn;
    // that is a terminal result for this Session, never a creation rejection.
    if (acceptance.accepted) return { accepted: true, ...effectiveReceipt };
    if (result.terminationUnconfirmed) {
      return {
        accepted: null,
        unconfirmed: true,
        reason: result.error ?? acceptance.error ?? 'Runtime dispatch could not be confirmed',
      };
    }
    const rollbackError = await rollbackPreparedSession(context.sessionId, message.messageId);
    return {
      accepted: false,
      reason: rollbackError
        ? `${acceptance.error ?? result.error ?? 'runtime rejected dispatch'}; ${rollbackError}`
        : acceptance.error ?? result.error ?? 'runtime rejected dispatch',
    };
  } catch (error) {
    const committed = getSessionMetadata(context.sessionId);
    if (committed && committed.materializationState !== 'prepared') {
      return {
        accepted: true,
        ...(committed.title ? { title: committed.title } : effectiveReceipt.title ? { title: effectiveReceipt.title } : {}),
        ...(committed.model ? { model: committed.model } : effectiveReceipt.model ? { model: effectiveReceipt.model } : {}),
        ...(committed.reasoningEffort
          ? { reasoningEffort: committed.reasoningEffort }
          : effectiveReceipt.reasoningEffort
            ? { reasoningEffort: effectiveReceipt.reasoningEffort }
            : {}),
      };
    }
    const reason = error instanceof Error ? error.message : String(error);
    const rollbackError = await rollbackPreparedSession(context.sessionId, message.messageId);
    return {
      accepted: false,
      reason: rollbackError ? `${reason}; ${rollbackError}` : reason,
    };
  }
}
