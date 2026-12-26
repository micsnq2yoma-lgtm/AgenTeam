import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  compare, hashLine, isExempt, matchingLines, normalizeLine, validateAllowlist,
} from './verify-no-myagents.mjs';

test('matches legacy product, upstream handle and old organization in any case', () => {
  const text = 'MyAgents\nhAcKlyc\nmicsnq2yoma-lgtm\nagenteam\nMYAGENTS_X';
  assert.deepEqual(matchingLines(text), ['MyAgents', 'hAcKlyc', 'micsnq2yoma-lgtm', 'MYAGENTS_X']);
});

test('line hashes lock normalized content, not counts alone', () => {
  assert.equal(normalizeLine('  ~/.myagents  \r'), '~/.myagents');
  assert.equal(hashLine('  ~/.myagents  \r'), hashLine('~/.myagents'));
  assert.notEqual(hashLine('~/.myagents'), hashLine('// migrated from myagents'));
});

test('a new hash, changed line or extra duplicate is a violation; only a missing line shrinks', () => {
  const keptHash = hashLine('~/.myagents');
  const otherHash = hashLine('myagents-resource://');
  const { violations, shrunk } = compare(
    {
      'src/new.ts': { [keptHash]: 1 },
      'src/kept.ts': { [keptHash]: 3, [otherHash]: 1 },
      'src/less.ts': { [keptHash]: 1 },
    },
    {
      files: {
        'src/kept.ts': { reason: 'compat', lines: { [keptHash]: 2 } },
        'src/less.ts': { reason: 'compat', lines: { [keptHash]: 2 } },
      },
    },
  );
  assert.deepEqual(violations.map((v) => `${v.file}:${v.hash === keptHash ? 'kept' : 'other'}`), [
    'src/new.ts:kept',
    'src/kept.ts:kept',
    'src/kept.ts:other',
  ]);
  assert.deepEqual(shrunk.map((s) => s.file), ['src/less.ts']);
});

test('only the gate files are exempt; docs and vendor files are scanned like any other file', () => {
  assert.equal(isExempt('scripts/myagents-allowlist.json'), true);
  assert.equal(isExempt('scripts/verify-no-myagents.mjs'), true);
  assert.equal(isExempt('README.md'), false);
  assert.equal(isExempt('THIRD_PARTY_NOTICES.md'), false);
  assert.equal(isExempt('vendor/agent-network-protocol/manifest.json'), false);
  assert.equal(isExempt('specs/old/anything.md'), false);
});

test('allowlist entries need a reviewed reason and locked hashes', () => {
  assert.deepEqual(validateAllowlist({ version: 2, files: { 'a.ts': { reason: 'compat', lines: { abc: 1 } } } }), []);
  const problems = validateAllowlist({
    version: 2,
    files: {
      'a.ts': { reason: '', lines: { abc: 1 } },
      'b.ts': { reason: 'UNREVIEWED: fill me', lines: { abc: 1 } },
      'c.ts': { reason: 'compat', lines: {} },
    },
  });
  assert.deepEqual(problems, ['a.ts: missing reason', 'b.ts: unreviewed reason', 'c.ts: no locked line hashes']);
});
