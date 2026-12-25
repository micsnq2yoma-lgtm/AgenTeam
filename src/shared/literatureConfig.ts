/**
 * Shared contract for the `literature` (学术文献) plugin configuration
 * persisted at `~/.agenteam/plugins/literature/config.json`.
 */

export const OFFICIAL_LITERATURE_PLUGIN_ID = 'literature';

export type LiteratureDiscipline = 'all' | 'medicine' | 'cs' | 'general';

export type LiteratureChannelGroupId =
  | 'general'
  | 'medicine'
  | 'cs'
  | 'institution_tdm';

export interface LiteratureInstitutionConfig {
  schoolName?: string;
  libraryUrl?: string;
  ezproxyPrefix?: string;
  openUrlResolver?: string;
}

export interface LiteratureTdmConfig {
  elsevierApiKey?: string;
  wileyTdmToken?: string;
  springerApiKey?: string;
}

export interface LiteratureConfig {
  email?: string;
  defaultDiscipline?: LiteratureDiscipline;
  ncbiApiKey?: string;
  openAlexApiKey?: string;
  institution?: LiteratureInstitutionConfig;
  tdm?: LiteratureTdmConfig;
}

export interface LiteratureConfigUpdatePayload extends LiteratureConfig {
  clearSecrets?: LiteratureSecretFieldName[];
  clearInstitutionSession?: boolean;
}

/**
 * Redacted secret summary returned over HTTP GET/PUT responses so plaintext
 * API keys never leave the host process.
 */
export interface LiteratureSecretSummary {
  configured: boolean;
  last4?: string;
}

export interface LiteratureRedactedSecrets {
  ncbiApiKey: LiteratureSecretSummary;
  openAlexApiKey: LiteratureSecretSummary;
  elsevierApiKey: LiteratureSecretSummary;
  wileyTdmToken: LiteratureSecretSummary;
  springerApiKey: LiteratureSecretSummary;
}

export type LiteratureSecretFieldName = keyof LiteratureRedactedSecrets;

export interface LiteratureChannelSpec {
  id: string;
  name: string;
  group: LiteratureChannelGroupId;
  requiresConfig?: boolean;
}

export interface LiteratureChannelGroupSpec {
  id: LiteratureChannelGroupId;
  channels: readonly LiteratureChannelSpec[];
}

export type LiteratureChannelErrorKind =
  | 'invalid_key'
  | 'unreachable'
  | 'rate_limited'
  | 'unconfigured';

export interface LiteratureChannelStatus {
  id: string;
  name: string;
  group: LiteratureChannelGroupId;
  ok: boolean;
  configured: boolean;
  latencyMs?: number;
  statusCode?: number;
  errorKind?: LiteratureChannelErrorKind;
  errorMessage?: string;
}

export interface LiteratureConfigResponse {
  success: boolean;
  config: LiteratureConfig;
  secrets?: LiteratureRedactedSecrets;
  configPath: string;
  browserSessionReady: boolean;
  error?: string;
}

export interface LiteratureConnectivityResponse {
  success: boolean;
  channels: LiteratureChannelStatus[];
  checkedAt: string;
  error?: string;
}

export const LITERATURE_DISCIPLINES: readonly LiteratureDiscipline[] = [
  'all',
  'medicine',
  'cs',
  'general',
] as const;

export const LITERATURE_CHANNEL_GROUPS: readonly LiteratureChannelGroupSpec[] = [
  {
    id: 'general',
    channels: [
      { id: 'openalex', name: 'OpenAlex', group: 'general' },
      { id: 'crossref', name: 'Crossref', group: 'general' },
      { id: 'unpaywall', name: 'Unpaywall', group: 'general' },
      { id: 'semantic-scholar', name: 'Semantic Scholar', group: 'general' },
    ],
  },
  {
    id: 'medicine',
    channels: [
      { id: 'pubmed', name: 'PubMed', group: 'medicine' },
      { id: 'europe-pmc', name: 'Europe PMC', group: 'medicine' },
      { id: 'biorxiv-medrxiv', name: 'bioRxiv·medRxiv', group: 'medicine' },
    ],
  },
  {
    id: 'cs',
    channels: [
      { id: 'arxiv', name: 'arXiv', group: 'cs' },
      { id: 'openreview', name: 'OpenReview', group: 'cs' },
      { id: 'dblp', name: 'DBLP', group: 'cs' },
    ],
  },
  {
    id: 'institution_tdm',
    channels: [
      { id: 'institution-proxy', name: '机构代理', group: 'institution_tdm', requiresConfig: true },
      { id: 'elsevier', name: 'Elsevier', group: 'institution_tdm', requiresConfig: true },
      { id: 'wiley', name: 'Wiley', group: 'institution_tdm', requiresConfig: true },
      { id: 'springer', name: 'Springer', group: 'institution_tdm', requiresConfig: true },
    ],
  },
] as const;

export const LITERATURE_CHANNELS: readonly LiteratureChannelSpec[] =
  LITERATURE_CHANNEL_GROUPS.flatMap((group) => group.channels);

export const DEFAULT_LITERATURE_CONFIG: LiteratureConfig = {
  defaultDiscipline: 'all',
};

const PLACEHOLDER_EMAILS = new Set([
  'user@agenteam.local',
  'test@example.com',
  'example@example.com',
  'user@example.com',
  'foo@bar.com',
  'none@example.com',
]);

function cleanOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isValidLiteratureContactEmail(email: string | undefined | null): boolean {
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  if (!normalized || PLACEHOLDER_EMAILS.has(normalized)) return false;
  if (normalized.endsWith('.local') || normalized.endsWith('.invalid')) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalized);
}

export function isLiteratureDiscipline(value: unknown): value is LiteratureDiscipline {
  return (
    value === 'all' ||
    value === 'medicine' ||
    value === 'cs' ||
    value === 'general'
  );
}

export function isLiteraturePluginId(pluginId: string | undefined | null): boolean {
  if (!pluginId) return false;
  const normalized = pluginId.trim().toLowerCase();
  return (
    normalized === OFFICIAL_LITERATURE_PLUGIN_ID ||
    normalized === `plugin:${OFFICIAL_LITERATURE_PLUGIN_ID}` ||
    normalized === `skill:${OFFICIAL_LITERATURE_PLUGIN_ID}`
  );
}

export function normalizeLiteratureConfig(raw: unknown): LiteratureConfig {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawInst =
    input.institution && typeof input.institution === 'object'
      ? (input.institution as Record<string, unknown>)
      : {};
  const rawTdm =
    input.tdm && typeof input.tdm === 'object'
      ? (input.tdm as Record<string, unknown>)
      : {};

  const email = cleanOptionalString(input.email);
  const defaultDiscipline = isLiteratureDiscipline(input.defaultDiscipline)
    ? input.defaultDiscipline
    : 'all';
  const ncbiApiKey = cleanOptionalString(input.ncbiApiKey);
  const openAlexApiKey = cleanOptionalString(input.openAlexApiKey);

  const schoolName = cleanOptionalString(rawInst.schoolName);
  const libraryUrl = cleanOptionalString(rawInst.libraryUrl);
  const ezproxyPrefix = cleanOptionalString(rawInst.ezproxyPrefix);
  const openUrlResolver = cleanOptionalString(rawInst.openUrlResolver);
  const institution: LiteratureInstitutionConfig | undefined =
    schoolName || libraryUrl || ezproxyPrefix || openUrlResolver
      ? {
          ...(schoolName ? { schoolName } : {}),
          ...(libraryUrl ? { libraryUrl } : {}),
          ...(ezproxyPrefix ? { ezproxyPrefix } : {}),
          ...(openUrlResolver ? { openUrlResolver } : {}),
        }
      : undefined;

  const elsevierApiKey = cleanOptionalString(rawTdm.elsevierApiKey);
  const wileyTdmToken = cleanOptionalString(rawTdm.wileyTdmToken);
  const springerApiKey = cleanOptionalString(rawTdm.springerApiKey);
  const tdm: LiteratureTdmConfig | undefined =
    elsevierApiKey || wileyTdmToken || springerApiKey
      ? {
          ...(elsevierApiKey ? { elsevierApiKey } : {}),
          ...(wileyTdmToken ? { wileyTdmToken } : {}),
          ...(springerApiKey ? { springerApiKey } : {}),
        }
      : undefined;

  return {
    ...(email ? { email } : {}),
    defaultDiscipline,
    ...(ncbiApiKey ? { ncbiApiKey } : {}),
    ...(openAlexApiKey ? { openAlexApiKey } : {}),
    ...(institution ? { institution } : {}),
    ...(tdm ? { tdm } : {}),
  };
}

export function summarizeLiteratureSecret(secret: string | undefined): LiteratureSecretSummary {
  const cleaned = cleanOptionalString(secret);
  if (!cleaned) {
    return { configured: false };
  }
  return {
    configured: true,
    last4: cleaned.length > 4 ? cleaned.slice(-4) : '****',
  };
}

export function extractLiteratureSecretSummaries(
  config: LiteratureConfig,
): LiteratureRedactedSecrets {
  return {
    ncbiApiKey: summarizeLiteratureSecret(config.ncbiApiKey),
    openAlexApiKey: summarizeLiteratureSecret(config.openAlexApiKey),
    elsevierApiKey: summarizeLiteratureSecret(config.tdm?.elsevierApiKey),
    wileyTdmToken: summarizeLiteratureSecret(config.tdm?.wileyTdmToken),
    springerApiKey: summarizeLiteratureSecret(config.tdm?.springerApiKey),
  };
}

/**
 * Strip all plaintext API keys / tokens from `config` for safe transport over
 * HTTP responses, logs, and task snapshots, while exposing `{ configured, last4 }`
 * summaries via `secrets`.
 */
export function redactLiteratureConfigForTransport(config: LiteratureConfig): {
  config: LiteratureConfig;
  secrets: LiteratureRedactedSecrets;
} {
  const normalized = normalizeLiteratureConfig(config);
  const secrets = extractLiteratureSecretSummaries(normalized);
  const safeConfig: LiteratureConfig = {
    ...(normalized.email ? { email: normalized.email } : {}),
    defaultDiscipline: normalized.defaultDiscipline ?? 'all',
    ...(normalized.institution ? { institution: { ...normalized.institution } } : {}),
  };
  return { config: safeConfig, secrets };
}

export function hasLiteratureInstitutionAccess(config: LiteratureConfig): boolean {
  return Boolean(
    config.institution?.ezproxyPrefix || config.institution?.openUrlResolver,
  );
}

export interface RecognizedLibraryDomain {
  domain: string;
  ezproxyPrefix?: string;
}

/**
 * Parse a single user-pasted university library article URL (e.g.
 * `https://www-nature-com.ezproxy.lib.pku.edu.cn/articles/...` or
 * `https://ezproxy.fudan.edu.cn/login?url=...`) and recognize its
 * EZProxy/library domain plus normalized login prefix.
 */
export function recognizeLiteratureLibraryDomain(
  rawUrl: string | undefined | null,
): RecognizedLibraryDomain | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https?:/i.test(trimmed)) {
    return null;
  }
  const candidate = hasScheme ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || !host.includes('.')) return null;

  const ezproxyIdx = host.indexOf('.ezproxy.');
  if (ezproxyIdx > 0) {
    const domain = host.slice(ezproxyIdx + 1);
    return {
      domain,
      ezproxyPrefix: `https://${domain}/login?url=`,
    };
  }
  if (host.startsWith('ezproxy.') || host.includes('proxy')) {
    const existingLogin =
      parsed.pathname.includes('/login') && parsed.search.includes('url=')
        ? `${parsed.origin}${parsed.pathname}?url=`
        : `https://${host}/login?url=`;
    return {
      domain: host,
      ezproxyPrefix: existingLogin,
    };
  }
  return {
    domain: host,
    ezproxyPrefix: candidate,
  };
}
