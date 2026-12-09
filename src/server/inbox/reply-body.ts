// Cross-session reply body construction.
//
// A child Session's turn can produce a very large final result. Pushing the
// whole blob into the parent's next prompt forces a huge history re-read and
// can blow the parent's context budget. Short replies pass through unchanged;
// oversized replies are persisted verbatim to a read-only ref artifact and
// replaced with a compact structured summary (head + tail + absolute path), so
// the parent can pull any detail with `read_file` without losing content.

import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/// Optional payload pieces to combine into reply text. Caller (turn-end hook)
/// passes what it has; this builder formats them into a single text blob.
export interface ReplyPayload {
  /** Combined text from all assistant text blocks this turn (\n\n joined). May be empty. */
  text: string;
  /** Optional error info — present when turn aborted / failed */
  error?: { code: string; message: string };
  /** Optional attachment hints (file paths or names) to mention in text. */
  attachmentHints?: string[];
  turnId?: string;
  terminalStatus?: 'complete' | 'stopped' | 'error';
  requestEventIds?: string[];
}

/// Build the textual body of a result, embedding error + attachment hints inline.
/// This text becomes the payload inside a send.result session event.
export function buildReplyBody(payload: ReplyPayload): string {
  const lines: string[] = [];
  if (payload.error) {
    lines.push(`[ERROR ${payload.error.code}] ${payload.error.message}`);
    if (payload.text) lines.push(payload.text);
  } else if (payload.text) {
    lines.push(payload.text);
  } else {
    // Empty turn — let caller AI know target produced no text (e.g. pure tool-use)
    lines.push('(no text response)');
  }
  if (payload.attachmentHints && payload.attachmentHints.length > 0) {
    lines.push('', `Attachments: ${payload.attachmentHints.join(', ')}`);
  }
  return lines.join('\n');
}

/// Replies at or below this size are inlined unchanged.
export const REPLY_INLINE_MAX_BYTES = 8 * 1024;
/// Each excerpt is capped in UTF-8 bytes so the summary stays small even for
/// CJK-heavy payloads.
const SUMMARY_HEAD_BYTES = 2 * 1024;
const SUMMARY_TAIL_BYTES = 2 * 1024;

export interface ReplyRefContext {
  messageId: string;
  /// Explicit directory override (tests, non-standard layouts).
  refDir?: string;
  status?: 'ok' | 'error';
  turnId?: string;
  requestEventIds?: string[];
}

export interface MaterializedReply {
  text: string;
  /// Absolute path of the ref artifact when the reply was externalized.
  refPath?: string;
}

function takeUtf8Bytes(text: string, maxBytes: number, fromEnd = false): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  const slice = fromEnd
    ? buffer.subarray(buffer.length - maxBytes)
    : buffer.subarray(0, maxBytes);
  let value = slice.toString('utf8');
  // A byte cut can split a multi-byte character; drop the replacement char.
  value = fromEnd
    ? value.replace(/^�+/, '')
    : value.replace(/�+$/, '');
  return value;
}

export function buildReplyRefSummary(
  fullText: string,
  refPath: string,
  byteLength: number,
  context: ReplyRefContext,
): string {
  const head = takeUtf8Bytes(fullText, SUMMARY_HEAD_BYTES);
  const tail = takeUtf8Bytes(fullText, SUMMARY_TAIL_BYTES, true);
  const omittedBytes = Math.max(0, byteLength - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8'));
  const lines = [
    '[LONG REPLY — full content saved to ref]',
    `ref: ${refPath}`,
    `size: ${byteLength} bytes`,
    `lines: ${fullText.split('\n').length}`,
    `status: ${context.status ?? 'ok'}`,
    ...(context.turnId ? [`turn_id: ${context.turnId}`] : []),
    ...(context.requestEventIds?.length ? [`request_event_ids: ${context.requestEventIds.join(',')}`] : []),
    '',
    '[head]',
    head,
    ...(omittedBytes > 0 ? ['', `[... ${omittedBytes} bytes omitted — read the ref for the full text ...]`, ''] : []),
    '[tail]',
    tail,
  ];
  return lines.join('\n');
}

/// Refs live in the user-level AgenTeam home so any Session (and the parent
/// that received the ref path) can read them with `read_file`, regardless of
/// which workspace produced the result.
export function resolveReplyRefDir(context: ReplyRefContext): string {
  if (context.refDir) return resolve(context.refDir);
  const home = process.env.AGENTEAM_HOME?.trim() || join(homedir(), '.agenteam');
  return resolve(join(home, 'inbox-refs'));
}

/// Inline small replies; externalize oversized ones into a read-only ref file.
/// Never truncates the persisted content — only the summary is shortened.
export async function materializeReplyBody(
  fullText: string,
  context: ReplyRefContext,
): Promise<MaterializedReply> {
  const byteLength = Buffer.byteLength(fullText, 'utf8');
  if (byteLength <= REPLY_INLINE_MAX_BYTES) {
    return { text: fullText };
  }

  const refDir = resolveReplyRefDir(context);
  await mkdir(refDir, { recursive: true });
  const refPath = resolve(join(refDir, `${context.messageId}.md`));
  await mkdir(dirname(refPath), { recursive: true });
  await writeFile(refPath, fullText, 'utf8');
  try {
    await chmod(refPath, 0o444);
  } catch {
    // Windows and some mounts do not honour POSIX modes; the artifact is still
    // treated as read-only by convention.
  }

  return {
    text: buildReplyRefSummary(fullText, refPath, byteLength, context),
    refPath,
  };
}
