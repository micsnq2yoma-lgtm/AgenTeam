import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verify } from './verify-capability-manifest.mjs';

test('live capability sources agree', () => {
  assert.ok(verify().some(row => row.name === 'agenteam-cli' && row.required));
});

for (const [file, before, after] of [
  ['src/cli/agenteam.ts', '  hub       Manage', '  missing   Manage'],
  ['src/server/index.ts', "'agenteam-cli',", "'missing-skill',"],
  ['src/shared/systemSkills.ts', "'agenteam-cli',", "'unknown-required',"],
  ['src/shared/unifiedPlugin.ts', "skills: ['agenteam-cli']", "skills: ['unknown-plugin']"],
  ['src-tauri/src/commands.rs', 'const SYSTEM_SKILLS_VERSION: &str = "', 'const SYSTEM_SKILLS_VERSION: &str = "0'],
  ['bundled-skills/agenteam-docs/SKILL.md', '`/agenteam-cli`', '`/agenteam-unknown`'],
  ['bundled-skills/agenteam-docs/SKILL.md', 'references/automation.md', 'references/broken.md'],
]) {
  test('detects drift in ' + file, () => {
    const source = readFileSync(file, 'utf8');
    assert.ok(source.includes(before));
    assert.throws(() => verify(new Map([[file, source.replace(before, after)]])), /capability drift/);
  });
}
