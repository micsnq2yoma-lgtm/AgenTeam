// Industry Brief core: topic model, pipeline (fetch, normalize, dedup,
// keyword filter, score), per-topic state and the Detector protocol. Zero
// dependencies; runs on the bundled Node.js v24 (and any Node >= 18 with
// global fetch). Sources and their parsers live in sources.mjs; text helpers
// in text.mjs. The Detector entry (collect.mjs) and the topic CLI (brief.mjs)
// are thin shells over this file.

import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import {
  ALL_SOURCES, DEFAULT_SOURCES, RETIRED_SOURCES, MAX_APIS, MAX_FOLLOWS, MAX_PAGES, SOURCE_WEIGHT, buildRequests,
  compileUserPattern, parseFollow, sourceById,
} from './sources.mjs';
import {
  clip, domainOf, hashOf, matchesRules, normalizeUrl, parseKeywords, stripTags, titleKey,
  titleSimilarity, urlKey,
} from './text.mjs';

export * from './text.mjs';
export {
  ALL_SOURCES, DEFAULT_SOURCES, SOURCE_CATALOG, buildRequests, parseArxivFeed, parseBingFeed,
  parseGdelt, parseGenericFeed, parseGithub, parseGoogleNewsFeed, parseHn, parseRedditFeed,
} from './sources.mjs';

export const SKILL_NAME = 'agenteam-industry-brief';
/** v2 adds follow / pages / apis and the catalog source ids; v1 topics stay valid. */
export const TOPIC_SCHEMA_VERSION = 2;
export const SEEN_RETENTION_DAYS = 30;
export const DEFAULT_MAX_ITEMS = 15;
export const MAX_CANDIDATES = 40;
export const MAX_SNIPPET_CHARS = 280;
export const REQUEST_TIMEOUT_MS = 15_000;
/** Provider calls go through AgenTeam, which applies the provider's own (longer) timeout. */
export const PROVIDER_TIMEOUT_MS = 45_000;
export const EMPTY_MESSAGE = '今天没有新消息';
export const BRIEF_MARKER = '【行业简报】';
const MAX_TRENDING = 8;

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
  // Retired sources are dropped instead of rejected so existing topics keep running.
  const sources = cleanList(input.sources ?? DEFAULT_SOURCES).filter((s) => !RETIRED_SOURCES.has(s));
  for (const s of sources) if (!ALL_SOURCES.includes(s)) throw new Error(`Unknown source: ${s}`);
  const rss = cleanList(input.rss, { max: 30 });
  for (const feed of rss) {
    if (!/^https?:\/\//i.test(feed)) throw new Error(`RSS feed must be an http(s) URL: ${feed}`);
  }
  const follow = [];
  for (const raw of cleanList(input.follow, { max: MAX_FOLLOWS })) {
    // WeChat follows by gh_ original ID were only reachable through TikHub, which no longer serves WeChat.
    if (/^wechat:\s*gh_/i.test(raw)) continue;
    const { platform, handle } = parseFollow(raw);
    const value = `${platform}:${handle}`;
    if (!follow.includes(value)) follow.push(value);
  }
  const pages = normalizeEntries(input.pages, MAX_PAGES, 'page', (p) => {
    if (p.linkPattern !== undefined) compileUserPattern(p.linkPattern);
    return { url: p.url, label: clip(p.label ?? '', 40), ...(p.linkPattern ? { linkPattern: String(p.linkPattern) } : {}) };
  });
  const apis = normalizeEntries(input.apis, MAX_APIS, 'api', (a) => {
    for (const key of ['items', 'title', 'link']) {
      if (typeof a[key] !== 'string' || !a[key].trim()) throw new Error(`API source needs a "${key}" path: ${a.url}`);
    }
    const out = { url: a.url, label: clip(a.label ?? '', 40), items: a.items.trim(), title: a.title.trim(), link: a.link.trim() };
    if (typeof a.date === 'string' && a.date.trim()) out.date = a.date.trim();
    if (typeof a.summary === 'string' && a.summary.trim()) out.summary = a.summary.trim();
    return out;
  });
  if (sources.length === 0 && rss.length === 0 && follow.length === 0 && pages.length === 0 && apis.length === 0) {
    throw new Error('At least one source is required');
  }
  if (sources.every((s) => sourceById(s)?.participation === 'hot_signal') && rss.length + follow.length + pages.length + apis.length === 0) {
    throw new Error('Hot lists only add heat; pick at least one news source too');
  }
  const lang = input.lang === 'en' ? 'en' : 'zh';
  const maxItems = clampInt(input.maxItems, 3, 20, DEFAULT_MAX_ITEMS);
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
    follow,
    pages,
    apis,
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

function normalizeEntries(value, max, kind, fn) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${kind}s must be a list`);
  if (value.length > max) throw new Error(`At most ${max} ${kind} sources`);
  return value.map((entry) => {
    if (!entry || typeof entry !== 'object' || typeof entry.url !== 'string' || !/^https?:\/\//i.test(entry.url)) {
      throw new Error(`Each ${kind} source needs an http(s) "url"`);
    }
    return fn(entry);
  });
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

/**
 * Fetch one request with timeout; returns {items} or {error}.
 * @param {Record<string, any>} request
 * @param {{ fetchImpl?: (url: string, init?: any) => Promise<any>, timeoutMs?: number, grant?: Record<string, any> | null }} [options]
 * @returns {Promise<Record<string, any>>}
 */
export async function runRequest(request, { fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS, grant = null } = {}) {
  if (request.kind === 'provider') return runProviderRequest(request, { fetchImpl, grant });
  return runHttp(request.url, request.accept, request.parse, { fetchImpl, timeoutMs });
}

async function runHttp(url, accept, parse, { fetchImpl, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      signal: controller.signal,
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; IndustryBrief/2.0)', accept },
      redirect: 'follow',
    });
    if (!response.ok) return { error: `HTTP ${response.status}` };
    const body = await response.text();
    if (body.length > 5_000_000) return { error: 'response too large' };
    return { items: parse(body) };
  } catch (error) {
    return { error: error?.name === 'AbortError' ? 'timeout' : String(error?.message ?? error).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A credentialed request goes to AgenTeam's loopback proxy with the run's
 * grant; the key never enters this process. The first choice whose provider
 * the grant covers wins (e.g. X: twitterapi.io before SocialData).
 */
async function runProviderRequest(request, { fetchImpl, grant }) {
  const connected = new Set(grant?.providers ?? []);
  const choice = request.choices.find((c) => connected.has(c.provider));
  if (!choice || !grant?.endpoint || !grant?.token) {
    if (request.fallback) return runHttp(request.fallback.url, request.fallback.accept, request.fallback.parse, { fetchImpl, timeoutMs: REQUEST_TIMEOUT_MS });
    return { error: 'credential_missing', skipped: !grant };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
  try {
    const response = await fetchImpl(grant.endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'content-type': 'application/json', 'x-agenteam-source-grant': grant.token },
      body: JSON.stringify({ provider: choice.provider, endpoint: choice.endpoint, params: choice.params }),
    });
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { return { error: `proxy HTTP ${response.status}` }; }
    if (!response.ok || body?.ok !== true) return { error: String(body?.code ?? `proxy HTTP ${response.status}`) };
    return { items: choice.parse(body.data), provider: choice.provider };
  } catch (error) {
    return { error: error?.name === 'AbortError' ? 'timeout' : 'proxy_unreachable' };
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

export async function fetchAll(topic, { fetchImpl, now = new Date(), concurrency = 6, grant = null } = {}) {
  const requests = buildRequests(topic, { now });
  const results = await mapLimit(requests, concurrency, (req) => runRequest(req, { fetchImpl, grant }));
  const items = [];
  const hotItems = [];
  const perSource = {};
  const skipped = new Set();
  let counted = 0;
  for (let i = 0; i < requests.length; i += 1) {
    const { source, participation, follow } = requests[i];
    const r = results[i];
    if (r.skipped) { skipped.add(source); continue; }
    counted += 1;
    perSource[source] ??= { requests: 0, failed: 0, items: 0, errors: [] };
    perSource[source].requests += 1;
    if (r.error) {
      perSource[source].failed += 1;
      if (perSource[source].errors.length < 3 && !perSource[source].errors.includes(r.error)) perSource[source].errors.push(r.error);
    } else {
      perSource[source].items += r.items.length;
      const tagged = follow ? r.items.map((it) => ({ ...it, follow: true })) : r.items;
      (participation === 'hot_signal' ? hotItems : items).push(...tagged);
    }
  }
  return { items, hotItems, perSource, requestCount: counted, skipped: [...skipped] };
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
 * @param {{ now?: Date, seen?: Set<string>, carryOver?: Array<Record<string, any>>, hotItems?: Array<Record<string, any>> }} [options]
 * @returns {{ candidates: Array<Record<string, any>>, stats: Record<string, number>, trending: Array<Record<string, any>> }}
 */
export function rankCandidates(rawItems, topic, { now = new Date(), seen = new Set(), carryOver = [], hotItems = [] } = {}) {
  const rules = parseKeywords(topic.keywords);
  // Followed accounts are explicit choices: they skip the include terms but
  // still honor required (+) and excluded (!) terms and muted feedback.
  const followRules = { ...rules, include: [], patterns: [] };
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
    if (!matchesRules(raw.follow ? followRules : rules, `${title} ${raw.summary ?? ''}`, topic.feedback.mutedTerms)) { stats.unmatched += 1; continue; }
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

  // Hot lists only add heat: entries matching the topic become `trending`,
  // and clusters that echo one rank higher. They never become candidates.
  const trending = [];
  const trendingTitles = new Set();
  for (const h of hotItems) {
    const title = clip(stripTags(h.title), 120);
    if (!title || trendingTitles.has(title) || !matchesRules(rules, title, topic.feedback.mutedTerms)) continue;
    trendingTitles.add(title);
    trending.push({ title, source: h.source, url: normalizeUrl(h.link) ?? '', heat: String(h.heat ?? '') });
    if (trending.length >= MAX_TRENDING) break;
  }
  stats.trending = trending.length;
  const echoesTrend = (lead) => trending.some((t) => titleSimilarity(t.title, lead.title) >= 0.3
    || rules.include.some((k) => t.title.toLowerCase().includes(k) && lead.title.toLowerCase().includes(k)));

  const ranked = clusters
    .map((c) => {
      const hotHit = trending.length > 0 && echoesTrend(c.lead);
      const base = scoreCluster(c, topic, rules, now);
      return { c, hotHit, score: hotHit ? Math.round(base * 1.3 * 1000) / 1000 : base };
    })
    .sort((a, b) => b.score - a.score);

  const candidates = [];
  const carryKeys = new Set();
  for (const prev of carryOver) {
    if (prev.publishedAt && Date.parse(prev.publishedAt) < cutoff) continue;
    for (const k of prev.keys ?? []) carryKeys.add(k);
    candidates.push({ ...prev, carried: true });
  }
  for (const { c, score, hotHit } of ranked) {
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
      ...(hotHit ? { trending: true } : {}),
      keys: [...c.keys],
    });
  }
  candidates.splice(MAX_CANDIDATES);
  candidates.forEach((cand, i) => { cand.id = `c${i + 1}`; });
  return { candidates, stats, trending };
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
  const src = `${c.sources.length > 1 ? ` · ${c.sources.length} 个来源` : ''}${c.trending ? ' · 热榜' : ''}`;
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

export function buildActivation({ topic, candidates, stats, trending = [], now = new Date() }) {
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
    ...(trending.length > 0 ? { trending } : {}),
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
      text: empty ? EMPTY_MESSAGE : fitText([
        ...data.candidates.map(candidateLine),
        ...(trending.length > 0 ? ['热榜相关：', ...trending.map((t) => `  ${t.title}（${t.source}${t.heat ? ` · ${t.heat}` : ''}）`)] : []),
      ], 30_000),
      data,
    },
  };
}

// ---------------------------------------------------------------------------
// One collection run (shared by the Detector and the dry-run preview)
// ---------------------------------------------------------------------------

export async function collectTopic(dataRoot, topicId, { now = new Date(), fetchImpl, commit = true, grant = null } = {}) {
  const topic = loadTopic(dataRoot, topicId);
  const seenMap = loadSeen(dataRoot, topicId, now);
  const pending = loadPending(dataRoot, topicId);
  const carryOver = pending && !pending.acknowledgedAt ? pending.candidates ?? [] : [];
  const carryKeys = new Set(carryOver.flatMap((c) => c.keys ?? []));
  // Unacknowledged items stay out of "seen" so they are offered again, not dropped.
  const seen = new Set([...seenMap.keys()].filter((k) => !carryKeys.has(k)));

  const { items, hotItems, perSource, requestCount, skipped } = await fetchAll(topic, { fetchImpl, now, grant });
  const sourcesFailed = Object.values(perSource).filter((s) => s.failed === s.requests).length;
  // Hot lists alone cannot make a brief, so they do not count as a working source.
  const editorial = Object.entries(perSource).filter(([k]) => sourceById(k)?.participation !== 'hot_signal');
  if (editorial.length > 0 && editorial.every(([, s]) => s.failed === s.requests)) {
    const detail = editorial.map(([k, s]) => `${k}: ${s.errors.join('; ')}`).join(' | ');
    const error = new Error(`All sources failed (${detail})`);
    error.code = 'ALL_SOURCES_FAILED';
    throw error;
  }
  const { candidates, stats, trending } = rankCandidates(items, topic, { now, seen, carryOver, hotItems });
  const fullStats = {
    ...stats,
    requests: requestCount,
    sourcesFailed,
    ...(skipped.length > 0 ? { skippedSources: skipped } : {}),
    sourceErrors: Object.fromEntries(Object.entries(perSource).filter(([, s]) => s.failed > 0).map(([k, s]) => [k, s.errors])),
  };

  if (commit) {
    const stamp = now.getTime();
    for (const c of candidates) for (const k of c.keys) seenMap.set(k, stamp);
    saveSeen(dataRoot, topicId, seenMap);
    savePending(dataRoot, topicId, { date: localDate(now), createdAt: now.toISOString(), candidates, acknowledgedAt: null });
    saveTopic(dataRoot, { ...topic, lastRunAt: now.toISOString() });
  }
  return { topic, candidates, stats: fullStats, trending };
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
