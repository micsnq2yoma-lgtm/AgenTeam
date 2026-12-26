import type {
  CancelPeerReviewRunResponse,
  CreatePeerReviewRunRequest,
  CreatePeerReviewRunResponse,
  PeerReviewRun,
  PeerReviewSeatSpec,
  SubmitPeerReviewDecisionRequest,
} from '../../../shared/types/peer-review';

import { globalSidecarFetch, sessionSidecarFetch } from '@/api/tauriClient';

export interface PeerReviewTransport {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
}

export interface PeerReviewExecutionInput {
  contextPacket: string;
  advisoryTeamWorkspacePath: string;
  callerWorkspacePath?: string;
  synthesizerSeat: PeerReviewSeatSpec;
}

export interface PeerReviewStartBody extends PeerReviewExecutionInput {
  request: CreatePeerReviewRunRequest & { selectedSeatEmployeeIds?: string[] };
}

export interface PeerReviewResumeBody extends PeerReviewExecutionInput {
  mode: 'continue_synthesis' | 'retry_seat';
  retrySeatId?: string;
  retryTarget?: 'r1' | 'r2' | 'synthesis';
}

const BASE = '/api/peer-review';

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** Failure copy contract: `error ?? message`, then the caller's fallback. */
export function peerReviewErrorMessage(error: unknown, fallback: string): string {
  if (typeof error === 'string') return nonEmpty(error) ?? fallback;
  if (!error || typeof error !== 'object') return fallback;
  const body = error as { error?: unknown; message?: unknown };
  return nonEmpty(body.error) ?? nonEmpty(body.message) ?? fallback;
}

export function peerReviewErrorStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

/** 409 = the run moved on (CAS revision, consumed decision, superseded outbox). */
export function isPeerReviewConflict(error: unknown): boolean {
  return peerReviewErrorStatus(error) === 409;
}

async function readResponse<T>(response: Response): Promise<T> {
  const body: unknown = await response.json().catch(() => null);
  if (response.ok) return body as T;
  throw Object.assign(new Error(peerReviewErrorMessage(body, `HTTP ${response.status}`)), {
    status: response.status,
    errorCode: nonEmpty((body as { code?: unknown } | null)?.code),
  });
}

type SidecarFetch = (path: string, options?: RequestInit) => Promise<Response>;

function createFetchTransport(send: SidecarFetch): PeerReviewTransport {
  return {
    get: async (path) => readResponse(await send(path)),
    post: async (path, body) =>
      readResponse(
        await send(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        }),
      ),
  };
}

/**
 * Runs live in the Rust store, so any Sidecar can read them. Reading through
 * the Global one never wakes a hibernated or cold Session.
 */
export const peerReviewReader: Pick<PeerReviewTransport, 'get'> =
  createFetchTransport((path, options) => globalSidecarFetch(path, options));

/** Session commands that do not depend on a mounted Tab. */
export function createCompanionTransport(sessionId: string, ownerId: string): PeerReviewTransport {
  return createFetchTransport((path, options) =>
    sessionSidecarFetch(sessionId, { type: 'companion', id: ownerId }, path, options),
  );
}

export function createTabTransport(api: {
  apiGet: <T>(path: string) => Promise<T>;
  apiPost: <T>(path: string, body?: unknown) => Promise<T>;
}): PeerReviewTransport {
  return {
    get: (path) => api.apiGet(path),
    post: (path, body) => api.apiPost(path, body ?? {}),
  };
}

const runPath = (runId: string) => `${BASE}/runs/${encodeURIComponent(runId)}`;

export async function fetchSessionPeerReviews(
  transport: Pick<PeerReviewTransport, 'get'>,
  sessionId: string,
): Promise<PeerReviewRun[]> {
  const res = await transport.get<{ runs?: PeerReviewRun[] }>(
    `${BASE}/session/${encodeURIComponent(sessionId)}`,
  );
  return Array.isArray(res?.runs) ? res.runs : [];
}

export async function fetchPeerReviewRun(
  transport: Pick<PeerReviewTransport, 'get'>,
  runId: string,
): Promise<PeerReviewRun> {
  return (await transport.get<{ run: PeerReviewRun }>(runPath(runId))).run;
}

export function startPeerReviewRun(
  transport: PeerReviewTransport,
  body: PeerReviewStartBody,
): Promise<CreatePeerReviewRunResponse> {
  return transport.post(`${BASE}/start`, body);
}

export function cancelPeerReviewRun(
  transport: PeerReviewTransport,
  runId: string,
): Promise<CancelPeerReviewRunResponse> {
  return transport.post(`${runPath(runId)}/cancel`, {});
}

export async function resumePeerReviewRun(
  transport: PeerReviewTransport,
  runId: string,
  body: PeerReviewResumeBody,
): Promise<PeerReviewRun> {
  return (await transport.post<{ run: PeerReviewRun }>(`${runPath(runId)}/resume`, body)).run;
}

export async function submitPeerReviewDecision(
  transport: PeerReviewTransport,
  { runId, ...body }: SubmitPeerReviewDecisionRequest,
): Promise<PeerReviewRun> {
  return (await transport.post<{ run: PeerReviewRun }>(`${runPath(runId)}/decide`, body)).run;
}
