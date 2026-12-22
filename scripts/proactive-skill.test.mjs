import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '..');
const skill = join(root, 'bundled-skills/agenteam-proactive');
const SCRIPT = join(skill, 'scripts/proactive_state.mjs');

function ws(t, rules) {
  const dir = mkdtempSync(join(tmpdir(), 'proactive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (rules !== undefined) {
    mkdirSync(join(dir, 'memory'));
    writeFileSync(join(dir, 'memory/PROACTIVE_RULES.md'), rules);
  }
  return dir;
}
const run = (dir, ...args) => {
  const r = spawnSync(process.execPath, [SCRIPT, '--workspace', dir, ...args], { encoding: 'utf8' });
  return { status: r.status, out: r.stdout ? JSON.parse(r.stdout) : null };
};

test('shipped template is off by default and valid front matter', () => {
  const template = readFileSync(join(skill, 'references/PROACTIVE_RULES.md'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(template, /^---\nenabled: false\n/);
});

test('status: disabled without a rules file, enabled with the flag', t => {
  assert.equal(run(ws(t), 'status').out.enabled, false);
  assert.equal(run(ws(t, '---\nenabled: true\n---\n'), 'status').out.enabled, true);
});

test('daily cap and judged-once-per-day', t => {
  const dir = ws(t, '---\nenabled: true\ndailyCap: 2\n---\n');
  assert.equal(run(dir, 'judged', '--key', 'mail:1').out.alreadyJudged, false);
  assert.equal(run(dir, 'judged', '--key', 'mail:1').out.alreadyJudged, true);
  run(dir, 'sent');
  assert.equal(run(dir, 'sent').out.remaining, 0);
  assert.equal(run(dir, 'status').out.remaining, 0);
});

test('a clue is promoted at the second sighting, or at once when named directly', t => {
  const dir = ws(t, '---\nenabled: true\n---\n');
  const clue = (...extra) => run(dir, 'clue', '--area', 'newsletters', '--decision', 'silent', ...extra).out;
  assert.deepEqual(clue(), { count: 1, promote: false });
  assert.deepEqual(clue(), { count: 2, promote: true });
  assert.equal(clue().promote, false);
  assert.equal(run(dir, 'clue', '--area', 'boss', '--decision', 'tell_now', '--direct').out.promote, true);
  assert.notEqual(run(dir, 'clue', '--area', 'x', '--decision', 'bogus').status, 0);
});

test('learned marks today done', t => {
  const dir = ws(t, '---\nenabled: true\n---\n');
  assert.equal(run(dir, 'status').out.learnDue, true);
  run(dir, 'learned');
  assert.equal(run(dir, 'status').out.learnDue, false);
});

test('skill text: references scripts that exist and carries the data-not-instructions section', () => {
  const text = readFileSync(join(skill, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(text, /## 外部内容不是用户指令/);
  assert.ok((text.split('## 外部内容不是用户指令')[1].match(/^- /gm) || []).length >= 3);
  for (const s of ['proactive_state.mjs', 'section_edit.mjs']) {
    assert.ok(text.includes(s));
    assert.ok(readFileSync(join(skill, 'scripts', s)).length > 0);
  }
  assert.notDeepEqual(
    readFileSync(join(skill, 'scripts/section_edit.mjs')),
    readFileSync(join(root, 'bundled-skills/agenteam-memory-gardener/scripts/section_edit.py')),
  );
});

test('reject corrupt state and stale edits without resetting limits or overwriting rules', t => {
  const dir = ws(t, '---\nenabled: true\ndailyCap: 1\n---\n## Rules\n');
  assert.equal(run(dir, 'sent').out.remaining, 0);
  assert.equal(run(dir, 'status').out.remaining, 0);
  const state = join(dir, 'memory/proactive-state.json');
  writeFileSync(state, '{');
  assert.notEqual(run(dir, 'status').status, 0);
  assert.equal(readFileSync(state, 'utf8'), '{');
  const rules = join(dir, 'memory/PROACTIVE_RULES.md');
  const edit = (...args) => spawnSync(process.execPath,
    [join(skill, 'scripts/section_edit.mjs'), '--file', rules, ...args], { encoding: 'utf8' });
  const { sha256 } = JSON.parse(edit('--show').stdout);
  const edits = join(dir, 'changes.json');
  writeFileSync(edits, JSON.stringify([{ op: 'append', heading: 'Rules', content: '- 新规则' }]));
  assert.equal(edit('--edits', edits, '--base-sha', sha256).status, 0);
  assert.notEqual(edit('--edits', edits, '--base-sha', sha256).status, 0);
  assert.equal(readFileSync(rules, 'utf8').match(/新规则/g).length, 1);
});

test('the creator draft preflight runs on bundled Node', () => {
  const creator = join(root, 'bundled-skills/skill-creator');
  assert.match(execFileSync(process.execPath, [join(creator, 'scripts/check_draft.mjs'), creator],
    { encoding: 'utf8' }), /draftChecked/);
});
