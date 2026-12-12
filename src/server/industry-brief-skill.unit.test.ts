import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MAX_ITEMS,
  DEFAULT_SOURCES,
  EMPTY_MESSAGE,
  MAX_CANDIDATES,
  buildActivation,
  buildRequests,
  matchesRules,
  normalizeTitle,
  normalizeTopic,
  normalizeUrl,
  parseDate,
  parseFeed,
  parseGdelt,
  parseKeywords,
  rankCandidates,
  searchQueries,
} from '../../bundled-skills/agenteam-industry-brief/scripts/lib.mjs';

const NOW = new Date('2026-12-08T08:00:00.000Z');

type RawItem = Parameters<typeof rankCandidates>[0][number];

function raw(partial: Partial<RawItem> & { title: string; link: string }): RawItem {
  return {
    source: 'bing',
    publishedAt: '2026-12-08T06:00:00.000Z',
    summary: '',
    publisher: '',
    popularity: 0,
    ...partial,
  } as RawItem;
}

function topic(overrides: Record<string, unknown> = {}) {
  return normalizeTopic({ name: '具身智能', keywords: ['具身智能', 'humanoid robot', '!招聘'], ...overrides }, { now: NOW });
}

describe('industry brief keyword rules', () => {
  it('applies any-of, required, excluded and pattern terms', () => {
    const rules = parseKeywords(['具身智能', 'Humanoid', '+融资', '!招聘', '/\\bVLA\\b/']);
    expect(matchesRules(rules, '具身智能公司完成融资')).toBe(true);
    expect(matchesRules(rules, '具身智能公司发布新品')).toBe(false);
    expect(matchesRules(rules, '具身智能融资与招聘')).toBe(false);
    expect(matchesRules(rules, 'New VLA model 融资')).toBe(true);
    expect(matchesRules(rules, '具身智能融资', ['融资'])).toBe(false);
  });

  it('builds one query per include term and skips CJK for English-only sources', () => {
    const rules = parseKeywords(['具身智能', 'humanoid robot', '+2026']);
    expect(searchQueries(rules)).toEqual(['具身智能 2026', 'humanoid robot 2026']);
    expect(searchQueries(rules, { allowCjk: false })).toEqual(['humanoid robot 2026']);
  });
});

describe('industry brief normalization', () => {
  it('strips tracking parameters and unwraps aggregator redirects', () => {
    expect(normalizeUrl('https://www.bing.com/news/apiclick.aspx?ref=FexRss&url=https%3a%2f%2fExample.com%2fa%2f%3futm_source%3dx%26id%3d2%23top'))
      .toBe('https://example.com/a/?id=2');
    expect(normalizeUrl('https://example.com/b/?spm=1&b=2&a=1')).toBe('https://example.com/b/?a=1&b=2');
    expect(normalizeUrl('javascript:alert(1)')).toBeNull();
  });

  it('parses RSS and Atom feeds and GDELT timestamps', () => {
    const rss = '<rss><channel><item><title><![CDATA[A &amp; B]]></title><link>https://a.com/1</link><pubDate>Tue, 08 Dec 2026 06:39:00 GMT</pubDate><description>&lt;b&gt;x&lt;/b&gt;</description></item></channel></rss>';
    const atom = '<feed><entry><title>Paper</title><link rel="alternate" href="https://arxiv.org/abs/1"/><published>2026-12-08T01:00:00Z</published><summary>s</summary></entry></feed>';
    expect(parseFeed(rss)).toEqual([expect.objectContaining({ title: 'A & B', link: 'https://a.com/1', summary: 'x', publishedAt: '2026-12-08T06:39:00.000Z' })]);
    expect(parseFeed(atom)[0]).toMatchObject({ title: 'Paper', link: 'https://arxiv.org/abs/1' });
    expect(parseDate('20261208T103000Z')).toBe('2026-12-08T10:30:00.000Z');
    expect(parseGdelt({ articles: [{ title: 't', url: 'https://g.com/x', seendate: '20261208T103000Z', domain: 'g.com' }] })[0])
      .toMatchObject({ source: 'gdelt', publisher: 'g.com', publishedAt: '2026-12-08T10:30:00.000Z' });
  });

  it('ignores publisher suffixes when comparing titles', () => {
    expect(normalizeTitle('具身智能公司完成融资 - 36氪')).toBe(normalizeTitle('具身智能公司完成融资'));
  });
});

describe('industry brief topic model', () => {
  it('keeps Google News out of the default sources', () => {
    const t = topic();
    expect(t.sources).toEqual([...DEFAULT_SOURCES]);
    expect(DEFAULT_SOURCES).not.toContain('googleNews');
    expect(buildRequests(t, { now: NOW }).some((r) => r.url.includes('news.google.com'))).toBe(false);
    expect(buildRequests(topic({ sources: ['googleNews'] }), { now: NOW })[0].url).toContain('news.google.com');
  });

  it('rejects unknown sources, non-http feeds and missing keywords', () => {
    expect(() => topic({ sources: ['twitter'] })).toThrow(/Unknown source/);
    expect(() => topic({ rss: ['file:///etc/passwd'] })).toThrow(/http/);
    expect(() => topic({ keywords: ['!招聘'] })).toThrow(/keyword/);
  });

  it('sends GDELT a single OR query to respect its rate limit', () => {
    const gdelt = buildRequests(topic({ sources: ['gdelt'] }), { now: NOW });
    expect(gdelt).toHaveLength(1);
    expect(decodeURIComponent(gdelt[0].url)).toContain('(具身智能 OR "humanoid robot")');
  });

  it('defaults maxItems to 15 and clamps custom values into 3..20', () => {
    expect(DEFAULT_MAX_ITEMS).toBe(15);
    expect(topic().maxItems).toBe(15);
    expect(topic({ maxItems: 12 }).maxItems).toBe(12);
    expect(topic({ maxItems: 1 }).maxItems).toBe(3);
    expect(topic({ maxItems: 99 }).maxItems).toBe(20);
  });
});

describe('industry brief ranking', () => {
  it('clusters cross-source duplicates and drops stale, blocked, unmatched and seen items', () => {
    const t = topic({ feedback: { blockedDomains: ['spam.com'] } });
    const items = [
      raw({ title: '具身智能公司完成新一轮融资', link: 'https://a.com/1?utm_source=x' }),
      raw({ source: 'gdelt', title: '具身智能公司完成新一轮融资 - 36氪', link: 'https://b.com/2' }),
      raw({ title: '具身智能旧闻', link: 'https://a.com/old', publishedAt: '2026-12-01T00:00:00.000Z' }),
      raw({ title: '具身智能广告', link: 'https://spam.com/x' }),
      raw({ title: '具身智能招聘会', link: 'https://a.com/jobs' }),
      raw({ title: '天气预报', link: 'https://a.com/weather' }),
    ];
    const { candidates, stats } = rankCandidates(items, t, { now: NOW });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ id: 'c1', url: 'https://a.com/1', sources: ['bing', 'gdelt'] });
    expect(stats).toMatchObject({ stale: 1, blocked: 1, unmatched: 2 });

    const again = rankCandidates(items, t, { now: NOW, seen: new Set(candidates[0].keys) });
    expect(again.candidates).toHaveLength(0);
  });

  it('re-offers unacknowledged carry-over candidates first', () => {
    const t = topic();
    const first = rankCandidates([raw({ title: '具身智能 A', link: 'https://a.com/a' })], t, { now: NOW }).candidates;
    const next = rankCandidates([raw({ title: '具身智能 B 新消息', link: 'https://a.com/b' })], t, {
      now: NOW,
      seen: new Set(first[0].keys),
      carryOver: first,
    }).candidates;
    expect(next.map((c) => c.url)).toEqual(['https://a.com/a', 'https://a.com/b']);
    expect(next.map((c) => c.id)).toEqual(['c1', 'c2']);
  });

  it('caps candidates and keeps the handoff inside protocol limits', () => {
    const items = Array.from({ length: 120 }, (_, i) => raw({
      title: `具身智能 第${i}号独立事件 ${'x'.repeat(i % 7)}${String.fromCharCode(0x4e00 + i * 37)}${String.fromCharCode(0x4e00 + i * 91)}`,
      link: `https://site${i}.com/n`,
      summary: '具身智能'.repeat(200),
    }));
    const { candidates, stats } = rankCandidates(items, topic(), { now: NOW });
    expect(candidates.length).toBeLessThanOrEqual(MAX_CANDIDATES);
    const out = buildActivation({ topic: topic(), candidates, stats, now: NOW });
    expect(Buffer.byteLength(JSON.stringify(out.handoff), 'utf8')).toBeLessThan(128 * 1024);
    expect(Buffer.byteLength(out.handoff.text, 'utf8')).toBeLessThan(32 * 1024);
    expect(JSON.stringify(out.handoff.data)).not.toContain('"keys"');
  });

  it('activates with the empty message when nothing is new', () => {
    const out = buildActivation({ topic: topic(), candidates: [], stats: {}, now: NOW });
    expect(out.control.decision).toBe('activate');
    expect(out.handoff.data.empty).toBe(true);
    expect(out.handoff.summary).toContain(EMPTY_MESSAGE);
    expect(out.control.event.id).toMatch(/-empty$/);
  });
});
