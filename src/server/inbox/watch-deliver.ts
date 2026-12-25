import { currentSessionActivityToken } from '../session-engine/activity-reporter';
import { materializeReplyBody } from './reply-body';
import { randomUUID } from 'crypto';

import { cancellableFetch } from '../utils/cancellation';
import { managementRequestHeaders } from '../utils/management-api-client';
import { buildReplyBody, deliverInboxReply, type ReplyPayload } from './reply-deliver';
import {
  claimPendingSessionWatch,
  listPendingSessionWatches,
  restorePendingSessionWatch,
  settlePendingSessionWatch,
} from './watch-registry';
import type { PendingInboxMessage, DeliverOutcome, InboxTurnMeta } from './types';
import { deliverNetworkReturn } from '../agent-network/return';
import { getSessionMetadata } from '../SessionStore';

const ACCEPTED_WATCH_OUTCOMES = new Set(['delivered', 'accepted', 'queued', 'persisted']);

type WatchReceiptDecision = 'settle' | 'retry';

function readOutcomeStatus(outcome: DeliverOutcome | undefined): string | undefined {
  if (!outcome || typeof outcome !== 'object') return undefined;
  const status = (outcome as { status?: unknown }).status;
  return typeof status === 'string' ? status : undefined;
}

function classifyLocalWatchReceipt(json: { ok: boolean; outcome?: DeliverOutcome } | null): WatchReceiptDecision {
  // A 2xx without a parseable receipt is ambiguous: Rust may already have
  // admitted the event. Settle instead of replaying a second terminal event.
  if (!json) return 'settle';
  if (!json.ok) return 'retry';
  const status = readOutcomeStatus(json.outcome);
  if (status && ACCEPTED_WATCH_OUTCOMES.has(status)) return 'settle';
  if (status === 'unconfirmed') return 'settle';
  if (status === 'delivery_failed') {
    // Only Rust's structured ambiguity flag can settle a delivery failure.
    // Legacy or missing flags stay on the safe retry side so definite
    // failures (connect refused, builder errors, 4xx) are never swallowed.
    return (json.outcome as { ambiguous?: unknown }).ambiguous === true ? 'settle' : 'retry';
  }
  return 'retry';
}

function isAmbiguousTransportFailure(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const failure = err as { name?: unknown; code?: unknown; cause?: { code?: unknown } };
  const name = typeof failure.name === 'string' ? failure.name : '';
  const code = typeof failure.code === 'string' ? failure.code
    : typeof failure.cause?.code === 'string' ? failure.cause.code : '';
  return name === 'AbortError' || name === 'TimeoutError'
    || code === 'ABORT_ERR' || code === 'UND_ERR_ABORTED'
    || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT'
    || code === 'UND_ERR_SOCKET' || code === 'ECONNRESET' || code === 'EPIPE' || code === 'ETIMEDOUT';
}

export async function deliverSessionWatchEvents(
  currentSessionId: string,
  payload: ReplyPayload,
  inboxMetas: readonly InboxTurnMeta[] = [],
): Promise<void> {
  const peerReviewMeta = getSessionMetadata(currentSessionId);
  if (
    peerReviewMeta?.origin?.surface === 'peer_review' &&
    peerReviewMeta.peerReviewRunContext
  ) {
    try {
      const { deliverPeerReviewTurnSink } = await import('../peer-review/turn-sink');
      await deliverPeerReviewTurnSink(currentSessionId, payload);
    } catch (err) {
      console.error('[peer-review] turn-end sink delivery failed:', err);
    }
  }

  const watches = listPendingSessionWatches();
  // The turn owner coordinates one local notification before either delivery
  // can yield. Each network route keeps its own source-owned settlement.
  const replies = inboxMetas.filter(meta => meta.replyBack).map(meta => ({
    meta, delivery: deliverInboxReply(currentSessionId, meta, payload),
  }));
  const reply = Promise.all(replies.map(item => item.delivery));
  if (watches.length === 0) { await reply; return; }

  const managementPort = process.env.AGENTEAM_MANAGEMENT_PORT;
  if (!managementPort && watches.some(watch => !watch.networkReturn)) {
    for (const watch of watches) if (watch.networkReturn) settlePendingSessionWatch(watch.watchId);
    console.error('[session-watch] AGENTEAM_MANAGEMENT_PORT not set — cannot push watch events');
    await reply;
    return;
  }

  const fullText = buildReplyBody(payload);
  const isError = !!payload.error || payload.terminalStatus === 'error' || payload.terminalStatus === 'stopped';

  await Promise.all([reply, ...watches.map(async pending => {
    // A later queued turn cannot settle an observation of an earlier turn.
    if (pending.turnId && pending.turnId !== payload.turnId) return;
    if (pending.targetSessionId !== currentSessionId) {
      console.warn(
        `[session-watch] dropping watch ${pending.watchId}: target mismatch current=${currentSessionId} watch=${pending.targetSessionId}`,
      );
      settlePendingSessionWatch(pending.watchId);
      return;
    }
    // Claim synchronously before any await so racing terminal pushes (for
    // example watch.completed and a session_aborted cleanup) observe one owner.
    const watch = claimPendingSessionWatch(pending.watchId);
    if (!watch) return;
    const retry = () => restorePendingSessionWatch(watch);
    const settle = () => settlePendingSessionWatch(watch.watchId);

    const matchingReplies = replies.filter(item => !item.meta.networkReturn && !watch.networkReturn
      && (watch.resultMode ?? 'full') === (item.meta.resultMode ?? 'full')
      && payload.turnId && watch.turnId === payload.turnId && watch.watcherSessionId === item.meta.fromSessionId);
    if (matchingReplies.length > 0) {
      let delivered = false;
      try {
        delivered = (await Promise.all(matchingReplies.map(item => item.delivery))).every(Boolean);
      } catch (err) {
        retry();
        throw err;
      }
      if (delivered) settle(); else retry();
      return;
    }

    const eventId = randomUUID();
    let latestResult = fullText;
    if (!watch.networkReturn) {
      try {
        latestResult = (await materializeReplyBody(fullText, {
          messageId: eventId, resultMode: watch.resultMode, turnId: payload.turnId,
          status: isError ? 'error' : 'ok', requestEventIds: payload.requestEventIds,
        })).text;
      } catch {
        console.error('[session-watch] result storage failed');
        retry();
        return;
      }
    }
    const message: PendingInboxMessage = {
      messageId: eventId,
      fromSessionId: currentSessionId,
      fromLabel: watch.targetLabel,
      toSessionId: watch.watcherSessionId,
      text: latestResult,
      replyBack: false,
      timestampMs: Date.now(),
      kind: 'event',
      inReplyTo: null,
      sessionEvent: {
        version: 1,
        type: isError ? 'watch.error' : 'watch.completed',
        eventId,
        watchId: watch.watchId,
        sourceSessionId: currentSessionId,
        sourceLabel: watch.targetLabel,
        targetSessionId: watch.watcherSessionId,
        targetStateAtRegistration: watch.targetStateAtRegistration,
        finalState: isError ? 'error' : 'idle',
        terminalReason: payload.error?.code ?? (isError ? payload.terminalStatus : 'completed'),
        createdAt: new Date().toISOString(),
        latestResult,
        ...(payload.turnId ? { turnId: payload.turnId } : {}),
        ...(payload.terminalStatus ? { terminalStatus: payload.terminalStatus } : {}),
        resultSource: 'live',
        ...(payload.requestEventIds ? { requestEventIds: payload.requestEventIds } : {}),
      },
    };

    if (watch.networkReturn) {
      if (watch.resultMode !== undefined && watch.resultMode !== 'full') {
        retry();
        return;
      }
      // Remote watches are one-shot even when the original source disappears.
      // Keeping them pending would replay a result after a later reconnection.
      try { await deliverNetworkReturn(watch.networkReturn, message.sessionEvent!); }
      finally { settle(); }
      return;
    }

    try {
      const token = currentSessionActivityToken();
      const resp = await cancellableFetch(
        `http://127.0.0.1:${managementPort}/api/inbox/deliver`,
        {
          method: 'POST',
          headers: { ...managementRequestHeaders(), ...(token ? { 'X-AgenTeam-Session-Activity-Token': token } : {}) },
          body: JSON.stringify({
            callerSidecarId: process.env.AGENTEAM_SIDECAR_ID,
            message,
            resumeWorkspacePath: watch.watcherResumeWorkspacePath,
          }),
        },
        { timeoutMs: 30_000 },
      );
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        console.warn(
          `[session-watch] management API ${resp.status} when pushing watch ${watch.watchId}: ${text.slice(0, 200)}`,
        );
        retry();
        return;
      }
      const json = (await resp.json().catch(() => null)) as
        | { ok: boolean; outcome?: DeliverOutcome }
        | null;
      if (classifyLocalWatchReceipt(json) === 'settle') {
        settle();
        return;
      }
      console.warn(
        `[session-watch] watch ${watch.watchId} not delivered: ${JSON.stringify(json?.outcome)}`,
      );
      retry();
    } catch (err) {
      if (isAmbiguousTransportFailure(err)) {
        // The HTTP connection died after Rust may already have admitted the
        // delivery; settling keeps the terminal event once-only.
        console.warn(
          `[session-watch] watch ${watch.watchId} delivery receipt is ambiguous; settling without duplicate:`,
          err,
        );
        settle();
      } else {
        console.error('[session-watch] HTTP failure pushing watch event:', err);
        retry();
      }
    }
  })]);
}
