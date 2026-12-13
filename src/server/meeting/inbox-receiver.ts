import { randomUUID } from 'node:crypto';

import type { TranscriptMessage, TranscriptOperation } from '../../shared/sessionTranscript';
import type {
  MeetingAgentReplyMeta,
  MeetingUserMessageMeta,
} from '../../shared/types/meeting';
import {
  activateSessionTranscript,
  getActiveSessionTranscript,
} from '../SessionStore';
import type { DrainResponse, PendingInboxMessage } from '../inbox/types';
import { toClientTranscriptOperation } from '../session-transcript/client';
import { broadcast } from '../sse';

export type ActiveMeetingTranscript = NonNullable<ReturnType<typeof getActiveSessionTranscript>>;

export interface MeetingInboxReceiverDeps {
  getTranscript?: (sessionId: string) => Promise<ActiveMeetingTranscript | undefined>;
  broadcastOperation?: (
    transcript: ActiveMeetingTranscript,
    operation: TranscriptOperation,
  ) => void;
  createId?: () => string;
  nowIso?: () => string;
}

function defaultBroadcastOperation(
  transcript: ActiveMeetingTranscript,
  operation: TranscriptOperation,
): void {
  const projected = toClientTranscriptOperation(operation);
  if (!projected) return;
  broadcast('chat:transcript-operation', {
    sessionId: transcript.writer.status.sessionId,
    generation: transcript.writer.status.generation,
    instanceId: transcript.writer.status.instanceId,
    operation: projected,
  });
}

async function defaultGetTranscript(sessionId: string): Promise<ActiveMeetingTranscript | undefined> {
  return getActiveSessionTranscript(sessionId) ?? (await activateSessionTranscript(sessionId));
}

function isSendRequestMessage(msg: PendingInboxMessage): boolean {
  return msg.kind === 'request' || msg.sessionEvent?.type === 'send.request';
}

function isSendResultMessage(msg: PendingInboxMessage): boolean {
  return msg.kind === 'reply' || msg.sessionEvent?.type === 'send.result';
}

interface ParsedSendResult {
  eventId: string;
  requestEventId?: string;
  sourceSessionId: string;
  sourceLabel: string;
  status: 'ok' | 'error';
  errorCode?: string;
  payload: string;
}

function parseSendResult(msg: PendingInboxMessage): ParsedSendResult | null {
  if (msg.sessionEvent?.type === 'send.result') {
    return {
      eventId: msg.sessionEvent.eventId || msg.messageId,
      requestEventId: msg.sessionEvent.requestEventId,
      sourceSessionId: msg.sessionEvent.sourceSessionId,
      sourceLabel: msg.sessionEvent.sourceLabel || msg.fromLabel || msg.sessionEvent.sourceSessionId,
      status: msg.sessionEvent.status === 'error' ? 'error' : 'ok',
      errorCode: msg.sessionEvent.errorCode,
      payload: msg.sessionEvent.payload || msg.text || '(no text response)',
    };
  }
  if (msg.kind === 'reply' && msg.fromSessionId) {
    const isError = msg.text.startsWith('[ERROR ');
    return {
      eventId: msg.messageId,
      sourceSessionId: msg.fromSessionId,
      sourceLabel: msg.fromLabel || msg.fromSessionId,
      status: isError ? 'error' : 'ok',
      payload: msg.text || '(no text response)',
    };
  }
  return null;
}

function hasRecordedReplyEvent(
  messages: Iterable<TranscriptMessage>,
  eventId: string,
): boolean {
  for (const item of messages) {
    if (item.meetingMeta?.kind === 'agent-reply' && item.meetingMeta.eventId === eventId) {
      return true;
    }
  }
  return false;
}

function findMatchingUserMessage(
  messages: Iterable<TranscriptMessage>,
  requestEventId: string,
): { message: TranscriptMessage; meta: MeetingUserMessageMeta; dispatchIndex: number } | null {
  for (const item of messages) {
    if (item.meetingMeta?.kind !== 'user-message') continue;
    const idx = item.meetingMeta.dispatches.findIndex(
      (dispatch) => dispatch.requestEventId === requestEventId,
    );
    if (idx >= 0) {
      return { message: item, meta: item.meetingMeta, dispatchIndex: idx };
    }
  }
  return null;
}

/**
 * Single drain interception point for `sessionKind === 'meeting'` Sessions (A2).
 *
 * Never invokes `engine.enqueueInboxMessage`, so incoming results or stray
 * events can never accidentally wake the Meeting Assistant.
 *
 * Inbound handling policy:
 * - `send.request`: explicitly rejected (`accepted: false`) so external agents
 *   cannot inject prompts into or wake a meeting room.
 * - `send.result` matching a recorded meeting dispatch: persists speaker reply
 *   and updates the originating user message's dispatch status via V2 writer.
 * - Unmatched `send.result` and `watch.*` / other events: explicitly dropped
 *   with `accepted: true` so they neither pollute the meeting log nor trigger
 *   spurious delivery retries.
 */
export async function handleMeetingInboxDrain(
  meetingSessionId: string,
  messages: PendingInboxMessage[],
  deps: MeetingInboxReceiverDeps = {},
): Promise<DrainResponse> {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { accepted: false, reason: 'empty message batch' };
  }

  let acceptedAny = false;
  const rejectReasons: string[] = [];
  const getTranscript = deps.getTranscript ?? defaultGetTranscript;
  const createId = deps.createId ?? randomUUID;
  const nowIso = deps.nowIso ?? (() => new Date().toISOString());

  for (const msg of messages) {
    if (isSendRequestMessage(msg)) {
      rejectReasons.push(`${msg.messageId}: meeting_session_rejects_send_request`);
      continue;
    }

    if (!isSendResultMessage(msg)) {
      // Unrelated watch.* or system events are dropped without waking the assistant.
      acceptedAny = true;
      continue;
    }

    const parsed = parseSendResult(msg);
    if (!parsed) {
      acceptedAny = true;
      continue;
    }

    const transcript = await getTranscript(meetingSessionId);
    if (!transcript) {
      rejectReasons.push(`${msg.messageId}: meeting_transcript_unavailable`);
      continue;
    }

    if (hasRecordedReplyEvent(transcript.writer.projection.messages.values(), parsed.eventId)) {
      acceptedAny = true;
      continue;
    }

    const matched = parsed.requestEventId
      ? findMatchingUserMessage(
          transcript.writer.projection.messages.values(),
          parsed.requestEventId,
        )
      : null;

    if (!matched) {
      // Unmatched send.result has no owning meeting dispatch; drop silently
      // rather than polluting the group transcript or waking the assistant.
      acceptedAny = true;
      continue;
    }

    const dispatch = matched.meta.dispatches[matched.dispatchIndex]!;
    if (!dispatch.targetSessionId || parsed.sourceSessionId !== dispatch.targetSessionId) {
      console.warn(
        `[meeting/inbox] ignoring send.result eventId=${parsed.eventId} requestEventId=${parsed.requestEventId}: sourceSessionId=${parsed.sourceSessionId} does not match recorded targetSessionId=${dispatch.targetSessionId ?? '<none>'}`,
      );
      acceptedAny = true;
      continue;
    }

    const replyMessageId = createId();
    const timestamp = nowIso();
    const replyMeta: MeetingAgentReplyMeta = {
      kind: 'agent-reply',
      speakerType: dispatch.targetType,
      ...(dispatch.employeeId ? { employeeId: dispatch.employeeId } : {}),
      ...(dispatch.teamAgentId ? { teamAgentId: dispatch.teamAgentId } : {}),
      ...(dispatch.teamName ? { teamName: dispatch.teamName } : {}),
      speakerName: dispatch.displayName || parsed.sourceLabel,
      sourceSessionId: parsed.sourceSessionId,
      requestEventId: parsed.requestEventId,
      inReplyToMessageId: matched.message.id,
      eventId: parsed.eventId,
      status: parsed.status,
      ...(parsed.errorCode ? { errorCode: parsed.errorCode } : {}),
    };

    const replyMessage: TranscriptMessage = {
      id: replyMessageId,
      role: 'assistant',
      content: parsed.payload,
      timestamp,
      transcriptState: 'complete',
      meetingMeta: replyMeta,
    };

    const nextDispatches = matched.meta.dispatches.map((entry, idx) =>
      idx === matched.dispatchIndex
        ? {
            ...entry,
            status: parsed.status === 'error' ? ('failed' as const) : ('replied' as const),
            ...(parsed.errorCode ? { errorCode: parsed.errorCode } : {}),
            replyMessageId,
            updatedAt: timestamp,
          }
        : entry,
    );
    const nextUserMeta: MeetingUserMessageMeta = {
      ...matched.meta,
      dispatches: nextDispatches,
    };

    // Single V2 writer serialization (A1): boundary=true keeps this independent
    // of any in-flight assistant streaming message while preserving monotonic revisions.
    const emitTranscriptOp = deps.broadcastOperation ?? defaultBroadcastOperation;
    const createReplyOp: TranscriptOperation = { kind: 'message-create', message: replyMessage };
    const updateUserOp: TranscriptOperation = {
      kind: 'message-update',
      messageId: matched.message.id,
      details: { meetingMeta: nextUserMeta },
    };
    transcript.writer.observe(createReplyOp, true);
    emitTranscriptOp(transcript, createReplyOp);
    transcript.writer.observe(updateUserOp, true);
    emitTranscriptOp(transcript, updateUserOp);
    await transcript.writer.flush();
    acceptedAny = true;
  }

  if (rejectReasons.length > 0) {
    return {
      accepted: false,
      reason: rejectReasons.join('; '),
    };
  }
  if (acceptedAny) {
    return { accepted: true };
  }
  return {
    accepted: false,
    reason: 'meeting_inbox_rejected',
  };
}
