import { describe, expect, it } from 'vitest';

import type { AppConfig, Project } from '@/config/types';
import { buildAgentForProject } from '../../../shared/agentWorkspaceIdentity';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
} from '../../../shared/executionTarget';
import { CODEX_SUBSCRIPTION_PROVIDER_ID } from '../../../shared/config-types';
import { ANTIGRAVITY_FULL_ACCESS } from '../../../shared/types/runtime';
import {
  applyTemplateDomainMode,
  BUILTIN_TEAM_TEMPLATES,
  buildTeamMdWithWorkDir,
  createDraftMembersFromTemplate,
  createExtraDraftMember,
  DEFAULT_TEMPLATE_DOMAIN_MODE,
  getBuiltinTeamTemplate,
  getTemplateModePrompts,
  mapTemplatePermissionToEmployeeMode,
  TEMPLATE_DOMAIN_MODES,
  type TemplateMemberDraft,
} from './builtinTemplates';
import {
  buildEmployeeDefaultTarget,
  buildTemplateTeamAgentDefaults,
  collectBindableImBots,
} from './templateProvisioner';

describe('builtinTemplates', () => {
  it('defines exactly 2 built-in templates with clean localized prompts in every domain mode', () => {
    expect(BUILTIN_TEAM_TEMPLATES.map((item) => item.id)).toEqual([
      'project-execution',
      'advisory-team',
    ]);

    for (const tpl of BUILTIN_TEAM_TEMPLATES) {
      expect(tpl.members).toHaveLength(2);
      expect(tpl.members[0].roleKind).toBe('lead');
      expect(tpl.members[0].imDefaultReceiver).toBe(true);
      expect(tpl.members[1].roleKind).toBe('member');

      for (const mode of TEMPLATE_DOMAIN_MODES) {
        const prompts = getTemplateModePrompts(tpl, mode);
        for (const locale of ['zh-CN', 'en-US'] as const) {
          const teamMd = prompts.teamMd[locale];
          const soulMd = prompts.soulMd[locale];
          const memoryMd = prompts.memoryMd[locale];
          expect(teamMd.trim().length).toBeGreaterThan(80);
          expect(soulMd.trim().length).toBeGreaterThan(60);
          expect(memoryMd.trim().length).toBeGreaterThan(30);

          const identities = tpl.members.map((member) => prompts.memberIdentity[member.id][locale]);

          // Ensure prompts contain zero personal paths or private machine references.
          for (const text of [teamMd, soulMd, memoryMd, ...identities]) {
            expect(text).not.toMatch(/C:\\Users\\|\/Users\/jielu|micsnq2yoma/i);
          }
          for (const identity of identities) {
            const bytes = new TextEncoder().encode(identity).byteLength;
            expect(bytes).toBeGreaterThan(80);
            expect(bytes).toBeLessThan(4096);
          }
        }
      }
    }
  });

  it('defaults new teams to the general domain mode', () => {
    expect(DEFAULT_TEMPLATE_DOMAIN_MODE).toBe('general');
    for (const tpl of BUILTIN_TEAM_TEMPLATES) {
      const general = getTemplateModePrompts(tpl, 'general');
      const members = createDraftMembersFromTemplate(tpl, {}, 'zh-CN');
      for (const member of members) {
        const presetId = tpl.members.find((p) => p.roleKind === member.roleKind)!.id;
        expect(member.identityPrompt).toBe(general.memberIdentity[presetId]['zh-CN']);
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
    expect(initial.map((m) => m.permissionMode)).toEqual(['full_access', 'full_access']);

    const extra2 = createExtraDraftMember(execTpl, initial, defaults, 'zh-CN');
    expect(extra2.name).toBe('智能体二号');
    expect(extra2.removable).toBe(true);
    expect(extra2.providerId).toBe('anthropic');
    expect(extra2.model).toBe('claude-sonnet-4-5');
    expect(extra2.permissionMode).toBe('full_access');

    const extra3 = createExtraDraftMember(execTpl, [...initial, extra2], defaults, 'zh-CN');
    expect(extra3.name).toBe('智能体三号');
    expect(extra3.permissionMode).toBe('full_access');

    const advisoryTpl = getBuiltinTeamTemplate('advisory-team');
    const advInitial = createDraftMembersFromTemplate(advisoryTpl, defaults, 'zh-CN');
    expect(advInitial.map((m) => m.name)).toEqual(['顾问团队负责人', '资深顾问']);
    expect(advInitial.map((m) => m.permissionMode)).toEqual(['plan', 'plan']);
    expect(advInitial[1].reasoningEffort).toBe('high');
    const advExtra = createExtraDraftMember(advisoryTpl, advInitial, defaults, 'zh-CN');
    expect(advExtra.name).toBe('资深顾问 2');
    expect(advExtra.permissionMode).toBe('plan');
  });

  it('seeds the execution team with full autonomy and the advisory team read-only', () => {
    for (const tpl of BUILTIN_TEAM_TEMPLATES) {
      const [lead] = createDraftMembersFromTemplate(tpl, { runtime: 'builtin', providerId: 'anthropic', model: 'claude-sonnet-4-5' }, 'zh-CN');
      expect(buildTemplateTeamAgentDefaults(undefined, lead)?.permissionMode)
        .toBe(tpl.id === 'advisory-team' ? 'plan' : 'fullAgency');
    }

    // No runtime/provider/model selected yet: the built-in agent still starts fully autonomous.
    const [plainLead] = createDraftMembersFromTemplate(getBuiltinTeamTemplate('project-execution'), {}, 'zh-CN');
    expect(buildTemplateTeamAgentDefaults(undefined, plainLead)?.permissionMode).toBe('fullAgency');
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

describe('template domain modes', () => {
  // Terms that must never leak into the non-programmer general mode.
  const PROGRAMMING_TERMS = /\bgit\b|\bPR\b|\bCI\b|worktree|pull request|unit test|typecheck|\blint\b|repository|\brepo\b|\bbranch\b|\bmerge\b|代码仓|单测|分支|合并/i;

  it('keeps the organization skeleton in general prompts but strips programming jargon', () => {
    for (const tpl of BUILTIN_TEAM_TEMPLATES) {
      const general = getTemplateModePrompts(tpl, 'general');
      for (const locale of ['zh-CN', 'en-US'] as const) {
        const texts = [
          general.teamMd[locale],
          general.soulMd[locale],
          general.memoryMd[locale],
          ...tpl.members.map((member) => general.memberIdentity[member.id][locale]),
        ];
        for (const text of texts) {
          expect(text).not.toMatch(PROGRAMMING_TERMS);
        }
        // Coordinator / executor / dispatch skeleton is preserved across the prompts.
        expect(texts.join('\n')).toMatch(/负责人|Lead|总控|coordinator|派发|dispatch/i);
      }
    }
  });

  it('keeps the full software-engineering norms in coding prompts', () => {
    for (const tpl of BUILTIN_TEAM_TEMPLATES) {
      const coding = getTemplateModePrompts(tpl, 'coding');
      expect(coding.teamMd['zh-CN']).toMatch(/CI|PR|分支|合并/);
      expect(coding.teamMd['en-US']).toMatch(/CI|PR|Worktree|branch|merge/i);
    }
  });

  it('switches untouched prompts and identities to the next mode but preserves manual edits', () => {
    const tpl = getBuiltinTeamTemplate('project-execution');
    const general = getTemplateModePrompts(tpl, 'general');
    const coding = getTemplateModePrompts(tpl, 'coding');

    const base = {
      domainMode: 'general' as const,
      teamMd: general.teamMd['zh-CN'],
      soulMd: general.soulMd['zh-CN'],
      memoryMd: general.memoryMd['zh-CN'],
      members: createDraftMembersFromTemplate(tpl, {}, 'zh-CN', 'general'),
    };

    const switched = applyTemplateDomainMode(base, tpl, 'coding', 'zh-CN');
    expect(switched.domainMode).toBe('coding');
    expect(switched.teamMd).toBe(coding.teamMd['zh-CN']);
    expect(switched.soulMd).toBe(coding.soulMd['zh-CN']);
    expect(switched.memoryMd).toBe(coding.memoryMd['zh-CN']);
    expect(switched.members[0].identityPrompt).toBe(coding.memberIdentity['project-lead']['zh-CN']);

    // A hand-edited TEAM.md keeps its content; untouched identities still switch.
    const edited = {
      ...base,
      teamMd: '我的自定义提示词',
      members: base.members.map((member, index) => (
        index === 1 ? { ...member, identityPrompt: '自定义执行说明' } : member
      )),
    };
    const switchedEdited = applyTemplateDomainMode(edited, tpl, 'coding', 'zh-CN');
    expect(switchedEdited.teamMd).toBe('我的自定义提示词');
    expect(switchedEdited.members[0].identityPrompt).toBe(coding.memberIdentity['project-lead']['zh-CN']);
    expect(switchedEdited.members[1].identityPrompt).toBe('自定义执行说明');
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

describe('templateProvisioner Antigravity & CLI target persistence and session inheritance', () => {
  const baseLead: TemplateMemberDraft = {
    localId: 'project-lead',
    roleKind: 'lead',
    name: '项目负责人',
    roleTitle: '负责人',
    avatarBadge: '负',
    imDefaultReceiver: true,
    removable: false,
    runtime: 'antigravity',
    providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
    permissionMode: 'full_access',
    identityPrompt: '# Lead',
  };

  it('normalizes canonical providerId and runtime in buildEmployeeDefaultTarget for local CLI runtimes', () => {
    expect(buildEmployeeDefaultTarget({ ...baseLead, providerId: '' })).toEqual({
      runtime: 'antigravity',
      providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
    });

    expect(buildEmployeeDefaultTarget({
      ...baseLead,
      runtime: 'claude-code',
      providerId: '',
      model: 'sonnet',
    })).toEqual({
      runtime: 'claude-code',
      providerId: CLAUDE_CODE_CLI_PROVIDER_ID,
      model: 'sonnet',
      reasoningEffort: 'high',
    });

    expect(buildEmployeeDefaultTarget({
      ...baseLead,
      runtime: 'codex',
      providerId: '',
      model: 'gpt-5.3-codex',
    })).toEqual({
      runtime: 'codex',
      providerId: SYSTEM_CODEX_PROVIDER_ID,
      model: 'gpt-5.3-codex',
      reasoningEffort: 'high',
    });
  });

  it('propagates Antigravity lead execution defaults onto AgentConfig cleanly without falling back to builtin', () => {
    const agentDefaults = buildTemplateTeamAgentDefaults(
      { enabled: true, heartbeat: { enabled: true, intervalMinutes: 30 } },
      baseLead,
    );

    expect(agentDefaults).toEqual({
      enabled: true,
      heartbeat: { enabled: true, intervalMinutes: 30 },
      runtime: 'antigravity',
      runtimeConfig: {
        source: 'system-cli',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
        permissionMode: ANTIGRAVITY_FULL_ACCESS,
      },
    });

    const project: Project = {
      id: 'proj-agy',
      name: '项目执行团队',
      path: '/Users/me/.agenteam/projects/项目执行团队',
      providerId: null,
      permissionMode: null,
    };
    const agent = buildAgentForProject(project, { agentId: 'agent-agy', agentDefaults });

    expect(agent.runtime).toBe('antigravity');
    expect(agent.runtimeConfig).toEqual({
      source: 'system-cli',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      permissionMode: ANTIGRAVITY_FULL_ACCESS,
    });
    expect(agent.providerId).toBeUndefined();
    expect(agent.model).toBeUndefined();
  });

  it('propagates Managed Codex and Builtin API lead execution defaults onto AgentConfig cleanly', () => {
    const managedDefaults = buildTemplateTeamAgentDefaults(undefined, {
      ...baseLead,
      runtime: 'codex',
      providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
      model: 'gpt-5.4',
      permissionMode: 'auto',
    });
    expect(managedDefaults).toEqual({
      runtime: 'builtin',
      providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
      model: 'gpt-5.4',
      permissionMode: 'auto',
      runtimeConfig: {
        source: 'managed-provider',
        model: 'gpt-5.4',
        reasoningEffort: 'high',
      },
    });

    const builtinDefaults = buildTemplateTeamAgentDefaults(undefined, {
      ...baseLead,
      runtime: 'builtin',
      providerId: 'google',
      model: 'gemini-3-pro',
      permissionMode: 'plan',
    });
    expect(builtinDefaults).toEqual({
      runtime: 'builtin',
      providerId: 'google',
      model: 'gemini-3-pro',
      reasoningEffort: 'high',
      permissionMode: 'plan',
    });
  });

  it('embeds fixed-pool reuse, delta briefs, no-polling, and fresh-round reset guardrails across templates and modes (ISS-011)', () => {
    for (const template of BUILTIN_TEAM_TEMPLATES) {
      for (const mode of ['general', 'coding'] as const) {
        const prompts = getTemplateModePrompts(template, mode);
        const leadZh = prompts.memberIdentity[template.members[0].id]['zh-CN'];
        const leadEn = prompts.memberIdentity[template.members[0].id]['en-US'];

        expect(leadZh).toMatch(/固定.*复用/);
        expect(leadZh).toMatch(/严禁.*轮询/);
        expect(leadZh).toMatch(/3~4/);
        expect(leadEn).toMatch(/Fixed-(pool|advisor) reuse/i);
        expect(leadEn).toMatch(/never poll|never loop/i);
        expect(leadEn).toMatch(/3–4/);

        if (mode === 'coding') {
          expect(leadZh).toContain('agenteam employee list');
          expect(leadZh).toContain('agenteam employee send');
          expect(leadZh).toContain('agenteam employee reset');
          expect(leadEn).toContain('agenteam employee list');
          expect(leadEn).toContain('agenteam employee send');
          expect(leadEn).toContain('agenteam employee reset');
        } else {
          expect(leadZh).not.toContain('agenteam employee');
          expect(leadEn).not.toContain('agenteam employee');
        }
      }
    }
  });

  it('embeds the three-round full-scope double-blind roundtable workflow across all advisory-team modes and locales', () => {
    const advisory = getBuiltinTeamTemplate('advisory-team');
    for (const mode of TEMPLATE_DOMAIN_MODES) {
      const prompts = getTemplateModePrompts(advisory, mode);
      const teamZh = prompts.teamMd['zh-CN'];
      const teamEn = prompts.teamMd['en-US'];
      const leadZh = prompts.memberIdentity['advisory-lead']['zh-CN'];
      const leadEn = prompts.memberIdentity['advisory-lead']['en-US'];
      const expertZh = prompts.memberIdentity['senior-advisor-1']['zh-CN'];
      const expertEn = prompts.memberIdentity['senior-advisor-1']['en-US'];

      // TEAM.md & Lead: Round 1/2/3, no slicing, cross-review, lossless assembly,
      // phased rollout & acceptance redlines, rejected shortcuts/seat attribution, verbatim 2N originals.
      for (const zh of [teamZh, leadZh]) {
        expect(zh).toContain('Round 1');
        expect(zh).toContain('Round 2');
        expect(zh).toContain('Round 3');
        expect(zh).toContain('三轮全量双盲圆桌');
        expect(zh).toMatch(/禁局部切片|严禁.*切片/);
        expect(zh).toContain('方案设计');
        expect(zh).toContain('交叉');
        expect(zh).toMatch(/无损.*总装|无损汇编/);
        expect(zh).toContain('分阶段落地路线');
        expect(zh).toContain('验收红线');
        expect(zh).toContain('伪捷径');
        expect(zh).toContain('误判');
        expect(zh).toContain('实证依据');
        expect(zh).toContain('排雷席位');
        expect(zh).toContain('一字未改原稿');
        expect(zh).toContain('workspace/<issue>-round1-<seat>.md');
        expect(zh).toContain('workspace/<issue>-round2-<seat>.md');
        expect(zh).toContain('workspace/advisory-<issue>-<topic>.md');
        expect(zh).toContain('2N');
      }

      for (const en of [teamEn, leadEn]) {
        expect(en).toContain('Round 1');
        expect(en).toContain('Round 2');
        expect(en).toContain('Round 3');
        expect(en).toMatch(/three-round full-scope double-blind roundtable/i);
        expect(en).toMatch(/no (topic|module) slicing/i);
        expect(en).toMatch(/solution design/i);
        expect(en).toMatch(/cross-review/i);
        expect(en).toMatch(/lossless assembly/i);
        expect(en).toMatch(/phased rollout plan/i);
        expect(en).toMatch(/acceptance redlines/i);
        expect(en).toMatch(/rejected shortcuts\/misjudgments/i);
        expect(en).toMatch(/seat attribution/i);
        expect(en).toMatch(/verbatim original/i);
        expect(en).toContain('workspace/<issue>-round1-<seat>.md');
        expect(en).toContain('workspace/<issue>-round2-<seat>.md');
        expect(en).toContain('workspace/advisory-<issue>-<topic>.md');
        expect(en).toContain('2N');
      }

      // Senior Advisor: Round 1 full-scope evidence & solution design, Round 2 4-part cross-review,
      // tiered compute economy (<= 2), and strict < 4096 UTF-8 byte budget on all identities.
      expect(expertZh).toContain('Round 1');
      expect(expertZh).toContain('Round 2');
      expect(expertZh).toContain('方案设计');
      expect(expertZh).toContain('workspace/<issue>-round1-<seat>.md');
      expect(expertZh).toContain('workspace/<issue>-round2-<seat>.md');
      expect(expertZh).toContain('吸收补盲与自我修正');
      expect(expertZh).toContain('实证反驳与排雷');
      expect(expertZh).toContain('收敛后的终态建议');
      expect(expertZh).toContain('保留实质分歧');
      expect(expertZh).toMatch(/算力分层.*≤ 2/s);

      expect(expertEn).toContain('Round 1');
      expect(expertEn).toContain('Round 2');
      expect(expertEn).toMatch(/solution design/i);
      expect(expertEn).toContain('workspace/<issue>-round1-<seat>.md');
      expect(expertEn).toContain('workspace/<issue>-round2-<seat>.md');
      expect(expertEn).toContain('Blind-spot adoption & self-correction');
      expect(expertEn).toContain('Evidence-backed rebuttal & hazard removal');
      expect(expertEn).toContain('Converged final recommendation');
      expect(expertEn).toContain('Remaining substantive trade-offs');
      expect(expertEn).toMatch(/tiered compute economy.*max 2 concurrent/is);

      for (const identity of [leadZh, leadEn, expertZh, expertEn]) {
        expect(new TextEncoder().encode(identity).byteLength).toBeLessThan(4096);
      }
    }
  });
});
