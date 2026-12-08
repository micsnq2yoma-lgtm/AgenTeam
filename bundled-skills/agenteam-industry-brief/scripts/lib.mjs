// Industry Brief core: topic model, source adapters, normalization, dedup,
// keyword filtering and scoring. Zero dependencies; runs on the bundled
// Node.js v24 (and any Node >= 18 with global fetch). The Detector entry
// (collect.mjs) and the topic CLI (brief.mjs) are thin shells over this file.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

export const SKILL_NAME = 'agenteam-industry-brief';
export const TOPIC_SCHEMA_VERSION = 1;
export const SEEN_RETENTION_DAYS = 30;
export const MAX_CANDIDATES = 40;
export const MAX_SNIPPET_CHARS = 280;
export const MAX_QUERIES_PER_SOURCE = 4;
export const REQUEST_TIMEOUT_MS = 15_000;
export const EMPTY_MESSAGE = '今天没有新消息';
export const BRIEF_MARKER = '【行业简报】';

/** Sources a new topic gets unless it chooses otherwise. Google News and Reddit (rate-limited without OAuth) are opt-in. */
export const DEFAULT_SOURCES = Object.freeze(['bing', 'gdelt', 'hn']);
export const ALL_SOURCES = Object.freeze(['bing', 'gdelt', 'hn', 'reddit', 'github', 'arxiv', 'googleNews']);

/** Relative trust per source kind; user RSS is chosen deliberately so ranks highest. */
const SOURCE_WEIGHT = {
  bing: 1.0, googleNews: 1.0, gdelt: 0.8, hn: 0.9, reddit: 0.6, github: 0.55, arxiv: 0.7, rss: 1.1,
};

const TRACKING_PARAMS = new Set([
  'fbclid', 'gclid', 'dclid', 'msclkid', 'yclid', 'igshid', 'mc_cid', 'mc_eid', 'spm', 'from',
  'ref', 'ref_src', 'ref_url', 'share', 'share_source', 'share_medium', 'scene', 'srcid',
  'cmpid', 'ocid', 'cvid', 'ei', 'feature', 'si',
]);

// ---------------------------------------------------------------------------
// Small text helpers
// ---------------------------------------------------------------------------

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };

export function decodeEntities(text) {
  return String(text ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

export function stripTags(html) {
  return decodeEntities(String(html ?? '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'))
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function hasCjk(text) {
  return /[぀-ヿ㐀-鿿가-힯]/u.test(String(text));
}

function clip(text, max) {
  const value = String(text ?? '').trim();
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function hashOf(value, length = 12) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, length);
}

// ---------------------------------------------------------------------------
// Feed parsing (RSS 2.0 / Atom), regex-based on purpose: no XML dependency.
// ---------------------------------------------------------------------------

function tagContent(block, name) {
  const re = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i');
  const match = block.match(re);
  return match ? match[1] : '';
}

function atomLink(block) {
  const links = [...block.matchAll(/<link\b([^>]*?)\/?>/gi)].map((m) => m[1]);
  const pick = links.find((attrs) => /rel=["']alternate["']/i.test(attrs))
    ?? links.find((attrs) => !/rel=/i.test(attrs))
    ?? links[0];
  const href = pick?.match(/href=["']([^"']+)["']/i);
  return href ? decodeEntities(href[1]) : '';
}

export function parseFeed(xml) {
  const text = String(xml ?? '');
  const items = [];
  for (const match of text.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const block = match[1];
    items.push({
      title: stripTags(tagContent(block, 'title')),
      link: stripTags(tagContent(block, 'link')) || stripTags(tagContent(block, 'guid')),
      publishedAt: parseDate(stripTags(tagContent(block, 'pubDate')) || stripTags(tagContent(block, 'dc:date'))),
      summary: stripTags(tagContent(block, 'description')),
      publisher: stripTags(tagContent(block, 'source')),
    });
  }
  for (const match of text.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const block = match[1];
    items.push({
      title: stripTags(tagContent(block, 'title')),
      link: atomLink(block),
      publishedAt: parseDate(stripTags(tagContent(block, 'published')) || stripTags(tagContent(block, 'updated'))),
      summary: stripTags(tagContent(block, 'summary') || tagContent(block, 'content')),
      publisher: stripTags(tagContent(tagContent(block, 'author'), 'name')),
    });
  }
  return items.filter((item) => item.title && item.link);
}

/** Returns an ISO string or null. Accepts RFC 822, ISO 8601 and GDELT `YYYYMMDDTHHMMSSZ`. */
export function parseDate(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') {
    const ms = value < 1e12 ? value * 1000 : value;
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  const raw = String(value).trim();
  const gdelt = raw.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
  const ms = gdelt
    ? Date.UTC(+gdelt[1], +gdelt[2] - 1, +gdelt[3], +gdelt[4], +gdelt[5], +gdelt[6])
    : Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// ---------------------------------------------------------------------------
// URL normalization and identity
// ---------------------------------------------------------------------------

/** Aggregator redirect links carry the publisher URL in a query parameter. */
export function unwrapRedirect(link) {
  try {
    const url = new URL(link);
    if (/(^|\.)bing\.com$/i.test(url.hostname)) {
      const target = url.searchParams.get('url');
      if (target && /^https?:\/\//i.test(target)) return target;
    }
    return link;
  } catch {
    return link;
  }
}

export function normalizeUrl(link) {
  try {
    const url = new URL(unwrapRedirect(String(link).trim()));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.hash = '';
    url.hostname = url.hostname.toLowerCase();
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase().startsWith('utm_') || TRACKING_PARAMS.has(key.toLowerCase())) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    let out = url.toString();
    if (url.pathname !== '/' && out.endsWith('/') && !url.search) out = out.slice(0, -1);
    return out;
  } catch {
    return null;
  }
}

export function domainOf(link) {
  try {
    return new URL(link).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Identity used for cross-run "already seen": scheme-less, www-less normalized URL. */
export function urlKey(normalized) {
  return `u:${hashOf(String(normalized).replace(/^https?:\/\/(www\.)?/i, ''), 16)}`;
}

export function normalizeTitle(title) {
  return String(title ?? '')
    .toLowerCase()
    // Trailing " - Publisher" / " | Publisher" suffixes differ across aggregators.
    .replace(/\s+[-|–—_]\s+[^-|–—_]{1,40}$/u, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

export function titleKey(title) {
  const norm = normalizeTitle(title);
  return norm.length >= 6 ? `t:${hashOf(norm, 16)}` : null;
}

function bigrams(text) {
  const set = new Set();
  for (let i = 0; i < text.length - 1; i += 1) set.add(text.slice(i, i + 2));
  return set;
}

export function titleSimilarity(a, b) {
  const x = bigrams(normalizeTitle(a));
  const y = bigrams(normalizeTitle(b));
  if (x.size === 0 || y.size === 0) return 0;
  let shared = 0;
  for (const gram of x) if (y.has(gram)) shared += 1;
  return shared / (x.size + y.size - shared);
}

// ---------------------------------------------------------------------------
// Keyword rules: plain = any-of, +term = required, !term = excluded, /re/ = any-of pattern
// ---------------------------------------------------------------------------

export function parseKeywords(list) {
  const rules = { include: [], required: [], exclude: [], patterns: [] };
  for (const raw of list ?? []) {
    const term = String(raw).trim();
    if (!term) continue;
    if (term.startsWith('+') && term.length > 1) rules.required.push(term.slice(1).trim().toLowerCase());
    else if (term.startsWith('!') && term.length > 1) rules.exclude.push(term.slice(1).trim().toLowerCase());
    else if (/^\/.+\/[a-z]*$/i.test(term)) {
      const last = term.lastIndexOf('/');
      try {
        rules.patterns.push(new RegExp(term.slice(1, last), term.slice(last + 1).replace(/[gy]/g, '') || 'i'));
      } catch {
        throw new Error(`Invalid keyword pattern: ${term}`);
      }
    } else rules.include.push(term.toLowerCase());
  }
  return rules;
}

export function matchesRules(rules, text, mutedTerms = []) {
  const haystack = String(text ?? '').toLowerCase();
  if (rules.exclude.some((term) => haystack.includes(term))) return false;
  if (mutedTerms.some((term) => term && haystack.includes(String(term).toLowerCase()))) return false;
  if (rules.required.some((term) => !haystack.includes(term))) return false;
  if (rules.include.length === 0 && rules.patterns.length === 0) return true;
  return rules.include.some((term) => haystack.includes(term))
    || rules.patterns.some((re) => re.test(text));
}

/**
 * Search queries for one source. Each plain term becomes its own query with
 * the required terms appended. English-only sources skip CJK queries.
 */
export function searchQueries(rules, { allowCjk = true } = {}) {
  const queries = [];
  const required = rules.required.filter((t) => allowCjk || !hasCjk(t));
  if (!allowCjk && required.length !== rules.required.length) return [];
  const bases = rules.include.length > 0 ? rules.include : (required.length > 0 ? [''] : []);
  for (const base of bases) {
    if (!allowCjk && hasCjk(base)) continue;
    const q = [base, ...required].filter(Boolean).join(' ').trim();
    if (q && !queries.includes(q)) queries.push(q);
    if (queries.length >= MAX_QUERIES_PER_SOURCE) break;
  }
  return queries;
}

// ---------------------------------------------------------------------------
// Topic model
// ---------------------------------------------------------------------------

function cleanList(value, { lower = false, max = 50 } = {}) {
  const input = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,\n]/) : [];
  const out = [];
  for (const item of input) {
    let s = String(item).trim();
    if (!s) continue;
    if (lower) s = s.toLowerCase();
    if (!out.includes(s)) out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

function cleanDomain(value) {
  return String(value).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
}

export function newTopicId(now = Date.now()) {
  return `t${now.toString(36)}${Math.floor(Math.random() * 36 ** 4).toString(36).padStart(4, '0')}`;
}

export function isSafeTopicId(id) {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id);
}

/** Validates and normalizes a topic object; throws on invalid input. */
export function normalizeTopic(input, { now = new Date() } = {}) {
  const name = String(input?.name ?? '').trim();
  if (!name) throw new Error('Topic name is required');
  if (name.length > 60) throw new Error('Topic name must be at most 60 characters');
  const keywords = cleanList(input.keywords, { max: 40 });
  const rules = parseKeywords(keywords);
  if (rules.include.length === 0 && rules.required.length === 0 && rules.patterns.length === 0) {
    throw new Error('At least one include keyword is required');
  }
  const sources = cleanList(input.sources ?? DEFAULT_SOURCES);
  for (const s of sources) if (!ALL_SOURCES.includes(s)) throw new Error(`Unknown source: ${s}`);
  const rss = cleanList(input.rss, { max: 30 });
  for (const feed of rss) {
    if (!/^https?:\/\//i.test(feed)) throw new Error(`RSS feed must be an http(s) URL: ${feed}`);
  }
  if (sources.length === 0 && rss.length === 0) throw new Error('At least one source is required');
  const lang = input.lang === 'en' ? 'en' : 'zh';
  const maxItems = clampInt(input.maxItems, 3, 20, 10);
  const lookbackHours = clampInt(input.lookbackHours, 6, 168, 36);
  const fb = input.feedback ?? {};
  const id = input.id ?? newTopicId(now.getTime());
  if (!isSafeTopicId(id)) throw new Error(`Invalid topic id: ${id}`);
  return {
    schemaVersion: TOPIC_SCHEMA_VERSION,
    id,
    name,
    description: clip(input.description ?? '', 400),
    keywords,
    lang,
    sources,
    rss,
    maxItems,
    lookbackHours,
    feedback: {
      blockedDomains: cleanList(fb.blockedDomains, { lower: true }).map(cleanDomain).filter(Boolean),
      preferredDomains: cleanList(fb.preferredDomains, { lower: true }).map(cleanDomain).filter(Boolean),
      mutedTerms: cleanList(fb.mutedTerms, { lower: true }),
      boostedTerms: cleanList(fb.boostedTerms, { lower: true }),
    },
    taskId: typeof input.taskId === 'string' && input.taskId ? input.taskId : undefined,
    createdAt: input.createdAt ?? now.toISOString(),
    updatedAt: now.toISOString(),
    lastRunAt: input.lastRunAt,
    lastDeliveredAt: input.lastDeliveredAt,
  };
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

// ---------------------------------------------------------------------------
// Source adapters: each returns request descriptors plus a pure parser.
// ---------------------------------------------------------------------------

export function buildRequests(topic, { now = new Date() } = {}) {
  const rules = parseKeywords(topic.keywords);
  const zh = topic.lang === 'zh';
  const requests = [];
  const since = new Date(now.getTime() - topic.lookbackHours * 3600_000);
  const add = (source, url, parse, accept = 'application/json') => requests.push({ source, url, parse, accept });

  for (const source of topic.sources) {
    const cjkOk = source === 'bing' || source === 'googleNews' || source === 'gdelt';
    let queries = searchQueries(rules, { allowCjk: cjkOk });
    if (source === 'gdelt' && queries.length > 1) {
      // GDELT rate-limits to about one request per five seconds: one OR query.
      queries = [queries.map((q) => (/\s/.test(q) ? `"${q}"` : q)).join(' OR ')];
      queries[0] = `(${queries[0]})`;
    }
    for (const q of queries) {
      const eq = encodeURIComponent(q);
      if (source === 'bing') {
        // Bing redirects `mkt=zh-CN` RSS requests to its home page; setlang alone keeps the feed.
        add('bing', `https://www.bing.com/news/search?q=${eq}&format=RSS&qft=sortbydate%3d%221%22&setlang=${zh ? 'zh-hans' : 'en-us&mkt=en-US'}`, parseBingFeed, 'application/rss+xml');
      } else if (source === 'googleNews') {
        add('googleNews', `https://news.google.com/rss/search?q=${eq}+when:2d&${zh ? 'hl=zh-CN&gl=CN&ceid=CN:zh-Hans' : 'hl=en-US&gl=US&ceid=US:en'}`, parseGoogleNewsFeed, 'application/rss+xml');
      } else if (source === 'gdelt') {
        const term = q.startsWith('(') || !/\s/.test(q) ? q : `"${q}"`;
        const hours = Math.min(72, topic.lookbackHours);
        add('gdelt', `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(term)}&mode=artlist&format=json&maxrecords=50&sort=datedesc&timespan=${hours}h`, parseGdelt);
      } else if (source === 'hn') {
        add('hn', `https://hn.algolia.com/api/v1/search_by_date?query=${eq}&tags=story&hitsPerPage=40&numericFilters=created_at_i%3E${Math.floor(since.getTime() / 1000)}`, parseHn);
      } else if (source === 'reddit') {
        add('reddit', `https://www.reddit.com/search.rss?q=${eq}&sort=new&t=week&limit=40`, parseRedditFeed, 'application/atom+xml');
      } else if (source === 'github') {
        add('github', `https://api.github.com/search/repositories?q=${encodeURIComponent(`${q} pushed:>${since.toISOString().slice(0, 10)}`)}&sort=stars&order=desc&per_page=20`, parseGithub, 'application/vnd.github+json');
      } else if (source === 'arxiv') {
        add('arxiv', `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(`all:"${q}"`)}&sortBy=submittedDate&sortOrder=descending&max_results=30`, parseArxivFeed, 'application/atom+xml');
      }
    }
  }
  for (const feed of topic.rss ?? []) add('rss', feed, parseGenericFeed, 'application/rss+xml, application/atom+xml, text/xml');
  return requests;
}

function item(source, fields) {
  return { source, title: fields.title, link: fields.link, publishedAt: fields.publishedAt ?? null, summary: fields.summary ?? '', publisher: fields.publisher ?? '', popularity: fields.popularity ?? 0 };
}

export function parseBingFeed(body) {
  return parseFeed(body).map((it) => item('bing', { ...it, link: unwrapRedirect(it.link) }));
}

export function parseGoogleNewsFeed(body) {
  return parseFeed(body).map((it) => {
    const m = it.title.match(/^(.*)\s+-\s+([^-]{1,60})$/);
    return item('googleNews', { ...it, title: m ? m[1] : it.title, publisher: it.publisher || (m ? m[2] : ''), summary: '' });
  });
}

export function parseGenericFeed(body) {
  return parseFeed(body).map((it) => item('rss', it));
}

export function parseRedditFeed(body) {
  return parseFeed(body).map((it) => item('reddit', { ...it, summary: clip(it.summary, 400) }));
}

export function parseArxivFeed(body) {
  return parseFeed(body).map((it) => item('arxiv', { ...it, publisher: 'arXiv' }));
}

export function parseGdelt(body) {
  const data = typeof body === 'string' ? (body.trim() ? JSON.parse(body) : {}) : body;
  return (data?.articles ?? []).map((a) => item('gdelt', {
    title: String(a.title ?? '').trim(), link: a.url, publishedAt: parseDate(a.seendate), publisher: a.domain ?? '',
  }));
}

export function parseHn(body) {
  const data = typeof body === 'string' ? JSON.parse(body) : body;
  return (data?.hits ?? []).map((h) => item('hn', {
    title: String(h.title ?? '').trim(),
    link: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
    publishedAt: parseDate(h.created_at_i ?? h.created_at),
    publisher: 'Hacker News',
    popularity: Number(h.points) || 0,
  }));
}

export function parseGithub(body) {
  const data = typeof body === 'string' ? JSON.parse(body) : body;
  return (data?.items ?? []).map((r) => item('github', {
    title: `${r.full_name}${r.description ? `: ${r.description}` : ''}`,
    link: r.html_url,
    publishedAt: parseDate(r.pushed_at),
    summary: r.description ?? '',
    publisher: 'GitHub',
    popularity: Number(r.stargazers_count) || 0,
  }));
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

/** Fetch one request with timeout; returns {items} or {error}. */
export async function runRequest(request, { fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(request.url, {
      signal: controller.signal,
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; IndustryBrief/1.0)', accept: request.accept },
      redirect: 'follow',
    });
    if (!response.ok) return { error: `HTTP ${response.status}` };
    const body = await response.text();
    if (body.length > 5_000_000) return { error: 'response too large' };
    return { items: request.parse(body) };
  } catch (error) {
    return { error: error?.name === 'AbortError' ? 'timeout' : String(error?.message ?? error).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let next = 0;
  async function worker() {
    while (next < list.length) {
      const index = next;
      next += 1;
      out[index] = await fn(list[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
  return out;
}

export async function fetchAll(topic, { fetchImpl, now = new Date(), concurrency = 6 } = {}) {
  const requests = buildRequests(topic, { now });
  const results = await mapLimit(requests, concurrency, (req) => runRequest(req, { fetchImpl }));
  const items = [];
  const perSource = {};
  for (let i = 0; i < requests.length; i += 1) {
    const { source } = requests[i];
    perSource[source] ??= { requests: 0, failed: 0, items: 0, errors: [] };
    perSource[source].requests += 1;
    const r = results[i];
    if (r.error) {
      perSource[source].failed += 1;
      if (perSource[source].errors.length < 3) perSource[source].errors.push(r.error);
    } else {
      perSource[source].items += r.items.length;
      items.push(...r.items);
    }
  }
  return { items, perSource, requestCount: requests.length };
}

function scoreCluster(cluster, topic, rules, now) {
  const lead = cluster.lead;
  const ageHours = lead.publishedAt ? Math.max(0, (now.getTime() - Date.parse(lead.publishedAt)) / 3600_000) : topic.lookbackHours / 2;
  const freshness = Math.exp(-ageHours / 24);
  const weight = Math.max(...cluster.members.map((m) => SOURCE_WEIGHT[m.source] ?? 0.7));
  const crossSource = new Set(cluster.members.map((m) => m.source)).size;
  const domains = new Set(cluster.members.map((m) => domainOf(m.link)));
  const title = lead.title.toLowerCase();
  const titleHits = rules.include.filter((t) => title.includes(t)).length + rules.patterns.filter((re) => re.test(lead.title)).length;
  const popularity = Math.max(...cluster.members.map((m) => m.popularity || 0));
  let score = weight * (0.35 + freshness) * (1 + 0.45 * (crossSource - 1) + 0.15 * (domains.size - 1));
  score *= 1 + 0.25 * Math.min(titleHits, 3);
  if (popularity > 0) score *= 1 + Math.min(0.4, Math.log10(1 + popularity) / 8);
  const text = `${lead.title} ${lead.summary}`.toLowerCase();
  if (topic.feedback.boostedTerms.some((t) => text.includes(t))) score *= 1.4;
  if ([...domains].some((d) => topic.feedback.preferredDomains.some((p) => d === p || d.endsWith(`.${p}`)))) score *= 1.5;
  return Math.round(score * 1000) / 1000;
}

/**
 * Turn raw items into ranked candidates. `seen` is a Set of url/title keys
 * already offered on earlier runs; `carryOver` are unacknowledged candidates
 * from the previous run that must be offered again.
 *
 * @param {Array<Record<string, any>>} rawItems
 * @param {Record<string, any>} topic
 * @param {{ now?: Date, seen?: Set<string>, carryOver?: Array<Record<string, any>> }} [options]
 * @returns {{ candidates: Array<Record<string, any>>, stats: Record<string, number> }}
 */
export function rankCandidates(rawItems, topic, { now = new Date(), seen = new Set(), carryOver = [] } = {}) {
  const rules = parseKeywords(topic.keywords);
  const cutoff = now.getTime() - topic.lookbackHours * 3600_000;
  const stats = { fetched: rawItems.length, invalid: 0, stale: 0, blocked: 0, unmatched: 0, seen: 0, clusters: 0 };
  const accepted = [];
  for (const raw of rawItems) {
    const link = normalizeUrl(raw.link);
    const title = clip(stripTags(raw.title), 300);
    if (!link || !title) { stats.invalid += 1; continue; }
    if (raw.publishedAt && Date.parse(raw.publishedAt) < cutoff) { stats.stale += 1; continue; }
    if (raw.publishedAt && Date.parse(raw.publishedAt) > now.getTime() + 6 * 3600_000) { stats.invalid += 1; continue; }
    const domain = domainOf(link);
    if (topic.feedback.blockedDomains.some((d) => domain === d || domain.endsWith(`.${d}`))) { stats.blocked += 1; continue; }
    if (!matchesRules(rules, `${title} ${raw.summary ?? ''}`, topic.feedback.mutedTerms)) { stats.unmatched += 1; continue; }
    const keys = [urlKey(link), titleKey(title)].filter(Boolean);
    if (keys.some((k) => seen.has(k))) { stats.seen += 1; continue; }
    accepted.push({ ...raw, link, title, domain, keys, summary: clip(stripTags(raw.summary), MAX_SNIPPET_CHARS) });
  }

  // Cluster near-duplicates across sources: same URL key or similar titles.
  const clusters = [];
  for (const entry of accepted) {
    const hit = clusters.find((c) => c.keys.has(entry.keys[0])
      || (entry.keys[1] && c.keys.has(entry.keys[1]))
      || titleSimilarity(c.lead.title, entry.title) >= 0.6);
    if (hit) {
      hit.members.push(entry);
      for (const k of entry.keys) hit.keys.add(k);
      if (!hit.lead.summary && entry.summary) hit.lead.summary = entry.summary;
      if (!hit.lead.publishedAt && entry.publishedAt) hit.lead.publishedAt = entry.publishedAt;
    } else {
      clusters.push({ lead: { ...entry }, members: [entry], keys: new Set(entry.keys) });
    }
  }
  stats.clusters = clusters.length;

  const ranked = clusters
    .map((c) => ({ c, score: scoreCluster(c, topic, rules, now) }))
    .sort((a, b) => b.score - a.score);

  const candidates = [];
  const carryKeys = new Set();
  for (const prev of carryOver) {
    if (prev.publishedAt && Date.parse(prev.publishedAt) < cutoff) continue;
    for (const k of prev.keys ?? []) carryKeys.add(k);
    candidates.push({ ...prev, carried: true });
  }
  for (const { c, score } of ranked) {
    if (candidates.length >= MAX_CANDIDATES) break;
    if ([...c.keys].some((k) => carryKeys.has(k))) continue;
    candidates.push({
      title: c.lead.title,
      url: c.lead.link,
      domain: c.lead.domain,
      publisher: c.lead.publisher || c.lead.domain,
      publishedAt: c.lead.publishedAt,
      snippet: c.lead.summary,
      sources: [...new Set(c.members.map((m) => m.source))],
      related: c.members.slice(1, 4).map((m) => m.link).filter((l) => l !== c.lead.link),
      score,
      keys: [...c.keys],
    });
  }
  candidates.splice(MAX_CANDIDATES);
  candidates.forEach((cand, i) => { cand.id = `c${i + 1}`; });
  return { candidates, stats };
}

// ---------------------------------------------------------------------------
// Persistent per-topic state
// ---------------------------------------------------------------------------

export function topicsDir(dataRoot) {
  return join(dataRoot, 'topics');
}

export function topicDir(dataRoot, id) {
  if (!isSafeTopicId(id)) throw new Error(`Invalid topic id: ${id}`);
  return join(topicsDir(dataRoot), id);
}

export function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback;
    throw new Error(`Cannot read ${path}: ${error.message}`);
  }
}

/** Atomic write: temp file + rename, so a crash never leaves half a JSON file. */
export function writeJson(path, value) {
  const dir = path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')));
  mkdirSync(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

export function loadTopic(dataRoot, id) {
  const topic = readJson(join(topicDir(dataRoot, id), 'topic.json'), null);
  if (!topic) throw new Error(`Topic not found: ${id}`);
  return topic;
}

export function saveTopic(dataRoot, topic) {
  writeJson(join(topicDir(dataRoot, topic.id), 'topic.json'), topic);
}

export function listTopics(dataRoot) {
  const dir = topicsDir(dataRoot);
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    if (!isSafeTopicId(name)) continue;
    const topic = readJson(join(dir, name, 'topic.json'), null);
    if (topic) out.push(topic);
  }
  return out;
}

export function deleteTopic(dataRoot, id) {
  rmSync(topicDir(dataRoot, id), { recursive: true, force: true });
}

/** seen.json: { [key]: lastSeenEpochMs }, pruned to SEEN_RETENTION_DAYS. */
export function loadSeen(dataRoot, id, now = new Date()) {
  const raw = readJson(join(topicDir(dataRoot, id), 'seen.json'), {});
  const floor = now.getTime() - SEEN_RETENTION_DAYS * 86_400_000;
  const map = new Map();
  for (const [k, v] of Object.entries(raw ?? {})) if (typeof v === 'number' && v >= floor) map.set(k, v);
  return map;
}

export function saveSeen(dataRoot, id, map) {
  writeJson(join(topicDir(dataRoot, id), 'seen.json'), Object.fromEntries(map));
}

export function loadPending(dataRoot, id) {
  return readJson(join(topicDir(dataRoot, id), 'pending.json'), null);
}

export function savePending(dataRoot, id, pending) {
  writeJson(join(topicDir(dataRoot, id), 'pending.json'), pending);
}

// ---------------------------------------------------------------------------
// Detector protocol v1
// ---------------------------------------------------------------------------

export function localDate(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function candidateLine(c) {
  const when = c.publishedAt ? c.publishedAt.slice(0, 16).replace('T', ' ') : '';
  const src = c.sources.length > 1 ? ` · ${c.sources.length} 个来源` : '';
  return `[${c.id}] ${c.title}\n  ${c.publisher}${when ? ` · ${when}Z` : ''}${src}\n  ${c.url}${c.snippet ? `\n  ${c.snippet}` : ''}`;
}

function fitText(lines, maxBytes) {
  let out = '';
  for (const line of lines) {
    const next = out ? `${out}\n${line}` : line;
    if (Buffer.byteLength(next, 'utf8') > maxBytes) break;
    out = next;
  }
  return out;
}

/** Strip internal keys before handing candidates to the AI. */
function publicCandidate(c) {
  const { keys: _keys, ...rest } = c;
  return rest;
}

export function buildActivation({ topic, candidates, stats, now = new Date() }) {
  const date = localDate(now);
  const empty = candidates.length === 0;
  const fingerprint = empty ? 'empty' : hashOf(candidates.map((c) => c.url).join('\n'), 10);
  const summary = empty
    ? `${topic.name}：${EMPTY_MESSAGE}`
    : `${topic.name}：${candidates.length} 条候选新闻`;
  let data = {
    topicId: topic.id,
    topicName: topic.name,
    date,
    empty,
    maxItems: topic.maxItems,
    candidates: candidates.map(publicCandidate),
    stats,
  };
  // handoff total is capped at 128 KiB: trim snippets, then candidates.
  while (Buffer.byteLength(JSON.stringify(data), 'utf8') > 100_000 && data.candidates.length > 0) {
    data = { ...data, candidates: data.candidates.slice(0, -1).map((c) => ({ ...c, snippet: clip(c.snippet, 120), related: [] })) };
  }
  return {
    protocolVersion: 1,
    control: {
      decision: 'activate',
      reason: empty
        ? { code: 'no_news', message: `No new items for ${topic.id}` }
        : { code: 'candidates_ready', message: `${candidates.length} candidates for ${topic.id}` },
      event: { id: `brief-${topic.id}-${date}-${fingerprint}`, kind: 'industry-brief.daily', occurredAt: now.toISOString() },
    },
    handoff: {
      summary,
      text: empty ? EMPTY_MESSAGE : fitText(data.candidates.map(candidateLine), 30_000),
      data,
    },
  };
}

// ---------------------------------------------------------------------------
// One collection run (shared by the Detector and the dry-run preview)
// ---------------------------------------------------------------------------

export async function collectTopic(dataRoot, topicId, { now = new Date(), fetchImpl, commit = true } = {}) {
  const topic = loadTopic(dataRoot, topicId);
  const seenMap = loadSeen(dataRoot, topicId, now);
  const pending = loadPending(dataRoot, topicId);
  const carryOver = pending && !pending.acknowledgedAt ? pending.candidates ?? [] : [];
  const carryKeys = new Set(carryOver.flatMap((c) => c.keys ?? []));
  // Unacknowledged items stay out of "seen" so they are offered again, not dropped.
  const seen = new Set([...seenMap.keys()].filter((k) => !carryKeys.has(k)));

  const { items, perSource, requestCount } = await fetchAll(topic, { fetchImpl, now });
  const sourcesFailed = Object.values(perSource).filter((s) => s.failed === s.requests).length;
  if (requestCount > 0 && Object.values(perSource).every((s) => s.failed === s.requests)) {
    const detail = Object.entries(perSource).map(([k, s]) => `${k}: ${s.errors.join('; ')}`).join(' | ');
    const error = new Error(`All sources failed (${detail})`);
    error.code = 'ALL_SOURCES_FAILED';
    throw error;
  }
  const { candidates, stats } = rankCandidates(items, topic, { now, seen, carryOver });
  const fullStats = {
    ...stats,
    requests: requestCount,
    sourcesFailed,
    sourceErrors: Object.fromEntries(Object.entries(perSource).filter(([, s]) => s.failed > 0).map(([k, s]) => [k, s.errors])),
  };

  if (commit) {
    const stamp = now.getTime();
    for (const c of candidates) for (const k of c.keys) seenMap.set(k, stamp);
    saveSeen(dataRoot, topicId, seenMap);
    savePending(dataRoot, topicId, { date: localDate(now), createdAt: now.toISOString(), candidates, acknowledgedAt: null });
    saveTopic(dataRoot, { ...topic, lastRunAt: now.toISOString() });
  }
  return { topic, candidates, stats: fullStats };
}

/**
 * Node's fetch ignores HTTP(S)_PROXY unless NODE_USE_ENV_PROXY is set at
 * startup (Node >= 24.5 / 22.21). When AgenTeam injected a proxy, re-run this
 * script once with that switch. Returns the child's exit status, or null when
 * no re-exec was needed.
 */
export function reexecWithEnvProxy() {
  const env = process.env;
  const proxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
  if (!proxy || env.NODE_USE_ENV_PROXY) return null;
  const [major, minor] = process.versions.node.split('.').map(Number);
  const supported = major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21);
  if (!supported) return null;
  const child = spawnSync(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
    stdio: 'inherit',
    env: { ...env, NODE_USE_ENV_PROXY: '1' },
  });
  return child.status ?? 1;
}
