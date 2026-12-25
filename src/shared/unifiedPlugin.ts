/**
 * Unified Plugin Domain Contract (ISS-003 PR-2).
 *
 * Unifies Skills, MCP Servers, Official Tools, Connectors, Anthropic Plugins,
 * and CLI Tools behind a single user-facing concept (`UnifiedPluginView`) with:
 * - One pinned protected system plugin (`agenteam`) encapsulating all core
 *   `agenteam-*` system skills and optional official enhancements.
 * - Consolidated official optional plugins (`browser` merging `agenteam-browser`
 *   and `playwright`, `cuse`, `office`, `media-downloader`, `industry-brief`).
 * - Top-level OS platform filtering (`platforms`).
 * - Global SSOT + lightweight workspace boolean overrides (`AgentPluginOverrides`).
 */

export type PluginPlatform = 'win32' | 'darwin' | 'linux';

import {
  OFFICIAL_TOOLS,
  normalizeOfficialToolIds,
  type OfficialToolId,
} from './official-tools';

export type PluginCategory = 'system' | 'official' | 'community' | 'custom';

export type PluginOrigin =
  | 'system-core'
  | 'official'
  | 'marketplace'
  | 'organization'
  | 'custom'
  | 'project-local';

export type PluginStatus = 'ready' | 'needs_config' | 'error' | 'disabled';

export interface AgentPluginOverrides {
  /** Plugin IDs explicitly enabled for this workspace/agent. */
  enabled?: string[];
  /** Plugin IDs explicitly disabled for this workspace/agent. */
  disabled?: string[];
  /** Optional feature toggles (e.g. `agenteam.vision`, `agenteam.knowledge`, or `vision`). */
  features?: Record<string, boolean>;
}

export interface PluginCapabilityInventory {
  skills: string[];
  commands: string[];
  mcpServers: string[];
  cliTools: string[];
  hooks: string[];
}

export interface UnifiedPluginFeature {
  id: string;
  name: string;
  description: string;
  locked: boolean;
  enabled: boolean;
  status: PluginStatus;
  configKind?: 'vision-model' | 'speech-engine' | 'knowledge-bases';
  skills?: string[];
  officialToolId?: string;
}

export interface UnifiedPluginSetup {
  authKind?: 'oauth' | 'env_keys' | 'binary_download' | 'mail_accounts';
  oauthConnected?: boolean;
  envFields?: Array<{
    key: string;
    label: string;
    configured: boolean;
    secret: boolean;
  }>;
  resourceStatus?: 'installed' | 'not_installed' | 'downloading';
}

export interface UnifiedPluginDeveloperMeta {
  wrapperKind: 'system' | 'bundle' | 'single-skill' | 'mcp-service' | 'cli-tool';
  installPath?: string;
  source?: string;
  teamSlug?: string;
  /**
   * Hub catalog visibility for installed Skills. `public` marks a public
   * official Hub plugin, which renders the AgenTeam family-stamp icon instead
   * of a third-party brand logo.
   */
  hubVisibility?: 'public' | 'team';
}

export interface UnifiedPluginView {
  id: string;
  name: string;
  description: string;
  category: PluginCategory;
  origin: PluginOrigin;
  version?: string;
  platforms?: PluginPlatform[];
  enabled: boolean;
  effectiveEnabled: boolean;
  /** True when a single-skill plugin is in manual-only mode (`disable-model-invocation`). */
  disableModelInvocation?: boolean;
  protected: boolean;
  projectOverrides?: {
    workspaceId?: string;
    state: 'enabled' | 'disabled' | null;
    features?: Record<string, boolean>;
  };
  capabilities: PluginCapabilityInventory;
  status: PluginStatus;
  features?: UnifiedPluginFeature[];
  setup?: UnifiedPluginSetup;
  developerMeta?: UnifiedPluginDeveloperMeta;
}

export const AGENTEAM_SYSTEM_PLUGIN_ID = 'agenteam';
export const OFFICIAL_BROWSER_PLUGIN_ID = 'browser';
export const OFFICIAL_MAIL_PLUGIN_ID = 'mail';
export const OFFICIAL_CUSE_PLUGIN_ID = 'cuse';
export const OFFICIAL_OFFICE_PLUGIN_ID = 'office';
export const OFFICIAL_MEDIA_DOWNLOADER_PLUGIN_ID = 'media-downloader';
export const OFFICIAL_INDUSTRY_BRIEF_PLUGIN_ID = 'industry-brief';
export const OFFICIAL_PLAUD_PLUGIN_ID = 'plaud';
/** Task tag the industry-brief Skill stamps on every topic Task. */
export const INDUSTRY_BRIEF_TASK_TAG = 'industry-brief';

export interface SystemFeatureSpec {
  id: string;
  name: string;
  description: string;
  locked: boolean;
  defaultEnabled: boolean;
  skills: readonly string[];
  officialToolId?: 'image-understanding' | 'speech-recognition' | 'knowledge' | 'mail';
  configKind?: UnifiedPluginFeature['configKind'];
}

export const AGENTEAM_CORE_FEATURE_SPECS: readonly SystemFeatureSpec[] = [
  {
    id: 'core-memory',
    name: '记忆与画像',
    description: '跨会话长期记忆整理、沉淀与用户画像维护',
    locked: true,
    defaultEnabled: true,
    skills: [
      'agenteam-memory',
      'agenteam-memory-update',
      'agenteam-memory-gardener',
      'agenteam-memory-molt',
      'agenteam-user-profile',
    ],
  },
  {
    id: 'core-automation',
    name: '任务与定时自动化',
    description: '定时任务、条件触发器与目标推进编排',
    locked: true,
    defaultEnabled: true,
    skills: [
      'agenteam-task-automation',
      'agenteam-task-alignment',
      'agenteam-proactive',
    ],
  },
  {
    id: 'core-collaboration',
    name: '跨会话协作与动态组件',
    description: '多 Agent 会话协同、快速记录与交互式组件渲染',
    locked: true,
    defaultEnabled: true,
    skills: ['agenteam-cli'],
  },
  {
    id: 'core-anydoc',
    name: '本地文档解析',
    description: '本地解析 PDF 和 Office 文件',
    locked: true,
    defaultEnabled: true,
    skills: ['agenteam-anydoc'],
  },
  {
    id: 'core-self-service',
    name: '自助手册与能力发现',
    description: '内置产品指南与能力发现',
    locked: true,
    defaultEnabled: true,
    skills: [
      'agenteam-docs',
      'agenteam-capability-finder',
    ],
  },
] as const;

export const AGENTEAM_OPTIONAL_FEATURE_SPECS: readonly SystemFeatureSpec[] = [
  {
    id: 'authoring',
    name: '扩展创作',
    description: '创建技能、编写提示词与注册命令行工具',
    locked: false,
    defaultEnabled: true,
    skills: ['skill-creator', 'prompt-writer', 'tool-creator'],
  },
  {
    id: 'vision',
    name: '视觉理解',
    description: '图片内容解析、截图理解与视觉辅助分析',
    locked: false,
    defaultEnabled: true,
    skills: [],
    officialToolId: 'image-understanding',
    configKind: 'vision-model',
  },
  {
    id: 'speech',
    name: '语音转写',
    description: '上传音频与语音消息至云端转写',
    locked: false,
    defaultEnabled: true,
    skills: ['agenteam-speech-recognition'],
    officialToolId: 'speech-recognition',
    configKind: 'speech-engine',
  },
  {
    id: 'knowledge',
    name: '知识库',
    description: '工作区文档检索与知识库引用',
    locked: false,
    defaultEnabled: true,
    skills: ['agenteam-knowledge', 'agenteam-knowledge-curator'],
    officialToolId: 'knowledge',
    configKind: 'knowledge-bases',
  },
] as const;

export interface OfficialPluginSpec {
  id: string;
  name: string;
  description: string;
  platforms?: readonly PluginPlatform[];
  defaultEnabled: boolean;
  skills: readonly string[];
  mcpServerIds: readonly string[];
  cliTools: readonly string[];
  officialToolId?: 'image-understanding' | 'speech-recognition' | 'knowledge' | 'mail';
  setupAuthKind?: 'binary_download' | 'mail_accounts';
  /**
   * Skill-only plugins have no config switch of their own: their global state
   * is the disabled-Skill list. Set this so `defaultEnabled: false` is applied
   * once at first launch (see `seedBundledSkillsAt`).
   */
  seedSkillsDisabled?: boolean;
}

export const OFFICIAL_PLUGIN_SPECS: readonly OfficialPluginSpec[] = [
  {
    id: OFFICIAL_BROWSER_PLUGIN_ID,
    name: '浏览器自动化',
    description: '网页浏览、截图、表单交互与自动化操作',
    defaultEnabled: false,
    skills: [],
    mcpServerIds: ['agenteam-browser', 'playwright'],
    cliTools: [],
    setupAuthKind: 'binary_download',
  },
  {
    id: OFFICIAL_MAIL_PLUGIN_ID,
    name: '邮箱连接器',
    description: '连接邮箱账户进行搜索、读信、取附件与保存草稿',
    defaultEnabled: false,
    skills: ['agenteam-mail'],
    mcpServerIds: [],
    cliTools: [],
    officialToolId: 'mail',
    setupAuthKind: 'mail_accounts',
  },
  {
    id: OFFICIAL_CUSE_PLUGIN_ID,
    name: '桌面操控',
    description: '原生屏幕视觉定位与键鼠操作',
    platforms: ['win32', 'darwin'],
    defaultEnabled: false,
    skills: ['cuse'],
    mcpServerIds: [],
    cliTools: ['cuse'],
  },
  {
    id: OFFICIAL_OFFICE_PLUGIN_ID,
    name: 'Office 文档生成',
    description: '生成与编辑 Word、Excel 与 PowerPoint 文档',
    defaultEnabled: false,
    seedSkillsDisabled: true,
    skills: ['officecli'],
    mcpServerIds: [],
    cliTools: ['officecli'],
  },
  {
    id: OFFICIAL_MEDIA_DOWNLOADER_PLUGIN_ID,
    name: '媒体下载器',
    description: '音视频与网页媒体资源下载',
    defaultEnabled: false,
    seedSkillsDisabled: true,
    skills: ['download-anything'],
    mcpServerIds: [],
    cliTools: [],
  },
  {
    id: OFFICIAL_INDUSTRY_BRIEF_PLUGIN_ID,
    name: '行业简报',
    description: '按主题与关键词每天推送相关新闻摘要',
    defaultEnabled: false,
    skills: ['agenteam-industry-brief'],
    mcpServerIds: [],
    cliTools: [],
    seedSkillsDisabled: true,
  },
  {
    id: OFFICIAL_PLAUD_PLUGIN_ID,
    name: 'Plaud 录音连接器',
    description: '同步 Plaud 录音的摘要与转写到记录',
    defaultEnabled: true,
    skills: [],
    mcpServerIds: [],
    cliTools: [],
  },
] as const;

export const ABSORBED_SYSTEM_SKILL_NAMES: ReadonlySet<string> = new Set([
  ...AGENTEAM_CORE_FEATURE_SPECS.flatMap((f) => f.skills),
  ...AGENTEAM_OPTIONAL_FEATURE_SPECS.flatMap((f) => f.skills),
]);

export const ABSORBED_OFFICIAL_SKILL_NAMES: ReadonlySet<string> = new Set(
  OFFICIAL_PLUGIN_SPECS.flatMap((p) => p.skills),
);

export const ABSORBED_OFFICIAL_MCP_IDS: ReadonlySet<string> = new Set(
  OFFICIAL_PLUGIN_SPECS.flatMap((p) => p.mcpServerIds),
);

export function isPluginSupportedOnPlatform(
  platforms: readonly PluginPlatform[] | undefined,
  currentPlatform: NodeJS.Platform = process.platform,
): boolean {
  if (!platforms || platforms.length === 0) return true;
  return platforms.includes(currentPlatform as PluginPlatform);
}

const SKILL_PLATFORMS = new Set<PluginPlatform>(['win32', 'darwin', 'linux']);

/**
 * Parse the inline `platforms: [win32, darwin]` skill-frontmatter field exactly
 * as the Plugins Hub does. Invalid tokens are dropped; an absent or all-invalid
 * list means "all platforms" (undefined), matching the UI filter semantics.
 */
export function parseSkillPlatformsFromContent(content: string): PluginPlatform[] | undefined {
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const body = frontmatter?.[1];
  if (!body) return undefined;
  const match = body.match(/^platforms:\s*\[([^\]]+)\]/m);
  if (!match) return undefined;
  const parsed = match[1]
    .split(',')
    .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
    .filter((item): item is PluginPlatform => SKILL_PLATFORMS.has(item as PluginPlatform));
  return parsed.length > 0 ? parsed : undefined;
}

export function normalizeAgentPluginOverrides(
  raw: AgentPluginOverrides | undefined | null,
): AgentPluginOverrides {
  if (!raw || typeof raw !== 'object') return {};
  const enabled = Array.isArray(raw.enabled)
    ? [...new Set(raw.enabled.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))]
    : [];
  const enabledSet = new Set(enabled);
  const disabled = Array.isArray(raw.disabled)
    ? [...new Set(raw.disabled.filter((id): id is string => typeof id === 'string' && id.trim().length > 0 && !enabledSet.has(id)))]
    : [];
  const features: Record<string, boolean> = {};
  if (raw.features && typeof raw.features === 'object') {
    for (const [key, value] of Object.entries(raw.features)) {
      if (typeof value === 'boolean' && key.trim()) {
        features[key.trim()] = value;
      }
    }
  }
  return {
    ...(enabled.length > 0 ? { enabled } : {}),
    ...(disabled.length > 0 ? { disabled } : {}),
    ...(Object.keys(features).length > 0 ? { features } : {}),
  };
}

export function resolvePluginOverrideState(
  pluginId: string,
  overrides: AgentPluginOverrides | undefined | null,
): 'enabled' | 'disabled' | null {
  if (!overrides) return null;
  if (overrides.enabled?.includes(pluginId)) return 'enabled';
  if (overrides.disabled?.includes(pluginId)) return 'disabled';
  // Backward compatibility: legacy team overrides stored `features.mail` / `features['agenteam.mail']`
  // before `mail` was promoted to a standalone official plugin.
  if (pluginId === OFFICIAL_MAIL_PLUGIN_ID) {
    const legacy = resolveFeatureOverride('mail', overrides);
    if (legacy === true) return 'enabled';
    if (legacy === false) return 'disabled';
  }
  return null;
}

export function resolveEffectivePluginEnabled(options: {
  pluginId: string;
  protected?: boolean;
  globalEnabled: boolean;
  overrides?: AgentPluginOverrides | null;
}): boolean {
  if (options.protected) return true;
  const overrideState = resolvePluginOverrideState(options.pluginId, options.overrides);
  if (overrideState === 'enabled') return true;
  if (overrideState === 'disabled') return false;
  return options.globalEnabled;
}

/**
 * Layer a session-scoped override over an already-resolved plugin view.
 * `effectiveEnabled` from `UnifiedPluginView` already includes global + team
 * state; an explicit session override wins over it. This is the single
 * resolution rule shared by the composer picker and session toggle service.
 */
export function resolveSessionPluginEnabled(
  plugin: Pick<UnifiedPluginView, 'id' | 'effectiveEnabled'>,
  sessionOverrides?: AgentPluginOverrides | null,
): boolean {
  const state = resolvePluginOverrideState(plugin.id, sessionOverrides);
  if (state === 'enabled') return true;
  if (state === 'disabled') return false;
  return plugin.effectiveEnabled;
}

export interface UnifiedPluginDisplayStatusOptions {
  /** Effective enabled state for the viewing scope (global or session). Defaults to `plugin.effectiveEnabled`. */
  enabled?: boolean;
  /**
   * Authoritative local managed-browser Chromium readiness. `null`/`undefined`
   * means unknown (non-Tauri or not loaded yet): trust the server status rather
   * than forcing `needs_config`.
   */
  browserResourceReady?: boolean | null;
}

/**
 * Single readiness/status machine shared by the Plugins Hub and the composer
 * plugin picker so the same plugin never shows contradictory states across
 * entry points. A disabled plugin is always `disabled`; an enabled plugin is
 * `needs_config` when it still lacks required setup, `error` when broken, and
 * `ready` otherwise.
 */
export function resolveUnifiedPluginDisplayStatus(
  plugin: Pick<UnifiedPluginView, 'status' | 'setup' | 'effectiveEnabled'>,
  options: UnifiedPluginDisplayStatusOptions = {},
): PluginStatus {
  const enabled = options.enabled ?? plugin.effectiveEnabled;
  if (!enabled) return 'disabled';
  if (plugin.status === 'error') return 'error';
  if (plugin.setup?.envFields?.some((field) => !field.configured)) return 'needs_config';
  if (plugin.setup?.authKind === 'mail_accounts' && plugin.setup.oauthConnected === false) {
    return 'needs_config';
  }
  if (plugin.setup?.authKind === 'binary_download' && options.browserResourceReady != null) {
    return options.browserResourceReady ? 'ready' : 'needs_config';
  }
  if (plugin.status === 'needs_config') return 'needs_config';
  return 'ready';
}

export function resolveFeatureOverride(
  featureId: string,
  overrides: AgentPluginOverrides | undefined | null,
): boolean | undefined {
  if (!overrides?.features) return undefined;
  const prefixed = `${AGENTEAM_SYSTEM_PLUGIN_ID}.${featureId}`;
  if (typeof overrides.features[prefixed] === 'boolean') return overrides.features[prefixed];
  if (typeof overrides.features[featureId] === 'boolean') return overrides.features[featureId];
  return undefined;
}

/**
 * Resolve the official CLI tool ID backed by a unified plugin or AgenTeam
 * optional feature (e.g. `mail` -> `'mail'`, `agenteam.vision` -> `'image-understanding'`).
 */
export function officialToolIdForUnifiedPlugin(
  pluginId: string,
  featureId?: string | null,
): OfficialToolId | undefined {
  if (pluginId === AGENTEAM_SYSTEM_PLUGIN_ID && featureId) {
    const featureSpec = AGENTEAM_OPTIONAL_FEATURE_SPECS.find((spec) => spec.id === featureId);
    return featureSpec?.officialToolId;
  }
  const officialSpec = OFFICIAL_PLUGIN_SPECS.find((spec) => spec.id === pluginId);
  return officialSpec?.officialToolId;
}

/**
 * Resolve the explicit team-level override (`'enabled' | 'disabled' | null`) for an
 * official CLI tool from `agent.pluginOverrides`.
 */
export function resolveOfficialToolOverrideState(
  toolId: OfficialToolId,
  overrides: AgentPluginOverrides | undefined | null,
): 'enabled' | 'disabled' | null {
  if (!overrides) return null;
  const officialSpec = OFFICIAL_PLUGIN_SPECS.find((spec) => spec.officialToolId === toolId);
  if (officialSpec) {
    return resolvePluginOverrideState(officialSpec.id, overrides);
  }
  const featureSpec = AGENTEAM_OPTIONAL_FEATURE_SPECS.find((spec) => spec.officialToolId === toolId);
  if (featureSpec) {
    const featureOverride = resolveFeatureOverride(featureSpec.id, overrides);
    if (featureOverride === true) return 'enabled';
    if (featureOverride === false) return 'disabled';
  }
  return null;
}

/**
 * Single source of truth for workspace/team effective official CLI tool IDs.
 * Follows the Plugins Hub "Global SSOT + Team Override (inherit / enabled / disabled)"
 * model:
 * - Team explicit `enabled` enables the tool for this team.
 * - Team explicit `disabled` disables the tool for this team even when globally on.
 * - Team `inherit` (`null`) follows `globalEnabledToolIds` directly (never blocked
 *   by stale/empty legacy `enabledOfficialToolIds: []` arrays).
 */
export function resolveWorkspaceOfficialToolIds(options: {
  globalEnabledToolIds?: readonly OfficialToolId[] | null;
  agentOverrides?: AgentPluginOverrides | null;
}): OfficialToolId[] {
  const globalSet = new Set(normalizeOfficialToolIds(options.globalEnabledToolIds));
  const result: OfficialToolId[] = [];
  for (const tool of OFFICIAL_TOOLS) {
    const override = resolveOfficialToolOverrideState(tool.id, options.agentOverrides);
    if (override === 'enabled') {
      result.push(tool.id);
    } else if (override === 'disabled') {
      continue;
    } else if (globalSet.has(tool.id)) {
      result.push(tool.id);
    }
  }
  return result;
}
