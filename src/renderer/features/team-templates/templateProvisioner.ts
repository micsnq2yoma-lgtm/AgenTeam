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
  createSession,
  deleteSession,
  updateSession,
  type SessionMetadata,
} from '@/api/sessionClient';
import {
  channelHasCredentials,
  reconcilePersistedAgentWorkspaceIdentities,
} from '@/config/services/agentConfigService';
import { atomicModifyConfig } from '@/config/services/appConfigService';
import {
  createEmployee,
  deleteEmployee,
  type EmployeeDefaultTarget,
  type EmployeeRecord,
} from '@/config/services/employeeService';
import { removeOrHideProject } from '@/config/services/projectService';
import type { AddProjectOptions } from '@/config/ConfigProvider';
import {
  CODEX_SUBSCRIPTION_PROVIDER_ID,
  DEFAULT_BUNDLED_WORKSPACE_TEMPLATE_ID,
  PRESET_TEMPLATES,
  type AppConfig,
  type Project,
  type WorkspaceTemplateAgentDefaults,
} from '@/config/types';
import { actions as taskCenterActions } from '@/hooks/taskCenterStore';
import { resolveChannelDisplayName } from '@/utils/channelDisplayName';
import { isBrowserDevMode } from '@/utils/browserMock';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
} from '../../../shared/executionTarget';
import {
  ADVISORY_TEAM_TEMPLATE_ID,
  enforceAdvisoryTeamEmployeeGuardrails,
  resolveAdvisoryTeamReadOnlyPermissionMode,
} from '../../../shared/advisoryTeamPolicy';
import {
  isPermissionModeForRuntimeIdentity,
  type RuntimeBackedProviderIdentity,
} from '../../../shared/providerExecution';
import type { ChannelConfig, ChannelType } from '../../../shared/types/agent';
import {
  ANTIGRAVITY_FULL_ACCESS,
  type RuntimeSource,
  type RuntimeType,
} from '../../../shared/types/runtime';
import {
  buildTeamMdWithWorkDir,
  mapTemplatePermissionToEmployeeMode,
  type BuiltinTeamTemplate,
  type TemplateMemberDraft,
  type TemplatePermissionMode,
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

/**
 * Best-effort removal of a team folder that this provisioning attempt just
 * created, so a rejected creation leaves no orphan directory behind.
 *
 * The folder is created before `addProject` runs its authoritative
 * duplicate-name / path check; without this rollback a rejected attempt leaves
 * an empty folder and the next attempt allocates `-2`, `-3` … — the same team
 * appearing twice on disk. Only managed workspace folders
 * (`~/.agenteam/projects/...`) are targeted; the Rust command refuses anything
 * else, and failures are swallowed so cleanup never masks the original error.
 */
export async function removePreparedTeamFolder(destPath: string): Promise<void> {
  if (isBrowserDevMode() || !destPath.trim()) return;
  try {
    await invoke('cmd_remove_bot_workspace', { workspacePath: destPath, teamAgentId: null });
  } catch {
    // Folder outside the managed projects dir, already gone, or locked — the
    // original creation error is what the caller must surface.
  }
}

export function runtimePermissionForTemplate(
  mode: TemplatePermissionMode,
  runtime: RuntimeType,
  runtimeSource?: RuntimeSource,
): string {
  switch (runtime) {
    case 'antigravity':
      switch (mode) {
        case 'plan':
          return 'plan';
        case 'ask':
          return 'accept-edits';
        case 'auto':
          return 'auto';
        case 'full_access':
          return ANTIGRAVITY_FULL_ACCESS;
      }
      break;
    case 'claude-code':
      switch (mode) {
        case 'plan':
          return 'plan';
        case 'ask':
          return 'default';
        case 'auto':
          return 'acceptEdits';
        case 'full_access':
          return 'bypassPermissions';
      }
      break;
    case 'codex':
      if (runtimeSource === 'managed-provider') {
        switch (mode) {
          case 'plan':
            return 'suggest';
          case 'ask':
          case 'auto':
            return 'auto-edit';
          case 'full_access':
            return 'no-restrictions';
        }
      }
      switch (mode) {
        case 'plan':
          return 'suggest';
        case 'ask':
          return 'auto-edit';
        case 'auto':
          return 'full-auto';
        case 'full_access':
          return 'no-restrictions';
      }
      break;
    case 'builtin':
    default:
      switch (mode) {
        case 'plan':
          return 'plan';
        case 'ask':
        case 'auto':
          return 'auto';
        case 'full_access':
          return 'fullAgency';
      }
  }
}

export interface ProvisionEmployeeSessionInput {
  agentDir: string;
  name: string;
  runtime?: string;
  providerId?: string;
  model?: string;
  reasoningEffort?: string;
  permissionMode?: TemplatePermissionMode;
  /** Advisory seats: pin the session to the runtime's unattended read-only mode. */
  advisoryReadOnly?: boolean;
  pin?: boolean;
}

/**
 * Create a real persisted SessionMetadata for an employee (with its configured
 * runtime/provider/model/reasoningEffort/permissionMode, user-authored title,
 * and optional sidebar pin) so sidebar / TeamOffice immediately display it and
 * `EmployeeRecord.activeSessionId` binds 1:1 to a real session.
 */
export async function provisionEmployeeSession(
  input: ProvisionEmployeeSessionInput,
): Promise<SessionMetadata> {
  const agentDir = input.agentDir;
  const trimmedName = input.name.trim();
  const rawRuntime = input.runtime?.trim() ?? '';
  const rawProviderId = input.providerId?.trim() ?? '';
  const model = input.model?.trim() ?? '';
  const reasoningEffort = input.reasoningEffort?.trim() ?? '';

  let sessionRuntime: RuntimeType | undefined;
  let runtimeSource: RuntimeSource | undefined;
  let providerId: string | undefined;
  let providerExecutionIdentity: RuntimeBackedProviderIdentity | undefined;

  if (rawRuntime === 'antigravity' || rawProviderId === ANTIGRAVITY_CLI_PROVIDER_ID) {
    sessionRuntime = 'antigravity';
    runtimeSource = 'system-cli';
  } else if (rawRuntime === 'claude-code' || rawProviderId === CLAUDE_CODE_CLI_PROVIDER_ID) {
    sessionRuntime = 'claude-code';
    runtimeSource = 'system-cli';
  } else if (rawProviderId === CODEX_SUBSCRIPTION_PROVIDER_ID) {
    if (model) {
      sessionRuntime = 'codex';
      runtimeSource = 'managed-provider';
      providerId = CODEX_SUBSCRIPTION_PROVIDER_ID;
      providerExecutionIdentity = {
        kind: 'runtime-backed-provider',
        providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        model,
      };
    }
  } else if (rawRuntime === 'codex' || rawProviderId === SYSTEM_CODEX_PROVIDER_ID) {
    sessionRuntime = 'codex';
    runtimeSource = 'system-cli';
  } else if (rawRuntime === 'builtin' || rawProviderId || model) {
    sessionRuntime = 'builtin';
    if (rawProviderId) providerId = rawProviderId;
  }

  let resolvedPermissionMode: string | undefined;
  if (input.permissionMode && sessionRuntime) {
    const candidate = input.advisoryReadOnly
      ? resolveAdvisoryTeamReadOnlyPermissionMode(sessionRuntime)
      : runtimePermissionForTemplate(input.permissionMode, sessionRuntime, runtimeSource);
    if (isPermissionModeForRuntimeIdentity(candidate, sessionRuntime, runtimeSource)) {
      resolvedPermissionMode = candidate;
    }
  }

  const created = await createSession(agentDir, sessionRuntime, {
    ...(runtimeSource ? { runtimeSource } : {}),
    ...(providerExecutionIdentity ? { providerExecutionIdentity } : {}),
    ...(providerId ? { providerId } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(resolvedPermissionMode ? { permissionMode: resolvedPermissionMode } : {}),
    origin: { kind: 'desktop', surface: 'agent_setup' },
  });

  let patched: SessionMetadata | null = null;
  try {
    patched = await updateSession(created.id, {
      title: trimmedName,
      titleSource: 'user',
      ...(input.pin ? { pinned: true } : {}),
    });
  } catch (error) {
    try {
      await deleteSession(created.id);
    } catch {
      // Best-effort orphan session cleanup; preserve the original error.
    }
    throw error;
  }

  if (!patched) {
    try {
      await deleteSession(created.id);
    } catch {
      // Best-effort orphan session cleanup.
    }
    throw new Error('设置新成员会话标题失败，请稍后重试');
  }

  return patched;
}

export function buildTemplateTeamAgentDefaults(
  baseDefaults: WorkspaceTemplateAgentDefaults | undefined,
  leadMember: TemplateMemberDraft | undefined,
): WorkspaceTemplateAgentDefaults | undefined {
  if (!leadMember) return baseDefaults;

  const runtime = leadMember.runtime.trim();
  const providerId = leadMember.providerId.trim();
  const model = leadMember.model.trim();
  const reasoningEffort = leadMember.reasoningEffort.trim();

  if (runtime === 'antigravity' || providerId === ANTIGRAVITY_CLI_PROVIDER_ID) {
    return {
      ...baseDefaults,
      runtime: 'antigravity',
      runtimeConfig: {
        source: 'system-cli',
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        permissionMode: runtimePermissionForTemplate(leadMember.permissionMode, 'antigravity'),
      },
    };
  }

  if (runtime === 'claude-code' || providerId === CLAUDE_CODE_CLI_PROVIDER_ID) {
    return {
      ...baseDefaults,
      runtime: 'claude-code',
      runtimeConfig: {
        source: 'system-cli',
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        permissionMode: runtimePermissionForTemplate(leadMember.permissionMode, 'claude-code'),
      },
    };
  }

  if (providerId === CODEX_SUBSCRIPTION_PROVIDER_ID) {
    return {
      ...baseDefaults,
      runtime: 'builtin',
      providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
      ...(model ? { model } : {}),
      permissionMode: runtimePermissionForTemplate(leadMember.permissionMode, 'builtin'),
      runtimeConfig: {
        source: 'managed-provider',
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
      },
    };
  }

  if (runtime === 'codex' || providerId === SYSTEM_CODEX_PROVIDER_ID) {
    return {
      ...baseDefaults,
      runtime: 'codex',
      runtimeConfig: {
        source: 'system-cli',
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        permissionMode: runtimePermissionForTemplate(leadMember.permissionMode, 'codex'),
      },
    };
  }

  if (providerId || model) {
    return {
      ...baseDefaults,
      runtime: 'builtin',
      ...(providerId ? { providerId } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      permissionMode: runtimePermissionForTemplate(leadMember.permissionMode, 'builtin'),
    };
  }

  // No execution target picked yet: keep the builtin default but still honor
  // the chosen permission tier so new teams start at full autonomy.
  return {
    ...baseDefaults,
    permissionMode: runtimePermissionForTemplate(leadMember.permissionMode, 'builtin'),
  };
}

export function buildEmployeeDefaultTarget(member: TemplateMemberDraft): EmployeeDefaultTarget | undefined {
  let runtime = member.runtime.trim();
  let providerId = member.providerId.trim();
  const model = member.model.trim();
  const reasoningEffort = member.reasoningEffort.trim();

  if (runtime === 'antigravity' && !providerId) providerId = ANTIGRAVITY_CLI_PROVIDER_ID;
  else if (runtime === 'claude-code' && !providerId) providerId = CLAUDE_CODE_CLI_PROVIDER_ID;
  else if (runtime === 'codex' && !providerId) providerId = SYSTEM_CODEX_PROVIDER_ID;

  if (!runtime) {
    if (providerId === ANTIGRAVITY_CLI_PROVIDER_ID) runtime = 'antigravity';
    else if (providerId === CLAUDE_CODE_CLI_PROVIDER_ID) runtime = 'claude-code';
    else if (providerId === SYSTEM_CODEX_PROVIDER_ID || providerId === CODEX_SUBSCRIPTION_PROVIDER_ID) runtime = 'codex';
    else if (providerId) runtime = 'builtin';
  }

  const target: EmployeeDefaultTarget = {};
  if (runtime) target.runtime = runtime;
  if (providerId) target.providerId = providerId;
  if (model) target.model = model;
  if (reasoningEffort) target.reasoningEffort = reasoningEffort;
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
  removeProject?: (projectId: string) => Promise<void>;
  refreshConfig?: () => Promise<void>;
}

export interface ProvisionTeamFromTemplateResult {
  project: Project;
  teamAgentId: string;
  employees: EmployeeRecord[];
  sessions: SessionMetadata[];
  leadEmployee: EmployeeRecord | null;
  leadSession: SessionMetadata | null;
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
    members: draftMembers,
    selectedImBot,
    language,
    addProject,
    removeProject,
    refreshConfig,
  } = input;
  // Peer review refuses seats without a read-only guardrail, so an advisory
  // team is always provisioned read-only no matter what the draft carries.
  const advisoryReadOnly = template.id === ADVISORY_TEAM_TEMPLATE_ID;
  const members = advisoryReadOnly
    ? draftMembers.map((member) => ({ ...member, permissionMode: 'plan' as const }))
    : draftMembers;

  // 1. Prepare workspace folder and register project/agent identity.
  //
  // `cmd_prepare_team_folder` runs before `addProject`, whose in-lock checks are
  // the authoritative duplicate-name / duplicate-path gate. Both steps are
  // wrapped so a rejection rolls the just-created folder back: otherwise a
  // rejected attempt leaves an orphan folder and a retry allocates `-2`,
  // producing the same team twice.
  await invoke('cmd_prepare_team_folder', {
    destPath,
    adoptExisting: false,
    assistantTemplateId: DEFAULT_ASSISTANT_TEMPLATE?.id ?? null,
  });

  const leadDraft =
    members.find((member) => member.name.trim() && (member.imDefaultReceiver || member.roleKind === 'lead'))
    ?? members.find((member) => member.name.trim());

  let project: Project;
  try {
    project = await addProject(destPath, {
      displayName,
      icon: icon || template.icon || undefined,
      templateId: template.id,
      templateSource: 'builtin',
      agentDefaults: buildTemplateTeamAgentDefaults(DEFAULT_ASSISTANT_TEMPLATE?.agentDefaults, leadDraft),
      onExisting: 'reject',
    });
  } catch (err) {
    await removePreparedTeamFolder(destPath);
    throw err;
  }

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

  const employees: EmployeeRecord[] = [];
  const sessions: SessionMetadata[] = [];
  let leadEmployee: EmployeeRecord | null = null;
  let leadSession: SessionMetadata | null = null;
  let boundChannel: ChannelConfig | null = null;

  try {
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

    // 3. Create a real persisted SessionMetadata + EmployeeRecord (1:1 bound via activeSessionId)
    //    and write each member's isolated L2 IDENTITY.md.
    const validMembers = members.filter((member) => member.name.trim().length > 0);
    const designatedLeadIndex = validMembers.findIndex(
      (member) => member.imDefaultReceiver || member.roleKind === 'lead',
    );
    const leadIndex = designatedLeadIndex >= 0 ? designatedLeadIndex : 0;

    for (let index = 0; index < validMembers.length; index += 1) {
      const member = validMembers[index];
      const trimmedName = member.name.trim();
      const isLead = index === leadIndex;
      const defaultTarget = buildEmployeeDefaultTarget(member);

      const session = await provisionEmployeeSession({
        agentDir: destPath,
        name: trimmedName,
        runtime: member.runtime,
        providerId: member.providerId,
        model: member.model,
        reasoningEffort: member.reasoningEffort,
        permissionMode: member.permissionMode,
        advisoryReadOnly,
        pin: isLead,
      });
      sessions.push(session);

      const created = await createEmployee(enforceAdvisoryTeamEmployeeGuardrails({
        teamAgentId,
        name: trimmedName,
        ...(member.roleTitle.trim() ? { roleTitle: member.roleTitle.trim() } : {}),
        ...(defaultTarget ? { defaultTarget } : {}),
        permissionMode: advisoryReadOnly
          ? resolveAdvisoryTeamReadOnlyPermissionMode((defaultTarget?.runtime ?? 'builtin') as RuntimeType)
          : mapTemplatePermissionToEmployeeMode(member.permissionMode),
        activeSessionId: session.id,
      }, template.id));
      employees.push(created);

      if (isLead) {
        leadEmployee = created;
        leadSession = session;
      }

      const identityContent = member.identityPrompt.trim();
      if (identityContent) {
        await writeWorkspaceTextFile(destPath, `employees/${created.id}/IDENTITY.md`, `${identityContent}\n`);
      }
    }

    // 4. Bind selected IM bot channel to the new team's lead employee.
    if (selectedImBot && leadEmployee) {
      boundChannel = await bindImBotToTeamLead({
        candidate: selectedImBot,
        targetAgentId: teamAgentId,
        leadEmployee,
      });
      await refreshConfig?.();
    }
  } catch (err) {
    // Best-effort reverse-order rollback of every resource created by this attempt
    // so a failure in Steps 2-4 never leaves behind a half-provisioned team,
    // orphan employees/sessions, or a stale project blocking immediate retry.
    if (boundChannel && selectedImBot) {
      try {
        const channelId = selectedImBot.channel.id;
        const sourceAgentId = selectedImBot.sourceAgentId;
        await atomicModifyConfig((config) => {
          const agents = [...(config.agents ?? [])];
          const targetIdx = agents.findIndex((a) => a.id === teamAgentId);
          if (targetIdx >= 0) {
            agents[targetIdx] = {
              ...agents[targetIdx],
              channels: (agents[targetIdx].channels ?? []).filter((c) => c.id !== channelId),
            };
          }
          const sourceIdx = agents.findIndex((a) => a.id === sourceAgentId);
          if (sourceIdx >= 0 && sourceIdx !== targetIdx) {
            const existing = (agents[sourceIdx].channels ?? []).filter((c) => c.id !== channelId);
            agents[sourceIdx] = {
              ...agents[sourceIdx],
              channels: [...existing, { ...selectedImBot.channel }],
            };
          }
          return { ...config, agents };
        });
      } catch {
        // Best-effort rollback; keep cleaning remaining resources.
      }
    }

    for (const emp of [...employees].reverse()) {
      try {
        await deleteEmployee(emp.id);
      } catch {
        // Best-effort rollback; preserve original error.
      }
    }

    for (const sess of [...sessions].reverse()) {
      try {
        await deleteSession(sess.id);
      } catch {
        // Best-effort rollback; preserve original error.
      }
    }

    try {
      if (removeProject) {
        await removeProject(project.id);
      } else {
        await removeOrHideProject(project.id);
      }
    } catch {
      // Best-effort rollback; preserve original error.
    }

    if (teamAgentId) {
      try {
        await atomicModifyConfig((config) => {
          const agents = config.agents ?? [];
          if (!agents.some((a) => a.id === teamAgentId)) return config;
          return {
            ...config,
            agents: agents.filter((a) => a.id !== teamAgentId),
          };
        });
      } catch {
        // Best-effort rollback; preserve original error.
      }
    }

    await removePreparedTeamFolder(destPath);

    try {
      await refreshConfig?.();
    } catch {
      // Best-effort config refresh after rollback.
    }
    if (sessions.length > 0) {
      try {
        taskCenterActions.refreshSessions();
      } catch {
        // Best-effort session store refresh after rollback.
      }
    }

    throw err;
  }

  // 5. Immediately refresh taskCenterStore so GlobalSidebar and TeamOffice
  //    display the newly created employee sessions without showing an empty team.
  if (sessions.length > 0) {
    taskCenterActions.refreshSessions();
  }

  return {
    project,
    teamAgentId,
    employees,
    sessions,
    leadEmployee,
    leadSession,
    boundChannel,
  };
}
