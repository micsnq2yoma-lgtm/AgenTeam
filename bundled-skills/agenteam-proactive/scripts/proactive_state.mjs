import fs from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { locked, replace } from './state_io.mjs';

const string = { type: 'string' };
const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  workspace: string, key: string, area: string, decision: string, direct: { type: 'boolean' },
} });
const dir = join(values.workspace || '.', 'memory');
const file = join(dir, 'proactive-state.json');
const now = new Date();
const day = now.toLocaleDateString('sv-SE');
function check(ok) {
  if (!ok) throw Error('Invalid proactive arguments, rules or state');
}

function run() {
  const text = fs.readFileSync(join(dir, 'PROACTIVE_RULES.md'), 'utf8');
  const front = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  check(front);
  const rules = new Map();
  for (const line of front[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const pair = /^([\w-]+):\s*([^#]*)(?:#.*)?$/.exec(line.trim());
    check(pair && !rules.has(pair[1]));
    rules.set(pair[1], pair[2].trim().replace(/^["'](.*)["']$/, '$1'));
  }
  const number = (key, fallback, max) => {
    const raw = rules.get(key) ?? String(fallback);
    check(/^\d+$/.test(raw) && Number(raw) <= max);
    return Number(raw);
  };
  const start = number('quietStart', 22, 23);
  const end = number('quietEnd', 8, 23);
  const limit = number('dailyCap', 5, Number.MAX_SAFE_INTEGER);
  const hour = now.getHours();
  const quiet = start > end ? hour >= start || hour < end : hour >= start && hour < end;
  const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { day, judged: [], sent: 0 };
  check(/^\d{4}-\d\d-\d\d$/.test(state.day) && state.day <= day &&
    Number.isSafeInteger(state.sent) && state.sent >= 0 && Array.isArray(state.judged));
  if (state.day !== day) Object.assign(state, { day, judged: [], sent: 0 });
  const counts = () => ({ sentToday: state.sent, remaining: Math.max(0, limit - state.sent) });
  check(positionals.length === 1);
  let result;
  switch (positionals[0]) {
    case 'status':
      return { enabled: rules.get('enabled') === 'true', quiet, ...counts(), learnDue: state.learnedDay !== day };
    case 'sent':
      state.sent++;
      result = counts();
      break;
    case 'judged':
      check(values.key);
      if (state.judged.includes(values.key)) return { alreadyJudged: true };
      state.judged = [...state.judged, values.key].slice(-500);
      result = { alreadyJudged: false };
      break;
    case 'clue': {
      check(values.area?.trim() && ['tell_now', 'prepare', 'follow_up', 'silent'].includes(values.decision));
      state.clues ??= {};
      const key = values.area.trim().toLowerCase() + '|' + values.decision;
      const entry = state.clues[key] ??= { count: 0, promoted: false };
      entry.count++;
      const promote = !entry.promoted && (values.direct || entry.count >= 2);
      entry.promoted ||= promote;
      result = { count: entry.count, promote };
      break;
    }
    case 'learned':
      state.learnedDay = day;
      result = { learnedDay: day };
      break;
    default: throw Error('Unknown command');
  }
  replace(file, JSON.stringify(state));
  return result;
}

if (positionals[0] === 'status' && !fs.existsSync(join(dir, 'PROACTIVE_RULES.md'))) {
  console.log(JSON.stringify({ enabled: false, quiet: true, remaining: 0 }));
} else {
  console.log(JSON.stringify(locked(file, run)));
}
