import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import { resolveAntigravityWorkspaceInstructions } from './workspace-instructions';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { force: true, recursive: true })));
});

it('does not inject linked Claude companion directories into Antigravity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-project-'));
  const outside = await mkdtemp(join(tmpdir(), 'agy-outside-'));
  roots.push(root, outside);
  await writeFile(join(root, 'CLAUDE.md'), 'local guidance');
  await writeFile(join(outside, 'CLAUDE.md'), 'external guidance');
  await symlink(outside, join(root, '.claude'), 'junction');
  const supplement = resolveAntigravityWorkspaceInstructions(root);
  expect(supplement).toContain('local guidance');
  expect(supplement).not.toContain('external guidance');
});
