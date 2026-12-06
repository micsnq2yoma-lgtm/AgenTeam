import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createGlobalSkillInventorySnapshot } from '../global-skill-inventory';
import { listSkillsForApi } from './skills-list';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSkill(root: string, folder: string, declaredName = folder, description = `${folder} desc`): void {
  const dir = join(root, folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${declaredName}\ndescription: ${description}\n---\n# ${declaredName}\n`,
    'utf-8',
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('listSkillsForApi', () => {
  it('deduplicates scope=all by canonicalName with project overriding user and scans .agents/skills', () => {
    const root = makeTempDir('agenteam-skills-list-');
    const userSkillsDir = join(root, '.agenteam', 'skills');
    const workspaceDir = join(root, 'workspace');
    const claudeProjectSkills = join(workspaceDir, '.claude', 'skills');
    const agentsProjectSkills = join(workspaceDir, '.agents', 'skills');
    const isWin = process.platform === 'win32';
    const linkType = isWin ? 'junction' : 'dir';

    mkdirSync(userSkillsDir, { recursive: true });
    mkdirSync(claudeProjectSkills, { recursive: true });
    mkdirSync(agentsProjectSkills, { recursive: true });

    // Global skills
    writeSkill(userSkillsDir, 'shared-skill', 'shared-skill', 'global version');
    writeSkill(userSkillsDir, 'global-only', 'global-only', 'only global');
    writeSkill(userSkillsDir, 'agents-override', 'agents-override', 'global agents-override');

    // Project skills in .claude/skills (highest precedence)
    writeSkill(claudeProjectSkills, 'shared-skill', 'shared-skill', 'project claude version');
    writeSkill(claudeProjectSkills, 'claude-wins', 'claude-wins', 'from .claude');

    // Project skills in .agents/skills (secondary precedence)
    writeSkill(agentsProjectSkills, 'claude-wins', 'claude-wins', 'from .agents');
    writeSkill(agentsProjectSkills, 'agents-only', 'agents-only', 'only in .agents');
    writeSkill(agentsProjectSkills, 'agents-override', 'Agents-Override', 'from .agents overriding global');

    // Managed junction pointing to global skill must be skipped as project entry
    symlinkSync(
      join(userSkillsDir, 'global-only'),
      join(claudeProjectSkills, 'global-only'),
      linkType,
    );

    const globalInventory = createGlobalSkillInventorySnapshot({
      rootPath: userSkillsDir,
      disabledSkillNames: new Set(),
      cliToolRegistryEnabled: true,
    });
    const projectEnabled = new Map<string, boolean>([
      ['shared-skill', true],
      ['claude-wins', true],
      ['agents-only', true],
      ['agents-override', true],
    ]);

    const allSkills = listSkillsForApi({
      scope: 'all',
      workspacePath: workspaceDir,
      projectSkillsDir: claudeProjectSkills,
      userSkillsBaseDir: userSkillsDir,
      globalSkillInventory: globalInventory,
      projectCapabilityEnabled: projectEnabled,
      isSystemSkill: () => false,
    });

    // No duplicate canonicalNames
    const canonicalKeys = allSkills.map((s) => s.canonicalName.toLowerCase());
    expect(new Set(canonicalKeys).size).toBe(canonicalKeys.length);

    const byKey = new Map(allSkills.map((s) => [s.canonicalName.toLowerCase(), s]));
    expect(byKey.get('shared-skill')).toMatchObject({
      scope: 'project',
      effectiveScope: 'project',
      description: 'project claude version',
      overriddenScopes: ['user'],
      enabled: true,
    });
    expect(byKey.get('claude-wins')).toMatchObject({
      scope: 'project',
      effectiveScope: 'project',
      description: 'from .claude',
      overriddenScopes: ['project'],
    });
    expect(byKey.get('agents-only')).toMatchObject({
      scope: 'project',
      effectiveScope: 'project',
      description: 'only in .agents',
    });
    expect(byKey.get('agents-override')).toMatchObject({
      scope: 'project',
      effectiveScope: 'project',
      description: 'from .agents overriding global',
      overriddenScopes: ['user'],
    });
    expect(byKey.get('global-only')).toMatchObject({
      scope: 'user',
      effectiveScope: 'user',
      description: 'only global',
    });
    expect(byKey.get('global-only')?.overriddenScopes).toBeUndefined();

    // scope=project scans both .claude/skills and .agents/skills without duplicates
    const projectOnly = listSkillsForApi({
      scope: 'project',
      workspacePath: workspaceDir,
      projectSkillsDir: claudeProjectSkills,
      userSkillsBaseDir: userSkillsDir,
      globalSkillInventory: null,
      projectCapabilityEnabled: projectEnabled,
      isSystemSkill: () => false,
    });
    expect(projectOnly.map((s) => s.canonicalName.toLowerCase()).sort()).toEqual([
      'agents-only',
      'agents-override',
      'claude-wins',
      'shared-skill',
    ]);

    // scope=user returns only global entries
    const userOnly = listSkillsForApi({
      scope: 'user',
      workspacePath: workspaceDir,
      projectSkillsDir: claudeProjectSkills,
      userSkillsBaseDir: userSkillsDir,
      globalSkillInventory: globalInventory,
      projectCapabilityEnabled: projectEnabled,
      isSystemSkill: () => false,
    });
    expect(userOnly.map((s) => s.folderName).sort()).toEqual([
      'agents-override',
      'global-only',
      'shared-skill',
    ]);
  });
});
