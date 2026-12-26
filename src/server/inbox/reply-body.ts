// Cross-session reply body construction.
//
// A child Session's turn can produce a very large final result. Pushing the
// whole blob into the parent's next prompt forces a huge history re-read and
// can blow the parent's context budget. Short replies pass through unchanged;
// oversized replies are persisted verbatim to a read-only ref artifact and
// replaced with a compact structured summary (head + tail + absolute path), so
// the parent can pull any detail with `read_file` without losing content.

import { createHash, randomUUID } from 'node:crypto';
import { isInboxResultMode, type InboxResultMode } from '../../shared/inboxResultMode';
import { constants, type Stats } from 'node:fs';
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveAgenteamDataPath } from '../utils/data-root';
import { join, resolve } from 'node:path';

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
/// ISS-045 Wave 2: Coordinated hierarchy receipt byte budget (1.5 KiB).
export const COORDINATED_REPLY_MAX_BYTES = 1536;
/// Each excerpt is capped in UTF-8 bytes so the summary stays small even for
/// CJK-heavy payloads.
const SUMMARY_HEAD_BYTES = 2 * 1024;
const SUMMARY_TAIL_BYTES = 2 * 1024;

export interface ReplyRefContext {
  resultMode?: InboxResultMode;
  messageId: string;
  /// Explicit directory override (tests, non-standard layouts).
  refDir?: string;
  status?: 'ok' | 'error';
  turnId?: string;
  requestEventIds?: string[];
  /// Optional inline byte budget override (e.g. 1536 bytes for coordinated replies).
  maxInlineBytes?: number;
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
  return resolve(resolveAgenteamDataPath('inbox-refs'));
}

// A request or watch ID belongs to the event envelope, never the file name.
// Replays and simultaneous Sidecars share immutable, content-addressed UTF-8.
const publishing = new Map<string, Promise<void>>();

async function publishBody(path: string, dir: string, bytes: Buffer): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) throw new Error('Unsafe result directory');

  function checkProtection(entry: Stats): void {
    // Windows exposes the read-only attribute, not POSIX ownership/mode.
    const protectedMode = process.platform === 'win32'
      ? (entry.mode & 0o222) === 0
      : (entry.mode & 0o7777) === 0o400 && entry.uid === process.getuid?.();
    if (!entry.isFile() || entry.nlink !== 1 || entry.size !== bytes.length || !protectedMode) {
      throw new Error('Stored result failed verification');
    }
  }

  async function verified(): Promise<boolean> {
    let entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!entry) return false;
    // A competing publisher briefly owns both the private name and final name.
    // Never read through an additional link, even if the bytes would match.
    for (const ms of [2, 8, 32]) {
      if (!entry.isFile() || entry.nlink !== 2) break;
      await delay(ms);
      entry = await lstat(path);
    }
    checkProtection(entry);
    const before = entry;
    function checkIdentity(current: Stats): void {
      checkProtection(current);
      if (current.dev !== before.dev || current.ino !== before.ino) {
        throw new Error('Stored result failed verification');
      }
    }
    const reader = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      checkIdentity(await reader.stat());
      if (!(await reader.readFile()).equals(bytes)) throw new Error('Stored result failed verification');
      checkIdentity(await lstat(path));
      return true;
    } finally {
      await reader.close();
    }
  }

  if (await verified()) return;
  const temporary = join(dir, randomUUID() + '.tmp');
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(bytes);
      // Only change permissions on our exclusive handle, never a discovered path.
      await file.chmod(0o400);
      checkProtection(await file.stat());
      await file.sync();
    } finally {
      await file.close();
    }
    // A link publishes a complete file without ever replacing a concurrent winner.
    try {
      await link(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  } finally {
    await unlink(temporary);
  }
  if (!(await verified())) throw new Error('Stored result disappeared before verification');
}

export function buildCompactReplyRefSummary(
  fullText: string,
  refPath: string,
  byteLength: number,
  context: ReplyRefContext,
  maxBytes: number,
): string {
  const headerLines = [
    '[SHORT RECEIPT — full content saved to ref]',
    `ref: ${refPath}`,
    `size: ${byteLength} bytes`,
    `status: ${context.status ?? 'ok'}`,
  ];
  const header = headerLines.join('\n');
  const headerBytes = Buffer.byteLength(header, 'utf8');
  const remaining = maxBytes - headerBytes - 4;
  if (remaining <= 24) {
    return takeUtf8Bytes(header, maxBytes);
  }
  const excerpt = takeUtf8Bytes(fullText.trim(), remaining);
  return takeUtf8Bytes(`${header}\n\n${excerpt}`, maxBytes);
}

export async function materializeReplyBody(
  fullText: string,
  context: ReplyRefContext,
): Promise<MaterializedReply> {
  const bytes = Buffer.from(fullText, 'utf8');
  const mode = context.resultMode === undefined ? 'full' : context.resultMode;
  if (!isInboxResultMode(mode)) throw new Error('Invalid result mode');
  const inlineLimit = context.maxInlineBytes ?? REPLY_INLINE_MAX_BYTES;
  if (mode === 'full' && bytes.length <= inlineLimit) return { text: fullText };
  const dir = resolveReplyRefDir(context);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const refPath = join(dir, sha256 + '.md');
  const receipt = JSON.stringify({ status: context.status ?? 'ok', refPath, bytes: bytes.length, sha256 });
  if (mode === 'receipt' && Buffer.byteLength(receipt) >= 512) {
    throw new Error('Result path exceeds receipt limit');
  }
  let pending = publishing.get(refPath);
  if (!pending) {
    pending = publishBody(refPath, dir, bytes).finally(() => publishing.delete(refPath));
    publishing.set(refPath, pending);
  }
  await pending;
  if (mode === 'receipt') return { text: receipt, refPath };
  if (mode === 'ref') return { text: ['ref: ' + refPath, 'bytes: ' + bytes.length, 'sha256: ' + sha256].join('\n'), refPath };
  if (context.maxInlineBytes !== undefined && context.maxInlineBytes < REPLY_INLINE_MAX_BYTES) {
    return {
      text: buildCompactReplyRefSummary(fullText, refPath, bytes.length, context, context.maxInlineBytes),
      refPath,
    };
  }
  return { text: buildReplyRefSummary(fullText, refPath, bytes.length, context), refPath };
}
