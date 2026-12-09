// Industry Brief source catalog and adapters (brief v2).
//
// Five adapter kinds, following the shape of the source rather than the
// platform: search (keyword query APIs/feeds), feed (RSS/Atom), page (links
// on an HTML list page), api (JSON list via dot paths) and provider (paid
// APIs reached only through AgenTeam's credential proxy). A platform's quirks
// live in its catalog entry and parser, not in a new adapter kind.
//
// Provider requests never see an API key. The Detector receives a one-run
// `sourceGrant` on stdin; requests are POSTed to that loopback endpoint as
// {provider, endpoint, params}, and AgenTeam (Rust) injects the key, sends the
// call only to the provider's fixed host, and counts it against a daily
// budget. Endpoint ids must exist in src-tauri/src/brief_sources/providers.json
// (a parity test enforces it).

import {
  clip, parseDate, parseFeed, parseKeywords, searchQueries, stripTags, unwrapRedirect,
} from './text.mjs';

/** Provider sources issue at most this many keyword queries per run (they cost money). */
export const MAX_PROVIDER_QUERIES = 2;
export const MAX_FOLLOWS = 20;
export const MAX_PAGES = 10;
export const MAX_APIS = 10;

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

/**
 * id: stable source id stored in topic.json `sources`.
 * adapter: search | feed | page | api | provider.
 * providers: credentialed providers, in preference order (first connected wins).
 * query: what a topic supplies: keyword (topic keywords), account (`follow`), fixed (nothing).
 * tier: T1 first-hand · T1.5 semi-official/community · T2 media/aggregator.
 * participation: editorial (can become a candidate) | hot_signal (heat only).
 */
const RAW_CATALOG = [
  // Free news search
  { id: 'bing', label: 'Bing 新闻', adapter: 'search', query: ['keyword'], tier: 'T2', default: true, cjk: true, weight: 1.0 },
  { id: 'gdelt', label: 'GDELT', adapter: 'search', query: ['keyword'], tier: 'T2', default: true, cjk: true, weight: 0.8 },
  { id: 'googleNews', label: 'Google 新闻', adapter: 'search', query: ['keyword'], tier: 'T2', cjk: true, weight: 1.0 },
  // Communities and research
  { id: 'hn', label: 'Hacker News', adapter: 'search', query: ['keyword'], tier: 'T1.5', default: true, cjk: false, weight: 0.9 },
  { id: 'reddit', label: 'Reddit', adapter: 'search', query: ['keyword'], tier: 'T1.5', cjk: false, weight: 0.6 },
  { id: 'github', label: 'GitHub', adapter: 'search', providers: ['github'], providerOptional: true, query: ['keyword'], tier: 'T1', cjk: false, weight: 0.55 },
  { id: 'arxiv', label: 'arXiv', adapter: 'search', query: ['keyword'], tier: 'T1', cjk: false, weight: 0.7 },
  { id: 'hfPapers', label: 'Hugging Face Papers', adapter: 'api', query: ['fixed'], tier: 'T1', cjk: false, weight: 0.75 },
  { id: 'v2ex', label: 'V2EX', adapter: 'api', query: ['fixed'], tier: 'T1.5', cjk: true, weight: 0.6 },
  // Open social networks
  { id: 'bluesky', label: 'Bluesky', adapter: 'api', query: ['account'], follow: 'bsky', tier: 'T1', cjk: true, weight: 0.7 },
  { id: 'mastodon', label: 'Mastodon', adapter: 'feed', query: ['keyword', 'account'], follow: 'mastodon', tier: 'T1.5', cjk: false, weight: 0.55 },
  { id: 'telegram', label: 'Telegram 频道', adapter: 'page', query: ['account'], follow: 'tg', tier: 'T1', cjk: true, weight: 0.7 },
  // Curated media feeds (keyword-filtered)
  { id: 'sspai', label: '少数派', adapter: 'feed', query: ['fixed'], url: 'https://sspai.com/feed', tier: 'T2', cjk: true, weight: 0.9 },
  { id: 'ithome', label: 'IT之家', adapter: 'feed', query: ['fixed'], url: 'https://www.ithome.com/rss/', tier: 'T2', cjk: true, weight: 0.9 },
  { id: 'ifanr', label: '爱范儿', adapter: 'feed', query: ['fixed'], url: 'https://www.ifanr.com/feed', tier: 'T2', cjk: true, weight: 0.9 },
  { id: 'solidot', label: 'Solidot', adapter: 'feed', query: ['fixed'], url: 'https://www.solidot.org/index.rss', tier: 'T2', cjk: true, weight: 0.85 },
  { id: 'theverge', label: 'The Verge', adapter: 'feed', query: ['fixed'], url: 'https://www.theverge.com/rss/index.xml', tier: 'T2', cjk: false, weight: 0.9 },
  { id: 'techcrunch', label: 'TechCrunch', adapter: 'feed', query: ['fixed'], url: 'https://techcrunch.com/feed/', tier: 'T2', cjk: false, weight: 0.9 },
  // Hot lists: heat signal only, never candidates on their own
  { id: 'zhihuHot', label: '知乎热榜', adapter: 'api', query: ['fixed'], participation: 'hot_signal', tier: 'T2', cjk: true, weight: 0 },
  { id: 'baiduHot', label: '百度热搜', adapter: 'api', query: ['fixed'], participation: 'hot_signal', tier: 'T2', cjk: true, weight: 0 },
  { id: 'bilibiliHot', label: 'B 站热门', adapter: 'api', query: ['fixed'], participation: 'hot_signal', tier: 'T2', cjk: true, weight: 0 },
  { id: 'douyinHot', label: '抖音热榜', adapter: 'api', query: ['fixed'], participation: 'hot_signal', tier: 'T2', cjk: true, weight: 0 },
  // Paid news search
  { id: 'braveNews', label: 'Brave 新闻', adapter: 'provider', providers: ['brave'], query: ['keyword'], tier: 'T2', cjk: true, weight: 1.0 },
  { id: 'serperNews', label: 'Serper（Google 新闻）', adapter: 'provider', providers: ['serper'], query: ['keyword'], tier: 'T2', cjk: true, weight: 1.0 },
  { id: 'tavily', label: 'Tavily', adapter: 'provider', providers: ['tavily'], query: ['keyword'], tier: 'T2', cjk: true, weight: 0.95 },
  { id: 'exa', label: 'Exa', adapter: 'provider', providers: ['exa'], query: ['keyword'], tier: 'T2', cjk: true, weight: 0.95 },
  { id: 'newsapi', label: 'NewsAPI', adapter: 'provider', providers: ['newsapi'], query: ['keyword'], tier: 'T2', cjk: true, weight: 0.95 },
  { id: 'gnews', label: 'GNews', adapter: 'provider', providers: ['gnews'], query: ['keyword'], tier: 'T2', cjk: true, weight: 0.95 },
  { id: 'youtube', label: 'YouTube', adapter: 'provider', providers: ['youtube'], query: ['keyword'], tier: 'T1.5', cjk: true, weight: 0.7 },
  { id: 'productHunt', label: 'Product Hunt', adapter: 'provider', providers: ['producthunt'], query: ['fixed'], tier: 'T1', cjk: false, weight: 0.7 },
  // Paid social platforms
  { id: 'x', label: 'X', adapter: 'provider', providers: ['twitterapi', 'socialdata'], query: ['keyword', 'account'], follow: 'x', tier: 'T1', cjk: true, weight: 0.8 },
  { id: 'wechat', label: '微信公众号', adapter: 'provider', providers: ['dajiala', 'tikhub'], query: ['keyword', 'account'], follow: 'wechat', tier: 'T1', cjk: true, weight: 0.95 },
  { id: 'xiaohongshu', label: '小红书', adapter: 'provider', providers: ['tikhub'], query: ['keyword', 'account'], follow: 'xhs', tier: 'T1.5', cjk: true, weight: 0.7 },
  { id: 'douyin', label: '抖音', adapter: 'provider', providers: ['tikhub'], query: ['keyword', 'account'], follow: 'douyin', tier: 'T1.5', cjk: true, weight: 0.65 },
  { id: 'kuaishou', label: '快手', adapter: 'provider', providers: ['tikhub'], query: ['keyword', 'account'], follow: 'kuaishou', tier: 'T1.5', cjk: true, weight: 0.6 },
  { id: 'weibo', label: '微博', adapter: 'provider', providers: ['tikhub'], query: ['keyword', 'account'], follow: 'weibo', tier: 'T1.5', cjk: true, weight: 0.75 },
  { id: 'bilibili', label: 'B 站', adapter: 'provider', providers: ['tikhub'], query: ['keyword', 'account'], follow: 'bilibili', tier: 'T1.5', cjk: true, weight: 0.7 },
  { id: 'zhihu', label: '知乎', adapter: 'provider', providers: ['tikhub'], query: ['keyword', 'account'], follow: 'zhihu', tier: 'T1.5', cjk: true, weight: 0.75 },
  { id: 'tiktok', label: 'TikTok', adapter: 'provider', providers: ['tikhub'], query: ['keyword', 'account'], follow: 'tiktok', tier: 'T1.5', cjk: false, weight: 0.6 },
  { id: 'instagram', label: 'Instagram', adapter: 'provider', providers: ['tikhub'], query: ['keyword', 'account'], follow: 'instagram', tier: 'T1.5', cjk: false, weight: 0.6 },
  { id: 'threads', label: 'Threads', adapter: 'provider', providers: ['tikhub'], query: ['keyword', 'account'], follow: 'threads', tier: 'T1.5', cjk: false, weight: 0.6 },
  { id: 'linkedin', label: 'LinkedIn', adapter: 'provider', providers: ['tikhub'], query: ['account'], follow: 'linkedin', tier: 'T1', cjk: false, weight: 0.75 },
];

export const SOURCE_CATALOG = Object.freeze(RAW_CATALOG.map((entry) => Object.freeze({
  participation: 'editorial',
  default: false,
  providers: [],
  providerOptional: false,
  ...entry,
})));

const BY_ID = new Map(SOURCE_CATALOG.map((s) => [s.id, s]));

export function sourceById(id) {
  return BY_ID.get(id);
}

export const DEFAULT_SOURCES = Object.freeze(SOURCE_CATALOG.filter((s) => s.default).map((s) => s.id));
export const ALL_SOURCES = Object.freeze(SOURCE_CATALOG.map((s) => s.id));

/** Ranking weight per source id; user-chosen feeds, pages and APIs rank highest. */
export const SOURCE_WEIGHT = Object.freeze({
  ...Object.fromEntries(SOURCE_CATALOG.map((s) => [s.id, s.weight])),
  rss: 1.1,
  page: 1.0,
  api: 1.0,
});

// ---------------------------------------------------------------------------
// Account follows: "<platform>:<handle>"
// ---------------------------------------------------------------------------

/** platform prefix -> { source, pattern for the handle }. */
export const FOLLOW_PLATFORMS = Object.freeze({
  x: { source: 'x', pattern: /^@?[A-Za-z0-9_]{1,15}$/ },
  bsky: { source: 'bluesky', pattern: /^[a-z0-9][a-z0-9.-]{1,252}$/i },
  mastodon: { source: 'mastodon', pattern: /^@?[A-Za-z0-9_]{1,30}@[a-z0-9.-]+\.[a-z]{2,}$/i },
  tg: { source: 'telegram', pattern: /^@?[A-Za-z][A-Za-z0-9_]{3,31}$/ },
  wechat: { source: 'wechat', pattern: /^[A-Za-z][A-Za-z0-9_@.-]{2,63}$/ },
  xhs: { source: 'xiaohongshu', pattern: /^[0-9a-f]{24}$/i },
  douyin: { source: 'douyin', pattern: /^[A-Za-z0-9_-]{20,120}$/ },
  kuaishou: { source: 'kuaishou', pattern: /^[A-Za-z0-9_-]{3,64}$/ },
  weibo: { source: 'weibo', pattern: /^\d{5,15}$/ },
  bilibili: { source: 'bilibili', pattern: /^\d{1,15}$/ },
  zhihu: { source: 'zhihu', pattern: /^[A-Za-z0-9_-]{2,64}$/ },
  tiktok: { source: 'tiktok', pattern: /^[A-Za-z0-9_-]{20,120}$/ },
  instagram: { source: 'instagram', pattern: /^\d{3,25}$/ },
  threads: { source: 'threads', pattern: /^\d{3,25}$/ },
  linkedin: { source: 'linkedin', pattern: /^(?:in|company)\/[A-Za-z0-9_%-]{2,100}$/ },
});

/** Returns { platform, handle, source } or throws with a readable message. */
export function parseFollow(raw) {
  const text = String(raw ?? '').trim();
  const colon = text.indexOf(':');
  if (colon <= 0) throw new Error(`Follow must look like "platform:handle": ${text}`);
  const platform = text.slice(0, colon).toLowerCase();
  const handle = text.slice(colon + 1).trim();
  const spec = FOLLOW_PLATFORMS[platform];
  if (!spec) throw new Error(`Unknown follow platform "${platform}" (supported: ${Object.keys(FOLLOW_PLATFORMS).join(', ')})`);
  if (!spec.pattern.test(handle)) throw new Error(`Invalid ${platform} handle: ${handle}`);
  return { platform, handle: handle.replace(/^@/, ''), source: spec.source };
}

// ---------------------------------------------------------------------------
// Small JSON helpers
// ---------------------------------------------------------------------------

function asJson(body) {
  if (typeof body !== 'string') return body ?? {};
  return body.trim() ? JSON.parse(body) : {};
}

/** "data.list.0.title" style lookup; returns undefined on any miss. */
export function getPath(value, path) {
  if (!path) return value;
  let cur = value;
  for (const key of String(path).split('.')) {
    if (cur === null || cur === undefined) return undefined;
    cur = Array.isArray(cur) && /^\d+$/.test(key) ? cur[Number(key)] : cur[key];
  }
  return cur;
}

function item(source, fields) {
  return {
    source,
    title: fields.title,
    link: fields.link,
    publishedAt: fields.publishedAt ?? null,
    summary: fields.summary ?? '',
    publisher: fields.publisher ?? '',
    popularity: fields.popularity ?? 0,
  };
}

function textTitle(text, max = 140) {
  // Search highlights (<em>, <b>, <span class="keyword">) split words; drop them without a space.
  const inline = String(text ?? '').replace(/<\/?(?:em|b|strong|span|mark|font)\b[^>]*>/gi, '');
  return clip(stripTags(inline).replace(/\s+/g, ' '), max);
}

function absoluteUrl(href, base) {
  try {
    const url = new URL(href, base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Free adapters (parsers are pure: body -> raw items)
// ---------------------------------------------------------------------------

export function parseBingFeed(body) {
  return parseFeed(body).map((it) => item('bing', { ...it, link: unwrapRedirect(it.link) }));
}

export function parseGoogleNewsFeed(body) {
  return parseFeed(body).map((it) => {
    const m = it.title.match(/^(.*)\s+-\s+([^-]{1,60})$/);
    return item('googleNews', { ...it, title: m ? m[1] : it.title, publisher: it.publisher || (m ? m[2] : ''), summary: '' });
  });
}

export function feedParser(source) {
  return (body) => parseFeed(body).map((it) => item(source, it));
}

export const parseGenericFeed = feedParser('rss');

export function parseRedditFeed(body) {
  return parseFeed(body).map((it) => item('reddit', { ...it, summary: clip(it.summary, 400) }));
}

export function parseArxivFeed(body) {
  return parseFeed(body).map((it) => item('arxiv', { ...it, publisher: 'arXiv' }));
}

export function parseGdelt(body) {
  const data = asJson(body);
  return (data?.articles ?? []).map((a) => item('gdelt', {
    title: String(a.title ?? '').trim(), link: a.url, publishedAt: parseDate(a.seendate), publisher: a.domain ?? '',
  }));
}

export function parseHn(body) {
  const data = asJson(body);
  return (data?.hits ?? []).map((h) => item('hn', {
    title: String(h.title ?? '').trim(),
    link: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
    publishedAt: parseDate(h.created_at_i ?? h.created_at),
    publisher: 'Hacker News',
    popularity: Number(h.points) || 0,
  }));
}

export function parseGithub(body) {
  const data = asJson(body);
  return (data?.items ?? []).map((r) => item('github', {
    title: `${r.full_name}${r.description ? `: ${r.description}` : ''}`,
    link: r.html_url,
    publishedAt: parseDate(r.pushed_at),
    summary: r.description ?? '',
    publisher: 'GitHub',
    popularity: Number(r.stargazers_count) || 0,
  }));
}

export function parseHfPapers(body) {
  const data = asJson(body);
  return (Array.isArray(data) ? data : []).map((entry) => {
    const paper = entry?.paper ?? {};
    return item('hfPapers', {
      title: String(paper.title ?? entry?.title ?? '').trim(),
      link: paper.id ? `https://huggingface.co/papers/${paper.id}` : '',
      publishedAt: parseDate(paper.publishedAt ?? entry?.publishedAt),
      summary: paper.summary ?? entry?.summary ?? '',
      publisher: 'Hugging Face Papers',
      popularity: Number(paper.upvotes) || 0,
    });
  });
}

export function parseV2ex(body) {
  const data = asJson(body);
  return (Array.isArray(data) ? data : []).map((t) => item('v2ex', {
    title: String(t.title ?? '').trim(),
    link: t.url,
    publishedAt: parseDate(t.created),
    summary: t.content ?? '',
    publisher: t.node?.title ? `V2EX · ${t.node.title}` : 'V2EX',
    popularity: Number(t.replies) || 0,
  }));
}

export function parseBlueskyFeed(body) {
  const data = asJson(body);
  return (data?.feed ?? []).map((entry) => {
    const post = entry?.post ?? {};
    const handle = post.author?.handle ?? '';
    const rkey = String(post.uri ?? '').split('/').pop();
    const text = post.record?.text ?? '';
    return item('bluesky', {
      title: textTitle(text),
      link: handle && rkey ? `https://bsky.app/profile/${handle}/post/${rkey}` : '',
      publishedAt: parseDate(post.record?.createdAt ?? post.indexedAt),
      summary: clip(text, 400),
      publisher: post.author?.displayName ? `${post.author.displayName} (@${handle})` : `@${handle}`,
      popularity: (Number(post.likeCount) || 0) + (Number(post.repostCount) || 0),
    });
  });
}

export function parseMastodonFeed(body) {
  // Mastodon RSS items have no <title>; the status text is the description.
  const out = [];
  for (const match of String(body ?? '').matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const block = match[1];
    const pick = (name) => {
      const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
      return m ? stripTags(m[1]) : '';
    };
    const text = pick('description');
    out.push(item('mastodon', {
      title: pick('title') || textTitle(text),
      link: pick('link') || pick('guid'),
      publishedAt: parseDate(pick('pubDate')),
      summary: clip(text, 400),
      publisher: 'Mastodon',
    }));
  }
  return out.filter((it) => it.title && it.link);
}

export function parseTelegramPage(body, channel = '') {
  const html = String(body ?? '');
  const out = [];
  const parts = html.split(/<div class="tgme_widget_message [^"]*"[^>]*data-post="/).slice(1);
  for (const part of parts) {
    const post = part.slice(0, part.indexOf('"'));
    const textMatch = part.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/);
    const time = part.match(/<time datetime="([^"]+)"/);
    const text = textMatch ? stripTags(textMatch[1].replace(/<br\s*\/?>/gi, ' ')) : '';
    if (!post || !text) continue;
    out.push(item('telegram', {
      title: textTitle(text),
      link: `https://t.me/${post}`,
      publishedAt: parseDate(time?.[1]),
      summary: clip(text, 400),
      publisher: channel ? `Telegram · ${channel}` : 'Telegram',
    }));
  }
  return out;
}

// Hot lists ---------------------------------------------------------------

function hot(source, title, link, heat) {
  return { ...item(source, { title: String(title ?? '').trim(), link, publisher: source }), heat: heat ?? '' };
}

export function parseZhihuHot(body) {
  const data = asJson(body);
  return (data?.data ?? []).map((row) => {
    const target = row?.target ?? {};
    const qid = String(target.url ?? '').match(/questions\/(\d+)/)?.[1] ?? target.id;
    return hot('zhihuHot', target.title, qid ? `https://www.zhihu.com/question/${qid}` : '', row?.detail_text);
  });
}

export function parseBaiduHot(body) {
  const data = asJson(body);
  const rows = getPath(data, 'data.cards.0.content.0.content') ?? getPath(data, 'data.cards.0.content') ?? [];
  return (Array.isArray(rows) ? rows : []).map((row) => hot('baiduHot', row?.word ?? row?.query, row?.url || (row?.word ? `https://www.baidu.com/s?wd=${encodeURIComponent(row.word)}` : ''), row?.hotScore ?? row?.index));
}

export function parseBilibiliHot(body) {
  const data = asJson(body);
  return (data?.data?.list ?? []).map((row) => hot('bilibiliHot', row?.title, row?.bvid ? `https://www.bilibili.com/video/${row.bvid}` : row?.short_link_v2, row?.stat?.view));
}

export function parseDouyinHot(body) {
  const data = asJson(body);
  return (data?.word_list ?? []).map((row) => hot('douyinHot', row?.word, row?.word ? `https://www.douyin.com/search/${encodeURIComponent(row.word)}` : '', row?.hot_value));
}

// User pages and APIs --------------------------------------------------------

/** Links on an HTML list page whose text looks like a headline (static HTML only). */
export function parsePageLinks(body, page) {
  const html = String(body ?? '');
  const pattern = page.linkPattern ? compileUserPattern(page.linkPattern) : null;
  const seen = new Set();
  const out = [];
  for (const m of html.matchAll(/<a\b[^>]*?href\s*=\s*["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const link = absoluteUrl(m[1].trim(), page.url);
    const title = stripTags(m[2]);
    if (!link || title.length < 8 || title.length > 200 || seen.has(link)) continue;
    if (pattern && !pattern.test(link)) continue;
    seen.add(link);
    out.push(item('page', { title, link, publisher: page.label || '' }));
    if (out.length >= 80) break;
  }
  return out;
}

export function parseApiList(body, api) {
  const data = asJson(body);
  const rows = getPath(data, api.items);
  return (Array.isArray(rows) ? rows : []).map((row) => item('api', {
    title: String(getPath(row, api.title) ?? '').trim(),
    link: absoluteUrl(String(getPath(row, api.link) ?? ''), api.url) ?? '',
    publishedAt: api.date ? parseDate(getPath(row, api.date)) : null,
    summary: api.summary ? String(getPath(row, api.summary) ?? '') : '',
    publisher: api.label || '',
  }));
}

export function compileUserPattern(text) {
  const raw = String(text);
  const m = raw.match(/^\/(.+)\/([a-z]*)$/i);
  try {
    return m ? new RegExp(m[1], m[2].replace(/[gy]/g, '')) : new RegExp(raw);
  } catch {
    throw new Error(`Invalid link pattern: ${raw}`);
  }
}

// ---------------------------------------------------------------------------
// Provider parsers (body = provider JSON relayed by the proxy)
// ---------------------------------------------------------------------------

export function parseBrave(data) {
  return (asJson(data)?.results ?? []).map((r) => item('braveNews', {
    title: stripTags(r.title), link: r.url, publishedAt: parseDate(r.page_age), summary: r.description ?? '', publisher: r.meta_url?.hostname ?? '',
  }));
}

export function parseSerper(data) {
  return (asJson(data)?.news ?? []).map((r) => item('serperNews', {
    title: r.title, link: r.link, publishedAt: parseDate(r.date), summary: r.snippet ?? '', publisher: r.source ?? '',
  }));
}

export function parseTavily(data) {
  return (asJson(data)?.results ?? []).map((r) => item('tavily', {
    title: r.title, link: r.url, publishedAt: parseDate(r.published_date), summary: r.content ?? '',
  }));
}

export function parseExa(data) {
  return (asJson(data)?.results ?? []).map((r) => item('exa', {
    title: r.title, link: r.url, publishedAt: parseDate(r.publishedDate), summary: r.summary ?? r.text ?? '', publisher: r.author ?? '',
  }));
}

export function parseNewsapi(data) {
  return (asJson(data)?.articles ?? []).map((r) => item('newsapi', {
    title: r.title, link: r.url, publishedAt: parseDate(r.publishedAt), summary: r.description ?? '', publisher: r.source?.name ?? '',
  }));
}

export function parseGnews(data) {
  return (asJson(data)?.articles ?? []).map((r) => item('gnews', {
    title: r.title, link: r.url, publishedAt: parseDate(r.publishedAt), summary: r.description ?? '', publisher: r.source?.name ?? '',
  }));
}

export function parseYoutube(data) {
  return (asJson(data)?.items ?? []).map((r) => item('youtube', {
    title: decodeTitle(r.snippet?.title),
    link: r.id?.videoId ? `https://www.youtube.com/watch?v=${r.id.videoId}` : '',
    publishedAt: parseDate(r.snippet?.publishedAt),
    summary: r.snippet?.description ?? '',
    publisher: r.snippet?.channelTitle ? `YouTube · ${r.snippet.channelTitle}` : 'YouTube',
  }));
}

function decodeTitle(text) {
  return stripTags(String(text ?? ''));
}

export function parseProductHunt(data) {
  return (getPath(asJson(data), 'data.posts.nodes') ?? []).map((p) => item('productHunt', {
    title: `${p.name}${p.tagline ? `: ${p.tagline}` : ''}`,
    link: p.url,
    publishedAt: parseDate(p.createdAt),
    summary: p.tagline ?? '',
    publisher: 'Product Hunt',
    popularity: Number(p.votesCount) || 0,
  }));
}

function tweetItem(source, { id, url, text, createdAt, handle, likes }) {
  return item(source, {
    title: textTitle(text),
    link: url || (handle && id ? `https://x.com/${handle}/status/${id}` : ''),
    publishedAt: parseDate(createdAt),
    summary: clip(text, 400),
    publisher: handle ? `X · @${handle}` : 'X',
    popularity: Number(likes) || 0,
  });
}

/** twitterapi.io: search -> {tweets}, last_tweets -> {data: {tweets}}. */
export function parseTwitterapi(data) {
  const body = asJson(data);
  const tweets = body?.tweets ?? body?.data?.tweets ?? [];
  return tweets.map((t) => tweetItem('x', {
    id: t.id, url: t.url, text: t.text, createdAt: t.createdAt, handle: t.author?.userName, likes: t.likeCount,
  }));
}

/** SocialData: {tweets: [{id_str, full_text, tweet_created_at, user.screen_name}]}. */
export function parseSocialdata(data) {
  return (asJson(data)?.tweets ?? []).map((t) => tweetItem('x', {
    id: t.id_str ?? t.id, text: t.full_text ?? t.text ?? '', createdAt: t.tweet_created_at, handle: t.user?.screen_name, likes: t.favorite_count,
  }));
}

export function parseWechatArticles(data) {
  const body = asJson(data);
  const rows = body?.data?.articles ?? body?.articles ?? [];
  return rows.map((a) => item('wechat', {
    title: stripTags(a.title), link: a.url, publishedAt: parseDate(a.create_time ?? a.update_time), summary: a.digest ?? '', publisher: '微信公众号',
  }));
}

/** 极致了 kw_search: {code, data: [{title, url, publish_time (s), wx_name}]}. */
export function parseDajialaSearch(data) {
  const body = asJson(data);
  return (Array.isArray(body?.data) ? body.data : []).map((a) => item('wechat', {
    title: textTitle(a.title), link: a.url, publishedAt: parseDate(a.publish_time), summary: '',
    publisher: a.wx_name ? `微信公众号 · ${a.wx_name}` : '微信公众号',
  }));
}

/** 极致了 post_history: {code, mp_nickname?, data: [{title, url, post_time (s), digest, is_deleted}]}. */
export function parseDajialaHistory(data) {
  const body = asJson(data);
  return (Array.isArray(body?.data) ? body.data : []).filter((a) => String(a.is_deleted ?? '0') === '0').map((a) => item('wechat', {
    title: textTitle(a.title), link: a.url, publishedAt: parseDate(a.post_time), summary: a.digest ?? '',
    publisher: body.mp_nickname ? `微信公众号 · ${body.mp_nickname}` : '微信公众号',
  }));
}

export function parseWechatSearch(data) {
  const body = asJson(data);
  return (body?.data?.items ?? []).map((a) => item('wechat', {
    title: stripTags(a.title),
    link: a.url ?? a.doc_url ?? a.jumpInfo?.jumpUrl ?? a.jumpInfo?.url ?? '',
    publishedAt: parseDate(a.dateTime ?? a.timestamp ?? a.date),
    summary: stripTags(a.desc ?? ''),
    publisher: a.jumpInfo?.nickName ? `微信公众号 · ${a.jumpInfo.nickName}` : '微信公众号',
  }));
}

// TikHub platforms return deeply nested, endpoint-specific shapes. Instead of
// one brittle parser per endpoint, find the array that looks most like a list
// of posts and read each post's fields by common key names.

const TITLE_KEYS = ['title', 'display_title', 'desc', 'text_raw', 'text', 'content', 'caption', 'excerpt', 'digest', 'name'];
const SUMMARY_KEYS = ['desc', 'digest', 'excerpt', 'abstract', 'content', 'text_raw', 'text', 'description'];
const URL_KEYS = ['url', 'share_url', 'link', 'jump_url', 'arcurl', 'share_link', 'web_url', 'permalink'];
const TIME_KEYS = ['create_time', 'created_at', 'createdAt', 'publish_time', 'pubdate', 'publish_timestamp', 'time', 'timestamp', 'created', 'ctime', 'taken_at', 'date'];
const AUTHOR_KEYS = ['nickname', 'screen_name', 'author_name', 'uname', 'user_name', 'username', 'unique_id', 'uniqueId'];
const POPULARITY_KEYS = ['liked_count', 'digg_count', 'like_count', 'likes', 'attitudes_count', 'voteup_count', 'play', 'view', 'favorite_count', 'likeCount', 'collected_count', 'read_num'];

const PLATFORM_LINKS = {
  xiaohongshu: (f) => (f.note_id || f.id ? `https://www.xiaohongshu.com/explore/${f.note_id || f.id}` : ''),
  douyin: (f) => (f.aweme_id ? `https://www.douyin.com/video/${f.aweme_id}` : ''),
  kuaishou: (f) => (f.photo_id ? `https://www.kuaishou.com/short-video/${f.photo_id}` : ''),
  weibo: (f) => (f.mblogid && f.idstr ? `https://weibo.com/${f.idstr}/${f.mblogid}` : (f.mid || f.id ? `https://m.weibo.cn/detail/${f.mid || f.id}` : '')),
  bilibili: (f) => (f.bvid ? `https://www.bilibili.com/video/${f.bvid}` : ''),
  zhihu: (f) => (f.id ? `https://zhuanlan.zhihu.com/p/${f.id}` : ''),
  tiktok: (f) => (f.id && (f.uniqueId || f.unique_id) ? `https://www.tiktok.com/@${f.uniqueId || f.unique_id}/video/${f.id}` : ''),
  instagram: (f) => (f.code || f.shortcode ? `https://www.instagram.com/p/${f.code || f.shortcode}/` : ''),
  threads: (f) => (f.code && f.username ? `https://www.threads.net/@${f.username}/post/${f.code}` : ''),
  linkedin: (f) => (f.urn || f.activity_urn ? `https://www.linkedin.com/feed/update/${f.urn || f.activity_urn}/` : ''),
};

/** Breadth-first flatten of an object (depth <= 3): first value wins per key. */
function flatFields(obj) {
  const out = {};
  let level = [obj];
  for (let depth = 0; depth < 4 && level.length; depth += 1) {
    const next = [];
    for (const node of level) {
      for (const [k, v] of Object.entries(node)) {
        if (v && typeof v === 'object' && !Array.isArray(v)) next.push(v);
        else if (!(k in out) && (typeof v === 'string' || typeof v === 'number')) out[k] = v;
      }
    }
    level = next;
  }
  return out;
}

function firstOf(fields, keys, accept = (v) => v !== '' && v !== undefined && v !== null) {
  for (const key of keys) if (accept(fields[key])) return fields[key];
  return undefined;
}

function genericPost(source, platform, obj) {
  const f = flatFields(obj);
  const title = textTitle(firstOf(f, TITLE_KEYS, (v) => typeof v === 'string' && stripTags(v).trim().length >= 2) ?? '');
  const rawSummary = firstOf(f, SUMMARY_KEYS, (v) => typeof v === 'string' && stripTags(v) !== title) ?? '';
  const url = firstOf(f, URL_KEYS, (v) => typeof v === 'string' && /^https?:\/\//i.test(v)) || (PLATFORM_LINKS[platform]?.(f) ?? '');
  return item(source, {
    title,
    link: url,
    publishedAt: parseDate(firstOf(f, TIME_KEYS)),
    summary: clip(stripTags(rawSummary), 400),
    publisher: [sourceById(source)?.label, firstOf(f, AUTHOR_KEYS)].filter(Boolean).join(' · '),
    popularity: Number(firstOf(f, POPULARITY_KEYS)) || 0,
  });
}

export function extractPosts(source, platform, data) {
  const root = asJson(data);
  let best = [];
  const stack = [{ node: root, depth: 0 }];
  while (stack.length) {
    const { node, depth } = stack.pop();
    if (!node || typeof node !== 'object' || depth > 8) continue;
    if (Array.isArray(node)) {
      const objects = node.filter((v) => v && typeof v === 'object' && !Array.isArray(v));
      if (objects.length) {
        const posts = objects.map((o) => genericPost(source, platform, o)).filter((p) => p.title.length >= 4 && p.link);
        if (posts.length > best.length) best = posts;
      }
      for (const v of node) stack.push({ node: v, depth: depth + 1 });
    } else {
      for (const v of Object.values(node)) stack.push({ node: v, depth: depth + 1 });
    }
  }
  return best;
}

function tikhubParser(source) {
  return (data) => extractPosts(source, source, data);
}

// ---------------------------------------------------------------------------
// Request builder
// ---------------------------------------------------------------------------

/**
 * Request descriptors:
 *   http:     { source, kind: 'http', url, accept, parse }
 *   provider: { source, kind: 'provider', choices: [{ provider, endpoint, params, parse }], optionalFallback? }
 * `participation` is copied from the catalog so hot signals stay out of candidates.
 */
export function buildRequests(topic, { now = new Date() } = {}) {
  const rules = parseKeywords(topic.keywords);
  const zh = topic.lang === 'zh';
  const since = new Date(now.getTime() - topic.lookbackHours * 3600_000);
  const sinceDay = since.toISOString().slice(0, 10);
  const sinceUnix = Math.floor(since.getTime() / 1000);
  const requests = [];

  const http = (source, url, parse, accept = 'application/json') => {
    requests.push({ source, kind: 'http', url, parse, accept, participation: sourceById(source)?.participation ?? 'editorial' });
  };
  const provider = (source, choices, extra = {}) => {
    requests.push({ source, kind: 'provider', choices, participation: 'editorial', ...extra });
  };

  for (const id of topic.sources) {
    const spec = sourceById(id);
    if (!spec) continue;
    if (spec.query.includes('keyword')) {
      let queries = searchQueries(rules, { allowCjk: spec.cjk });
      if (spec.adapter === 'provider') queries = queries.slice(0, MAX_PROVIDER_QUERIES);
      if (id === 'gdelt' && queries.length > 1) {
        // GDELT rate-limits to about one request per five seconds: one OR query.
        queries = [`(${queries.map((q) => (/\s/.test(q) ? `"${q}"` : q)).join(' OR ')})`];
      }
      for (const q of queries) addKeywordRequest(id, q);
    } else if (spec.query.includes('fixed')) {
      addFixedRequest(id);
    }
  }

  function addKeywordRequest(id, q) {
    const eq = encodeURIComponent(q);
    switch (id) {
      case 'bing':
        // Bing redirects `mkt=zh-CN` RSS requests to its home page; setlang alone keeps the feed.
        http('bing', `https://www.bing.com/news/search?q=${eq}&format=RSS&qft=sortbydate%3d%221%22&setlang=${zh ? 'zh-hans' : 'en-us&mkt=en-US'}`, parseBingFeed, 'application/rss+xml');
        break;
      case 'googleNews':
        http('googleNews', `https://news.google.com/rss/search?q=${eq}+when:2d&${zh ? 'hl=zh-CN&gl=CN&ceid=CN:zh-Hans' : 'hl=en-US&gl=US&ceid=US:en'}`, parseGoogleNewsFeed, 'application/rss+xml');
        break;
      case 'gdelt': {
        const term = q.startsWith('(') || !/\s/.test(q) ? q : `"${q}"`;
        const hours = Math.min(72, topic.lookbackHours);
        http('gdelt', `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(term)}&mode=artlist&format=json&maxrecords=50&sort=datedesc&timespan=${hours}h`, parseGdelt);
        break;
      }
      case 'hn':
        http('hn', `https://hn.algolia.com/api/v1/search_by_date?query=${eq}&tags=story&hitsPerPage=40&numericFilters=created_at_i%3E${sinceUnix}`, parseHn);
        break;
      case 'reddit':
        http('reddit', `https://www.reddit.com/search.rss?q=${eq}&sort=new&t=week&limit=40`, parseRedditFeed, 'application/atom+xml');
        break;
      case 'github': {
        const ghQuery = `${q} pushed:>${sinceDay}`;
        // With a connected token the call goes through the proxy (higher rate limit); otherwise anonymous.
        provider('github', [{ provider: 'github', endpoint: 'searchRepos', params: { q: ghQuery, sort: 'stars', order: 'desc', per_page: 20 }, parse: parseGithub }], {
          fallback: { url: `https://api.github.com/search/repositories?q=${encodeURIComponent(ghQuery)}&sort=stars&order=desc&per_page=20`, parse: parseGithub, accept: 'application/vnd.github+json' },
        });
        break;
      }
      case 'arxiv':
        http('arxiv', `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(`all:"${q}"`)}&sortBy=submittedDate&sortOrder=descending&max_results=30`, parseArxivFeed, 'application/atom+xml');
        break;
      case 'mastodon': {
        const tag = q.replace(/[^\p{L}\p{N}_]/gu, '');
        if (tag) http('mastodon', `https://mastodon.social/tags/${encodeURIComponent(tag)}.rss`, parseMastodonFeed, 'application/rss+xml');
        break;
      }
      case 'braveNews':
        provider(id, [{ provider: 'brave', endpoint: 'newsSearch', params: { q, count: 20, freshness: topic.lookbackHours <= 24 ? 'pd' : 'pw', search_lang: zh ? 'zh-hans' : 'en' }, parse: parseBrave }]);
        break;
      case 'serperNews':
        provider(id, [{ provider: 'serper', endpoint: 'news', params: { q, num: 20, tbs: topic.lookbackHours <= 24 ? 'qdr:d' : 'qdr:w', ...(zh ? { gl: 'cn', hl: 'zh-cn' } : {}) }, parse: parseSerper }]);
        break;
      case 'tavily':
        provider(id, [{ provider: 'tavily', endpoint: 'search', params: { query: q, topic: 'news', max_results: 20, time_range: topic.lookbackHours <= 24 ? 'day' : 'week' }, parse: parseTavily }]);
        break;
      case 'exa':
        provider(id, [{ provider: 'exa', endpoint: 'search', params: { query: q, category: 'news', numResults: 20, startPublishedDate: since.toISOString() }, parse: parseExa }]);
        break;
      case 'newsapi':
        provider(id, [{ provider: 'newsapi', endpoint: 'everything', params: { q, sortBy: 'publishedAt', from: since.toISOString().slice(0, 19), pageSize: 30, ...(zh ? { language: 'zh' } : { language: 'en' }) }, parse: parseNewsapi }]);
        break;
      case 'gnews':
        provider(id, [{ provider: 'gnews', endpoint: 'search', params: { q, lang: zh ? 'zh' : 'en', max: 10, from: `${since.toISOString().slice(0, 19)}Z`, sortby: 'publishedAt' }, parse: parseGnews }]);
        break;
      case 'youtube':
        provider(id, [{ provider: 'youtube', endpoint: 'search', params: { q, part: 'snippet', type: 'video', order: 'date', publishedAfter: since.toISOString(), maxResults: 15, ...(zh ? { relevanceLanguage: 'zh-Hans' } : {}) }, parse: parseYoutube }]);
        break;
      case 'x': {
        const xq = `${q} since:${sinceDay} -is:retweet`;
        provider(id, [
          { provider: 'twitterapi', endpoint: 'search', params: { query: xq, queryType: 'Latest' }, parse: parseTwitterapi },
          { provider: 'socialdata', endpoint: 'search', params: { query: xq, type: 'Latest' }, parse: parseSocialdata },
        ]);
        break;
      }
      case 'wechat':
        provider(id, [
          { provider: 'dajiala', endpoint: 'kwSearch', params: { kw: q, sort_type: 2, mode: 1, period: Math.max(1, Math.ceil(topic.lookbackHours / 24)), page: 1 }, parse: parseDajialaSearch },
          { provider: 'tikhub', endpoint: 'wechatSearch', params: { keyword: q, business_type: 'article', sort: 'time', publish_time: topic.lookbackHours <= 24 ? 'day' : 'week', raw: false }, parse: parseWechatSearch },
        ]);
        break;
      case 'xiaohongshu':
        provider(id, [{ provider: 'tikhub', endpoint: 'xhsSearch', params: { keyword: q, sort_type: 'time_descending', time_filter: topic.lookbackHours <= 24 ? '一天内' : '一周内' }, parse: tikhubParser('xiaohongshu') }]);
        break;
      case 'douyin':
        provider(id, [{ provider: 'tikhub', endpoint: 'douyinSearch', params: { keyword: q, sort_type: '2', publish_time: topic.lookbackHours <= 24 ? '1' : '7' }, parse: tikhubParser('douyin') }]);
        break;
      case 'kuaishou':
        provider(id, [{ provider: 'tikhub', endpoint: 'kuaishouSearch', params: { keyword: q }, parse: tikhubParser('kuaishou') }]);
        break;
      case 'weibo':
        provider(id, [{ provider: 'tikhub', endpoint: 'weiboSearch', params: { query: q }, parse: tikhubParser('weibo') }]);
        break;
      case 'bilibili':
        provider(id, [{ provider: 'tikhub', endpoint: 'bilibiliSearch', params: { keyword: q, order: 'pubdate', page: 1, page_size: 20, pubtime_begin_s: sinceUnix }, parse: tikhubParser('bilibili') }]);
        break;
      case 'zhihu':
        provider(id, [{ provider: 'tikhub', endpoint: 'zhihuSearch', params: { keyword: q, limit: '20', sort: 'created_time' }, parse: tikhubParser('zhihu') }]);
        break;
      case 'tiktok':
        provider(id, [{ provider: 'tikhub', endpoint: 'tiktokSearch', params: { keyword: q, count: 20 }, parse: tikhubParser('tiktok') }]);
        break;
      case 'instagram':
        provider(id, [{ provider: 'tikhub', endpoint: 'instagramSearch', params: { keyword: q }, parse: tikhubParser('instagram') }]);
        break;
      case 'threads':
        provider(id, [{ provider: 'tikhub', endpoint: 'threadsSearch', params: { query: q }, parse: tikhubParser('threads') }]);
        break;
      default:
        break;
    }
  }

  function addFixedRequest(id) {
    const spec = sourceById(id);
    if (spec.adapter === 'feed' && spec.url) {
      http(id, spec.url, feedParser(id), 'application/rss+xml, application/atom+xml, text/xml');
      return;
    }
    switch (id) {
      case 'hfPapers':
        http(id, 'https://huggingface.co/api/daily_papers', parseHfPapers);
        break;
      case 'v2ex':
        http(id, 'https://www.v2ex.com/api/topics/hot.json', parseV2ex);
        http(id, 'https://www.v2ex.com/api/topics/latest.json', parseV2ex);
        break;
      case 'zhihuHot':
        http(id, 'https://api.zhihu.com/topstory/hot-lists/total', parseZhihuHot);
        break;
      case 'baiduHot':
        http(id, 'https://top.baidu.com/api/board?platform=wise&tab=realtime', parseBaiduHot);
        break;
      case 'bilibiliHot':
        http(id, 'https://api.bilibili.com/x/web-interface/popular?ps=50', parseBilibiliHot);
        break;
      case 'douyinHot':
        http(id, 'https://www.iesdouyin.com/web/api/v2/hotsearch/billboard/word/', parseDouyinHot);
        break;
      case 'productHunt':
        provider(id, [{ provider: 'producthunt', endpoint: 'posts', params: { postedAfter: since.toISOString() }, parse: parseProductHunt }]);
        break;
      default:
        break;
    }
  }

  for (const raw of topic.follow ?? []) {
    const { platform, handle } = parseFollow(raw);
    switch (platform) {
      case 'x':
        provider('x', [
          { provider: 'twitterapi', endpoint: 'userTweets', params: { userName: handle }, parse: parseTwitterapi },
          { provider: 'socialdata', endpoint: 'search', params: { query: `from:${handle} since:${sinceDay}`, type: 'Latest' }, parse: parseSocialdata },
        ], { follow: true });
        break;
      case 'bsky':
        http('bluesky', `https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(handle)}&limit=30&filter=posts_no_replies`, parseBlueskyFeed);
        break;
      case 'mastodon': {
        const [user, host] = handle.split('@');
        http('mastodon', `https://${host}/@${encodeURIComponent(user)}.rss`, parseMastodonFeed, 'application/rss+xml');
        break;
      }
      case 'tg':
        http('telegram', `https://t.me/s/${encodeURIComponent(handle)}`, (body) => parseTelegramPage(body, handle), 'text/html');
        break;
      case 'wechat':
        // 极致了 post_history takes a WeChat ID or account name, not a gh_ original ID.
        provider('wechat', [
          ...(/^gh_/i.test(handle) ? [] : [{ provider: 'dajiala', endpoint: 'postHistory', params: { name: handle, page: 1 }, parse: parseDajialaHistory }]),
          { provider: 'tikhub', endpoint: 'wechatMpArticles', params: { username: handle, raw: false }, parse: parseWechatArticles },
        ], { follow: true });
        break;
      case 'xhs':
        provider('xiaohongshu', [{ provider: 'tikhub', endpoint: 'xhsUserNotes', params: { user_id: handle }, parse: tikhubParser('xiaohongshu') }], { follow: true });
        break;
      case 'douyin':
        provider('douyin', [{ provider: 'tikhub', endpoint: 'douyinUserPosts', params: { sec_user_id: handle, count: 20 }, parse: tikhubParser('douyin') }], { follow: true });
        break;
      case 'kuaishou':
        provider('kuaishou', [{ provider: 'tikhub', endpoint: 'kuaishouUserPosts', params: { user_id: handle, sort: 'latest' }, parse: tikhubParser('kuaishou') }], { follow: true });
        break;
      case 'weibo':
        provider('weibo', [{ provider: 'tikhub', endpoint: 'weiboUserPosts', params: { uid: handle }, parse: tikhubParser('weibo') }], { follow: true });
        break;
      case 'bilibili':
        provider('bilibili', [{ provider: 'tikhub', endpoint: 'bilibiliUserVideos', params: { uid: handle, ps: 20, order: 'pubdate' }, parse: tikhubParser('bilibili') }], { follow: true });
        break;
      case 'zhihu':
        provider('zhihu', [{ provider: 'tikhub', endpoint: 'zhihuColumn', params: { column_id: handle, limit: '20' }, parse: tikhubParser('zhihu') }], { follow: true });
        break;
      case 'tiktok':
        provider('tiktok', [{ provider: 'tikhub', endpoint: 'tiktokUserPosts', params: { secUid: handle, count: 15 }, parse: tikhubParser('tiktok') }], { follow: true });
        break;
      case 'instagram':
        provider('instagram', [{ provider: 'tikhub', endpoint: 'instagramUserPosts', params: { user_id: handle, count: 12 }, parse: tikhubParser('instagram') }], { follow: true });
        break;
      case 'threads':
        provider('threads', [{ provider: 'tikhub', endpoint: 'threadsUserPosts', params: { user_id: handle }, parse: tikhubParser('threads') }], { follow: true });
        break;
      case 'linkedin': {
        const url = `https://www.linkedin.com/${handle}/`;
        const company = handle.startsWith('company/');
        provider('linkedin', [{ provider: 'tikhub', endpoint: company ? 'linkedinCompanyPosts' : 'linkedinUserPosts', params: company ? { url, sort_by: 'recent' } : { url }, parse: tikhubParser('linkedin') }], { follow: true });
        break;
      }
      default:
        break;
    }
  }

  for (const feed of topic.rss ?? []) http('rss', feed, parseGenericFeed, 'application/rss+xml, application/atom+xml, text/xml');
  for (const page of topic.pages ?? []) http('page', page.url, (body) => parsePageLinks(body, page), 'text/html');
  for (const api of topic.apis ?? []) http('api', api.url, (body) => parseApiList(body, api));
  // Followed accounts are explicit choices: they skip the keyword filter.
  for (const r of requests) if (r.follow === undefined) r.follow = ['bluesky', 'telegram'].includes(r.source) || (r.source === 'mastodon' && !r.url.includes('/tags/'));
  return requests;
}

/** Every provider endpoint the scripts may call (checked against Rust's whitelist by a parity test). */
export function providerEndpointsUsed() {
  const topic = {
    keywords: ['ai'], lang: 'zh', lookbackHours: 24,
    sources: SOURCE_CATALOG.map((s) => s.id),
    follow: Object.entries(FOLLOW_PLATFORMS).map(([p]) => `${p}:${SAMPLE_HANDLES[p]}`),
  };
  const out = [];
  for (const r of buildRequests(topic)) {
    if (r.kind !== 'provider') continue;
    for (const c of r.choices) out.push({ provider: c.provider, endpoint: c.endpoint, params: Object.keys(c.params) });
  }
  return out;
}

const SAMPLE_HANDLES = {
  x: 'openai', bsky: 'bsky.app', mastodon: 'Gargron@mastodon.social', tg: 'durov', wechat: 'rmrbwx',
  xhs: '5ff0e6410000000001008400', douyin: 'MS4wLjABAAAA-sample-sec-user-id', kuaishou: '3xabc', weibo: '1669879400',
  bilibili: '2', zhihu: 'c_123456', tiktok: 'MS4wLjABAAAA-sample-sec-uid-value', instagram: '25025320',
  threads: '314216', linkedin: 'company/openai',
};

