import { describe, expect, it } from 'vitest';

import type { AppConfig, Project } from '@/config/types';
import {
  BUILTIN_TEAM_TEMPLATES,
  buildTeamMdWithWorkDir,
  createDraftMembersFromTemplate,
  createExtraDraftMember,
  getBuiltinTeamTemplate,
  mapTemplatePermissionToEmployeeMode,
} from './builtinTemplates';
import { collectBindableImBots } from './templateProvisioner';

describe('builtinTemplates', () => {
  it('defines exactly 2 built-in AgenTeam templates with generic, privacy-free workflow prompts', () => {
    expect(BUILTIN_TEAM_TEMPLATES.map((item) => item.id)).toEqual([
      'project-execution',
      'advisory-team',
    ]);

    for (const tpl of BUILTIN_TEAM_TEMPLATES) {
      expect(tpl.members).toHaveLength(2);
      expect(tpl.members[0].roleKind).toBe('lead');
      expect(tpl.members[0].imDefaultReceiver).toBe(true);
      expect(tpl.members[1].roleKind).toBe('member');

      for (const locale of ['zh-CN', 'en-US'] as const) {
        const teamMd = tpl.defaultTeamMd[locale];
        const soulMd = tpl.defaultSoulMd[locale];
        const memoryMd = tpl.defaultMemoryMd[locale];
        expect(teamMd.trim().length).toBeGreaterThan(80);
        expect(soulMd.trim().length).toBeGreaterThan(60);
        expect(memoryMd.trim().length).toBeGreaterThan(30);

        // Ensure prompts contain zero personal paths or private machine references.
        for (const text of [teamMd, soulMd, memoryMd, ...tpl.members.map((m) => m.identityPrompt[locale])]) {
          expect(text).not.toMatch(/C:\\Users\\|\/Users\/jielu|micsnq2yoma/i);
        }
        for (const member of tpl.members) {
          const bytes = new TextEncoder().encode(member.identityPrompt[locale]).byteLength;
          expect(bytes).toBeGreaterThan(80);
          expect(bytes).toBeLessThan(4096);
        }
      }
    }
  });

  it('creates draft members and expands extra members with clean sequential names', () => {
    const execTpl = getBuiltinTeamTemplate('project-execution');
    const defaults = { runtime: 'builtin', providerId: 'anthropic', model: 'claude-sonnet-4-5' };
    const initial = createDraftMembersFromTemplate(execTpl, defaults, 'zh-CN');
    expect(initial.map((m) => m.name)).toEqual(['项目负责人', '智能体一号']);
    expect(initial[0].imDefaultReceiver).toBe(true);
    expect(initial[0].removable).toBe(false);
    expect(initial[1].removable).toBe(false);

    const extra2 = createExtraDraftMember(execTpl, initial, defaults, 'zh-CN');
    expect(extra2.name).toBe('智能体二号');
    expect(extra2.removable).toBe(true);
    expect(extra2.providerId).toBe('anthropic');
    expect(extra2.model).toBe('claude-sonnet-4-5');

    const extra3 = createExtraDraftMember(execTpl, [...initial, extra2], defaults, 'zh-CN');
    expect(extra3.name).toBe('智能体三号');

    const advisoryTpl = getBuiltinTeamTemplate('advisory-team');
    const advInitial = createDraftMembersFromTemplate(advisoryTpl, defaults, 'zh-CN');
    expect(advInitial.map((m) => m.name)).toEqual(['顾问团队负责人', '资深顾问']);
    expect(advInitial[0].permissionMode).toBe('plan');
    expect(advInitial[1].reasoningEffort).toBe('high');
    const advExtra = createExtraDraftMember(advisoryTpl, advInitial, defaults, 'zh-CN');
    expect(advExtra.name).toBe('资深顾问 2');
  });

  it('maps 4-tier template permissions to persisted EmployeeRecord permissionMode values', () => {
    expect(mapTemplatePermissionToEmployeeMode('plan')).toBe('plan');
    expect(mapTemplatePermissionToEmployeeMode('ask')).toBe('approval-required');
    expect(mapTemplatePermissionToEmployeeMode('auto')).toBe('auto');
    expect(mapTemplatePermissionToEmployeeMode('full_access')).toBe('fullAgency');
  });

  it('appends linked working directory section to TEAM.md only when provided', () => {
    const base = '# TEAM.md\n\nBody';
    expect(buildTeamMdWithWorkDir(base, '', 'zh-CN')).toBe(base);
    expect(buildTeamMdWithWorkDir(base, '/work/repo', 'zh-CN')).toContain('`/work/repo`');
    expect(buildTeamMdWithWorkDir(base, '/work/repo', 'en-US')).toContain('Linked Working Directory');
  });
});

describe('collectBindableImBots', () => {
  it('lists configured IM bots with idle/unbound candidates sorted first', () => {
    const projects: Project[] = [
      { id: 'p-busy', agentId: 'agent-busy', name: 'busy', displayName: '现有团队', path: '/p/busy', providerId: null, permissionMode: null },
      { id: 'p-idle', agentId: 'agent-idle', name: 'idle', displayName: '备用空间', path: '/p/idle', providerId: null, permissionMode: null },
    ];
    const config = {
      agents: [
        {
          id: 'agent-busy',
          name: '现有团队',
          enabled: true,
          channels: [
            {
              id: 'ch-feishu',
              type: 'feishu',
              name: '研发飞书',
              enabled: true,
              setupCompleted: true,
              feishuAppId: 'cli_123',
              feishuAppSecret: 'sec_123',
              boundEmployeeId: 'emp-existing',
            },
            {
              id: 'ch-unconfigured',
              type: 'telegram',
              name: '空机器人',
              enabled: false,
            },
          ],
        },
        {
          id: 'agent-idle',
          name: '备用空间',
          enabled: true,
          channels: [
            {
              id: 'ch-wechat',
              type: 'openclaw:openclaw-weixin',
              name: '微信助手',
              openclawPluginId: 'openclaw-weixin',
              enabled: false,
              setupCompleted: true,
            },
          ],
        },
      ],
    } as unknown as AppConfig;

    const bots = collectBindableImBots(config, projects, 'zh-CN');
    expect(bots).toHaveLength(2);
    expect(bots[0].channel.id).toBe('ch-wechat');
    expect(bots[0].isIdle).toBe(true);
    expect(bots[1].channel.id).toBe('ch-feishu');
    expect(bots[1].isIdle).toBe(false);
    expect(bots[1].sourceTeamName).toBe('现有团队');
  });
});
