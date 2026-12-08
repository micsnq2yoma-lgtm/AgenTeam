#!/usr/bin/env node
// Industry Brief Detector (AgenTeam command Detector protocol v1).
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

function fixtureFetch(path) {
  const bodies = JSON.parse(readFileSync(path, 'utf8'));
  return async (url) => {
    const host = new URL(url).hostname;
    const source = host.includes('bing.com') ? 'bing'
      : host.includes('news.google.com') ? 'googleNews'
        : host.includes('gdeltproject') ? 'gdelt'
          : host.includes('algolia') ? 'hn'
            : host.includes('reddit') ? 'reddit'
              : host.includes('github') ? 'github'
                : host.includes('arxiv') ? 'arxiv'
                  : 'rss';
    const body = bodies[source];
    if (body === undefined) return { ok: false, status: 503, text: async () => '' };
    return { ok: true, status: 200, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
  };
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
  const { topic, candidates, stats } = await collectTopic(args['data-root'], args.topic, {
    now: Number.isFinite(now.getTime()) ? now : new Date(),
    commit,
    fetchImpl: args.fixture ? fixtureFetch(args.fixture) : undefined,
  });
  process.stdout.write(`${JSON.stringify(buildActivation({ topic, candidates, stats, now }))}\n`);
}

main().catch((error) => {
  process.stderr.write(`industry-brief collect failed: ${error?.message ?? error}\n`);
  process.exit(1);
});
