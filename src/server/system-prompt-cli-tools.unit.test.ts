import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { InteractionScenario } from './system-prompt';

vi.mock('./utils/cli-tools-registry', () => ({
  getUserToolsPromptSection: () => '<agenteam-user-tools>registered</agenteam-user-tools>',
}));
vi.mock('./capabilities/catalog-service', () => ({
  getCapabilityCatalogPromptSection: () => '<agenteam-capability-catalog>catalog</agenteam-capability-catalog>',
}));

const { buildWidgetSection, buildCliToolsAppend, buildSessionInboxSection } = await import('./system-prompt-cli-tools');
const { IMAGE_UNDERSTANDING_TOOL_ID, MAIL_TOOL_ID, SPEECH_RECOGNITION_TOOL_ID } = await import('../shared/official-tools');

describe('buildCliToolsAppend', () => {
  it('bounds the five desktop sections', () => {
    const desktop = { type: 'desktop' } as const;
    expect([buildSessionInboxSection(desktop), buildCliToolsAppend(desktop), buildWidgetSection(desktop)].join('\n\n').length).toBeLessThanOrEqual(4000);
  });
  it('keeps the CLI routing guide compact', () => {
    expect(readFileSync('bundled-skills/agenteam-cli/SKILL.md').length).toBeLessThanOrEqual(10240);
  });
  it('offers the capability catalog only where a user can confirm an install', () => {
    const marker = '<agenteam-capability-catalog>';
    const on = { includeCapabilityCatalog: true };
    expect(buildCliToolsAppend({ type: 'desktop' }, on)).toContain(marker);
    expect(buildCliToolsAppend({ type: 'im', platform: 'telegram', sourceType: 'private' } as InteractionScenario, on)).toContain(marker);
    expect(buildCliToolsAppend({ type: 'im', platform: 'telegram', sourceType: 'group' } as InteractionScenario, on)).not.toContain(marker);
    expect(buildCliToolsAppend({ type: 'cron', taskId: 't', intervalMinutes: 5, aiCanExit: false } as InteractionScenario, on)).not.toContain(marker);
    expect(buildCliToolsAppend({ type: 'desktop' })).not.toContain(marker);
  });

  it('discovers local capabilities and local/network collaboration without conflating Task or permission scope', () => {
    const text = buildSessionInboxSection({ type: 'desktop' });
    for (const command of [
      'agenteam agent current --json', 'agenteam --help', 'agenteam agent list',
      'agenteam employee list', 'agenteam employee send <employeeId>',
      'agenteam session list --agent <agentId>', 'agenteam session send <sessionId>',
      'agenteam <group> --help', 'agenteam <group> <action> --help',
    ]) expect(text).toContain(command);
    expect(text).toContain('MCP, providers, skills and configuration');
    expect(text).toContain('durable work, scheduling and run tracking');
    expect(text).toContain('other devices');
    expect(text).toContain('description, deviceName and isLocal');
    expect(text).toContain('ma-agent:1');
    expect(text).toContain('ma-session:1');
    expect(text).toContain('visible requests and answers');
    expect(text).toContain('idle/running/waiting_user_action');
    expect(text).toContain('not an existing Session');
    expect(text).toContain('Never approve remotely');
    expect(text).toContain('tell your user');
    expect(text).not.toContain('complete current contract');
    expect(text).toContain('Treat them as system-delivered');
  });

  it('keeps stable CLI capabilities while user-registered tools are gated off', () => {
    const text = buildCliToolsAppend({ type: 'desktop' }, { includeUserTools: false });

    expect(text).toContain('<agenteam-cli-task-automation>');
    expect(text).toContain('agenteam-task-automation');
    expect(text).toContain('agenteam task readme');
    expect(text).toContain('For waits longer than 10 minutes');
    expect(text).toContain('command Detector');
    expect(text).not.toContain('<agenteam-cli-cron>');
    expect(text).toContain('<agenteam-cli-goal>');
    expect(text).toContain('<agenteam-cli-record>');
    expect(text).toContain('agenteam record create');
    expect(text).not.toContain('agenteam thought create');
    expect(text).toContain('agenteam goal --help');
    expect(text).toContain('goal-objective.txt');
    expect(text).toContain('system\ntemp files are both accepted');
    expect(text).not.toContain('<agenteam-user-tools>');
    expect(text.toLowerCase()).not.toContain('anydoc');
  });

  it('injects Goal Mode into private user-facing channel prompts', () => {
    const imText = buildCliToolsAppend(
      { type: 'im', platform: 'feishu', sourceType: 'private' },
      { includeUserTools: false },
    );
    const channelText = buildCliToolsAppend(
      { type: 'agent-channel', platform: 'feishu', sourceType: 'private' },
      { includeUserTools: false },
    );

    expect(imText).toContain('<agenteam-cli-goal>');
    expect(channelText).toContain('<agenteam-cli-goal>');
    expect(imText).toContain('目标模式');
    expect(channelText).toContain('设立目标');
  });

  it('does not inject Goal Mode into headless or semi-open prompts', () => {
    const cronText = buildCliToolsAppend(
      { type: 'cron', taskId: 'task-1', intervalMinutes: 5, aiCanExit: true },
      { includeUserTools: false },
    );
    const imGroupText = buildCliToolsAppend(
      { type: 'im', platform: 'feishu', sourceType: 'group' },
      { includeUserTools: false },
    );
    const agentChannelGroupText = buildCliToolsAppend(
      { type: 'agent-channel', platform: 'feishu', sourceType: 'group' },
      { includeUserTools: false },
    );

    expect(cronText).not.toContain('<agenteam-cli-goal>');
    expect(cronText).not.toContain('agenteam goal create');
    expect(cronText).toContain('<agenteam-cli-task-exit>');
    expect(cronText).toContain('agenteam task exit');
    expect(imGroupText).not.toContain('<agenteam-cli-goal>');
    expect(imGroupText).not.toContain('agenteam goal create');
    expect(agentChannelGroupText).not.toContain('<agenteam-cli-goal>');
    expect(agentChannelGroupText).not.toContain('agenteam goal create');
  });

  it('exposes Record capture in desktop conversations and private channels', () => {
    const scenarios: InteractionScenario[] = [
      { type: 'desktop' },
      { type: 'desktop', surface: 'floating-ball' },
      { type: 'im', platform: 'telegram', sourceType: 'private' },
      { type: 'im', platform: 'feishu', sourceType: 'private' },
      { type: 'agent-channel', platform: 'dingtalk', sourceType: 'private' },
    ];
    for (const scenario of scenarios) {
      expect(buildCliToolsAppend(scenario)).toContain('<agenteam-cli-record>');
    }
  });

  it('omits Record capture from group channels and background scenarios', () => {
    const scenarios: InteractionScenario[] = [
      { type: 'im', platform: 'telegram', sourceType: 'group' },
      { type: 'im', platform: 'feishu', sourceType: 'group' },
      { type: 'agent-channel', platform: 'dingtalk', sourceType: 'group' },
      { type: 'cron', taskId: 'task-1', intervalMinutes: 5, aiCanExit: true },
    ];
    for (const scenario of scenarios) {
      const text = buildCliToolsAppend(scenario);
      expect(text).not.toContain('<agenteam-cli-record>');
      expect(text).not.toContain('agenteam record create');
      if (scenario.type === 'im' || scenario.type === 'agent-channel') {
        expect(text).not.toContain('<agenteam-cli-im-media>');
      }
    }
  });

  it('includes user-registered CLI tools only when explicitly enabled', () => {
    const text = buildCliToolsAppend({ type: 'desktop' }, { includeUserTools: true });

    expect(text).toContain('<agenteam-user-tools>registered</agenteam-user-tools>');
  });

  it('does not inject official image understanding by default', () => {
    const text = buildCliToolsAppend({ type: 'desktop' }, { includeUserTools: false });

    expect(text).not.toContain('<agenteam-cli-vision>');
  });

  it('injects official image understanding when the session enables it', () => {
    const text = buildCliToolsAppend(
      { type: 'desktop' },
      { includeUserTools: false, enabledOfficialToolIds: [IMAGE_UNDERSTANDING_TOOL_ID] },
    );

    expect(text).toContain('<agenteam-cli-vision>');
    expect(text).toContain('agenteam vision analyze');
    expect(text).toContain('--prompt-file');
    expect(text).toContain('[Unsupported Image]');
    expect(text).toContain('agenteam vision --help');
    expect(text).toContain('shell-sensitive');
    expect(text).toContain('user-provided');
  });

  it('injects only the thin speech discovery hint when the session authorizes it', () => {
    const text = buildCliToolsAppend(
      { type: 'desktop' },
      { includeUserTools: false, enabledOfficialToolIds: [SPEECH_RECOGNITION_TOOL_ID] },
    );

    expect(text).toContain('<agenteam-cli-speech>');
    expect(text).toContain('agenteam-speech-recognition');
    expect(text).toContain('agenteam speech --help');
    expect(text).toContain('automatically binds');
    expect(text).not.toContain('agenteam speech transcribe --file');
  });

  it('routes enabled mail to eligible sessions and refuses groups', () => {
    const desktop = buildCliToolsAppend(
      { type: 'desktop' },
      { includeUserTools: false, enabledOfficialToolIds: [MAIL_TOOL_ID] },
    );
    expect(desktop).toContain('<agenteam-cli-mail>');
    expect(desktop).toContain('agenteam-mail');
    expect(desktop).toContain('never sends');

    expect(buildCliToolsAppend({ type: 'desktop' }, { includeUserTools: false, enabledOfficialToolIds: [] }))
      .not.toContain('<agenteam-cli-mail>');
    expect(buildCliToolsAppend(
      { type: 'cron', taskId: 't', intervalMinutes: 60, aiCanExit: false } as never,
      { includeUserTools: false, enabledOfficialToolIds: [MAIL_TOOL_ID] },
    )).toContain('<agenteam-cli-mail>');
    expect(buildCliToolsAppend(
      { type: 'cron', taskId: 't', intervalMinutes: 60, aiCanExit: false },
      { runtime: 'codex', enabledOfficialToolIds: [MAIL_TOOL_ID] },
    )).not.toContain('<agenteam-cli-mail>');
    for (const type of ['im', 'agent-channel'] as const) {
      const opts = { enabledOfficialToolIds: [MAIL_TOOL_ID] };
      expect(buildCliToolsAppend({ type, platform: 'telegram', sourceType: 'private' }, opts)).toContain('direct desktop');
      expect(buildCliToolsAppend({ type, platform: 'telegram', sourceType: 'group' }, opts)).not.toContain('<agenteam-cli-mail>');
    }
  });
});

it('routes multi-step deliverables to candidate registration only on user surfaces', async () => {
  const marker = 'agenteam matter --help';
  const line = buildCliToolsAppend({ type: 'desktop' }).split('\n').find(s => s.includes(marker));
  expect(line).toMatch(/list.*create/);
  expect(line!.length).toBeLessThanOrEqual(120);
  expect(buildCliToolsAppend({ type: 'cron', taskId: 't', intervalMinutes: 1, aiCanExit: false })).not.toContain(marker);
  expect((await import('../shared/systemSkills')).SYSTEM_SKILLS_VERSION).toBe('103');
});
