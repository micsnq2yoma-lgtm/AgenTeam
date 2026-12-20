/**
 * Shared inline media budget & payload-too-large guard across all 4 runtimes
 * (`antigravity`, `builtin`, `claude-code`, `codex`).
 *
 * Root cause addressed:
 * Antigravity CLI (`agy`) enforces a hard 24 MiB (25,165,824 B) inline media
 * budget across the native conversation history. Once historical images push a
 * native conversation over that ceiling, every subsequent prompt / retry fails
 * permanently with:
 *   `agent executor error: generating and executing: resolving message[N] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824`
 *
 * This module provides:
 * 1. Structured error detection & user-facing Chinese error formatting across
 *    all 4 runtimes (zero false positives on normal text/token-limit errors).
 * 2. Pre-send image budget checking + automatic compression for Antigravity
 *    before `session/prompt` is sent (prevents poisoning the native session).
 * 3. Text-only conversation recovery prompt builder that carries forward
 *    bounded text history + lightweight file-path references for historical
 *    images while stripping all historical inline image binaries.
 */

import { isMalformedMediaError, MALFORMED_MEDIA_MESSAGE } from '../session-core/malformed-media';
import type { RuntimeType } from '../../shared/types/runtime';
import {
  buildContinuationExcerpt,
  CONTINUATION_EXCERPT_MAX_CHARS,
} from '../../shared/sessionContinuation';
import { projectSessionTextMessage } from '../session-text-message';
import type { SessionMessage } from '../types/session';
import { resizeImageIfNeeded } from '../utils/imageResize';
import type { ResolvedImagePayload } from './types';

/** Hard per-request inline media limit enforced by Antigravity CLI (24 MiB). */
export const ANTIGRAVITY_INLINE_MEDIA_LIMIT_BYTES = 25_165_824;

/**
 * Safe pre-send budget for a single turn's inline images on Antigravity (20 MiB),
 * leaving headroom for protocol framing and recent turn metadata.
 */
export const ANTIGRAVITY_INLINE_MEDIA_SAFE_BUDGET_BYTES = 20 * 1024 * 1024;

/** Actionable user-facing Chinese error for Antigravity 24 MB inline media overflow. */
export const ANTIGRAVITY_INLINE_MEDIA_EXCEEDED_USER_MESSAGE =
  '请求包含的图片/媒体总大小超出模型上限（24 MB），请减少单次图片数量，或开启新对话继续。';

/** Actionable user-facing Chinese error for generic 413 / request_too_large / media overflow. */
export const GENERIC_REQUEST_MEDIA_TOO_LARGE_USER_MESSAGE =
  '请求包含的图片或历史媒体总大小超出模型上限，请减少单次图片数量，或开启新对话继续。';

/** Actionable user-facing Chinese error when a single image exceeds model limits. */
export const SINGLE_IMAGE_TOO_LARGE_USER_MESSAGE =
  '单张图片大小超出模型上限，请压缩图片或降低分辨率后重试。';

/** Concise non-intrusive status text shown during automatic context-cleanup retry. */
export const MEDIA_BUDGET_RECOVERY_STATUS_TEXT =
  '历史图片超限，正在清理上下文重试…';

export type MediaBudgetErrorSource = 'presend' | 'runtime';

export class InlineMediaBudgetExceededError extends Error {
  readonly code = 'INLINE_MEDIA_BUDGET_EXCEEDED' as const;
  readonly runtime: RuntimeType;
  readonly source: MediaBudgetErrorSource;
  readonly rawDetail: string;

  constructor(
    runtime: RuntimeType,
    rawDetail: string,
    source: MediaBudgetErrorSource = 'runtime',
  ) {
    super(
      runtime === 'antigravity'
        ? ANTIGRAVITY_INLINE_MEDIA_EXCEEDED_USER_MESSAGE
        : GENERIC_REQUEST_MEDIA_TOO_LARGE_USER_MESSAGE,
    );
    this.name = 'InlineMediaBudgetExceededError';
    this.runtime = runtime;
    this.source = source;
    this.rawDetail = rawDetail;
  }
}

export interface MediaOrPayloadTooLargeClassification {
  kind: 'malformed_media' | 'inline_media_budget' | 'request_too_large' | 'image_too_large';
  /**
   * Whether discarding the poisoned native runtime session and retrying once
   * with text-only history can plausibly resolve the error.
   *
   * - `false` for pre-send single-turn overflow (the current turn itself is too
   *   large even on an empty conversation).
   * - `false` for single-image size limit errors (`image exceeds 5 MB maximum`).
   * - `false` for `builtin` (Claude Agent SDK manages its own transport).
   * - `true` for runtime-reported `inline_media_budget` or external-runtime
   *   `request_too_large` / HTTP 413 payload overflow.
   */
  recoverableWithFreshSession: boolean;
  userMessage: string;
  rawDetail: string;
}

const INLINE_MEDIA_BUDGET_PATTERNS: readonly RegExp[] = [
  /request\s+inline\s+media\s+budget\s+exceeded/i,
  /request\s+media\s+exceeds\s+limit/i,
  /mediaresolve\s*:[^\n]*media\s+budget/i,
  /inline\s+media\s+budget\s+exceeded/i,
];

const SINGLE_IMAGE_TOO_LARGE_PATTERNS: readonly RegExp[] = [
  /image\s+exceeds\s+\d+(?:\.\d+)?\s*(?:mb|mib|kb|bytes)\s+maximum/i,
  /image\s+size\s+exceeds\s+(?:the\s+)?(?:maximum|limit)/i,
  /image\s+(?:is\s+)?too\s+large/i,
  /maximum\s+image\s+size/i,
];

const REQUEST_TOO_LARGE_PATTERNS: readonly RegExp[] = [
  /\brequest_too_large\b/i,
  /\bpayload\s+too\s+large\b/i,
  /\brequest\s+entity\s+too\s+large\b/i,
  /\brequest\s+exceeds\s+the\s+maximum\s+size\b/i,
  /\b(?:http|status|status_code|api\s+error|error)[^\n]{0,24}\b413\b/i,
  /^\s*413\b(?:\s*[:\-–]|\s+request|\s+payload|\s+entity)/i,
  /\b413\b[^\n]{0,40}(?:request_too_large|payload\s+too\s+large|entity\s+too\s+large|too\s+large)/i,
];

/**
 * Flatten an error (including ACP `RequestError` with structured `.data` or
 * `.cause`) into a single searchable diagnostic string.
 */
export function extractRequestErrorDetail(input: unknown): string {
  if (typeof input === 'string') return input;
  if (!input || typeof input !== 'object') return String(input ?? '');

  const parts: string[] = [];
  if (input instanceof InlineMediaBudgetExceededError && input.rawDetail) {
    parts.push(input.rawDetail);
  }
  const record = input as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    message?: unknown;
    data?: unknown;
    cause?: unknown;
    error?: unknown;
  };
  for (const status of [record.status, record.statusCode, record.code]) {
    if (status === 400 || status === '400' || status === 429 || status === '429') {
      parts.push(String(status));
    }
  }
  if (typeof record.message === 'string' && record.message.trim()) {
    parts.push(record.message.trim());
  }
  if (record.data !== undefined && record.data !== null) {
    if (typeof record.data === 'string') {
      parts.push(record.data);
    } else {
      try {
        parts.push(JSON.stringify(record.data));
      } catch {
        /* ignore circular data */
      }
    }
  }
  if (record.error && typeof record.error === 'object') {
    try {
      parts.push(JSON.stringify(record.error));
    } catch {
      /* ignore */
    }
  }
  if (record.cause !== undefined && record.cause !== null && record.cause !== input) {
    const causeText =
      typeof record.cause === 'string'
        ? record.cause
        : record.cause instanceof Error
          ? record.cause.message
          : '';
    if (causeText) parts.push(causeText);
  }
  return parts.join(' | ');
}

export function isInlineMediaBudgetExceededError(input: unknown): boolean {
  if (input instanceof InlineMediaBudgetExceededError) {
    return true;
  }
  if (
    input &&
    typeof input === 'object' &&
    (input as { code?: unknown }).code === 'INLINE_MEDIA_BUDGET_EXCEEDED'
  ) {
    return true;
  }
  const detail = extractRequestErrorDetail(input);
  if (!detail) return false;
  return INLINE_MEDIA_BUDGET_PATTERNS.some((pattern) => pattern.test(detail));
}

export function isPreSendInlineMediaBudgetError(input: unknown): boolean {
  if (input instanceof InlineMediaBudgetExceededError) {
    return input.source === 'presend';
  }
  return Boolean(
    input &&
      typeof input === 'object' &&
      (input as { code?: unknown }).code === 'INLINE_MEDIA_BUDGET_EXCEEDED' &&
      (input as { source?: unknown }).source === 'presend',
  );
}

/**
 * Classify media-budget / request-payload-too-large errors uniformly across
 * all 4 runtimes (`antigravity`, `builtin`, `claude-code`, `codex`).
 */
export function classifyRuntimeMediaOrPayloadTooLargeError(
  input: unknown,
  runtime?: RuntimeType,
): MediaOrPayloadTooLargeClassification | null {
  if (
    input instanceof InlineMediaBudgetExceededError ||
    (input instanceof Error &&
      (input as { code?: unknown }).code === 'INLINE_MEDIA_BUDGET_EXCEEDED')
  ) {
    const typed = input as InlineMediaBudgetExceededError;
    const effectiveRuntime = runtime ?? typed.runtime;
    return {
      kind: 'inline_media_budget',
      recoverableWithFreshSession:
        typed.source === 'runtime' && effectiveRuntime !== 'builtin',
      userMessage: typed.message,
      rawDetail: typed.rawDetail || typed.message,
    };
  }

  const detail = extractRequestErrorDetail(input).trim();
  if (!detail) return null;

  if (isMalformedMediaError(detail)) {
    return {
      kind: 'malformed_media',
      recoverableWithFreshSession: false,
      userMessage: MALFORMED_MEDIA_MESSAGE,
      rawDetail: detail,
    };
  }

  if (INLINE_MEDIA_BUDGET_PATTERNS.some((pattern) => pattern.test(detail))) {
    return {
      kind: 'inline_media_budget',
      recoverableWithFreshSession: runtime !== 'builtin',
      userMessage:
        !runtime || runtime === 'antigravity'
          ? ANTIGRAVITY_INLINE_MEDIA_EXCEEDED_USER_MESSAGE
          : GENERIC_REQUEST_MEDIA_TOO_LARGE_USER_MESSAGE,
      rawDetail: detail,
    };
  }

  if (SINGLE_IMAGE_TOO_LARGE_PATTERNS.some((pattern) => pattern.test(detail))) {
    return {
      kind: 'image_too_large',
      recoverableWithFreshSession: false,
      userMessage: SINGLE_IMAGE_TOO_LARGE_USER_MESSAGE,
      rawDetail: detail,
    };
  }

  if (REQUEST_TOO_LARGE_PATTERNS.some((pattern) => pattern.test(detail))) {
    return {
      kind: 'request_too_large',
      recoverableWithFreshSession: runtime !== 'builtin',
      userMessage: GENERIC_REQUEST_MEDIA_TOO_LARGE_USER_MESSAGE,
      rawDetail: detail,
    };
  }

  return null;
}

/**
 * Return a crisp user-facing Chinese error message when `input` is a media
 * budget or request-payload-too-large failure; otherwise `null`.
 */
export function formatMediaBudgetUserError(
  input: unknown,
  runtime?: RuntimeType,
): string | null {
  return classifyRuntimeMediaOrPayloadTooLargeError(input, runtime)?.userMessage ?? null;
}

/**
 * Compute decoded raw byte size of a base64-encoded payload without allocating
 * a temporary Buffer.
 */
export function estimateBase64ByteLength(base64: string): number {
  const trimmed = base64.trim();
  if (!trimmed) return 0;
  let padding = 0;
  if (trimmed.endsWith('==')) padding = 2;
  else if (trimmed.endsWith('=')) padding = 1;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

export function estimateTotalImagesByteLength(
  images: readonly ResolvedImagePayload[],
): number {
  let total = 0;
  for (const img of images) {
    total += estimateBase64ByteLength(img.data);
  }
  return total;
}

async function compressImageAggressively(
  image: ResolvedImagePayload,
): Promise<ResolvedImagePayload> {
  try {
    const sharpMod = await import('sharp');
    const sharp = sharpMod.default;
    const raw = Buffer.from(image.data, 'base64');
    const compressed = await sharp(raw)
      .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 65 })
      .toBuffer();
    if (compressed.length < raw.length) {
      return {
        ...image,
        mimeType: 'image/jpeg',
        data: compressed.toString('base64'),
      };
    }
  } catch {
    /* sharp unavailable or unreadable payload — keep current image */
  }
  return image;
}

export interface PrepareAntigravityImagesOptions {
  maxTotalBytes?: number;
  resizeImage?: (image: ResolvedImagePayload) => Promise<ResolvedImagePayload>;
  aggressiveCompressImage?: (
    image: ResolvedImagePayload,
  ) => Promise<ResolvedImagePayload>;
}

/**
 * Guard a single Antigravity `session/prompt` turn against exceeding the safe
 * inline media budget (`20 MiB`).
 *
 * - Under budget: returns `images` untouched (zero extra work).
 * - Over budget: compresses images via `resizeImageIfNeeded` (and a tighter
 *   fallback pass if still over budget).
 * - Still over budget after compression: throws `InlineMediaBudgetExceededError`
 *   with `source: 'presend'` BEFORE calling `session/prompt` so the native
 *   Antigravity conversation is never poisoned.
 */
export async function prepareAntigravityImagesWithinBudget(
  images: readonly ResolvedImagePayload[],
  options?: PrepareAntigravityImagesOptions,
): Promise<ResolvedImagePayload[]> {
  if (images.length === 0) return [];

  const maxTotalBytes =
    options?.maxTotalBytes ?? ANTIGRAVITY_INLINE_MEDIA_SAFE_BUDGET_BYTES;
  const initialTotal = estimateTotalImagesByteLength(images);
  if (initialTotal <= maxTotalBytes) {
    return [...images];
  }

  const resizeFn = options?.resizeImage ?? resizeImageIfNeeded;
  const result = [...images];
  // Process largest images first while preserving original array order.
  const orderBySizeDesc = result
    .map((img, index) => ({ index, bytes: estimateBase64ByteLength(img.data) }))
    .sort((a, b) => b.bytes - a.bytes);

  for (const { index } of orderBySizeDesc) {
    if (estimateTotalImagesByteLength(result) <= maxTotalBytes) break;
    try {
      const resized = await resizeFn(result[index]);
      if (
        estimateBase64ByteLength(resized.data) <
        estimateBase64ByteLength(result[index].data)
      ) {
        result[index] = resized;
      }
    } catch {
      /* keep original if resize fails */
    }
  }

  let currentTotal = estimateTotalImagesByteLength(result);
  if (currentTotal > maxTotalBytes) {
    const aggressiveFn =
      options?.aggressiveCompressImage ??
      (options?.resizeImage ? undefined : compressImageAggressively);
    if (aggressiveFn) {
      const secondOrder = result
        .map((img, index) => ({ index, bytes: estimateBase64ByteLength(img.data) }))
        .sort((a, b) => b.bytes - a.bytes);
      for (const { index } of secondOrder) {
        if (estimateTotalImagesByteLength(result) <= maxTotalBytes) break;
        try {
          const compressed = await aggressiveFn(result[index]);
          if (
            estimateBase64ByteLength(compressed.data) <
            estimateBase64ByteLength(result[index].data)
          ) {
            result[index] = compressed;
          }
        } catch {
          /* ignore */
        }
      }
      currentTotal = estimateTotalImagesByteLength(result);
    }
  }

  if (currentTotal <= maxTotalBytes) {
    console.warn(
      `[media-budget-guard] Compressed Antigravity prompt images before send: ${initialTotal}B -> ${currentTotal}B (budget=${maxTotalBytes}B, count=${result.length})`,
    );
    return result;
  }

  throw new InlineMediaBudgetExceededError(
    'antigravity',
    `pre-send inline media total ${currentTotal} bytes exceeds safe budget ${maxTotalBytes} bytes (limit=${ANTIGRAVITY_INLINE_MEDIA_LIMIT_BYTES}, count=${result.length})`,
    'presend',
  );
}

function formatAttachmentPathNotes(message: SessionMessage): string {
  if (!message.attachments?.length) return '';
  const refs = message.attachments
    .map((att) => {
      const label = att.path?.trim() || att.name?.trim() || att.id;
      const isImage = att.mimeType?.startsWith('image/');
      return isImage ? `[历史图片附件: ${label}]` : `[历史附件: ${label}]`;
    })
    .filter(Boolean);
  return refs.join(' ');
}

function projectRecoveryHistoryMessage(
  message: SessionMessage,
): { role: 'user' | 'assistant'; content: string } | null {
  let text = '';
  try {
    const projected = projectSessionTextMessage(message);
    text = projected?.content?.trim() ?? '';
  } catch {
    if (typeof message.content === 'string') {
      text = message.content.trim();
    }
  }
  const attachmentNotes = formatAttachmentPathNotes(message);
  const combined = [text, attachmentNotes].filter(Boolean).join('\n');
  if (!combined) return null;
  return {
    role: message.role,
    content: combined,
  };
}

/**
 * Build the recovery prompt sent to a fresh native session after the previous
 * native conversation hit inline media budget / request payload overflow.
 *
 * Guarantees:
 * - Carries forward bounded text-only conversation history (`<= 24,000` chars).
 * - Converts past image attachments into lightweight file-path notes and NEVER
 *   inlines historical image binaries.
 * - Excludes the in-flight user message (`excludeMessageId`) from the history
 *   excerpt so the current request is never duplicated.
 */
export function buildMediaBudgetRecoveryPrompt(input: {
  sessionId: string;
  messages: readonly SessionMessage[];
  excludeMessageId?: string;
  currentUserText: string;
  maxExcerptChars?: number;
}): string {
  const historyEntries: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const msg of input.messages) {
    if (input.excludeMessageId && msg.id === input.excludeMessageId) {
      continue;
    }
    const projected = projectRecoveryHistoryMessage(msg);
    if (projected) {
      historyEntries.push(projected);
    }
  }

  const { text: excerpt, omittedEarlier } = buildContinuationExcerpt(
    historyEntries,
    input.maxExcerptChars ?? CONTINUATION_EXCERPT_MAX_CHARS,
  );

  const reminderLines = [
    '<system-reminder>',
    `[MEDIA_BUDGET_RECOVERY] 当前会话（${input.sessionId}）原底层会话因累计历史内联图片超出 24 MB 上限，已自动重建干净的底层会话并保留纯文本历史上下文。`,
    '所有历史图片二进制内容已剥离，仅保留文件路径引用；除非当前请求明确需要查看某张历史图片，否则请勿批量重新读取历史图片。',
  ];
  if (excerpt) {
    reminderLines.push(
      omittedEarlier
        ? '以下是截断后的近期纯文本对话历史（仅作上下文参考）：'
        : '以下是纯文本对话历史（仅作上下文参考）：',
      excerpt,
    );
  }
  reminderLines.push('</system-reminder>');

  const currentText = input.currentUserText;
  return currentText
    ? `${reminderLines.join('\n')}\n\n${currentText}`
    : reminderLines.join('\n');
}
