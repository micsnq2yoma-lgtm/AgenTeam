import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_LITERATURE_CONFIG,
  LITERATURE_CHANNELS,
  isValidLiteratureContactEmail,
  normalizeLiteratureConfig,
  redactLiteratureConfigForTransport,
  type LiteratureChannelErrorKind,
  type LiteratureChannelSpec,
  type LiteratureChannelStatus,
  type LiteratureConfig,
  type LiteratureRedactedSecrets,
  type LiteratureSecretFieldName,
} from '../../shared/literatureConfig';
import { getAgenTeamUserDir } from '../utils/project-user-config-sync';
import { scrubSecretsFromText } from './literature-security';

const PROBE_TIMEOUT_MS = 5000;

export function getLiteratureConfigPath(userDir = getAgenTeamUserDir()): string {
  return join(userDir, 'plugins', 'literature', 'config.json');
}

/**
 * Check whether an institutional browser profile directory contains actual
 * session artifacts (cookies/storage/profile entries) rather than merely
 * existing as an empty folder (Advisory A2).
 */
export function isInstitutionBrowserSessionReady(userDir = getAgenTeamUserDir()): boolean {
  const browserProfileCandidates = [
    join(userDir, 'plugins', 'literature', 'browser-profile'),
    join(userDir, 'browser-profile'),
  ];
  for (const dir of browserProfileCandidates) {
    if (!existsSync(dir)) continue;
    try {
      const entries = readdirSync(dir);
      if (entries.length > 0) return true;
    } catch {
      // Ignore unreadable candidates.
    }
  }
  return false;
}

/**
 * Internal host-only reader returning full config including stored secrets.
 * MUST NOT be returned directly over HTTP GET endpoints or passed to hot-updated
 * skill processes.
 */
export function readLiteratureConfigInternal(userDir = getAgenTeamUserDir()): {
  config: LiteratureConfig;
  configPath: string;
  browserSessionReady: boolean;
} {
  const configPath = getLiteratureConfigPath(userDir);
  let config: LiteratureConfig = { ...DEFAULT_LITERATURE_CONFIG };
  if (existsSync(configPath)) {
    try {
      const raw = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
      config = normalizeLiteratureConfig(raw);
    } catch {
      config = { ...DEFAULT_LITERATURE_CONFIG };
    }
  }
  return {
    config,
    configPath,
    browserSessionReady: isInstitutionBrowserSessionReady(userDir),
  };
}

/**
 * Transport-safe reader for HTTP GET responses (Advisory A3): strips all
 * plaintext API keys/tokens and returns `{ configured, last4 }` summaries.
 */
export function readLiteratureConfig(userDir = getAgenTeamUserDir()): {
  config: LiteratureConfig;
  secrets: LiteratureRedactedSecrets;
  configPath: string;
  browserSessionReady: boolean;
} {
  const internal = readLiteratureConfigInternal(userDir);
  const redacted = redactLiteratureConfigForTransport(internal.config);
  return {
    config: redacted.config,
    secrets: redacted.secrets,
    configPath: internal.configPath,
    browserSessionReady: internal.browserSessionReady,
  };
}

export interface WriteLiteratureConfigOptions {
  /**
   * When true (HTTP PUT default), omitting a secret key from the payload
   * preserves the existing stored secret while explicit `""` / `null` or
   * listing it in `clearSecrets` removes it.
   */
  preserveOmittedSecrets?: boolean;
}

function mergeSecretsOnWrite(
  rawInput: unknown,
  existing: LiteratureConfig,
  preserveOmittedSecrets: boolean,
): LiteratureConfig {
  const normalized = normalizeLiteratureConfig(rawInput);
  if (!preserveOmittedSecrets) return normalized;

  const inputObj =
    rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {};
  const rawTdm =
    inputObj.tdm && typeof inputObj.tdm === 'object'
      ? (inputObj.tdm as Record<string, unknown>)
      : undefined;
  const clearSet = new Set<LiteratureSecretFieldName>(
    Array.isArray(inputObj.clearSecrets)
      ? inputObj.clearSecrets.filter((x): x is LiteratureSecretFieldName => typeof x === 'string')
      : [],
  );

  const resolveField = (
    field: LiteratureSecretFieldName,
    hasOwn: boolean,
    incoming: string | undefined,
    prev: string | undefined,
  ): string | undefined => {
    if (clearSet.has(field)) return undefined;
    if (hasOwn) return incoming; // explicit '' or null normalized to undefined -> cleared; non-empty -> updated
    return prev;
  };

  const ncbiApiKey = resolveField(
    'ncbiApiKey',
    Object.prototype.hasOwnProperty.call(inputObj, 'ncbiApiKey'),
    normalized.ncbiApiKey,
    existing.ncbiApiKey,
  );
  const openAlexApiKey = resolveField(
    'openAlexApiKey',
    Object.prototype.hasOwnProperty.call(inputObj, 'openAlexApiKey'),
    normalized.openAlexApiKey,
    existing.openAlexApiKey,
  );
  const elsevierApiKey = resolveField(
    'elsevierApiKey',
    Boolean(rawTdm && Object.prototype.hasOwnProperty.call(rawTdm, 'elsevierApiKey')),
    normalized.tdm?.elsevierApiKey,
    existing.tdm?.elsevierApiKey,
  );
  const wileyTdmToken = resolveField(
    'wileyTdmToken',
    Boolean(rawTdm && Object.prototype.hasOwnProperty.call(rawTdm, 'wileyTdmToken')),
    normalized.tdm?.wileyTdmToken,
    existing.tdm?.wileyTdmToken,
  );
  const springerApiKey = resolveField(
    'springerApiKey',
    Boolean(rawTdm && Object.prototype.hasOwnProperty.call(rawTdm, 'springerApiKey')),
    normalized.tdm?.springerApiKey,
    existing.tdm?.springerApiKey,
  );

  const tdm =
    elsevierApiKey || wileyTdmToken || springerApiKey
      ? {
          ...(elsevierApiKey ? { elsevierApiKey } : {}),
          ...(wileyTdmToken ? { wileyTdmToken } : {}),
          ...(springerApiKey ? { springerApiKey } : {}),
        }
      : undefined;

  return {
    ...(normalized.email ? { email: normalized.email } : {}),
    defaultDiscipline: normalized.defaultDiscipline ?? 'all',
    ...(ncbiApiKey ? { ncbiApiKey } : {}),
    ...(openAlexApiKey ? { openAlexApiKey } : {}),
    ...(normalized.institution ? { institution: normalized.institution } : {}),
    ...(tdm ? { tdm } : {}),
  };
}

/**
 * Persist literature config atomically with owner-only permissions (`0o600`),
 * returning the redacted transport-safe view (Advisory A3).
 */
export function writeLiteratureConfig(
  input: unknown,
  userDir = getAgenTeamUserDir(),
  options?: WriteLiteratureConfigOptions,
): {
  config: LiteratureConfig;
  secrets: LiteratureRedactedSecrets;
  configPath: string;
  browserSessionReady: boolean;
} {
  const existing = readLiteratureConfigInternal(userDir).config;
  const preserveOmittedSecrets = options?.preserveOmittedSecrets ?? true;
  const merged = mergeSecretsOnWrite(input, existing, preserveOmittedSecrets);
  const configPath = getLiteratureConfigPath(userDir);
  mkdirSync(dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(merged, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Best-effort on platforms with limited POSIX mode bits.
  }
  renameSync(tmpPath, configPath);
  try {
    chmodSync(configPath, 0o600);
  } catch {
    // Best-effort on platforms with limited POSIX mode bits.
  }

  const redacted = redactLiteratureConfigForTransport(merged);
  const inputObj =
    input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  if (inputObj.clearInstitutionSession === true) {
    const profileDir = join(userDir, 'plugins', 'literature', 'browser-profile');
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of local institutional browser session folder.
    }
  }
  return {
    config: redacted.config,
    secrets: redacted.secrets,
    configPath,
    browserSessionReady: isInstitutionBrowserSessionReady(userDir),
  };
}

/**
 * Collect all configured plaintext secrets for log/error scrubbing.
 */
export function collectLiteratureSecrets(config: LiteratureConfig): string[] {
  return [
    config.ncbiApiKey,
    config.openAlexApiKey,
    config.tdm?.elsevierApiKey,
    config.tdm?.wileyTdmToken,
    config.tdm?.springerApiKey,
  ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

const OPEN_CHANNEL_ENDPOINTS: Record<string, string> = {
  // A14: OpenAlex single-DOI lookup is free and does not consume shared-IP search quota.
  openalex: 'https://api.openalex.org/works/https://doi.org/10.1038/nature12373',
  crossref: 'https://api.crossref.org/works?rows=1',
  unpaywall: 'https://api.unpaywall.org/v2/10.1038/nature12373',
  'semantic-scholar': 'https://api.semanticscholar.org/graph/v1/paper/search?query=ai&limit=1',
  pubmed: 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/einfo.fcgi?retmode=json',
  'europe-pmc': 'https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=test&pageSize=1&format=json',
  'biorxiv-medrxiv': 'https://api.biorxiv.org/details/biorxiv/2024-01-01/2024-01-01/0',
  arxiv: 'https://export.arxiv.org/api/query?search_query=all:electron&max_results=1',
  openreview: 'https://api2.openreview.net/notes?limit=1',
  dblp: 'https://dblp.org/search/publ/api?q=test&h=1&format=json',
};

function isSafeHttpsUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

interface ProbeOutcome {
  ok: boolean;
  latencyMs: number;
  statusCode?: number;
  errorKind?: LiteratureChannelErrorKind;
  errorMessage?: string;
}

function classifyHttpProbeStatus(
  status: number,
  options?: { allowRedirect?: boolean },
): Pick<ProbeOutcome, 'ok' | 'errorKind' | 'errorMessage'> {
  if (status >= 200 && status < 300) {
    return { ok: true };
  }
  if (options?.allowRedirect && status >= 300 && status < 400) {
    return { ok: true };
  }
  if (status === 401 || status === 403) {
    return {
      ok: false,
      errorKind: 'invalid_key',
      errorMessage: `认证失败（HTTP ${status}），请检查密钥或权限`,
    };
  }
  if (status === 429) {
    return {
      ok: false,
      errorKind: 'rate_limited',
      errorMessage: '请求过于频繁（HTTP 429），请稍后重试',
    };
  }
  return {
    ok: false,
    errorKind: 'unreachable',
    errorMessage: `服务不可达（HTTP ${status}）`,
  };
}

/**
 * Strictly validate upstream HTTP status (Advisory A4):
 * Only 2xx (and 3xx for institutional proxy portals) counts as `ok: true`.
 * If `HEAD` returns 405 Method Not Allowed, falls back once to `GET`.
 * 401 / 403 / 404 are truthfully reported as `invalid_key` or `unreachable`.
 */
async function probeUrl(
  url: string,
  fetchImpl: typeof fetch,
  options?: {
    headers?: Record<string, string>;
    method?: 'HEAD' | 'GET';
    allowRedirect?: boolean;
    secretsToScrub?: string[];
  },
): Promise<ProbeOutcome> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const method = options?.method ?? 'HEAD';
    let resp = await fetchImpl(url, {
      method,
      headers: options?.headers,
      signal: controller.signal,
    });
    if (method === 'HEAD' && resp.status === 405) {
      resp = await fetchImpl(url, {
        method: 'GET',
        headers: options?.headers,
        signal: controller.signal,
      });
    }
    const latencyMs = Math.max(1, Date.now() - started);
    const verdict = classifyHttpProbeStatus(resp.status, {
      allowRedirect: options?.allowRedirect,
    });
    return {
      ...verdict,
      latencyMs,
      statusCode: resp.status,
    };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      latencyMs: Math.max(1, Date.now() - started),
      errorKind: 'unreachable',
      errorMessage: scrubSecretsFromText(rawMsg, options?.secretsToScrub ?? []),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function probeChannel(
  spec: LiteratureChannelSpec,
  config: LiteratureConfig,
  fetchImpl: typeof fetch,
  secretsToScrub: string[],
): Promise<LiteratureChannelStatus> {
  if (spec.id === 'institution-proxy') {
    const targetUrl = config.institution?.ezproxyPrefix || config.institution?.openUrlResolver;
    if (!isSafeHttpsUrl(targetUrl)) {
      return {
        id: spec.id,
        name: spec.name,
        group: spec.group,
        ok: false,
        configured: false,
        errorKind: 'unconfigured',
      };
    }
    const result = await probeUrl(targetUrl!, fetchImpl, {
      allowRedirect: true,
      secretsToScrub,
    });
    return {
      id: spec.id,
      name: spec.name,
      group: spec.group,
      configured: true,
      ...result,
    };
  }

  if (spec.id === 'elsevier') {
    const key = config.tdm?.elsevierApiKey;
    if (!key) {
      return {
        id: spec.id,
        name: spec.name,
        group: spec.group,
        ok: false,
        configured: false,
        errorKind: 'unconfigured',
      };
    }
    const result = await probeUrl(
      'https://api.elsevier.com/content/search/sciencedirect?query=test&count=1',
      fetchImpl,
      {
        method: 'GET',
        headers: {
          'X-ELS-APIKey': key,
          Accept: 'application/json',
        },
        secretsToScrub,
      },
    );
    return { id: spec.id, name: spec.name, group: spec.group, configured: true, ...result };
  }

  if (spec.id === 'wiley') {
    const token = config.tdm?.wileyTdmToken;
    if (!token) {
      return {
        id: spec.id,
        name: spec.name,
        group: spec.group,
        ok: false,
        configured: false,
        errorKind: 'unconfigured',
      };
    }
    const result = await probeUrl(
      'https://api.wiley.com/onlinelibrary/tdm/v1/articles',
      fetchImpl,
      {
        headers: { 'Wiley-TDM-Client-Token': token },
        secretsToScrub,
      },
    );
    return { id: spec.id, name: spec.name, group: spec.group, configured: true, ...result };
  }

  if (spec.id === 'springer') {
    const key = config.tdm?.springerApiKey;
    if (!key) {
      return {
        id: spec.id,
        name: spec.name,
        group: spec.group,
        ok: false,
        configured: false,
        errorKind: 'unconfigured',
      };
    }
    const result = await probeUrl(
      `https://api.springernature.com/meta/v2/json?q=test&p=1&api_key=${encodeURIComponent(key)}`,
      fetchImpl,
      { method: 'GET', secretsToScrub },
    );
    return { id: spec.id, name: spec.name, group: spec.group, configured: true, ...result };
  }

  // A11: Never fabricate `user@agenteam.local` for Unpaywall. Only probe when
  // the user explicitly provided a real contact email.
  if (spec.id === 'unpaywall') {
    if (!isValidLiteratureContactEmail(config.email)) {
      return {
        id: spec.id,
        name: spec.name,
        group: spec.group,
        ok: false,
        configured: false,
        errorKind: 'unconfigured',
      };
    }
    const endpoint = `${OPEN_CHANNEL_ENDPOINTS.unpaywall}?email=${encodeURIComponent(config.email!)}`;
    const result = await probeUrl(endpoint, fetchImpl, {
      method: 'GET',
      headers: { 'User-Agent': `AgenTeam-Literature/2.0 (mailto:${config.email})` },
      secretsToScrub,
    });
    return { id: spec.id, name: spec.name, group: spec.group, configured: true, ...result };
  }

  let endpoint = OPEN_CHANNEL_ENDPOINTS[spec.id];
  if (spec.id === 'pubmed' && config.ncbiApiKey) {
    endpoint = `${endpoint}&api_key=${encodeURIComponent(config.ncbiApiKey)}`;
  } else if (spec.id === 'openalex' && config.openAlexApiKey) {
    endpoint = `${endpoint}?api_key=${encodeURIComponent(config.openAlexApiKey)}`;
  }

  if (!endpoint) {
    return {
      id: spec.id,
      name: spec.name,
      group: spec.group,
      ok: false,
      configured: false,
      errorKind: 'unconfigured',
    };
  }
  const hasRealEmail = isValidLiteratureContactEmail(config.email);
  const headers: Record<string, string> = hasRealEmail
    ? { 'User-Agent': `AgenTeam-Literature/2.0 (mailto:${config.email})` }
    : { 'User-Agent': 'AgenTeam-Literature/2.0' };
  const result = await probeUrl(endpoint, fetchImpl, {
    headers,
    secretsToScrub,
  });
  return {
    id: spec.id,
    name: spec.name,
    group: spec.group,
    configured: true,
    ...result,
  };
}

export async function testLiteratureConnectivity(
  configOverride?: unknown,
  options?: { userDir?: string; fetchImpl?: typeof fetch; mergeStoredSecrets?: boolean },
): Promise<{
  channels: LiteratureChannelStatus[];
  checkedAt: string;
}> {
  const userDir = options?.userDir ?? getAgenTeamUserDir();
  const fetchImpl = options?.fetchImpl ?? fetch;
  let config: LiteratureConfig;
  if (configOverride !== undefined) {
    config = options?.mergeStoredSecrets
      ? mergeSecretsOnWrite(configOverride, readLiteratureConfigInternal(userDir).config, true)
      : normalizeLiteratureConfig(configOverride);
  } else {
    config = readLiteratureConfigInternal(userDir).config;
  }
  const secretsToScrub = collectLiteratureSecrets(config);
  const channels = await Promise.all(
    LITERATURE_CHANNELS.map((spec) => probeChannel(spec, config, fetchImpl, secretsToScrub)),
  );
  return {
    channels,
    checkedAt: new Date().toISOString(),
  };
}
