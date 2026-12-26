/**
 * Production LiteratureItemExecutor for ISS-042 Literature v2.0
 * (Advisory §3.5–§3.7, §3.10 Clean-Room Compliance):
 *
 * - Strictly follows `LITERATURE_FULLTEXT_PIPELINE_ORDER`:
 *   local_cache -> pmc_jats -> open_access -> publisher_tdm -> failure/login classification.
 * - Uses ONLY official open-access APIs (OpenAlex single-DOI lookup without key,
 *   Crossref, Europe PMC, PubMed/arXiv, Unpaywall only with valid contact email)
 *   and host-side allowlisted TDM proxy (`executeLiteratureProxyRequest`).
 * - Never touches shadow libraries, CAPTCHA bypasses, or browser automation.
 * - Verifies every downloaded PDF via `verifyPdfContent` (tri-state):
 *   `mismatch` is quarantined under `papers/_quarantine/` and NEVER written to the ledger.
 * - Scrubs all configured API keys/tokens from error messages and diagnostics.
 */

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  getLiteratureFailureDisplay,
  resolveLiteratureSourcesPlan,
  type LiteratureDisambiguationCandidate,
  type LiteratureFailureCode,
  type LiteratureJobItem,
  type LiteratureJobRecord,
  type LiteratureVerificationState,
} from '../../shared/literatureV2';
import { isValidLiteratureContactEmail, type LiteratureConfig } from '../../shared/literatureConfig';
import {
  collectLiteratureSecrets,
  readLiteratureConfigInternal,
} from './literature-config';
import {
  getGlobalLiteratureLedger,
  type LiteratureLedgerService,
} from './literature-ledger';
import {
  executeLiteratureProxyRequest,
  type LiteratureProxyCredentialKey,
} from './literature-proxy';
import {
  getGlobalLiteratureRateLimiter,
  normalizePublisherKey,
  type GlobalLiteratureRateLimiter,
} from './literature-rate-limiter';
import { scrubSecretsFromText } from './literature-security';
import {
  classifyLiteratureFailure,
  normalizeDoiForCompare,
  verifyPdfContent,
} from './literature-verifier';

export interface LiteratureItemExecutionOutcome {
  status: 'completed' | 'disambiguation_needed' | 'login_needed' | 'rate_limited' | 'failed';
  localPdfPath?: string;
  localMdPath?: string;
  quarantinePath?: string;
  bibKey?: string;
  verificationStatus?: LiteratureVerificationState;
  failureCode?: LiteratureFailureCode;
  failureMessage?: string;
  retryAfterIso?: string;
  publisher?: string;
  doi?: string;
  pmid?: string;
  pmcid?: string;
  arxivId?: string;
  title?: string;
  authors?: string[];
  year?: number | string | null;
  journal?: string;
  landingUrl?: string;
  candidates?: LiteratureDisambiguationCandidate[];
}

export type LiteratureItemExecutor = (
  job: LiteratureJobRecord,
  item: LiteratureJobItem,
) => Promise<LiteratureItemExecutionOutcome>;

export interface ProductionLiteratureExecutorOptions {
  userDir?: string;
  ledger?: LiteratureLedgerService;
  rateLimiter?: GlobalLiteratureRateLimiter;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_FETCH_TIMEOUT_MS = 20_000;
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024; // 50 MiB safety cap
const MAX_PROBE_BYTES = 64 * 1024; // 64 KiB cap for landing-page HTML probes
const MAX_EXTERNAL_REDIRECTS = 5;

class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

function isPrivateOrReservedIp(ip: string): boolean {
  const cleaned = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(cleaned)) {
    return isPrivateOrReservedIpv4(cleaned);
  }
  if (net.isIPv6(cleaned)) {
    if (cleaned === '::1' || cleaned === '::') return true;
    const mappedV4 = cleaned.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (mappedV4) return isPrivateOrReservedIpv4(mappedV4[1]);
    if (/^(?:fc|fd)[0-9a-f]{2}:/.test(cleaned)) return true; // fc00::/7 unique local
    if (/^fe[89ab][0-9a-f]:/.test(cleaned)) return true; // fe80::/10 link-local
    return false;
  }
  return true;
}

function isForbiddenExternalHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!lower) return true;
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  ) {
    return true;
  }
  // Reject IPv4, IPv6, bracketed IPv6, and integer/hex/octal IP obfuscations
  const unbracketed = lower.replace(/^\[|\]$/g, '');
  if (net.isIP(unbracketed) !== 0 || lower.includes(':')) return true;
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(lower)) return true;
  if (/^(?:0x[0-9a-f]+|0[0-7]+|\d+)(?:\.(?:0x[0-9a-f]+|0[0-7]+|\d+)){1,3}$/i.test(lower)) {
    return true;
  }
  // Require a public-style dotted hostname (reject single-label internal hostnames)
  if (!lower.includes('.')) return true;
  return false;
}

function validateSafeExternalUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError('Invalid external URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new SsrfBlockedError(`Disallowed URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError('Embedded URL credentials are not allowed');
  }
  if (parsed.port && parsed.port !== '80' && parsed.port !== '443') {
    throw new SsrfBlockedError(`Disallowed non-standard port: ${parsed.port}`);
  }
  if (isForbiddenExternalHost(parsed.hostname)) {
    throw new SsrfBlockedError(`Disallowed target host: ${parsed.hostname}`);
  }
  return parsed;
}

async function readResponseBytesLimited(resp: Response, maxBytes: number): Promise<Buffer | null> {
  const contentLengthRaw = resp.headers.get('content-length');
  if (contentLengthRaw) {
    const declared = Number(contentLengthRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await resp.body?.cancel();
      } catch {
        // ignore cancel failure
      }
      return null;
    }
  }
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
  const arrBuf = await resp.arrayBuffer();
  if (arrBuf.byteLength > maxBytes) return null;
  return Buffer.from(arrBuf);
}

const DOI_RE = /\b(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)\b/i;
const PMCID_RE = /\b(PMC\d{4,10})\b/i;
const PMID_PREFIX_RE = /\bpmid[:\s]+(\d{4,10})\b/i;
const ARXIV_URL_RE = /arxiv\.org\/(?:abs|pdf)\/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?|[a-z-]+\/\d{7}(?:v\d+)?)/i;
const ARXIV_PREFIX_RE = /\barxiv[:\s]+([0-9]{4}\.[0-9]{4,5}(?:v\d+)?|[a-z-]+\/\d{7}(?:v\d+)?)\b/i;
const ARXIV_DOI_RE = /^10\.48550\/arxiv\.([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)$/i;

interface ResolvedPaperMetadata {
  doi?: string;
  pmid?: string;
  pmcid?: string;
  arxivId?: string;
  title?: string;
  authors?: string[];
  year?: number | string | null;
  journal?: string;
  publisher?: string;
  landingUrl?: string;
  oaPdfUrls: string[];
}

function cleanDoi(raw: string | undefined | null): string | undefined {
  const norm = normalizeDoiForCompare(raw);
  return norm || undefined;
}

function cleanPmcid(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  const m = String(raw).trim().match(PMCID_RE);
  return m ? m[1].toUpperCase() : undefined;
}

function cleanPmid(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  const s = String(raw).trim();
  const m = s.match(/^(?:pmid:\s*)?(\d{4,10})$/i);
  return m ? m[1] : undefined;
}

function cleanArxivId(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  const s = String(raw).trim();
  const urlMatch = s.match(ARXIV_URL_RE);
  if (urlMatch) return urlMatch[1];
  const prefixMatch = s.match(ARXIV_PREFIX_RE);
  if (prefixMatch) return prefixMatch[1];
  const bare = s.replace(/\.pdf$/i, '');
  if (/^(?:[0-9]{4}\.[0-9]{4,5}(?:v\d+)?|[a-z-]+\/\d{7}(?:v\d+)?)$/i.test(bare)) {
    return bare;
  }
  return undefined;
}

function extractIdentifiers(item: LiteratureJobItem): ResolvedPaperMetadata {
  const raw = item.rawQuery ?? '';
  let doi = cleanDoi(item.doi);
  if (!doi) {
    const m = raw.match(DOI_RE) ?? item.landingUrl?.match(DOI_RE);
    if (m) doi = cleanDoi(m[1]);
  }

  let pmcid = cleanPmcid(item.pmcid);
  if (!pmcid) {
    const m = raw.match(PMCID_RE) ?? item.landingUrl?.match(PMCID_RE);
    if (m) pmcid = m[1].toUpperCase();
  }

  let pmid = cleanPmid(item.pmid);
  if (!pmid) {
    const m = raw.match(PMID_PREFIX_RE);
    if (m) pmid = m[1];
  }

  let arxivId = cleanArxivId(item.arxivId);
  if (!arxivId && doi) {
    const m = doi.match(ARXIV_DOI_RE);
    if (m) arxivId = m[1];
  }
  if (!arxivId) {
    const m = raw.match(ARXIV_URL_RE) ?? raw.match(ARXIV_PREFIX_RE) ?? item.landingUrl?.match(ARXIV_URL_RE);
    if (m) arxivId = m[1];
  }

  let landingUrl = item.landingUrl?.trim() || undefined;
  if (!landingUrl && /^https?:\/\//i.test(raw.trim())) {
    landingUrl = raw.trim();
  }

  return {
    doi,
    pmid,
    pmcid,
    arxivId,
    title: item.title?.trim() || undefined,
    authors: item.authors ? [...item.authors] : undefined,
    year: item.year ?? undefined,
    journal: item.journal?.trim() || undefined,
    publisher: item.publisher
      ? (inferPublisherFromText(item.publisher, landingUrl, doi) ?? normalizePublisherKey(item.publisher))
      : undefined,
    landingUrl,
    oaPdfUrls: [],
  };
}

function normalizeTitleForMatch(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim();
}

function buildSafeFileStem(meta: ResolvedPaperMetadata, item: LiteratureJobItem): string {
  const yearPart = meta.year ? String(meta.year).replace(/[^0-9]/g, '').slice(0, 4) : '';
  const authorPart = meta.authors?.[0]
    ? meta.authors[0]
        .split(/[\s,]+/)
        .filter(Boolean)
        .slice(-1)[0]
        ?.replace(/[^A-Za-z0-9]/g, '')
        .slice(0, 20)
    : '';
  const idPart = (meta.doi || meta.pmcid || meta.arxivId || meta.pmid || item.itemId || 'paper')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);

  const combined = [yearPart, authorPart, idPart].filter(Boolean).join('_');
  const sanitized = combined.replace(/[^A-Za-z0-9._-]/g, '_').replace(/_+/g, '_').slice(0, 96);
  return sanitized || `paper_${crypto.randomBytes(4).toString('hex')}`;
}

function atomicWriteBufferSafe(dir: string, fileName: string, data: Buffer | string): string {
  const resolvedDir = path.resolve(dir);
  const safeName = path.basename(fileName).replace(/[^A-Za-z0-9._-]/g, '_');
  const targetPath = path.resolve(resolvedDir, safeName);
  if (!targetPath.startsWith(`${resolvedDir}${path.sep}`)) {
    throw new Error('Unsafe target file path rejected');
  }
  fs.mkdirSync(resolvedDir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  if (typeof data === 'string') {
    fs.writeFileSync(tmpPath, data, 'utf8');
  } else {
    fs.writeFileSync(tmpPath, data);
  }
  fs.renameSync(tmpPath, targetPath);
  return targetPath;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function stripXmlTags(xml: string): string {
  return decodeXmlEntities(xml.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function convertJatsTableToMarkdown(tableXml: string): string {
  const rows: string[][] = [];
  for (const rowMatch of tableXml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells: string[] = [];
    for (const cellMatch of rowMatch[1].matchAll(/<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi)) {
      cells.push(stripXmlTags(cellMatch[1]).replace(/\|/g, '\\|'));
    }
    if (cells.length > 0) rows.push(cells);
  }
  if (rows.length === 0) return '';
  const colCount = Math.max(...rows.map((r) => r.length));
  const pad = (r: string[]) => Array.from({ length: colCount }, (_, i) => r[i] ?? '');
  const header = pad(rows[0]);
  const sep = header.map(() => '---');
  const lines = [
    `| ${header.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...rows.slice(1).map((r) => `| ${pad(r).join(' | ')} |`),
  ];
  return lines.join('\n');
}

/**
 * Losslessly extract title, abstract, body sections, paragraphs, and tables
 * from an official Europe PMC / PMC JATS XML `<article>` into clean Markdown.
 */
export function convertJatsXmlToMarkdown(
  xml: string,
  fallback?: { title?: string; doi?: string; pmcid?: string },
): string {
  const parts: string[] = [];

  const titleMatch = xml.match(/<article-title\b[^>]*>([\s\S]*?)<\/article-title>/i);
  const title = (titleMatch ? stripXmlTags(titleMatch[1]) : '') || fallback?.title || 'Untitled Article';
  parts.push(`# ${title}`);

  const metaBits: string[] = [];
  if (fallback?.pmcid) metaBits.push(`PMCID: ${fallback.pmcid}`);
  if (fallback?.doi) metaBits.push(`DOI: ${fallback.doi}`);
  if (metaBits.length > 0) parts.push(metaBits.join(' | '));

  const abstractMatch = xml.match(/<abstract\b[^>]*>([\s\S]*?)<\/abstract>/i);
  if (abstractMatch) {
    const absParagraphs = [...abstractMatch[1].matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
      .map((m) => stripXmlTags(m[1]))
      .filter(Boolean);
    const absText = absParagraphs.length > 0 ? absParagraphs.join('\n\n') : stripXmlTags(abstractMatch[1]);
    if (absText) {
      parts.push(`## Abstract\n\n${absText}`);
    }
  }

  const bodyMatch = xml.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch) {
    const bodyXml = bodyMatch[1];
    const secMatches = [...bodyXml.matchAll(/<sec\b[^>]*>([\s\S]*?)<\/sec>/gi)];
    if (secMatches.length > 0) {
      for (const secMatch of secMatches) {
        const secXml = secMatch[1];
        const secTitleMatch = secXml.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
        const secTitle = secTitleMatch ? stripXmlTags(secTitleMatch[1]) : '';
        const secBody: string[] = [];
        if (secTitle) secBody.push(`## ${secTitle}`);

        // Extract paragraphs and tables in document order
        const blockRe = /<p\b[^>]*>([\s\S]*?)<\/p>|<table\b[^>]*>([\s\S]*?)<\/table>/gi;
        for (const block of secXml.matchAll(blockRe)) {
          if (block[1] !== undefined) {
            const p = stripXmlTags(block[1]);
            if (p) secBody.push(p);
          } else if (block[2] !== undefined) {
            const mdTable = convertJatsTableToMarkdown(block[2]);
            if (mdTable) secBody.push(mdTable);
          }
        }
        if (secBody.length > 0) parts.push(secBody.join('\n\n'));
      }
    } else {
      const paragraphs = [...bodyXml.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
        .map((m) => stripXmlTags(m[1]))
        .filter(Boolean);
      if (paragraphs.length > 0) {
        parts.push(paragraphs.join('\n\n'));
      }
    }
  }

  return `${parts.join('\n\n')}\n`;
}

function inferPublisherFromDoi(doi: string | undefined): string | undefined {
  if (!doi) return undefined;
  const lower = doi.toLowerCase();
  if (lower.startsWith('10.1016/')) return 'elsevier';
  if (lower.startsWith('10.1002/') || lower.startsWith('10.1111/')) return 'wiley';
  if (lower.startsWith('10.1007/') || lower.startsWith('10.1038/') || lower.startsWith('10.1186/')) {
    return 'springer';
  }
  if (lower.startsWith('10.1109/')) return 'ieee';
  if (lower.startsWith('10.1145/')) return 'acm';
  if (lower.startsWith('10.1093/')) return 'oxford';
  if (lower.startsWith('10.1080/')) return 'taylorfrancis';
  if (lower.startsWith('10.1021/')) return 'acs';
  if (lower.startsWith('10.1056/')) return 'nejm';
  if (lower.startsWith('10.1136/')) return 'bmj';
  if (lower.startsWith('10.1001/')) return 'jama';
  if (lower.startsWith('10.48550/arxiv.')) return 'arxiv';
  return undefined;
}

function inferPublisherFromText(publisherName: string | undefined, landingUrl?: string, doi?: string): string | undefined {
  if (publisherName) {
    const lower = publisherName.toLowerCase();
    if (lower.includes('elsevier') || lower.includes('lancet') || lower.includes('cell press')) return 'elsevier';
    if (lower.includes('wiley')) return 'wiley';
    if (lower.includes('springer') || lower.includes('nature') || lower.includes('biomed central')) return 'springer';
    if (lower.includes('ieee')) return 'ieee';
    if (lower.includes('acm') || lower.includes('association for computing')) return 'acm';
    if (lower.includes('oxford')) return 'oxford';
    if (lower.includes('taylor') && lower.includes('francis')) return 'taylorfrancis';
    if (lower.includes('sage')) return 'sage';
    if (lower.includes('american chemical')) return 'acs';
  }
  if (landingUrl) {
    const normalized = normalizePublisherKey(landingUrl);
    if (normalized && normalized !== 'unknown') return normalized;
  }
  return inferPublisherFromDoi(doi);
}

function pickMetadataFields(meta: ResolvedPaperMetadata): Partial<LiteratureItemExecutionOutcome> {
  return {
    ...(meta.doi ? { doi: meta.doi } : {}),
    ...(meta.pmid ? { pmid: meta.pmid } : {}),
    ...(meta.pmcid ? { pmcid: meta.pmcid } : {}),
    ...(meta.arxivId ? { arxivId: meta.arxivId } : {}),
    ...(meta.title ? { title: meta.title } : {}),
    ...(meta.authors && meta.authors.length > 0 ? { authors: meta.authors } : {}),
    ...(meta.year !== undefined && meta.year !== null ? { year: meta.year } : {}),
    ...(meta.journal ? { journal: meta.journal } : {}),
    ...(meta.publisher ? { publisher: meta.publisher } : {}),
    ...(meta.landingUrl ? { landingUrl: meta.landingUrl } : {}),
  };
}

function isNetworkLikeError(error: unknown): boolean {
  if (!error || error instanceof SsrfBlockedError) return false;
  const classification = classifyLiteratureFailure({ error });
  return classification.code === 'network_offline';
}

export function createProductionLiteratureItemExecutor(
  options?: ProductionLiteratureExecutorOptions,
): LiteratureItemExecutor {
  const userDir = options?.userDir;
  const ledger = options?.ledger ?? getGlobalLiteratureLedger();
  const rateLimiter = options?.rateLimiter ?? getGlobalLiteratureRateLimiter();
  const usesCustomFetch = Boolean(options?.fetchImpl);
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;

  async function safeExternalFetch(
    rawUrl: string,
    headers: Record<string, string>,
  ): Promise<Response> {
    let currentUrl = validateSafeExternalUrl(rawUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      for (let hop = 0; hop <= MAX_EXTERNAL_REDIRECTS; hop += 1) {
        if (!usesCustomFetch) {
          const resolved = await dns.lookup(currentUrl.hostname, { all: true });
          if (resolved.length === 0 || resolved.some((entry) => isPrivateOrReservedIp(entry.address))) {
            throw new SsrfBlockedError(`Target host resolves to a private/reserved IP: ${currentUrl.hostname}`);
          }
        }
        const resp = await fetchImpl(currentUrl.toString(), {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: controller.signal,
        });
        if (resp.status === 301 || resp.status === 302 || resp.status === 303 || resp.status === 307 || resp.status === 308) {
          const location = resp.headers.get('location');
          if (!location || hop === MAX_EXTERNAL_REDIRECTS) {
            throw new SsrfBlockedError('Redirect limit exceeded or missing Location header');
          }
          const nextResolved = new URL(location, currentUrl).toString();
          currentUrl = validateSafeExternalUrl(nextResolved);
          continue;
        }
        return resp;
      }
      throw new SsrfBlockedError('Redirect limit exceeded');
    } finally {
      clearTimeout(timer);
    }
  }

  async function searchByTitle(
    queryText: string,
    config: LiteratureConfig,
    userAgent: string,
  ): Promise<{ candidates: LiteratureDisambiguationCandidate[]; sawNetworkError: boolean; lastError?: unknown }> {
    const plan = resolveLiteratureSourcesPlan(config);
    const dedup = new Map<string, LiteratureDisambiguationCandidate>();
    let sawNetworkError = false;
    let lastError: unknown;

    const addCandidate = (cand: LiteratureDisambiguationCandidate) => {
      const key =
        cleanDoi(cand.doi) ||
        cleanPmcid(cand.pmcid) ||
        cleanArxivId(cand.arxivId)?.toLowerCase() ||
        normalizeTitleForMatch(cand.title);
      if (!key || dedup.has(key)) return;
      dedup.set(key, cand);
    };

    for (const source of plan.searchSources) {
      if (dedup.size >= 5) break;
      try {
        if (source === 'crossref') {
          const resp = await safeExternalFetch(
            `https://api.crossref.org/works?query.title=${encodeURIComponent(queryText)}&rows=5`,
            { 'User-Agent': userAgent, Accept: 'application/json' },
          );
          if (resp.ok) {
            const data = (await resp.json()) as {
              message?: {
                items?: Array<{
                  DOI?: string;
                  title?: string[];
                  author?: Array<{ given?: string; family?: string }>;
                  issued?: { 'date-parts'?: number[][] };
                  'container-title'?: string[];
                  URL?: string;
                }>;
              };
            };
            for (const row of data.message?.items ?? []) {
              const title = row.title?.[0]?.trim();
              if (!title) continue;
              const authors = (row.author ?? [])
                .map((a) => [a.given, a.family].filter(Boolean).join(' ').trim())
                .filter(Boolean);
              const year = row.issued?.['date-parts']?.[0]?.[0] ?? null;
              const doi = cleanDoi(row.DOI);
              addCandidate({
                id: doi ? `doi:${doi}` : `cr:${dedup.size + 1}`,
                title,
                authors,
                year,
                journal: row['container-title']?.[0],
                doi,
                landingUrl: row.URL,
              });
            }
          }
        } else if (source === 'pubmed') {
          const esearchResp = await safeExternalFetch(
            `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&retmode=json&term=${encodeURIComponent(`${queryText}[Title]`)}&retmax=5`,
            { 'User-Agent': userAgent, Accept: 'application/json' },
          );
          if (esearchResp.ok) {
            const esearchData = (await esearchResp.json()) as {
              esearchresult?: { idlist?: string[] };
            };
            const idList = (esearchData.esearchresult?.idlist ?? []).filter((id) => /^\d+$/.test(id)).slice(0, 5);
            if (idList.length > 0) {
              const esumResp = await safeExternalFetch(
                `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&retmode=json&id=${encodeURIComponent(idList.join(','))}`,
                { 'User-Agent': userAgent, Accept: 'application/json' },
              );
              if (esumResp.ok) {
                const esumData = (await esumResp.json()) as {
                  result?: Record<string, {
                    uid?: string;
                    title?: string;
                    pubdate?: string;
                    fulljournalname?: string;
                    authors?: Array<{ name?: string }>;
                    articleids?: Array<{ idtype?: string; value?: string }>;
                  }>;
                };
                for (const pmid of idList) {
                  const row = esumData.result?.[pmid];
                  if (!row) continue;
                  const title = row.title?.replace(/\.$/, '').trim();
                  if (!title) continue;
                  const yearM = row.pubdate?.match(/\b(19|20)\d{2}\b/);
                  const doiVal = row.articleids?.find((a) => a.idtype === 'doi')?.value;
                  const pmcVal = row.articleids?.find((a) => a.idtype === 'pmc')?.value;
                  const doi = cleanDoi(doiVal);
                  const pmcid = cleanPmcid(pmcVal);
                  const authors = (row.authors ?? [])
                    .map((a) => a.name?.trim() || '')
                    .filter(Boolean);
                  addCandidate({
                    id: doi ? `doi:${doi}` : `pmid:${pmid}`,
                    title,
                    authors,
                    year: yearM ? Number(yearM[0]) : null,
                    journal: row.fulljournalname?.trim(),
                    doi,
                    pmid,
                    pmcid,
                    landingUrl: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
                  });
                }
              }
            }
          }
        } else if (source === 'europepmc') {
          const resp = await safeExternalFetch(
            `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(`TITLE:"${queryText}"`)}&format=json&pageSize=5`,
            { 'User-Agent': userAgent, Accept: 'application/json' },
          );
          if (resp.ok) {
            const data = (await resp.json()) as {
              resultList?: {
                result?: Array<{
                  title?: string;
                  authorString?: string;
                  pubYear?: string;
                  journalTitle?: string;
                  doi?: string;
                  pmid?: string;
                  pmcid?: string;
                }>;
              };
            };
            for (const row of data.resultList?.result ?? []) {
              const title = row.title?.trim();
              if (!title) continue;
              const authors = row.authorString
                ? row.authorString.split(/,\s*/).map((s) => s.trim()).filter(Boolean)
                : [];
              const doi = cleanDoi(row.doi);
              const pmcid = cleanPmcid(row.pmcid);
              const pmid = cleanPmid(row.pmid);
              addCandidate({
                id: doi ? `doi:${doi}` : pmcid ? `pmc:${pmcid}` : `epmc:${dedup.size + 1}`,
                title,
                authors,
                year: row.pubYear ? Number(row.pubYear) || row.pubYear : null,
                journal: row.journalTitle,
                doi,
                pmid,
                pmcid,
              });
            }
          }
        } else if (source === 'arxiv') {
          const resp = await safeExternalFetch(
            `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(`ti:"${queryText}"`)}&max_results=5`,
            { 'User-Agent': userAgent, Accept: 'application/atom+xml' },
          );
          if (resp.ok) {
            const xml = await resp.text();
            for (const entryMatch of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/gi)) {
              const entry = entryMatch[1];
              const titleM = entry.match(/<title>([\s\S]*?)<\/title>/i);
              const idM = entry.match(/<id>([\s\S]*?)<\/id>/i);
              const pubM = entry.match(/<published>(\d{4})/i);
              const title = titleM ? stripXmlTags(titleM[1]) : '';
              const arxivId = idM ? cleanArxivId(stripXmlTags(idM[1])) : undefined;
              if (!title || !arxivId) continue;
              const authors = [...entry.matchAll(/<name>([\s\S]*?)<\/name>/gi)]
                .map((m) => stripXmlTags(m[1]))
                .filter(Boolean);
              addCandidate({
                id: `arxiv:${arxivId}`,
                title,
                authors,
                year: pubM ? Number(pubM[1]) : null,
                arxivId,
                landingUrl: `https://arxiv.org/abs/${arxivId}`,
              });
            }
          }
        } else if (source === 'openalex' && plan.openAlexSearchEnabled) {
          const proxyRes = await executeLiteratureProxyRequest(
            {
              targetUrl: `https://api.openalex.org/works?search=${encodeURIComponent(queryText)}&per-page=5`,
              accept: 'application/json',
              credentialKey: 'openalex',
              responseMode: 'text',
            },
            { userDir, config, fetchImpl, rateLimiter },
          );
          if (proxyRes.ok && proxyRes.bodyText) {
            const data = JSON.parse(proxyRes.bodyText) as {
              results?: Array<{
                title?: string;
                doi?: string;
                publication_year?: number;
                authorships?: Array<{ author?: { display_name?: string } }>;
                primary_location?: { landing_page_url?: string; source?: { display_name?: string } };
              }>;
            };
            for (const row of data.results ?? []) {
              const title = row.title?.trim();
              if (!title) continue;
              const doi = cleanDoi(row.doi);
              addCandidate({
                id: doi ? `doi:${doi}` : `oa:${dedup.size + 1}`,
                title,
                authors: (row.authorships ?? [])
                  .map((a) => a.author?.display_name?.trim() || '')
                  .filter(Boolean),
                year: row.publication_year ?? null,
                journal: row.primary_location?.source?.display_name,
                doi,
                landingUrl: row.primary_location?.landing_page_url,
              });
            }
          }
        }
      } catch (err) {
        if (isNetworkLikeError(err)) {
          sawNetworkError = true;
          lastError = err;
        }
      }
    }

    return { candidates: [...dedup.values()], sawNetworkError, lastError };
  }

  return async (job: LiteratureJobRecord, item: LiteratureJobItem): Promise<LiteratureItemExecutionOutcome> => {
    const { config, browserSessionReady } = readLiteratureConfigInternal(userDir);
    const secrets = collectLiteratureSecrets(config);
    const scrub = (msg: string): string => scrubSecretsFromText(msg, secrets);
    const sourcesPlan = resolveLiteratureSourcesPlan(config);
    const userAgent = isValidLiteratureContactEmail(config.email)
      ? `AgenTeam-Literature/2.0 (mailto:${config.email!.trim()})`
      : 'AgenTeam-Literature/2.0';

    const meta = extractIdentifiers(item);
    let sawNetworkError = false;
    let lastNetworkError: unknown;
    let lastHttpStatus: number | undefined;
    let lastResponseText = '';

    // Step 1: Title/query search & disambiguation when no unique identifier is present
    if (!meta.doi && !meta.pmid && !meta.pmcid && !meta.arxivId) {
      const queryText = (meta.title || item.rawQuery || '').trim();
      if (!queryText) {
        return {
          status: 'failed',
          failureCode: 'no_legal_free_fulltext',
          failureMessage: getLiteratureFailureDisplay('no_legal_free_fulltext').message,
        };
      }
      const searchRes = await searchByTitle(queryText, config, userAgent);
      if (searchRes.sawNetworkError) {
        sawNetworkError = true;
        lastNetworkError = searchRes.lastError;
      }
      const candidates = searchRes.candidates;
      if (candidates.length === 0) {
        const failure = classifyLiteratureFailure({
          error: sawNetworkError ? lastNetworkError : undefined,
        });
        return {
          status: 'failed',
          failureCode: failure.code,
          failureMessage: scrub(failure.message),
        };
      }
      const normalizedQuery = normalizeTitleForMatch(queryText);
      const exactMatches = candidates.filter(
        (c) => normalizeTitleForMatch(c.title) === normalizedQuery,
      );
      const chosen =
        candidates.length === 1
          ? candidates[0]
          : exactMatches.length === 1
            ? exactMatches[0]
            : null;
      if (!chosen) {
        return {
          status: 'disambiguation_needed',
          candidates: candidates.slice(0, 5),
        };
      }
      meta.doi = cleanDoi(chosen.doi) ?? meta.doi;
      meta.pmid = cleanPmid(chosen.pmid) ?? meta.pmid;
      meta.pmcid = cleanPmcid(chosen.pmcid) ?? meta.pmcid;
      meta.arxivId = cleanArxivId(chosen.arxivId) ?? meta.arxivId;
      meta.title = chosen.title || meta.title;
      meta.authors = chosen.authors.length > 0 ? chosen.authors : meta.authors;
      meta.year = chosen.year ?? meta.year;
      meta.journal = chosen.journal || meta.journal;
      meta.landingUrl = chosen.landingUrl || meta.landingUrl;
    }

    // Step 2: Enrich metadata & OA locations via free OpenAlex single-DOI lookup
    if (meta.doi) {
      try {
        const oaResp = await safeExternalFetch(
          `https://api.openalex.org/works/https://doi.org/${encodeURIComponent(meta.doi)}`,
          { 'User-Agent': userAgent, Accept: 'application/json' },
        );
        if (oaResp.ok) {
          const data = (await oaResp.json()) as {
            title?: string;
            publication_year?: number;
            ids?: { pmid?: string; pmcid?: string };
            authorships?: Array<{ author?: { display_name?: string } }>;
            primary_location?: {
              landing_page_url?: string;
              pdf_url?: string | null;
              source?: { display_name?: string; host_organization_name?: string };
            };
            best_oa_location?: { pdf_url?: string | null; landing_page_url?: string | null };
            open_access?: { oa_url?: string | null };
            locations?: Array<{ pdf_url?: string | null }>;
          };
          if (!meta.title && data.title) meta.title = data.title.trim();
          if (!meta.year && data.publication_year) meta.year = data.publication_year;
          if ((!meta.authors || meta.authors.length === 0) && Array.isArray(data.authorships)) {
            const names = data.authorships
              .map((a) => a.author?.display_name?.trim() || '')
              .filter(Boolean);
            if (names.length > 0) meta.authors = names;
          }
          if (!meta.journal && data.primary_location?.source?.display_name) {
            meta.journal = data.primary_location.source.display_name.trim();
          }
          if (!meta.landingUrl && data.primary_location?.landing_page_url) {
            meta.landingUrl = data.primary_location.landing_page_url.trim();
          }
          if (!meta.pmcid && data.ids?.pmcid) {
            meta.pmcid = cleanPmcid(data.ids.pmcid);
          }
          if (!meta.pmid && data.ids?.pmid) {
            const pmidM = data.ids.pmid.match(/(\d{4,10})/);
            if (pmidM) meta.pmid = pmidM[1];
          }
          if (!meta.publisher) {
            meta.publisher = inferPublisherFromText(
              data.primary_location?.source?.host_organization_name,
              meta.landingUrl,
              meta.doi,
            );
          }
          const pdfCandidates = [
            data.best_oa_location?.pdf_url,
            data.primary_location?.pdf_url,
            data.open_access?.oa_url,
            ...(data.locations ?? []).map((loc) => loc.pdf_url),
          ];
          for (const candidateUrl of pdfCandidates) {
            if (candidateUrl && /^https?:\/\//i.test(candidateUrl) && !meta.oaPdfUrls.includes(candidateUrl)) {
              meta.oaPdfUrls.push(candidateUrl);
            }
          }
        }
      } catch (err) {
        if (isNetworkLikeError(err)) {
          sawNetworkError = true;
          lastNetworkError = err;
        }
      }
    }

    if (!meta.publisher) {
      meta.publisher = inferPublisherFromText(undefined, meta.landingUrl, meta.doi);
    }

    // Check rate-limit pause if publisher was newly discovered during metadata resolution
    if (meta.publisher && !item.publisher) {
      const pubState = rateLimiter.getPublisherState(meta.publisher);
      if (pubState.paused) {
        const display = getLiteratureFailureDisplay('publisher_rate_limited', {
          retryAfterIso: pubState.resumeAtIso ?? undefined,
        });
        return {
          status: 'rate_limited',
          failureCode: display.code,
          failureMessage: scrub(display.message),
          retryAfterIso: pubState.resumeAtIso ?? undefined,
          ...pickMetadataFields(meta),
        };
      }
    }

    // Re-check local ledger cache now that identifiers may have been enriched
    const cached = await ledger.findCachedEntry(job.papersDir, {
      doi: meta.doi,
      pmid: meta.pmid,
      pmcid: meta.pmcid,
      arxivId: meta.arxivId,
    });
    if (cached) {
      return {
        status: 'completed',
        bibKey: cached.bibKey,
        localPdfPath: cached.localPdfPath || undefined,
        localMdPath: cached.localMdPath || undefined,
        verificationStatus: cached.verificationStatus ?? 'verified',
        ...pickMetadataFields(meta),
      };
    }

    const safeStem = buildSafeFileStem(meta, item);
    let localMdPath: string | undefined;
    let localPdfPath: string | undefined;
    let pdfSha256: string | undefined;
    let mdSha256: string | undefined;
    let pdfVerificationStatus: Exclude<LiteratureVerificationState, 'mismatch'> | undefined;
    let fulltextOrigin: 'pmc_jats' | 'pdf_only' = 'pdf_only';
    let sourceTier = 'open_access';
    let sourceName = 'Open Access';

    // Helper to validate & persist a downloaded PDF buffer
    const handleDownloadedPdf = (
      buffer: Buffer,
      status: number,
      contentType: string | undefined,
      originLabel: { tier: string; name: string },
    ):
      | { kind: 'accepted' }
      | { kind: 'mismatch'; outcome: LiteratureItemExecutionOutcome }
      | { kind: 'rejected' } => {
      const verdict = verifyPdfContent(
        buffer,
        {
          doi: meta.doi,
          title: meta.title,
          pmid: meta.pmid,
          pmcid: meta.pmcid,
          arxivId: meta.arxivId,
        },
        {
          status,
          contentType,
          quarantineDir: path.join(job.papersDir, '_quarantine'),
          quarantineFileName: `${safeStem}.pdf`,
        },
      );

      if (verdict.verificationState === 'mismatch') {
        return {
          kind: 'mismatch',
          outcome: {
            status: 'failed',
            verificationStatus: 'mismatch',
            failureCode: 'content_mismatch',
            failureMessage: scrub(
              verdict.failureDisplay?.message ?? getLiteratureFailureDisplay('content_mismatch').message,
            ),
            quarantinePath: verdict.quarantinePath,
            ...pickMetadataFields(meta),
          },
        };
      }

      if (verdict.archivable && verdict.binaryValid && verdict.verificationState) {
        localPdfPath = atomicWriteBufferSafe(job.papersDir, `${safeStem}.pdf`, buffer);
        pdfSha256 = verdict.sha256 ?? crypto.createHash('sha256').update(buffer).digest('hex');
        pdfVerificationStatus = verdict.verificationState;
        if (fulltextOrigin === 'pmc_jats' && localMdPath) {
          sourceTier = 'pmc_jats';
          sourceName = 'Europe PMC JATS XML + OA PDF';
        } else {
          sourceTier = originLabel.tier;
          sourceName = originLabel.name;
        }
        return { kind: 'accepted' };
      }

      return { kind: 'rejected' };
    };

    // Step 3A: Stage `pmc_jats` — Official Europe PMC JATS XML fulltext -> Markdown
    if (meta.pmcid) {
      try {
        const jatsUrl = `https://www.ebi.ac.uk/europepmc/webservices/rest/${encodeURIComponent(meta.pmcid)}/fullTextXML`;
        const jatsResp = await safeExternalFetch(jatsUrl, {
          'User-Agent': userAgent,
          Accept: 'application/xml, text/xml',
        });
        if (jatsResp.status === 429) {
          const retryAfterRaw = jatsResp.headers.get('retry-after');
          const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : undefined;
          const cooldown = rateLimiter.recordRateLimitHit('europepmc', {
            retryAfterSeconds: Number.isFinite(retryAfterSec) ? retryAfterSec : undefined,
          });
          return {
            status: 'rate_limited',
            publisher: cooldown.publisher,
            failureCode: 'publisher_rate_limited',
            retryAfterIso: cooldown.resumeAtIso ?? undefined,
            ...pickMetadataFields(meta),
          };
        }
        if (jatsResp.ok) {
          const xmlText = await jatsResp.text();
          if (/<article\b/i.test(xmlText)) {
            const md = convertJatsXmlToMarkdown(xmlText, {
              title: meta.title,
              doi: meta.doi,
              pmcid: meta.pmcid,
            });
            localMdPath = atomicWriteBufferSafe(job.papersDir, `${safeStem}.md`, md);
            mdSha256 = crypto.createHash('sha256').update(md, 'utf8').digest('hex');
            fulltextOrigin = 'pmc_jats';
            sourceTier = 'pmc_jats';
            sourceName = 'Europe PMC JATS XML';
          }
        }
      } catch (err) {
        if (isNetworkLikeError(err)) {
          sawNetworkError = true;
          lastNetworkError = err;
        }
      }
    }

    // Step 3B: Stage `open_access` — arXiv / OpenAlex OA / Europe PMC PDF / Unpaywall (only with valid email)
    const oaUrls: Array<{ url: string; sourceName: string }> = [];
    const pushOaUrl = (url: string | undefined | null, name: string) => {
      if (!url || !/^https?:\/\//i.test(url)) return;
      if (!oaUrls.some((e) => e.url === url)) oaUrls.push({ url, sourceName: name });
    };

    if (meta.arxivId) {
      pushOaUrl(`https://arxiv.org/pdf/${encodeURIComponent(meta.arxivId)}.pdf`, 'arXiv');
    }
    for (const oaUrl of meta.oaPdfUrls) {
      pushOaUrl(oaUrl, 'OpenAlex OA');
    }
    if (meta.pmcid) {
      pushOaUrl(
        `https://europepmc.org/backend/ptpmcrender.fcgi?accid=${encodeURIComponent(meta.pmcid)}&blobtype=pdf`,
        'Europe PMC OA',
      );
    }

    if (oaUrls.length === 0 && meta.doi && sourcesPlan.unpaywallEnabled && isValidLiteratureContactEmail(config.email)) {
      try {
        const upwResp = await safeExternalFetch(
          `https://api.unpaywall.org/v2/${encodeURIComponent(meta.doi)}?email=${encodeURIComponent(config.email!.trim())}`,
          { 'User-Agent': userAgent, Accept: 'application/json' },
        );
        if (upwResp.ok) {
          const data = (await upwResp.json()) as {
            best_oa_location?: { url_for_pdf?: string | null };
            oa_locations?: Array<{ url_for_pdf?: string | null }>;
          };
          pushOaUrl(data.best_oa_location?.url_for_pdf, 'Unpaywall OA');
          for (const loc of data.oa_locations ?? []) {
            pushOaUrl(loc.url_for_pdf, 'Unpaywall OA');
          }
        }
      } catch (err) {
        if (isNetworkLikeError(err)) {
          sawNetworkError = true;
          lastNetworkError = err;
        }
      }
    }

    for (const candidate of oaUrls) {
      if (localPdfPath) break;
      try {
        const resp = await safeExternalFetch(candidate.url, {
          'User-Agent': userAgent,
          Accept: 'application/pdf,*/*',
        });
        if (resp.status === 429) {
          const retryAfterRaw = resp.headers.get('retry-after');
          const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : undefined;
          const cooldown = rateLimiter.recordRateLimitHit(meta.publisher || candidate.url, {
            retryAfterSeconds: Number.isFinite(retryAfterSec) ? retryAfterSec : undefined,
          });
          return {
            status: 'rate_limited',
            publisher: cooldown.publisher,
            failureCode: 'publisher_rate_limited',
            retryAfterIso: cooldown.resumeAtIso ?? undefined,
            ...pickMetadataFields(meta),
          };
        }
        if (resp.status === 401 || resp.status === 403) {
          lastHttpStatus = resp.status;
          const errBuf = await readResponseBytesLimited(resp, MAX_PROBE_BYTES);
          lastResponseText = (errBuf ? errBuf.toString('utf8') : '').slice(0, 2000);
          continue;
        }
        if (!resp.ok) {
          if (lastHttpStatus === undefined) lastHttpStatus = resp.status;
          continue;
        }
        const buf = await readResponseBytesLimited(resp, MAX_DOWNLOAD_BYTES);
        if (!buf) continue;
        const contentType = resp.headers.get('content-type') ?? undefined;
        const handled = handleDownloadedPdf(buf, resp.status, contentType, {
          tier: 'open_access',
          name: candidate.sourceName,
        });
        if (handled.kind === 'mismatch') {
          return handled.outcome;
        }
        if (handled.kind === 'accepted') {
          break;
        }
      } catch (err) {
        if (isNetworkLikeError(err)) {
          sawNetworkError = true;
          lastNetworkError = err;
        }
      }
    }

    // Step 3C: Stage `publisher_tdm` — Official host-side allowlisted credentialed proxy
    if (!localPdfPath && !localMdPath && meta.doi) {
      const tdmTargets: Array<{
        publisher: string;
        credentialKey: LiteratureProxyCredentialKey;
        targetUrl: string;
        accept: string;
        responseMode: 'base64' | 'text';
        label: string;
      }> = [];

      const inferredPub =
        inferPublisherFromText(meta.publisher, meta.landingUrl, meta.doi)
        ?? meta.publisher
        ?? inferPublisherFromDoi(meta.doi);
      if (sourcesPlan.tdmConfigured.elsevier && (!inferredPub || inferredPub === 'elsevier')) {
        tdmTargets.push({
          publisher: 'elsevier',
          credentialKey: 'elsevier',
          targetUrl: `https://api.elsevier.com/content/article/doi/${encodeURIComponent(meta.doi)}`,
          accept: 'application/pdf',
          responseMode: 'base64',
          label: 'Elsevier TDM',
        });
      }
      if (sourcesPlan.tdmConfigured.wiley && (!inferredPub || inferredPub === 'wiley')) {
        tdmTargets.push({
          publisher: 'wiley',
          credentialKey: 'wiley',
          targetUrl: `https://api.wiley.com/onlinelibrary/tdm/v1/articles/${encodeURIComponent(meta.doi)}`,
          accept: 'application/pdf',
          responseMode: 'base64',
          label: 'Wiley TDM',
        });
      }
      if (sourcesPlan.tdmConfigured.springer && (!inferredPub || inferredPub === 'springer')) {
        tdmTargets.push({
          publisher: 'springer',
          credentialKey: 'springer',
          targetUrl: `https://api.springernature.com/openaccess/jats?q=${encodeURIComponent(`doi:${meta.doi}`)}`,
          accept: 'application/xml',
          responseMode: 'text',
          label: 'Springer TDM',
        });
      }

      for (const tdm of tdmTargets) {
        if (localPdfPath || localMdPath) break;
        const proxyRes = await executeLiteratureProxyRequest(
          {
            targetUrl: tdm.targetUrl,
            accept: tdm.accept,
            credentialKey: tdm.credentialKey,
            responseMode: tdm.responseMode,
            timeoutMs,
          },
          { userDir, config, fetchImpl, rateLimiter },
        );
        if (proxyRes.errorCode === 'RATE_LIMITED' || proxyRes.status === 429) {
          return {
            status: 'rate_limited',
            publisher: tdm.publisher,
            failureCode: 'publisher_rate_limited',
            retryAfterIso: proxyRes.resumeAtIso ?? undefined,
            ...pickMetadataFields(meta),
          };
        }
        if (proxyRes.errorCode === 'UPSTREAM_NETWORK_ERROR') {
          sawNetworkError = true;
          lastNetworkError = new Error(proxyRes.error || 'network error');
          continue;
        }
        if (!proxyRes.ok) {
          if (proxyRes.status === 401 || proxyRes.status === 403) {
            lastHttpStatus = proxyRes.status;
            lastResponseText = (proxyRes.bodyText ?? proxyRes.error ?? '').slice(0, 2000);
          }
          continue;
        }
        if (tdm.responseMode === 'base64' && proxyRes.bodyBase64) {
          const buf = Buffer.from(proxyRes.bodyBase64, 'base64');
          const handled = handleDownloadedPdf(buf, proxyRes.status, proxyRes.contentType, {
            tier: 'publisher_tdm',
            name: tdm.label,
          });
          if (handled.kind === 'mismatch') {
            return handled.outcome;
          }
          if (handled.kind === 'accepted') {
            break;
          }
        } else if (tdm.responseMode === 'text' && proxyRes.bodyText && /<article\b/i.test(proxyRes.bodyText)) {
          const md = convertJatsXmlToMarkdown(proxyRes.bodyText, {
            title: meta.title,
            doi: meta.doi,
            pmcid: meta.pmcid,
          });
          localMdPath = atomicWriteBufferSafe(job.papersDir, `${safeStem}.md`, md);
          mdSha256 = crypto.createHash('sha256').update(md, 'utf8').digest('hex');
          fulltextOrigin = 'pmc_jats';
          sourceTier = 'publisher_tdm';
          sourceName = tdm.label;
          break;
        }
      }
    }

    // Step 4: Persist verified/unconfirmed artifact to single-writer LiteratureLedgerService
    if (localPdfPath || localMdPath) {
      const upserted = await ledger.upsertEntry(job.papersDir, {
        title: meta.title || item.rawQuery,
        year: meta.year ?? null,
        journal: meta.journal || '',
        authors: meta.authors ?? [],
        doi: meta.doi || '',
        pmid: meta.pmid || '',
        pmcid: meta.pmcid || '',
        arxivId: meta.arxivId || '',
        sha256: pdfSha256 || mdSha256 || '',
        localPdfPath: localPdfPath || '',
        localMdPath: localMdPath || '',
        localSourcePath: localPdfPath || localMdPath || '',
        sourceTier,
        sourceName,
        landingUrl: meta.landingUrl || '',
        verificationStatus: pdfVerificationStatus ?? 'verified',
        fulltextOrigin,
        abstractOnly: false,
      });

      return {
        status: 'completed',
        bibKey: upserted.entry.bibKey,
        localPdfPath,
        localMdPath,
        verificationStatus: pdfVerificationStatus ?? 'verified',
        ...pickMetadataFields(meta),
      };
    }

    // Step 5: If no fulltext acquired yet and landingUrl exists, probe landingUrl once to distinguish paywall/login vs 429 vs offline
    if (meta.landingUrl && lastHttpStatus === undefined && !sawNetworkError) {
      try {
        const probeResp = await safeExternalFetch(meta.landingUrl, {
          'User-Agent': userAgent,
          Accept: 'text/html,application/xhtml+xml,*/*',
        });
        if (probeResp.status === 429) {
          const retryAfterRaw = probeResp.headers.get('retry-after');
          const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : undefined;
          const cooldown = rateLimiter.recordRateLimitHit(meta.publisher || meta.landingUrl, {
            retryAfterSeconds: Number.isFinite(retryAfterSec) ? retryAfterSec : undefined,
          });
          return {
            status: 'rate_limited',
            publisher: cooldown.publisher,
            failureCode: 'publisher_rate_limited',
            retryAfterIso: cooldown.resumeAtIso ?? undefined,
            ...pickMetadataFields(meta),
          };
        }
        lastHttpStatus = probeResp.status;
        const probeBuf = await readResponseBytesLimited(probeResp, MAX_PROBE_BYTES);
        lastResponseText = (probeBuf ? probeBuf.toString('utf8') : '').slice(0, 2000);
      } catch (err) {
        if (isNetworkLikeError(err)) {
          sawNetworkError = true;
          lastNetworkError = err;
        }
      }
    }

    // Step 6: Six-category failure / login_needed classification (offline NEVER misclassified as paywall)
    const hasInstitutionConfig = Boolean(
      config.institution?.schoolName
      || config.institution?.libraryUrl
      || config.institution?.ezproxyPrefix
      || config.institution?.openUrlResolver,
    );
    const classified = classifyLiteratureFailure({
      error: sawNetworkError ? lastNetworkError : undefined,
      httpStatus: lastHttpStatus,
      responseText: lastResponseText,
      institutionConfigured: hasInstitutionConfig,
      institutionLoggedIn: hasInstitutionConfig && browserSessionReady,
    });

    if (classified.code === 'institution_login_needed') {
      return {
        status: 'login_needed',
        failureCode: classified.code,
        failureMessage: scrub(classified.message),
        ...pickMetadataFields(meta),
      };
    }

    return {
      status: 'failed',
      failureCode: classified.code,
      failureMessage: scrub(classified.message),
      ...pickMetadataFields(meta),
    };
  };
}
