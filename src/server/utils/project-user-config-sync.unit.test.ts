import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { REQUIRED_SYSTEM_SKILLS } from '../../shared/systemSkills';
import type { McpServerDefinition } from '../../shared/config-types';
import type { EffectiveProjectCapabilitySnapshot } from '../../shared/projectCapabilities';
import { createGlobalSkillInventorySnapshot } from '../global-skill-inventory';
import { resolveEffectiveProjectCapabilities } from '../project-capabilities';

import {
  getAgenTeamUserDir,
  syncProjectUserConfigFiles,
  trySyncProjectUserConfigFiles,
} from './project-user-config-sync';

describe('project-user-config-sync', () => {
  const tempRoots: string[] = [];
  const itNonWindows = process.platform === 'win32' ? it.skip : it;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeEnv(): { root: string; home: string; workspace: string } {
    const root = join(tmpdir(), `agenteam-project-sync-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const home = join(root, 'home');
    const temp = join(root, 'tmp');
    const workspace = join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(temp, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    tempRoots.push(root);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('TMPDIR', temp);
    vi.stubEnv('TEMP', temp);
    vi.stubEnv('TMP', temp);
    for (const name of REQUIRED_SYSTEM_SKILLS) writeUserSkill(home, name);
    return { root, home, workspace };
  }

  function writeUserSkill(home: string, name: string): void {
    const dir = join(home, '.agenteam', 'skills', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}\n---\n`);
  }

  function writeUserCommand(home: string, name: string): void {
    const dir = join(home, '.agenteam', 'commands');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.md`), `# ${name}\n`);
  }

  it('projects enabled AgenTeam user skills into the private runtime projection dir with zero workspace symlinks', () => {
    const { home, workspace } = makeEnv();
    writeUserSkill(home, 'review-helper');

    const result = syncProjectUserConfigFiles(workspace, { cliToolRegistryEnabled: true });

    // Workspace .claude/skills remains 100% clean (no global junctions).
    expect(existsSync(join(workspace, '.claude', 'skills', 'review-helper'))).toBe(false);
    // Projected into private runtime-projections directory.
    expect(result.skillsDir).toBeDefined();
    const linkPath = join(result.skillsDir!, 'review-helper');
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(existsSync(join(linkPath, 'SKILL.md'))).toBe(true);
    expect(getAgenTeamUserDir()).toBe(join(home, '.agenteam'));
  });

  it('keeps the Cuse CLI and references together in private projection and preserves disable across updates', () => {
    const { home, workspace } = makeEnv();
    writeUserSkill(home, 'cuse');
    const source = join(home, '.agenteam', 'skills', 'cuse');
    mkdirSync(join(source, 'scripts'));
    mkdirSync(join(source, 'references'));
    const binary = process.platform === 'win32' ? 'cuse.exe' : 'cuse';
    writeFileSync(join(source, 'scripts', binary), 'native CLI');
    writeFileSync(join(source, 'references', 'setup.md'), 'setup');

    const first = syncProjectUserConfigFiles(workspace, { cliToolRegistryEnabled: true });
    const projected = join(first.skillsDir!, 'cuse');
    expect(readFileSync(join(projected, 'scripts', binary), 'utf8')).toBe('native CLI');
    expect(readFileSync(join(projected, 'references', 'setup.md'), 'utf8')).toBe('setup');

    const config = join(home, '.agenteam', 'skills-config.json');
    writeFileSync(config, JSON.stringify({ disabled: ['cuse'] }));
    syncProjectUserConfigFiles(workspace, { cliToolRegistryEnabled: true });
    expect(existsSync(projected)).toBe(false);

    writeFileSync(join(source, 'scripts', binary), 'updated CLI');
    syncProjectUserConfigFiles(workspace, { cliToolRegistryEnabled: true });
    expect(existsSync(projected)).toBe(false);
    expect(JSON.parse(readFileSync(config, 'utf8')).disabled).toEqual(['cuse']);

    writeFileSync(config, JSON.stringify({ disabled: [] }));
    syncProjectUserConfigFiles(workspace, { cliToolRegistryEnabled: true });
    expect(readFileSync(join(projected, 'scripts', binary), 'utf8')).toBe('updated CLI');
  });

  it('removes managed skill symlinks from private projection when the skill is disabled', () => {
    const { home, workspace } = makeEnv();
    writeUserSkill(home, 'review-helper');

    const first = syncProjectUserConfigFiles(workspace, { cliToolRegistryEnabled: true });
    const linkPath = join(first.skillsDir!, 'review-helper');
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);

    const configPath = join(home, '.agenteam', 'skills-config.json');
    writeFileSync(configPath, JSON.stringify({ disabled: ['review-helper'] }));

    syncProjectUserConfigFiles(workspace, { cliToolRegistryEnabled: true });

    expect(existsSync(linkPath)).toBe(false);
  });

  it('keeps all required system skills exposed while honoring an optional system skill disable', () => {
    const { home, workspace } = makeEnv();
    const required = [
      'agenteam-memory-update',
      'agenteam-memory-gardener',
      'agenteam-memory-molt',
      'agenteam-cli',
      'agenteam-docs',
    ];
    for (const name of [...required, 'prompt-writer']) writeUserSkill(home, name);
    writeFileSync(
      join(home, '.agenteam', 'skills-config.json'),
      JSON.stringify({ disabled: [...required, 'prompt-writer'] }),
    );

    const result = syncProjectUserConfigFiles(workspace, { cliToolRegistryEnabled: true });

    for (const name of required) {
      const linkPath = join(result.skillsDir!, name);
      expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    }
    expect(existsSync(join(result.skillsDir!, 'prompt-writer'))).toBe(false);
  });

  it('does not overwrite real project skill directories and cleans legacy managed links in workspace', () => {
    const { home, workspace } = makeEnv();
    writeUserSkill(home, 'review-helper');
    writeUserSkill(home, 'legacy-linked');

    const projectSkillDir = join(workspace, '.claude', 'skills', 'review-helper');
    mkdirSync(projectSkillDir, { recursive: true });
    writeFileSync(join(projectSkillDir, 'SKILL.md'), 'project-owned');

    const legacyLink = join(workspace, '.claude', 'skills', 'legacy-linked');
    symlinkSync(
      join(home, '.agenteam', 'skills', 'legacy-linked'),
      legacyLink,
      process.platform === 'win32' ? 'junction' : undefined,
    );

    syncProjectUserConfigFiles(workspace, { cliToolRegistryEnabled: true });
    expect(lstatSync(projectSkillDir).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(projectSkillDir, 'SKILL.md'), 'utf-8')).toBe('project-owned');
    expect(existsSync(legacyLink)).toBe(false);
  });

  it('removes a global projection shadowed by a project canonical winner', () => {
    const { home, workspace } = makeEnv();
    const globalName = 'review-helper';
    writeUserSkill(home, globalName);
    const first = syncProjectUserConfigFiles(workspace, { cliToolRegistryEnabled: true });
    const globalLink = join(first.skillsDir!, globalName);
    expect(lstatSync(globalLink).isSymbolicLink()).toBe(true);

    const projectFolder = 'local-review';
    const projectSkill = join(workspace, '.claude', 'skills', projectFolder);
    mkdirSync(projectSkill, { recursive: true });
    writeFileSync(
      join(projectSkill, 'SKILL.md'),
      `---\nname: ${globalName}\ndescription: Project winner\n---\n`,
    );
    const capabilitySnapshot: EffectiveProjectCapabilitySnapshot = {
      workspacePath: workspace,
      agentId: 'agent-1',
      revision: 'revision',
      integrityRevision: 'integrity',
      integrityIssues: [],
      candidates: [{
        id: `project:skill:${projectFolder}`,
        kind: 'skill',
        source: 'project',
        sourceLocalId: projectFolder,
        canonicalName: globalName,
        name: globalName,
        description: 'Project winner',
        path: join(projectSkill, 'SKILL.md'),
        required: false,
        systemOwned: false,
        enabled: true,
        contentSha256: 'project-winner',
      }],
      enabledSkills: [],
      enabledCommands: [],
    };

    const result = syncProjectUserConfigFiles(workspace, {
      cliToolRegistryEnabled: true,
      capabilitySnapshot,
    });

    expect(existsSync(globalLink)).toBe(false);
    expect(result.unavailableSkillNames).toEqual([]);
    expect(readFileSync(join(projectSkill, 'SKILL.md'), 'utf8')).toContain('Project winner');
  });

  itNonWindows('links AgenTeam user commands into the private projection commands directory', () => {
    const { home, workspace } = makeEnv();
    writeUserCommand(home, 'ship-it');

    const result = syncProjectUserConfigFiles(workspace, { cliToolRegistryEnabled: true });

    const linkPath = join(result.commandsDir!, 'ship-it.md');
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(linkPath, 'utf-8')).toBe('# ship-it\n');
    expect(existsSync(join(workspace, '.claude', 'commands', 'ship-it.md'))).toBe(false);
  });

  it('does not make healthy Skills unavailable when the Command source cannot be scanned', () => {
    const { home, workspace } = makeEnv();
    writeUserSkill(home, 'review-helper');
    const userCommandsPath = join(home, '.agenteam', 'commands');
    writeFileSync(userCommandsPath, 'not a directory');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const capabilitySnapshot = resolveEffectiveProjectCapabilities(workspace);

    const result = trySyncProjectUserConfigFiles(workspace, {
      cliToolRegistryEnabled: true,
      capabilitySnapshot,
    });

    expect(result.unavailableSkillNames).toEqual([]);
    expect(lstatSync(join(result.skillsDir!, 'review-helper')).isSymbolicLink()).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[private-command-projection] Failed to scan user commands'),
    );
  });

  itNonWindows('keeps already-correct managed links stable across Session births', () => {
    const { home, workspace } = makeEnv();
    writeUserSkill(home, 'review-helper');
    writeUserCommand(home, 'ship-it');
    const first = syncProjectUserConfigFiles(workspace, { cliToolRegistryEnabled: true });
    const skillLink = join(first.skillsDir!, 'review-helper');
    const commandLink = join(first.commandsDir!, 'ship-it.md');
    const before = { skill: lstatSync(skillLink).ino, command: lstatSync(commandLink).ino };

    const second = syncProjectUserConfigFiles(workspace, { cliToolRegistryEnabled: true });

    expect(first.changed).toBe(true);
    expect(second.changed).toBe(false);
    expect(lstatSync(skillLink).ino).toBe(before.skill);
    expect(lstatSync(commandLink).ino).toBe(before.command);
  });

  itNonWindows('does not project symlinked global Skill sources', () => {
    const { home, root, workspace } = makeEnv();
    const globalSkills = join(home, '.agenteam', 'skills');
    const outsideSkill = join(root, 'outside-skill');
    writeUserSkill(home, 'real-skill');
    mkdirSync(outsideSkill, { recursive: true });
    writeFileSync(join(outsideSkill, 'SKILL.md'), 'outside');
    symlinkSync(join(globalSkills, 'real-skill'), join(globalSkills, 'inside-alias'), 'dir');
    symlinkSync(outsideSkill, join(globalSkills, 'outside-alias'), 'dir');

    const result = syncProjectUserConfigFiles(workspace, { cliToolRegistryEnabled: true });

    expect(existsSync(join(result.skillsDir!, 'real-skill'))).toBe(true);
    expect(existsSync(join(result.skillsDir!, 'inside-alias'))).toBe(false);
    expect(existsSync(join(result.skillsDir!, 'outside-alias'))).toBe(false);
  });

  itNonWindows('preserves foreign project symlinks in workspace without deleting them', () => {
    const { home, root, workspace } = makeEnv();
    writeUserSkill(home, 'review-helper');
    const foreignTarget = join(root, 'foreign-skill');
    mkdirSync(foreignTarget, { recursive: true });
    writeFileSync(join(foreignTarget, 'SKILL.md'), 'foreign-project-skill', 'utf8');
    const projectSkillsDir = join(workspace, '.claude', 'skills');
    mkdirSync(projectSkillsDir, { recursive: true });
    const linkPath = join(projectSkillsDir, 'review-helper');
    symlinkSync(foreignTarget, linkPath, 'dir');

    const result = syncProjectUserConfigFiles(workspace, { cliToolRegistryEnabled: true });
    expect(readFileSync(join(linkPath, 'SKILL.md'), 'utf8')).toBe('foreign-project-skill');
    expect(result.unavailableSkillNames).toEqual([]);
  });

  it('only rewrites/reports mcp.json when the projected bytes change', () => {
    const { workspace } = makeEnv();
    const mcpServers: McpServerDefinition[] = [{
      id: 'local-tools',
      name: 'Local Tools',
      type: 'stdio',
      isBuiltin: false,
      command: 'node',
      args: ['server.js'],
    }];
    const options = { cliToolRegistryEnabled: true, agentId: 'agent-1', mcpServers };

    const first = syncProjectUserConfigFiles(workspace, options);
    expect(first.changed).toBe(true);
    expect(first.mcpConfigPath).toBeTruthy();
    const projected = readFileSync(first.mcpConfigPath!, 'utf8');
    expect(projected).toContain('"local-tools"');

    const second = syncProjectUserConfigFiles(workspace, options);
    expect(second.changed).toBe(false);
    expect(readFileSync(second.mcpConfigPath!, 'utf8')).toBe(projected);

    const third = syncProjectUserConfigFiles(workspace, {
      ...options,
      mcpServers: [{ ...mcpServers[0]!, args: ['changed.js'] }],
    });
    expect(third.changed).toBe(true);
    expect(readFileSync(third.mcpConfigPath!, 'utf8')).toContain('changed.js');
  });

  it('reports sync failures without throwing from the tolerant wrapper', () => {
    const { home, root, workspace } = makeEnv();
    writeUserSkill(home, 'review-helper');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Passing a mismatched globalSkillInventory root triggers the safety guard inside syncProjectUserConfigFiles.
    const result = trySyncProjectUserConfigFiles(
      workspace,
      {
        cliToolRegistryEnabled: true,
        globalSkillInventory: createGlobalSkillInventorySnapshot({
          rootPath: join(root, 'wrong-root'),
          cliToolRegistryEnabled: true,
        }),
      },
      'test-sync',
    );

    expect(result).toEqual({ changed: false, unavailableSkillNames: [] });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[test-sync] project user config sync failed; continuing without refreshed projection:'),
      expect.any(String),
    );
  });

  it('projects required system skills and user skills into claudeProjectDir/.claude/skills for Chinese workspaces without exposing mcp.json', () => {
    const { home, root } = makeEnv();
    const chineseWorkspace = join(root, '乱七八糟');
    mkdirSync(chineseWorkspace, { recursive: true });
    writeUserSkill(home, 'novel-recommender');
    const mcpServers: McpServerDefinition[] = [{
      id: 'secret-tools',
      name: 'Secret Tools',
      type: 'stdio',
      isBuiltin: false,
      command: 'node',
      args: ['server.js'],
      env: { API_TOKEN: 'super-secret' },
    }];

    const result = syncProjectUserConfigFiles(chineseWorkspace, {
      cliToolRegistryEnabled: true,
      mcpServers,
    });

    // Workspace remains 100% unpolluted even for non-ASCII workspace names.
    expect(existsSync(join(chineseWorkspace, '.claude', 'skills', 'agenteam-task-alignment'))).toBe(false);
    expect(result.claudeProjectDir).toBeDefined();
    expect(result.claudeProjectDir).toMatch(/claude-project$/);
    // All required system skills (including task-alignment & memory-update) and enabled global skills are projected.
    for (const requiredSkill of ['agenteam-task-alignment', 'agenteam-memory-update', 'novel-recommender']) {
      const projectedLink = join(result.claudeProjectDir!, '.claude', 'skills', requiredSkill);
      expect(lstatSync(projectedLink).isSymbolicLink()).toBe(true);
      expect(existsSync(join(projectedLink, 'SKILL.md'))).toBe(true);
    }
    // mcp.json stays in projectionDir, isolated outside claudeProjectDir.
    expect(result.mcpConfigPath).toBeDefined();
    expect(existsSync(join(result.claudeProjectDir!, 'mcp.json'))).toBe(false);

    // Disabling a normal global skill removes it from claudeProjectDir/.claude/skills while preserving required skills.
    writeFileSync(
      join(home, '.agenteam', 'skills-config.json'),
      JSON.stringify({ disabled: ['novel-recommender', 'agenteam-task-alignment'] }),
    );
    const updated = syncProjectUserConfigFiles(chineseWorkspace, {
      cliToolRegistryEnabled: true,
      mcpServers,
    });
    expect(updated.changed).toBe(true);
    expect(existsSync(join(result.claudeProjectDir!, '.claude', 'skills', 'novel-recommender'))).toBe(false);
    expect(existsSync(join(result.claudeProjectDir!, '.claude', 'skills', 'agenteam-task-alignment', 'SKILL.md'))).toBe(true);
  });
});
