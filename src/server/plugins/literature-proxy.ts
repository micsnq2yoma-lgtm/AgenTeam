/**
 * Host-side credentialed official-domain proxy for Literature v2.0
 * (ISS-042 A15 + SSRF allowlist guard):
 *
 * - Hot-updated skills NEVER receive plaintext API keys. They call this Sidecar
 *   proxy with `{ targetUrl, credentialKey? }` and receive only the sanitized
 *   response payload.
 * - Strict official-domain HTTPS allowlist prevents SSRF to localhost, private
 *   IPs, metadata endpoints, or arbitrary third-party hosts.
 * - Credential-to-host binding ensures e.g. `elsevier` key can ONLY be attached
 *   to `api.elsevier.com`, never forwarded across hosts or redirects.
 * - Integrated with `GlobalLiteratureRateLimiter` for cross-session quotas &
 *   30-minute 429 cooldowns.
 */

import { isValidLiteratureContactEmail, type LiteratureConfig } from '../../shared/literatureConfig';
import {
  collectLiteratureSecrets,
  readLiteratureConfigInternal,
} from './literature-config';
import {
  getGlobalLiteratureRateLimiter,
  type GlobalLiteratureRateLimiter,
} from './literature-rate-limiter';
import { scrubSecretsFromText } from './literature-security';

export type LiteratureProxyCredentialKey =
  | 'elsevier'
  | 'wiley'
  | 'springer'
  | 'ncbi'
  | 'openalex'
  | 'unpaywall';

const OFFICIAL_DOMAIN_ALLOWLIST = new Set<string>([
  'api.elsevier.com',
  'api.wiley.com',
  'api.springernature.com',
  'eutils.ncbi.nlm.nih.gov',
  'www.ncbi.nlm.nih.gov',
  'api.openalex.org',
  'api.unpaywall.org',
  'api.crossref.org',
  'www.ebi.ac.uk',
  'europepmc.org',
  'export.arxiv.org',
  'arxiv.org',
  'api.biorxiv.org',
  'api2.openreview.net',
  'dblp.org',
  'api.semanticscholar.org',
]);

const CREDENTIAL_ALLOWED_HOSTS: Record<LiteratureProxyCredentialKey, ReadonlySet<string>> = {
  elsevier: new Set(['api.elsevier.com']),
  wiley: new Set(['api.wiley.com']),
  springer: new Set(['api.springernature.com']),
  ncbi: new Set(['eutils.ncbi.nlm.nih.gov', 'www.ncbi.nlm.nih.gov']),
  openalex: new Set(['api.openalex.org']),
  unpaywall: new Set(['api.unpaywall.org']),
};

const MAX_REDIRECT_HOPS = 3;
const DEFAULT_PROXY_TIMEOUT_MS = 20_000;
const MAX_PROXY_RESPONSE_BYTES = 25 * 1024 * 1024; // 25 MiB cap

export interface LiteratureProxyRequest {
  targetUrl: string;
  method?: 'GET' | 'HEAD';
  accept?: string;
  credentialKey?: LiteratureProxyCredentialKey;
  responseMode?: 'text' | 'base64';
  timeoutMs?: number;
}

export interface LiteratureProxyResult {
  ok: boolean;
  status: number;
  contentType?: string;
  bodyText?: string;
  bodyBase64?: string;
  sizeBytes?: number;
  errorCode?:
    | 'INVALID_URL'
    | 'DOMAIN_NOT_ALLOWED'
    | 'CREDENTIAL_HOST_MISMATCH'
    | 'CREDENTIAL_NOT_CONFIGURED'
    | 'RATE_LIMITED'
    | 'REDIRECT_BLOCKED'
    | 'RESPONSE_TOO_LARGE'
    | 'UPSTREAM_NETWORK_ERROR';
  error?: string;
  resumeAtIso?: string | null;
}

function isIpLiteralOrPrivateHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === 'localhost' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.localhost')
  ) {
    return true;
  }
  // IPv4 literal or IPv6 bracketed literal
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(lower)) return true;
  if (lower.startsWith('[') || lower.includes(':')) return true;
  return false;
}

export function validateOfficialProxyTargetUrl(
  rawUrl: string,
  credentialKey?: LiteratureProxyCredentialKey,
):
  | { valid: true; url: URL; hostname: string }
  | { valid: false; errorCode: 'INVALID_URL' | 'DOMAIN_NOT_ALLOWED' | 'CREDENTIAL_HOST_MISMATCH'; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { valid: false, errorCode: 'INVALID_URL', error: 'Invalid targetUrl' };
  }

  if (parsed.protocol !== 'https:') {
    return {
      valid: false,
      errorCode: 'DOMAIN_NOT_ALLOWED',
      error: 'Only HTTPS official publisher/metadata API URLs are permitted',
    };
  }
  if (parsed.username || parsed.password) {
    return {
      valid: false,
      errorCode: 'INVALID_URL',
      error: 'Embedded URL credentials are not allowed',
    };
  }
  if (parsed.port && parsed.port !== '443') {
    return {
      valid: false,
      errorCode: 'DOMAIN_NOT_ALLOWED',
      error: 'Non-standard ports are not allowed',
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (isIpLiteralOrPrivateHost(hostname) || !OFFICIAL_DOMAIN_ALLOWLIST.has(hostname)) {
    return {
      valid: false,
      errorCode: 'DOMAIN_NOT_ALLOWED',
      error: `Host "${hostname}" is not in the official literature API allowlist`,
    };
  }

  if (credentialKey) {
    const allowedHosts = CREDENTIAL_ALLOWED_HOSTS[credentialKey];
    if (!allowedHosts || !allowedHosts.has(hostname)) {
      return {
        valid: false,
        errorCode: 'CREDENTIAL_HOST_MISMATCH',
        error: `Credential "${credentialKey}" cannot be sent to host "${hostname}"`,
      };
    }
  }

  return { valid: true, url: parsed, hostname };
}

function attachCredential(
  targetUrl: URL,
  headers: Record<string, string>,
  credentialKey: LiteratureProxyCredentialKey | undefined,
  config: LiteratureConfig,
): { ok: true } | { ok: false; error: string } {
  if (!credentialKey) return { ok: true };

  switch (credentialKey) {
    case 'elsevier': {
      const key = config.tdm?.elsevierApiKey?.trim();
      if (!key) return { ok: false, error: 'Elsevier API key is not configured' };
      headers['X-ELS-APIKey'] = key;
      return { ok: true };
    }
    case 'wiley': {
      const token = config.tdm?.wileyTdmToken?.trim();
      if (!token) return { ok: false, error: 'Wiley TDM token is not configured' };
      headers['Wiley-TDM-Client-Token'] = token;
      return { ok: true };
    }
    case 'springer': {
      const key = config.tdm?.springerApiKey?.trim();
      if (!key) return { ok: false, error: 'Springer API key is not configured' };
      targetUrl.searchParams.set('api_key', key);
      return { ok: true };
    }
    case 'ncbi': {
      const key = config.ncbiApiKey?.trim();
      if (!key) return { ok: false, error: 'NCBI API key is not configured' };
      targetUrl.searchParams.set('api_key', key);
      return { ok: true };
    }
    case 'openalex': {
      const key = config.openAlexApiKey?.trim();
      if (!key) return { ok: false, error: 'OpenAlex API key is not configured' };
      targetUrl.searchParams.set('api_key', key);
      return { ok: true };
    }
    case 'unpaywall': {
      if (!isValidLiteratureContactEmail(config.email)) {
        return { ok: false, error: 'Contact email is required for Unpaywall' };
      }
      targetUrl.searchParams.set('email', config.email!.trim());
      return { ok: true };
    }
  }
}

export async function executeLiteratureProxyRequest(
  req: LiteratureProxyRequest,
  options?: {
    userDir?: string;
    config?: LiteratureConfig;
    fetchImpl?: typeof fetch;
    rateLimiter?: GlobalLiteratureRateLimiter;
  },
): Promise<LiteratureProxyResult> {
  const method = req.method === 'HEAD' ? 'HEAD' : 'GET';
  const validation = validateOfficialProxyTargetUrl(req.targetUrl, req.credentialKey);
  if (!validation.valid) {
    return {
      ok: false,
      status: 403,
      errorCode: validation.errorCode,
      error: validation.error,
    };
  }

  const config = options?.config ?? readLiteratureConfigInternal(options?.userDir).config;
  const secrets = collectLiteratureSecrets(config);
  const rateLimiter = options?.rateLimiter ?? getGlobalLiteratureRateLimiter();
  const fetchImpl = options?.fetchImpl ?? fetch;

  const slot = rateLimiter.acquireSlot(validation.hostname);
  if (!slot.allowed) {
    return {
      ok: false,
      status: 429,
      errorCode: 'RATE_LIMITED',
      error: `Publisher "${slot.publisher}" rate limit active`,
      resumeAtIso: slot.resumeAtIso,
    };
  }

  const effectiveUrl = new URL(validation.url.toString());
  const baseHeaders: Record<string, string> = {
    'User-Agent': isValidLiteratureContactEmail(config.email)
      ? `AgenTeam-Literature/2.0 (mailto:${config.email!.trim()})`
      : 'AgenTeam-Literature/2.0',
    ...(req.accept ? { Accept: req.accept } : {}),
  };

  const authResult = attachCredential(effectiveUrl, baseHeaders, req.credentialKey, config);
  if (!authResult.ok) {
    return {
      ok: false,
      status: 400,
      errorCode: 'CREDENTIAL_NOT_CONFIGURED',
      error: authResult.error,
    };
  }

  const timeoutMs = Math.min(Math.max(req.timeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS, 1_000), 60_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let currentUrl = effectiveUrl;
    let currentHeaders = { ...baseHeaders };

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      const resp = await fetchImpl(currentUrl.toString(), {
        method,
        headers: currentHeaders,
        redirect: 'manual',
        signal: controller.signal,
      });

      if (resp.status >= 300 && resp.status < 400) {
        const location = resp.headers.get('location');
        if (!location || hop === MAX_REDIRECT_HOPS) {
          return {
            ok: false,
            status: 502,
            errorCode: 'REDIRECT_BLOCKED',
            error: 'Upstream redirect limit reached or missing Location header',
          };
        }
        const nextResolved = new URL(location, currentUrl).toString();
        const nextValidation = validateOfficialProxyTargetUrl(nextResolved);
        if (!nextValidation.valid) {
          return {
            ok: false,
            status: 403,
            errorCode: 'REDIRECT_BLOCKED',
            error: `Redirect to disallowed host blocked: ${nextValidation.error}`,
          };
        }
        // Never carry credentials across host boundaries on redirect!
        if (nextValidation.hostname !== currentUrl.hostname.toLowerCase()) {
          currentHeaders = {
            'User-Agent': baseHeaders['User-Agent'],
            ...(req.accept ? { Accept: req.accept } : {}),
          };
          nextValidation.url.searchParams.delete('api_key');
        }
        currentUrl = nextValidation.url;
        continue;
      }

      if (resp.status === 429) {
        const retryAfterRaw = resp.headers.get('retry-after');
        const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : undefined;
        const cooldown = rateLimiter.recordRateLimitHit(currentUrl.hostname, {
          retryAfterSeconds: Number.isFinite(retryAfterSec) ? retryAfterSec : undefined,
        });
        return {
          ok: false,
          status: 429,
          errorCode: 'RATE_LIMITED',
          error: `Upstream returned HTTP 429; paused "${cooldown.publisher}" until ${cooldown.resumeAtIso}`,
          resumeAtIso: cooldown.resumeAtIso,
        };
      }

      const contentType = resp.headers.get('content-type') ?? undefined;
      if (method === 'HEAD') {
        return {
          ok: resp.status >= 200 && resp.status < 300,
          status: resp.status,
          contentType,
          sizeBytes: 0,
        };
      }

      const arrBuf = await resp.arrayBuffer();
      if (arrBuf.byteLength > MAX_PROXY_RESPONSE_BYTES) {
        return {
          ok: false,
          status: 413,
          errorCode: 'RESPONSE_TOO_LARGE',
          error: `Response exceeds ${MAX_PROXY_RESPONSE_BYTES} byte limit`,
        };
      }

      const buf = Buffer.from(arrBuf);
      const isOk = resp.status >= 200 && resp.status < 300;
      if (req.responseMode === 'base64') {
        return {
          ok: isOk,
          status: resp.status,
          contentType,
          bodyBase64: buf.toString('base64'),
          sizeBytes: buf.byteLength,
        };
      }
      const rawText = buf.toString('utf8');
      return {
        ok: isOk,
        status: resp.status,
        contentType,
        bodyText: scrubSecretsFromText(rawText, secrets),
        sizeBytes: buf.byteLength,
      };
    }

    return {
      ok: false,
      status: 502,
      errorCode: 'REDIRECT_BLOCKED',
      error: 'Too many redirects',
    };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      status: 502,
      errorCode: 'UPSTREAM_NETWORK_ERROR',
      error: scrubSecretsFromText(rawMsg, secrets),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function getAllowedLiteratureProxyDomains(): string[] {
  return [...OFFICIAL_DOMAIN_ALLOWLIST].sort();
}
