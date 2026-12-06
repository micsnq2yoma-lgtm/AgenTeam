import { existsSync } from 'node:fs';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import {
  formatAntigravitySkillsIndex,
  resolveAntigravityWorkspaceInstructions,
} from './workspace-instructions';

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

it('skips injecting CLAUDE.md when AGENTS.md or GEMINI.md has identical SHA-256 content', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-dedup-'));
  roots.push(root);
  const sharedRules = '# Shared Project Rules\nAlways write tests.';
  await writeFile(join(root, 'CLAUDE.md'), sharedRules);
  await writeFile(join(root, 'AGENTS.md'), sharedRules);

  expect(resolveAntigravityWorkspaceInstructions(root)).toBe('');

  // When CLAUDE.md differs from AGENTS.md, it is still injected
  await writeFile(join(root, 'CLAUDE.md'), `${sharedRules}\nExtra Claude-only note.`);
  const supplement = resolveAntigravityWorkspaceInstructions(root);
  expect(supplement).toContain('Extra Claude-only note.');
});

it('generates progressive-disclosure <agenteam-skills> index without writing .agents/ into workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-skills-'));
  roots.push(root);
  const supplement = resolveAntigravityWorkspaceInstructions(root, {
    skills: [
      {
        name: 'release-check',
        description: 'Validate Windows installer artifacts',
        skillMdPath: 'C:/Users/me/.agenteam/skills/release-check/SKILL.md',
      },
    ],
  });
  expect(supplement).toContain('<agenteam-skills>');
  expect(supplement).toContain('release-check (C:/Users/me/.agenteam/skills/release-check/SKILL.md): Validate Windows installer artifacts');
  expect(supplement).toContain('</agenteam-skills>');
  expect(existsSync(join(root, '.agents'))).toBe(false);
  expect(formatAntigravitySkillsIndex([])).toBe('');
});
