import type {
  CancelPeerReviewRunResponse,
  CreatePeerReviewRunRequest,
  CreatePeerReviewRunResponse,
  PeerReviewPhase,
  PeerReviewRun,
  PeerReviewSeatAttemptStatus,
  PeerReviewSinkRequest,
  PeerReviewSinkResponse,
  SubmitPeerReviewDecisionRequest,
} from '../../shared/types/peer-review';
import { managementApi } from '../utils/management-api-client';

export const PEER_REVIEW_SINK_TIMEOUT_MS = 30_000;

export interface UpdateSeatStatePayload {
  target: 'r1' | 'r2' | 'synthesis';
  seatId?: string;
  attempt: number;
  fence: number;
  status?: PeerReviewSeatAttemptStatus;
  runSessionId?: string;
  progressVersion?: number;
}

export interface AdvanceRunPayload {
  fence: number;
  targetPhase: PeerReviewPhase;
  retrySeatId?: string;
  retryTarget?: 'r1' | 'r2' | 'synthesis';
  allowSamePayload?: boolean;
}

export interface OutboxAckPayload {
  outboxId: string;
  dispatchMessageId?: string;
  markConsumed?: boolean;
}

export interface PeerReviewRustClient {
  createOrGetRun(req: CreatePeerReviewRunRequest): Promise<CreatePeerReviewRunResponse>;
  getRun(runId: string): Promise<PeerReviewRun>;
  listSessionRuns(callerSessionId: string): Promise<PeerReviewRun[]>;
  updateSeatState(runId: string, req: UpdateSeatStatePayload): Promise<PeerReviewRun>;
  advanceRun(runId: string, req: AdvanceRunPayload): Promise<PeerReviewRun>;
  ingestSink(runId: string, req: PeerReviewSinkRequest): Promise<PeerReviewSinkResponse>;
  cancelRun(runId: string, reason?: string): Promise<CancelPeerReviewRunResponse>;
  submitDecision(runId: string, req: SubmitPeerReviewDecisionRequest): Promise<PeerReviewRun>;
  ackOutbox(runId: string, req: OutboxAckPayload): Promise<PeerReviewRun>;
}

export class PeerReviewRustApiError extends Error {
  readonly code: string;
  readonly currentRevision?: number;
  readonly currentFence?: number;

  constructor(
    code: string,
    message: string,
    opts?: { currentRevision?: number; currentFence?: number },
  ) {
    super(message);
    this.name = 'PeerReviewRustApiError';
    this.code = code;
    this.currentRevision = opts?.currentRevision;
    this.currentFence = opts?.currentFence;
  }
}

function assertOk<T extends Record<string, unknown>>(res: Record<string, unknown>): T {
  if (res.ok === true) {
    return res as T;
  }
  const code = typeof res.code === 'string' && res.code.trim() ? res.code : 'peer_review_rust_error';
  const msg =
    (typeof res.error === 'string' && res.error.trim()) ||
    (typeof res.message === 'string' && res.message.trim()) ||
    `Rust peer-review API failed (${code})`;
  throw new PeerReviewRustApiError(code, msg, {
    currentRevision: typeof res.currentRevision === 'number' ? res.currentRevision : undefined,
    currentFence: typeof res.currentFence === 'number' ? res.currentFence : undefined,
  });
}

export function createManagementPeerReviewClient(
  callApi: typeof managementApi = managementApi,
): PeerReviewRustClient {
  return {
    async createOrGetRun(req) {
      const res = await callApi(
        '/api/internal/peer-review/runs',
        'POST',
        req as unknown as Record<string, unknown>,
      );
      return assertOk<CreatePeerReviewRunResponse & Record<string, unknown>>(res);
    },

    async getRun(runId) {
      const res = await callApi(
        `/api/internal/peer-review/runs/${encodeURIComponent(runId)}`,
        'GET',
      );
      return assertOk<{ ok: true; run: PeerReviewRun }>(res).run;
    },

    async listSessionRuns(callerSessionId) {
      const res = await callApi(
        `/api/internal/peer-review/session-runs/${encodeURIComponent(callerSessionId)}`,
        'GET',
      );
      return assertOk<{ ok: true; runs: PeerReviewRun[] }>(res).runs;
    },

    async updateSeatState(runId, req) {
      const res = await callApi(
        `/api/internal/peer-review/runs/${encodeURIComponent(runId)}/seat-state`,
        'POST',
        req as unknown as Record<string, unknown>,
      );
      return assertOk<{ ok: true; run: PeerReviewRun }>(res).run;
    },

    async advanceRun(runId, req) {
      const res = await callApi(
        `/api/internal/peer-review/runs/${encodeURIComponent(runId)}/advance`,
        'POST',
        req as unknown as Record<string, unknown>,
      );
      return assertOk<{ ok: true; run: PeerReviewRun }>(res).run;
    },

    async ingestSink(runId, req) {
      const res = await callApi(
        `/api/internal/peer-review/runs/${encodeURIComponent(runId)}/sink`,
        'POST',
        req as unknown as Record<string, unknown>,
        { timeoutMs: PEER_REVIEW_SINK_TIMEOUT_MS },
      );
      return assertOk<PeerReviewSinkResponse & Record<string, unknown>>(res);
    },

    async cancelRun(runId, reason) {
      const res = await callApi(
        `/api/internal/peer-review/runs/${encodeURIComponent(runId)}/cancel`,
        'POST',
        reason ? { reason } : {},
      );
      return assertOk<CancelPeerReviewRunResponse & Record<string, unknown>>(res);
    },

    async submitDecision(runId, req) {
      const res = await callApi(
        `/api/internal/peer-review/runs/${encodeURIComponent(runId)}/decide`,
        'POST',
        req as unknown as Record<string, unknown>,
      );
      return assertOk<{ ok: true; run: PeerReviewRun }>(res).run;
    },

    async ackOutbox(runId, req) {
      const res = await callApi(
        `/api/internal/peer-review/runs/${encodeURIComponent(runId)}/outbox-ack`,
        'POST',
        req as unknown as Record<string, unknown>,
      );
      return assertOk<{ ok: true; run: PeerReviewRun }>(res).run;
    },
  };
}
