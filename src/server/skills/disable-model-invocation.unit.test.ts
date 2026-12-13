import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  parseFullSkillContent,
  parseSkillFrontmatter,
  serializeSkillContent,
} from '../../shared/slashCommands';
import {
  createGlobalSkillInventorySnapshot,
  invalidateGlobalSkillInventoryCache,
} from '../global-skill-inventory';
import {
  listLiveUnifiedPlugins,
  mutateLiveSkillInvocationMode,
} from '../plugins/unified-registry';
import { materializeManagedCodexExtensions } from '../runtimes/codex';
import {
  compileProductCommand,
  compileUnifiedRuntimeProjection,
} from '../runtimes/product-extensions/compiler';
import { formatAntigravitySkillsIndex } from '../runtimes/workspace-instructions';
import { classifySidecarRequest } from '../sidecar-composition';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  invalidateGlobalSkillInventoryCache();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('disableModelInvocation end-to-end contracts (TDD)', () => {
  it('parses both kebab-case and camelCase frontmatter with deterministic precedence and canonical serialization', () => {
    const camelOnly = `---
name: deploy-prod
description: Deploy production artifacts
disableModelInvocation: true
---

Run deploy checklist.
`;
    const kebabWins = `---
name: deploy-prod
description: Deploy production artifacts
disable-model-invocation: false
disableModelInvocation: true
---

Run deploy checklist.
`;
    const fullCamel = parseFullSkillContent(camelOnly);
    expect(fullCamel.frontmatter['disable-model-invocation']).toBe(true);

    const headCamel = parseSkillFrontmatter(camelOnly);
    expect(headCamel.disableModelInvocation).toBe(true);

    const fullKebabWins = parseFullSkillContent(kebabWins);
    expect(fullKebabWins.frontmatter['disable-model-invocation']).toBe(false);

    const headKebabWins = parseSkillFrontmatter(kebabWins);
    expect(headKebabWins.disableModelInvocation).toBe(false);

    const serialized = serializeSkillContent(fullCamel.frontmatter, fullCamel.body);
    expect(serialized).toContain('disable-model-invocation: true');
    expect(serialized).not.toContain('disableModelInvocation:');
  });

  it('excludes disableModelInvocation skills from <agenteam-skills> auto-discovery while keeping explicit /skill expansion working', () => {
    const fakeHome = makeTempDir('agenteam-dmi-home-');
    const workspace = makeTempDir('agenteam-dmi-ws-');
    const skillsRoot = join(fakeHome, '.agenteam', 'skills');

    // 1. Normal auto-discoverable skill
    mkdirSync(join(skillsRoot, 'normal-helper'), { recursive: true });
    writeFileSync(
      join(skillsRoot, 'normal-helper', 'SKILL.md'),
      `---
name: normal-helper
description: Always discoverable helper
---

Help normally.
`,
      'utf8',
    );

    // 2. Frontmatter camelCase disableModelInvocation: true skill
    mkdirSync(join(skillsRoot, 'manual-camel'), { recursive: true });
    writeFileSync(
      join(skillsRoot, 'manual-camel', 'SKILL.md'),
      `---
name: manual-camel
description: Secret camel manual skill
disableModelInvocation: true
---

Execute manual camel workflow for $ARGUMENTS.
`,
      'utf8',
    );

    // 3. Skill overridden to disableModelInvocation: true via skills-config.json (source SKILL.md untouched)
    const overrideSkillPath = join(skillsRoot, 'manual-override', 'SKILL.md');
    const overrideOriginal = `---
name: manual-override
description: Overridden to manual only
version: 2.1.0
model: sonnet
---

Execute overridden workflow.
`;
    mkdirSync(join(skillsRoot, 'manual-override'), { recursive: true });
    writeFileSync(overrideSkillPath, overrideOriginal, 'utf8');

    // 4. Skill with frontmatter disable-model-invocation: true overridden back to false via skills-config.json
    mkdirSync(join(skillsRoot, 'forced-auto'), { recursive: true });
    writeFileSync(
      join(skillsRoot, 'forced-auto', 'SKILL.md'),
      `---
name: forced-auto
description: Forced back into auto discovery
disable-model-invocation: true
---

Auto discover me.
`,
      'utf8',
    );

    writeFileSync(
      join(fakeHome, '.agenteam', 'skills-config.json'),
      JSON.stringify(
        {
          seeded: [],
          disabled: [],
          generation: 1,
          disableModelInvocation: {
            'manual-override': true,
            'forced-auto': false,
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const inventory = createGlobalSkillInventorySnapshot({ rootPath: skillsRoot });
    const byFolder = new Map(inventory.entries.map((entry) => [entry.folderName, entry]));
    expect(byFolder.get('normal-helper')?.disableModelInvocation).toBe(false);
    expect(byFolder.get('manual-camel')?.disableModelInvocation).toBe(true);
    expect(byFolder.get('manual-override')?.disableModelInvocation).toBe(true);
    expect(byFolder.get('forced-auto')?.disableModelInvocation).toBe(false);

    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    try {
      const compiled = compileUnifiedRuntimeProjection({
        workspacePath: workspace,
        scenario: { type: 'desktop' },
        enabledPluginIds: [],
        mcpServers: [],
        userConfigRoot: join(fakeHome, '.agenteam'),
        globalSkillInventory: inventory,
        agentId: 'test-agent-dmi',
      });

      // Antigravity <agenteam-skills> must NOT contain manual-only skills (0 token injection)
      const agyIndex = formatAntigravitySkillsIndex(compiled.antigravitySkills);
      expect(agyIndex).toContain('normal-helper');
      expect(agyIndex).toContain('forced-auto');
      expect(agyIndex).not.toContain('manual-camel');
      expect(agyIndex).not.toContain('Secret camel manual skill');
      expect(agyIndex).not.toContain('manual-override');
      expect(agyIndex).not.toContain('Overridden to manual only');

      // Builtin & Claude Code private projection must materialize canonical
      // `disable-model-invocation: true` for overridden / camelCase skills without mutating source SKILL.md
      const projectedOverrideSkillMd = join(
        compiled.projection.claudeProjectDir!,
        '.claude',
        'skills',
        'manual-override',
        'SKILL.md',
      );
      const projectedOverrideContent = readFileSync(projectedOverrideSkillMd, 'utf8');
      expect(projectedOverrideContent).toContain('disable-model-invocation: true');
      // Custom third-party frontmatter fields are preserved verbatim during materialization
      expect(projectedOverrideContent).toContain('version: 2.1.0');
      expect(projectedOverrideContent).toContain('model: sonnet');
      expect(readFileSync(overrideSkillPath, 'utf8')).toBe(overrideOriginal);

      const projectedCamelSkillMd = join(
        compiled.projection.claudeProjectDir!,
        '.claude',
        'skills',
        'manual-camel',
        'SKILL.md',
      );
      expect(readFileSync(projectedCamelSkillMd, 'utf8')).toContain('disable-model-invocation: true');

      // Explicit /skill-name manual invocation still expands full SKILL.md body
      const expandedCamel = compileProductCommand('/manual-camel release-v0813', compiled.snapshot);
      expect(expandedCamel).not.toBeNull();
      expect(expandedCamel?.commandName).toBe('manual-camel');
      expect(expandedCamel?.runtimeText).toContain('Execute manual camel workflow for release-v0813.');

      const expandedOverride = compileProductCommand('/manual-override check-all', compiled.snapshot);
      expect(expandedOverride).not.toBeNull();
      expect(expandedOverride?.runtimeText).toContain('Execute overridden workflow.');
      expect(expandedOverride?.runtimeText).toContain('check-all');

      // Codex Runtime: materializeManagedCodexExtensions must omit manual-only skills
      // from auto-discovery skill roots while keeping auto-discoverable skills projected
      const codexMat = materializeManagedCodexExtensions(compiled.snapshot);
      try {
        const projectedNames = codexMat.skills.map((s) => s.name);
        expect(projectedNames).toContain('normal-helper');
        expect(projectedNames).toContain('forced-auto');
        expect(projectedNames).not.toContain('manual-camel');
        expect(projectedNames).not.toContain('manual-override');
      } finally {
        codexMat.cleanup();
      }
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
    }
  });

  it('persists user-level override via mutateLiveSkillInvocationMode while preserving legacy skills-config.json and exposes state in UnifiedPluginRegistry', () => {
    const fakeHome = makeTempDir('agenteam-dmi-registry-');
    const skillsRoot = join(fakeHome, '.agenteam', 'skills');
    const skillDir = join(skillsRoot, 'heavy-report');
    const skillMdPath = join(skillDir, 'SKILL.md');
    const originalSkillMd = `---
name: heavy-report
description: Heavy quarterly report generator
---

Generate quarterly report.
`;
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(skillMdPath, originalSkillMd, 'utf8');

    // Legacy skills-config.json without disableModelInvocation field
    const configPath = join(fakeHome, '.agenteam', 'skills-config.json');
    writeFileSync(
      configPath,
      JSON.stringify({ seeded: ['heavy-report'], disabled: ['old-skill'], generation: 4 }, null, 2),
      'utf8',
    );

    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    try {
      const before = listLiveUnifiedPlugins().find((p) => p.id === 'skill:heavy-report');
      expect(before?.disableModelInvocation).toBe(false);

      const mutation = mutateLiveSkillInvocationMode({
        pluginId: 'skill:heavy-report',
        disableModelInvocation: true,
      });
      expect(mutation.success).toBe(true);
      expect(mutation.disableModelInvocation).toBe(true);

      // Source SKILL.md stays untouched; legacy config fields preserved; generation incremented
      expect(readFileSync(skillMdPath, 'utf8')).toBe(originalSkillMd);
      const savedConfig = JSON.parse(readFileSync(configPath, 'utf8')) as {
        seeded: string[];
        disabled: string[];
        generation: number;
        disableModelInvocation?: Record<string, boolean>;
      };
      expect(savedConfig.seeded).toEqual(['heavy-report']);
      expect(savedConfig.disabled).toEqual(['old-skill']);
      expect(savedConfig.generation).toBe(5);
      expect(savedConfig.disableModelInvocation).toEqual({ 'heavy-report': true });

      const after = listLiveUnifiedPlugins().find((p) => p.id === 'skill:heavy-report');
      expect(after?.disableModelInvocation).toBe(true);

      // Sidecar route classification accepts the new endpoint as common
      expect(
        classifySidecarRequest(
          new Request('http://127.0.0.1:31415/api/plugins/unified/skill-invocation', {
            method: 'POST',
          }),
        ),
      ).toBe('common');
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
    }
  });

  it('B1: disables native .agents/skills manual-only skill via Codex skills.config enabled=false', () => {
    const fakeHome = makeTempDir('agenteam-dmi-codex-b1-home-');
    const workspace = makeTempDir('agenteam-dmi-codex-b1-ws-');
    const skillsRoot = join(fakeHome, '.agenteam', 'skills');
    mkdirSync(skillsRoot, { recursive: true });

    const nativeSkillDir = join(workspace, '.agents', 'skills', 'native-manual');
    const nativeSkillMd = join(nativeSkillDir, 'SKILL.md');
    mkdirSync(nativeSkillDir, { recursive: true });
    writeFileSync(
      nativeSkillMd,
      `---
name: native-manual
description: Native workspace manual-only skill
disable-model-invocation: true
---

Run native manual checklist.
`,
      'utf8',
    );

    const inventory = createGlobalSkillInventorySnapshot({ rootPath: skillsRoot });
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    try {
      const compiled = compileUnifiedRuntimeProjection({
        workspacePath: workspace,
        scenario: { type: 'desktop' },
        enabledPluginIds: [],
        mcpServers: [],
        userConfigRoot: join(fakeHome, '.agenteam'),
        globalSkillInventory: inventory,
        agentId: 'test-agent-b1',
      });

      const codexMat = materializeManagedCodexExtensions(compiled.snapshot);
      try {
        expect(codexMat.skills.map((s) => s.name)).not.toContain('native-manual');
        const skillsConfigArg = codexMat.configArgs.find((arg) =>
          arg.startsWith('skills.config='),
        );
        expect(skillsConfigArg).toBeDefined();
        expect(skillsConfigArg).toContain('native-manual');
        expect(skillsConfigArg).toContain('SKILL.md');
        expect(skillsConfigArg).toContain('enabled=false');
      } finally {
        codexMat.cleanup();
      }
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
    }
  });

  it('B2: rejects mutateLiveSkillInvocationMode for missing global skills without touching skills-config.json and isolates project-local skills from global overrides', () => {
    const fakeHome = makeTempDir('agenteam-dmi-b2-home-');
    const workspace = makeTempDir('agenteam-dmi-b2-ws-');
    const skillsRoot = join(fakeHome, '.agenteam', 'skills');
    mkdirSync(skillsRoot, { recursive: true });

    // Create a project-local skill that shares a name with a global override entry
    const projectSkillDir = join(workspace, '.claude', 'skills', 'shared-name');
    mkdirSync(projectSkillDir, { recursive: true });
    writeFileSync(
      join(projectSkillDir, 'SKILL.md'),
      `---
name: shared-name
description: Project-local skill without disable-model-invocation
---

Run project-local steps.
`,
      'utf8',
    );

    const configPath = join(fakeHome, '.agenteam', 'skills-config.json');
    const initialConfig = {
      seeded: [],
      disabled: [],
      generation: 2,
      disableModelInvocation: { 'shared-name': true },
    };
    writeFileSync(configPath, `${JSON.stringify(initialConfig, null, 2)}\n`, 'utf8');

    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    try {
      // 1. Mutating a non-global (e.g. project-only or non-existent) skill is rejected cleanly
      const rejected = mutateLiveSkillInvocationMode({
        pluginId: 'skill:project-only-skill',
        disableModelInvocation: true,
      });
      expect(rejected.success).toBe(false);
      expect(rejected.error).toContain('not found');
      const configAfterReject = JSON.parse(readFileSync(configPath, 'utf8')) as typeof initialConfig;
      expect(configAfterReject).toEqual(initialConfig);

      // 2. Project-local skill in UnifiedPluginRegistry must NOT inherit global override
      const projectPlugin = listLiveUnifiedPlugins({ workspacePath: workspace }).find(
        (p) => p.id === 'skill:shared-name',
      );
      expect(projectPlugin?.origin).toBe('project-local');
      expect(projectPlugin?.disableModelInvocation).toBe(false);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
    }
  });
});
