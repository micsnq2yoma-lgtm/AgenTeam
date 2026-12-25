/**
 * Security guards for the Literature plugin HTTP endpoints and global Sidecar
 * CORS preflight handling (ISS-042 A3 + CORS PUT defense).
 */

const TRUSTED_LOCAL_HOSTNAMES = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
  '::1',
  'tauri.localhost',
]);

/**
 * Determine whether an HTTP `Origin` header belongs to a trusted local AgenTeam
 * desktop / dev-server origin. Rejects arbitrary external sites, LAN hosts,
 * `null` opaque origins, and subdomain lookalikes (`localhost.evil.com`).
 */
export function isTrustedLocalOrigin(origin: string | null | undefined): boolean {
  if (!origin) return false;
  const trimmed = origin.trim();
  if (!trimmed || trimmed === 'null') return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  const protocol = parsed.protocol.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();

  if (protocol === 'tauri:') {
    return hostname === 'localhost';
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    return false;
  }
  return TRUSTED_LOCAL_HOSTNAMES.has(hostname);
}

/**
 * Build the Sidecar's CORS preflight response for `OPTIONS` requests.
 *
 * Unlike wildcard `Access-Control-Allow-Origin: *`, reflecting ONLY trusted
 * local/Tauri origins prevents arbitrary web pages from issuing cross-origin
 * `PUT`/`POST`/`DELETE` preflights to blind-write local plugin configs.
 */
export function buildCorsPreflightResponse(request: Request): Response {
  const origin = request.headers.get('origin');
  if (!origin) {
    return new Response(null, { status: 204 });
  }
  if (!isTrustedLocalOrigin(origin)) {
    return new Response(JSON.stringify({ success: false, error: 'Cross-origin preflight rejected' }), {
      status: 403,
      headers: {
        'Content-Type': 'application/json',
        Vary: 'Origin',
      },
    });
  }
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': origin,
      Vary: 'Origin',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    },
  });
}

/**
 * Defense-in-depth origin and Fetch-Metadata guard for all
 * `/api/plugins/literature/*` routes.
 *
 * Requests with no `Origin` header (native Tauri IPC, Rust `reqwest`, local
 * skill CLI) are permitted unless `Sec-Fetch-Site` explicitly declares
 * `cross-site`. Browser requests with an untrusted `Origin` are rejected 403.
 */
export function guardLiteratureRequestOrigin(request: Request): Response | null {
  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return new Response(
      JSON.stringify({ success: false, error: 'Cross-site request rejected' }),
      { status: 403, headers: { 'Content-Type': 'application/json' } },
    );
  }
  const origin = request.headers.get('origin');
  if (origin !== null && !isTrustedLocalOrigin(origin)) {
    return new Response(
      JSON.stringify({ success: false, error: 'Untrusted origin rejected' }),
      { status: 403, headers: { 'Content-Type': 'application/json', Vary: 'Origin' } },
    );
  }
  return null;
}

/**
 * Scrub any configured plaintext secrets and URL `api_key`/`token` query values
 * from diagnostic strings before logging or persisting task metadata.
 */
export function scrubSecretsFromText(
  text: string,
  secrets: Iterable<string | undefined | null> = [],
): string {
  let output = text;
  for (const raw of secrets) {
    if (!raw) continue;
    const secret = raw.trim();
    if (secret.length < 4) continue;
    output = output.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      output = output.split(encoded).join('[REDACTED]');
    }
  }
  output = output.replace(
    /([?&](?:api_key|apikey|token|access_token|key)=)([^&\s]+)/gi,
    '$1[REDACTED]',
  );
  return output;
}
