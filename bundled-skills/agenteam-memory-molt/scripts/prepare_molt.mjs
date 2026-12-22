import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';

const { values } = parseArgs({ options: {
  repo: { type: 'string' }, 'init-progress': { type: 'boolean' },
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

const number = Number(history.at(-1)?.match(/molt-(\d+)/)?.[1] ?? 0) + 1;
const name = today + '-molt-' + String(number).padStart(3, '0');
const inputs = [
  ...optional(rules).map(f => '.claude/rules/' + f),
  ...optional(memory).filter(f => age(f) >= 0 && age(f) < 30).map(f => 'memory/' + f),
  ...optional(join(memory, 'topics')).map(f => 'memory/topics/' + f),
  ...history.slice(-1).map(f => 'memory/molts/' + f),
  ...optional(join(memory, 'gardener')).filter(f => f === 'flags-for-molt.md').map(f => 'memory/gardener/' + f),
];
if (values['init-progress']) {
  fs.mkdirSync(molts, { recursive: true });
  const target = join(molts, name + '.progress.md');
  const tmp = target + '.' + randomUUID();
  try {
    const beliefs = optional(rules).filter(f => /memory/i.test(f)).flatMap(f =>
      fs.readFileSync(join(rules, f), 'utf8').split(/\r?\n/).filter(line => /^[-*] /.test(line))
        .slice(0, 60).map(line => f + ': ' + line.slice(2, 92)));
    const tasks = [...inputs, ...beliefs, '模式挖掘', '信念审计', '外部核验', '身份一致性', '综合落地'];
    fs.writeFileSync(tmp, '# ' + name + '\n\n' + tasks.map(s => '- [ ] ' + s + '\n').join(''),
      { flag: 'wx', flush: true });
    // Publish only if no other run has already created this progress file.
    fs.linkSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
console.log(JSON.stringify({ name, inputs }));
