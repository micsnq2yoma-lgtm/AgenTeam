// Industry Brief text helpers: entity decoding, feed parsing, dates, URL
// identity and keyword rules. Dependency-free and side-effect free so every
// other module (lib.mjs, sources.mjs) can import it without import cycles.

import { createHash } from 'node:crypto';

export const MAX_QUERIES_PER_SOURCE = 4;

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

export function clip(text, max) {
  const value = String(text ?? '').trim();
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

export function hashOf(value, length = 12) {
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
