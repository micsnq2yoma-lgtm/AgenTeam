import { isInboxResultMode } from '../../shared/inboxResultMode';
// Session Inbox drain handler — POST /api/inbox/drain (PRD 0.2.18).
//
// 由 Rust 端 `cmd_inbox_deliver` 在 push pending_inbox_messages 后调用,把同样
// 的 message payload 直接 POST 过来。Drain handler 取出 messages → 包裹
// AgenTeam Session Event Protocol v1 prompt → 调用 enqueueUserMessage /
// sendExternalMessage 注入。
//
// 关键设计:
//   - Request 类型携带 replyBack 标记;target turn-end 时根据这个标记决定是否
//     反向推 reply(逻辑在 agent-session.ts result handler / external-session.ts
//     persistTurnResult hook 中)。
//   - Reply 类型的 replyBack 恒为 false——避免 reply 的 reply 形成无限往返。
//   - 注入时统一走 session-event renderer,避免 prompt injection
//     (`</agenteam-session-event>` 闭合标签注入等)。

import { channelHandoffSchema, type ChannelHandoff } from '../../shared/channelHandoff';
import { renderSessionEventPrompt } from './session-event';
import { buildInReplyToSnippet } from './types';
import type { PendingInboxMessage, DrainResponse, InboxTurnMeta } from './types';
import type { SessionEvent } from './session-event';
import type { DispatchGuard, QueuedWorkAttachment } from '../session-core/turn-queue';
import type { InboxAdmissionResult } from '../session-engine/types';
import type { AttachmentRefImagePayload } from '../runtimes/types';
import { buildNetworkResumeReminder, buildTaskCommentReminder } from '../../shared/systemReminder';
import { parseNetworkReturnReference } from '../../shared/agentNetworkReturn';
import {
  InboxEventCoalescer,
  isCoalescableInboxMessage,
  resolveInboxCoalesceOptions,
} from './coalesce';
import { maybeAppendLongSessionRotationReminder } from './rotation-advisory';

function nowIsoFromMessage(msg: PendingInboxMessage): string {
  return new Date(msg.timestampMs || Date.now()).toISOString();
}

function legacySendRequestEvent(msg: PendingInboxMessage): SessionEvent {
  return {
    version: 1,
    type: 'send.request',
    eventId: msg.messageId,
    sourceSessionId: msg.fromSessionId,
    sourceKind: msg.sourceKind ?? 'internal-session',
    sourceLabel: msg.fromLabel,
    targetSessionId: msg.toSessionId,
    sourceNotification: msg.replyBack ? 'auto' : 'none',
    createdAt: nowIsoFromMessage(msg),
    payload: msg.text,
  };
}

function legacySendResultEvent(msg: PendingInboxMessage): SessionEvent {
  if (!msg.fromSessionId) throw new Error('legacy send.result requires a source Session');
  return {
    version: 1,
    type: 'send.result',
    eventId: msg.messageId,
    sourceSessionId: msg.fromSessionId,
    sourceLabel: msg.fromLabel,
    targetSessionId: msg.toSessionId,
    status: msg.text.startsWith('[ERROR ') ? 'error' : 'ok',
    terminalReason: msg.text.startsWith('[ERROR ') ? 'error' : 'completed',
    createdAt: nowIsoFromMessage(msg),
    payload: msg.text,
  };
}

export function buildSessionEventPrompt(msg: PendingInboxMessage): string {
  if (msg.sessionEvent?.type === 'space.issue_delivery') {
    throw new Error('SPACE_DELIVERY_RETIRED');
  }
  if (msg.kind === 'event' && msg.sessionEvent?.type === 'task.comment') {
    return buildTaskCommentReminder({
      taskId: msg.sessionEvent.taskId,
      taskName: msg.sessionEvent.taskName,
      taskMdPath: msg.sessionEvent.taskMdPath,
      commentId: msg.sessionEvent.commentId,
      targetSessionId: msg.sessionEvent.targetSessionId,
      replyContext: msg.sessionEvent.replyContext,
      visibleUserMessage: msg.text,
    });
  }
  if (msg.sessionEvent?.type === 'network.resume') {
    if (msg.kind !== 'event' || msg.replyBack || msg.networkReturn
      || msg.toSessionId !== msg.sessionEvent.targetSessionId) {
      throw new Error('Invalid network resume transport identity');
    }
    return buildNetworkResumeReminder();
  }
  if (msg.sessionEvent?.type === 'queued.message') {
    if (msg.kind !== 'request' || msg.replyBack || msg.networkReturn
      || msg.toSessionId !== msg.sessionEvent.targetSessionId
      || msg.messageId !== msg.sessionEvent.eventId) {
      throw new Error('Invalid queued message transport identity');
    }
    return msg.text;
  }
  if (msg.sessionEvent) {
    return renderSessionEventPrompt(msg.sessionEvent);
  }
  if (msg.kind === 'reply') {
    return renderSessionEventPrompt(legacySendResultEvent(msg));
  }
  if (msg.kind === 'event') {
    if (!msg.fromSessionId) throw new Error('legacy watch event requires a source Session');
    return renderSessionEventPrompt({
      version: 1,
      type: 'watch.error',
      eventId: msg.messageId,
      watchId: msg.messageId,
      sourceSessionId: msg.fromSessionId,
      sourceLabel: msg.fromLabel,
      targetSessionId: msg.toSessionId,
      targetStateAtRegistration: 'unknown',
      finalState: 'error',
      terminalReason: 'missing_session_event',
      createdAt: nowIsoFromMessage(msg),
      latestResult: msg.text || 'Missing structured session event payload.',
    });
  }
  return renderSessionEventPrompt(legacySendRequestEvent(msg));
}

/// Build per-turn InboxTurnMeta to bind on the dequeued message. Only present
/// for Request kind with replyBack=true — Reply kind never triggers further reply.
export function buildTurnMeta(msg: PendingInboxMessage): InboxTurnMeta | undefined {
  const networkReturn = msg.networkReturn == null ? undefined : parseNetworkReturnReference(msg.networkReturn);
  if (networkReturn === null || networkReturn && msg.sourceKind === 'external-cli') {
    throw new Error('invalid network return context');
  }
  const mode = msg.sessionEvent?.type === 'send.request' ? msg.sessionEvent.resultMode : undefined;
  if (mode !== undefined && (!isInboxResultMode(mode) || (networkReturn && mode !== 'full'))) {
    throw new Error('invalid result mode');
  }
  if (msg.kind === 'reply') return undefined;
  if (msg.kind === 'event') return undefined;
  if (!msg.replyBack) return undefined;
  if (!msg.fromSessionId) {
    throw new Error('replyBack requires an internal source Session');
  }
  return {
    fromSessionId: msg.fromSessionId,
    fromLabel: msg.fromLabel,
    replyBack: true,
    originalMessageId: msg.messageId,
    ...(mode ? { resultMode: mode } : {}),
    originalSnippet: buildInReplyToSnippet(msg.text),
    ...(networkReturn ? { networkReturn } : {}),
  };
}

/// Function signature for the message injector. Different runtimes provide
/// different implementations — agent-session for builtin SDK, external-session
/// for CC CLI / Codex. The wrapper passes inboxMeta along for turn-end
/// reply binding.
export type InboxInjector = (
  text: string,
  inboxMeta?: InboxTurnMeta,
  options?: {
    allowLazySessionMaterialization?: boolean;
    independentTurn?: boolean;
    queueId?: string;
    /** Original durable queue id of a recovered pre-admission request. */
    queuedMessageRecoveryQueueId?: string;
    beforeDispatch?: DispatchGuard;
    taskNotification?: import('./session-event').TaskResultEvent;
    channelHandoff?: { eventId: string; targetSessionId: string; handoff: ChannelHandoff };
    attachments?: QueuedWorkAttachment[];
  },
) => Promise<InboxAdmissionResult>;

/** Restore durable queued-message attachment refs into Sidecar image ingress payloads. */
export function queuedWorkAttachmentsToImages(
  attachments: QueuedWorkAttachment[] | undefined,
): AttachmentRefImagePayload[] | undefined {
  if (!attachments || attachments.length === 0) return undefined;
  const images: AttachmentRefImagePayload[] = [];
  for (const att of attachments) {
    if (!att.relativePath || !att.mimeType) continue;
    if (att.isImage === false) continue;
    if (!att.mimeType.startsWith('image/') && att.isImage !== true) continue;
    images.push({
      kind: 'attachment_ref',
      ...(att.id ? { id: att.id } : {}),
      name: att.name,
      mimeType: att.mimeType,
      relativePath: att.relativePath,
      ...(typeof att.sizeBytes === 'number' ? { sizeBytes: att.sizeBytes } : {}),
    });
  }
  return images.length > 0 ? images : undefined;
}

type InboxInjectorOptions = NonNullable<Parameters<InboxInjector>[2]>;

type PreparedDrainMessage = {
  prompt: string;
  meta?: InboxTurnMeta;
  injectOptions: InboxInjectorOptions;
};

export type InboxDrainOptions = {
  /// Override the process-wide coalescer (tests); `null` disables coalescing.
  coalescer?: InboxEventCoalescer | null;
  /// Live runtime busy probe used only by the rotation advisory.
  isSessionBusy?: () => boolean;
};

let defaultCoalescer: InboxEventCoalescer | null | undefined;

function getDefaultCoalescer(): InboxEventCoalescer | null {
  if (defaultCoalescer === undefined) {
    const options = resolveInboxCoalesceOptions();
    defaultCoalescer = options.quietMs > 0 ? new InboxEventCoalescer(options) : null;
  }
  return defaultCoalescer;
}

/** Test seam: forget the process-wide coalescer so the next drain rebuilds it. */
export function resetInboxCoalescerForTest(): void {
  defaultCoalescer = undefined;
}

function prepareDrainMessage(msg: PendingInboxMessage): PreparedDrainMessage {
  const handoff = msg.sessionEvent?.type === 'send.request' ? msg.sessionEvent.channelHandoff : undefined;
  if (handoff && (msg.replyBack || msg.networkReturn || msg.fromSessionId !== msg.sessionEvent?.sourceSessionId
    || msg.toSessionId !== msg.sessionEvent?.targetSessionId || msg.messageId !== msg.sessionEvent?.eventId
    || msg.sourceKind !== 'internal-session' || msg.kind !== 'request')) {
    throw new Error('Invalid Channel handoff transport identity');
  }
  const channelHandoff = handoff ? { eventId: msg.messageId, targetSessionId: msg.toSessionId, handoff: channelHandoffSchema.parse(handoff) } : undefined;
  const taskNotification = msg.sessionEvent?.type === 'task.result' ? msg.sessionEvent : undefined;
  if (taskNotification && (msg.kind !== 'event' || msg.replyBack || msg.networkReturn
    || msg.messageId !== taskNotification.attemptId || msg.toSessionId !== taskNotification.targetSessionId)) {
    throw new Error('Invalid Task notification transport identity');
  }
  const prompt = buildSessionEventPrompt(msg);
  const meta = buildTurnMeta(msg);
  const allowLazySessionMaterialization =
    msg.kind === 'event'
    && msg.sessionEvent?.type === 'task.comment';
  const queuedAttachments = msg.sessionEvent?.type === 'queued.message' && msg.attachments?.length
    ? msg.attachments
    : undefined;
  const queuedMessageRecoveryQueueId = msg.sessionEvent?.type === 'queued.message'
    && typeof msg.sessionEvent.queueId === 'string'
    && msg.sessionEvent.queueId.length > 0
    ? msg.sessionEvent.queueId
    : undefined;
  return {
    prompt,
    meta,
    injectOptions: {
      allowLazySessionMaterialization,
      channelHandoff,
      taskNotification,
      // A receipt must not steer an already authorized turn or inherit it.
      ...(msg.kind === 'request' || msg.kind === 'reply' || isCoalescableInboxMessage(msg)
        ? { independentTurn: true } : {}),
      queueId: msg.messageId,
      ...(queuedMessageRecoveryQueueId ? { queuedMessageRecoveryQueueId } : {}),
      ...(queuedAttachments ? { attachments: queuedAttachments } : {}),
    },
  };
}

/// Drain handler entry — processes a batch of messages, returns aggregated response.
///
/// Rust posts one message per request, but passive notification bursts (child
/// `send.result`s, watch completions) are coalesced into a single aggregated
/// Turn by the coalescer. Every request still owns its acknowledgement: the
/// promise returned by `admit` only settles after the aggregate injection.
export async function handleInboxDrain(
  messages: PendingInboxMessage[],
  injector: InboxInjector,
  options: InboxDrainOptions = {},
): Promise<DrainResponse> {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { accepted: false, reason: 'empty message batch' };
  }

  const coalescer = options.coalescer === undefined ? getDefaultCoalescer() : options.coalescer;
  let acceptedAny = false;
  const rejectReasons: string[] = [];
  const coalescedAdmissions: Array<{ messageId: string; response: Promise<DrainResponse> }> = [];

  for (const msg of messages) {
    try {
      const prepared = prepareDrainMessage(msg);
      const inject = (text: string) => injector(text, prepared.meta, prepared.injectOptions);
      // Channel handoffs render a visible user bubble after a CHANNEL_CONTEXT
      // reminder (nested reminders stop being stripped), so never append the
      // advisory there — it would leak raw markup into that bubble.
      const injectWithAdvisory = (text: string) => prepared.injectOptions.channelHandoff
        ? text
        : maybeAppendLongSessionRotationReminder(text, msg.toSessionId, {
            isBusy: options.isSessionBusy,
          });

      const canCoalesce = Boolean(coalescer?.enabled)
        && isCoalescableInboxMessage(msg)
        && !prepared.meta
        && !prepared.injectOptions.channelHandoff
        && !prepared.injectOptions.taskNotification
        && !prepared.injectOptions.attachments?.length
        && !msg.networkReturn;

      if (canCoalesce && coalescer) {
        // Do not await: later arrivals in the same window must join this batch.
        coalescedAdmissions.push({
          messageId: msg.messageId,
          response: coalescer.admit(
            {
              message: msg,
              prompt: prepared.prompt,
              inject: async (text) => inject(injectWithAdvisory(text)),
            },
            // A busy parent accumulates wider batches, so results that land
            // during one long turn become a single follow-up turn.
            { busy: options.isSessionBusy?.() ?? false },
          ),
        });
        continue;
      }

      // Preserve delivery order: a direct message for this Session must not
      // overtake passive events already waiting in the aggregate buffer.
      if (coalescer) await coalescer.flush(msg.toSessionId);

      const result = await inject(injectWithAdvisory(prepared.prompt));
      // PRD 0.2.18 cross-review fix (Codex):
      // enqueueUserMessage's `queued` flag is "queued behind other turns" not
      // "accepted vs rejected". On the idle direct-send path it returns
      // `{ queued: false }` (NO error) — that's a SUCCESS. The actual
      // failure signal is `error` (e.g. "Queue full (max 10)" / runtime errors).
      // Treating queued:false as rejection caused every idle delivery to fail
      // → CLI exit non-zero → caller AI retries duplicate prompts.
      if (!result.error) {
        acceptedAny = true;
        console.log(
          `[inbox/drain] accepted ${msg.kind} from=${msg.fromSessionId} msg_id=${msg.messageId} (queued=${result.queued})` +
            (prepared.meta ? ` (reply_back=true, will push reply on turn-end)` : ''),
        );
      } else {
        const reason = result.error;
        rejectReasons.push(`${msg.messageId}: ${reason}`);
        console.warn(`[inbox/drain] rejected msg_id=${msg.messageId}: ${reason}`);
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      rejectReasons.push(`${msg.messageId}: ${reason}`);
      console.error(`[inbox/drain] inject failed for ${msg.messageId}:`, err);
    }
  }

  for (const admission of coalescedAdmissions) {
    const response = await admission.response;
    if (response.mergedReceipt && messages.length === 1) return response;
    if (response.accepted) {
      acceptedAny = true;
      console.log(
        `[inbox/drain] accepted coalesced event msg_id=${admission.messageId} (aggregated turn)`,
      );
    } else {
      const reason = response.reason ?? 'aggregate injection failed';
      rejectReasons.push(`${admission.messageId}: ${reason}`);
      console.warn(`[inbox/drain] rejected coalesced msg_id=${admission.messageId}: ${reason}`);
    }
  }

  if (acceptedAny) {
    // At least one queued — treat batch as accepted; per-message rejects are logged.
    return { accepted: true };
  }
  return { accepted: false, reason: rejectReasons.join('; ') || 'all messages rejected' };
}
