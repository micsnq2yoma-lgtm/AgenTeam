import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { execFileSync } from 'node:child_process';
import { AGENTEAM_CORE_FEATURE_SPECS, AGENTEAM_OPTIONAL_FEATURE_SPECS, OFFICIAL_PLUGIN_SPECS } from '../../shared/unifiedPlugin';
import { REQUIRED_SYSTEM_SKILLS, RETIRED_SYSTEM_SKILLS } from '../../shared/systemSkills';
import { seedBundledSkillsAt, type SeedSkillsConfig } from './skill-seeding';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSkill(root: string, name: string, body = '---\nname: test\n---\n'): void {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), body, 'utf-8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('seedBundledSkillsAt', () => {
  it('skips retired legacy bundled folders and deduplicates bloated skills-config.json', () => {
    const root = makeTempDir('agenteam-seed-unit-');
    const bundledDir = join(root, 'bundled-skills');
    const userSkillsDir = join(root, 'user-skills');

    // Simulate leftover retired dirs surviving in an older overlay install dir.
    for (const retired of RETIRED_SYSTEM_SKILLS) {
      writeSkill(bundledDir, retired);
    }
    writeSkill(bundledDir, 'agenteam-cli');
    writeSkill(bundledDir, 'hatch-pet', '---\nname: hatch-pet\n---\nAgenTeam pet');
    writeSkill(bundledDir, 'officecli', '---\nname: officecli\n---\nOffice CLI');

    // Simulate a skills-config.json inflated to 200+ duplicate retired entries.
    const configState: SeedSkillsConfig = {
      seeded: [
        ...Array.from({ length: 24 }, () => RETIRED_SYSTEM_SKILLS.slice(3)).flat(),
        'hatch-pet',
        'hatch-pet',
      ],
      disabled: [RETIRED_SYSTEM_SKILLS[3], 'officecli', 'officecli', 'agenteam-cli'],
      generation: 10,
    };
    let writes = 0;

    const first = seedBundledSkillsAt({
      bundledDir,
      userSkillsDir,
      readConfig: () => ({
        seeded: [...configState.seeded],
        disabled: [...configState.disabled],
        generation: configState.generation,
      }),
      writeConfig: (next) => {
        writes += 1;
        configState.seeded = [...next.seeded];
        configState.disabled = [...next.disabled];
        configState.generation = next.generation + 1;
      },
      isSystemSkill: (name) => name === 'agenteam-cli',
    });

    expect(first.configSanitized).toBe(true);
    expect(first.changed).toBe(true);
    expect(first.skippedRetired.sort()).toEqual([...RETIRED_SYSTEM_SKILLS].sort());
    expect(first.seeded).toEqual(['hatch-pet', 'officecli']);
    expect(writes).toBe(1);

    // None of the retired folders or system skills were seeded into userSkillsDir.
    for (const retired of RETIRED_SYSTEM_SKILLS) {
      expect(existsSync(join(userSkillsDir, retired))).toBe(false);
    }
    expect(existsSync(join(userSkillsDir, 'agenteam-cli'))).toBe(false);
    expect(readFileSync(join(userSkillsDir, 'hatch-pet', 'SKILL.md'), 'utf-8')).toContain('AgenTeam pet');
    expect(configState.seeded).toEqual(['hatch-pet', 'officecli']);
    expect(configState.disabled).toEqual(['officecli']);

    // Second launch is completely idempotent (no duplicate pushes, no extra writes).
    const second = seedBundledSkillsAt({
      bundledDir,
      userSkillsDir,
      readConfig: () => ({
        seeded: [...configState.seeded],
        disabled: [...configState.disabled],
        generation: configState.generation,
      }),
      writeConfig: () => {
        writes += 1;
      },
      isSystemSkill: (name) => name === 'agenteam-cli',
    });

    expect(second.changed).toBe(false);
    expect(second.configSanitized).toBe(false);
    expect(second.seeded).toEqual([]);
    expect(writes).toBe(1);
  });

  it('sanitizes dirty config even when bundledDir is absent', () => {
    const root = makeTempDir('agenteam-seed-no-bundle-');
    const configState: SeedSkillsConfig = {
      seeded: [RETIRED_SYSTEM_SKILLS[0], 'hatch-pet', 'hatch-pet'],
      disabled: [],
      generation: 1,
    };
    let writes = 0;

    const result = seedBundledSkillsAt({
      bundledDir: null,
      userSkillsDir: join(root, 'skills'),
      readConfig: () => ({ ...configState, seeded: [...configState.seeded], disabled: [...configState.disabled] }),
      writeConfig: (next) => {
        writes += 1;
        configState.seeded = next.seeded;
      },
      isSystemSkill: () => false,
    });

    expect(result.configSanitized).toBe(true);
    expect(writes).toBe(1);
    expect(configState.seeded).toEqual(['hatch-pet']);
  });

  it('applies a default-off Skill exactly once and never reverts a later enable', () => {
    const root = makeTempDir('agenteam-seed-default-off-');
    const state: SeedSkillsConfig = { seeded: [], disabled: [], generation: 0 };
    const run = () => seedBundledSkillsAt({
      bundledDir: null,
      userSkillsDir: join(root, 'user-skills'),
      readConfig: () => ({ seeded: [...state.seeded], disabled: [...state.disabled], generation: state.generation }),
      writeConfig: (next) => {
        state.seeded = [...next.seeded];
        state.disabled = [...next.disabled];
        state.generation += 1;
      },
      isSystemSkill: () => true,
      defaultDisabledSkills: ['agenteam-industry-brief'],
    });

    expect(run().changed).toBe(true);
    expect(state.disabled).toEqual(['agenteam-industry-brief']);
    expect(state.seeded).toEqual(['agenteam-industry-brief']);

    // The user enables the plugin; later launches must keep it enabled.
    state.disabled = [];
    expect(run().changed).toBe(false);
    expect(state.disabled).toEqual([]);
  });
});

it('opts fresh installations out without reverting legacy choices', () => {
  const defaults = OFFICIAL_PLUGIN_SPECS.filter(s => s.seedSkillsDisabled).flatMap(s => s.skills);
  for (const seeded of [[], ['officecli']]) {
    const config = { seeded: [...seeded], disabled: [] as string[], generation: 0 };
    const run = () => seedBundledSkillsAt({ bundledDir: null, userSkillsDir: makeTempDir('skills-'),
      readConfig: () => config, writeConfig: () => {}, isSystemSkill: () => false, defaultDisabledSkills: defaults });
    run();
    for (const name of ['officecli', 'download-anything']) expect(config.disabled.includes(name)).toBe(!seeded.length);
    config.disabled = ['officecli'];
    run();
    expect(config.disabled).toEqual(['officecli']);
  }
});

it('keeps controlled memory required and extension authors optional', () => {
  expect(REQUIRED_SYSTEM_SKILLS).toContain('agenteam-memory');
  const locked = AGENTEAM_CORE_FEATURE_SPECS.flatMap(s => s.skills);
  for (const name of ['skill-creator', 'prompt-writer', 'tool-creator']) expect(locked).not.toContain(name);
  expect(AGENTEAM_CORE_FEATURE_SPECS.find(s => s.id === 'core-anydoc')?.description).not.toContain('网页');
  expect(AGENTEAM_OPTIONAL_FEATURE_SPECS.find(s => s.id === 'speech')?.description).toContain('上传');
  expect(execFileSync(process.execPath, ['bundled-skills/skill-creator/scripts/check_draft.mjs',
    'bundled-skills/skill-creator'], { encoding: 'utf8' })).toContain('draftChecked');
  expect(readFileSync('bundled-skills/officecli/SKILL.md', 'utf8')).not.toMatch(/install\.ps1|install\.sh/);
});

it('runs maintenance with Node and refuses corrupt proactive state', () => {
  const dir = makeTempDir('skills-中文-');
  const run = (skill: string, script: string, ...args: string[]) => execFileSync(process.execPath,
    [join('bundled-skills', 'agenteam-' + skill, 'scripts', script + '.mjs'), ...args], { encoding: 'utf8', stdio: 'pipe' });
  mkdirSync(join(dir, 'memory'));
  mkdirSync(join(dir, '.claude/rules'), { recursive: true });
  const rules = join(dir, 'memory/PROACTIVE_RULES.md');
  writeFileSync(rules, '---\nenabled: true\ndailyCap: 1\n---\n## Rules\n');
  const state = (...args: string[]) => JSON.parse(run('proactive', 'proactive_state', '--workspace', dir, ...args));
  expect(state('status').remaining).toBe(1);
  expect(state('sent').remaining).toBe(0);
  expect(state('status').remaining).toBe(0);
  writeFileSync(join(dir, 'memory/proactive-state.json'), '{');
  expect(() => state('status')).toThrow();
  const edit = (...args: string[]) => run('proactive', 'section_edit', '--file', rules, ...args);
  const { sha256 } = JSON.parse(edit('--show'));
  const edits = join(dir, 'changes.json');
  writeFileSync(edits, JSON.stringify([{ op: 'append', heading: 'Rules', content: '- 新规则' }]));
  edit('--edits', edits, '--base-sha', sha256);
  expect(() => edit('--edits', edits, '--base-sha', sha256)).toThrow();
  expect(readFileSync(rules, 'utf8').match(/新规则/g)).toHaveLength(1);
  run('memory-gardener', 'memory_lint', '--repo', dir, '--mark-run');
  expect(existsSync(join(dir, 'memory/gardener/state.json'))).toBe(true);
  run('memory-molt', 'prepare_molt', '--repo', dir, '--init-progress');
});
