import type { Message } from '@/types/chat';
import { parseBackgroundTaskNotificationMessage } from '@/utils/backgroundTaskStatus';
import {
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

/**
 * True when an assistant message carries no user-facing substance (no tools,
 * no async questions, no attachments) and its combined visible text is solely
 * the explicit `<NO_REPLY>` / `NO_REPLY` silence sentinel (or, during active
 * streaming, a strict prefix of that sentinel).
 */
export function isSilentAssistantSentinelMessage(
  message: Message,
  options?: { allowStreamingPrefix?: boolean },
): boolean {
  if (message.role !== 'assistant') return false;
  if (message.attachments && message.attachments.length > 0) return false;

  const matcher = options?.allowStreamingPrefix
    ? isSilentAssistantReplyPrefix
    : isSilentAssistantReplyText;

  if (typeof message.content === 'string') {
    return matcher(message.content);
  }

  let combinedText = '';
  for (const block of message.content) {
    if (
      block.type === 'tool_use' ||
      block.type === 'server_tool_use' ||
      block.asyncQuestions
    ) {
      return false;
    }
    if (block.type === 'text' && block.text) {
      combinedText += block.text;
    }
  }
  return matcher(combinedText);
}

/**
 * Persisted background-task notifications and pure `<NO_REPLY>` assistant
 * sentinels are transport/session control, not visual chat rows.
 */
export function isVisibleChatTimelineRow(message: Message): boolean {
  if (parseBackgroundTaskNotificationMessage(message) !== null) return false;
  if (isSilentAssistantSentinelMessage(message)) return false;
  return true;
}

export function projectVisibleChatTimelineRows(
  historyMessages: readonly Message[],
  streamingMessage: Message | null = null,
): Message[] {
  const messages = streamingMessage
    ? [...historyMessages, streamingMessage]
    : historyMessages;
  return messages.filter(isVisibleChatTimelineRow);
}

export function countVisibleChatTimelineRows(messages: readonly Message[]): number {
  let count = 0;
  for (const message of messages) {
    if (isVisibleChatTimelineRow(message)) count += 1;
  }
  return count;
}

export function shiftFirstItemIndexForVisiblePrepend(
  firstItemIndex: number,
  prependedMessages: readonly Message[],
): number {
  return firstItemIndex - countVisibleChatTimelineRows(prependedMessages);
}
