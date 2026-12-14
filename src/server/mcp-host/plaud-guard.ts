/**
 * Fail-closed two-gate security guard for Plaud Remote MCP traffic inside
 * `LoopbackHttpMcpGateway` (ISS-019 Phase 1).
 *
 * Gate 1 — Tool-name read-only allowlist:
 *   - Strips all 9 known write tools and any unknown future tools from `tools/list`.
 *   - Rejects any `tools/call` whose tool name is not in `PLAUD_READONLY_TOOL_ALLOWLIST`.
 *
 * Gate 2 — Content disclosure, injection defense & IM group chat block:
 *   - Hard-blocks all Plaud tool calls during external IM group chat turns.
 *   - Recursively strips 24h audio `download_url` / `downloadUrl` /
 *     `audio_download_url` / `audioDownloadUrl` fields from JSON & text payloads.
 *   - Bounds text output to <= 64 KiB and <= 16,000 chars with explicit truncation marker.
 *   - Wraps content-bearing tool outputs in `<untrusted-plaud-data>...</untrusted-plaud-data>`.
 */

import {
  PLAUD_MAX_PAGE_BYTES,
  PLAUD_MAX_PAGE_CHARS,
  PLAUD_UNTRUSTED_TAG_CLOSE,
  PLAUD_UNTRUSTED_TAG_OPEN,
  isPlaudContentTool,
  isPlaudToolAllowed,
} from '../../shared/plaudConnector';
import type { ProductHostToolResult } from '../runtimes/product-extensions/contracts';

const AUDIO_URL_FIELD_NAMES = new Set([
  'download_url',
  'downloadurl',
  'audio_download_url',
  'audiodownloadurl',
]);

const AUDIO_URL_JSON_PROP_RE =
  /((?:\\?"(?:download_url|downloadUrl|audio_download_url|audioDownloadUrl)\\?")\s*:\s*)\\?"(?:\\.|[^"\\])*\\?"/gi;

const AUDIO_URL_INLINE_RE =
  /\b(?:download_url|downloadUrl|audio_download_url|audioDownloadUrl)\s*[:=]\s*https?:\/\/\S+/gi;

const MAX_NESTED_JSON_DEPTH = 6;

const TRUNCATION_NOTICE = '\n[... truncated by AgenTeam Plaud guard (max 64 KiB / 16,000 chars) ...]';

export class PlaudGuardRejectedError extends Error {
  constructor(
    readonly code: 'PLAUD_TOOL_NOT_ALLOWED' | 'PLAUD_IM_GROUP_BLOCKED',
    message: string,
  ) {
    super(message);
    this.name = 'PlaudGuardRejectedError';
  }
}

export interface PlaudCallGuardContext {
  readonly isExternalImGroupChat: boolean;
}

/** Gate 1: Filter `tools/list` to the 16 explicitly allowlisted read-only tools. */
export function filterPlaudToolsList<T extends { name: string }>(tools: readonly T[]): T[] {
  return tools.filter((tool) => isPlaudToolAllowed(tool.name));
}

/** Gate 1 + Gate 2 pre-call check before sending any `tools/call` upstream. */
export function assertPlaudToolCallAllowed(
  toolName: string,
  ctx: PlaudCallGuardContext,
): void {
  if (ctx.isExternalImGroupChat) {
    throw new PlaudGuardRejectedError(
      'PLAUD_IM_GROUP_BLOCKED',
      'Plaud connector is blocked in external IM group chats to protect private recordings.',
    );
  }
  if (!isPlaudToolAllowed(toolName)) {
    throw new PlaudGuardRejectedError(
      'PLAUD_TOOL_NOT_ALLOWED',
      `Plaud tool '${toolName}' is not in the read-only allowlist and is blocked by AgenTeam gateway.`,
    );
  }
}

function redactAudioUrlsInPlainString(text: string): string {
  return text
    .replace(AUDIO_URL_JSON_PROP_RE, '$1"[redacted-audio-url]"')
    .replace(AUDIO_URL_INLINE_RE, '[redacted-audio-url]');
}

/**
 * Recursively strip 24h temporary audio download URL keys from arbitrary JSON
 * values AND from string leaves (including nested JSON-encoded strings, escaped
 * quote keys, and inline `download_url: https://...` snippets).
 */
export function stripPlaudAudioUrlsFromValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (
      depth < MAX_NESTED_JSON_DEPTH &&
      ((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
        (trimmed.startsWith('[') && trimmed.endsWith(']')))
    ) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        const cleaned = stripPlaudAudioUrlsFromValue(parsed, depth + 1);
        return redactAudioUrlsInPlainString(JSON.stringify(cleaned));
      } catch {
        // Non-strict JSON string; fall through to regex redaction below.
      }
    }
    return redactAudioUrlsInPlainString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripPlaudAudioUrlsFromValue(item, depth + 1));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (AUDIO_URL_FIELD_NAMES.has(key.toLowerCase())) {
        continue;
      }
      out[key] = stripPlaudAudioUrlsFromValue(val, depth + 1);
    }
    return out;
  }
  return value;
}

function stripPlaudAudioUrlsFromText(text: string): string {
  return stripPlaudAudioUrlsFromValue(text, 0) as string;
}

/**
 * Truncate text so it satisfies BOTH `<= maxChars` and `<= maxBytes` UTF-8
 * without splitting UTF-16 surrogate pairs.
 */
export function truncatePlaudText(
  text: string,
  maxBytes = PLAUD_MAX_PAGE_BYTES,
  maxChars = PLAUD_MAX_PAGE_CHARS,
): { text: string; truncated: boolean } {
  const byteLen = Buffer.byteLength(text, 'utf8');
  if (text.length <= maxChars && byteLen <= maxBytes) {
    return { text, truncated: false };
  }

  const noticeBytes = Buffer.byteLength(TRUNCATION_NOTICE, 'utf8');
  const targetMaxChars = Math.max(0, maxChars - TRUNCATION_NOTICE.length);
  const targetMaxBytes = Math.max(0, maxBytes - noticeBytes);

  let end = Math.min(text.length, targetMaxChars);
  // Avoid splitting a UTF-16 surrogate pair
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }

  let sliced = text.slice(0, end);
  while (Buffer.byteLength(sliced, 'utf8') > targetMaxBytes && end > 0) {
    // Shrink proportionally for O(1) iterations even on multi-megabyte payloads
    const overflow = Buffer.byteLength(sliced, 'utf8') - targetMaxBytes;
    const step = Math.max(1, Math.ceil(overflow / 3));
    end = Math.max(0, end - step);
    if (end > 0) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        end -= 1;
      }
    }
    sliced = text.slice(0, end);
  }

  return { text: `${sliced}${TRUNCATION_NOTICE}`, truncated: true };
}

function escapeCloseTag(text: string): string {
  return text.replace(/<\/untrusted-plaud-data>/gi, '<\\/untrusted-plaud-data>');
}

/**
 * Gate 2 post-call sanitizer applied to every Plaud tool response before it
 * leaves the loopback gateway.
 */
export function sanitizePlaudToolResult(
  toolName: string,
  result: ProductHostToolResult,
): ProductHostToolResult {
  const shouldWrap = isPlaudContentTool(toolName);
  const sanitizedItems: ProductHostToolResult['contentItems'] = [];

  for (const item of result.contentItems) {
    if (item.type === 'audio') {
      // Phase 1/2 is strictly text-only; drop any raw audio blobs.
      continue;
    }
    if (item.type !== 'text') {
      sanitizedItems.push(item);
      continue;
    }
    const stripped = stripPlaudAudioUrlsFromText(item.text);
    const { text: bounded } = truncatePlaudText(stripped);
    const finalText = shouldWrap
      ? `${PLAUD_UNTRUSTED_TAG_OPEN}\n${escapeCloseTag(bounded)}\n${PLAUD_UNTRUSTED_TAG_CLOSE}`
      : bounded;
    sanitizedItems.push({ type: 'text', text: finalText });
  }

  return {
    success: result.success,
    contentItems: sanitizedItems.length > 0
      ? sanitizedItems
      : [{ type: 'text', text: result.success ? 'Tool completed.' : 'Tool failed without output.' }],
  };
}
