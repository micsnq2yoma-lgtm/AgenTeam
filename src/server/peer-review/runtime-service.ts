import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { executionTargetFromLegacyMetadata } from '../../shared/executionTarget';
import { resolveAgenteamDataDir } from '../utils/data-root';
import type { TranscriptOperation } from '../../shared/sessionTranscript';
import type { PeerReviewRun } from '../../shared/types/peer-review';
import type { RuntimeType } from '../../shared/types/runtime';
import { getSessionId } from '../agent-session';
import type { PendingInboxMessage } from '../inbox/types';
import type { PeerReviewRouteDeps } from '../routes/peer-review';
import { getCurrentBoundSessionId } from '../runtimes/external-session';
import { getSessionEngine, stopActiveTurn } from '../session-engine/selector';
import {
  activateSessionTranscript,
  getActiveSessionTranscript,
  getSessionMetadata,
  saveSessionMetadata,
  updateSessionMetadata,
} from '../SessionStore';
import { broadcast } from '../sse';
import { loadConfig } from '../utils/admin-config';
import { cancellableFetch } from '../utils/cancellation';
import { mirrorIfChannelBound } from '../utils/im-mirror';
import { isManagedCodexProviderReady } from '../utils/managed-codex-readiness';
import { managementRequestHeaders } from '../utils/management-api-client';
import { createMaterializedSessionMetadata } from '../utils/session-materialization';
import { formatPeerReviewImSummary } from './im-adapter';
import {
  PeerReviewOrchestrator,
  type DecisionDispatchHandler,
  type SeatTurnExecutionResult,
  type SeatTurnRunner,
} from './orchestrator';
import { createManagementPeerReviewClient, type PeerReviewRustClient } from './rust-client';
import {
  extractPeerReviewOutboxHeader,
  formatPeerReviewOutboxHeader,
  registerPeerReviewImDecisionHandler,
} from './decision-bridge';
export { extractPeerReviewOutboxHeader, formatPeerReviewOutboxHeader };
import { appendPeerReviewCardMessage } from './session-sync';
import {
  resolvePeerReviewStagingPath,
  type PeerReviewStagingArtifact,
} from './turn-sink';

let cachedDeps: PeerReviewRouteDeps | null = null;

const TERMINAL_ATTEMPT_STATUSES = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'interrupted',
]);

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function getCurrentSidecarSessionId(): string | undefined {
  return getCurrentBoundSessionId() || getSessionId() || undefined;
}

export interface InboxDeliverDeps {
  fetchImpl?: typeof cancellableFetch;
  managementPort?: string;
  headers?: () => Record<string, string>;
}

/**
 * Posts a `PendingInboxMessage` directly to Rust's real `POST /api/inbox/deliver`
 * management endpoint with `replyBack: false` so the target Sidecar wakes up
 * and runs the turn without ever sending a `send.result` back to the caller.
 */
export async function deliverPeerReviewInboxPrompt(
  params: {
    toSessionId: string;
    prompt: string;
    resumeWorkspacePath?: string;
    fromLabel?: string;
    signal?: AbortSignal;
  },
  deps: InboxDeliverDeps = {},
): Promise<{
  ok: boolean;
  messageId: string;
  failedBeforeDispatch?: boolean;
  errorCode?: string;
  errorMessage?: string;
}> {
  const port = deps.managementPort ?? process.env.AGENTEAM_MANAGEMENT_PORT;
  const messageId = randomUUID();
  if (!port) {
    return {
      ok: false,
      messageId,
      failedBeforeDispatch: true,
      errorCode: 'management_port_missing',
      errorMessage: 'AGENTEAM_MANAGEMENT_PORT is not set',
    };
  }

  const message: PendingInboxMessage = {
    messageId,
    kind: 'request',
    fromLabel: params.fromLabel ?? '多模型评审',
    toSessionId: params.toSessionId,
    text: params.prompt,
    replyBack: false,
    timestampMs: Date.now(),
  };

  const fetchFn = deps.fetchImpl ?? cancellableFetch;
  const callerSidecarId = process.env.AGENTEAM_SIDECAR_ID?.trim() || undefined;
  try {
    const resp = await fetchFn(
      `http://127.0.0.1:${port}/api/inbox/deliver`,
      {
        method: 'POST',
        headers: (deps.headers ?? managementRequestHeaders)(),
        body: JSON.stringify({
          message,
          ...(params.resumeWorkspacePath
            ? { resumeWorkspacePath: params.resumeWorkspacePath }
            : {}),
          ...(callerSidecarId ? { callerSidecarId } : {}),
        }),
      },
      { timeoutMs: 35_000, parentSignal: params.signal },
    );
    if (!resp.ok) {
      const bodyText = await resp.text().catch(() => '');
      return {
        ok: false,
        messageId,
        failedBeforeDispatch: resp.status >= 400 && resp.status < 500,
        errorCode: `inbox_deliver_http_${resp.status}`,
        errorMessage: bodyText || `POST /api/inbox/deliver returned HTTP ${resp.status}`,
      };
    }
    const json = (await resp.json().catch(() => null)) as
      | {
          ok?: boolean;
          outcome?: {
            status?: string;
            reason?: string;
            error?: string;
            ambiguous?: boolean;
          };
          error?: string;
        }
      | null;
    if (json?.ok === true && json.outcome?.status === 'delivered') {
      return { ok: true, messageId };
    }
    const outcomeStatus = json?.outcome?.status;
    const isAmbiguous =
      outcomeStatus === 'unconfirmed' ||
      json?.outcome?.ambiguous === true ||
      !outcomeStatus;
    return {
      ok: false,
      messageId,
      failedBeforeDispatch: !isAmbiguous,
      errorCode: outcomeStatus || 'transport_outcome_unknown',
      errorMessage:
        json?.outcome?.reason ||
        json?.outcome?.error ||
        json?.error ||
        `POST /api/inbox/deliver did not confirm delivery (status=${outcomeStatus ?? 'unknown'})`,
    };
  } catch (err) {
    // Transport/timeout error: outcome unknown — D3-A forbids blind auto-retry.
    return {
      ok: false,
      messageId,
      failedBeforeDispatch: false,
      errorCode: 'transport_outcome_unknown',
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface PeerReviewSeatRunnerDeps extends InboxDeliverDeps {
  rustClient: PeerReviewRustClient;
  saveMetadata?: typeof saveSessionMetadata;
  updateMetadata?: typeof updateSessionMetadata;
  getMetadata?: typeof getSessionMetadata;
  pollIntervalMs?: number;
  dataDir?: string;
  /** Optional progress probe for deterministic inactivity-lease renewal testing. */
  probeSessionActivityToken?: (sessionId: string) => string | number | null | undefined;
}

function defaultProbeSessionActivityToken(sessionId: string, dataDir?: string): string | null {
  const active = getActiveSessionTranscript(sessionId);
  if (active) {
    return `live:${active.writer.status.liveRevision}`;
  }
  const baseDir = dataDir || resolveAgenteamDataDir();
  const candidates = [
    join(baseDir, 'sessions-v2', `${sessionId}.jsonl`),
    join(baseDir, 'sessions', `${sessionId}.json`),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        const st = statSync(candidate);
        return `fs:${st.mtimeMs}:${st.size}`;
      } catch {
        // Ignore transient stat error
      }
    }
  }
  return null;
}

/**
 * Real production seat runner:
 * 1. Materializes an isolated `run-scoped` session in `SessionStore` with
 *    `origin: { kind: 'desktop', surface: 'peer_review' }`, `hidden: true`,
 *    `agentDir = TeamWS`, locked read-only permission mode, and `peerReviewRunContext`.
 *    NEVER touches `employee.activeSessionId` and NEVER calls `reset`.
 * 2. Delivers the prompt via real `POST /api/inbox/deliver` (`replyBack: false`).
 * 3. Polls Rust `/runs/:runId` (for R1/R2) or the Sidecar staging file (for
 *    `captureOnly` synthesis / repair turns) until terminal status or abort.
 */
export function createPeerReviewSeatRunner(deps: PeerReviewSeatRunnerDeps): SeatTurnRunner {
  const saveMeta = deps.saveMetadata ?? saveSessionMetadata;
  const updateMeta = deps.updateMetadata ?? updateSessionMetadata;
  const getMeta = deps.getMetadata ?? getSessionMetadata;
  const pollMs = deps.pollIntervalMs ?? 250;

  return async (input): Promise<SeatTurnExecutionResult> => {
    const runtime: RuntimeType = input.lockedConfig.runtime;
    const captureOnly = input.captureOnly === true || input.target === 'synthesis';
    const runSessionId = input.reuseRunSessionId || input.preallocatedRunSessionId || randomUUID();

    const runContext = {
      runId: input.runId,
      target: input.target,
      seatId: input.target === 'synthesis' ? undefined : input.seat.seatId,
      attempt: input.attempt,
      fence: input.fence,
      ballotNonce: input.ballotNonce,
      callerWorkspacePath: input.callerWorkspacePath,
      otherSeatSessionIds: input.otherSeatSessionIds,
      homeDir: input.homeDir,
      captureOnly,
    };

    if (!input.reuseRunSessionId || !getMeta(runSessionId)) {
      const config = loadConfig();
      const metadata = createMaterializedSessionMetadata({
        agentDir: input.lockedConfig.cwd,
        sessionId: runSessionId,
        scenario: 'desktop',
        runtimeOverride: runtime,
        managedCodexProviderReady: isManagedCodexProviderReady(config),
        title: `多模型评审 · ${input.seat.displayName}`,
        titleSource: 'user',
        origin: { kind: 'desktop', surface: 'peer_review' },
      });
      metadata.employeeId = input.lockedConfig.employeeId;
      metadata.hidden = true;
      metadata.permissionMode = input.lockedConfig.permissionMode;
      if (input.seat.providerId) {
        metadata.providerId = input.seat.providerId;
      } else if (runtime !== 'builtin') {
        delete metadata.providerId;
      }
      if (input.seat.modelId) {
        metadata.model = input.seat.modelId;
      }
      metadata.activeTarget = executionTargetFromLegacyMetadata({
        runtime,
        providerId: metadata.providerId,
        model: metadata.model,
      });
      metadata.peerReviewRunContext = runContext;
      await saveMeta(metadata);
    } else {
      await updateMeta(runSessionId, {
        peerReviewRunContext: runContext,
      });
    }

    // Remove any stale staging artifact for this (runId, target, attempt) before dispatch
    const stagingPath = captureOnly
      ? resolvePeerReviewStagingPath(input.runId, input.target, input.attempt, deps.dataDir)
      : undefined;
    if (stagingPath && existsSync(stagingPath)) {
      try {
        unlinkSync(stagingPath);
      } catch {
        // Ignore best-effort cleanup error
      }
    }

    const delivered = await deliverPeerReviewInboxPrompt(
      {
        toSessionId: runSessionId,
        prompt: input.prompt,
        resumeWorkspacePath: input.lockedConfig.cwd,
        fromLabel: '多模型评审',
        signal: input.signal,
      },
      deps,
    );
    if (!delivered.ok) {
      return {
        status: 'failed',
        runSessionId,
        failedBeforeDispatch: delivered.failedBeforeDispatch === true,
        errorCode: delivered.errorCode ?? 'inbox_deliver_failed',
        errorMessage: delivered.errorMessage ?? 'Failed to deliver peer-review prompt via inbox',
      };
    }

    await input.callbacks.onDispatched(runSessionId);

    const probeActivity =
      deps.probeSessionActivityToken ??
      ((sid: string) => defaultProbeSessionActivityToken(sid, deps.dataDir));
    let lastObservedActivityToken = probeActivity(runSessionId) ?? null;
    let lastObservedProgressVersion = -1;
    let lastObservedStatus: string | undefined;
    let emittedActivityCount = 0;
    let selfTransitionedToRunning = false;
    const emitActivity = () => {
      emittedActivityCount += 1;
      selfTransitionedToRunning = true;
      input.callbacks.onActivity();
    };

    while (!input.signal.aborted) {
      const nextToken = probeActivity(runSessionId) ?? null;
      if (nextToken !== null && nextToken !== lastObservedActivityToken) {
        lastObservedActivityToken = nextToken;
        emitActivity();
      }

      if (captureOnly && stagingPath) {
        if (existsSync(stagingPath)) {
          try {
            const raw = readFileSync(stagingPath, 'utf8');
            const artifact = JSON.parse(raw) as PeerReviewStagingArtifact;
            try {
              unlinkSync(stagingPath);
            } catch {
              // Ignore best-effort cleanup error
            }
            if (artifact.fence === input.fence && artifact.attempt === input.attempt) {
              return {
                status: artifact.terminalStatus,
                runSessionId,
                rawContent: artifact.rawContent,
                toolCalls: artifact.toolCalls,
                errorCode: artifact.errorCode,
                errorMessage: artifact.errorMessage,
              };
            }
          } catch {
            // File may still be finalizing; retry on next poll tick
          }
        }
      } else {
        try {
          const latestRun = await deps.rustClient.getRun(input.runId);
          const seatState = latestRun.seats.find((s) => s.spec.seatId === input.seat.seatId);
          const attemptState = input.target === 'r2' ? seatState?.r2 : seatState?.r1;
          if (attemptState && attemptState.attempt >= input.attempt) {
            const externalProgressWatermark = Math.max(
              lastObservedProgressVersion,
              emittedActivityCount,
            );
            const externalProgressed =
              (lastObservedProgressVersion >= 0 &&
                attemptState.progressVersion > externalProgressWatermark) ||
              (lastObservedStatus !== undefined &&
                lastObservedStatus !== 'running' &&
                attemptState.status === 'running' &&
                !selfTransitionedToRunning);
            lastObservedProgressVersion = Math.max(
              attemptState.progressVersion,
              emittedActivityCount,
            );
            lastObservedStatus = attemptState.status;
            if (externalProgressed) {
              emitActivity();
            }

            if (TERMINAL_ATTEMPT_STATUSES.has(attemptState.status)) {
              let rawContent: string | undefined;
              if (attemptState.draftPath && existsSync(attemptState.draftPath)) {
                try {
                  rawContent = readFileSync(attemptState.draftPath, 'utf8');
                } catch {
                  // Best-effort draft read for R2 / Synthesis context assembly
                }
              }
              return {
                status:
                  attemptState.status === 'succeeded'
                    ? 'succeeded'
                    : attemptState.status === 'cancelled'
                      ? 'cancelled'
                      : 'failed',
                runSessionId,
                rawContent,
                errorCode: attemptState.errorCode ?? undefined,
                errorMessage: attemptState.errorMessage ?? undefined,
                alreadySunk: true,
              };
            }
          }
        } catch {
          // Transient poll read error; retry until signal aborts
        }
      }

      await sleepAbortable(pollMs, input.signal);
    }

    return {
      status: 'cancelled',
      runSessionId,
      errorCode: 'cancelled',
    };
  };
}

/**
 * Writes or updates the synthetic peer-review decision card in the main
 * session's V2 Transcript, flushes it to disk, broadcasts the transcript
 * operation to connected desktop clients, and records
 * `pendingPeerReviewReminderRunId` WITHOUT incrementing `turnSeq` (D6-A).
 */
export async function persistPeerReviewCardToMainSession(
  run: PeerReviewRun,
  deps: {
    getActiveTranscript?: typeof getActiveSessionTranscript;
    activateTranscript?: typeof activateSessionTranscript;
    updateMetadata?: typeof updateSessionMetadata;
    broadcastOp?: typeof broadcast;
    rearmPendingReminder?: boolean;
  } = {},
): Promise<void> {
  if (!run.cardPayload) return;
  const getActive = deps.getActiveTranscript ?? getActiveSessionTranscript;
  const activate = deps.activateTranscript ?? activateSessionTranscript;
  const updateMeta = deps.updateMetadata ?? updateSessionMetadata;
  const broadcastFn = deps.broadcastOp ?? broadcast;

  await appendPeerReviewCardMessage({
    sessionId: run.callerSessionId,
    run,
    rearmPendingReminder: deps.rearmPendingReminder,
    observeMessage: async (msg) => {
      const transcript = getActive(run.callerSessionId) ?? (await activate(run.callerSessionId));
      if (!transcript) return;
      const op: TranscriptOperation = transcript.writer.projection.messages.has(msg.id)
        ? {
            kind: 'message-update',
            messageId: msg.id,
            details: {
              peerReviewCard: msg.details.peerReviewCard,
            },
          }
        : {
            kind: 'message-create',
            message: {
              id: msg.id,
              role: 'assistant',
              content: msg.content,
              timestamp: msg.timestamp,
              peerReviewCard: msg.details.peerReviewCard,
            },
          };
      transcript.writer.observe(op, true);
      await transcript.writer.flush();
      broadcastFn('chat:transcript-operation', {
        sessionId: run.callerSessionId,
        operation: op,
      });
    },
    updateMetadata: updateMeta,
  });
}

export function createPeerReviewDecisionDispatcher(
  deps: InboxDeliverDeps & {
    getMetadata?: typeof getSessionMetadata;
    getCurrentSessionId?: () => string | undefined;
    getEngine?: typeof getSessionEngine;
  } = {},
): DecisionDispatchHandler {
  const getMeta = deps.getMetadata ?? getSessionMetadata;
  const currentSidFn = deps.getCurrentSessionId ?? getCurrentSidecarSessionId;
  const getEngineFn = deps.getEngine ?? getSessionEngine;

  return {
    async dispatchDecisionToMainSession(params) {
      const summaryLines = Object.entries(params.selections).map(([k, v]) => `${k}: ${v}`);
      const text =
        params.action === 'revoke_before_consumption'
          ? `已撤回评审 #${params.run.runId} 的未消费拍板，等待重新选择。`
          : [
              `【多模型评审拍板】`,
              ...summaryLines,
              ...(params.customNote ? [`备注：${params.customNote}`] : []),
            ].join('\n');

      const callerMeta = getMeta(params.run.callerSessionId);
      const currentSid = currentSidFn();
      if (currentSid && currentSid === params.run.callerSessionId && callerMeta) {
        const res = await getEngineFn().sendDesktopMessage({
          sessionId: params.run.callerSessionId,
          workspacePath: callerMeta.agentDir,
          scenario: { type: 'desktop' },
          text,
          isPeerReviewDecisionTurn: true,
          peerReviewOutboxRef: {
            runId: params.run.runId,
            outboxId: params.outboxId,
          },
        });
        return {
          dispatchMessageId: res.queueId,
        };
      }

      const delivered = await deliverPeerReviewInboxPrompt(
        {
          toSessionId: params.run.callerSessionId,
          prompt: `${formatPeerReviewOutboxHeader(params.run.runId, params.outboxId)}${text}`,
          resumeWorkspacePath: callerMeta?.agentDir,
          fromLabel: '多模型评审拍板',
        },
        deps,
      );
      return {
        dispatchMessageId: delivered.ok ? delivered.messageId : undefined,
      };
    },
  };
}

async function abortPeerReviewSession(runSessionId: string): Promise<void> {
  const currentSid = getCurrentSidecarSessionId();
  if (currentSid && currentSid === runSessionId) {
    await stopActiveTurn().catch(() => undefined);
  }
  await updateSessionMetadata(runSessionId, { peerReviewRunContext: undefined }).catch(
    () => undefined,
  );
}

export function getPeerReviewRouteDeps(): PeerReviewRouteDeps {
  if (!cachedDeps) {
    const rustClient = createManagementPeerReviewClient();
    const seatRunner = createPeerReviewSeatRunner({ rustClient });
    const orchestrator = new PeerReviewOrchestrator(
      rustClient,
      seatRunner,
      abortPeerReviewSession,
      {
        onCardUpdated: async (run, opts) => {
          await persistPeerReviewCardToMainSession(run, {
            rearmPendingReminder: opts?.rearmPendingReminder,
          });
        },
        onWaitForUser: async (run) => {
          const summary = formatPeerReviewImSummary(run);
          if (summary) {
            await mirrorIfChannelBound({
              sessionId: run.callerSessionId,
              role: 'assistant',
              text: summary,
            });
          }
        },
      },
    );
    const decisionDispatcher = createPeerReviewDecisionDispatcher();
    registerPeerReviewImDecisionHandler((req) =>
      orchestrator.submitDecisionAndDispatch(req, decisionDispatcher),
    );
    cachedDeps = {
      rustClient,
      orchestrator,
      decisionDispatcher,
    };
  }
  return cachedDeps;
}
