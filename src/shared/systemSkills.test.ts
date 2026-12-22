import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  isLegacyBundledSeedSkipName,
  isRequiredSystemSkill,
  isRetiredSystemSkill,
  REQUIRED_SYSTEM_SKILLS,
  RETIRED_SYSTEM_SKILLS,
  sanitizeSkillsConfigLists,
  SYSTEM_SKILLS_VERSION,
  TASK_ALIGNMENT_SKILL_REQUIREMENT,
  withoutRequiredSystemSkills,
} from './systemSkills';

describe('required system skill contract', () => {
  it('contains exactly the fifteen product-required global skills', () => {
    expect(REQUIRED_SYSTEM_SKILLS).toEqual([
      'agenteam-task-alignment',
      'agenteam-memory',
      'agenteam-memory-update',
      'agenteam-memory-gardener',
      'agenteam-memory-molt',
      'agenteam-cli',
      'agenteam-anydoc',
      'agenteam-speech-recognition',
      'agenteam-mail',
      'agenteam-task-automation',
      'agenteam-docs',
      'agenteam-knowledge',
      'agenteam-knowledge-curator',
      'agenteam-user-profile',
      'agenteam-proactive',
    ]);
    for (const name of REQUIRED_SYSTEM_SKILLS) {
      expect(isRequiredSystemSkill(name)).toBe(true);
    }
    expect(isRequiredSystemSkill('prompt-writer')).toBe(false);
  });

  it('removes required and malformed entries without disturbing optional disabled skills', () => {
    expect(withoutRequiredSystemSkills([
      'agenteam-cli',
      'agenteam-anydoc',
      'agenteam-speech-recognition',
      'agenteam-task-alignment',
      'prompt-writer',
      null,
      'agenteam-docs',
      'user-skill',
    ])).toEqual(['prompt-writer', 'user-skill']);
  });

  it('binds Task discussion to the exact bundled Skill content', () => {
    const content = readFileSync(
      resolve(process.cwd(), 'bundled-skills/agenteam-task-alignment/SKILL.md'),
      'utf8',
    );
    expect(TASK_ALIGNMENT_SKILL_REQUIREMENT.systemSkillsVersion).toBe(SYSTEM_SKILLS_VERSION);
    expect(createHash('sha256').update(content.replace(/\r\n/g, '\n')).digest('hex'))
      .toBe(TASK_ALIGNMENT_SKILL_REQUIREMENT.contentSha256);
  });

  it('tracks retired system skills and sanitizes duplicated/retired config lists', () => {
    expect(RETIRED_SYSTEM_SKILLS.length).toBe(13);
    expect(isRetiredSystemSkill('agenteam-plaud')).toBe(true);
    for (const retired of RETIRED_SYSTEM_SKILLS) {
      expect(isRetiredSystemSkill(retired)).toBe(true);
      expect(isLegacyBundledSeedSkipName(retired)).toBe(true);
    }
    expect(isRetiredSystemSkill('agenteam-cli')).toBe(false);
    expect(isLegacyBundledSeedSkipName('hatch-pet')).toBe(false);

    const bloatedSeeded = [
      ...Array.from({ length: 24 }, () => RETIRED_SYSTEM_SKILLS[3]),
      'hatch-pet',
      'hatch-pet',
      RETIRED_SYSTEM_SKILLS[0],
      'officecli',
      null,
    ];
    const sanitized = sanitizeSkillsConfigLists({
      seeded: bloatedSeeded,
      disabled: ['agenteam-cli', RETIRED_SYSTEM_SKILLS[3], 'hatch-pet', 'hatch-pet'],
    });
    expect(sanitized).toEqual({
      seeded: ['hatch-pet', 'officecli'],
      disabled: ['hatch-pet'],
      changed: true,
    });

    const cleanAgain = sanitizeSkillsConfigLists(sanitized);
    expect(cleanAgain.changed).toBe(false);
  });
});
