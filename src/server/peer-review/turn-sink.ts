import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  getActiveSessionTranscript,
  getSessionMetadata,
  loadSessionTranscript,
} from '../SessionStore';
import { resolveAgenteamDataDir } from '../utils/data-root';
import type { ReplyPayload } from '../inbox/reply-deliver';
import { createManagementPeerReviewClient, type PeerReviewRustClient } from './rust-client';
import { extractSeatBallots } from './prompts-and-parser';
import { auditPeerReviewToolTrajectory, type PeerReviewToolCallRecord } from './tool-audit';

export interface PeerReviewStagingArtifact {
  runId: string;
  target: 'r1' | 'r2' | 'synthesis';
  seatId?: string;
  attempt: number;
  fence: number;
  terminalStatus: 'succeeded' | 'failed' | 'cancelled';
  rawContent: string;
  blindSuspect: boolean;
  toolAuditHits: string[];
  toolCalls?: PeerReviewToolCallRecord[];
  errorCode?: string;
  errorMessage?: string;
  recordedAt: string;
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_');
}

export function resolvePeerReviewStagingPath(
  runId: string,
  target: 'r1' | 'r2' | 'synthesis',
  attempt: number,
  dataDir?: string,
): string {
  const baseDir = dataDir || resolveAgenteamDataDir();
  return join(
    baseDir,
    'peer-reviews',
    `staging-${sanitizeSegment(runId)}-${sanitizeSegment(target)}-${attempt}.json`,
  );
}

async function collectLatestTurnToolCalls(sessionId: string): Promise<PeerReviewToolCallRecord[]> {
  try {
    const active = getActiveSessionTranscript(sessionId);
    const messages = active
      ? [...active.writer.projection.messages.values()]
      : (await loadSessionTranscript(sessionId)).messages;
    if (!messages.length) return [];

    // Find the last assistant message(s) belonging to the latest turn.
    const reversed = [...messages].reverse();
    const lastAssistant = reversed.find((m) => m.role === 'assistant');
    if (!lastAssistant) return [];

    const records: PeerReviewToolCallRecord[] = [];
    const content = lastAssistant.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'tool_use' || b.type === 'server_tool_use') {
          const toolName =
            typeof b.name === 'string'
              ? b.name
              : typeof b.toolName === 'string'
                ? b.toolName
                : '';
          if (toolName) {
            records.push({
              toolName,
              input: b.input,
            });
          }
        }
      }
    }
    return records;
  } catch {
    return [];
  }
}

export interface PeerReviewTurnSinkDeps {
  getMetadata?: typeof getSessionMetadata;
  rustClient?: PeerReviewRustClient;
  collectToolCalls?: (sessionId: string) => Promise<PeerReviewToolCallRecord[]>;
  dataDir?: string;
  homeDir?: string;
}

/**
 * Sidecar turn-end hook invoked when a `origin.surface === 'peer_review'`
 * session finishes a turn (complete / error / stopped).
 *
 * - For `captureOnly` turns (e.g. Synthesis / Synthesis Repair), writes an
 *   atomic staging JSON file under `<dataDir>/peer-reviews/` so the
 *   orchestrator can parse, optionally repair once, and submit the structured
 *   synthesis payload to Rust `/sink`.
 * - For R1 / R2 seat turns, extracts ballots and posts directly to Rust
 *   `POST /api/internal/peer-review/runs/:runId/sink`.
 */
export async function deliverPeerReviewTurnSink(
  sessionId: string,
  payload: ReplyPayload,
  deps: PeerReviewTurnSinkDeps = {},
): Promise<boolean> {
  const getMeta = deps.getMetadata ?? getSessionMetadata;
  const meta = getMeta(sessionId);
  if (!meta || meta.origin?.surface !== 'peer_review' || !meta.peerReviewRunContext) {
    return false;
  }

  const ctx = meta.peerReviewRunContext;
  const rawContent = typeof payload.text === 'string' ? payload.text : '';
  const terminalStatus: 'succeeded' | 'failed' | 'cancelled' =
    payload.terminalStatus === 'stopped' || payload.error?.code === 'session_aborted'
      ? 'cancelled'
      : payload.error || payload.terminalStatus === 'error'
        ? 'failed'
        : 'succeeded';

  const rustClient = deps.rustClient ?? createManagementPeerReviewClient();
  const otherSeatSessionIdSet = new Set<string>(ctx.otherSeatSessionIds ?? []);
  try {
    const liveRun = await rustClient.getRun(ctx.runId);
    for (const seat of liveRun.seats) {
      if (seat.r1.runSessionId && seat.r1.runSessionId !== sessionId) {
        otherSeatSessionIdSet.add(seat.r1.runSessionId);
      }
      if (seat.r2?.runSessionId && seat.r2.runSessionId !== sessionId) {
        otherSeatSessionIdSet.add(seat.r2.runSessionId);
      }
    }
  } catch {
    // Best-effort live run lookup; fall back to pre-populated ctx.otherSeatSessionIds
  }
  otherSeatSessionIdSet.delete(sessionId);

  const toolCalls = await (deps.collectToolCalls ?? collectLatestTurnToolCalls)(sessionId);
  const audit = auditPeerReviewToolTrajectory(toolCalls, {
    ownSessionId: sessionId,
    otherSeatSessionIds: [...otherSeatSessionIdSet],
    homeDir: ctx.homeDir ?? deps.homeDir,
  });

  if (ctx.captureOnly || ctx.target === 'synthesis') {
    const stagingPath = resolvePeerReviewStagingPath(
      ctx.runId,
      ctx.target,
      ctx.attempt,
      deps.dataDir,
    );
    mkdirSync(dirname(stagingPath), { recursive: true });
    const artifact: PeerReviewStagingArtifact = {
      runId: ctx.runId,
      target: ctx.target,
      seatId: ctx.seatId,
      attempt: ctx.attempt,
      fence: ctx.fence,
      terminalStatus,
      rawContent,
      blindSuspect: audit.blindSuspect,
      toolAuditHits: audit.toolAuditHits,
      toolCalls,
      errorCode: payload.error?.code,
      errorMessage: payload.error?.message,
      recordedAt: new Date().toISOString(),
    };
    const tmpPath = `${stagingPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(artifact, null, 2), 'utf8');
    renameSync(tmpPath, stagingPath);
    return true;
  }

  const ballots =
    terminalStatus === 'succeeded' && ctx.ballotNonce && ctx.seatId
      ? extractSeatBallots(rawContent, ctx.ballotNonce, ctx.seatId)
      : undefined;
  await rustClient.ingestSink(ctx.runId, {
    target: ctx.target,
    seatId: ctx.seatId,
    attempt: ctx.attempt,
    fence: ctx.fence,
    terminalStatus,
    rawContent,
    blindSuspect: audit.blindSuspect,
    toolAuditHits: audit.toolAuditHits,
    ballots,
    errorCode: payload.error?.code,
    errorMessage: payload.error?.message,
  });
  return true;
}
