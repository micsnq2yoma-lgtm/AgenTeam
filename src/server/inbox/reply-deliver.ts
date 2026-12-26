import { currentSessionActivityToken } from '../session-engine/activity-reporter';
// Session Inbox reply pushback (PRD 0.2.18 §5.5).
//
// 由 target sidecar 的 turn-end hook 调用:
//   - Builtin runtime: agent-session.ts SDK `result` event handler
//   - External runtime: external-session.ts persistTurnResult 之后
//   - Builtin abort path: abortPersistentSession() cleanup
//
// 流程:
//   1. 拿 turn-end 累积的 text(+ attachments + 可选 error)
//   2. 构造 PendingInboxMessage(kind=Reply, replyBack=false)
//   3. POST 到 Rust /api/inbox/deliver(同一个跨 sidecar 通道)
//   4. Rust 把 reply 推回 caller sidecar 的 /api/inbox/drain
//   5. Caller sidecar drain handler 用 AgenTeam Session Event Protocol v1
//      的 send.result 注入 enqueueUserMessage
//   6. Caller AI 在下一个 turn 看到系统推送结果

import { randomUUID } from 'crypto';
import { cancellableFetch } from '../utils/cancellation';
import { managementRequestHeaders } from '../utils/management-api-client';
import { sanitizeInboxLabel } from './sanitize-label';
import { deriveSessionLabel } from './derive-label';
import { getSessionMetadata, getSessionData } from '../SessionStore';
import type { InboxTurnMeta, PendingInboxMessage, DeliverOutcome } from './types';
import { deliverNetworkReturn } from '../agent-network/return';
import { listPendingSessionWatches } from './watch-registry';
import { buildReplyBody, materializeReplyBody, type MaterializedReply, type ReplyPayload } from './reply-body';
import { settlePersistedInboxTurnMetas } from './turn-meta-store';
import {
  checkReplyDelivery,
  markInboxRequestSettled,
  readInboxRequestRecord,
  type InboxRequestState,
} from './delivery-guard';

export { buildReplyBody };
export type { ReplyPayload };

const TERMINAL_REPLY_STATES: ReadonlySet<InboxRequestState> = new Set([
  'replied',
  'accepted_no_reply',
  'late_dropped',
  'session_gone',
  'failed',
  'rejected',
  'expired',
]);

const TERMINAL_REPLY_REJECT_REASONS: ReadonlySet<string> = new Set([
  'SESSION_DELETED',
  'SESSION_ARCHIVED',
  'SOURCE_SESSION_ARCHIVED',
  'SOURCE_SESSION_DELETED',
  'SESSION_OWNERSHIP_CHANGED',
  'SESSION_OWNERSHIP_AMBIGUOUS',
]);

async function getFirstUserMessageText(sessionId: string): Promise<string> {
  try {
    const data = (await getSessionData(sessionId));
    if (!data) return '';
    for (const msg of data.messages) {
      if (msg.role === 'user') {
        const content = msg.content;
        if (typeof content === 'string') return content;
        return '';
      }
    }
  } catch {
    // ignore
  }
  return '';
}

/// Main entry: push a reply back to caller.
///
/// `currentSessionId` is THIS sidecar's session id (the target session that
/// just finished a turn).
///
/// Returns true on successful delivery, false otherwise (errors are logged but
/// not thrown — fire-and-forget design).
export async function deliverInboxReply(
  currentSessionId: string,
  inboxMeta: InboxTurnMeta,
  payload: ReplyPayload,
): Promise<boolean> {
  // ISS-027-03: late receipts must never cross into a rotated round or a new
  // owner. Drop before materializing refs or calling /api/inbox/deliver.
  const replyGuard = checkReplyDelivery({
    requestMessageId: inboxMeta.originalMessageId,
    fromSessionId: currentSessionId,
    toSessionId: inboxMeta.fromSessionId,
  });
  if (!replyGuard.ok) {
    console.warn(
      `[inbox/reply] dropped late reply for request ${inboxMeta.originalMessageId}: ${replyGuard.code} (${replyGuard.error ?? ''})`,
    );
    markInboxRequestSettled(inboxMeta.originalMessageId, 'late_dropped', {
      reason: replyGuard.code,
    });
    settlePersistedInboxTurnMetas([inboxMeta], currentSessionId);
    return false;
  }
  // A crash between HTTP delivery and turn-meta settlement can replay the same
  // reply after restart. Terminal registry state suppresses duplicate delivery
  // while recording the durable duplicate-settlement trace.
  const existingRecord = readInboxRequestRecord(inboxMeta.originalMessageId);
  if (existingRecord && TERMINAL_REPLY_STATES.has(existingRecord.state)) {
    markInboxRequestSettled(
      inboxMeta.originalMessageId,
      existingRecord.state as Parameters<typeof markInboxRequestSettled>[1],
      { reason: 'duplicate_terminal_replay' },
    );
    settlePersistedInboxTurnMetas([inboxMeta], currentSessionId);
    console.warn(
      `[inbox/reply] suppressed duplicate reply for terminal request ${inboxMeta.originalMessageId} (${existingRecord.state})`,
    );
    return false;
  }
  const watchIds = payload.turnId ? listPendingSessionWatches().filter(watch =>
    watch.turnId === payload.turnId && watch.targetSessionId === currentSessionId &&
    watch.watcherSessionId === inboxMeta.fromSessionId && !watch.networkReturn && !inboxMeta.networkReturn &&
    (watch.resultMode ?? 'full') === (inboxMeta.resultMode ?? 'full')).map(watch => watch.watchId) : [];
  // Derive reply sender label (= this session, the target that produced the reply)
  const myMeta = getSessionMetadata(currentSessionId) ?? null;
  const rawLabel = deriveSessionLabel(
    myMeta,
    myMeta ? await getFirstUserMessageText(currentSessionId) : undefined,
  );
  const fromLabel = sanitizeInboxLabel(rawLabel);

  const messageId = randomUUID();
  const fullText = buildReplyBody(payload);
  const failed = !!payload.error || payload.terminalStatus === 'error' || payload.terminalStatus === 'stopped';
  const isEmptyNeedsCheck =
    !failed
    && payload.text.trim().length === 0
    && !(payload.attachmentHints && payload.attachmentHints.length > 0);
  // A remote network return may be consumed on another device, where a local
  // ref path is unreadable — keep those payloads inline so nothing is lost.
  let materialized: MaterializedReply = { text: fullText };
  // Recovered metadata can predate admission checks. Never send a local reference remotely.
  if (inboxMeta.networkReturn && inboxMeta.resultMode !== undefined && inboxMeta.resultMode !== 'full') return false;
  if (!inboxMeta.networkReturn) {
    try {
      materialized = await materializeReplyBody(fullText, {
        messageId,
        resultMode: inboxMeta.resultMode,
        status: failed ? 'error' : 'ok',
        turnId: payload.turnId,
        requestEventIds: [inboxMeta.originalMessageId],
      });
    } catch {
      // Keep the request pending. Never downgrade a protected result to inline.
      console.error('[inbox/reply] result storage failed');
      return false;
    }
  }
  const text = materialized.text;
  const createdAt = new Date().toISOString();
  const message: PendingInboxMessage = {
    messageId,
    fromSessionId: currentSessionId,
    fromLabel,
    toSessionId: inboxMeta.fromSessionId,
    text,
    replyBack: false, // 重要:reply 的 replyBack 恒为 false,避免无限往返
    timestampMs: Date.now(),
    kind: 'reply',
    inReplyTo: inboxMeta.originalSnippet,
    sessionEvent: {
      version: 1,
      type: 'send.result',
      eventId: messageId,
      requestEventId: inboxMeta.originalMessageId,
      sourceSessionId: currentSessionId,
      sourceLabel: fromLabel,
      targetSessionId: inboxMeta.fromSessionId,
      status: failed ? 'error' : 'ok',
      terminalReason: isEmptyNeedsCheck
        ? 'needs_check'
        : (failed ? (payload.terminalStatus === 'stopped' ? 'stopped' : 'error') : 'completed'),
      errorCode: payload.error?.code ?? (isEmptyNeedsCheck ? 'empty_response_needs_check' : undefined),
      createdAt,
      payload: text,
      ...(payload.turnId ? { turnId: payload.turnId } : {}),
      ...(payload.terminalStatus ? { terminalStatus: payload.terminalStatus } : {}),
      resultSource: 'live',
      requestEventIds: [inboxMeta.originalMessageId],
      ...(watchIds.length ? { watchIds } : {}),
    },
  };

  let shouldSettle = false;
  try {
    if (inboxMeta.networkReturn) {
      const delivered =
        (await deliverNetworkReturn(inboxMeta.networkReturn, message.sessionEvent!)) === 'delivered';
      if (delivered) {
        shouldSettle = true;
        markInboxRequestSettled(inboxMeta.originalMessageId, 'replied', { reason: 'network_return' });
      }
      return delivered;
    }

    // Resolve caller workspace path for resume (caller may have gone idle)
    const callerMeta = getSessionMetadata(inboxMeta.fromSessionId);
    const resumeWorkspacePath = callerMeta?.agentDir;

    const managementPort = process.env.AGENTEAM_MANAGEMENT_PORT;
    if (!managementPort) {
      console.error('[inbox/reply] AGENTEAM_MANAGEMENT_PORT not set — cannot push reply');
      return false;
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
            resumeWorkspacePath,
          }),
        },
        // Match Rust local_http::json_client 30s timeout.
        { timeoutMs: 30_000 },
      );

      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        console.warn(
          `[inbox/reply] management API ${resp.status} when pushing reply to ${inboxMeta.fromSessionId}: ${text.slice(0, 200)}`,
        );
        if (resp.status === 404 || resp.status === 410) {
          shouldSettle = true;
          markInboxRequestSettled(inboxMeta.originalMessageId, 'session_gone', {
            reason: `http_${resp.status}`,
          });
        }
        return false;
      }

      const json = (await resp.json().catch(() => null)) as
        | { ok: boolean; outcome?: DeliverOutcome }
        | null;
      if (!json?.ok) {
        console.warn(`[inbox/reply] management API returned ok=false for reply ${message.messageId}`);
        return false;
      }
      const outcome = json.outcome;
      if (outcome?.status === 'delivered') {
        shouldSettle = true;
        markInboxRequestSettled(inboxMeta.originalMessageId, 'replied', { reason: 'delivered' });
        console.log(
          `[inbox/reply] reply delivered to ${inboxMeta.fromSessionId} msg_id=${message.messageId} (in_reply_to msg ${inboxMeta.originalMessageId})`,
        );
        return true;
      }
      if (outcome?.status === 'session_not_found') {
        shouldSettle = true;
        markInboxRequestSettled(inboxMeta.originalMessageId, 'session_gone', {
          reason: 'session_not_found',
        });
      }
      if (outcome?.status === 'rejected') {
        // Only archive/ownership guard rejections are terminal. Transient
        // runtime/queue rejections must keep both registry and turn meta so a
        // retry or restart can still deliver the reply.
        const reason = (outcome.reason ?? '').trim();
        if (TERMINAL_REPLY_REJECT_REASONS.has(reason)) {
          shouldSettle = true;
          markInboxRequestSettled(inboxMeta.originalMessageId, 'late_dropped', {
            reason,
          });
        }
      }
      console.warn(
        `[inbox/reply] reply to ${inboxMeta.fromSessionId} not delivered: ${JSON.stringify(outcome)}`,
      );
      return false;
    } catch (err) {
      console.error('[inbox/reply] HTTP failure pushing reply:', err);
      return false;
    }
  } finally {
    // ISS-021 P0-4: Only settle persisted InboxTurnMeta once delivery is
    // confirmed or the target session is permanently gone; keep on transient
    // failures so a retry / restart does not drop the callback.
    if (shouldSettle) {
      settlePersistedInboxTurnMetas([inboxMeta], currentSessionId);
    }
  }
}
