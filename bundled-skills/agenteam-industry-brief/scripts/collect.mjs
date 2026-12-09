#!/usr/bin/env node
// Industry Brief Detector (AgenTeam command Detector protocol v1).
// Credentialed sources use the one-run `sourceGrant` AgenTeam writes into
// stdin (see sources.mjs); without it they are skipped.
//
//   node collect.mjs --topic <id> --data-root <dir> [--dry-run] [--fixture <file>]
//
// Always activates once per scheduled run: with ranked candidates, or with
// `empty: true` so the AI turn replies "今天没有新消息". Exits non-zero only
// when every source failed (a harness failure, retried with backoff).
// --fixture maps source names to response bodies; it is for tests only and
// must never appear in a production Trigger.

import { readFileSync } from 'node:fs';

import { buildActivation, collectTopic, reexecWithEnvProxy } from './lib.mjs';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') out.dryRun = true;
    else if (arg.startsWith('--')) { out[arg.slice(2)] = argv[i + 1]; i += 1; }
  }
  return out;
}

function readStdin() {
  try {
    const raw = readFileSync(0, 'utf8');
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

const FIXTURE_HOSTS = [
  ['bing.com', 'bing'], ['news.google.com', 'googleNews'], ['gdeltproject', 'gdelt'], ['algolia', 'hn'],
  ['reddit', 'reddit'], ['api.github.com', 'github'], ['arxiv', 'arxiv'], ['huggingface.co', 'hfPapers'],
  ['v2ex.com', 'v2ex'], ['bsky.app', 'bluesky'], ['t.me', 'telegram'], ['zhihu.com', 'zhihuHot'],
  ['baidu.com', 'baiduHot'], ['bilibili.com', 'bilibiliHot'], ['iesdouyin.com', 'douyinHot'],
  ['sspai.com', 'sspai'], ['ithome.com', 'ithome'], ['ifanr.com', 'ifanr'], ['solidot.org', 'solidot'],
  ['theverge.com', 'theverge'], ['techcrunch.com', 'techcrunch'], ['mastodon', 'mastodon'],
];

/**
 * Test-only fetch: plain URLs map to a source name by host; provider calls
 * (POSTs to the fake grant endpoint) map to "provider:<id>.<endpoint>" or
 * "provider:<id>". Unknown keys answer 503.
 */
function fixtureFetch(bodies) {
  return async (url, init = {}) => {
    let key;
    if (init.method === 'POST' && String(url).includes('/api/brief-sources/fetch')) {
      const req = JSON.parse(init.body);
      key = bodies[`provider:${req.provider}.${req.endpoint}`] !== undefined ? `provider:${req.provider}.${req.endpoint}` : `provider:${req.provider}`;
      const data = bodies[key];
      if (data === undefined) return { ok: true, status: 200, text: async () => JSON.stringify({ ok: false, code: 'provider_unavailable' }) };
      if (typeof data === 'object' && data && data.__code) return { ok: true, status: 200, text: async () => JSON.stringify({ ok: false, code: data.__code }) };
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, status: 200, data }) };
    }
    const host = new URL(url).hostname;
    key = FIXTURE_HOSTS.find(([needle]) => host.includes(needle))?.[1] ?? 'rss';
    const body = bodies[key];
    if (body === undefined) return { ok: false, status: 503, text: async () => '' };
    return { ok: true, status: 200, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
  };
}

function fixtureGrant(bodies) {
  const providers = [...new Set(Object.keys(bodies).filter((k) => k.startsWith('provider:')).map((k) => k.slice(9).split('.')[0]))];
  return providers.length > 0 ? { endpoint: 'http://127.0.0.1:9/api/brief-sources/fetch', token: 'fixture', providers } : null;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.fixture) {
    const status = reexecWithEnvProxy();
    if (status !== null) process.exit(status);
  }
  const input = readStdin();
  if (!args.topic || !args['data-root']) {
    process.stderr.write('usage: collect.mjs --topic <id> --data-root <dir>\n');
    process.exit(2);
  }
  const now = input?.invocation?.checkedAt ? new Date(input.invocation.checkedAt) : new Date();
  const commit = !args.dryRun && input?.invocation?.cause !== 'test';
  const bodies = args.fixture ? JSON.parse(readFileSync(args.fixture, 'utf8')) : null;
  const grant = input?.sourceGrant ?? (bodies ? fixtureGrant(bodies) : null);
  const { topic, candidates, stats, trending } = await collectTopic(args['data-root'], args.topic, {
    now: Number.isFinite(now.getTime()) ? now : new Date(),
    commit,
    grant,
    fetchImpl: bodies ? fixtureFetch(bodies) : undefined,
  });
  process.stdout.write(`${JSON.stringify(buildActivation({ topic, candidates, stats, trending, now }))}\n`);
}

main().catch((error) => {
  process.stderr.write(`industry-brief collect failed: ${error?.message ?? error}\n`);
  process.exit(1);
});
