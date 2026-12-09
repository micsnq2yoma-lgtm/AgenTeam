#!/usr/bin/env node
// Industry Brief topic CLI. Every command prints one JSON object on stdout.
//
//   node brief.mjs create   --file topic.json
//   node brief.mjs update   --topic <id> --file patch.json
//   node brief.mjs preview  --topic <id>
//   node brief.mjs link-task --topic <id> --task <taskId>
//   node brief.mjs feedback --topic <id> [--block-domain a,b] [--prefer-domain a]
//                           [--mute t1,t2] [--boost t] [--unblock-domain a]
//                           [--unprefer-domain a] [--unmute t] [--unboost t]
//   node brief.mjs mark-delivered --topic <id> --ids c3,c1 [--digest-file digest.md]
//   node brief.mjs resolve  --topic <id> --index <n>
//   node brief.mjs list | show --topic <id> | trigger --topic <id> | delete --topic <id>
//   node brief.mjs sources            (catalog + which credentialed providers are connected)
//
// Data lives under $AGENTEAM_SKILL_DATA_ROOT/agenteam-industry-brief (or
// --data-root), never inside the Skill folder, so Skill updates keep it.

import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BRIEF_MARKER, EMPTY_MESSAGE, SKILL_NAME, collectTopic, deleteTopic, listTopics, loadPending,
  loadSeen, loadTopic, localDate, normalizeTopic, readJson, reexecWithEnvProxy, saveSeen, savePending,
  saveTopic, topicDir, writeJson,
} from './lib.mjs';
import { FOLLOW_PLATFORMS, SOURCE_CATALOG } from './sources.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const COLLECTOR = join(SCRIPT_DIR, 'collect.mjs');

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[arg.slice(2)] = true;
      else { out[arg.slice(2)] = next; i += 1; }
    } else out._.push(arg);
  }
  return out;
}

function dataRootFrom(args) {
  if (typeof args['data-root'] === 'string') return resolve(args['data-root']);
  const root = process.env.AGENTEAM_SKILL_DATA_ROOT;
  if (!root) throw new Error('AGENTEAM_SKILL_DATA_ROOT is not set; run inside an AgenTeam session');
  return join(root, SKILL_NAME);
}

function list(value) {
  if (typeof value !== 'string') return [];
  return value.split(',').map((s) => s.trim()).filter(Boolean);
}

function readInputFile(path) {
  if (typeof path !== 'string') throw new Error('--file <json> is required');
  return JSON.parse(readFileSync(path, 'utf8'));
}

function requireTopic(args) {
  if (typeof args.topic !== 'string') throw new Error('--topic <id> is required');
  return args.topic;
}

/** Production Trigger spec; absolute paths so it works from any Task cwd. */
function triggerSpec(dataRoot, topicId) {
  return {
    source: { type: 'time' },
    detector: {
      type: 'command',
      command: { executable: 'node', args: [COLLECTOR, '--topic', topicId, '--data-root', dataRoot] },
      timeoutMs: 180000,
    },
  };
}

function writeTrigger(dataRoot, topicId) {
  const path = join(topicDir(dataRoot, topicId), 'trigger.json');
  writeJson(path, triggerSpec(dataRoot, topicId));
  return path;
}

function summary(topic) {
  return {
    id: topic.id,
    name: topic.name,
    keywords: topic.keywords,
    lang: topic.lang,
    sources: topic.sources,
    rss: topic.rss,
    follow: topic.follow ?? [],
    pages: (topic.pages ?? []).map((p) => p.url),
    apis: (topic.apis ?? []).map((a) => a.url),
    maxItems: topic.maxItems,
    taskId: topic.taskId ?? null,
    lastRunAt: topic.lastRunAt ?? null,
    lastDeliveredAt: topic.lastDeliveredAt ?? null,
  };
}

/**
 * Which credentialed providers the user connected in the plugin panel. Read-only
 * view of AgenTeam's status file (no keys in it); AgenTeam is its only writer.
 */
function connectedProviders() {
  try {
    const state = JSON.parse(readFileSync(join(homedir(), '.agenteam', 'plugins', 'industry-brief', 'sources.json'), 'utf8'));
    return Object.entries(state?.providers ?? {}).filter(([, v]) => v?.connected).map(([k]) => k);
  } catch {
    return [];
  }
}

function sourcesReport(topic) {
  const connected = new Set(connectedProviders());
  return SOURCE_CATALOG.map((s) => {
    const needs = s.providerOptional ? [] : s.providers;
    const ready = needs.length === 0 || needs.some((p) => connected.has(p));
    return {
      id: s.id,
      label: s.label,
      adapter: s.adapter,
      tier: s.tier,
      participation: s.participation,
      query: s.query,
      default: s.default,
      providers: s.providers,
      ready,
      ...(topic ? { enabled: topic.sources.includes(s.id) } : {}),
    };
  });
}

function editList(current, add, remove) {
  const out = current.filter((v) => !remove.includes(v));
  for (const v of add) if (!out.includes(v)) out.push(v);
  return out;
}

async function run(command, args) {
  const dataRoot = dataRootFrom(args);
  const now = new Date();

  switch (command) {
    case 'create': {
      const input = readInputFile(args.file);
      const topic = normalizeTopic({ ...input, id: undefined, taskId: undefined }, { now });
      saveTopic(dataRoot, topic);
      return { ok: true, topic, triggerFile: writeTrigger(dataRoot, topic.id) };
    }
    case 'update': {
      const current = loadTopic(dataRoot, requireTopic(args));
      const patch = readInputFile(args.file);
      const topic = normalizeTopic({ ...current, ...patch, id: current.id, createdAt: current.createdAt, feedback: { ...current.feedback, ...(patch.feedback ?? {}) } }, { now });
      saveTopic(dataRoot, topic);
      return { ok: true, topic, triggerFile: writeTrigger(dataRoot, topic.id) };
    }
    case 'preview': {
      const status = reexecWithEnvProxy();
      if (status !== null) process.exit(status);
      const { topic, candidates, stats, trending } = await collectTopic(dataRoot, requireTopic(args), { now, commit: false });
      return {
        ok: true,
        topic: summary(topic),
        empty: candidates.length === 0,
        stats,
        // Credentialed sources only run inside the scheduled Task (they need its one-run grant).
        ...(stats.skippedSources ? { note: 'skippedSources run only in the scheduled Task; use "Run now" on the Task to test them' } : {}),
        trending,
        candidates: candidates.slice(0, 15).map(({ keys: _k, ...c }) => c),
      };
    }
    case 'link-task': {
      const topic = loadTopic(dataRoot, requireTopic(args));
      if (typeof args.task !== 'string' || !args.task) throw new Error('--task <taskId> is required');
      saveTopic(dataRoot, { ...topic, taskId: args.task, updatedAt: now.toISOString() });
      return { ok: true, topic: summary({ ...topic, taskId: args.task }) };
    }
    case 'feedback': {
      const topic = loadTopic(dataRoot, requireTopic(args));
      const fb = topic.feedback;
      const domain = (v) => v.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
      const next = normalizeTopic({
        ...topic,
        feedback: {
          blockedDomains: editList(fb.blockedDomains, list(args['block-domain']).map(domain), list(args['unblock-domain']).map(domain)),
          preferredDomains: editList(fb.preferredDomains, list(args['prefer-domain']).map(domain), list(args['unprefer-domain']).map(domain)),
          mutedTerms: editList(fb.mutedTerms, list(args.mute).map((t) => t.toLowerCase()), list(args.unmute).map((t) => t.toLowerCase())),
          boostedTerms: editList(fb.boostedTerms, list(args.boost).map((t) => t.toLowerCase()), list(args.unboost).map((t) => t.toLowerCase())),
        },
      }, { now });
      saveTopic(dataRoot, next);
      return { ok: true, feedback: next.feedback };
    }
    case 'mark-delivered': {
      const id = requireTopic(args);
      const topic = loadTopic(dataRoot, id);
      const pending = loadPending(dataRoot, id);
      if (!pending) throw new Error('No pending batch for this topic');
      const ids = list(args.ids);
      const byId = new Map(pending.candidates.map((c) => [c.id, c]));
      const unknown = ids.filter((x) => !byId.has(x));
      if (unknown.length > 0) throw new Error(`Unknown candidate ids: ${unknown.join(', ')}`);
      const delivered = ids.map((x) => byId.get(x));
      const seen = loadSeen(dataRoot, id, now);
      for (const c of pending.candidates) for (const k of c.keys ?? []) seen.set(k, now.getTime());
      saveSeen(dataRoot, id, seen);
      savePending(dataRoot, id, { ...pending, acknowledgedAt: now.toISOString() });
      // Survives later (possibly empty) runs so "第 3 条" keeps resolving.
      writeJson(join(topicDir(dataRoot, id), 'last-delivered.json'), {
        date: pending.date ?? localDate(now),
        deliveredAt: now.toISOString(),
        items: delivered,
      });
      let digestFile = null;
      if (typeof args['digest-file'] === 'string') {
        const body = readFileSync(args['digest-file'], 'utf8');
        digestFile = join(topicDir(dataRoot, id), 'digests', `${pending.date ?? localDate(now)}.md`);
        writeFileSync(digestFile, body, 'utf8');
      }
      saveTopic(dataRoot, { ...topic, lastDeliveredAt: now.toISOString() });
      return { ok: true, delivered: delivered.length, digestFile };
    }
    case 'resolve': {
      const last = readJson(join(topicDir(dataRoot, requireTopic(args)), 'last-delivered.json'), null);
      const index = Number(args.index);
      const item = Number.isInteger(index) ? last?.items?.[index - 1] : undefined;
      if (!item) throw new Error(`No delivered item #${args.index} in the latest brief`);
      const { keys: _k, ...rest } = item;
      return { ok: true, date: last.date, index, item: rest };
    }
    case 'list':
      return { ok: true, topics: listTopics(dataRoot).map(summary) };
    case 'show': {
      const topic = loadTopic(dataRoot, requireTopic(args));
      return { ok: true, topic, triggerFile: join(topicDir(dataRoot, topic.id), 'trigger.json') };
    }
    case 'trigger': {
      const id = requireTopic(args);
      loadTopic(dataRoot, id);
      return { ok: true, triggerFile: writeTrigger(dataRoot, id), spec: triggerSpec(dataRoot, id) };
    }
    case 'delete': {
      const id = requireTopic(args);
      const topic = loadTopic(dataRoot, id);
      deleteTopic(dataRoot, id);
      return { ok: true, deleted: id, taskId: topic.taskId ?? null };
    }
    case 'sources': {
      const topic = typeof args.topic === 'string' ? loadTopic(dataRoot, args.topic) : null;
      return {
        ok: true,
        connectedProviders: connectedProviders(),
        followPlatforms: Object.fromEntries(Object.entries(FOLLOW_PLATFORMS).map(([k, v]) => [k, v.source])),
        sources: sourcesReport(topic),
      };
    }
    case 'constants':
      return { ok: true, marker: BRIEF_MARKER, emptyMessage: EMPTY_MESSAGE };
    default:
      throw new Error(`Unknown command: ${command ?? '(none)'}`);
  }
}

const args = parseArgs(process.argv.slice(2));
run(args._[0], args)
  .then((result) => { process.stdout.write(`${JSON.stringify(result, null, 2)}\n`); })
  .catch((error) => {
    process.stdout.write(`${JSON.stringify({ ok: false, error: String(error?.message ?? error) })}\n`);
    process.exit(1);
  });
