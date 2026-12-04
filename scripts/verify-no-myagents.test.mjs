import assert from 'node:assert/strict';
import { test } from 'node:test';

import { compare, countMatchingLines, isExempt } from './verify-no-myagents.mjs';

test('counts each line that mentions the upstream name once, in any case', () => {
  assert.equal(countMatchingLines('MyAgents and myagents\nagenteam\nMYAGENTS_X'), 2);
});

test('a new file or a higher count is a violation, a lower count only shrinks', () => {
  const { violations, shrunk } = compare(
    { 'src/new.ts': 1, 'src/kept.ts': 3, 'src/less.ts': 1 },
    { 'src/kept.ts': 2, 'src/less.ts': 2 },
  );
  assert.deepEqual(violations.map((v) => v.file), ['src/new.ts', 'src/kept.ts']);
  assert.deepEqual(shrunk.map((s) => s.file), ['src/less.ts']);
});

test('legal, history and vendored paths are exempt; source is not', () => {
  assert.equal(isExempt('CHANGELOG.md'), true);
  assert.equal(isExempt('vendor/agent-network-protocol/package.json'), true);
  assert.equal(isExempt('specs/handoff/myagents_removal/ASSESSMENT.md'), true);
  assert.equal(isExempt('src/server/index.ts'), false);
  assert.equal(isExempt('README.md.bak'), false);
});
