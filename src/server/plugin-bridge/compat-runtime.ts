import { createDirectoryPeerNamesResolver, type QueryDirectory, type PeerNameTargets } from './directory-peer-names';
import { imPlatformCapabilities } from '../../shared/imPlatformCapabilities';
import { normalizePluginMessage } from './channel-context';
import { createWecomPeerNamesResolver } from './wecom-sender-name';
import { detectImageMimeFromBuffer, imageExtFromMime } from '../utils/image-mime';
import { sanitizeOutboundMediaFilename } from './media-filename';
/**
 * OpenClaw Channel Runtime Compatibility Shim
 *
 * Adapts the `pluginRuntime.channel` APIs that channel plugins use. The reply
 * dispatcher keeps the plugin's normal renderer lifecycle intact while
 * `dispatchReplyFromConfig` hands AI production to Rust using a request-scoped
 * transport. Buffered dispatch with a renderer uses the same transport;
 * renderer-free calls retain the older admission-only fallback.
 *
 * This shim covers the FULL PluginRuntime.channel surface so that any OpenClaw
 * channel plugin can load without TypeError crashes, not just QQ Bot.
 */

import { tmpdir } from 'os';
import { join, basename, extname } from 'path';
import { fileURLToPath } from 'url';
import { randomUUID } from 'node:crypto';
import { writeFile, readFile } from 'fs/promises';
import { ensureDir } from '../utils/fs-utils';
import { registerPendingDispatch, rejectPendingDispatch, TERMINAL_DELIVERY_DEADLINE_MS, type PendingDispatchCallbacks } from './pending-dispatch';
import { cancellableFetch, withBoundedTimeout } from '../utils/cancellation';
import { getOpenClawConfigSnapshot, setOpenClawConfigSnapshot } from './openclaw-config';
import { markCurrentPluginInboundAccepted } from './lark-admission';
import {
  createReplyDispatcherWithTyping as createShimReplyDispatcherWithTyping,
  observeReplyDispatcherIdle,
  withReplyDispatcher as withShimReplyDispatcher,
} from './sdk-shim/plugin-sdk/reply-runtime.js';

// ===== Media extraction utilities =====

/** MIME types treated as images for Claude Vision API (base64 content blocks). */
const IMAGE_MIME_PREFIXES = ['image/'];

/** Maximum file size for bridge media transfer (20 MB raw → ~27 MB base64). */
const MAX_MEDIA_FILE_SIZE = 20 * 1024 * 1024;

/** Fallback MIME type detection by file extension (when plugin provides no MIME). */
const EXT_TO_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml', '.heic': 'image/heic',
  '.pdf': 'application/pdf', '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.ogg': 'audio/ogg', '.silk': 'audio/silk', '.opus': 'audio/opus',
  '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.amr': 'audio/amr',
  '.flac': 'audio/flac',
};

/** Concrete MIME → extension map for inbound media saved without a usable
 * original filename (WeChat/WeCom/Feishu voice, video, images, PDFs). */
const MEDIA_MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif',
  'image/webp': '.webp', 'image/bmp': '.bmp', 'image/heic': '.heic',
  'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov',
  'audio/ogg': '.ogg', 'application/ogg': '.ogg', 'audio/opus': '.opus',
  'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/aac': '.aac',
  'audio/amr': '.amr', 'audio/silk': '.silk', 'audio/flac': '.flac',
  'audio/x-flac': '.flac', 'audio/mpeg': '.mp3', 'audio/mp3': '.mp3',
  'audio/wav': '.wav', 'audio/x-wav': '.wav', 'application/pdf': '.pdf',
};

/** Normalize a declared MIME type: trim, lowercase, drop parameters like
 * `; codecs=opus` so both disk naming and downstream MIME matching use the
 * bare concrete type. */
function normalizeMediaContentType(raw?: string): string | undefined {
  if (!raw) return undefined;
  const normalized = raw.split(';')[0].trim().toLowerCase();
  return normalized || undefined;
}

/** Inspect leading magic bytes for media types beyond images. Concrete image
 * signatures are checked first so PNG/JPEG/GIF/WebP keep their precedence. */
function detectMediaMimeFromBuffer(data: Uint8Array): string | null {
  const imageMime = detectImageMimeFromBuffer(data);
  if (imageMime) return imageMime;
  const ascii = (start: number, text: string): boolean => {
    if (data.length < start + text.length) return false;
    for (let i = 0; i < text.length; i++) {
      if (data[start + i] !== text.charCodeAt(i)) return false;
    }
    return true;
  };
  if (ascii(0, 'OggS')) return 'audio/ogg';
  if (ascii(0, 'RIFF') && ascii(8, 'WAVE')) return 'audio/wav';
  if (ascii(0, 'ID3')) return 'audio/mpeg';
  // MPEG audio frame sync: reject UTF-16LE BOM (FF FE) / FF FF, reserved
  // version or layer bit patterns, and invalid bitrate/sample-rate indices.
  if (
    data.length >= 4 &&
    data[0] === 0xff &&
    (data[1] & 0xe0) === 0xe0 &&
    (data[1] & 0xfe) !== 0xfe &&
    (data[1] & 0x18) !== 0x08 &&
    (data[1] & 0x06) !== 0x00 &&
    (data[2] & 0xf0) !== 0xf0 &&
    (data[2] & 0x0c) !== 0x0c
  ) {
    return 'audio/mpeg';
  }
  if (data.length >= 12 && ascii(4, 'ftyp')) {
    if (
      ascii(8, 'M4A ') || ascii(8, 'M4B ') || ascii(8, 'M4P ') ||
      ascii(8, 'F4A ') || ascii(8, 'F4B ')
    ) {
      return 'audio/mp4';
    }
    // Common MP4-family video major brands; unknown brands keep the previous
    // audio/mp4 fallback so audio-only files are not regressed.
    const videoBrands = [
      'isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42',
      'avc1', 'hev1', 'hvc1', 'M4V ', 'qt  ', '3gp4', '3gp5', '3gp6',
      '3gp7', '3g2a', 'dash', 'MSNV',
    ];
    if (videoBrands.some((brand) => ascii(8, brand))) return 'video/mp4';
    return 'audio/mp4';
  }
  if (ascii(0, '#!AMR')) return 'audio/amr';
  if (ascii(0, '#!SILK_V3') || (data[0] === 0x02 && ascii(1, '#!SILK_V3'))) return 'audio/silk';
  if (ascii(0, 'fLaC')) return 'audio/flac';
  if (ascii(0, '%PDF-')) return 'application/pdf';
  return null;
}

function extForMediaMime(mime?: string): string {
  if (!mime) return '';
  if (mime.startsWith('image/')) {
    const imageExt = imageExtFromMime(mime);
    if (imageExt) return imageExt;
  }
  const mapped = MEDIA_MIME_TO_EXT[mime];
  if (mapped) return mapped;
  return Object.entries(EXT_TO_MIME).find(([, value]) => value === mime)?.[0] ?? '';
}

type BridgeAttachment = {
  fileName: string;
  mimeType: string;
  data: string; // base64
  attachmentType: 'image' | 'file';
};

/**
 * Extract media from OpenClaw inbound context and convert to bridge attachments.
 *
 * OpenClaw plugins set:
 *   - Single media: ctx.MediaPath + ctx.MediaType
 *   - Multi media:  ctx.MediaPaths[] + ctx.MediaTypes[]
 *
 * We read each file from disk, base64 encode, and classify:
 *   - image/* → "image" (Rust will base64-encode for Claude Vision API)
 *   - everything else → "file" (Rust will save to workspace + @path reference)
 */
async function extractMediaAttachments(ctx: Record<string, unknown>): Promise<BridgeAttachment[]> {
  const paths: string[] = [];
  const types: string[] = [];

  /** Resolve MIME type: use provided type, fall back to extension, then octet-stream.
   *  Wildcard types like "image/*" are treated as unresolved — need extension inference.
   *  If still wildcard after extension lookup, default to concrete type (e.g. image/jpeg). */
  const WILDCARD_DEFAULTS: Record<string, string> = {
    'image/*': 'image/jpeg', 'video/*': 'video/mp4', 'audio/*': 'audio/wav',
  };
  const resolveMime = (mime: string | undefined, filePath: string): string => {
    const normalizedMime = normalizeMediaContentType(mime);
    if (normalizedMime && !normalizedMime.endsWith('/*') && normalizedMime !== 'application/octet-stream') {
      return normalizedMime;
    }
    const ext = extname(filePath).toLowerCase();
    const fromExt = EXT_TO_MIME[ext];
    if (fromExt) return fromExt;
    // Wildcard MIME with no extension → default to concrete type
    if (normalizedMime && normalizedMime.endsWith('/*')) {
      return WILDCARD_DEFAULTS[normalizedMime] || 'application/octet-stream';
    }
    return normalizedMime || 'application/octet-stream';
  };

  // Collect single media
  if (ctx.MediaPath && typeof ctx.MediaPath === 'string') {
    paths.push(ctx.MediaPath);
    types.push(resolveMime(ctx.MediaType as string | undefined, ctx.MediaPath));
  }

  // Collect multi media (OpenClaw convention: MediaPaths[] aligned with MediaTypes[])
  if (Array.isArray(ctx.MediaPaths)) {
    const mediaPaths = ctx.MediaPaths as string[];
    const mediaTypes = (Array.isArray(ctx.MediaTypes) ? ctx.MediaTypes : []) as string[];
    for (let i = 0; i < mediaPaths.length; i++) {
      if (typeof mediaPaths[i] === 'string' && mediaPaths[i]) {
        // Avoid duplicates if single MediaPath is also in MediaPaths
        if (!paths.includes(mediaPaths[i])) {
          paths.push(mediaPaths[i]);
          types.push(resolveMime(mediaTypes[i], mediaPaths[i]));
        }
      }
    }
  }

  if (paths.length === 0) return [];

  const attachments: BridgeAttachment[] = [];
  for (let i = 0; i < paths.length; i++) {
    const filePath = paths[i];
    const declaredMime = types[i] || 'application/octet-stream';
    try {
      // Normalize file:// URLs to filesystem paths (OpenClaw convention)
      let resolvedPath = filePath;
      if (filePath.startsWith('file://')) {
        try { resolvedPath = fileURLToPath(filePath); } catch { continue; }
      }
      const buf = await readFile(resolvedPath);
      if (buf.length > MAX_MEDIA_FILE_SIZE) {
        console.warn(`[compat-media] File too large, skipping: ${filePath} (${buf.length} bytes, max ${MAX_MEDIA_FILE_SIZE})`);
        continue;
      }
      // Sniff binary magic bytes first so extensionless or wildcard (`image/*`)
      // media files (e.g. WeChat PNG screenshots) never inherit a mismatched
      // `image/jpeg` fallback that strict vision/ACP backends reject.
      const mimeType = detectImageMimeFromBuffer(buf) ?? declaredMime;
      const data = buf.toString('base64');
      const isImage = IMAGE_MIME_PREFIXES.some(p => mimeType.startsWith(p));
      const baseName = basename(filePath);
      const inferredExt = extname(filePath) || (isImage ? imageExtFromMime(mimeType) : '');
      const fileName = baseName
        ? (extname(baseName) || !inferredExt ? baseName : `${baseName}${inferredExt}`)
        : `media-${Date.now()}${inferredExt}`;
      attachments.push({
        fileName,
        mimeType,
        data,
        attachmentType: isImage ? 'image' : 'file',
      });
      console.log(`[compat-media] Read ${isImage ? 'image' : 'file'}: ${filePath} (${mimeType}, ${buf.length} bytes)`);
    } catch (err) {
      console.error(`[compat-media] Failed to read media file: ${filePath}`, err);
    }
  }
  return attachments;
}

// ===== Text chunking utilities =====
// Simple implementations matching OpenClaw's text.* API surface.

function chunkText(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= limit) { chunks.push(remaining); break; }
    let splitAt = remaining.lastIndexOf('\n', limit);
    if (splitAt <= 0 || splitAt < limit * 0.5) splitAt = remaining.lastIndexOf(' ', limit);
    if (splitAt <= 0 || splitAt < limit * 0.5) splitAt = limit;
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).trimStart();
  }
  return chunks;
}

function chunkByNewline(text: string, limit: number): string[] {
  const lines = text.split('\n');
  const chunks: string[] = [];
  let current = '';
  for (const line of lines) {
    if (current.length + line.length + 1 > limit && current) {
      chunks.push(current);
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * Default mention semantics for inbound messages whose plugin did NOT set
 * `IsMention` / `WasMentioned` / `isMention` on the dispatch context.
 *
 * Private chats are always directed at the bot, so default to `true`.
 *
 * For group chats the conservative default is `false` — only plugins that
 * actually parse mention info (e.g. Feishu sets `WasMentioned` via
 * `mentionedBot(ctx.mentions)`) should opt into the mention gate.
 *
 * **Mention-only transports (WeCom and QQ)**: the WeCom AI-Bot platform only delivers
 * `aibot_msg_callback` for group chats when the bot is explicitly @-mentioned.
 * Every group message we receive from the wecom plugin is therefore an
 * @-mention by platform invariant, but the plugin's `buildMessageContext()`
 * does not encode that signal. Without this override the Rust IM router's
 * `GroupActivation::Mention` gate silently buffers wecom group messages
 * forever (see PRD 0.2.16 / unified-2026-05-14 log post 14:19:49 trace).
 */
function defaultIsMentionForGroup(pluginId: string): boolean {
  // These installed plugins receive group callbacks only on @-mention.
  return imPlatformCapabilities(`openclaw:${pluginId}`).groups === 'mention';
}

function booleanFromContext(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }
  return undefined;
}

/**
 * Create a compat channel runtime that routes inbound messages to Rust.
 */
export function createCompatRuntime(rustPort: number, botId: string, pluginId: string,
  queryWecomSessions?: (accountId?: string) => Promise<unknown>,
  queryDirectory?: QueryDirectory) {
  const rustBaseUrl = `http://127.0.0.1:${rustPort}`;

  // Mutable — updated after plugin registration when actual ID is known
  let currentPluginId = pluginId;
  const resolvePeerNames = queryWecomSessions ? createWecomPeerNamesResolver(queryWecomSessions) : null;
  const resolveDirectory = queryDirectory ? createDirectoryPeerNamesResolver(queryDirectory) : null;
  async function peerNames(accountId?: string, targets: PeerNameTargets = { users: [], groups: [] }) {
    if (resolvePeerNames && (currentPluginId === 'wecom' || currentPluginId === 'wecom-openclaw-plugin')) {
      return resolvePeerNames(accountId);
    }
    return resolveDirectory ? resolveDirectory(targets, accountId) : [];
  }
  async function normalizeInbound(ctx: Record<string, unknown>, accountId?: string) {
    const message = normalizePluginMessage(currentPluginId, ctx);
    const chatType = String(ctx.ChatType || ctx.chatType || 'direct');
    const destination = String(ctx.To || ctx.to || ctx.From || ctx.from || '');
    const chatId = destination.includes(':') ? destination.split(':').slice(1).join(':') : destination;
    if ((currentPluginId === 'wecom' || currentPluginId === 'wecom-openclaw-plugin')
      && message.groupName === chatId) message.groupName = null;
    if (!message.senderName || (chatType === 'group' && !message.groupName)) {
      const peers = await peerNames(accountId, { users: !message.senderName && message.senderId ? [message.senderId] : [], groups: chatType === 'group' && !message.groupName ? [chatId] : [] });
      message.senderName ??= peers.find(peer => peer.kind === 'user' && peer.id === message.senderId)?.name ?? null;
      if (chatType === 'group') {
        message.groupName ??= peers.find(peer => peer.kind === 'group' && peer.id === chatId)?.name ?? null;
      }
    }
    return message;
  }

  // Fire-and-forget notification to Rust coalescer right before a plugin starts
  // downloading inbound media (e.g. WeChat CDN decrypt, Feishu resource fetch).
  // Throttled per (chatId, senderId) to avoid redundant HTTP calls on multi-item bursts.
  const recentMediaPending = new Map<string, number>();
  const clearMediaPendingThrottle = (chatType: string | undefined, chatId: string, senderId: string) => {
    const normalizedType = chatType === 'group' ? 'group' : chatType ? 'direct' : '';
    recentMediaPending.delete(`${normalizedType}|${chatId}|${senderId}`);
  };
  const notifyInboundMediaPending = (opts?: {
    chatId?: string;
    senderId?: string;
    chatType?: string;
    ttlMs?: number;
    count?: number;
  }): void => {
    const rawChat = typeof opts?.chatId === 'string' ? opts.chatId.trim() : '';
    const chatId = rawChat.includes(':') ? rawChat.split(':').slice(1).join(':') : rawChat;
    const rawSender = typeof opts?.senderId === 'string' ? opts.senderId.trim() : '';
    const senderId = rawSender.includes(':') ? rawSender.split(':').slice(1).join(':') : rawSender;
    const chatType = opts?.chatType === 'group' ? 'group' : opts?.chatType ? 'direct' : undefined;
    const count = typeof opts?.count === 'number' && Number.isFinite(opts.count) && opts.count > 1
      ? Math.floor(opts.count)
      : undefined;
    const throttleKey = `${chatType ?? ''}|${chatId}|${senderId}`;
    const now = Date.now();
    const last = recentMediaPending.get(throttleKey);
    if (!count && last !== undefined && now - last < 400) return;
    recentMediaPending.set(throttleKey, now);
    if (recentMediaPending.size > 128) {
      for (const [key, ts] of recentMediaPending) {
        if (now - ts > 10_000) recentMediaPending.delete(key);
      }
    }
    void cancellableFetch(
      `${rustBaseUrl}/api/im-bridge/inbound-media-pending`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(process.env.AGENTEAM_INTERNAL_CLI_TOKEN
            ? {
                'X-AgenTeam-Internal-Cli-Token':
                  process.env.AGENTEAM_INTERNAL_CLI_TOKEN,
              }
            : {}),
        },
        body: JSON.stringify({
          botId,
          ...(chatId ? { chatId } : {}),
          ...(senderId ? { senderId } : {}),
          ...(chatType ? { chatType } : {}),
          ...(typeof opts?.ttlMs === 'number' ? { ttlMs: opts.ttlMs } : {}),
          ...(count !== undefined ? { count } : {}),
        }),
      },
      { timeoutMs: 1_500 },
    ).catch(() => {
      // Best-effort hint only; inbound delivery must never fail if this drops.
    });
  };
  (globalThis as {
    __agenteamNotifyInboundMediaPending?: typeof notifyInboundMediaPending;
  }).__agenteamNotifyInboundMediaPending = notifyInboundMediaPending;

  // Shim compat version — must match the version in sdk-shim/package.json.
  // Plugins check api.runtime.version (e.g. weixin's assertHostCompatibility)
  // to verify the host supports the required SDK surface.
  const SHIM_COMPAT_VERSION = '2026.10.24';

  const runtime = {
    /** Update the plugin ID after registration */
    setPluginId(id: string) { currentPluginId = id; },
    peerNames,

    /** OpenClaw host version — checked by plugins via assertHostCompatibility(). */
    version: SHIM_COMPAT_VERSION,

    // ===== RuntimeEnv top-level interface =====
    // OpenClaw RuntimeEnv requires { log, error, exit } at the top level.
    // dispatch-context.js does `const log = runtime.log;` — if missing, dc.log
    // is undefined and every dispatch crashes with "dc.log is not a function".
    log: (...args: unknown[]) => console.log('[plugin]', ...args),
    error: (...args: unknown[]) => console.error('[plugin]', ...args),
    exit: (code: number) => { console.error('[plugin] exit requested with code', code); },

    // ===== Config =====
    // LarkClient.runtime.config.loadConfig() is called during message handling
    config: {
      loadConfig() {
        console.log('[compat-timing] config.loadConfig() called');
        return getOpenClawConfigSnapshot();
      },
      async writeConfigFile(cfg: unknown) {
        setOpenClawConfigSnapshot(cfg);
      },
    },

    // ===== Logging =====
    // LarkClient.runtime.logging.getChildLogger() is called for plugin logging
    logging: {
      getChildLogger(opts: Record<string, unknown>) {
        const prefix = opts?.name ? `[${opts.name}]` : '[plugin]';
        return {
          info: (...args: unknown[]) => console.log(prefix, ...args),
          warn: (...args: unknown[]) => console.warn(prefix, ...args),
          error: (...args: unknown[]) => console.error(prefix, ...args),
          debug: (...args: unknown[]) => console.debug(prefix, ...args),
        };
      },
    },

    // ===== System events =====
    // Plugins call core.system.enqueueSystemEvent() during message dispatch
    system: {
      enqueueSystemEvent(_event: unknown) {},
      getSystemEvents() { return []; },
    },

    channel: {
      // ===== Runtime contexts registry =====
      // Required by ChannelRuntimeSurface contract (openclaw 2026.3.22+).
      // Plugins (e.g. weixin@2.4.2) and openclaw's task-scoped wrapper
      // (createTaskScopedChannelRuntime) call register/get/watch on this.
      // Faithful port of openclaw's createChannelRuntimeContextRegistry
      // (src/plugins/runtime/channel-runtime-contexts.ts) — token-based
      // disposal so a stale lease cannot delete a replacement entry, plus
      // string trim/normalization and abort-already-fired handling.
      runtimeContexts: (() => {
        type NormalizedKey = { channelId: string; accountId?: string; capability: string };
        type Stored = { token: symbol; context: unknown; normalizedKey: NormalizedKey };
        type WatcherFilter = { channelId?: string; accountId?: string; capability?: string };
        type Event = { type: 'registered' | 'unregistered'; key: NormalizedKey; context?: unknown };
        type Watcher = { filter: WatcherFilter; onEvent: (event: Event) => void };

        const store = new Map<string, Stored>();
        const watchers = new Set<Watcher>();
        const norm = (v: string | null | undefined): string => (typeof v === 'string' ? v.trim() : '');
        const buildKey = (p: { channelId: string; accountId?: string | null; capability: string }) => {
          const channelId = norm(p.channelId);
          const capability = norm(p.capability);
          const accountId = norm(p.accountId);
          if (!channelId || !capability) return null;
          return {
            mapKey: `${channelId} ${accountId} ${capability}`,
            normalizedKey: { channelId, capability, ...(accountId ? { accountId } : {}) } as NormalizedKey,
          };
        };
        const matchesFilter = (filter: WatcherFilter, key: NormalizedKey): boolean => {
          if (filter.channelId && filter.channelId !== key.channelId) return false;
          if (filter.accountId !== undefined && filter.accountId !== (key.accountId ?? '')) return false;
          if (filter.capability && filter.capability !== key.capability) return false;
          return true;
        };
        const emit = (event: Event) => {
          for (const w of watchers) {
            if (!matchesFilter(w.filter, event.key)) continue;
            try { w.onEvent(event); }
            catch (err) {
              console.error(`[compat-runtime] runtime context watcher failed during ${event.type} channel=${event.key.channelId} capability=${event.key.capability}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        };

        return {
          register(p: { channelId: string; accountId?: string | null; capability: string; context: unknown; abortSignal?: AbortSignal }) {
            const normalized = buildKey(p);
            if (!normalized) return { dispose: () => {} };
            if (p.abortSignal?.aborted) return { dispose: () => {} };
            const token = Symbol(normalized.mapKey);
            let disposed = false;
            const dispose = () => {
              if (disposed) return;
              disposed = true;
              const current = store.get(normalized.mapKey);
              if (!current || current.token !== token) return;
              store.delete(normalized.mapKey);
              emit({ type: 'unregistered', key: normalized.normalizedKey });
            };
            p.abortSignal?.addEventListener('abort', dispose, { once: true });
            if (p.abortSignal?.aborted) {
              dispose();
              return { dispose };
            }
            store.set(normalized.mapKey, { token, context: p.context, normalizedKey: normalized.normalizedKey });
            if (disposed) return { dispose };
            emit({ type: 'registered', key: normalized.normalizedKey, context: p.context });
            return { dispose };
          },
          get<T = unknown>(p: { channelId: string; accountId?: string | null; capability: string }): T | undefined {
            const normalized = buildKey(p);
            if (!normalized) return undefined;
            return store.get(normalized.mapKey)?.context as T | undefined;
          },
          watch(p: { channelId?: string; accountId?: string | null; capability?: string; onEvent: (event: Event) => void }) {
            const filter: WatcherFilter = {
              ...(p.channelId?.trim() ? { channelId: p.channelId.trim() } : {}),
              ...(p.accountId != null ? { accountId: String(p.accountId).trim() } : {}),
              ...(p.capability?.trim() ? { capability: p.capability.trim() } : {}),
            };
            const watcher: Watcher = { filter, onEvent: p.onEvent };
            watchers.add(watcher);
            return () => { watchers.delete(watcher); };
          },
        };
      })(),

      // ===== Activity tracking =====
      // No-op — AgenTeam doesn't need OpenClaw activity tracking.
      activity: {
        record(_event: Record<string, unknown>) {},
        get(_params: Record<string, unknown>) { return []; },
      },

      // ===== Routing =====
      routing: {
        resolveAgentRoute(_ctx: Record<string, unknown>) {
          return { agentId: 'default', route: 'default' };
        },
      },

      // ===== Reply / dispatch =====
      reply: {
        resolveEnvelopeFormatOptions(_ctx: Record<string, unknown>) {
          return {};
        },

        formatInboundEnvelope(ctx: Record<string, unknown>) {
          return String(ctx.Body || ctx.body || '');
        },

        formatAgentEnvelope(ctx: Record<string, unknown>) {
          return String(ctx.BodyForAgent || ctx.Body || ctx.body || '');
        },

        finalizeInboundContext(ctx: Record<string, unknown>) {
          const hasMedia = Boolean(ctx.MediaPath || (Array.isArray(ctx.MediaPaths) && (ctx.MediaPaths as string[]).length > 0));
          console.log(`[compat-timing] finalizeInboundContext called, Body len=${String(ctx.Body || '').length}, hasMedia=${hasMedia}${hasMedia ? `, MediaType=${ctx.MediaType || 'unknown'}` : ''}`);
          return ctx;
        },

        resolveEffectiveMessagesConfig(_ctx: Record<string, unknown>) {
          return {};
        },

        resolveHumanDelayConfig(_ctx: Record<string, unknown>) {
          return { enabled: false, minMs: 0, maxMs: 0 };
        },

        createReplyDispatcherWithTyping(params: Record<string, unknown>) {
          return createShimReplyDispatcherWithTyping(params);
        },

        /**
         * OpenClaw protocol: dispatchReplyFromConfig receives dispatcher + replyOptions
         * from the plugin. If the plugin provides protocol callbacks (onPartialReply,
         * sendFinalReply, etc.), we register a pending dispatch and BLOCK until AI
         * completes. The Bridge HTTP endpoints will route streaming events through
         * these callbacks, letting the plugin handle its own rendering.
         *
         * If no protocol callbacks are provided, falls back to the old bypass path.
         */
        async dispatchReplyFromConfig(params: Record<string, unknown>) {
          const t0 = Date.now();
          console.log(`[compat-timing] dispatchReplyFromConfig ENTER`);
          const ctx = (params.ctx || params) as Record<string, unknown>;
          const accountId = String(ctx.AccountId || ctx.accountId || params.accountId || '') || undefined;

          // Check if plugin provides standard OpenClaw protocol callbacks
          const dispatcher = params.dispatcher as Record<string, (...args: unknown[]) => unknown> | undefined;
          const replyOptions = params.replyOptions as Record<string, (...args: unknown[]) => unknown> | undefined;
          const hasProtocolCallbacks = dispatcher
            && typeof dispatcher.sendFinalReply === 'function'
            && typeof dispatcher.markComplete === 'function';

          if (!hasProtocolCallbacks) {
            // Fallback: no protocol callbacks, use old bypass path
            const result = await runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
              ctx,
              cfg: params.cfg as Record<string, unknown>,
              accountId,
            });
            console.log(`[compat-timing] dispatchReplyFromConfig EXIT (fallback) (+${Date.now() - t0}ms)`);
            return result;
          }

          // --- Protocol-standard path ---

          // Extract chatId: ctx.To is the reply destination in OpenClaw protocol.
          let chatId = String(ctx.To || ctx.to || ctx.From || ctx.from || '');
          if (chatId.includes(':')) chatId = chatId.split(':').slice(1).join(':');

          if (!chatId) {
            throw new Error('dispatchReplyFromConfig requires a reply destination');
          }

          // Extract fields BEFORE registering pending dispatch (to avoid leak on empty content)
          // Before Rust admits a turn, no ordinary output is authorized.
          // The request's policy callback replaces this at actual admission;
          // setup failures must not trigger plugin finally/debug fallback sends.
          ctx.AgenTeamDeliveryMode = 'tool_only';
          const normalized = await normalizeInbound(ctx, accountId);
          const text = normalized.text;
          const mediaAttachments = await extractMediaAttachments(ctx);
          if (!text.trim() && mediaAttachments.length === 0) {
            console.log('[compat-runtime] Empty message (no text, no media) in protocol path, skipping');
            return { queuedFinal: 0, counts: {}, dispatcher: { waitForIdle: async () => {} } };
          }

          const senderId = normalized.senderId;
          const senderName = normalized.senderName || '';
          const chatType = String(ctx.ChatType || ctx.chatType || 'direct');
          const messageId = String(ctx.MessageSid || ctx.messageSid || ctx.MessageId || '');
          const groupId = String(ctx.QQGroupOpenid || ctx.GroupId || ctx.groupId || '');
          const isMention = booleanFromContext(ctx.IsMention ?? ctx.WasMentioned ?? ctx.isMention)
            ?? (chatType === 'group' ? defaultIsMentionForGroup(currentPluginId) : true);
          const groupName = normalized.groupName || undefined;
          const threadId = String(ctx.MessageThreadId || ctx.threadId || '') || undefined;
          const replyToBody = String(ctx.ReplyToBody || ctx.replyToBody || '') || undefined;
          const groupSystemPrompt = String(ctx.GroupSystemPrompt || ctx.groupSystemPrompt || '') || undefined;

          // Build protocol callbacks from the plugin's dispatcher and replyOptions
          const callbacks: PendingDispatchCallbacks = {
            onDeliveryMode: mode => { ctx.AgenTeamDeliveryMode = mode; },
            onReplyStart: typeof replyOptions?.onReplyStart === 'function'
              ? replyOptions.onReplyStart.bind(replyOptions) as PendingDispatchCallbacks['onReplyStart']
              : undefined,
            onPartialReply: typeof replyOptions?.onPartialReply === 'function'
              ? replyOptions.onPartialReply.bind(replyOptions) as PendingDispatchCallbacks['onPartialReply']
              : undefined,
            onReasoningStream: typeof replyOptions?.onReasoningStream === 'function'
              ? replyOptions.onReasoningStream.bind(replyOptions) as PendingDispatchCallbacks['onReasoningStream']
              : undefined,
            sendFinalReply: dispatcher.sendFinalReply.bind(dispatcher) as PendingDispatchCallbacks['sendFinalReply'],
            getQueuedCounts: typeof dispatcher.getQueuedCounts === 'function'
              ? dispatcher.getQueuedCounts.bind(dispatcher) as PendingDispatchCallbacks['getQueuedCounts']
              : undefined,
          };

          console.log(`[compat-timing] dispatchReplyFromConfig PROTOCOL path: chatId=${chatId} len=${text.length} attachments=${mediaAttachments.length}`);

          // Register before POSTing to Rust. Rust owns admission policy (group
          // activation, allowlists, commands, and runtime readiness), so the
          // Bridge never guesses from mention state whether a reply is expected.
          const requestId = randomUUID();
          let producerResolvedAt: number | undefined;
          observeReplyDispatcherIdle(dispatcher, ({ outcome, error }: {
            outcome: 'completed' | 'failed';
            error?: unknown;
          }) => {
            const settledAt = Date.now();
            console.log(
              `[pending-dispatch] plugin_delivery_settled pluginId=${currentPluginId} requestId=${requestId} `
                + `outcome=${outcome} producerResolveToPluginSettleMs=${producerResolvedAt === undefined
                  ? 'n/a'
                  : settledAt - producerResolvedAt} totalMs=${settledAt - t0}`,
            );
            if (error !== undefined) {
              console.warn(
                `[pending-dispatch] plugin_delivery_settle_failed pluginId=${currentPluginId} requestId=${requestId}:`,
                error,
              );
            }
          });
          const completionPromise = registerPendingDispatch(
            requestId,
            chatId,
            callbacks,
            currentPluginId,
          );
          try {
            const resp = await cancellableFetch(
              `${rustBaseUrl}/api/im-bridge/message`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  ...(process.env.AGENTEAM_INTERNAL_CLI_TOKEN
                    ? {
                        'X-AgenTeam-Internal-Cli-Token':
                          process.env.AGENTEAM_INTERNAL_CLI_TOKEN,
                      }
                    : {}),
                },
                body: JSON.stringify({
                  botId,
                  pluginId: currentPluginId,
                  sourceMetadata: normalized.sourceMetadata,
                  requestId,
                  deliveryProtocol: 'openclaw-reply',
                  senderId,
                  senderName: senderName || undefined,
                  accountId,
                  text,
                  chatType: chatType === 'group' ? 'group' : 'direct',
                  chatId,
                  messageId: messageId || undefined,
                  groupId: groupId || undefined,
                  isMention,
                  groupName: groupName || undefined,
                  threadId: threadId || undefined,
                  replyToBody: replyToBody || undefined,
                  groupSystemPrompt: groupSystemPrompt || undefined,
                  attachments:
                    mediaAttachments.length > 0 ? mediaAttachments : undefined,
                }),
              },
            );
            if (!resp.ok) {
              const body = await resp.text();
              throw new Error(`Rust returned ${resp.status}: ${body}`);
            }
            // Release throttle so a follow-up image in the same burst can immediately
            // emit a fresh media-pending hint without being suppressed.
            if (mediaAttachments.length > 0) {
              clearMediaPendingThrottle(chatType, chatId, senderId);
            }
            // The plugin keeps this request's dispatcher alive
            // until its AI reply and CardKit delivery settle. Only release its
            // private same-chat ingress lease here, after Rust has taken
            // ownership in the bot's bounded mpsc queue.
            markCurrentPluginInboundAccepted();
            // Pattern 4: record a successful forward for /health/functional.
            (globalThis as { __pluginBridgeLastForwardAt?: number }).__pluginBridgeLastForwardAt = Date.now();
          } catch (err) {
            console.error(`[compat-timing] Rust POST FAILED in protocol path (+${Date.now() - t0}ms):`, err);
            const setupError = err instanceof Error ? err : new Error(String(err));
            rejectPendingDispatch(requestId, setupError);
            // Observe the one registered completion channel. Throwing a
            // second error here would leave completionPromise rejected but
            // unobserved, which is fatal under Node's strict rejection mode.
            return await completionPromise;
          }

          // Block until Rust seals this request through the reply transport.
          try {
            const result = await completionPromise;
            producerResolvedAt = Date.now();
            if (result.deliveryOutcome !== 'unknown' && typeof dispatcher.waitForIdle === 'function') {
              const idle = await withBoundedTimeout(Promise.resolve().then(() => dispatcher.waitForIdle()).then(() => true),
                TERMINAL_DELIVERY_DEADLINE_MS, () => {
                  console.warn(`[pending-dispatch] delivery_unknown requestId=${requestId} reason=dispatcher_idle_deadline`);
                });
              if (idle !== true) result.deliveryOutcome = 'unknown';
            }
            if (result.deliveryOutcome === 'unknown') ctx.AgenTeamDeliveryMode = 'tool_only';
            let deliveryDiagnostics = 'queued={} failed={} cancelled={}';
            try {
              const deliveryCounts = (method: string) => (
                typeof dispatcher[method] === 'function' ? dispatcher[method]() : {}
              );
              deliveryDiagnostics = `queued=${JSON.stringify(deliveryCounts('getQueuedCounts'))} `
                + `failed=${JSON.stringify(deliveryCounts('getFailedCounts'))} `
                + `cancelled=${JSON.stringify(deliveryCounts('getCancelledCounts'))}`;
            } catch (error) {
              console.warn(
                `[pending-dispatch] delivery_diagnostics_failed pluginId=${currentPluginId} requestId=${requestId}:`,
                error,
              );
              deliveryDiagnostics = 'deliveryCounts=unavailable';
            }
            console.log(
              `[pending-dispatch] dispatcher_delivery_${result.deliveryOutcome === 'unknown' ? 'unknown' : 'idle'} pluginId=${currentPluginId} requestId=${requestId} `
                + `producerResolveToIdleMs=${Date.now() - producerResolvedAt} totalMs=${Date.now() - t0} `
                + deliveryDiagnostics,
            );
            console.log(`[compat-timing] dispatchReplyFromConfig EXIT (protocol) (+${Date.now() - t0}ms)`);
            return result;
          } catch (err) {
            console.error(`[compat-timing] dispatchReplyFromConfig PROTOCOL error (+${Date.now() - t0}ms):`, err);
            throw err;
          }
        },

        /**
         * OpenClaw protocol lifecycle wrapper. Ensures proper cleanup:
         * 1. Calls run() (which triggers dispatchReplyFromConfig → AI processing)
         * 2. In finally: dispatcher.markComplete() → waitForIdle() → onSettled()
         *
         * This matches the real OpenClaw withReplyDispatcher implementation.
         */
        async withReplyDispatcher(params: Record<string, unknown>) {
          const t0 = Date.now();
          console.log(`[compat-timing] withReplyDispatcher ENTER`);
          const dispatcher = params.dispatcher as { markComplete?: () => void; waitForIdle?: () => Promise<void> } | undefined;
          const run = params.run as (() => Promise<unknown>) | undefined;
          const onSettled = params.onSettled as (() => void | Promise<void>) | undefined;

          if (typeof run !== 'function' || !dispatcher?.markComplete || !dispatcher.waitForIdle) {
            throw new Error('withReplyDispatcher requires run and a conforming dispatcher');
          }
          const result = await withShimReplyDispatcher({ dispatcher, run, onSettled });
          console.log(`[compat-timing] withReplyDispatcher run() settled (+${Date.now() - t0}ms)`);
          return result ?? { queuedFinal: 0, counts: {}, dispatcher: { waitForIdle: async () => {} } };
        },

        /**
         * Some plugins use the buffered OpenClaw entry point while still
         * supplying a real renderer in dispatcherOptions. Its promise must
         * cover the AI terminal and renderer delivery: the plugin may close
         * its own platform stream as soon as this call returns. Only calls
         * without a renderer use the historical admission-only path.
         */
        async dispatchReplyWithBufferedBlockDispatcher(params: {
          ctx: Record<string, unknown>;
          cfg?: Record<string, unknown>;
          dispatcherOptions?: Record<string, unknown>;
          replyOptions?: Record<string, unknown>;
          accountId?: string;
        }) {
          const { ctx } = params;
          if (typeof params.dispatcherOptions?.deliver === 'function') {
            const { dispatcher, replyOptions } = createShimReplyDispatcherWithTyping(params.dispatcherOptions);
            const result = await withShimReplyDispatcher({
              dispatcher,
              run: () => runtime.channel.reply.dispatchReplyFromConfig({
                ctx,
                cfg: params.cfg,
                accountId: params.accountId,
                dispatcher,
                replyOptions: {
                  ...params.replyOptions,
                  ...replyOptions,
                  onReplyStart: replyOptions.onReplyStart ?? params.replyOptions?.onReplyStart,
                },
              }),
              onSettled: undefined,
            });
            return { ...result, dispatcher };
          }

          // Before Rust admits a turn, no ordinary output is authorized.
          // The request's policy callback replaces this at actual admission;
          // setup failures must not trigger plugin finally/debug fallback sends.
          ctx.AgenTeamDeliveryMode = 'tool_only';
          const normalized = await normalizeInbound(ctx, String(ctx.AccountId || ctx.accountId || params.accountId || '') || undefined);
          const text = normalized.text;
          const senderId = normalized.senderId;
          const senderName = normalized.senderName || '';
          const accountId = String(ctx.AccountId || ctx.accountId || params.accountId || '') || undefined;
          const chatType = String(ctx.ChatType || ctx.chatType || 'direct');
          // Chat ID extraction: ctx.To is the REPLY DESTINATION in OpenClaw protocol.
          // ctx.From is the SENDER identity — wrong for group routing.
          // Feishu plugin: To = "chat:oc_xxx" (group) or "user:ou_xxx" (private),
          // From = "feishu:ou_xxx" (always sender). Using From for groups sends replies to private chat.
          let chatId = String(ctx.To || ctx.to || ctx.From || ctx.from || '');
          if (chatId.includes(':')) chatId = chatId.split(':').slice(1).join(':');
          const messageId = String(ctx.MessageSid || ctx.messageSid || ctx.MessageId || '');
          const groupId = String(ctx.QQGroupOpenid || ctx.GroupId || ctx.groupId || '');
          // Default isMention by chatType: private=true (always directed at bot),
          // group=plugin-specific (see defaultIsMentionForGroup — wecom group
          // callbacks are mention-only by platform invariant; other plugins
          // default to false unless they set WasMentioned explicitly).
          const isMention = booleanFromContext(ctx.IsMention ?? ctx.WasMentioned ?? ctx.isMention)
            ?? (chatType === 'group' ? defaultIsMentionForGroup(currentPluginId) : true);

          // Group metadata from OpenClaw plugin dispatch context
          const groupName = normalized.groupName || undefined;
          const threadId = String(ctx.MessageThreadId || ctx.threadId || '') || undefined;

          // Quoted reply content (for threaded replies)
          const replyToBody = String(ctx.ReplyToBody || ctx.replyToBody || '') || undefined;
          // Group system prompt (plugin-level custom instruction for group chats)
          const groupSystemPrompt = String(ctx.GroupSystemPrompt || ctx.groupSystemPrompt || '') || undefined;

          // Extract media from OpenClaw context (images, files, voice, video)
          const mediaAttachments = await extractMediaAttachments(ctx);

          if (!text.trim() && mediaAttachments.length === 0) {
            console.log('[compat-runtime] Empty message (no text, no media), skipping');
            return { queuedFinal: 0, counts: {}, dispatcher: { waitForIdle: async () => {} } };
          }

          const t0 = Date.now();
          console.log(`[compat-timing] dispatchReplyWithBufferedBlockDispatcher ENTER: sender=${senderId} chat=${chatId} len=${text.length} attachments=${mediaAttachments.length}`);
          const deliver = params.dispatcherOptions?.deliver;
          const replyOptions = params.replyOptions;
          // Yuanbao passes a real deliver callback here and decides its own
          // fallback only after this promise settles. Give it the same
          // request-scoped terminal as the standard dispatcher path instead
          // of returning immediately after Rust accepts the inbound message.
          const requestId = typeof deliver === 'function' ? randomUUID() : undefined;
          let finalCount = 0;
          const completionPromise = requestId
            ? registerPendingDispatch(requestId, chatId, {
              onDeliveryMode: mode => { ctx.AgenTeamDeliveryMode = mode; },
              onReplyStart: async () => {
                await (replyOptions?.onAgentRunStart as (() => unknown) | undefined)?.();
                await (replyOptions?.onAssistantMessageStart as (() => unknown) | undefined)?.();
              },
              onPartialReply: typeof replyOptions?.onPartialReply === 'function'
                ? replyOptions.onPartialReply as PendingDispatchCallbacks['onPartialReply']
                : undefined,
              sendFinalReply: async payload => {
                await (deliver as (payload: Record<string, unknown>, info: { kind: string }) => unknown)(payload, { kind: 'final' });
                finalCount += 1;
                return true;
              },
              getQueuedCounts: () => ({ final: finalCount }),
            }, currentPluginId)
            : undefined;
          try {
            // Pattern 1: 5s cap on the local management API call. Plugin
            // dispatch is on the inbound-message hot path — a wedged Rust
            // management API would otherwise hang the plugin's promise
            // forever and back-pressure the channel. On timeout the plugin
            // sees a structured error rather than a silent hang.
            const resp = await cancellableFetch(
              `${rustBaseUrl}/api/im-bridge/message`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  ...(process.env.AGENTEAM_INTERNAL_CLI_TOKEN
                    ? {
                        'X-AgenTeam-Internal-Cli-Token':
                          process.env.AGENTEAM_INTERNAL_CLI_TOKEN,
                      }
                    : {}),
                },
                body: JSON.stringify({
                  botId,
                  pluginId: currentPluginId,
                  sourceMetadata: normalized.sourceMetadata,
                  ...(requestId ? { requestId, deliveryProtocol: 'openclaw-reply' } : {}),
                  senderId,
                  senderName: senderName || undefined,
                  accountId,
                  text,
                  chatType: chatType === 'group' ? 'group' : 'direct',
                  chatId,
                  messageId: messageId || undefined,
                  groupId: groupId || undefined,
                  isMention,
                  groupName: groupName || undefined,
                  threadId: threadId || undefined,
                  replyToBody: replyToBody || undefined,
                  groupSystemPrompt: groupSystemPrompt || undefined,
                  attachments: mediaAttachments.length > 0 ? mediaAttachments : undefined,
                }),
              },
              { timeoutMs: 5_000 },
            );

            console.log(`[compat-timing] Rust POST completed (+${Date.now() - t0}ms) status=${resp.status}`);
            if (!resp.ok) {
              const body = await resp.text();
              throw new Error(`Rust returned ${resp.status}: ${body}`);
            } else {
              // Pattern 4: record a successful forward for /health/functional.
              (globalThis as { __pluginBridgeLastForwardAt?: number }).__pluginBridgeLastForwardAt = Date.now();
            }
          } catch (err) {
            const isTimeout = err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
            const reason = isTimeout ? 'timeout' : 'error';
            console.warn(`[compat-runtime] Rust POST FAILED (reason=${reason}, +${Date.now() - t0}ms): ${err instanceof Error ? err.message : String(err)}`);
            if (requestId) {
              rejectPendingDispatch(requestId, err instanceof Error ? err : new Error(String(err)));
              return await completionPromise;
            }
            throw err;
          }

          console.log(`[compat-timing] dispatchReplyWithBufferedBlockDispatcher EXIT (+${Date.now() - t0}ms)`);
          if (completionPromise) {
            const result = await completionPromise;
            return { ...result, dispatcher: { waitForIdle: async () => {} } };
          }
          return { queuedFinal: 0, counts: {}, dispatcher: { waitForIdle: async () => {} } };
        },
      },

      // ===== Text utilities =====
      text: {
        chunkText,
        chunkByNewline,
        chunkMarkdownText: chunkText,
        chunkMarkdownTextWithMode: (text: string, limit: number) => chunkText(text, limit),
        chunkTextWithMode: (text: string, limit: number) => chunkText(text, limit),
        resolveChunkMode: () => 'markdown' as const,
        resolveTextChunkLimit: () => 2000,
        hasControlCommand: () => false,
        resolveMarkdownTableMode: () => 'preserve' as const,
        convertMarkdownTables: (text: string) => text,
      },

      // ===== Session management =====
      // No-op — Rust layer manages sessions via PeerLock + SessionRouter.
      session: {
        resolveStorePath: () => tmpdir(),
        readSessionUpdatedAt: () => null,
        recordSessionMetaFromInbound: () => {},
        recordInboundSession: () => {},
        updateLastRoute: () => {},
      },

      // ===== Media handling =====
      media: {
        async fetchRemoteMedia(url: string) {
          notifyInboundMediaPending();
          try {
            const resp = await cancellableFetch(url);
            if (!resp.ok) return null;
            const buf = Buffer.from(await resp.arrayBuffer());
            return { buffer: buf, contentType: resp.headers.get('content-type') || 'application/octet-stream' };
          } catch {
            return null;
          }
        },
        /**
         * Save a media buffer to a temp file.
         * OpenClaw signature: saveMediaBuffer(buffer, contentType, subdir, maxBytes, originalFilename)
         * - contentType: MIME type string (e.g. "image/jpeg")
         * - subdir: subdirectory name (e.g. "images")
         * - maxBytes: size limit (ignored in Bridge mode)
         * - originalFilename: original filename for extension inference
         */
        async saveMediaBuffer(
          buffer: Buffer | Uint8Array,
          contentType?: string,
          subdir?: string,
          _maxBytes?: number,
          originalFilename?: string,
        ) {
          notifyInboundMediaPending();
          // Sanitize subdir to prevent path traversal (strip '..', '/', '\')
          const safeSubdir = (subdir || '').replace(/\.\./g, '').replace(/[/\\]/g, '');
          const dir = join(tmpdir(), 'agenteam-media', safeSubdir);
          await ensureDir(dir);
          // Preserve the original filename when the channel plugin supplies one
          // (Feishu/WeChat/WeCom files, merge-forward attachments). Fall back to
          // a timestamped + random-suffixed temp name only when no usable
          // original name exists, so concurrent same-millisecond saves from a
          // single multi-file message never overwrite each other.
          const sanitizedOriginal = originalFilename
            ? sanitizeOutboundMediaFilename(originalFilename)
            : '';
          const normalizedContentType = normalizeMediaContentType(contentType);
          const sniffedMime = detectMediaMimeFromBuffer(buffer);
          const explicitContentType =
            normalizedContentType &&
            !normalizedContentType.endsWith('/*') &&
            normalizedContentType !== 'application/octet-stream'
              ? normalizedContentType
              : undefined;
          const resolvedContentType =
            explicitContentType ?? sniffedMime ?? normalizedContentType ?? 'application/octet-stream';
          let ext = '';
          if (sanitizedOriginal) {
            const dotIdx = sanitizedOriginal.lastIndexOf('.');
            if (dotIdx > 0) {
              const candidate = sanitizedOriginal.slice(dotIdx).replace(/[^a-zA-Z0-9.]/g, '');
              if (/^\.[a-zA-Z0-9]{1,12}$/.test(candidate)) ext = candidate;
            }
          }
          // Declared MIME wins over magic bytes; magic sniff fills gaps when
          // both the filename and MIME are absent/unhelpful.
          if (!ext && explicitContentType) ext = extForMediaMime(explicitContentType);
          if (!ext && sniffedMime) ext = extForMediaMime(sniffedMime);
          if (!ext && normalizedContentType) ext = extForMediaMime(normalizedContentType);
          let baseName: string;
          if (sanitizedOriginal) {
            baseName =
              ext && !sanitizedOriginal.toLowerCase().endsWith(ext.toLowerCase())
                ? `${sanitizedOriginal}${ext}`
                : sanitizedOriginal;
          } else {
            baseName = `media-${Date.now()}-${randomUUID().slice(0, 8)}${ext}`;
          }
          let filename = baseName;
          let filepath = join(dir, filename);
          for (let attempt = 1; ; attempt++) {
            try {
              await writeFile(filepath, buffer, { flag: 'wx' });
              break;
            } catch (err) {
              if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST' || attempt > 999) throw err;
              const dotIdx = baseName.lastIndexOf('.');
              const stemPart = dotIdx > 0 ? baseName.slice(0, dotIdx) : baseName;
              const extPart = dotIdx > 0 ? baseName.slice(dotIdx) : '';
              filename = `${stemPart} (${attempt})${extPart}`;
              filepath = join(dir, filename);
            }
          }
          // OpenClaw SaveMediaFn returns { path, contentType }, NOT a bare string
          return { path: filepath, contentType: resolvedContentType };
        },
      },

      // ===== Pairing (device binding) =====
      // No-op — AgenTeam uses its own allowedUsers mechanism via BIND codes.
      pairing: {
        buildPairingReply: () => { console.log('[compat-timing] pairing.buildPairingReply called'); return ''; },
        readAllowFromStore: async () => [],
        upsertPairingRequest: async () => ({}),
      },

      // ===== Mention handling =====
      mentions: {
        buildMentionRegexes: () => [],
        matchesMentionPatterns: () => false,
        matchesMentionWithExplicit: () => ({ matched: false }),
      },

      // ===== Reactions =====
      reactions: {
        shouldAckReaction: () => false,
        removeAckReactionAfterReply: () => {},
      },

      // ===== Group policies =====
      // AgenTeam handles access control at Rust layer (group approval UI).
      // Return allowed=true here so plugin-level gating doesn't block groups
      // before they reach the Rust layer for registration/approval.
      groups: {
        resolveGroupPolicy: () => ({ allowed: true, allowlistEnabled: false }),
        resolveRequireMention: () => false,
      },

      // ===== Inbound debounce =====
      debounce: {
        createInboundDebouncer: () => ({
          debounce: (fn: () => unknown) => fn(),
          cancel: () => {},
        }),
        resolveInboundDebounceMs: () => 0,
      },

      // ===== Commands =====
      commands: {
        resolveCommandAuthorizedFromAuthorizers: () => true,
        isControlCommandMessage: () => false,
        shouldComputeCommandAuthorized: () => false,
        shouldHandleTextCommands: () => false,
      },
    },
  };

  return runtime;
}
