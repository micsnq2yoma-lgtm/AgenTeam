import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { upsertEmployee } from '../employees/employee-store';
import { buildAntigravitySpawnArgs } from '../runtimes/antigravity-args';
import { buildClaudeCodeAdditionalDirArgs } from '../runtimes/claude-code';
import { mergeCodexWritableRoots } from '../runtimes/codex';
import {
  resolveAntigravityWorkspaceInstructions,
  resolveCodexWorkspaceInstructions,
  resolveNativeClaudeLayeredSoulInstructions,
} from '../runtimes/workspace-instructions';
import { buildSystemPromptAppend } from '../system-prompt';
import {
  isPathWithinAllowedRoots,
  resolveTeamWorkspacePathsForSession,
} from './team-workspace-paths';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('ISS-005 Phase 3: Dual-directory isolation across all 4 runtimes', () => {
  it('resolves session paths with employee workdirId, validates allowed roots safely, and falls back when external dir is missing', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'p3-home-'));
    const soulHome = await mkdtemp(join(tmpdir(), 'p3-soul-'));
    const repoMain = await mkdtemp(join(tmpdir(), 'p3-repo-main-'));
    const repoHub = await mkdtemp(join(tmpdir(), 'p3-repo-hub-'));
    tempDirs.push(homeDir, soulHome, repoMain, repoHub);

    upsertEmployee(
      {
        id: 'emp-hub',
        teamAgentId: 'agent-1',
        name: 'Hub Specialist',
        workdirId: 'repo-hub',
        activeSessionId: 'sess-hub-1',
        archivedSessionIds: [],
        createdAt: '2026-12-06T00:00:00.000Z',
        updatedAt: '2026-12-06T00:00:00.000Z',
      },
      { homeDir },
    );

    const projects = [
      {
        id: 'proj-1',
        name: 'AgenTeam',
        path: soulHome,
        agentId: 'agent-1',
        workingDirectories: [
          { id: 'repo-main', path: repoMain, primary: true },
          { id: 'repo-hub', path: repoHub },
        ],
      },
    ];

    const resolved = resolveTeamWorkspacePathsForSession(soulHome, {
      sessionId: 'sess-hub-1',
      homeDir,
      projects,
    });
    expect(resolved.soulHomeDir).toBe(soulHome);
    expect(resolved.executionCwd).toBe(repoHub);
    expect(resolved.isDualDirectoryMode).toBe(true);
    expect(resolved.additionalReadWriteDirs).toEqual([resolve(soulHome), resolve(repoMain)]);

    // Prefix collision guard: sibling directory sharing prefix must NOT be allowed
    const siblingPrefix = `${soulHome}-evil`;
    expect(isPathWithinAllowedRoots(join(soulHome, 'memory', '2026-12-06.md'), resolved.additionalReadWriteDirs)).toBe(true);
    expect(isPathWithinAllowedRoots(join(siblingPrefix, 'secret.txt'), resolved.additionalReadWriteDirs)).toBe(false);
    expect(isPathWithinAllowedRoots(join(soulHome, '..', 'outside.txt'), resolved.additionalReadWriteDirs)).toBe(false);

    // Non-existent external executionCwd gracefully falls back to soulHomeDir
    const missingResolved = resolveTeamWorkspacePathsForSession(soulHome, {
      projects: [
        {
          id: 'proj-missing',
          name: 'Missing',
          path: soulHome,
          workingDirectories: [{ id: 'gone', path: join(soulHome, 'does-not-exist'), primary: true }],
        },
      ],
    });
    expect(missingResolved.executionCwd).toBe(soulHome);
    expect(missingResolved.isDualDirectoryMode).toBe(false);
  });

  it('builds isolated --add-dir / writableRoots and dual-source L0+L1+L2 soul injection across Builtin, agy, Codex, and Claude Code', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'p3-4rt-home-'));
    const soulHome = await mkdtemp(join(tmpdir(), 'p3-4rt-soul-'));
    const externalRepo = await mkdtemp(join(tmpdir(), 'p3-4rt-repo-'));
    tempDirs.push(homeDir, soulHome, externalRepo);

    // L0 Global Owner Profile
    await mkdir(join(homeDir, 'profile'), { recursive: true });
    await writeFile(join(homeDir, 'profile', 'USER.md'), 'L0 Boss Rule: always verify tests.');

    // L1 Team Soul (mix of new-layout and legacy rules inside soulHomeDir)
    await mkdir(join(soulHome, 'soul'), { recursive: true });
    await mkdir(join(soulHome, '.claude', 'rules'), { recursive: true });
    await writeFile(join(soulHome, 'TEAM.md'), 'L1 Team Charter from soulHomeDir.');
    await writeFile(join(soulHome, 'soul', 'SOUL.md'), 'L1 Team Soul from soulHomeDir.');
    await writeFile(join(soulHome, '.claude', 'rules', '04-MEMORY.md'), 'L1 Long-Term Memory from soulHomeDir.');

    // L2 Employee Persona inside soulHomeDir
    await mkdir(join(soulHome, 'employees', 'emp-4'), { recursive: true });
    await writeFile(join(soulHome, 'employees', 'emp-4', 'IDENTITY.md'), 'L2 Employee #4 Backend Lead.');

    // External Git repository engineering rules (zero AgenTeam soul files written here)
    await writeFile(join(externalRepo, 'CLAUDE.md'), 'Repo Engineering Convention: strict TypeScript.');
    await writeFile(join(externalRepo, 'AGENTS.md'), 'Repo Engineering Convention: strict TypeScript.');

    // 1. Builtin SDK & Claude Code CLI supplement (dual-source + deduplicated against externalRepo/CLAUDE.md)
    const claudeSupplement = resolveNativeClaudeLayeredSoulInstructions(soulHome, {
      homeDir,
      executionCwd: externalRepo,
    });
    expect(claudeSupplement).toContain('L0 Boss Rule: always verify tests.');
    expect(claudeSupplement).toContain('L1 Team Charter from soulHomeDir.');
    expect(claudeSupplement).toContain('L1 Team Soul from soulHomeDir.');
    expect(claudeSupplement).toContain('L1 Long-Term Memory from soulHomeDir.');
    // Repo's own CLAUDE.md is loaded natively from executionCwd, so not duplicated in supplement
    expect(claudeSupplement).not.toContain('Repo Engineering Convention: strict TypeScript.');

    // Claude Code CLI `--add-dir` launch args
    const ccAddDirArgs = buildClaudeCodeAdditionalDirArgs([soulHome, externalRepo, soulHome], {
      excludeDir: externalRepo,
    });
    expect(ccAddDirArgs).toEqual(['--add-dir', resolve(soulHome)]);

    // 2. Official Antigravity (`agy`): `--add-dir <soulHome>` + dual-source rules (deduplicates AGENTS.md)
    const agyArgs = buildAntigravitySpawnArgs('agy', [soulHome]);
    const addDirIdx = agyArgs.indexOf('--add-dir');
    expect(addDirIdx).toBeGreaterThan(-1);
    expect(agyArgs[addDirIdx + 1]).toBe(resolve(soulHome));

    const agySupplement = resolveAntigravityWorkspaceInstructions(soulHome, {
      homeDir,
      executionCwd: externalRepo,
    });
    expect(agySupplement).toContain('L0 Boss Rule: always verify tests.');
    expect(agySupplement).toContain('L1 Team Charter from soulHomeDir.');
    expect(agySupplement).toContain('L1 Long-Term Memory from soulHomeDir.');
    // AGENTS.md in externalRepo has identical SHA-256 to CLAUDE.md, so not duplicated
    expect(agySupplement).not.toContain('Repo Engineering Convention: strict TypeScript.');

    // 3. Codex (`managed` & `system`): `writableRoots` merges executionCwd + soulHomeDir + dual-source instructions
    const mergedCodexPolicy = mergeCodexWritableRoots(undefined, externalRepo, [soulHome]);
    expect(mergedCodexPolicy.type).toBe('workspaceWrite');
    expect(mergedCodexPolicy.writableRoots).toEqual([resolve(externalRepo), resolve(soulHome)]);

    const codexSupplement = resolveCodexWorkspaceInstructions(soulHome, {
      homeDir,
      executionCwd: externalRepo,
    });
    expect(codexSupplement).toContain('L0 Boss Rule: always verify tests.');
    expect(codexSupplement).toContain('L1 Team Charter from soulHomeDir.');
    expect(codexSupplement).toContain('L1 Long-Term Memory from soulHomeDir.');
    expect(codexSupplement).not.toContain('Repo Engineering Convention: strict TypeScript.');

    // 4. Unified `buildSystemPromptAppend` across all 4 runtimes emits `<agenteam-employee-persona>` + `<agenteam-workspace-layout>`
    for (const runtime of ['builtin', 'claude-code', 'codex', 'antigravity'] as const) {
      const prompt = buildSystemPromptAppend(
        { type: 'desktop' },
        {
          runtime,
          workspacePath: soulHome,
          executionCwd: externalRepo,
          additionalReadWriteDirs: [soulHome],
          employeeId: 'emp-4',
          homeDir,
        },
      );
      expect(prompt).toContain('<agenteam-employee-persona employee-id="emp-4" source="workspace-identity">');
      expect(prompt).toContain('L2 Employee #4 Backend Lead.');
      expect(prompt).toContain('<agenteam-workspace-layout>');
      expect(prompt).toContain(`Execution Working Directory (cwd): ${externalRepo}`);
      expect(prompt).toContain(`Team Soul & Memory Home (trusted read/write): ${soulHome}`);
    }

    // External repo remains 100% unpolluted (no .claude/rules/, no .agents/, no memory/)
    expect(existsSync(join(externalRepo, '.claude'))).toBe(false);
    expect(existsSync(join(externalRepo, '.agents'))).toBe(false);
    expect(existsSync(join(externalRepo, 'memory'))).toBe(false);
  });
});
