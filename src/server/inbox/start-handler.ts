import { basename, isAbsolute } from 'node:path';
import type { AgentConfig } from '../../shared/types/agent';
import type { RuntimeSource, RuntimeType } from '../../shared/types/runtime';
import { deriveSessionTitle } from '../../shared/sessionTitle';
import { workspacePathsEqual } from '../../shared/workspacePath';
import {
  claimPreparedSessionForTurnAdmission,
  deleteSession,
  getSessionMetadata,
  saveSessionMetadata,
} from '../SessionStore';
import { applyAuthoritativeRuntimeBinding } from '../types/session';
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

export interface TemporaryDispatchIsolationContext {
  mode: 'isolated-write';
  worktreePath: string;
  primaryWorkspacePath: string;
  leaseOwnerId: string;
  trustedInternalHost: boolean;
}

export interface FreshSessionStartContext {
  temporaryDispatch?: boolean;
  temporaryDispatchIsolation?: TemporaryDispatchIsolationContext;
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
  resolveProviderApiProtocol?: (providerId: string) => 'anthropic' | 'openai' | undefined;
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
  runtimeSource?: RuntimeSource;
  providerId?: string;
  model?: string;
  reasoningEffort?: string;
  permissionMode?: string;
  employeeId?: string;
}

const MANAGED_DISPATCH_WORKTREE_LEAF_RE = /^agenteam-[0-9a-f]{32}$/i;

export function isManagedDispatchWorktreeLeaf(worktreePath: string): boolean {
  const normalized = worktreePath.replace(/[\\/]+$/, '');
  if (!normalized || !isAbsolute(normalized)) return false;
  const leaf = basename(normalized.replace(/\\/g, '/'));
  return MANAGED_DISPATCH_WORKTREE_LEAF_RE.test(leaf);
}

export function isApprovedTemporaryReadOnlyMode(
  runtime: RuntimeType,
  permissionMode: string | undefined,
): boolean {
  if (!permissionMode) return false;
  if (runtime === 'codex') {
    return permissionMode === 'suggest' || permissionMode === 'read-only-unattended';
  }
  return permissionMode === 'plan';
}

function validateManagedIsolatedWriteContext(
  isolation: TemporaryDispatchIsolationContext | undefined,
  input: {
    messageId: string;
    contextWorkspacePath: string;
    metadataAgentDir: string;
  },
): string | undefined {
  if (!isolation || isolation.mode !== 'isolated-write') {
    return 'Temporary dispatch requires an approved read-only target or managed isolated-write worktree';
  }
  if (isolation.trustedInternalHost !== true) {
    return 'Temporary isolated-write dispatch requires a trusted internal host caller';
  }
  if (!isolation.leaseOwnerId || isolation.leaseOwnerId !== input.messageId) {
    return 'Temporary isolated-write dispatch lease owner does not match this dispatch message';
  }
  if (
    !isolation.worktreePath
    || !isolation.primaryWorkspacePath
    || !isAbsolute(isolation.worktreePath)
    || !isAbsolute(isolation.primaryWorkspacePath)
  ) {
    return 'Temporary isolated-write dispatch requires absolute worktree and primary workspace paths';
  }
  if (workspacePathsEqual(isolation.worktreePath, isolation.primaryWorkspacePath)) {
    return 'Temporary isolated-write dispatch cannot target the primary workspace';
  }
  if (
    !workspacePathsEqual(isolation.worktreePath, input.contextWorkspacePath)
    || !workspacePathsEqual(isolation.worktreePath, input.metadataAgentDir)
  ) {
    return 'Temporary isolated-write dispatch target directory must match the managed worktree lease';
  }
  if (!isManagedDispatchWorktreeLeaf(isolation.worktreePath)) {
    return 'Temporary isolated-write dispatch target is not a managed dispatch worktree';
  }
  return undefined;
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

  // Materialize the source identity first; resolver outputs below own the
  // target runtime/source projection so source-runtime permission semantics
  // and provider protocol cleaning stay authoritative.
  const origin = { kind: 'session-inbox', surface: 'session_send' } as const;
  const metadata = createMaterializedSessionMetadata({
    agentDir: context.workspacePath,
    sessionId: context.sessionId,
    scenario: 'desktop',
    agent: context.agent,
    runtimeOverride: context.runtime,
    runtimeSourceOverride: context.runtimeSource,
    managedCodexProviderReady: context.managedCodexProviderReady,
    permissionPolicy: context.permissionPolicy,
    title: explicitTitle ?? (deriveSessionTitle(message.text, 40) || 'New Chat'),
    ...(explicitTitle ? { titleSource: 'user' as const } : {}),
    origin,
  });

  if (employeeId) {
    metadata.employeeId = employeeId;
  }

  let runtimeSourceChanged = false;
  let permissionModeChanged = false;
  if (
    runtimeOverride !== undefined
    || providerIdOverride !== undefined
    || modelOverride !== undefined
    || reasoningEffortOverride !== undefined
    || permissionModeOverride !== undefined
  ) {
    const resolvedOverrides = resolveRuntimeSessionOverrides({
      runtime: context.runtime,
      currentRuntimeSource: context.runtimeSource,
      currentModel: metadata.model,
      currentReasoningEffort: metadata.reasoningEffort,
      currentPermissionMode: metadata.permissionMode,
      providerId: metadata.providerId,
      providerExecutionIdentity: metadata.providerExecutionIdentity,
      providerApiProtocol: (runtimeOverride ?? context.runtime) === 'builtin'
        ? context.resolveProviderApiProtocol?.(providerIdOverride ?? metadata.providerId ?? '')
        : undefined,
      runtimeOverride,
      providerIdOverride,
      modelOverride,
      reasoningEffortOverride,
      permissionModeOverride,
    });
    if (!resolvedOverrides.ok) {
      return { accepted: false, reason: resolvedOverrides.message };
    }
    const resolved = resolvedOverrides.resolved;
    runtimeSourceChanged = resolved.runtimeSourceChanged;
    permissionModeChanged = resolved.permissionModeChanged;
    if (
      resolved.runtime === 'codex'
      && resolved.runtimeSource === 'managed-provider'
      && context.managedCodexProviderReady === false
    ) {
      return { accepted: false, reason: 'Managed Codex provider is not ready' };
    }
    metadata.runtime = resolved.runtime;
    if (resolved.runtimeSource !== undefined) {
      metadata.runtimeSource = resolved.runtimeSource;
    } else {
      delete metadata.runtimeSource;
    }
    if (resolved.providerIdChanged) {
      if (resolved.providerId !== undefined) {
        metadata.providerId = resolved.providerId;
      } else {
        delete metadata.providerId;
      }
    }
    if (resolved.model !== undefined) {
      metadata.model = resolved.model;
    } else if (resolved.modelChanged) {
      delete metadata.model;
    }
    if (resolved.reasoningEffort !== undefined) {
      metadata.reasoningEffort = resolved.reasoningEffort;
    } else if (resolved.reasoningEffortChanged) {
      delete metadata.reasoningEffort;
    }
    if (resolved.permissionMode !== undefined) {
      metadata.permissionMode = resolved.permissionMode;
    } else if (resolved.permissionModeChanged) {
      delete metadata.permissionMode;
    }
    const identityProjectionChanged = resolved.runtimeChanged
      || resolved.runtimeSourceChanged
      || resolved.providerIdChanged;
    if (resolved.providerRoute !== undefined) {
      metadata.providerRoute = resolved.providerRoute;
    } else if (identityProjectionChanged || resolved.modelChanged) {
      delete metadata.providerRoute;
    }
    if (resolved.providerExecutionIdentity !== undefined) {
      metadata.providerExecutionIdentity = resolved.providerExecutionIdentity;
    } else if (identityProjectionChanged || resolved.modelChanged) {
      delete metadata.providerExecutionIdentity;
    }
    // Recompute the authoritative runtimeBinding from the final resolved
    // target fields using the exact same helper as `createSessionMetadata`, so
    // read-side normalization and Rust runtime_identity never fall back to the
    // pre-override source binding.
    delete metadata.runtimeBinding;
    delete metadata.runtimeBindingCompatibility;
    const bindingResolution = applyAuthoritativeRuntimeBinding(metadata);
    if (bindingResolution.status === 'incompatible') {
      return {
        accepted: false,
        reason: bindingResolution.compatibility.message,
      };
    }
  }

  if (context.temporaryDispatch) {
    const effectiveRuntime = metadata.runtime ?? context.runtime;
    if (
      employeeId
      || metadata.employeeId
      || !modelOverride
      || metadata.model !== modelOverride
      || !providerIdOverride
      || metadata.providerId !== providerIdOverride
      || metadata.reasoningEffort !== reasoningEffortOverride
      || !permissionModeOverride
      || metadata.permissionMode !== permissionModeOverride
    ) {
      return { accepted: false, reason: 'Temporary dispatch requires the exact approved target configuration' };
    }
    const isReadOnly = isApprovedTemporaryReadOnlyMode(effectiveRuntime, metadata.permissionMode);
    if (!isReadOnly) {
      const isolationError = validateManagedIsolatedWriteContext(context.temporaryDispatchIsolation, {
        messageId: message.messageId,
        contextWorkspacePath: context.workspacePath,
        metadataAgentDir: metadata.agentDir,
      });
      if (isolationError) {
        return { accepted: false, reason: isolationError };
      }
    }
    metadata.hidden = true;
    metadata.ephemeral = true;
    metadata.sessionKind = 'ephemeral';
  }
  metadata.materializationState = 'prepared';
  metadata.materializationSourceSessionId = message.messageId;
  await saveSessionMetadata(metadata);

  const effectiveReceipt = {
    ...(metadata.title ? { title: metadata.title } : {}),
    ...(runtimeOverride !== undefined && metadata.runtime ? { runtime: metadata.runtime } : {}),
    ...(runtimeSourceChanged && metadata.runtimeSource ? { runtimeSource: metadata.runtimeSource } : {}),
    ...(providerIdOverride !== undefined && metadata.providerId ? { providerId: metadata.providerId } : {}),
    ...(metadata.model ? { model: metadata.model } : {}),
    ...(metadata.reasoningEffort ? { reasoningEffort: metadata.reasoningEffort } : {}),
    ...((permissionModeOverride !== undefined || permissionModeChanged) && metadata.permissionMode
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
