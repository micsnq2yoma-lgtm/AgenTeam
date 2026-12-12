import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { EMPTY_MESSAGE } from '../../bundled-skills/agenteam-industry-brief/scripts/lib.mjs';

// Runs the shipped Detector and topic CLI as real Node processes. Every
// collect.mjs call passes --fixture (fetch is replaced, no proxy re-exec) and
// every brief.mjs command used here is local-file only, so no network I/O.
const SCRIPTS = resolve(process.cwd(), 'bundled-skills/agenteam-industry-brief/scripts');

describe('industry brief scripts end to end', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'industry-brief-'));
    dirs.push(dir);
    const dataRoot = join(dir, 'data');
    const fixture = join(dir, 'fixture.json');
    const published = new Date(Date.now() - 3600_000).toUTCString();
    writeFileSync(fixture, JSON.stringify({
      bing: `<rss><channel><item><title>具身智能公司完成融资</title><link>https://www.bing.com/news/apiclick.aspx?url=https%3a%2f%2fa.com%2f1</link><pubDate>${published}</pubDate></item></channel></rss>`,
      hn: { hits: [{ title: 'Humanoid robot startup raises', url: 'https://b.com/2', created_at_i: Math.floor(Date.now() / 1000) - 600, points: 50, objectID: '9' }] },
    }));
    const topicFile = join(dir, 'topic.json');
    writeFileSync(topicFile, JSON.stringify({ name: '具身智能', keywords: ['具身智能', 'humanoid robot'] }));
    return { dir, dataRoot, fixture, topicFile };
  }

  function brief(args: string[]) {
    const r = spawnSync(process.execPath, [join(SCRIPTS, 'brief.mjs'), ...args], { encoding: 'utf8' });
    return { status: r.status, json: JSON.parse(r.stdout) };
  }

  function collect(topicId: string, dataRoot: string, fixture: string, cause = 'scheduled') {
    const r = spawnSync(process.execPath, [join(SCRIPTS, 'collect.mjs'), '--topic', topicId, '--data-root', dataRoot, '--fixture', fixture], {
      encoding: 'utf8',
      input: JSON.stringify({ protocolVersion: 1, invocation: { id: 'i', taskId: 't', cause, checkedAt: new Date().toISOString() }, checkpoint: { revision: 0, value: null } }),
    });
    return { status: r.status, stderr: r.stderr, out: r.status === 0 ? JSON.parse(r.stdout) : null };
  }

  it('creates a topic whose production Trigger never carries a fixture', () => {
    const { dataRoot, topicFile } = setup();
    const created = brief(['create', '--file', topicFile, '--data-root', dataRoot]);
    expect(created.status).toBe(0);
    expect(created.json.topic.maxItems).toBe(15);
    const spec = JSON.parse(readFileSync(created.json.triggerFile, 'utf8'));
    expect(spec.detector.command.executable).toBe('node');
    expect(spec.detector.command.args).toEqual([join(SCRIPTS, 'collect.mjs'), '--topic', created.json.topic.id, '--data-root', resolve(dataRoot)]);
    expect(JSON.stringify(spec)).not.toContain('fixture');
  });

  it('delivers, acknowledges, then reports an empty day; test runs commit nothing', () => {
    const { dataRoot, fixture, topicFile } = setup();
    const id = brief(['create', '--file', topicFile, '--data-root', dataRoot]).json.topic.id;

    const probe = collect(id, dataRoot, fixture, 'test');
    expect(probe.out.handoff.data.candidates).toHaveLength(2);

    const first = collect(id, dataRoot, fixture);
    expect(first.status).toBe(0);
    expect(first.out.handoff.data.candidates).toHaveLength(2);

    // Not acknowledged yet: the same batch is offered again.
    expect(collect(id, dataRoot, fixture).out.handoff.data.candidates).toHaveLength(2);

    const mark = brief(['mark-delivered', '--topic', id, '--ids', 'c2,c1', '--data-root', dataRoot]);
    expect(mark.json).toMatchObject({ ok: true, delivered: 2 });

    const empty = collect(id, dataRoot, fixture);
    expect(empty.out.handoff.data.empty).toBe(true);
    expect(empty.out.handoff.text).toBe(EMPTY_MESSAGE);

    const second = brief(['resolve', '--topic', id, '--index', '2', '--data-root', dataRoot]);
    expect(second.json.item.url).toBe(first.out.handoff.data.candidates[0].url);
  });

  it('fails the harness when every source fails', () => {
    const { dir, dataRoot, topicFile } = setup();
    const id = brief(['create', '--file', topicFile, '--data-root', dataRoot]).json.topic.id;
    const broken = join(dir, 'broken.json');
    writeFileSync(broken, '{}');
    const r = collect(id, dataRoot, broken);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('All sources failed');
  });

  it('records feedback that later runs apply', () => {
    const { dataRoot, fixture, topicFile } = setup();
    const id = brief(['create', '--file', topicFile, '--data-root', dataRoot]).json.topic.id;
    const fb = brief(['feedback', '--topic', id, '--block-domain', 'https://www.b.com/x', '--mute', '融资', '--data-root', dataRoot]);
    expect(fb.json.feedback).toMatchObject({ blockedDomains: ['b.com'], mutedTerms: ['融资'] });
    expect(collect(id, dataRoot, fixture).out.handoff.data.empty).toBe(true);
  });

  it('v2: merges credentialed sources and follows via the grant, keeps hot lists as context', () => {
    const { dir, dataRoot } = setup();
    const fixture = join(dir, 'fixture-v2.json');
    const ts = Math.floor(Date.now() / 1000) - 600;
    writeFileSync(fixture, JSON.stringify({
      bing: '<rss><channel></channel></rss>',
      'provider:twitterapi': { tweets: [{ id: '7', url: 'https://x.com/a/status/7', text: '具身智能 新机器人发布', createdAt: new Date().toUTCString(), author: { userName: 'a' } }] },
      'provider:dajiala.postHistory': { code: 0, mp_nickname: '人民日报', data: [{ title: '公众号：季度复盘', url: 'https://mp.weixin.qq.com/s/q1', post_time: ts, is_deleted: '0' }] },
      zhihuHot: { data: [{ target: { title: '具身智能新机器人发布引热议', url: 'https://api.zhihu.com/questions/1' }, detail_text: '50 万热度' }] },
    }));
    const topicFile = join(dir, 'topic-v2.json');
    writeFileSync(topicFile, JSON.stringify({ name: '具身智能', keywords: ['具身智能'], sources: ['bing', 'x', 'zhihuHot'], follow: ['wechat:rmrbwx'] }));
    const id = brief(['create', '--file', topicFile, '--data-root', dataRoot]).json.topic.id;
    const run = collect(id, dataRoot, fixture);
    expect(run.status).toBe(0);
    const data = run.out.handoff.data;
    expect(data.candidates.map((c: { url: string }) => c.url).sort()).toEqual(['https://mp.weixin.qq.com/s/q1', 'https://x.com/a/status/7']);
    expect(data.candidates.find((c: { url: string }) => c.url.includes('x.com')).trending).toBe(true);
    expect(data.trending).toHaveLength(1);
    expect(run.out.handoff.text).toContain('热榜相关');

    // The topic CLI lists the catalog; without a grant, preview reports credentialed sources as skipped.
    const sources = brief(['sources', '--topic', id, '--data-root', dataRoot]);
    expect(sources.json.sources.find((s: { id: string }) => s.id === 'x')).toMatchObject({ enabled: true, providers: ['twitterapi'] });
  });
});
