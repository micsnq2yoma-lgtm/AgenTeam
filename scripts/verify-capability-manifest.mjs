// Read-only comparison. Runtime authority remains with the host.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const fail = message => { throw new Error('capability drift: ' + message); };
function match(text, pattern) {
  return text.match(pattern)?.[1] || fail('missing declaration ' + pattern);
}
function names(text) {
  return [...text.replace(/\/\/[^\n]*/g, '').matchAll(/['"]([a-z0-9-]+)['"]/g)].map(m => m[1]);
}
function list(text, key) {
  const body = match(text, new RegExp('const ' + key + '\\b[^=]*=\\s*&?\\[([\\s\\S]*?)\\]'));
  const items = names(body);
  if (!items.length || items.length !== new Set(items).size) fail('empty or duplicate ' + key);
  return items;
}
function same(label, left, right) {
  const missing = left.filter(key => !right.includes(key));
  const extra = right.filter(key => !left.includes(key));
  if (missing.length || extra.length) fail(label + ' missing [' + missing + '] extra [' + extra + ']');
}

export function verify(overrides = new Map()) {
  const read = path => overrides.get(path) ?? readFileSync(resolve(root, path), 'utf8');
  const rust = read('src-tauri/src/commands.rs');
  const shared = read('src/shared/systemSkills.ts');
  const sync = list(rust, 'SYSTEM_SKILLS');
  same('Rust/Node', sync, list(read('src/server/index.ts'), 'SYSTEM_SKILLS'));
  same('retired', list(rust, 'RETIRED_SYSTEM_SKILLS'), list(shared, 'RETIRED_SYSTEM_SKILLS'));
  const required = list(shared, 'REQUIRED_SYSTEM_SKILLS');
  same('required', required, list(read('src-tauri/src/workspace_files/skills_config.rs'), 'REQUIRED_SYSTEM_SKILLS'));
  const version = text => match(text, /const SYSTEM_SKILLS_VERSION[^=]*=\s*['"](\d+)/);
  if (version(shared) !== version(rust)) fail('system skill versions differ');
  for (const key of required) if (!sync.includes(key)) fail('not synchronized: ' + key);
  const bundled = readdirSync(join(root, 'bundled-skills'), { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).map(entry => entry.name);
  for (const key of bundled) {
    if (!existsSync(join(root, 'bundled-skills', key, 'SKILL.md'))) fail('missing SKILL.md for ' + key);
  }
  // Cuse is staged by native packaging. OfficeCLI can be seeded once or synchronized.
  const available = [...new Set([...bundled, ...sync.filter(key => key === 'cuse')])];
  same('bundle', available, [...sync, ...bundled.filter(key => key === 'officecli' && !sync.includes(key))]);
  const plugins = [...read('src/shared/unifiedPlugin.ts').matchAll(/\bskills:\s*\[([^\]]*)\]/g)]
    .flatMap(m => names(m[1]));
  same('plugin ownership', available, plugins);
  if (new Set(plugins).size !== plugins.length) fail('duplicate plugin ownership');
  for (const key of list(shared, 'RETIRED_SYSTEM_SKILLS')) if (available.includes(key)) fail('retired: ' + key);

  const cli = read('src/cli/agenteam.ts');
  const groups = names(match(cli, /const PUBLISHED_COMMAND_GROUPS\s*=\s*new Set\(\[([\s\S]*?)\]/));
  const help = match(cli, /export const TOP_HELP\s*=[\s\S]*?Commands:\s*\r?\n([\s\S]+?)Global flags:/);
  same('TOP_HELP', groups, [...help.matchAll(/^ {2}([a-z][\w-]*)\s/gm)].map(m => m[1]));
  const docs = 'bundled-skills/agenteam-docs';
  const index = read(docs + '/SKILL.md');
  const refs = readdirSync(join(root, docs, 'references')).filter(name => name.endsWith('.md'));
  same('docs index', refs, [...new Set([...index.matchAll(/references\/([\w-]+\.md)/g)].map(m => m[1]))]);
  for (const file of ['SKILL.md', ...refs.map(name => 'references/' + name)]) {
    const text = read(docs + '/' + file);
    for (const [, skill] of text.matchAll(/`\/(agenteam-[\w-]+)`/g)) {
      if (!available.includes(skill)) fail(file + ' unknown skill ' + skill);
    }
    for (const [, group] of text.matchAll(/`agenteam ([a-z][\w-]*)\b/g)) {
      if (!groups.includes(group)) fail(file + ' unknown command ' + group);
    }
    for (const [, link] of text.matchAll(/\]\((?!https?:|mailto:)([^)\s]+)\)/g)) {
      const [path, anchor] = link.split('#');
      const target = resolve(root, docs, path ? join(dirname(file), path) : file);
      if (relative(resolve(root, docs), target).startsWith('..') || !existsSync(target)) fail(file + ' -> ' + link);
      if (anchor && ![...readFileSync(target, 'utf8').matchAll(/^#+\s+(.+)$/gm)]
        .some(m => m[1].trim().toLowerCase().replace(/\s+/g, '-') === decodeURIComponent(anchor))) fail('anchor ' + link);
    }
  }
  return available.sort().map(name => ({
    name, delivery: name === 'cuse' ? 'native' : sync.includes(name) ? 'sync' : 'seed',
    required: required.includes(name), plugin: plugins.includes(name),
  }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.table(verify());
