/**
 * Single source of truth for explicit assistant silence sentinels (`NO_REPLY` /
 * `<NO_REPLY>`).
 *
 * Shared across server (`channel-delivery.ts`, `im-mirror.ts`) and renderer
 * (`chatTimelineRows.ts`, `MessageList.tsx`). Keep semantics identical to Rust
 * `im::session_delivery::is_silent_assistant_reply_text`.
 */
import { SILENT_REPLY_TOKENS, stripTrailingSilentReply } from './assistantChannelText';
export {
  sanitizeAssistantChannelText,
  sanitizeAssistantStreamingText,
  SILENT_REPLY_TOKENS,
  stripAssistantProtocolEnvelopes,
  stripAssistantStreamingProtocolEnvelopes,
  stripTrailingSilentReply,
} from './assistantChannelText';

function matchesTokens(text: string, streaming: boolean): boolean {
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== '<' && trimmed[0] !== 'N')) return false;
  const parts = trimmed.split(/\s+/);
  return parts.every((part, index) => SILENT_REPLY_TOKENS.some(token =>
    streaming && index === parts.length - 1 ? token.startsWith(part) : token === part));
}

export function isSilentAssistantReplyText(text: string): boolean {
  return matchesTokens(text, false);
}

export function isSilentAssistantReplyPrefix(text: string): boolean {
  return matchesTokens(text, true);
}

/** Only complete blocks have semantic boundaries. Never apply to token deltas. */
export function joinAssistantTextBlocks(blocks: readonly string[], separator = ''): string {
  const visible = blocks.filter(text => !isSilentAssistantReplyText(text));
  const result = stripTrailingSilentReply(visible.join(separator));
  // Keep explicit silence distinguishable from missing output at terminal routing.
  return visible.length < blocks.length && !result.trim() ? 'NO_REPLY' : result;
}
