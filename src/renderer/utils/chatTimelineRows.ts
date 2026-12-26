import type { Message } from '@/types/chat';
import { parseLeadingSystemReminder, parseSessionSendRequestDisplay, SESSION_EVENT_TAG } from '../../shared/systemReminder';
import { parseQuotedMessageReminder } from '../../shared/quotedMessage';
import { hasRunningSubagentCall } from '@/components/tools/subagentActivity';
import { isToolContentBlock } from './contentBlockDisplay';
import { parseBackgroundTaskNotificationContent, parseBackgroundTaskNotificationMessage } from '@/utils/backgroundTaskStatus';
import {
  stripAssistantProtocolEnvelopes,
  stripAssistantStreamingProtocolEnvelopes,
  stripTrailingSilentReply,
  isSilentAssistantReplyPrefix,
  isSilentAssistantReplyText,
} from '../../shared/silentReply';

/** Pending sends are a presentation overlay, never a V2 content baseline. */
export function projectOptimisticUserMessages(
  history: readonly Message[],
  pending: readonly Message[],
): Message[] {
  if (pending.length === 0) return history as Message[];
  const adopted = new Set<string>();
  const rows = history.map(message => {
    const requestId = message.role === 'user' ? message.metadata?.clientRequestId : undefined;
    const preview = requestId ? pending.find(row => row.metadata?.clientRequestId === requestId) : undefined;
    if (!preview || !requestId) return message;
    adopted.add(requestId);
    // A locally preserved failed row takes precedence over any stale/replayed
    // row with the same clientRequestId until an explicit resend succeeds under
    // a new clientRequestId.
    if (preview.deliveryStatus === 'failed') {
      return {
        ...message,
        ...(message.content === '' && preview.content !== '' ? { content: preview.content } : {}),
        deliveryStatus: 'failed' as const,
        deliveryUnconfirmed: preview.deliveryUnconfirmed,
      };
    }
    // Canonical create may precede its text operation. Keep the user's text
    // visible in that interval without modifying transcript offsets/content.
    return message.content === '' && preview.content !== ''
      ? { ...message, content: preview.content }
      : message;
  });
  return [...rows, ...pending.filter(message => !adopted.has(message.metadata?.clientRequestId ?? ''))];
}

export function visibleAssistantBlocks(blocks: Exclude<Message['content'], string>, streaming = false) {
  return blocks.flatMap((block, index) => {
    if (block.type !== 'text' || !block.text) return [block];
    const isTail = streaming && index === blocks.length - 1;
    const cleaned = isTail
      ? stripAssistantStreamingProtocolEnvelopes(block.text)
      : stripAssistantProtocolEnvelopes(block.text);
    const match = isTail ? isSilentAssistantReplyPrefix : isSilentAssistantReplyText;
    if (!match(cleaned)) {
      const text = stripTrailingSilentReply(cleaned, isTail);
      return [text === block.text ? block : { ...block, text }];
    }
    return block.asyncQuestions ? [{ ...block, text: '' }] : [];
  });
}

/** Classify the whole reply before grouping blocks inserts markdown separators. */
export function silentReplyDisplay(message: Message, streaming = false): 'hidden' | 'retained' | null {
  if (message.role !== 'assistant') return null;
  const match = streaming ? isSilentAssistantReplyPrefix : isSilentAssistantReplyText;
  let retain = Boolean(message.attachments?.length);
  let text = '';
  let hasSilentBlock = false;
  if (typeof message.content === 'string') {
    text = streaming
      ? stripAssistantStreamingProtocolEnvelopes(message.content)
      : stripAssistantProtocolEnvelopes(message.content);
  } else {
    for (let index = 0; index < message.content.length; index += 1) {
      const block = message.content[index];
      if (block.type === 'text' && block.text) {
        const cleaned = streaming && index === message.content.length - 1
          ? stripAssistantStreamingProtocolEnvelopes(block.text)
          : stripAssistantProtocolEnvelopes(block.text);
        if (isSilentAssistantReplyText(cleaned)) {
          if (block.asyncQuestions) retain = true;
          hasSilentBlock = true;
          continue;
        }
        // Preserve recognition of a single sentinel split across SDK blocks.
        text += cleaned;
        // Later blocks cannot turn ordinary prose back into a sentinel.
        if (text.trim() && !isSilentAssistantReplyPrefix(text)) return null;
      }
      if (block.type === 'tool_use' || block.type === 'server_tool_use' || block.asyncQuestions) retain = true;
    }
  }
  if (!(hasSilentBlock && !text.trim()) && !match(text)) return null;
  return retain ? 'retained' : 'hidden';
}

/** Shared with Message so control envelopes never leave empty virtual rows. */
export function userTimelineDisplay(message: Message) {
  const rawUserContent = typeof message.content === 'string' ? message.content : '';

  const reminder = parseLeadingSystemReminder(rawUserContent);
  const sessionSendRequest = parseSessionSendRequestDisplay(reminder);
  const quotedMessage = parseQuotedMessageReminder(rawUserContent);

  const hasAttachments = Boolean(message.attachments?.length);

  // Pure hidden reminders are transport/control messages, not user chat.
  // If a visible tail exists, render only that tail plus a small badge.
  if (reminder.hasReminder && !reminder.visibleText.trim() && !sessionSendRequest && !hasAttachments && !quotedMessage) {
    return null;
  }

  // Strip system injection tags that wrap delivered content. These HTML-like tags trigger
  // Markdown's HTML block mode, breaking \n rendering and Markdown syntax.
  const displaySource = reminder.hasReminder
    ? (reminder.visibleText || sessionSendRequest?.payload || '')
    : rawUserContent;
  const userContent = reminder.body.includes('<CHANNEL_CONTEXT version="1">') ? displaySource : displaySource
    .replace(/<\/?system-reminder>/g, '')
    .replace(/<\/?HEARTBEAT>/g, '')
    .replace(/<\/?MEMORY_UPDATE>/g, '')
    .replace(/<\/?CRON_TASK>/g, '')
    .replace(/<\/?TASK_COMMENT>/g, '')
    .replace(/<\/?FLOATING_BALL_CONTEXT>/g, '')
    .replace(/<\/?GOAL_CONTINUATION>/g, '')
    .replace(/<\/?GOAL_CONTEXT>/g, '')
    .replace(/<\/?MEETING_CONTEXT>/g, '')
    .replace(/<\/?(?:agenteam|myagents)-space-issue>/g, '')
    .trim();
  // Check if this is a background task notification
  if (parseBackgroundTaskNotificationContent(userContent)) return null;

  return { reminder, sessionSendRequest, quotedMessage, hasAttachments, userContent };
}

export function isVisibleChatTimelineRow(message: Message, streaming = false): boolean {
  if (message.role === 'user') return userTimelineDisplay(message) !== null;
  return parseBackgroundTaskNotificationMessage(message) === null && silentReplyDisplay(message, streaming) !== 'hidden';
}

// A symbol keeps this projection local to the renderer, even if serialized.
const runKey = Symbol('silentRun');
type TimelineRow = Message & { [runKey]?: { turns: Message[]; ops: number; requests?: number } };

export function silentRun(row: TimelineRow) {
  return row[runKey];
}

function foldableOperations(message: Message): number {
  if (message.role !== 'assistant' || silentRun(message) || message.attachments?.length || message.streamingTextActive ||
      (message.transcriptState && message.transcriptState !== 'complete') ||
      typeof message.content === 'string' || silentReplyDisplay(message) !== 'retained') return 0;
  let ops = 0;
  for (const block of message.content) {
    if (block.asyncQuestions || block.tool?.isLoading || hasRunningSubagentCall(block.tool) || block.tool?.name === 'ExitPlanMode' ||
        block.tool?.attachments?.some(file => file.presentation !== 'process')) return 0;
    if (isToolContentBlock(block)) ops++;
  }
  return ops;
}

export function projectVisibleChatTimelineRows(
  historyMessages: readonly Message[],
  streamingMessage: Message | null = null,
): Message[] {
  const rows: TimelineRow[] = [];
  let previousOps = 0;
  for (const message of historyMessages) {
    if (!isVisibleChatTimelineRow(message)) continue;
    const ops = foldableOperations(message);
    const trigger = rows.at(-1);
    const display = ops && trigger?.role === 'user' && !trigger.peerReviewCard && !silentRun(trigger)
      ? userTimelineDisplay(trigger) : null;
    if (trigger && display?.reminder.kind === SESSION_EVENT_TAG && display.sessionSendRequest) {
      // Fold only completed pairs. Retain both ids for scroll anchors and replay.
      const prior = rows.at(-2);
      const run = prior && silentRun(prior);
      if (run?.requests) {
        rows.pop();
        run.turns.push(trigger, message);
        run.requests++;
        run.ops += ops;
      } else {
        rows[rows.length - 1] = {
          ...trigger,
          [runKey]: { turns: [trigger, message], ops, requests: 1 },
        };
      }
    } else if (ops && previousOps) {
      const previous = rows[rows.length - 1];
      const run = silentRun(previous);
      if (run) {
        run.turns.push(message);
        run.ops += ops;
      } else {
        rows[rows.length - 1] = {
          ...previous,
          [runKey]: { turns: [previous, message], ops: previousOps + ops },
        };
      }
    } else {
      rows.push(message);
    }
    previousOps = ops;
  }
  if (streamingMessage && isVisibleChatTimelineRow(streamingMessage, true)) rows.push(streamingMessage);
  return rows;
}

export function countVisibleChatTimelineRows(messages: readonly Message[], existing: readonly Message[] = []): number {
  // A cross-session anchor spans the request and its completed tool reply.
  const anchors: Message[] = [];
  for (const row of existing) {
    if (!isVisibleChatTimelineRow(row)) continue;
    anchors.push(row);
    if (anchors.length === 2 || row.role !== 'user') break;
  }
  return projectVisibleChatTimelineRows([...messages, ...anchors]).length
    - projectVisibleChatTimelineRows(anchors).length;
}

export function shiftFirstItemIndexForVisiblePrepend(
  firstItemIndex: number,
  prependedMessages: readonly Message[],
  existing: readonly Message[] = [],
): number {
  return firstItemIndex - countVisibleChatTimelineRows(prependedMessages, existing);
}
