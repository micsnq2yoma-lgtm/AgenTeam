import { describe, expect, it } from 'vitest';

import {
  getChannelInteractionDisallowedTools,
  isBridgeAskUserQuestionTool,
  resolveImGroupToolsDeny,
  imGroupPolicy,
  denyGroupTool,
  requiresBuiltinGate,
  shouldDisallowAskUserQuestion,
  shouldHardDenyChannelInteractionTool,
  shouldUseNonBypassForHostAskUserQuestion,
  supportsHostAskUserQuestion,
} from './host-interaction';
import type { InteractionScenario } from './system-prompt';

describe('host interaction policy', () => {
  it('enforces the request policy even with an empty deny overlay', () => {
    for (const source of ['wecom_group', 'telegram_group', 'feishu_group', 'dingtalk_group', 'custom_plugin_group']) {
      const guest = imGroupPolicy({ source, senderIsOwner: false, groupToolsDeny: [] });
      expect(requiresBuiltinGate(guest)).toBe(true);
      for (const tool of ['Bash', 'Write', 'Edit', 'NotebookEdit', 'Agent', 'mcp__bridge__ownerOnly', 'Unknown']) {
        expect(denyGroupTool(guest, tool)).toBe(true);
        expect(denyGroupTool(imGroupPolicy({ source, senderIsOwner: true }), tool)).toBe(false);
        expect(denyGroupTool(imGroupPolicy({ source: 'weixin_private', senderIsOwner: false }), tool)).toBe(false);
      }
      expect(denyGroupTool(guest, 'Read', 'plugin')).toBe(true);
      expect(denyGroupTool(guest, 'Read')).toBe(false);
      for (const senderIsOwner of [true, false]) {
        expect(denyGroupTool(imGroupPolicy({ source, senderIsOwner, groupToolsDeny: ['Read'] }), 'Read')).toBe(true);
      }
      expect(denyGroupTool(imGroupPolicy({ source }), 'Bash')).toBe(true);
    }
  });

  it('defaults group tool deny to empty while preserving explicit overrides', () => {
    expect(resolveImGroupToolsDeny('group', undefined)).toEqual([]);
    expect(resolveImGroupToolsDeny('group', [])).toEqual([]);
    expect(resolveImGroupToolsDeny('group', ['CustomDangerousTool'])).toEqual([
      'CustomDangerousTool',
    ]);
    expect(resolveImGroupToolsDeny('private', ['CustomDangerousTool'])).toEqual([]);
  });

  it('defaults channel sessions to disabling AskUserQuestion', () => {
    const scenario: InteractionScenario = { type: 'im', platform: 'telegram', sourceType: 'private' };

    expect(shouldDisallowAskUserQuestion(scenario)).toBe(true);
    expect(getChannelInteractionDisallowedTools(scenario)).toEqual([
      'AskUserQuestion',
      'EnterPlanMode',
      'ExitPlanMode',
    ]);
  });

  it.each(['native-card', 'text'] as const)('allows AskUserQuestion for %s hosts', capability => {
    const scenario: InteractionScenario = {
      type: 'im',
      platform: 'feishu',
      sourceType: 'private',
      hostInteraction: { askUserQuestion: capability },
    };

    expect(supportsHostAskUserQuestion(scenario)).toBe(true);
    expect(shouldDisallowAskUserQuestion(scenario)).toBe(false);
    expect(getChannelInteractionDisallowedTools(scenario)).toEqual([
      'EnterPlanMode',
      'ExitPlanMode',
    ]);
  });

  it('forces builtin fullAgency native-card sessions through non-bypass permission path', () => {
    const scenario: InteractionScenario = {
      type: 'agent-channel',
      platform: 'feishu',
      sourceType: 'private',
      hostInteraction: { askUserQuestion: 'native-card' },
    };

    expect(shouldUseNonBypassForHostAskUserQuestion('fullAgency', scenario)).toBe(true);
    expect(shouldUseNonBypassForHostAskUserQuestion('bypassPermissions', scenario)).toBe(true);
    expect(shouldUseNonBypassForHostAskUserQuestion('auto', scenario)).toBe(false);
    expect(shouldUseNonBypassForHostAskUserQuestion('fullAgency', { type: 'desktop' })).toBe(false);
  });

  it('hard-denies channel interaction tools before SDK permission resolver can bypass canUseTool', () => {
    const unsupported: InteractionScenario = { type: 'im', platform: 'telegram', sourceType: 'private' };
    const nativeCard: InteractionScenario = {
      type: 'im',
      platform: 'feishu',
      sourceType: 'private',
      hostInteraction: { askUserQuestion: 'native-card' },
    };

    expect(shouldHardDenyChannelInteractionTool('AskUserQuestion', unsupported)).toBe(true);
    expect(shouldHardDenyChannelInteractionTool('AskUserQuestion', nativeCard)).toBe(false);
    expect(shouldHardDenyChannelInteractionTool('EnterPlanMode', nativeCard)).toBe(true);
    expect(shouldHardDenyChannelInteractionTool('Bash', unsupported)).toBe(false);
  });

  it('recognizes OpenClaw ask_user_question bridge tools without removing oauth tools', () => {
    expect(isBridgeAskUserQuestionTool('feishu_ask_user_question')).toBe(true);
    expect(isBridgeAskUserQuestionTool('lark_askUserQuestion')).toBe(true);
    expect(isBridgeAskUserQuestionTool('feishu_oauth_start')).toBe(false);
  });
});
