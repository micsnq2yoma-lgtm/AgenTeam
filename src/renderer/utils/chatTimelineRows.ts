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

export function visibleAssistantBlocks(blocks: Exclude<Message['content'], string>, streaming = false) {
  return blocks.flatMap((block, index) => {
    if (block.type !== 'text' || !block.text) return [block];
    const match = streaming && index === blocks.length - 1 ? isSilentAssistantReplyPrefix : isSilentAssistantReplyText;
    if (!match(block.text)) return [block];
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
    text = message.content;
  } else {
    for (const block of message.content) {
      if (block.type === 'text' && block.text) {
        if (isSilentAssistantReplyText(block.text)) {
          if (block.asyncQuestions) retain = true;
          hasSilentBlock = true;
          continue;
        }
        // Preserve recognition of a single sentinel split across SDK blocks.
        text += block.text;
        // Later blocks cannot turn ordinary prose back into a sentinel.
        if (text.trim() && !isSilentAssistantReplyPrefix(text)) return null;
      }
      if (block.type === 'tool_use' || block.type === 'server_tool_use' || block.asyncQuestions) retain = true;
    }
  }
  if (!(hasSilentBlock && !text.trim()) && !match(text)) return null;
  return retain ? 'retained' : 'hidden';
}

/**
 * Persisted background-task notifications and pure `<NO_REPLY>` assistant
 * sentinels are transport/session control, not visual chat rows.
 */
export function isVisibleChatTimelineRow(message: Message, streaming = false): boolean {
  if (parseBackgroundTaskNotificationMessage(message) !== null) return false;
  if (silentReplyDisplay(message, streaming) === 'hidden') return false;
  return true;
}

export function projectVisibleChatTimelineRows(
  historyMessages: readonly Message[],
  streamingMessage: Message | null = null,
): Message[] {
  const messages = streamingMessage
    ? [...historyMessages, streamingMessage]
    : historyMessages;
  return messages.filter(message => isVisibleChatTimelineRow(message, message === streamingMessage));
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
