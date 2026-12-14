/**
 * Renderer-side non-loopback network guard for ISS-021 (4A).
 *
 * When egress restriction is in a non-admitted state (checking/suspect/mismatch/unavailable),
 * blocks any public `fetch` or `WebSocket` initiated by the renderer while continuing to
 * allow loopback sidecar RPCs, Tauri internal origins/protocols, and inline `data:`/`blob:` URLs.
 */

const INLINE_ALLOWED_PROTOCOLS = new Set(['data:', 'blob:', 'about:']);

const APP_INTERNAL_PROTOCOLS = new Set([
  'tauri:',
  'asset:',
  'ipc:',
  'agenteam:',
  'agenteam-resource:',
]);

const LOOPBACK_OR_TAURI_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  '[::1]',
  '::1',
  'tauri.localhost',
  'ipc.localhost',
  'asset.localhost',
  'agenteam-resource.localhost',
]);

export class EgressBlockedError extends Error {
  readonly code = 'EGRESS_BLOCKED';
  readonly url: string;

  constructor(url: string) {
    super(`Blocked non-loopback egress request while restricted: ${url}`);
    this.name = 'EgressBlockedError';
    this.url = url;
  }
}

function isAllowedHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase();
  if (LOOPBACK_OR_TAURI_HOSTS.has(host)) return true;
  if (host.endsWith('.tauri.localhost')) return true;
  return false;
}

/**
 * Strictly verify whether a target URL is loopback, Tauri/app-internal, or inline.
 * Fails closed (`false`) for any malformed or unrecognized URL.
 */
export function isLoopbackOrAppInternalUrl(
  input: string | URL,
  baseHref?: string,
): boolean {
  const raw = input instanceof URL ? input.href : String(input ?? '').trim();
  if (!raw) return false;

  const resolvedBase =
    baseHref ??
    (typeof window !== 'undefined' && window.location?.href
      ? window.location.href
      : 'http://tauri.localhost/');

  let parsed: URL;
  try {
    parsed = new URL(raw, resolvedBase);
  } catch {
    return false;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (INLINE_ALLOWED_PROTOCOLS.has(protocol)) return true;
  if (APP_INTERNAL_PROTOCOLS.has(protocol)) return true;

  if (protocol === 'http:' || protocol === 'https:' || protocol === 'ws:' || protocol === 'wss:') {
    return isAllowedHostname(parsed.hostname);
  }

  return false;
}

function isRealRequest(input: unknown): input is Request {
  if (typeof Request !== 'undefined' && input instanceof Request) return true;
  return Object.prototype.toString.call(input) === '[object Request]';
}

function extractFetchUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (isRealRequest(input)) return input.url;
  try {
    return String(input);
  } catch {
    return '';
  }
}

/**
 * Install global `fetch` and `WebSocket` guards driven by `isBlocked()`.
 * Returns a cleanup callback that cleanly restores the exact original references.
 */
export function installEgressNetworkGuard(isBlocked: () => boolean): () => void {
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;

  if (typeof originalFetch === 'function') {
    const guardedFetch: typeof fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      if (isBlocked()) {
        const targetUrl = extractFetchUrl(input);
        if (!isLoopbackOrAppInternalUrl(targetUrl)) {
          return Promise.reject(new EgressBlockedError(targetUrl));
        }
      }
      return originalFetch.call(globalThis, input, init);
    };
    globalThis.fetch = guardedFetch;
  }

  if (typeof originalWebSocket === 'function') {
    class GuardedWebSocket extends originalWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        if (isBlocked()) {
          const targetUrl = url instanceof URL ? url.href : String(url);
          if (!isLoopbackOrAppInternalUrl(targetUrl)) {
            throw new EgressBlockedError(targetUrl);
          }
        }
        super(url, protocols);
      }
    }
    globalThis.WebSocket = GuardedWebSocket as typeof WebSocket;
  }

  let uninstalled = false;
  return () => {
    if (uninstalled) return;
    uninstalled = true;
    if (typeof originalFetch === 'function') {
      globalThis.fetch = originalFetch;
    }
    if (typeof originalWebSocket === 'function') {
      globalThis.WebSocket = originalWebSocket;
    }
  };
}
