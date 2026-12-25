import { randomUUID } from 'node:crypto';
import { interruptCurrentResponse } from '../agent-session';
import {
  getActiveRuntimeSource,
  getActiveRuntimeType,
  hasPendingExternalAskUserQuestion,
  hasPendingExternalPlanApproval,
  isExternalSessionActive,
  popLastUserMessageForRetry,
  prewarmExternalSession,
  restoreExternalSessionState,
  shouldUseExternalRuntime,
  updateExternalRuntimeConfig,
} from '../runtimes/external-session';
import { prepareDesktopQuery } from './query-reminder';
import { attachContinuationHandoff } from './continuation-handoff';
import { memoryRefreshTracker, type MemoryRefreshObservation } from './memory-refresh';
import { appendMemoryRefresh } from '../../shared/memoryRefresh';
import { createBuiltinSessionEngine } from './builtin-adapter';
import { createExternalSessionEngine } from './external-adapter';
import type { ExternalRuntimeConfigPatch } from '../runtimes/types';
import type {
  ExternalConfigSource,
  ExternalConfigUpdateResult,
} from '../runtimes/external-session';
import { isPermissionModeForRuntimeIdentity } from '../../shared/providerExecution';
import type { CapabilityOperationResult, SessionEngine, SessionEngineKind } from './types';
import type { TurnOwner } from '../session-core/turn-queue';
import { managementApi } from '../utils/management-api-client';
import { cancelTaskSessionBirth } from './task-session-birth';
import { notifySessionActivityTransition } from './activity-reporter';
import { getSessionMetadata, updateSessionMetadata } from '../SessionStore';
import { createManagementPeerReviewClient } from '../peer-review/rust-client';
import {
  acknowledgePeerReviewReminderAfterTurn,
  prepareUserTurnWithPeerReviewReminder,
} from '../peer-review/session-sync';
import { parseStrictImPeerReviewDecision } from '../peer-review/im-adapter';
import {
  extractPeerReviewOutboxHeader,
  getPeerReviewImDecisionHandler,
} from '../peer-review/decision-bridge';
import { mirrorIfChannelBound } from '../utils/im-mirror';
import type { SessionMetadata } from '../types/session';
import {
  legacyMetadataFromExecutionTarget,
  type ExecutionTarget,
  type NativeThreadMap,
} from '../../shared/executionTarget';

/** Deliver a workspace instruction change notice with the first admitted turn after it. */
async function withMemoryRefresh<T>(
  workspacePath: string | undefined,
  attach: (observation: MemoryRefreshObservation) => Promise<T>,
  admitted: (result: T) => boolean,
): Promise<T> {
  const observation = memoryRefreshTracker.observe(workspacePath);
  let result: T;
  try {
    result = await attach(observation);
  } catch (error) {
    observation.release();
    throw error;
  }
  if (admitted(result)) observation.commit();
  else observation.release();
  return result;
}

function queryFacade(engine:SessionEngine):SessionEngine {
  return {...engine,
    async sendDesktopMessage(request) {
      // A retry replays the notice stored with the original query.
      const send = async (observation?: MemoryRefreshObservation) => {
        const withHandoff = await attachContinuationHandoff(request);
        const prepared = await prepareDesktopQuery(observation?.notice
          ? { ...withHandoff, queryMemoryRefresh: observation.notice }
          : withHandoff);

        let pendingRunId: string | undefined;
        let injectedCursorKey: string | undefined;
        const rustClient = createManagementPeerReviewClient();
        const sessionMeta = getSessionMetadata(request.sessionId);
        if (sessionMeta?.pendingPeerReviewReminderRunId) {
          const run = await rustClient
            .getRun(sessionMeta.pendingPeerReviewReminderRunId)
            .catch(() => null);
          const reminderPrep = prepareUserTurnWithPeerReviewReminder({
            sessionMeta,
            userText: prepared.request.text,
            run,
          });
          if (reminderPrep.injected && run) {
            pendingRunId = run.runId;
            injectedCursorKey = reminderPrep.cursorKey;
            prepared.request = {
              ...prepared.request,
              text: reminderPrep.promptText,
              desktopQuery: {
                ...(prepared.request.desktopQuery ?? { visibleText: request.text }),
                visibleText: prepared.request.desktopQuery?.visibleText ?? request.text,
              },
            };
          }
        }

        const result = await engine.sendDesktopMessage(prepared.request);
        if (result.success && pendingRunId && injectedCursorKey) {
          await acknowledgePeerReviewReminderAfterTurn({
            sessionId: request.sessionId,
            cursorKey: injectedCursorKey,
            runId: pendingRunId,
            consumedOutboxId: request.peerReviewOutboxRef?.outboxId,
            dispatchMessageId: result.queueId,
            updateMetadata: updateSessionMetadata,
            ackOutbox: (id, body) => rustClient.ackOutbox(id, body),
          }).catch(() => undefined);
        } else if (result.success && request.peerReviewOutboxRef) {
          await rustClient
            .ackOutbox(request.peerReviewOutboxRef.runId, {
              outboxId: request.peerReviewOutboxRef.outboxId,
              dispatchMessageId: result.queueId,
              markConsumed: true,
            })
            .catch(() => undefined);
        }
        return { ...result, ...(prepared.needsReselect ? { agentMentionsNeedReselect: true } : {}) };
      };
      if (request.queryMemoryRefresh) return send();
      return withMemoryRefresh(request.workspacePath, send, result => result.success);
    },
    async enqueueImMessage(request) {
      const sessionMeta = getSessionMetadata(request.sessionId);
      const rustClient = createManagementPeerReviewClient();
      const rawSessionRuns = await rustClient
        .listSessionRuns(request.sessionId)
        .catch(() => [] as Awaited<ReturnType<typeof rustClient.listSessionRuns>>);
      const sessionRuns = Array.isArray(rawSessionRuns) ? rawSessionRuns : [];
      const waitingRuns = sessionRuns.filter((r) => r.phase === 'wait_for_user');
      let pendingRun: Awaited<ReturnType<typeof rustClient.getRun>> | null =
        (sessionMeta?.pendingPeerReviewReminderRunId
          ? sessionRuns.find((r) => r.runId === sessionMeta.pendingPeerReviewReminderRunId)
          : undefined) ?? null;
      if (!pendingRun && sessionMeta?.pendingPeerReviewReminderRunId) {
        pendingRun = await rustClient
          .getRun(sessionMeta.pendingPeerReviewReminderRunId)
          .catch(() => null);
      }

      const candidateWaitingRuns =
        waitingRuns.length > 0
          ? waitingRuns
          : pendingRun && pendingRun.phase === 'wait_for_user'
            ? [pendingRun]
            : [];

      if (candidateWaitingRuns.length > 0) {
        const parsed = parseStrictImPeerReviewDecision(request.message, candidateWaitingRuns);
        if (parsed.kind === 'needs_disambiguation' || parsed.kind === 'missing_dimensions') {
          void mirrorIfChannelBound({
            sessionId: request.sessionId,
            role: 'assistant',
            text: parsed.message,
          });
          return { success: true };
        }
        if (parsed.kind === 'parsed') {
          const targetRun = candidateWaitingRuns.find((r) => r.runId === parsed.runId);
          const expectedRevision = targetRun?.revision ?? pendingRun?.revision ?? 0;
          const submitDecision = getPeerReviewImDecisionHandler();
          if (submitDecision) {
            await submitDecision({
              runId: parsed.runId,
              submissionId: randomUUID(),
              action: 'confirm',
              selections: parsed.selections,
              customNote: parsed.customNote,
              expectedRevision,
            });
          } else {
            await rustClient.submitDecision(parsed.runId, {
              runId: parsed.runId,
              submissionId: randomUUID(),
              action: 'confirm',
              selections: parsed.selections,
              customNote: parsed.customNote,
              expectedRevision,
            });
          }
          return { success: true };
        }
      }

      const reminderPrep = prepareUserTurnWithPeerReviewReminder({
        sessionMeta,
        userText: request.message,
        run: pendingRun,
      });
      const enrichedRequest = reminderPrep.injected
        ? { ...request, message: reminderPrep.promptText, channelPrimaryReminder: true }
        : request;

      const result = await withMemoryRefresh(
        enrichedRequest.workspacePath,
        observation =>
          engine.enqueueImMessage(
            observation.notice
              // The adapter merges CHANNEL_CONTEXT into this envelope instead of adding a second one.
              ? {
                  ...enrichedRequest,
                  message: appendMemoryRefresh(enrichedRequest.message, observation.notice),
                  channelPrimaryReminder: true,
                }
              : enrichedRequest,
          ),
        res => res.success,
      );

      if (result.success && reminderPrep.injected && reminderPrep.cursorKey && pendingRun) {
        await acknowledgePeerReviewReminderAfterTurn({
          sessionId: request.sessionId,
          cursorKey: reminderPrep.cursorKey,
          runId: pendingRun.runId,
          updateMetadata: updateSessionMetadata,
        }).catch(() => undefined);
      }
      return result;
    },
    async enqueueInboxMessage(request) {
      const { ref: peerReviewOutboxRef, cleanText } = extractPeerReviewOutboxHeader(request.text);
      const normalizedRequest = peerReviewOutboxRef
        ? { ...request, text: cleanText }
        : request;
      const result = await withMemoryRefresh(
        normalizedRequest.workspacePath,
        observation =>
          engine.enqueueInboxMessage(
            observation.notice
              // Builtin already treats Inbox input as owning its envelope; external
              // Runtimes need the flag when the event has no session-inbox origin.
              ? {
                  ...normalizedRequest,
                  text: appendMemoryRefresh(normalizedRequest.text, observation.notice),
                  channelPrimaryReminder: true,
                }
              : normalizedRequest,
          ),
        res => res.queued && !res.error,
      );
      if (peerReviewOutboxRef && result.queued && !result.error) {
        const rustClient = createManagementPeerReviewClient();
        await rustClient
          .ackOutbox(peerReviewOutboxRef.runId, {
            outboxId: peerReviewOutboxRef.outboxId,
            markConsumed: true,
          })
          .catch(() => undefined);
      }
      return result;
    },
    async respondPermission(...args) {
      const accepted = await engine.respondPermission(...args);
      if (accepted) notifySessionActivityTransition();
      return accepted;
    },
    async respondAskUserQuestion(...args) {
      const accepted = await engine.respondAskUserQuestion(...args);
      if (accepted) notifySessionActivityTransition();
      return accepted;
    },
    async respondPlanApproval(...args) {
      const accepted = await engine.respondPlanApproval(...args);
      if (accepted) notifySessionActivityTransition();
      return accepted;
    },
  };
}
const builtinEngine = queryFacade(createBuiltinSessionEngine());
const externalEngine = queryFacade(createExternalSessionEngine());

function selectedNonBuiltinEngine(): SessionEngine {
  return externalEngine;
}

const EXTERNAL_CONFIG_SOURCES = new Set<ExternalConfigSource>([
  'runtime-config',
  'message-snapshot',
  'desktop',
  'im-sync',
  'cron-sync',
  'adopt-sync',
]);

function parseExternalConfigSource(value: unknown): ExternalConfigSource {
  return typeof value === 'string' && EXTERNAL_CONFIG_SOURCES.has(value as ExternalConfigSource)
    ? value as ExternalConfigSource
    : 'runtime-config';
}

type ExternalRuntimeConfigBody = {
  model?: string | null;
  permissionMode?: unknown;
  reasoningEffort?: string | null;
};

export async function updateExternalRuntimeConfigAtSelector(request: {
  runtime?: unknown;
  runtimeConfig: ExternalRuntimeConfigBody;
  source?: unknown;
}): Promise<{
  httpStatus: number;
  body: ExternalConfigUpdateResult | { success: false; error: string };
}> {
  if (!shouldUseExternalRuntime()) {
    return {
      httpStatus: 400,
      body: { success: false, error: 'Runtime config endpoint is only for external runtimes' },
    };
  }

  const activeRuntime = getActiveRuntimeType();
  if (request.runtime && request.runtime !== activeRuntime) {
    return {
      httpStatus: 400,
      body: { success: false, error: `Runtime mismatch: sidecar=${activeRuntime}, payload=${request.runtime}` },
    };
  }

  const requestedPermissionMode = request.runtimeConfig.permissionMode;
  if (requestedPermissionMode !== undefined && requestedPermissionMode !== null
      && typeof requestedPermissionMode !== 'string') {
    return {
      httpStatus: 400,
      body: { success: false, error: 'permissionMode must be a string or null' },
    };
  }
  if (typeof requestedPermissionMode === 'string' && requestedPermissionMode.trim()) {
    const runtimeSource = getActiveRuntimeSource();
    if (!isPermissionModeForRuntimeIdentity(requestedPermissionMode, activeRuntime, runtimeSource)) {
      return {
        httpStatus: 400,
        body: {
          success: false,
          error: `Invalid permissionMode '${requestedPermissionMode}' for ${runtimeSource ?? activeRuntime}`,
        },
      };
    }
  }

  const patch: ExternalRuntimeConfigPatch = {
    ...('model' in request.runtimeConfig ? { model: request.runtimeConfig.model ?? '' } : {}),
    ...('permissionMode' in request.runtimeConfig
      ? { permissionMode: (request.runtimeConfig.permissionMode as string | null) ?? '' }
      : {}),
    ...('reasoningEffort' in request.runtimeConfig
      ? { reasoningEffort: request.runtimeConfig.reasoningEffort ?? '' }
      : {}),
  };
  const result = await updateExternalRuntimeConfig(patch, {
    source: parseExternalConfigSource(request.source),
  });
  return { httpStatus: result.success ? 200 : 500, body: result };
}

export async function prewarmExternalRuntimeAtSelector(options: {
  sessionId: string;
  workspacePath: string;
  model?: string;
}): Promise<{ httpStatus: number; body: Record<string, unknown> }> {
  if (!shouldUseExternalRuntime()) {
    return {
      httpStatus: 400,
      body: { success: false, error: 'Pre-warm is only for external runtimes' },
    };
  }
  if (!options.sessionId) {
    return {
      httpStatus: 400,
      body: { success: false, error: 'No sessionId available' },
    };
  }
  const result = await prewarmExternalSession({
    sessionId: options.sessionId,
    workspacePath: options.workspacePath,
    scenario: { type: 'desktop' },
    model: options.model,
  });
  return { httpStatus: 200, body: { success: true, ...result } };
}

export async function restoreInitialExternalSessionAtSelector(
  sessionId: string,
  workspacePath: string,
  options?: { deferTranscriptLoad?: boolean },
): Promise<boolean> {
  if (!shouldUseExternalRuntime()) return false;
  const restored = options
    ? await restoreExternalSessionState(
        sessionId,
        workspacePath,
        { type: 'desktop' },
        options,
      )
    : await restoreExternalSessionState(
        sessionId,
        workspacePath,
        { type: 'desktop' },
      );
  if (!restored.success) throw new Error(restored.error ?? 'External Session restore failed');
  return true;
}

export function retryLastExternalUserMessageAtSelector(
  userMessageId: string,
): Promise<CapabilityOperationResult> {
  if (!shouldUseExternalRuntime()) {
    return Promise.resolve({
      success: false,
      status: 400,
      error: 'external-retry is only for external runtimes; builtin uses /chat/rewind',
    });
  }
  return popLastUserMessageForRetry(userMessageId);
}

export function getSessionEngine(): SessionEngine {
  return shouldUseExternalRuntime() ? selectedNonBuiltinEngine() : builtinEngine;
}

export function getSessionEngineKind(): SessionEngineKind {
  return shouldUseExternalRuntime() ? selectedNonBuiltinEngine().kind : 'builtin';
}

export function getSessionRuntimeType(): ReturnType<typeof getActiveRuntimeType> {
  return getActiveRuntimeType();
}

/**
 * Historical stop behavior: when a legacy external runtime is selected but
 * no external session is active yet, /chat/stop falls back to the builtin
 * interrupt path.
 */
export async function stopActiveTurn(): Promise<{ success: boolean; alreadyStopped?: boolean; error?: string }> {
  const engine = getSessionEngine();
  const turn = engine.getCurrentTurnIdentity();
  if (turn?.owner.kind === 'goal') {
    const context = engine.getCurrentSessionContext();
    if (!context.sessionId || !context.workspacePath) {
      return { success: false, error: 'Active Goal turn has no Session context' };
    }
    const paused = await managementApi('/api/goal/turn/pause', 'POST', {
      sessionId: context.sessionId,
      workspacePath: context.workspacePath,
      goalId: turn.owner.id,
      queueId: turn.queueId,
    });
    if (paused.ok !== true) {
      return { success: false, error: String(paused.error ?? 'Failed to pause active Goal') };
    }
    const pausedGoalStatus = paused.goal && typeof paused.goal === 'object'
      ? (paused.goal as { status?: unknown }).status
      : undefined;
    if (pausedGoalStatus === 'complete' || pausedGoalStatus === 'blocked') {
      return { success: true, alreadyStopped: true };
    }
    const stopped = await stopOwnedTurnByQueueId(turn.owner, turn.queueId);
    if (!stopped.success) return stopped;
    const settled = await managementApi('/api/goal/turn/abort', 'POST', {
      sessionId: context.sessionId,
      workspacePath: context.workspacePath,
      goalId: turn.owner.id,
      queueId: turn.queueId,
    });
    return settled.ok === true
      ? stopped
      : { success: false, error: String(settled.error ?? 'Failed to settle paused Goal turn') };
  }
  if (shouldUseExternalRuntime()) {
    const externalResult = await selectedNonBuiltinEngine().stopTurn();
    if (!externalResult.success || !externalResult.alreadyStopped) return externalResult;
    const stopped = await interruptCurrentResponse();
    return stopped ? { success: true } : { success: true, alreadyStopped: true };
  }
  return builtinEngine.stopTurn();
}

export async function stopOwnedTurn(owner: TurnOwner): Promise<{ success: boolean; alreadyStopped?: boolean; error?: string }> {
  if (shouldUseExternalRuntime()) {
    const externalResult = await selectedNonBuiltinEngine().stopOwnedTurn(owner);
    if (!externalResult.success || !externalResult.alreadyStopped) return externalResult;
  }
  return builtinEngine.stopOwnedTurn(owner);
}

export async function stopOwnedTurnByQueueId(
  owner: TurnOwner,
  queueId: string,
): Promise<{ success: boolean; alreadyStopped?: boolean; error?: string }> {
  // A Task stop must also settle a `/cron/execute-sync` request that reached
  // Node but has not published Session metadata or registered a runtime queue
  // item yet. `not_found` is authoritative only after this barrier.
  const sessionBirthSettlement = owner.kind === 'task'
    ? cancelTaskSessionBirth(owner.id, queueId)
    : null;
  const engine = getSessionEngine();
  const canceled = await engine.cancelQueuedMessage(queueId);
  let result: { success: boolean; alreadyStopped?: boolean; error?: string };
  if (canceled.status === 'cancelled') {
    result = { success: true };
  } else {
    const current = engine.getCurrentTurnIdentity();
    if (
      current?.queueId === queueId
      && current.owner.kind === owner.kind
      && current.owner.id === owner.id
    ) {
      const stopped = await engine.stopTurn({ preserveQueue: true });
      result = stopped.success && stopped.alreadyStopped
        ? {
            success: false,
            error: 'Exact turn stop was not confirmed: the current runtime turn did not stop',
          }
        : stopped;
    } else if (canceled.status === 'not_found') {
      result = { success: true, alreadyStopped: true };
    } else {
      const reason = canceled.status === 'not_cancelled'
        ? 'the runtime already accepted the queued turn and did not cancel it'
        : canceled.status === 'unavailable'
          ? 'queue cancellation is unavailable for this session'
          : 'queue cancellation failed';
      result = {
        success: false,
        error: `Exact turn stop was not confirmed: ${reason}`,
      };
    }
  }
  await sessionBirthSettlement;
  return result;
}

/**
 * Legacy External permission prompts route by process liveness.
 */
export function getPermissionResponseEngine(): SessionEngine {
  if (!shouldUseExternalRuntime()) return builtinEngine;
  return isExternalSessionActive() ? externalEngine : builtinEngine;
}

/**
 * AskUserQuestion ownership is tracked per request id. If an external request
 * is still pending, route back to that owner even if the process has just gone
 * away; the external handler preserves the pending entry and returns false so
 * the UI can surface retry/failure instead of silently losing the answer.
 */
export function getAskUserQuestionResponseEngine(requestId: string): SessionEngine {
  if (!shouldUseExternalRuntime()) return builtinEngine;
  return hasPendingExternalAskUserQuestion(requestId) ? externalEngine : builtinEngine;
}

/** Plan review responses follow the pending request owner, like AskUserQuestion. */
export function getPlanApprovalResponseEngine(requestId: string): SessionEngine {
  if (!shouldUseExternalRuntime()) return builtinEngine;
  return hasPendingExternalPlanApproval(requestId) ? externalEngine : builtinEngine;
}

/**
 * Updates a session's `activeTarget` (and optional `nativeSessions` / `turnSeq`)
 * in place without recreating the session or restarting the sidecar.
 * Also writes backward-compatible legacy fields via `legacyMetadataFromExecutionTarget`.
 */
export async function updateSessionActiveTargetAtSelector(options: {
  sessionId: string;
  target: ExecutionTarget;
  nativeSessions?: NativeThreadMap;
  turnSeq?: number;
  extraPatch?: Partial<SessionMetadata>;
  predicate?: (current: SessionMetadata) => boolean;
}): Promise<{
  httpStatus: number;
  body:
    | {
        success: true;
        sessionId: string;
        activeTarget: ExecutionTarget;
        nativeSessions: NativeThreadMap;
        turnSeq?: number;
      }
    | { success: false; error: string };
}> {
  const sessionId = options.sessionId?.trim();
  if (!sessionId) {
    return {
      httpStatus: 400,
      body: { success: false, error: 'sessionId is required' },
    };
  }
  const existing = getSessionMetadata(sessionId);
  if (!existing) {
    return {
      httpStatus: 404,
      body: { success: false, error: `Session not found: ${sessionId}` },
    };
  }

  if (existing.runtimeBindingCompatibility) {
    return { httpStatus: 409, body: { success: false, error: 'Incompatible session runtime' } };
  }
  const legacyProjection = legacyMetadataFromExecutionTarget(options.target);

  const updated = await updateSessionMetadata(
    sessionId,
    {
      ...(options.extraPatch ?? {}),
      activeTarget: { ...options.target },
      nativeSessions: options.nativeSessions ?? {},
      ...(options.turnSeq !== undefined ? { turnSeq: options.turnSeq } : {}),
      runtime: legacyProjection.runtime,
      runtimeSource: legacyProjection.runtimeSource,
      providerId: legacyProjection.providerId,
      model: legacyProjection.model,
      reasoningEffort: legacyProjection.reasoningEffort,
    },
    options.predicate,
  );

  if (!updated) {
    return {
      httpStatus: 409,
      body: { success: false, error: `Failed to update activeTarget for session ${sessionId}` },
    };
  }

  return {
    httpStatus: 200,
    body: {
      success: true,
      sessionId,
      activeTarget: { ...options.target },
      nativeSessions: updated.nativeSessions ?? {},
      ...(options.turnSeq !== undefined ? { turnSeq: options.turnSeq } : {}),
    },
  };
}
