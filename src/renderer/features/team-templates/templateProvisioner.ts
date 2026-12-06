/**
 * End-to-end team provisioning from an AgenTeam built-in template (Req #48):
 *   1. Prepare workspace folder via `cmd_prepare_team_folder` and register via `addProject`.
 *   2. Write team soul files (`TEAM.md`, `soul/SOUL.md`, `soul/MEMORY.md` + legacy mirrors
 *      `CLAUDE.md`, `.claude/rules/02-SOUL.md`, `.claude/rules/04-MEMORY.md`).
 *   3. Create each configured EmployeeRecord via `employeeService.createEmployee` and write
 *      its L2 `<workspace>/employees/<employeeId>/IDENTITY.md` (never `.claude/rules/`).
 *   4. Optionally bind/reassign an IM bot channel to the new team's lead employee
 *      (`boundEmployeeId = leadEmployee.id`, `defaultSessionId = leadEmployee.activeSessionId`).
 */

import { invoke } from '@tauri-apps/api/core';

import {
  channelHasCredentials,
  reconcilePersistedAgentWorkspaceIdentities,
} from '@/config/services/agentConfigService';
import { atomicModifyConfig } from '@/config/services/appConfigService';
import {
  createEmployee,
  type EmployeeDefaultTarget,
  type EmployeeRecord,
} from '@/config/services/employeeService';
import type { AddProjectOptions } from '@/config/ConfigProvider';
import {
  DEFAULT_BUNDLED_WORKSPACE_TEMPLATE_ID,
  PRESET_TEMPLATES,
  type AppConfig,
  type Project,
} from '@/config/types';
import { resolveChannelDisplayName } from '@/utils/channelDisplayName';
import { isBrowserDevMode } from '@/utils/browserMock';
import type { ChannelConfig, ChannelType } from '../../../shared/types/agent';
import {
  buildTeamMdWithWorkDir,
  mapTemplatePermissionToEmployeeMode,
  type BuiltinTeamTemplate,
  type TemplateMemberDraft,
} from './builtinTemplates';

export interface BindableImBotCandidate {
  /** Composite key: `${sourceAgentId}:${channel.id}` */
  key: string;
  sourceAgentId: string;
  sourceTeamName: string;
  channel: ChannelConfig;
  displayName: string;
  platform: ChannelType;
  /** True when the channel has no bound employee and is currently disabled/idle. */
  isIdle: boolean;
}

const BUILTIN_CHANNEL_LABELS: Record<'telegram' | 'feishu' | 'dingtalk', { 'zh-CN': string; 'en-US': string }> = {
  telegram: { 'zh-CN': 'Telegram', 'en-US': 'Telegram' },
  feishu: { 'zh-CN': '飞书', 'en-US': 'Feishu' },
  dingtalk: { 'zh-CN': '钉钉', 'en-US': 'DingTalk' },
};

export function formatImPlatformLabel(channel: ChannelConfig, language?: string): string {
  const isEn = language?.toLowerCase().startsWith('en');
  if (channel.type.startsWith('openclaw:')) {
    const raw = `${channel.type} ${channel.openclawPluginId ?? ''}`.toLowerCase();
    if (raw.includes('wechat') || raw.includes('weixin')) {
      return isEn ? 'WeChat' : '微信';
    }
    if (raw.includes('qq')) return 'QQ';
    if (raw.includes('wecom') || raw.includes('qiwei')) {
      return isEn ? 'WeCom' : '企业微信';
    }
    if (raw.includes('feishu') || raw.includes('lark')) {
      return isEn ? 'Feishu' : '飞书';
    }
    return isEn ? 'Plugin Bot' : '插件机器人';
  }
  const labels = BUILTIN_CHANNEL_LABELS[channel.type as keyof typeof BUILTIN_CHANNEL_LABELS];
  return labels ? (isEn ? labels['en-US'] : labels['zh-CN']) : channel.type;
}

/**
 * Collect configured IM bot channels across existing agents that can be bound
 * to the newly created team's lead employee. Idle / unbound channels sort first.
 */
export function collectBindableImBots(
  config: AppConfig | undefined,
  projects: readonly Project[],
  language?: string,
): BindableImBotCandidate[] {
  const agents = config?.agents ?? [];
  const projectByAgentId = new Map<string, Project>();
  for (const project of projects) {
    if (project.agentId) projectByAgentId.set(project.agentId, project);
    projectByAgentId.set(project.id, project);
  }

  const candidates: BindableImBotCandidate[] = [];
  for (const agent of agents) {
    const ownerProject = projectByAgentId.get(agent.id);
    const sourceTeamName = ownerProject?.displayName?.trim() || ownerProject?.name || agent.name || agent.id;
    for (const channel of agent.channels ?? []) {
      if (!channelHasCredentials(channel) && !channel.setupCompleted) continue;
      const isIdle = !channel.enabled || !channel.boundEmployeeId;
      const platformLabel = formatImPlatformLabel(channel, language);
      const displayName = resolveChannelDisplayName(channel, null, platformLabel);
      candidates.push({
        key: `${agent.id}:${channel.id}`,
        sourceAgentId: agent.id,
        sourceTeamName,
        channel,
        displayName,
        platform: channel.type,
        isIdle,
      });
    }
  }

  candidates.sort((a, b) => {
    if (a.isIdle !== b.isIdle) return a.isIdle ? -1 : 1;
    return a.displayName.localeCompare(b.displayName);
  });
  return candidates;
}

function isAlreadyExistsError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return msg.includes('already exists') || msg.includes('exists');
}

/**
 * Create any missing nested directories and atomically write a UTF-8 file
 * inside `workspacePath` using Tauri's existing workspace file commands.
 */
export async function writeWorkspaceTextFile(
  workspacePath: string,
  relativePath: string,
  content: string,
): Promise<void> {
  if (isBrowserDevMode()) return;
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return;

  if (normalized === 'CLAUDE.md') {
    await invoke('cmd_workspace_write_claude_md', {
      workspace: workspacePath,
      content,
    });
    return;
  }

  const segments = normalized.split('/').filter(Boolean);
  const fileName = segments.pop();
  if (!fileName) return;

  let parentDir = '';
  for (const segment of segments) {
    try {
      await invoke('cmd_workspace_new_folder', {
        workspace: workspacePath,
        parentDir,
        name: segment,
      });
    } catch (err) {
      if (!isAlreadyExistsError(err)) throw err;
    }
    parentDir = parentDir ? `${parentDir}/${segment}` : segment;
  }

  try {
    await invoke('cmd_workspace_new_file', {
      workspace: workspacePath,
      parentDir,
      name: fileName,
    });
  } catch (err) {
    if (!isAlreadyExistsError(err)) throw err;
  }

  await invoke('cmd_workspace_save_file', {
    workspace: workspacePath,
    path: normalized,
    content,
  });
}

function buildEmployeeDefaultTarget(member: TemplateMemberDraft): EmployeeDefaultTarget | undefined {
  const target: EmployeeDefaultTarget = {};
  if (member.runtime.trim()) target.runtime = member.runtime.trim();
  if (member.providerId.trim()) target.providerId = member.providerId.trim();
  if (member.model.trim()) target.model = member.model.trim();
  if (member.reasoningEffort.trim()) target.reasoningEffort = member.reasoningEffort.trim();
  return Object.keys(target).length > 0 ? target : undefined;
}

/**
 * Reassign or attach an existing configured IM channel to `targetAgentId`
 * and bind it to `leadEmployee` (`boundEmployeeId` + `defaultSessionId`).
 */
export async function bindImBotToTeamLead(params: {
  candidate: BindableImBotCandidate;
  targetAgentId: string;
  leadEmployee: EmployeeRecord;
}): Promise<ChannelConfig> {
  const { candidate, targetAgentId, leadEmployee } = params;
  const sourceAgentId = candidate.sourceAgentId;
  const channelId = candidate.channel.id;

  // Stop the channel on the previous owner before moving it, if moving across agents.
  if (!isBrowserDevMode() && sourceAgentId !== targetAgentId) {
    try {
      await invoke('cmd_stop_agent_channel', { agentId: sourceAgentId, channelId });
    } catch {
      // Stopping an already-stopped channel is harmless.
    }
  }

  let boundChannel: ChannelConfig | undefined;
  await atomicModifyConfig((config) => {
    const agents = [...(config.agents ?? [])];
    const targetIndex = agents.findIndex((a) => a.id === targetAgentId);
    if (targetIndex < 0) return config;

    let movedChannel: ChannelConfig = { ...candidate.channel };
    const sourceIndex = agents.findIndex((a) => a.id === sourceAgentId);
    if (sourceIndex >= 0 && sourceIndex !== targetIndex) {
      const sourceChannels = [...(agents[sourceIndex].channels ?? [])];
      const existing = sourceChannels.find((c) => c.id === channelId);
      if (existing) movedChannel = { ...existing };
      agents[sourceIndex] = {
        ...agents[sourceIndex],
        channels: sourceChannels.filter((c) => c.id !== channelId),
      };
    }

    const updatedChannel: ChannelConfig = {
      ...movedChannel,
      boundEmployeeId: leadEmployee.id,
      defaultSessionId: leadEmployee.activeSessionId,
    };
    boundChannel = updatedChannel;

    const targetChannels = [...(agents[targetIndex].channels ?? [])].filter((c) => c.id !== channelId);
    targetChannels.push(updatedChannel);
    agents[targetIndex] = {
      ...agents[targetIndex],
      channels: targetChannels,
    };
    return { ...config, agents };
  });

  if (!boundChannel) {
    throw new Error(`Target team agent not found for IM binding: ${targetAgentId}`);
  }
  return boundChannel;
}

export interface ProvisionTeamFromTemplateInput {
  template: BuiltinTeamTemplate;
  destPath: string;
  displayName: string;
  icon?: string;
  linkedWorkDir?: string;
  teamMd: string;
  soulMd: string;
  memoryMd: string;
  members: readonly TemplateMemberDraft[];
  selectedImBot?: BindableImBotCandidate | null;
  language?: string;
  addProject: (path: string, options?: AddProjectOptions) => Promise<Project>;
  refreshConfig?: () => Promise<void>;
}

export interface ProvisionTeamFromTemplateResult {
  project: Project;
  teamAgentId: string;
  employees: EmployeeRecord[];
  leadEmployee: EmployeeRecord | null;
  boundChannel: ChannelConfig | null;
}

const DEFAULT_ASSISTANT_TEMPLATE = PRESET_TEMPLATES.find(
  (tpl) => tpl.id === DEFAULT_BUNDLED_WORKSPACE_TEMPLATE_ID,
);

export async function provisionTeamFromTemplate(
  input: ProvisionTeamFromTemplateInput,
): Promise<ProvisionTeamFromTemplateResult> {
  const {
    template,
    destPath,
    displayName,
    icon,
    linkedWorkDir,
    teamMd,
    soulMd,
    memoryMd,
    members,
    selectedImBot,
    language,
    addProject,
    refreshConfig,
  } = input;

  // 1. Prepare workspace folder and register project/agent identity.
  await invoke('cmd_prepare_team_folder', {
    destPath,
    adoptExisting: false,
    assistantTemplateId: DEFAULT_ASSISTANT_TEMPLATE?.id ?? null,
  });

  const project = await addProject(destPath, {
    displayName,
    icon: icon || template.icon || undefined,
    templateId: template.id,
    templateSource: 'builtin',
    agentDefaults: DEFAULT_ASSISTANT_TEMPLATE?.agentDefaults,
    onExisting: 'reject',
  });

  let teamAgentId = project.agentId ?? '';
  if (!teamAgentId && !isBrowserDevMode()) {
    try {
      const reconciled = await reconcilePersistedAgentWorkspaceIdentities();
      const matched = reconciled.agentProjections.find((item) => item.projectId === project.id);
      if (matched?.agentId) teamAgentId = matched.agentId;
    } catch {
      // Fall back to project.id below if identity reconciliation is unavailable (e.g. unit test).
    }
  }
  if (!teamAgentId) teamAgentId = project.id;

  // 2. Write team soul files sequentially (L1 primary + legacy Claude mirrors) to avoid concurrent mkdir races.
  const finalTeamMd = buildTeamMdWithWorkDir(teamMd, linkedWorkDir, language);
  const soulFiles: Array<[string, string]> = [
    ['TEAM.md', finalTeamMd],
    ['CLAUDE.md', finalTeamMd],
    ['soul/SOUL.md', soulMd],
    ['.claude/rules/02-SOUL.md', soulMd],
    ['soul/MEMORY.md', memoryMd],
    ['.claude/rules/04-MEMORY.md', memoryMd],
  ];
  for (const [relativePath, fileContent] of soulFiles) {
    await writeWorkspaceTextFile(destPath, relativePath, fileContent);
  }

  // 3. Create every configured EmployeeRecord and write its L2 IDENTITY.md.
  const employees: EmployeeRecord[] = [];
  let leadEmployee: EmployeeRecord | null = null;
  for (const member of members) {
    const trimmedName = member.name.trim();
    if (!trimmedName) continue;
    const defaultTarget = buildEmployeeDefaultTarget(member);
    const created = await createEmployee({
      teamAgentId,
      name: trimmedName,
      ...(member.roleTitle.trim() ? { roleTitle: member.roleTitle.trim() } : {}),
      ...(defaultTarget ? { defaultTarget } : {}),
      permissionMode: mapTemplatePermissionToEmployeeMode(member.permissionMode),
    });
    employees.push(created);
    if (!leadEmployee && (member.imDefaultReceiver || member.roleKind === 'lead')) {
      leadEmployee = created;
    }
    const identityContent = member.identityPrompt.trim();
    if (identityContent) {
      await writeWorkspaceTextFile(destPath, `employees/${created.id}/IDENTITY.md`, `${identityContent}\n`);
    }
  }
  if (!leadEmployee && employees.length > 0) {
    leadEmployee = employees[0];
  }

  // 4. Bind selected IM bot channel to the new team's lead employee.
  let boundChannel: ChannelConfig | null = null;
  if (selectedImBot && leadEmployee) {
    boundChannel = await bindImBotToTeamLead({
      candidate: selectedImBot,
      targetAgentId: teamAgentId,
      leadEmployee,
    });
    await refreshConfig?.();
  }

  return {
    project,
    teamAgentId,
    employees,
    leadEmployee,
    boundChannel,
  };
}
