/**
 * Single source of truth for explicit assistant silence sentinels (`NO_REPLY` /
 * `<NO_REPLY>`).
 *
 * Shared across server (`channel-delivery.ts`, `im-mirror.ts`) and renderer
 * (`chatTimelineRows.ts`, `MessageList.tsx`). Keep semantics identical to Rust
 * `im::session_delivery::is_silent_assistant_reply_text`.
 */
export const SILENT_REPLY_TOKENS = ['NO_REPLY', '<NO_REPLY>'] as const;

export function isSilentAssistantReplyText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === 'NO_REPLY' || trimmed === '<NO_REPLY>';
}

/**
 * True while streaming assistant text is strictly a non-empty prefix of
 * `NO_REPLY` or `<NO_REPLY>` (e.g. `<`, `<NO_`, `NO_REP`), preventing sentinel
 * flashes before the turn settles.
 */
export function isSilentAssistantReplyPrefix(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return SILENT_REPLY_TOKENS.some((token) => token.startsWith(trimmed));
}
