import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  DEFAULT_LITERATURE_CONFIG,
  LITERATURE_CHANNELS,
  normalizeLiteratureConfig,
  type LiteratureChannelSpec,
  type LiteratureChannelStatus,
  type LiteratureConfig,
} from '../../shared/literatureConfig';
import { getAgenTeamUserDir } from '../utils/project-user-config-sync';

const PROBE_TIMEOUT_MS = 5000;

export function getLiteratureConfigPath(userDir = getAgenTeamUserDir()): string {
  return join(userDir, 'plugins', 'literature', 'config.json');
}

export function isInstitutionBrowserSessionReady(userDir = getAgenTeamUserDir()): boolean {
  const browserProfileCandidates = [
    join(userDir, 'browser-profile'),
    join(userDir, 'plugins', 'literature', 'browser-profile'),
  ];
  return browserProfileCandidates.some((dir) => existsSync(dir));
}

export function readLiteratureConfig(userDir = getAgenTeamUserDir()): {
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

export function writeLiteratureConfig(
  input: unknown,
  userDir = getAgenTeamUserDir(),
): {
  config: LiteratureConfig;
  configPath: string;
  browserSessionReady: boolean;
} {
  const config = normalizeLiteratureConfig(input);
  const configPath = getLiteratureConfigPath(userDir);
  mkdirSync(dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, configPath);
  return {
    config,
    configPath,
    browserSessionReady: isInstitutionBrowserSessionReady(userDir),
  };
}

const OPEN_CHANNEL_ENDPOINTS: Record<string, string> = {
  openalex: 'https://api.openalex.org/works?per-page=1',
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

async function probeUrl(
  url: string,
  fetchImpl: typeof fetch,
  headers?: Record<string, string>,
): Promise<{ ok: boolean; latencyMs: number }> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const resp = await fetchImpl(url, {
      method: 'HEAD',
      headers,
      signal: controller.signal,
    });
    const ok = resp.status >= 200 && resp.status < 405;
    return { ok, latencyMs: Math.max(1, Date.now() - started) };
  } catch {
    return { ok: false, latencyMs: Math.max(1, Date.now() - started) };
  } finally {
    clearTimeout(timer);
  }
}

async function probeChannel(
  spec: LiteratureChannelSpec,
  config: LiteratureConfig,
  fetchImpl: typeof fetch,
): Promise<LiteratureChannelStatus> {
  if (spec.id === 'institution-proxy') {
    const targetUrl = config.institution?.ezproxyPrefix || config.institution?.openUrlResolver;
    if (!isSafeHttpsUrl(targetUrl)) {
      return { id: spec.id, name: spec.name, group: spec.group, ok: false, configured: false };
    }
    const result = await probeUrl(targetUrl!, fetchImpl);
    return {
      id: spec.id,
      name: spec.name,
      group: spec.group,
      ok: result.ok,
      configured: true,
      latencyMs: result.latencyMs,
    };
  }

  if (spec.id === 'elsevier') {
    const key = config.tdm?.elsevierApiKey;
    if (!key) {
      return { id: spec.id, name: spec.name, group: spec.group, ok: false, configured: false };
    }
    const result = await probeUrl('https://api.elsevier.com/content/search/sciencedirect?query=test&count=1', fetchImpl, {
      'X-ELS-APIKey': key,
      Accept: 'application/json',
    });
    return { id: spec.id, name: spec.name, group: spec.group, ok: result.ok, configured: true, latencyMs: result.latencyMs };
  }

  if (spec.id === 'wiley') {
    const token = config.tdm?.wileyTdmToken;
    if (!token) {
      return { id: spec.id, name: spec.name, group: spec.group, ok: false, configured: false };
    }
    const result = await probeUrl('https://api.wiley.com/onlinelibrary/tdm/v1/articles', fetchImpl, {
      'Wiley-TDM-Client-Token': token,
    });
    return { id: spec.id, name: spec.name, group: spec.group, ok: result.ok, configured: true, latencyMs: result.latencyMs };
  }

  if (spec.id === 'springer') {
    const key = config.tdm?.springerApiKey;
    if (!key) {
      return { id: spec.id, name: spec.name, group: spec.group, ok: false, configured: false };
    }
    const result = await probeUrl(
      `https://api.springernature.com/meta/v2/json?q=test&p=1&api_key=${encodeURIComponent(key)}`,
      fetchImpl,
    );
    return { id: spec.id, name: spec.name, group: spec.group, ok: result.ok, configured: true, latencyMs: result.latencyMs };
  }

  let endpoint = OPEN_CHANNEL_ENDPOINTS[spec.id];
  if (spec.id === 'unpaywall') {
    const email = config.email || 'user@agenteam.local';
    endpoint = `${endpoint}?email=${encodeURIComponent(email)}`;
  } else if (spec.id === 'pubmed' && config.ncbiApiKey) {
    endpoint = `${endpoint}&api_key=${encodeURIComponent(config.ncbiApiKey)}`;
  }

  if (!endpoint) {
    return { id: spec.id, name: spec.name, group: spec.group, ok: false, configured: false };
  }
  const headers: Record<string, string> = config.email
    ? { 'User-Agent': `AgenTeam-Literature/1.0 (mailto:${config.email})` }
    : { 'User-Agent': 'AgenTeam-Literature/1.0' };
  const result = await probeUrl(endpoint, fetchImpl, headers);
  return {
    id: spec.id,
    name: spec.name,
    group: spec.group,
    ok: result.ok,
    configured: true,
    latencyMs: result.latencyMs,
  };
}

export async function testLiteratureConnectivity(
  configOverride?: unknown,
  options?: { userDir?: string; fetchImpl?: typeof fetch },
): Promise<{
  channels: LiteratureChannelStatus[];
  checkedAt: string;
}> {
  const userDir = options?.userDir ?? getAgenTeamUserDir();
  const fetchImpl = options?.fetchImpl ?? fetch;
  const config =
    configOverride !== undefined
      ? normalizeLiteratureConfig(configOverride)
      : readLiteratureConfig(userDir).config;
  const channels = await Promise.all(
    LITERATURE_CHANNELS.map((spec) => probeChannel(spec, config, fetchImpl)),
  );
  return {
    channels,
    checkedAt: new Date().toISOString(),
  };
}
