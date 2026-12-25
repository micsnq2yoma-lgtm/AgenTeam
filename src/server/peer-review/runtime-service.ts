import { managementApi } from '../utils/management-api-client';
import { createManagementPeerReviewClient } from './rust-client';
import {
  PeerReviewOrchestrator,
  type DecisionDispatchHandler,
  type SeatTurnRunner,
} from './orchestrator';
import type { PeerReviewRouteDeps } from '../routes/peer-review';

let cachedDeps: PeerReviewRouteDeps | null = null;

/**
 * Default production seat runner: delegates isolated run-scoped session
 * creation & execution through Rust Management API (`session/start` +
 * `session/send`), ensuring `employeeId`, `origin: { kind: 'desktop', surface: 'peer_review' }`,
 * `cwd = TeamWS`, and 4-runtime read-only flags are preserved end-to-end.
 */
const defaultSeatRunner: SeatTurnRunner = async (input) => {
  const startRes = await managementApi('/api/session/start', 'POST', {
    workspacePath: input.lockedConfig.cwd,
    runtime: input.lockedConfig.runtime,
    model: input.seat.modelId ?? undefined,
    providerId: input.seat.providerId ?? undefined,
    permissionMode: input.lockedConfig.permissionMode,
    enforceReadOnlyGuardrail: true,
    additionalDirectories: input.lockedConfig.additionalDirectories,
    employeeId: input.lockedConfig.employeeId,
    origin: input.lockedConfig.origin,
    reuseSessionId: input.reuseRunSessionId,
  });
  if (startRes.ok !== true || typeof startRes.sessionId !== 'string') {
    return {
      status: 'failed',
      failedBeforeDispatch: true,
      errorCode: typeof startRes.code === 'string' ? startRes.code : 'session_start_failed',
      errorMessage:
        typeof startRes.error === 'string'
          ? startRes.error
          : 'Failed to start isolated peer-review session',
    };
  }
  const runSessionId = startRes.sessionId;
  await input.callbacks.onDispatched(runSessionId);

  const sendRes = await managementApi(
    '/api/session/send',
    'POST',
    {
      sessionId: runSessionId,
      prompt: input.prompt,
      wait: true,
      origin: input.lockedConfig.origin,
    },
    { parentSignal: input.signal },
  );
  if (input.signal.aborted) {
    return { status: 'cancelled', runSessionId, errorCode: 'cancelled' };
  }
  if (sendRes.ok !== true) {
    return {
      status: 'failed',
      runSessionId,
      failedBeforeDispatch: false,
      errorCode: typeof sendRes.code === 'string' ? sendRes.code : 'seat_send_failed',
      errorMessage:
        typeof sendRes.error === 'string' ? sendRes.error : 'Peer-review seat turn failed',
    };
  }
  return {
    status: 'succeeded',
    runSessionId,
    rawContent:
      typeof sendRes.reply === 'string'
        ? sendRes.reply
        : typeof sendRes.content === 'string'
          ? sendRes.content
          : '',
  };
};

const defaultDecisionDispatcher: DecisionDispatchHandler = {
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

    const res = await managementApi('/api/session/send', 'POST', {
      sessionId: params.run.callerSessionId,
      prompt: text,
      isPeerReviewDecisionTurn: true,
      outboxId: params.outboxId,
    });
    return {
      dispatchMessageId: typeof res.messageId === 'string' ? res.messageId : undefined,
    };
  },
};

export function getPeerReviewRouteDeps(): PeerReviewRouteDeps {
  if (!cachedDeps) {
    const rustClient = createManagementPeerReviewClient();
    const orchestrator = new PeerReviewOrchestrator(
      rustClient,
      defaultSeatRunner,
      async (runSessionId) => {
        await managementApi('/api/session/abort', 'POST', { sessionId: runSessionId });
      },
    );
    cachedDeps = {
      rustClient,
      orchestrator,
      decisionDispatcher: defaultDecisionDispatcher,
    };
  }
  return cachedDeps;
}
