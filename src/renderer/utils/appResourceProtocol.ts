/**
 * Resolve app-owned custom-protocol subresource URLs for the current WebView.
 *
 * Tauri 2 serves custom protocols as `http://<scheme>.localhost/...` on
 * Windows, while macOS/Linux continue to use the scheme form. The Rust
 * `attachment_protocol` handler accepts both; renderer code must emit the form
 * the platform WebView can actually load as an <img>/<audio> subresource.
 *
 * New URLs always use `agenteam-resource`. The pre-rename `myagents-resource`
 * and `myagents` schemes stay registered in Rust as permanent aliases, because
 * stored transcripts and Markdown may still reference them.
 */

const APP_RESOURCE_WINDOWS_ORIGIN = 'http://agenteam-resource.localhost';
const APP_RESOURCE_SCHEME_PREFIX = 'agenteam-resource://';
const LEGACY_SCHEME_PREFIXES = ['myagents://', 'myagents-resource://'] as const;
const LEGACY_WINDOWS_ORIGINS = ['http://myagents.localhost', 'http://myagents-resource.localhost'] as const;

export function isWindowsPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Win/i.test(navigator.platform || '') || /Windows/i.test(navigator.userAgent || '');
}

export function resolveAppResourceUrl(pathname: string): string {
  const path = pathname.startsWith('/') ? pathname : `/${pathname}`;
  if (isWindowsPlatform()) {
    return `${APP_RESOURCE_WINDOWS_ORIGIN}${path}`;
  }
  return `${APP_RESOURCE_SCHEME_PREFIX}${path.slice(1)}`;
}

/**
 * Rewrite historical WebView resource authorities (any pre-rename scheme, or
 * a URL built for the other platform) onto the current platform projection.
 * This is not an AppRoute parser and must never be used at an OS deep-link
 * boundary.
 */
export function canonicalizeAppResourceUrl(value: string): string {
  for (const prefix of [...LEGACY_SCHEME_PREFIXES, APP_RESOURCE_SCHEME_PREFIX]) {
    for (const authority of ['attachment/', 'tool-attachment/']) {
      const marker = `${prefix}${authority}`;
      if (value.startsWith(marker)) {
        return resolveAppResourceUrl(`/${value.slice(prefix.length)}`);
      }
    }
  }
  for (const origin of [...LEGACY_WINDOWS_ORIGINS, APP_RESOURCE_WINDOWS_ORIGIN]) {
    for (const authority of ['/attachment/', '/tool-attachment/']) {
      const marker = `${origin}${authority}`;
      if (value.startsWith(marker)) {
        return resolveAppResourceUrl(value.slice(origin.length));
      }
    }
  }
  return value;
}
