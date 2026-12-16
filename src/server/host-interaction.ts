import { DEFAULT_HOST_INTERACTION, type HostInteractionCapability } from '../shared/types/hostInteraction';
import type { InteractionScenario } from './system-prompt';

const CHANNEL_INTERACTION_TOOLS = ['EnterPlanMode', 'ExitPlanMode'] as const;

export type ChannelInteractionTool = typeof CHANNEL_INTERACTION_TOOLS[number] | 'AskUserQuestion';

/**
 * Resolve the optional group-specific tool deny overlay for one IM request.
 * This overlay is separate from guest restrictions. Private messages never inherit
 * a group-only deny list.
 */
export function resolveImGroupToolsDeny(
  sourceType: 'private' | 'group' | undefined,
  configured: readonly string[] | undefined,
): string[] {
  return sourceType === 'group' ? [...(configured ?? [])] : [];
}

export interface ImGroupPolicy {
  readonly guest: boolean;
  readonly denied: readonly string[];
}

export function imGroupPolicy(input: {
  source: string;
  sourceType?: string;
  senderIsOwner?: boolean;
  groupToolsDeny?: readonly string[];
}): ImGroupPolicy | undefined {
  if (input.sourceType !== 'group' && !input.source.endsWith('_group')) return undefined;
  return {
    guest: input.senderIsOwner !== true,
    denied: resolveImGroupToolsDeny('group', input.groupToolsDeny),
  };
}

// External CLIs cannot all enforce a host hook before local and MCP execution.
export function requiresBuiltinGate(policy: ImGroupPolicy | undefined): boolean {
  return !!policy && (policy.guest || policy.denied.length > 0);
}

const GROUP_READ_TOOLS = new Set(['Read', 'Glob', 'Grep']);

export function denyGroupTool(policy: ImGroupPolicy | undefined, tool: string, server?: unknown): boolean {
  if (!policy) return false;
  if (policy.guest && (server || !GROUP_READ_TOOLS.has(tool))) return true;
  // A scoped SDK deny must not silently turn into an allow on a reused query.
  return policy.denied.some(rule => {
    const name = rule.split('(')[0]!.trim();
    return name.endsWith('*') ? tool.startsWith(name.slice(0, -1))
      : tool === name || (name.startsWith('mcp__') && tool.startsWith(name + '__'));
  });
}

export function normalizeHostInteractionCapability(value: unknown): HostInteractionCapability {
  if (!value || typeof value !== 'object') return DEFAULT_HOST_INTERACTION;
  const askUserQuestion = (value as { askUserQuestion?: unknown }).askUserQuestion;
  return {
    askUserQuestion: askUserQuestion === 'native-card' || askUserQuestion === 'text' ? askUserQuestion : 'none',
  };
}

export function isChannelInteractionScenario(
  scenario: InteractionScenario,
): scenario is Extract<InteractionScenario, { type: 'im' | 'agent-channel' }> {
  return scenario.type === 'im' || scenario.type === 'agent-channel';
}

export function hostInteractionCapabilityForScenario(
  scenario: InteractionScenario,
): HostInteractionCapability {
  if (!isChannelInteractionScenario(scenario)) return DEFAULT_HOST_INTERACTION;
  return normalizeHostInteractionCapability(scenario.hostInteraction);
}

export function supportsHostAskUserQuestion(scenario: InteractionScenario): boolean {
  return isChannelInteractionScenario(scenario)
    && hostInteractionCapabilityForScenario(scenario).askUserQuestion !== 'none';
}

export function shouldDisallowAskUserQuestion(scenario: InteractionScenario): boolean {
  return isChannelInteractionScenario(scenario) && !supportsHostAskUserQuestion(scenario);
}

export function channelInteractionDenyReason(scenario: InteractionScenario): string {
  return `当前 ${scenario.type} 渠道不支持结构化提问交互，非敏感问题请按本轮发送方式用普通文本提问，等待用户后续消息；密码、密钥等敏感信息应通过安全配置入口提供，不在聊天中收集。`;
}

export function shouldHardDenyChannelInteractionTool(
  toolName: string,
  scenario: InteractionScenario,
): boolean {
  if (!isChannelInteractionScenario(scenario)) return false;
  if (toolName === 'AskUserQuestion') return shouldDisallowAskUserQuestion(scenario);
  return (CHANNEL_INTERACTION_TOOLS as readonly string[]).includes(toolName);
}

export function getChannelInteractionDisallowedTools(scenario: InteractionScenario): ChannelInteractionTool[] {
  if (!isChannelInteractionScenario(scenario)) return [];
  return [
    ...(shouldDisallowAskUserQuestion(scenario) ? ['AskUserQuestion' as const] : []),
    ...CHANNEL_INTERACTION_TOOLS,
  ];
}

export function shouldUseNonBypassForHostAskUserQuestion(
  permissionMode: string | undefined,
  scenario: InteractionScenario,
): boolean {
  return (permissionMode === 'fullAgency' || permissionMode === 'bypassPermissions')
    && supportsHostAskUserQuestion(scenario);
}

export function isBridgeAskUserQuestionTool(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  return normalized === 'ask_user_question'
    || normalized === 'askuserquestion'
    || normalized.endsWith('_ask_user_question')
    || normalized.endsWith('_askuserquestion');
}
