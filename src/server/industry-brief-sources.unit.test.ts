import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  normalizeTopic,
  rankCandidates,
  runRequest,
} from '../../bundled-skills/agenteam-industry-brief/scripts/lib.mjs';
import {
  DEFAULT_SOURCES,
  MAX_PROVIDER_QUERIES,
  SOURCE_CATALOG,
  buildRequests,
  extractPosts,
  parseApiList,
  parseBaiduHot,
  parseBlueskyFeed,
  parseBrave,
  parseDouyinHot,
  parseFollow,
  parseHfPapers,
  parsePageLinks,
  parseProductHunt,
  parseTelegramPage,
  parseTwitterapi,
  parseV2ex,
  parseDajialaHistory,
  parseDajialaSearch,
  parseYoutube,
  parseZhihuHot,
  providerEndpointsUsed,
  sourceById,
} from '../../bundled-skills/agenteam-industry-brief/scripts/sources.mjs';

type ProviderCatalog = {
  providers: Array<{ id: string; platforms: string[]; endpoints: Record<string, { params?: string[] }> }>;
};

const RUST_CATALOG = JSON.parse(
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../src-tauri/src/brief_sources/providers.json'), 'utf8'),
) as ProviderCatalog;

const NOW = new Date('2026-12-09T08:00:00Z');

function topic(extra: Record<string, unknown> = {}) {
  return normalizeTopic({ name: '具身智能', keywords: ['具身智能', '人形机器人'], ...extra }, { now: NOW });
}

describe('source catalog', () => {
  it('keeps the v1 defaults; Bluesky and hot lists stay opt-in', () => {
    expect(DEFAULT_SOURCES).toEqual(['bing', 'gdelt', 'hn']);
    for (const id of ['bluesky', 'zhihuHot', 'baiduHot', 'bilibiliHot', 'douyinHot']) {
      expect(sourceById(id)?.default).toBe(false);
    }
  });

  it('has unique ids, a tier and a valid shape for every entry', () => {
    const ids = SOURCE_CATALOG.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const s of SOURCE_CATALOG) {
      expect(['search', 'feed', 'page', 'api', 'provider']).toContain(s.adapter);
      expect(['T1', 'T1.5', 'T2']).toContain(s.tier);
      if (s.adapter === 'provider') expect(s.providers.length).toBeGreaterThan(0);
      if (s.participation === 'hot_signal') expect(s.weight).toBe(0);
    }
  });

  it('has exactly one provider per platform', () => {
    expect(sourceById('wechat')?.providers).toEqual(['dajiala']);
    expect(sourceById('x')?.providers).toEqual(['twitterapi']);
    const owners = new Map<string, string[]>();
    for (const p of RUST_CATALOG.providers) {
      for (const platform of p.platforms) if (platform !== 'news') owners.set(platform, [...(owners.get(platform) ?? []), p.id]);
    }
    for (const [platform, ids] of owners) expect(ids, platform).toHaveLength(1);
    for (const retired of ['tavily', 'exa', 'newsapi', 'gnews']) expect(sourceById(retired)).toBeUndefined();
  });

  it('drops retired sources and gh_ WeChat follows from existing topics instead of failing', () => {
    const t = topic({ sources: ['bing', 'tavily', 'gnews'], follow: ['wechat:gh_363b924965e9', 'wechat:人民日报'] });
    expect(t.sources).toEqual(['bing']);
    expect(t.follow).toEqual(['wechat:人民日报']);
  });

  it('only calls provider endpoints and params that Rust whitelists', () => {
    const byId = new Map(RUST_CATALOG.providers.map((p) => [p.id, p]));
    const used = providerEndpointsUsed();
    expect(used.length).toBeGreaterThan(20);
    for (const call of used) {
      const provider = byId.get(call.provider);
      expect(provider, call.provider).toBeDefined();
      const endpoint = provider!.endpoints[call.endpoint];
      expect(endpoint, `${call.provider}.${call.endpoint}`).toBeDefined();
      for (const param of call.params) expect(endpoint.params ?? [], `${call.provider}.${call.endpoint}.${param}`).toContain(param);
    }
    // Every provider a source names exists on the Rust side.
    for (const s of SOURCE_CATALOG) for (const p of s.providers) expect(byId.has(p), p).toBe(true);
  });
});

describe('topic model v2', () => {
  it('normalizes follows, pages and apis', () => {
    const t = topic({
      follow: ['x:@OpenAI', 'wechat:rmrbwx', 'bsky:bsky.app', 'x:OpenAI'],
      pages: [{ url: 'https://example.com/news', linkPattern: '/news/\\d+/' }],
      apis: [{ url: 'https://example.com/api', items: 'data.list', title: 'title', link: 'url', date: 'ts' }],
    });
    expect(t.schemaVersion).toBe(2);
    expect(t.follow).toEqual(['x:OpenAI', 'wechat:rmrbwx', 'bsky:bsky.app']);
    expect(t.pages[0]).toMatchObject({ url: 'https://example.com/news', linkPattern: '/news/\\d+/' });
    expect(t.apis[0]).toMatchObject({ items: 'data.list', date: 'ts' });
  });

  it('rejects bad follows, unknown platforms and hot-list-only topics', () => {
    expect(() => parseFollow('myspace:someone')).toThrow(/Unknown follow platform/);
    expect(() => parseFollow('linkedin:someone')).toThrow(/Invalid linkedin handle/);
    expect(parseFollow('linkedin:company/openai')).toMatchObject({ platform: 'linkedin' });
    expect(() => parseFollow('weibo:abc')).toThrow(/Invalid weibo handle/);
    expect(() => parseFollow('nohandle')).toThrow(/platform:handle/);
    expect(() => topic({ sources: ['zhihuHot'] })).toThrow(/Hot lists only add heat/);
    expect(() => topic({ apis: [{ url: 'https://e.com/api', items: 'x' }] })).toThrow(/"title" path/);
    expect(() => topic({ pages: [{ url: 'ftp://e.com' }] })).toThrow(/http\(s\)/);
  });

  it('accepts a topic made only of follows', () => {
    expect(topic({ sources: [], follow: ['tg:durov'] }).follow).toEqual(['tg:durov']);
  });

  it('still reads v1 topics', () => {
    const t = normalizeTopic({ schemaVersion: 1, name: 'v1', keywords: ['ai'], sources: ['bing', 'reddit'], rss: [] }, { now: NOW });
    expect(t.follow).toEqual([]);
    expect(t.sources).toEqual(['bing', 'reddit']);
  });
});

describe('request building', () => {
  it('caps paid keyword queries and maps follows to provider calls', () => {
    const t = topic({ keywords: ['a1', 'b2', 'c3', 'd4'], sources: ['xiaohongshu', 'x', 'bing'], follow: ['x:sama', 'wechat:rmrbwx', 'tg:durov'] });
    const reqs = buildRequests(t, { now: NOW });
    expect(reqs.filter((r) => r.source === 'xiaohongshu')).toHaveLength(MAX_PROVIDER_QUERIES);
    expect(reqs.filter((r) => r.source === 'bing')).toHaveLength(4);
    const follow = reqs.filter((r) => r.follow);
    expect(follow.map((r) => r.source).sort()).toEqual(['telegram', 'wechat', 'x']);
    const xFollow = follow.find((r) => r.source === 'x');
    expect(xFollow.choices.map((c: { provider: string }) => c.provider)).toEqual(['twitterapi']);
    expect(xFollow.choices[0].params).toEqual({ userName: 'sama' });
  });

  it('marks hot lists as heat-only requests', () => {
    const reqs = buildRequests(topic({ sources: ['bing', 'douyinHot'] }), { now: NOW });
    expect(reqs.find((r) => r.source === 'douyinHot')?.participation).toBe('hot_signal');
  });
});

describe('parsers', () => {
  it('reads twitterapi.io tweets', () => {
    const a = parseTwitterapi({ tweets: [{ id: '1', url: 'https://x.com/a/status/1', text: 'Humanoid robots ship', createdAt: 'Tue Dec 08 07:00:30 +0000 2026', likeCount: 5, author: { userName: 'a' } }] });
    expect(a[0]).toMatchObject({ source: 'x', link: 'https://x.com/a/status/1', popularity: 5, publisher: 'X · @a' });
    expect(a[0].publishedAt).toBe('2026-12-08T07:00:30.000Z');
    const last = parseTwitterapi({ status: 'success', data: { tweets: [{ id: '2', text: 'hello world', author: { userName: 'b' } }] } });
    expect(last[0].link).toBe('https://x.com/b/status/2');
  });

  it('finds posts in nested TikHub responses and builds platform links', () => {
    const xhs = extractPosts('xiaohongshu', 'xiaohongshu', {
      code: 200,
      data: { data: { items: [
        { model_type: 'note', note: { id: '6512a1b2c3d4e5f6a7b8c9d0', title: '人形机器人体验', desc: '今天去看了具身智能展', liked_count: 120, timestamp: 1765180000, user: { nickname: '小明' } } },
        { model_type: 'ad' },
      ] } },
    });
    expect(xhs).toHaveLength(1);
    expect(xhs[0]).toMatchObject({ title: '人形机器人体验', link: 'https://www.xiaohongshu.com/explore/6512a1b2c3d4e5f6a7b8c9d0', popularity: 120 });
    expect(xhs[0].publisher).toBe('小红书 · 小明');
    const bili = extractPosts('bilibili', 'bilibili', { data: { data: { result: [{ type: 'video', title: '<em class="keyword">具身智能</em>前沿', bvid: 'BV1xx411c7mD', pubdate: 1765180000, play: 999 }] } } });
    expect(bili[0]).toMatchObject({ title: '具身智能前沿', link: 'https://www.bilibili.com/video/BV1xx411c7mD' });
  });

  it('reads free community sources', () => {
    expect(parseHfPapers([{ paper: { id: '2612.08251', title: 'Robot policy', summary: 's', upvotes: 7, publishedAt: '2026-12-08T00:00:00Z' } }])[0])
      .toMatchObject({ link: 'https://huggingface.co/papers/2612.08251', popularity: 7 });
    expect(parseV2ex([{ title: 'Ask about robots', url: 'https://www.v2ex.com/t/1', created: 1765180000, replies: 3, node: { title: '分享创造' } }])[0])
      .toMatchObject({ publisher: 'V2EX · 分享创造', popularity: 3 });
    const bsky = parseBlueskyFeed({ feed: [{ post: { uri: 'at://did:plc:x/app.bsky.feed.post/3abc', author: { handle: 'a.bsky.social' }, record: { text: 'Robotics update today', createdAt: '2026-12-08T00:00:00Z' }, likeCount: 2 } }] });
    expect(bsky[0].link).toBe('https://bsky.app/profile/a.bsky.social/post/3abc');
    const tg = parseTelegramPage('<div class="tgme_widget_message text_not_supported_wrap js-widget_message" data-post="durov/562"><div class="tgme_widget_message_text js-message_text" dir="auto">Big robotics<br/>news</div><time datetime="2026-11-15T22:48:26+00:00" class="time">22:48</time></div>', 'durov');
    expect(tg[0]).toMatchObject({ link: 'https://t.me/durov/562', title: 'Big robotics news', publishedAt: '2026-11-15T22:48:26.000Z' });
  });

  it('reads hot lists with heat', () => {
    expect(parseZhihuHot({ data: [{ target: { title: '人形机器人量产', url: 'https://api.zhihu.com/questions/123' }, detail_text: '937 万热度' }] })[0])
      .toMatchObject({ link: 'https://www.zhihu.com/question/123', heat: '937 万热度' });
    expect(parseBaiduHot({ data: { cards: [{ content: [{ content: [{ word: '具身智能', url: 'https://m.baidu.com/s?word=x' }] }] }] } })[0].title).toBe('具身智能');
    expect(parseDouyinHot({ word_list: [{ word: '机器人', hot_value: 100 }] })[0]).toMatchObject({ heat: 100 });
  });

  it('reads user pages and JSON APIs', () => {
    const html = '<a href="/news/123">人形机器人公司完成新一轮融资</a><a href="/about">关于我们的公司介绍</a><a href="/news/124">短</a>';
    const page = parsePageLinks(html, { url: 'https://e.com/list', linkPattern: '/news/\\d+' });
    expect(page.map((p) => p.link)).toEqual(['https://e.com/news/123']);
    const api = parseApiList({ data: { list: [{ t: 'Title one here', u: '/a/1', ts: 1765180000 }] } }, { url: 'https://e.com/api', items: 'data.list', title: 't', link: 'u', date: 'ts' });
    expect(api[0]).toMatchObject({ link: 'https://e.com/a/1', title: 'Title one here' });
  });

  it('reads paid search providers', () => {
    expect(parseBrave({ results: [{ title: 'A <b>b</b>', url: 'https://n.com/1', description: 'd', page_age: '2026-12-08T01:00:00' }] })[0].title).toBe('A b');
    expect(parseYoutube({ items: [{ id: { videoId: 'v1' }, snippet: { title: 'T &amp; U', publishedAt: '2026-12-08T00:00:00Z', channelTitle: 'C' } }] })[0])
      .toMatchObject({ link: 'https://www.youtube.com/watch?v=v1', title: 'T & U' });
    expect(parseProductHunt({ data: { posts: { nodes: [{ name: 'Bot', tagline: 'robot kit', url: 'https://www.producthunt.com/posts/bot', votesCount: 9 }] } } })[0])
      .toMatchObject({ title: 'Bot: robot kit', popularity: 9 });
  });
});

describe('provider requests through the grant proxy', () => {
  const request = buildRequests(topic({ sources: ['x'] }), { now: NOW })[0];

  it('skips credentialed sources when the run has no grant', async () => {
    expect(await runRequest(request, { grant: null })).toEqual({ error: 'credential_missing', skipped: true });
  });

  it('reports credential_missing when the grant lacks the provider', async () => {
    const out = await runRequest(request, { grant: { endpoint: 'http://127.0.0.1:1/x', token: 't', providers: ['tikhub'] } });
    expect(out).toEqual({ error: 'credential_missing', skipped: false });
  });

  it('posts {provider, endpoint, params} with the grant header and parses the relayed body', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ ok: true, status: 200, data: { tweets: [{ id: '1', text: '具身智能 新品发布', author: { userName: 'a' } }] } }));
    };
    // With several choices, the first provider the grant holds is used.
    const twoChoices = { ...request, choices: [{ ...request.choices[0], provider: 'other' }, request.choices[0]] };
    const out = await runRequest(twoChoices, { fetchImpl, grant: { endpoint: 'http://127.0.0.1:5/api/brief-sources/fetch', token: 'tok', providers: ['twitterapi'] } });
    expect(out.items).toHaveLength(1);
    expect(out.provider).toBe('twitterapi');
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toMatchObject({ provider: 'twitterapi', endpoint: 'search' });
    expect((calls[0].init.headers as Record<string, string>)['x-agenteam-source-grant']).toBe('tok');
  });

  it('surfaces proxy error codes', async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ ok: false, code: 'budget_exhausted' }));
    const out = await runRequest(request, { fetchImpl, grant: { endpoint: 'http://127.0.0.1:5/x', token: 't', providers: ['twitterapi'] } });
    expect(out).toEqual({ error: 'budget_exhausted' });
  });

  it('falls back to anonymous GitHub search without a token', async () => {
    const gh = buildRequests(topic({ keywords: ['robotics'], sources: ['github'] }), { now: NOW })[0];
    const urls: string[] = [];
    const fetchImpl = async (url: string) => { urls.push(url); return new Response(JSON.stringify({ items: [] })); };
    const out = await runRequest(gh, { fetchImpl, grant: null });
    expect(out.items).toEqual([]);
    expect(urls[0]).toMatch(/^https:\/\/api\.github\.com\/search\/repositories/);
  });
});

describe('ranking with follows and hot signals', () => {
  const base = { source: 'bing', publishedAt: '2026-12-09T06:00:00Z', summary: '', publisher: '', popularity: 0 };

  it('turns matching hot entries into trending context and boosts echoing stories', () => {
    const t = topic();
    const items = [
      { ...base, title: '人形机器人公司发布新一代产品', link: 'https://a.com/1' },
      { ...base, title: '具身智能论坛今日开幕', link: 'https://b.com/2' },
    ];
    const hot = [
      { source: 'zhihuHot', title: '人形机器人公司发布新一代产品引热议', link: 'https://www.zhihu.com/question/1', heat: '100 万热度' },
      { source: 'douyinHot', title: '明星八卦', link: 'https://www.douyin.com/search/x', heat: 9 },
    ];
    const { candidates, trending, stats } = rankCandidates(items, t, { now: NOW, hotItems: hot });
    expect(trending).toHaveLength(1);
    expect(stats.trending).toBe(1);
    expect(candidates).toHaveLength(2);
    expect(candidates[0]).toMatchObject({ url: 'https://a.com/1', trending: true });
    expect(candidates.some((c) => c.url.includes('zhihu'))).toBe(false);
  });

  it('lets followed accounts skip include terms but not exclusions', () => {
    const t = topic({ keywords: ['具身智能', '!广告'] });
    const items = [
      { ...base, source: 'x', title: 'Our new model is live', link: 'https://x.com/a/status/1', follow: true },
      { ...base, source: 'x', title: '广告：限时优惠', link: 'https://x.com/a/status/2', follow: true },
      { ...base, title: 'Unrelated story', link: 'https://c.com/3' },
    ];
    const { candidates } = rankCandidates(items, t, { now: NOW });
    expect(candidates.map((c) => c.url)).toEqual(['https://x.com/a/status/1']);
  });
});

describe('极致了 (WeChat)', () => {
  it('searches by keyword over the lookback window, newest first', () => {
    const [req] = buildRequests(topic({ sources: ['wechat'], lookbackHours: 72 }), { now: NOW });
    expect(req.choices.map((c: { provider: string }) => c.provider)).toEqual(['dajiala']);
    expect(req.choices[0]).toMatchObject({ endpoint: 'kwSearch', params: { kw: '具身智能', sort_type: 2, mode: 1, period: 3 } });
  });

  it('follows WeChat IDs and account names through post_history and rejects gh_ ids', () => {
    const reqs = buildRequests(topic({ follow: ['wechat:rmrbwx', 'wechat:人民日报'] }), { now: NOW })
      .filter((r: { follow?: boolean }) => r.follow);
    expect(reqs.map((r: { choices: Array<{ params: Record<string, string> }> }) => r.choices[0].params)).toEqual([
      { ghid: 'rmrbwx' },
      { nickname: '人民日报' },
    ]);
    expect(reqs[0].choices).toHaveLength(1);
    expect(() => parseFollow('wechat:gh_363b924965e9')).toThrow(/Invalid wechat handle/);
  });

  it('parses keyword search and history, dropping deleted articles', () => {
    const search = parseDajialaSearch({ code: 0, data: [{ title: '人形机器人<em>量产</em>', url: 'http://mp.weixin.qq.com/s?__biz=A&mid=1', publish_time: 1765267200, wx_name: '机器之心' }] });
    expect(search[0]).toMatchObject({ source: 'wechat', title: '人形机器人量产', publisher: '微信公众号 · 机器之心' });
    expect(search[0].publishedAt).toBe('2025-12-09T08:00:00.000Z');
    const history = parseDajialaHistory({
      code: 0, nickname: '人民日报',
      data: [
        { title: '具身智能新进展', url: 'http://mp.weixin.qq.com/s?__biz=B&mid=2', post_time: 1765267200, digest: '摘要', is_deleted: '0' },
        { title: '已删除', url: 'http://mp.weixin.qq.com/s?__biz=B&mid=3', post_time: 1765267200, is_deleted: '1' },
      ],
    });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ title: '具身智能新进展', summary: '摘要', publisher: '微信公众号 · 人民日报' });
    // Older responses used mp_nickname; keep reading it.
    expect(parseDajialaHistory({
      code: 0, mp_nickname: '旧字段',
      data: [{ title: '旧文', url: 'https://mp.weixin.qq.com/s/old', post_time: 1765267200, is_deleted: '0' }],
    })[0]).toMatchObject({ publisher: '微信公众号 · 旧字段' });
    expect(parseDajialaSearch({ code: 10002, msg: 'key有误' })).toEqual([]);
  });
});
