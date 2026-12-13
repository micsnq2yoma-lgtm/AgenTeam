import { describe, expect, it, vi } from 'vitest';

import type { Project } from '@/config/types';
import {
  getBuiltinTeamTemplate,
  getMemberIdentityPrompt,
  getTemplateModePrompts,
  resolveMemberPresetId,
} from './builtinTemplates';
import {
  EMPLOYEE_IDENTITY_MAX_BYTES,
  buildSyncedEmployeeIdentityMd,
  buildSyncedTeamMd,
  canSyncDefaultPromptsForProject,
  clampIdentityPromptToMaxBytes,
  resolveDefaultPromptSyncDefaults,
  syncTeamDefaultPrompts,
} from './defaultPromptSync';

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'proj-1',
    name: 'demo-team',
    path: '/Users/demo/.agenteam/projects/demo-team',
    providerId: null,
    permissionMode: null,
    agentId: 'agent-1',
    ...overrides,
  };
}

describe('defaultPromptSync', () => {
  it('auto-detects built-in templateId and domainMode from project metadata', () => {
    const advisory = resolveDefaultPromptSyncDefaults(
      makeProject({ templateId: 'advisory-team' }),
      'zh-CN',
    );
    expect(advisory.detectedTemplateId).toBe('advisory-team');
    expect(advisory.detectedDomainMode).toBe('general');
    expect(advisory.linkedWorkDir).toBeUndefined();
    expect(advisory.locale).toBe('zh-CN');

    const codingExec = resolveDefaultPromptSyncDefaults(
      makeProject({
        templateId: 'project-execution',
        workingDirectories: [{ id: 'wd-1', path: 'C:/repo/AgenTeam' }],
      }),
      'en-US',
    );
    expect(codingExec.detectedTemplateId).toBe('project-execution');
    expect(codingExec.detectedDomainMode).toBe('coding');
    expect(codingExec.linkedWorkDir).toBe('C:/repo/AgenTeam');
    expect(codingExec.locale).toBe('en-US');

    const legacy = resolveDefaultPromptSyncDefaults(
      makeProject({ templateId: undefined }),
      'zh-CN',
    );
    expect(legacy.detectedTemplateId).toBeNull();
    expect(legacy.detectedDomainMode).toBe('general');

    const custom = resolveDefaultPromptSyncDefaults(
      makeProject({ templateId: 'custom-legacy-template' }),
      'zh-CN',
    );
    expect(custom.detectedTemplateId).toBeNull();
  });

  it('builds TEAM.md from the single-source built-in template and preserves linked working directory', () => {
    const template = getBuiltinTeamTemplate('project-execution');
    const expectedBase = getTemplateModePrompts(template, 'coding').teamMd['zh-CN'];

    const withWorkDir = buildSyncedTeamMd(
      'project-execution',
      'coding',
      'C:/Users/dev/App',
      'zh-CN',
    );
    expect(withWorkDir).toContain(expectedBase.trim());
    expect(withWorkDir).toContain('## 关联工作目录');
    expect(withWorkDir).toContain('`C:/Users/dev/App`');

    const withoutWorkDir = buildSyncedTeamMd('advisory-team', 'general', undefined, 'en-US');
    const advisoryEn = getTemplateModePrompts(
      getBuiltinTeamTemplate('advisory-team'),
      'general',
    ).teamMd['en-US'];
    expect(withoutWorkDir).toBe(advisoryEn);
    expect(withoutWorkDir).not.toContain('Linked Working Directory');
  });

  it('clamps IDENTITY.md strictly below the 4 KB UTF-8 ceiling including the exact 4096-byte boundary', () => {
    const hugeCjk = '中'.repeat(2000); // 6000 UTF-8 bytes
    const clampedCjk = clampIdentityPromptToMaxBytes(hugeCjk, EMPLOYEE_IDENTITY_MAX_BYTES);
    expect(new TextEncoder().encode(clampedCjk).byteLength).toBeLessThan(
      EMPLOYEE_IDENTITY_MAX_BYTES,
    );
    expect(clampedCjk.endsWith('\n')).toBe(true);

    // Exact 4096-byte payload (4095 ASCII bytes + '\n') must trigger truncation to <= 4095 bytes (< 4096).
    const exactBoundary = 'a'.repeat(EMPLOYEE_IDENTITY_MAX_BYTES - 1);
    const clampedBoundary = clampIdentityPromptToMaxBytes(
      exactBoundary,
      EMPLOYEE_IDENTITY_MAX_BYTES,
    );
    expect(new TextEncoder().encode(clampedBoundary).byteLength).toBeLessThan(
      EMPLOYEE_IDENTITY_MAX_BYTES,
    );
    expect(new TextEncoder().encode(clampedBoundary).byteLength).toBe(
      EMPLOYEE_IDENTITY_MAX_BYTES - 1,
    );
    expect(clampedBoundary.endsWith('\n')).toBe(true);
  });

  it('writes only TEAM.md, CLAUDE.md, and role-matched IDENTITY.md while never touching SOUL.md, MEMORY.md, memory/, or USER.md', async () => {
    const writes: Array<{ workspacePath: string; relativePath: string; content: string }> = [];
    const writeFile = vi.fn(async (workspacePath: string, relativePath: string, content: string) => {
      writes.push({ workspacePath, relativePath, content });
    });
    const patchProject = vi.fn(async () => null);

    const project = makeProject({
      templateId: undefined, // legacy team without templateId
      workingDirectories: [{ id: 'wd-1', path: '/repos/core' }],
    });

    const result = await syncTeamDefaultPrompts({
      workspacePath: project.path,
      project,
      templateId: 'advisory-team',
      domainMode: 'coding',
      language: 'zh-CN',
      syncTeamMd: true,
      syncIdentities: true,
      employees: [
        { id: 'emp-lead', name: '顾问负责人', roleTitle: '首席顾问负责人' },
        { id: 'emp-adv-1', name: '架构顾问', roleTitle: '资深顾问' },
      ],
      writeFile,
      patchProject,
    });

    expect(result.writtenFiles).toEqual([
      'TEAM.md',
      'CLAUDE.md',
      'employees/emp-lead/IDENTITY.md',
      'employees/emp-adv-1/IDENTITY.md',
    ]);
    expect(result.updatedEmployeeCount).toBe(2);
    expect(result.recordedTemplateId).toBe(true);

    // Never touch SOUL.md / MEMORY.md / memory/ / USER.md (verify both return value and actual write calls)
    const actualWrittenPaths = writes.map((w) => w.relativePath);
    expect(actualWrittenPaths).toEqual(result.writtenFiles);
    for (const file of actualWrittenPaths) {
      expect(file).not.toMatch(/SOUL\.md|MEMORY\.md|^memory\/|USER\.md/i);
    }

    // TEAM.md & CLAUDE.md mirror each other and keep linked workDir
    const teamWrite = writes.find((w) => w.relativePath === 'TEAM.md');
    const claudeWrite = writes.find((w) => w.relativePath === 'CLAUDE.md');
    expect(teamWrite?.content).toBe(claudeWrite?.content);
    expect(teamWrite?.content).toContain('/repos/core');

    // Lead vs member receive distinct role-matched IDENTITY.md prompts strictly < 4 KB
    const advisoryTpl = getBuiltinTeamTemplate('advisory-team');
    const leadPresetId = resolveMemberPresetId(advisoryTpl, 'lead')!;
    const memberPresetId = resolveMemberPresetId(advisoryTpl, 'member')!;
    const expectedLead = getMemberIdentityPrompt(advisoryTpl, 'coding', leadPresetId, 'zh-CN').trim();
    const expectedMember = getMemberIdentityPrompt(advisoryTpl, 'coding', memberPresetId, 'zh-CN').trim();
    const leadWrite = writes.find((w) => w.relativePath === 'employees/emp-lead/IDENTITY.md');
    const memberWrite = writes.find((w) => w.relativePath === 'employees/emp-adv-1/IDENTITY.md');
    expect(leadWrite?.content.trim()).toBe(expectedLead);
    expect(memberWrite?.content.trim()).toBe(expectedMember);
    expect(leadWrite?.content).not.toBe(memberWrite?.content);
    expect(new TextEncoder().encode(leadWrite!.content).byteLength).toBeLessThan(
      EMPLOYEE_IDENTITY_MAX_BYTES,
    );
    expect(new TextEncoder().encode(memberWrite!.content).byteLength).toBeLessThan(
      EMPLOYEE_IDENTITY_MAX_BYTES,
    );

    // Records built-in templateId on legacy project
    expect(patchProject).toHaveBeenCalledWith('proj-1', {
      templateId: 'advisory-team',
      templateSource: 'builtin',
    });
  });

  it('skips IDENTITY.md when syncIdentities is false and does not re-patch known built-in templateId', async () => {
    const writeFile = vi.fn(async () => {});
    const patchProject = vi.fn(async () => null);
    const project = makeProject({ templateId: 'project-execution' });

    const result = await syncTeamDefaultPrompts({
      workspacePath: project.path,
      project,
      templateId: 'project-execution',
      domainMode: 'general',
      language: 'zh-CN',
      syncTeamMd: true,
      syncIdentities: false,
      employees: [{ id: 'emp-1', name: '项目负责人', roleTitle: '负责人' }],
      writeFile,
      patchProject,
    });

    expect(result.writtenFiles).toEqual(['TEAM.md', 'CLAUDE.md']);
    expect(result.updatedEmployeeCount).toBe(0);
    expect(result.recordedTemplateId).toBe(false);
    expect(patchProject).not.toHaveBeenCalled();

    // Verify buildSyncedEmployeeIdentityMd works for English lead/member too
    const enLead = buildSyncedEmployeeIdentityMd(
      'project-execution',
      'coding',
      { name: 'Project Lead', roleTitle: 'Lead' },
      'en-US',
    );
    const enMember = buildSyncedEmployeeIdentityMd(
      'project-execution',
      'coding',
      { name: 'Worker 1', roleTitle: 'Engineer' },
      'en-US',
    );
    expect(enLead.length).toBeGreaterThan(0);
    expect(enMember.length).toBeGreaterThan(0);
    expect(enLead).not.toBe(enMember);
  });

  it('persists templateId when switching between built-in templates and tolerates patchProject failure after disk writes', async () => {
    const writeFile = vi.fn(async () => {});
    const patchProject = vi.fn(async () => null);
    const project = makeProject({ templateId: 'project-execution' });

    const switched = await syncTeamDefaultPrompts({
      workspacePath: project.path,
      project,
      templateId: 'advisory-team',
      domainMode: 'general',
      language: 'zh-CN',
      syncTeamMd: true,
      syncIdentities: false,
      writeFile,
      patchProject,
    });
    expect(switched.recordedTemplateId).toBe(true);
    expect(patchProject).toHaveBeenCalledWith('proj-1', {
      templateId: 'advisory-team',
      templateSource: 'builtin',
    });

    const failingPatch = vi.fn(async () => {
      throw new Error('disk metadata busy');
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const recovered = await syncTeamDefaultPrompts({
        workspacePath: project.path,
        project,
        templateId: 'advisory-team',
        domainMode: 'general',
        language: 'zh-CN',
        syncTeamMd: true,
        syncIdentities: false,
        writeFile,
        patchProject: failingPatch,
      });
      expect(recovered.teamMd).not.toBeNull();
      expect(recovered.writtenFiles).toEqual(['TEAM.md', 'CLAUDE.md']);
      expect(recovered.recordedTemplateId).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('hard-blocks overwriting prompts when project templateSource is imported-team-bundle or user', async () => {
    const writeFile = vi.fn(async () => {});
    const patchProject = vi.fn(async () => null);
    const importedProject = makeProject({
      templateId: 'project-execution',
      templateSource: 'imported-team-bundle',
    });

    expect(canSyncDefaultPromptsForProject(importedProject)).toBe(false);
    expect(canSyncDefaultPromptsForProject(makeProject({ templateSource: 'user' }))).toBe(false);
    expect(canSyncDefaultPromptsForProject(makeProject({ templateSource: 'builtin' }))).toBe(true);
    expect(canSyncDefaultPromptsForProject(makeProject({ templateSource: undefined }))).toBe(true);

    expect(resolveDefaultPromptSyncDefaults(importedProject, 'zh-CN').detectedTemplateId).toBeNull();

    await expect(
      syncTeamDefaultPrompts({
        workspacePath: importedProject.path,
        project: importedProject,
        templateId: 'project-execution',
        domainMode: 'general',
        language: 'zh-CN',
        syncTeamMd: true,
        syncIdentities: true,
        employees: [{ id: 'emp-1', name: 'Lead', roleTitle: 'Lead' }],
        writeFile,
        patchProject,
      }),
    ).rejects.toThrow(/imported-team-bundle/);

    expect(writeFile).not.toHaveBeenCalled();
    expect(patchProject).not.toHaveBeenCalled();
  });
});
