/**
 * Large Value Store — Pattern 2 (v0.2.0 structural refactors).
 *
 * Goal: keep large payloads (tool results, file previews, binary blobs) OUT of
 * the SSE / IPC JSON channel. When a value exceeds `inlineMaxBytes`, spill it
 * to disk under `~/.agenteam/refs/<id>` and return a `LargeValueRef` placeholder
 * carrying just a `preview` (head N bytes) plus metadata. Consumers fetch the
 * full body via the sidecar's `GET /refs/:id` endpoint over its existing port.
 *
 * Lifecycle:
 *   - Each ref has a TTL (default 1h) and a `sessionId` tag.
 *   - `clearExpiredRefs()` runs periodically (60s) to evict TTL-expired entries.
 *   - `clearSessionRefs(sessionId)` is called on session-end / reset to release
 *     refs owned by that session early.
 *
 * On-disk layout (under `~/.agenteam/refs/`):
 *   <id>            — the actual bytes (Uint8Array | utf-8 text)
 *   <id>.meta.json  — `{ id, sizeBytes, mimetype, preview, expiresAt, sessionId? }`
 *
 * Concurrency: writers claim `<id>.part` exclusively, then expose body/meta
 * through no-clobber same-directory hard links. No global ref lock is needed.
 */

import { promises as fsp } from "fs";
import { existsSync, mkdirSync } from "fs";
import { join } from "path";
import { randomUUID } from "crypto";
import { resolveAgenteamDataPath } from "./data-root";

/**
 * Reference placeholder for a large value. Replaces inline bytes in SSE / IPC
 * payloads — the consumer fetches the full body via `GET /refs/:id` when (and
 * only if) it actually needs it.
 *
 * Stable shape — clients (renderer, Rust proxy) discriminate on `kind === 'ref'`.
 */
import type { LargeValueRef } from '../../shared/types/large-value';
export type { LargeValueRef } from '../../shared/types/large-value';

interface RefMeta extends LargeValueRef {
  /** Optional session tag for `clearSessionRefs`. Empty string = unscoped. */
  sessionId?: string;
}

export interface MaybeSpillOptions {
  /** Default 256 KiB. Values at-or-below this are returned inline. */
  inlineMaxBytes?: number;
  /** Default 8 KiB. Preview UTF-8 byte budget captured into `LargeValueRef.preview`. */
  previewBytes?: number;
  /** Default `'head'`. `'head-tail'` preserves both head and tail within `previewBytes`. */
  previewMode?: "head" | "head-tail";
  /** Mimetype tag for the payload (e.g. `text/plain`, `application/json`, `image/png`). */
  mimetype: string;
  /** Default 1h. TTL for the ref before automatic GC. */
  ttlMs?: number;
  /** Optional session tag — `clearSessionRefs(sessionId)` evicts refs by this tag. */
  sessionId?: string;
}

export interface TruncateUtf8HeadTailNoticeInfo {
  totalBytes: number;
  omittedBytes: number;
  omittedLines: number;
}

export interface TruncateUtf8HeadTailOptions {
  maxBytes: number;
  headRatio?: number;
  preferNewline?: boolean;
  formatOmissionNotice?: (info: TruncateUtf8HeadTailNoticeInfo) => string;
}

export interface TruncateUtf8HeadTailResult {
  text: string;
  truncated: boolean;
  totalBytes: number;
  omittedBytes: number;
  omittedLines: number;
}

const DEFAULT_INLINE_MAX_BYTES = 256 * 1024; // 256 KiB
const DEFAULT_PREVIEW_BYTES = 8 * 1024; // 8 KiB
const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1 hour
const REF_COMMIT_MAX_ATTEMPTS = 8;

/** New writers emit 32 hex; readers keep the legacy 8–32 window. */
const REF_ID_RE = /^[a-f0-9]{8,32}$/;
const BODY_PART_RE = /^[a-f0-9]{8,32}\.part$/;
const META_PART_RE = /^[a-f0-9]{8,32}\.meta\.json\.part$/;

/**
 * Root directory for spilled ref bodies. Created lazily on first spill so
 * unit tests / fresh installs don't see an empty unused directory.
 *
 * Override via `AGENTEAM_REFS_DIR` (used by tests to isolate the on-disk
 * surface from the shared user dir).
 */
function getRefsDir(): string {
  const override = process.env.AGENTEAM_REFS_DIR;
  if (override && override.length > 0) return override;
  return resolveAgenteamDataPath("refs");
}

function ensureRefsDir(): string {
  const dir = getRefsDir();
  if (!existsSync(dir)) {
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      /* best-effort; subsequent writeFile will surface a real error */
    }
  }
  return dir;
}

function newRefId(): string {
  return randomUUID().replaceAll("-", "");
}

function isTextMimetype(mimetype: string): boolean {
  const lower = mimetype.toLowerCase();
  return (
    lower.startsWith("text/") ||
    lower.includes("json") ||
    lower.includes("xml") ||
    lower.includes("javascript") ||
    lower.includes("yaml") ||
    lower.includes("csv") ||
    lower.includes("html")
  );
}

function utf8ByteLengthOfCodePoint(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 0x0a) count += 1;
  }
  return count;
}

function utf8LeadByteExpectedLength(leadByte: number): number {
  if ((leadByte & 0x80) === 0) return 1;
  if ((leadByte & 0xe0) === 0xc0) return 2;
  if ((leadByte & 0xf0) === 0xe0) return 3;
  if ((leadByte & 0xf8) === 0xf0) return 4;
  return 1;
}

/**
 * Slices the longest prefix whose UTF-8 byte length is `<= maxBytes` without
 * ever splitting a UTF-8 multi-byte sequence or a UTF-16 surrogate pair.
 */
export function sliceUtf8Prefix(
  input: string | Uint8Array,
  maxBytes: number,
): string {
  const limit = Math.max(0, Math.floor(maxBytes));
  if (limit === 0) return "";

  if (typeof input === "string") {
    if (Buffer.byteLength(input, "utf-8") <= limit) return input;
    let bytes = 0;
    let i = 0;
    while (i < input.length) {
      const cp = input.codePointAt(i)!;
      const step = cp > 0xffff ? 2 : 1;
      const charBytes = utf8ByteLengthOfCodePoint(cp);
      if (bytes + charBytes > limit) break;
      bytes += charBytes;
      i += step;
    }
    return input.slice(0, i);
  }

  let end = Math.min(input.byteLength, limit);
  if (end < input.byteLength) {
    // Walk back across up to 3 trailing continuation bytes (10xxxxxx) to inspect the lead byte.
    let leadIdx = end - 1;
    let walked = 0;
    while (leadIdx > 0 && walked < 3 && (input[leadIdx] & 0xc0) === 0x80) {
      leadIdx -= 1;
      walked += 1;
    }
    const leadByte = input[leadIdx];
    if ((leadByte & 0xc0) === 0x80) {
      // Truncated inside continuation bytes with no lead byte in window.
      end = leadIdx;
    } else {
      const expected = utf8LeadByteExpectedLength(leadByte);
      if (leadIdx + expected > end) {
        end = leadIdx;
      }
    }
  }
  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(
    input.subarray(0, end),
  );
  // Invalid non-UTF-8 bytes decode into 3-byte U+FFFD replacement chars and can
  // expand past `limit`; re-cap on the decoded string to preserve the hard bound.
  return Buffer.byteLength(decoded, "utf-8") <= limit
    ? decoded
    : sliceUtf8Prefix(decoded, limit);
}

/**
 * Slices the longest suffix whose UTF-8 byte length is `<= maxBytes` without
 * ever splitting a UTF-8 multi-byte sequence or a UTF-16 surrogate pair.
 */
export function sliceUtf8Suffix(
  input: string | Uint8Array,
  maxBytes: number,
): string {
  const limit = Math.max(0, Math.floor(maxBytes));
  if (limit === 0) return "";

  if (typeof input === "string") {
    if (Buffer.byteLength(input, "utf-8") <= limit) return input;
    let bytes = 0;
    let i = input.length;
    while (i > 0) {
      const lo = input.charCodeAt(i - 1);
      let step = 1;
      let charBytes: number;
      if (lo >= 0xdc00 && lo <= 0xdfff && i >= 2) {
        const hi = input.charCodeAt(i - 2);
        if (hi >= 0xd800 && hi <= 0xdbff) {
          step = 2;
          charBytes = 4;
        } else {
          charBytes = 3;
        }
      } else {
        charBytes = utf8ByteLengthOfCodePoint(lo);
      }
      if (bytes + charBytes > limit) break;
      bytes += charBytes;
      i -= step;
    }
    return input.slice(i);
  }

  let start = input.byteLength <= limit ? 0 : input.byteLength - limit;
  if (start > 0) {
    while (start < input.byteLength && (input[start] & 0xc0) === 0x80) {
      start += 1;
    }
  }
  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(
    input.subarray(start),
  );
  // Invalid non-UTF-8 bytes decode into 3-byte U+FFFD replacement chars and can
  // expand past `limit`; re-cap on the decoded string to preserve the hard bound.
  return Buffer.byteLength(decoded, "utf-8") <= limit
    ? decoded
    : sliceUtf8Suffix(decoded, limit);
}

function alignHeadToNewline(head: string): string {
  const headBytes = Buffer.byteLength(head, "utf-8");
  const maxTrimBytes = Math.min(256, Math.floor(headBytes * 0.2));
  if (maxTrimBytes <= 0) return head;
  const lastNl = head.lastIndexOf("\n");
  if (lastNl < 0) return head;
  const trimmedBytes = Buffer.byteLength(head.slice(lastNl + 1), "utf-8");
  if (trimmedBytes <= maxTrimBytes) {
    return head.slice(0, lastNl + 1);
  }
  return head;
}

function alignTailToNewline(tail: string): string {
  const tailBytes = Buffer.byteLength(tail, "utf-8");
  const maxTrimBytes = Math.min(256, Math.floor(tailBytes * 0.2));
  if (maxTrimBytes <= 0) return tail;
  const firstNl = tail.indexOf("\n");
  if (firstNl < 0) return tail;
  const trimmedBytes = Buffer.byteLength(tail.slice(0, firstNl + 1), "utf-8");
  if (trimmedBytes <= maxTrimBytes) {
    return tail.slice(firstNl + 1);
  }
  return tail;
}

function defaultOmissionNotice(info: TruncateUtf8HeadTailNoticeInfo): string {
  return `\n...[已省略中间 ${info.omittedBytes} 字节（共 ${info.omittedLines} 行，原始总计 ${info.totalBytes} 字节）；已保留首尾内容]...\n`;
}

/**
 * Truncates `text` to strictly `<= maxBytes` UTF-8 bytes while preserving both
 * head and tail context, never splitting UTF-8 characters or UTF-16 surrogate pairs.
 */
export function truncateUtf8HeadTail(
  text: string,
  options: TruncateUtf8HeadTailOptions,
): TruncateUtf8HeadTailResult {
  const maxBytes = Math.max(0, Math.floor(options.maxBytes));
  const totalBytes = Buffer.byteLength(text, "utf-8");
  if (totalBytes <= maxBytes) {
    return {
      text,
      truncated: false,
      totalBytes,
      omittedBytes: 0,
      omittedLines: 0,
    };
  }
  if (maxBytes === 0) {
    return {
      text: "",
      truncated: true,
      totalBytes,
      omittedBytes: totalBytes,
      omittedLines: countNewlines(text),
    };
  }

  const formatNotice = options.formatOmissionNotice ?? defaultOmissionNotice;
  const worstCaseNoticeBytes = Buffer.byteLength(
    formatNotice({
      totalBytes,
      omittedBytes: totalBytes,
      omittedLines: totalBytes,
    }),
    "utf-8",
  );

  // If maxBytes is too small to even fit the omission notice + meaningful body,
  // safely degrade to a strict UTF-8 prefix slice <= maxBytes.
  if (worstCaseNoticeBytes >= maxBytes) {
    const prefix = sliceUtf8Prefix(text, maxBytes);
    const omittedSlice = text.slice(prefix.length);
    return {
      text: prefix,
      truncated: true,
      totalBytes,
      omittedBytes: Buffer.byteLength(omittedSlice, "utf-8"),
      omittedLines: countNewlines(omittedSlice),
    };
  }

  const headRatio = Math.min(0.9, Math.max(0.1, options.headRatio ?? 0.5));
  const preferNewline = options.preferNewline !== false;
  let contentBudget = maxBytes - worstCaseNoticeBytes;

  const buildParts = (budget: number) => {
    const headBudget = Math.floor(budget * headRatio);
    const tailBudget = budget - headBudget;
    let head = sliceUtf8Prefix(text, headBudget);
    let tail = sliceUtf8Suffix(text, tailBudget);
    if (preferNewline) {
      head = alignHeadToNewline(head);
      tail = alignTailToNewline(tail);
    }
    // Guard against overlap when input shrinks near boundary.
    if (head.length + tail.length > text.length) {
      tail = text.slice(head.length);
    }
    const omittedSlice = text.slice(head.length, text.length - tail.length);
    const omittedBytes = Buffer.byteLength(omittedSlice, "utf-8");
    const omittedLines = countNewlines(omittedSlice);
    const notice = formatNotice({ totalBytes, omittedBytes, omittedLines });
    return { head, tail, notice, omittedBytes, omittedLines };
  };

  let parts = buildParts(contentBudget);
  let combined = `${parts.head}${parts.notice}${parts.tail}`;
  let combinedBytes = Buffer.byteLength(combined, "utf-8");
  if (combinedBytes > maxBytes) {
    const excess = combinedBytes - maxBytes;
    contentBudget = Math.max(0, contentBudget - excess);
    parts = buildParts(contentBudget);
    combined = `${parts.head}${parts.notice}${parts.tail}`;
    combinedBytes = Buffer.byteLength(combined, "utf-8");
    if (combinedBytes > maxBytes) {
      combined = sliceUtf8Prefix(text, maxBytes);
      const omittedSlice = text.slice(combined.length);
      return {
        text: combined,
        truncated: true,
        totalBytes,
        omittedBytes: Buffer.byteLength(omittedSlice, "utf-8"),
        omittedLines: countNewlines(omittedSlice),
      };
    }
  }

  return {
    text: combined,
    truncated: true,
    totalBytes,
    omittedBytes: parts.omittedBytes,
    omittedLines: parts.omittedLines,
  };
}

function buildPreview(
  value: string | Uint8Array,
  mimetype: string,
  previewBytes: number,
  previewMode: "head" | "head-tail" = "head",
): string {
  if (typeof value === "string") {
    if (previewMode === "head-tail") {
      return truncateUtf8HeadTail(value, { maxBytes: previewBytes }).text;
    }
    return sliceUtf8Prefix(value, previewBytes);
  }
  // Uint8Array path.
  if (isTextMimetype(mimetype)) {
    if (previewMode === "head-tail") {
      const decoded = new TextDecoder("utf-8", { fatal: false }).decode(value);
      return truncateUtf8HeadTail(decoded, { maxBytes: previewBytes }).text;
    }
    return sliceUtf8Prefix(value, previewBytes);
  }
  // Binary preview — base64 of head bytes. Renderers can show it as a thumbnail
  // or simply as a "head" indicator in tooling.
  const head = value.subarray(0, previewBytes);
  return Buffer.from(head).toString("base64");
}

function metaPath(dir: string, id: string): string {
  return join(dir, `${id}.meta.json`);
}

function bodyPath(dir: string, id: string): string {
  return join(dir, id);
}

function bodyPartPath(dir: string, id: string): string {
  return join(dir, `${id}.part`);
}

function metaPartPath(dir: string, id: string): string {
  return join(dir, `${id}.meta.json.part`);
}

function isAlreadyExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "EEXIST";
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await fsp.lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT")
      return false;
    throw error;
  }
}

async function removeOwned(paths: string[]): Promise<void> {
  await Promise.all(
    paths.map((path) => fsp.rm(path, { force: true }).catch(() => undefined)),
  );
}

/**
 * Commit one ref without ever truncating an existing namespace entry.
 *
 * `.part` is the cross-process claim. Body/meta become visible through
 * same-directory hard links, which are atomic and fail when the target exists;
 * readers continue to gate on the final meta name.
 */
async function commitRef(
  dir: string,
  value: string | Uint8Array,
  buildMeta: (id: string) => RefMeta,
): Promise<RefMeta> {
  for (let attempt = 0; attempt < REF_COMMIT_MAX_ATTEMPTS; attempt += 1) {
    const id = newRefId();
    const body = bodyPath(dir, id);
    const bodyPart = bodyPartPath(dir, id);
    const meta = metaPath(dir, id);
    const metaPart = metaPartPath(dir, id);
    const owned: string[] = [];
    let bodyHandle: Awaited<ReturnType<typeof fsp.open>> | undefined;
    let metaHandle: Awaited<ReturnType<typeof fsp.open>> | undefined;

    try {
      bodyHandle = await fsp.open(bodyPart, "wx");
      owned.push(bodyPart);

      // The exclusive part claims this id against upgraded writers. Reject
      // historical body/meta/temp residue before writing any payload bytes.
      if (
        (await pathExists(body)) ||
        (await pathExists(meta)) ||
        (await pathExists(metaPart))
      ) {
        await bodyHandle.close();
        bodyHandle = undefined;
        await removeOwned(owned);
        continue;
      }

      if (typeof value === "string") {
        await bodyHandle.writeFile(value, "utf-8");
      } else {
        await bodyHandle.writeFile(value);
      }
      await bodyHandle.datasync();
      await bodyHandle.close();
      bodyHandle = undefined;

      await fsp.link(bodyPart, body);
      owned.push(body);

      const metadata = buildMeta(id);
      metaHandle = await fsp.open(metaPart, "wx");
      owned.push(metaPart);
      await metaHandle.writeFile(JSON.stringify(metadata), "utf-8");
      await metaHandle.datasync();
      await metaHandle.close();
      metaHandle = undefined;

      await fsp.link(metaPart, meta);
      owned.push(meta);

      // The final pair is committed. Leftover hard-link aliases are harmless
      // and the existing stale-part GC will remove them if unlink is blocked.
      await removeOwned([bodyPart, metaPart]);
      return metadata;
    } catch (error) {
      await bodyHandle?.close().catch(() => undefined);
      await metaHandle?.close().catch(() => undefined);
      await removeOwned(owned.reverse());
      if (isAlreadyExists(error)) continue;
      throw error;
    }
  }

  throw new Error(
    `large-value-store: ref commit collided ${REF_COMMIT_MAX_ATTEMPTS} times`,
  );
}

/**
 * Spill if `value` is larger than `inlineMaxBytes`, otherwise return inline.
 *
 * Returns `{ inline }` for small values (caller passes through unchanged) or a
 * `LargeValueRef` for large values (caller embeds `{kind:'ref', id, ...}` into
 * its outgoing SSE / tool result).
 */
export async function maybeSpill(
  value: string | Uint8Array,
  opts: MaybeSpillOptions,
): Promise<{ inline: string | Uint8Array } | LargeValueRef> {
  const inlineMaxBytes = opts.inlineMaxBytes ?? DEFAULT_INLINE_MAX_BYTES;
  const previewBytes = opts.previewBytes ?? DEFAULT_PREVIEW_BYTES;
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;

  const sizeBytes =
    typeof value === "string"
      ? Buffer.byteLength(value, "utf-8")
      : value.byteLength;

  if (sizeBytes <= inlineMaxBytes) {
    return { inline: value };
  }

  const dir = ensureRefsDir();
  const expiresAt = Date.now() + ttlMs;
  const preview = buildPreview(
    value,
    opts.mimetype,
    previewBytes,
    opts.previewMode ?? "head",
  );

  try {
    return await commitRef(dir, value, (id) => {
      const ref: RefMeta = {
        kind: "ref",
        id,
        sizeBytes,
        mimetype: opts.mimetype,
        preview,
        expiresAt,
      };
      if (opts.sessionId) ref.sessionId = opts.sessionId;
      return ref;
    });
  } catch (err) {
    // Pattern 2 contract: oversize values MUST NOT travel inline through
    // SSE / IPC. The previous `return { inline: value }` fallback defeated
    // the entire 256KB protection — a multi-MB tool result on a full disk
    // would silently flood the renderer queue, OOM the IPC bridge, or
    // wedge a slow client. Fail closed: surface the spill failure so the
    // caller's try/catch turns it into a tool-error instead.
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[refs] spill failed sizeBytes=${sizeBytes}: ${reason}`);
    throw new Error(
      `large-value-store: failed to spill ${sizeBytes} bytes: ${reason}`,
    );
  }
}

/**
 * `expiresAt` validity check — rejects 0/NaN/non-number values and treats
 * past timestamps as expired. The legacy `expiresAt && expiresAt < Date.now()`
 * check accepted `0` as a "non-expiring" sentinel (because `0` is falsy),
 * which corrupted meta could exploit to keep refs alive forever.
 */
function isExpired(expiresAt: unknown): boolean {
  if (typeof expiresAt !== "number") return true; // corrupt → treat as expired
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return true;
  return expiresAt < Date.now();
}

async function readCommittedMeta(
  dir: string,
  id: string,
): Promise<RefMeta | null> {
  if (!REF_ID_RE.test(id)) return null;
  let meta: RefMeta;
  try {
    meta = JSON.parse(
      await fsp.readFile(metaPath(dir, id), "utf-8"),
    ) as RefMeta;
  } catch {
    return null;
  }
  if (isExpired(meta.expiresAt)) {
    void deleteRef(dir, id);
    return null;
  }
  if (
    meta.kind !== "ref" ||
    meta.id !== id ||
    !Number.isSafeInteger(meta.sizeBytes) ||
    meta.sizeBytes < 0 ||
    typeof meta.mimetype !== "string"
  )
    return null;
  try {
    const body = await fsp.stat(bodyPath(dir, id));
    if (!body.isFile() || body.size !== meta.sizeBytes) return null;
  } catch {
    return null;
  }
  return meta;
}

/**
 * Fetch a previously-spilled ref. Returns `null` if the ref doesn't exist or
 * has expired (TTL).
 *
 * The body is loaded into memory — this matches what the consumer would have
 * seen pre-spill. For very large bodies, prefer streaming via the HTTP route.
 */
export async function fetchRef(
  id: string,
): Promise<{ data: Uint8Array; mimetype: string } | null> {
  const dir = getRefsDir();
  const meta = await readCommittedMeta(dir, id);
  if (!meta) return null;
  try {
    const body = await fsp.readFile(bodyPath(dir, id));
    if (body.byteLength !== meta.sizeBytes) return null;
    return { data: body, mimetype: meta.mimetype };
  } catch {
    return null;
  }
}

/**
 * Streaming-friendly body path lookup. Used by the HTTP `/refs/:id` route to
 * pipe the file directly into the response without loading it into memory.
 *
 * Returns `null` if missing or expired (TTL).
 */
export async function getRefStreamPath(
  id: string,
): Promise<{ path: string; mimetype: string; sizeBytes: number } | null> {
  const dir = getRefsDir();
  const meta = await readCommittedMeta(dir, id);
  if (!meta) return null;
  return {
    path: bodyPath(dir, id),
    mimetype: meta.mimetype,
    sizeBytes: meta.sizeBytes,
  };
}

async function deleteRef(dir: string, id: string): Promise<void> {
  await fsp.rm(bodyPath(dir, id), { force: true }).catch(() => undefined);
  await fsp.rm(metaPath(dir, id), { force: true }).catch(() => undefined);
}

/**
 * GC entry point. Iterates all refs and removes those whose `expiresAt` is in
 * the past. Cheap enough to run every 60s; failures are swallowed.
 */
export async function clearExpiredRefs(): Promise<void> {
  const dir = getRefsDir();
  if (!existsSync(dir)) return;
  let entries: string[] = [];
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return;
  }
  const metaNames = new Set<string>();
  await Promise.all(
    entries
      .filter((name) => name.endsWith(".meta.json"))
      .map(async (name) => {
        metaNames.add(name);
        const id = name.slice(0, -".meta.json".length);
        try {
          const raw = await fsp.readFile(join(dir, name), "utf-8");
          const meta = JSON.parse(raw) as RefMeta;
          if (isExpired(meta.expiresAt)) {
            await deleteRef(dir, id);
          }
        } catch {
          // Corrupt meta — drop it.
          await deleteRef(dir, id);
        }
      }),
  );

  // Sweep stale body-without-meta and commit temp files. Young files survive
  // because another Sidecar may currently own the exclusive `.part` claim.
  await Promise.all(
    entries
      .filter((name) => !name.endsWith(".meta.json"))
      .map(async (name) => {
        const isBodyOrphan =
          REF_ID_RE.test(name) && !metaNames.has(`${name}.meta.json`);
        const isBodyPart = BODY_PART_RE.test(name);
        const isMetaPart = META_PART_RE.test(name);
        if (!isBodyOrphan && !isBodyPart && !isMetaPart) return;
        const fullPath = join(dir, name);
        try {
          const st = await fsp.stat(fullPath);
          const ageMs = Date.now() - st.mtimeMs;
          if (ageMs > 60 * 60 * 1000) {
            await fsp.rm(fullPath, { force: true }).catch(() => undefined);
          }
        } catch {
          /* ignore */
        }
      }),
  );
}

/**
 * Evict refs tagged with `sessionId`. Called from session-end / reset so refs
 * created during a session don't outlive their consumer.
 */
/** Release a ref when its existing interaction owner settles. */
export async function releaseLargeValueRef(id: string): Promise<void> {
  if (!REF_ID_RE.test(id)) throw new Error('Invalid large-value reference id');
  await deleteRef(getRefsDir(), id);
}

export async function clearSessionRefs(sessionId: string): Promise<void> {
  if (!sessionId) return;
  const dir = getRefsDir();
  if (!existsSync(dir)) return;
  let entries: string[] = [];
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((name) => name.endsWith(".meta.json"))
      .map(async (name) => {
        const id = name.slice(0, -".meta.json".length);
        try {
          const raw = await fsp.readFile(join(dir, name), "utf-8");
          const meta = JSON.parse(raw) as RefMeta;
          if (meta.sessionId === sessionId) {
            await deleteRef(dir, id);
          }
        } catch {
          /* ignore */
        }
      }),
  );
}

/**
 * Kick off the periodic GC. Idempotent — safe to call multiple times; the
 * timer is unref'd so it doesn't keep the event loop alive.
 *
 * Returns a stop handle for tests that want to release the timer.
 */
let gcTimer: ReturnType<typeof setInterval> | undefined;
export function startRefsGc(intervalMs = 60_000): () => void {
  if (gcTimer) return () => stopRefsGc();
  gcTimer = setInterval(() => {
    void clearExpiredRefs();
  }, intervalMs);
  gcTimer.unref?.();
  return () => stopRefsGc();
}

export function stopRefsGc(): void {
  if (gcTimer) {
    clearInterval(gcTimer);
    gcTimer = undefined;
  }
}
