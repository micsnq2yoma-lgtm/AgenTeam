import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REQUIRED_SYSTEM_SKILLS } from '../../../shared/systemSkills';
import { createGlobalSkillInventorySnapshot } from '../../global-skill-inventory';
import {
  cleanupLegacyWorkspaceSkillJunctions,
  syncProjectUserConfigFiles,
} from '../../utils/project-user-config-sync';
import { resolveAntigravityWorkspaceInstructions } from '../workspace-instructions';
import { compileUnifiedRuntimeProjection } from './compiler';

describe('Zero-pollution 4-Runtime private projection (ISS-003 PR-2)', () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop();
      if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupEnv() {
    const root = join(tmpdir(), `agenteam-priv-proj-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    tempRoots.push(root);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);

    const userSkillsDir = join(home, '.agenteam', 'skills');
    for (const name of [...REQUIRED_SYSTEM_SKILLS, 'review-helper']) {
      const dir = join(userSkillsDir, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Skill ${name}\n---\n# ${name}\n`,
        'utf8',
      );
    }
    return { root, home, workspace, userSkillsDir };
  }

  it('projects into ~/.agenteam/run/runtime-projections/<agentId>/ with zero symlinks written into user workspace', () => {
    const { home, workspace, userSkillsDir } = setupEnv();

    // Seed a real project-local skill and a legacy managed junction inside workspace/.claude/skills.
    const localSkillDir = join(workspace, '.claude', 'skills', 'repo-local-skill');
    mkdirSync(localSkillDir, { recursive: true });
    writeFileSync(join(localSkillDir, 'SKILL.md'), '---\nname: repo-local-skill\n---\n', 'utf8');

    const legacyLink = join(workspace, '.claude', 'skills', 'review-helper');
    symlinkSync(
      join(userSkillsDir, 'review-helper'),
      legacyLink,
      process.platform === 'win32' ? 'junction' : undefined,
    );
    expect(lstatSync(legacyLink).isSymbolicLink()).toBe(true);

    const result = syncProjectUserConfigFiles(workspace, {
      agentId: 'agent-clean-1',
      cliToolRegistryEnabled: true,
    });

    // Legacy workspace junction must be cleaned, real project-local skill preserved, and zero new workspace links created.
    expect(existsSync(legacyLink)).toBe(false);
    expect(existsSync(join(localSkillDir, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(workspace, '.claude', 'skills', 'agenteam-cli'))).toBe(false);

    // Private projection bundle exists under ~/.agenteam/run/runtime-projections/agent-clean-1/
    expect(result.projectionDir).toBe(
      join(home, '.agenteam', 'run', 'runtime-projections', 'agent-clean-1'),
    );
    expect(result.claudeBundleDir).toBeDefined();
    expect(existsSync(join(result.claudeBundleDir!, '.claude-plugin', 'plugin.json'))).toBe(true);
    expect(existsSync(join(result.skillsDir!, 'review-helper', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(result.skillsDir!, 'agenteam-cli', 'SKILL.md'))).toBe(true);
  });

  it('drops the departed skill from a previously populated four-runtime projection', () => {
    const { home, workspace, userSkillsDir } = setupEnv();
    const hub = join(home, '.agenteam', 'hub');
    mkdirSync(hub, { recursive: true });
    writeFileSync(join(hub, 'skills.json'), JSON.stringify({ installed: {
      'review-helper': { teamSlug: 'a', visibility: 'team' },
    } }));
    const project = (slug: string) => {
      writeFileSync(join(hub, 'account.json'), JSON.stringify({ state: 'signedIn', teams: [{ slug }] }));
      return compileUnifiedRuntimeProjection({
        agentId: 'agent-revoke', workspacePath: workspace, scenario: { type: 'desktop' },
        globalSkillInventory: createGlobalSkillInventorySnapshot({ rootPath: userSkillsDir }),
        mcpServers: [],
      });
    };
    const before = project('a');
    expect(before.antigravitySkills.some(s => s.name === 'review-helper')).toBe(true);
    const after = project('b');
    expect(after.antigravitySkills.some(s => s.name === 'review-helper')).toBe(false);
    expect(existsSync(join(after.codexExtraSkillRoots[0], 'review-helper'))).toBe(false);
    expect(after.claudeCodeArgs).toContain(after.builtinSdkPlugin?.path);
    expect(existsSync(join(after.builtinSdkPlugin!.path, 'skills', 'review-helper'))).toBe(false);
  });

  it('compiles unified 4-runtime projection outputs (Builtin SDK, Antigravity skills index, Codex extraRoots, Claude Code args)', () => {
    const { workspace, userSkillsDir } = setupEnv();
    const globalSkillInventory = createGlobalSkillInventorySnapshot({
      rootPath: userSkillsDir,
      cliToolRegistryEnabled: true,
    });

    const compiled = compileUnifiedRuntimeProjection({
      agentId: 'agent-4rt',
      workspacePath: workspace,
      scenario: { type: 'desktop' },
      globalSkillInventory,
      mcpServers: [
        {
          id: 'custom-http',
          name: 'Custom HTTP',
          type: 'http',
          url: 'http://127.0.0.1:4321/mcp',
          isBuiltin: false,
        },
      ],
    });

    // 1. Builtin Claude SDK local plugin
    expect(compiled.builtinSdkPlugin?.type).toBe('local');
    expect(compiled.builtinSdkPlugin?.path).toBe(compiled.projection.claudeBundleDir);

    // 2. Official Antigravity (agy-acp): skills index + --add-dir
    expect(compiled.antigravitySkills.some((s) => s.name === 'review-helper')).toBe(true);
    expect(compiled.antigravityAddDirs).toContain(compiled.projection.skillsDir);
    const agyInstructions = resolveAntigravityWorkspaceInstructions(workspace, {
      skills: compiled.antigravitySkills,
    });
    expect(agyInstructions).toContain('<agenteam-skills>');
    expect(agyInstructions).toContain('review-helper');

    // 3. Codex extra skill roots
    expect(compiled.codexExtraSkillRoots).toEqual([compiled.projection.skillsDir]);

    // 4. Claude Code CLI args (--plugin-dir + --mcp-config)
    expect(compiled.claudeCodeArgs).toContain('--plugin-dir');
    expect(compiled.claudeCodeArgs).toContain(compiled.projection.claudeBundleDir);
    expect(compiled.claudeCodeArgs).toContain('--mcp-config');
    expect(compiled.projection.mcpConfigPath).toBeDefined();
    const mcpJson = JSON.parse(readFileSync(compiled.projection.mcpConfigPath!, 'utf8')) as {
      mcpServers: Record<string, { url?: string }>;
    };
    expect(mcpJson.mcpServers['custom-http']?.url).toBe('http://127.0.0.1:4321/mcp');

    // Cleanup helper is idempotent and returns 0 when already clean
    expect(cleanupLegacyWorkspaceSkillJunctions(workspace).removedCount).toBe(0);
  });
});
