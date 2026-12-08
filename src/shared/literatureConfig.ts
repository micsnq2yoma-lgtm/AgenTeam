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
  institution?: LiteratureInstitutionConfig;
  tdm?: LiteratureTdmConfig;
}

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

export interface LiteratureChannelStatus {
  id: string;
  name: string;
  group: LiteratureChannelGroupId;
  ok: boolean;
  configured: boolean;
  latencyMs?: number;
}

export interface LiteratureConfigResponse {
  success: boolean;
  config: LiteratureConfig;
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

function cleanOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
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

  const ezproxyPrefix = cleanOptionalString(rawInst.ezproxyPrefix);
  const openUrlResolver = cleanOptionalString(rawInst.openUrlResolver);
  const institution: LiteratureInstitutionConfig | undefined =
    ezproxyPrefix || openUrlResolver
      ? {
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
    ...(institution ? { institution } : {}),
    ...(tdm ? { tdm } : {}),
  };
}

export function hasLiteratureInstitutionAccess(config: LiteratureConfig): boolean {
  return Boolean(
    config.institution?.ezproxyPrefix || config.institution?.openUrlResolver,
  );
}
