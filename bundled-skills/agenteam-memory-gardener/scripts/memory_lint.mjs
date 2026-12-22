import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';

const { values } = parseArgs({ options: {
  repo: { type: 'string' }, json: { type: 'boolean' }, 'mark-run': { type: 'boolean' },
} });
const root = resolve(values.repo || '.');
const memory = join(root, 'memory');
const rules = join(root, '.claude', 'rules');
const list = dir => fs.readdirSync(dir, { withFileTypes: true })
  .filter(f => f.isFile() && f.name.toLowerCase().endsWith('.md')).map(f => f.name).sort();
const optional = dir => fs.existsSync(dir) ? list(dir) : [];
const today = new Date().toLocaleDateString('sv-SE');
const age = name => (Date.parse(today) - Date.parse(name.slice(0, 10))) / 86400000;
const molts = join(memory, 'molts');
const history = optional(molts).filter(name => /^\d{4}-\d\d-\d\d-molt-\d+\.md$/.test(name));

const state = join(memory, 'gardener', 'state.json');
const files = optional(rules);
if (values['mark-run']) {
  fs.mkdirSync(join(memory, 'gardener'), { recursive: true });
  const tmp = state + '.' + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify({ last_run: new Date().toISOString() }), { flag: 'wx', flush: true });
    fs.renameSync(tmp, state);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  process.exit(0);
}

const items = [];
const report = (level, check, message) => items.push({ level, check, message });
for (const [kind, kb] of Object.entries({ MEMORY: 50, USER: 20, SOUL: 6 })) {
  const matches = files.filter(name => name.toUpperCase().includes(kind));
  for (const file of matches) {
    const text = fs.readFileSync(join(rules, file), 'utf8');
    const ratio = Buffer.byteLength(text) / (kb * 1024);
    report(ratio > 1 ? 'RED' : ratio >= 0.85 ? 'WARN' : 'INFO', 'budget', file + ' ' + Math.round(ratio * 100) + '%');
    if (kind === 'USER') {
      const plain = text.replace(/^\x60{3}.*?^\x60{3}.*?$/gms, '');
      const observations = plain.split(/^## 近期观察\s*$/m)[1]?.split(/^## /m)[0];
      if (observations !== undefined) {
        const count = (observations.match(/^[-*] /gm) ?? []).length;
        report(count > 20 ? 'WARN' : 'INFO', 'observations',
          '近期观察 ' + count + ' 条' + (count > 20 ? '，提议并入对应章节' : ''));
      }
    }
    if (kind === 'MEMORY') {
      for (const [, date] of text.matchAll(/verified[:： ]+(\d{4}-\d\d-\d\d)/gi)) {
        if (age(date) > 30) report('WARN', 'verification', date);
      }
      for (const [, topic] of text.matchAll(/memory\/topics\/([^/\\\s\x60]+?\.md)/g)) {
        if (!fs.existsSync(join(memory, 'topics', topic))) report('RED', 'pointer', topic);
      }
    }
  }
}
const logs = optional(memory).filter(f => /^\d{4}-\d\d-\d\d\.md$/.test(f) && age(f) < 14);
if (logs.length < 14) report('WARN', 'logs', logs.length + '/14');
if (!history.length || age(history.at(-1)) > 21) report('WARN', 'molt', history.at(-1) ?? 'missing');
if (fs.existsSync(state)) {
  const last = Date.parse(JSON.parse(fs.readFileSync(state, 'utf8')).last_run);
  if (!Number.isFinite(last) || Date.now() - last > 96 * 3600000) report('RED', 'dead-man', 'Check gardener');
} else report('WARN', 'dead-man', 'No previous run');
if (values.json) console.log(JSON.stringify(items));
else for (const item of items) console.log('[' + item.level + '] ' + item.check, item.message);
