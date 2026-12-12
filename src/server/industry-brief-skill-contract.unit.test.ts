import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  INDUSTRY_BRIEF_TASK_TAG,
  OFFICIAL_INDUSTRY_BRIEF_PLUGIN_ID,
  OFFICIAL_PLUGIN_SPECS,
} from '../shared/unifiedPlugin';
import { handleHelp } from './admin-api';

const ROOT = resolve(process.cwd(), 'bundled-skills/agenteam-industry-brief');
const SKILL = readFileSync(resolve(ROOT, 'SKILL.md'), 'utf8')
  .replace(/\r\n/g, '\n')
  // Join shell line continuations so multi-line commands read as one.
  .replace(/\\\n\s*/g, ' ');
const BRIEF = readFileSync(resolve(ROOT, 'scripts/brief.mjs'), 'utf8');

function help(path: string[]): string {
  return String((handleHelp({ path }).data as { text?: string })?.text ?? '');
}

function invocations(pattern: RegExp): string[] {
  return [...new Set([...SKILL.matchAll(pattern)].map((m) => m[0].trim()))];
}

describe('agenteam-industry-brief Skill contract', () => {
  it('is an opt-in official plugin that starts disabled', () => {
    const spec = OFFICIAL_PLUGIN_SPECS.find((s) => s.id === OFFICIAL_INDUSTRY_BRIEF_PLUGIN_ID);
    expect(spec).toMatchObject({
      name: '行业简报',
      defaultEnabled: false,
      seedSkillsDisabled: true,
      skills: ['agenteam-industry-brief'],
    });
  });

  it('tags topic Tasks with the tag the plugin drawer lists', () => {
    expect(SKILL).toContain(`--tags ${INDUSTRY_BRIEF_TASK_TAG}`);
  });

  it('fixes the empty-day reply', () => {
    expect(SKILL).toContain('今天没有新消息');
  });

  it('documents the default 15 items per issue', () => {
    expect(SKILL).toContain('默认 15（3–20）');
  });

  const agenteamLines = invocations(/agenteam task [a-z][^`\n]*/g);

  it('uses Task CLI commands', () => {
    expect(agenteamLines.some((line) => line.startsWith('agenteam task create-direct'))).toBe(true);
  });

  it.each(agenteamLines)('%s exists with every flag it uses', (line) => {
    const words = line.split(/\s+/).slice(1);
    const path: string[] = [];
    for (const word of words) {
      if (word.startsWith('-') || word.startsWith('<') || word.startsWith('"')) break;
      path.push(word);
    }
    const leaf = help(path);
    const group = help([path[0]]);
    expect(leaf, `no help for ${path.join(' ')}`).toContain(`agenteam ${path.join(' ')}`);
    for (const flag of line.matchAll(/--[a-zA-Z][a-zA-Z-]*/g)) {
      expect(`${leaf}\n${group}`, `${line}: ${flag[0]}`).toContain(flag[0]);
    }
  });

  const briefLines = invocations(/brief\.mjs [a-z-]+[^`\n]*/g);

  it.each(briefLines)('%s is a brief.mjs command with known flags', (line) => {
    const command = line.split(/\s+/)[1];
    expect(BRIEF, command).toContain(`case '${command}':`);
    for (const flag of line.matchAll(/--([a-z][a-z-]*)/g)) {
      expect(BRIEF, `${line}: ${flag[0]}`).toMatch(new RegExp(`args(\\.${flag[1].replace(/-/g, '_')}\\b|\\['${flag[1]}'\\])`));
    }
  });
});
