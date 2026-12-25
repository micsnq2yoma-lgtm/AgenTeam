import { hubMembership, skillOwner } from './hub-membership';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { McpServerDefinition } from '../../shared/config-types';
import { parseSkillFrontmatter } from '../../shared/slashCommands';
import { isRetiredSystemSkill } from '../../shared/systemSkills';
import {
  invalidateGlobalSkillInventoryCache,
  readSkillDisableModelInvocationOverrides,
} from '../global-skill-inventory';
import {
  ABSORBED_OFFICIAL_MCP_IDS,
  ABSORBED_OFFICIAL_SKILL_NAMES,
  ABSORBED_SYSTEM_SKILL_NAMES,
  AGENTEAM_CORE_FEATURE_SPECS,
  AGENTEAM_OPTIONAL_FEATURE_SPECS,
  AGENTEAM_SYSTEM_PLUGIN_ID,
  OFFICIAL_MAIL_PLUGIN_ID,
  OFFICIAL_PLUGIN_SPECS,
  isPluginSupportedOnPlatform,
  normalizeAgentPluginOverrides,
  officialToolIdForUnifiedPlugin,
  parseSkillPlatformsFromContent,
  resolveEffectivePluginEnabled,
  resolveFeatureOverride,
  resolvePluginOverrideState,
  type AgentPluginOverrides,
  type PluginPlatform,
  type PluginStatus,
  type UnifiedPluginFeature,
  type UnifiedPluginView,
} from '../../shared/unifiedPlugin';
import { atomicModifyConfig, loadConfig as loadAdminConfig, loadProjects } from '../utils/admin-config';
import {
  deriveWorkspaceProjectionKey,
  getAgenTeamUserDir,
  getPrivateRuntimeProjectionDir,
  isManagedSymlink,
} from '../utils/project-user-config-sync';
import { isOfficialToolId, normalizeOfficialToolIds } from '../../shared/official-tools';
import { listInstalledPlugins, togglePlugin } from './store';

export type InstalledPluginItem = ReturnType<typeof listInstalledPlugins>[number];

export interface RegistrySkillRecord {
  name: string;
  /** Human-facing Hub name; falls back to `name` when absent. */
  displayName?: string;
  version?: string;
  description?: string;
  scope: 'global' | 'project';
  installPath?: string;
  enabled: boolean;
  platforms?: PluginPlatform[];
  /** True when local metadata (SKILL.md frontmatter or Hub install record) marks this skill as an organization plugin. */
  isOrgPlugin?: boolean;
  teamSlug?: string;
  /** Hub catalog visibility parsed from SKILL.md (`public` = public official Skill). */
  visibility?: 'public' | 'team';
  /** Effective manual-only invocation flag (`user override > frontmatter > false`). */
  disableModelInvocation?: boolean;
}

export interface RegistryCliToolRecord {
  name: string;
  description?: string;
  installPath?: string;
  enabled: boolean;
  platforms?: PluginPlatform[];
  missingEnvKeys?: string[];
}

export interface UnifiedPluginRegistryInput {
  platform?: NodeJS.Platform;
  includeUnsupportedPlatforms?: boolean;
  workspaceId?: string;
  workspacePath?: string;
  agentOverrides?: AgentPluginOverrides | null;
  disabledGlobalSkills?: readonly string[];
  enabledMcpServerIds?: readonly string[];
  enabledOfficialToolIds?: readonly string[];
  configuredOfficialFeatures?: Partial<Record<'vision' | 'speech' | 'knowledge' | 'mail', boolean>>;
  disabledOfficialPlugins?: readonly string[];
  installedPlugins?: readonly InstalledPluginItem[];
  skills?: readonly RegistrySkillRecord[];
  mcpServers?: readonly McpServerDefinition[];
  cliTools?: readonly RegistryCliToolRecord[];
}

export interface UnifiedPluginToggleRequest {
  pluginId: string;
  enabled: boolean;
  featureId?: string;
  scope?: 'global' | 'project';
  agentId?: string;
}

export interface UnifiedPluginMutationResult {
  success: boolean;
  error?: string;
  pluginId: string;
  featureId?: string;
  scope: 'global' | 'project';
  enabled: boolean;
}

const VALID_PLATFORMS = new Set<PluginPlatform>(['win32', 'darwin', 'linux']);

function parseFrontmatterMetadata(skillMdPath: string): {
  name?: string;
  displayName?: string;
  version?: string;
  description?: string;
  platforms?: PluginPlatform[];
  teamSlug?: string;
  visibility?: 'public' | 'team';
  disableModelInvocation?: boolean;
} {
  try {
    const raw = readFileSync(skillMdPath, 'utf8');
    const parsedHead = parseSkillFrontmatter(raw);
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!match) {
      return parsedHead.disableModelInvocation !== undefined
        ? { disableModelInvocation: parsedHead.disableModelInvocation }
        : {};
    }
    const body = match[1];
    const nameMatch = body.match(/^name:\s*(.+)$/m);
    const displayNameMatch = body.match(/^(?:displayName|display_name):\s*(.+)$/m);
    const versionMatch = body.match(/^version:\s*(.+)$/m);
    const descMatch = body.match(/^description:\s*(.+)$/m);
    const platforms = parseSkillPlatformsFromContent(raw);
    const { visibility, teamSlug } = skillOwner(raw);
    return {
      name: nameMatch?.[1]?.trim().replace(/^['"]|['"]$/g, ''),
      displayName: displayNameMatch?.[1]?.trim().replace(/^['"]|['"]$/g, ''),
      version: versionMatch?.[1]?.trim().replace(/^['"]|['"]$/g, ''),
      description: descMatch?.[1]?.trim().replace(/^['"]|['"]$/g, ''),
      ...(platforms ? { platforms } : {}),
      ...(teamSlug ? { teamSlug } : {}),
      ...(visibility === 'public' || visibility === 'team' ? { visibility } : {}),
      ...(parsedHead.disableModelInvocation !== undefined
        ? { disableModelInvocation: parsedHead.disableModelInvocation }
        : {}),
    };
  } catch {
    return {};
  }
}

function scanSkillDirectory(
  rootDir: string,
  scope: 'global' | 'project',
  disabledSet: ReadonlySet<string>,
  membership?: ReturnType<typeof hubMembership>,
  disableModelInvocationOverrides?: ReadonlyMap<string, boolean>,
): RegistrySkillRecord[] {
  if (!existsSync(rootDir)) return [];
  const results: RegistrySkillRecord[] = [];
  try {
    for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name.startsWith('.')) continue;
      const folderPath = join(rootDir, entry.name);
      if (scope === 'project' && entry.isSymbolicLink()
        && isManagedSymlink(folderPath, join(getAgenTeamUserDir(), 'skills'))) continue;
      const skillMd = join(folderPath, 'SKILL.md');
      if (!existsSync(skillMd)) continue;
      const meta = parseFrontmatterMetadata(skillMd);
      const canonical = (meta.name || entry.name).trim();
      if (!canonical) continue;
      if (isRetiredSystemSkill(canonical)) {
        continue;
      }
      const owner = membership?.resolve(entry.name, meta);
      if (owner && !owner.allowed) continue;
      const isOrgPlugin = owner?.visibility === 'team';
      const overrideVal =
        disableModelInvocationOverrides?.get(entry.name)
        ?? disableModelInvocationOverrides?.get(canonical);
      const effectiveDisableModelInvocation =
        overrideVal !== undefined ? overrideVal : meta.disableModelInvocation === true;
      results.push({
        name: canonical,
        displayName: meta.displayName,
        version: meta.version,
        description: meta.description,
        scope,
        installPath: folderPath,
        enabled: scope === 'project' ? true : !disabledSet.has(canonical) && !disabledSet.has(entry.name),
        platforms: meta.platforms,
        ...(isOrgPlugin ? { isOrgPlugin: true } : {}),
        ...(owner?.teamSlug ? { teamSlug: owner.teamSlug } : {}),
        ...(owner?.visibility ? { visibility: owner.visibility } : {}),
        disableModelInvocation: effectiveDisableModelInvocation,
      });
    }
  } catch {
    return [];
  }
  return results;
}

function readDisabledGlobalSkills(agenteamDir: string): string[] {
  try {
    const configPath = join(agenteamDir, 'skills-config.json');
    if (!existsSync(configPath)) return [];
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as { disabled?: unknown };
    return Array.isArray(parsed.disabled)
      ? parsed.disabled.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

function writeDisabledGlobalSkills(agenteamDir: string, disabled: readonly string[]): void {
  const configPath = join(agenteamDir, 'skills-config.json');
  let existing: Record<string, unknown> = {};
  try {
    if (existsSync(configPath)) {
      existing = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    }
  } catch {
    existing = {};
  }
  const deduped = [...new Set(disabled.filter((item) => item.trim().length > 0))].sort();
  existing.disabled = deduped;
  writeFileSync(configPath, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
}

function normalizeMcpPlatforms(platforms: readonly NodeJS.Platform[] | undefined): PluginPlatform[] | undefined {
  if (!platforms || platforms.length === 0) return undefined;
  const filtered = platforms.filter((p): p is PluginPlatform => VALID_PLATFORMS.has(p as PluginPlatform));
  return filtered.length > 0 ? filtered : undefined;
}

/**
 * Pure registry builder: consolidates system core (`agenteam`), official plugins
 * (including merged `browser`), installed bundles, third-party single skills,
 * custom MCP servers, and CLI tools into a single deduplicated, platform-filtered
 * `UnifiedPluginView[]`.
 */
export class UnifiedPluginRegistry {
  build(input: UnifiedPluginRegistryInput): UnifiedPluginView[] {
    const platform = input.platform ?? process.platform;
    const includeUnsupported = Boolean(input.includeUnsupportedPlatforms);
    const overrides = normalizeAgentPluginOverrides(input.agentOverrides);
    const disabledSkillSet = new Set(input.disabledGlobalSkills ?? []);
    const enabledMcpSet = new Set(input.enabledMcpServerIds ?? []);
    const enabledOfficialToolSet = new Set(input.enabledOfficialToolIds ?? []);
    const disabledOfficialPluginSet = new Set(input.disabledOfficialPlugins ?? []);
    const configuredFeatures = input.configuredOfficialFeatures ?? {};

    const views: UnifiedPluginView[] = [];

    // 1. Pinned protected system plugin: AgenTeam
    const systemFeatures: UnifiedPluginFeature[] = [
      ...AGENTEAM_CORE_FEATURE_SPECS.map((spec) => ({
        id: spec.id,
        name: spec.name,
        description: spec.description,
        locked: true,
        enabled: true,
        status: 'ready' as PluginStatus,
        skills: [...spec.skills],
      })),
      ...AGENTEAM_OPTIONAL_FEATURE_SPECS.map((spec) => {
        const override = resolveFeatureOverride(spec.id, overrides);
        const globalEnabled = spec.officialToolId
          ? enabledOfficialToolSet.has(spec.officialToolId) || (input.enabledOfficialToolIds === undefined && spec.defaultEnabled)
          : spec.defaultEnabled && spec.skills.every(name => !disabledSkillSet.has(name));
        const effectiveEnabled = override !== undefined ? override : globalEnabled;
        const featureKey = spec.id as 'vision' | 'speech' | 'knowledge' | 'mail';
        const configured = configuredFeatures[featureKey];
        let status: PluginStatus = 'disabled';
        if (effectiveEnabled) {
          status = configured === false ? 'needs_config' : 'ready';
        }
        return {
          id: spec.id,
          name: spec.name,
          description: spec.description,
          locked: false,
          enabled: effectiveEnabled,
          status,
          configKind: spec.configKind,
          skills: [...spec.skills],
          officialToolId: spec.officialToolId,
        };
      }),
    ];

    const allSystemSkills = [
      ...AGENTEAM_CORE_FEATURE_SPECS.flatMap((f) => f.skills),
      ...AGENTEAM_OPTIONAL_FEATURE_SPECS.flatMap((f) => f.skills),
    ];

    views.push({
      id: AGENTEAM_SYSTEM_PLUGIN_ID,
      name: 'AgenTeam',
      description: '记忆 · 自动化 · 文档解析 · 视觉 · 语音 · 知识库',
      category: 'system',
      origin: 'system-core',
      enabled: true,
      effectiveEnabled: true,
      protected: true,
      projectOverrides: {
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        state: null,
        ...(overrides.features ? { features: { ...overrides.features } } : {}),
      },
      capabilities: {
        skills: allSystemSkills,
        commands: [],
        mcpServers: [],
        cliTools: ['agenteam'],
        hooks: [],
      },
      status: 'ready',
      features: systemFeatures,
      developerMeta: {
        wrapperKind: 'system',
      },
    });

    // 2. Official optional plugins (including consolidated browser = agenteam-browser + playwright)
    for (const spec of OFFICIAL_PLUGIN_SPECS) {
      const platforms = spec.platforms ? [...spec.platforms] : undefined;
      if (!includeUnsupported && !isPluginSupportedOnPlatform(platforms, platform)) {
        continue;
      }

      let globalEnabled = spec.defaultEnabled;
      if (spec.officialToolId) {
        globalEnabled = enabledOfficialToolSet.has(spec.officialToolId)
          || (input.enabledOfficialToolIds === undefined && spec.defaultEnabled);
      } else if (spec.mcpServerIds.length > 0) {
        globalEnabled = spec.mcpServerIds.some((id) => enabledMcpSet.has(id));
      } else if (spec.skills.length > 0) {
        globalEnabled = spec.skills.every((skill) => !disabledSkillSet.has(skill));
      } else {
        globalEnabled = spec.defaultEnabled && !disabledOfficialPluginSet.has(spec.id);
      }

      const overrideState = resolvePluginOverrideState(spec.id, overrides);
      const effectiveEnabled = resolveEffectivePluginEnabled({
        pluginId: spec.id,
        protected: false,
        globalEnabled,
        overrides,
      });

      const status: PluginStatus = !effectiveEnabled
        ? 'disabled'
        : spec.id === OFFICIAL_MAIL_PLUGIN_ID && configuredFeatures.mail === false
          ? 'needs_config'
          : 'ready';

      views.push({
        id: spec.id,
        name: spec.name,
        description: spec.description,
        category: 'official',
        origin: 'official',
        ...(platforms ? { platforms } : {}),
        enabled: globalEnabled,
        effectiveEnabled,
        protected: false,
        projectOverrides: {
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          state: overrideState,
        },
        capabilities: {
          skills: [...spec.skills],
          commands: [],
          mcpServers: [...spec.mcpServerIds],
          cliTools: [...spec.cliTools],
          hooks: [],
        },
        status,
        ...(spec.setupAuthKind
          ? { setup: { authKind: spec.setupAuthKind } }
          : {}),
        developerMeta: {
          wrapperKind: spec.mcpServerIds.length > 0 ? 'mcp-service' : 'bundle',
        },
      });
    }

    // 3. Installed Anthropic / multi-component plugin bundles
    for (const plugin of input.installedPlugins ?? []) {
      const unifiedId = plugin.id.startsWith('plugin:') ? plugin.id : `plugin:${plugin.id}`;
      const overrideState = resolvePluginOverrideState(unifiedId, overrides)
        ?? resolvePluginOverrideState(plugin.id, overrides);
      const effectiveEnabled = overrideState === 'enabled'
        ? true
        : overrideState === 'disabled'
          ? false
          : plugin.enabled;

      views.push({
        id: unifiedId,
        name: plugin.name,
        description: plugin.description || plugin.name,
        category: 'community',
        origin: 'marketplace',
        version: plugin.version,
        enabled: plugin.enabled,
        effectiveEnabled,
        protected: false,
        projectOverrides: {
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          state: overrideState,
        },
        capabilities: {
          skills: [],
          commands: [],
          mcpServers: [],
          cliTools: [],
          hooks: [],
        },
        status: effectiveEnabled ? 'ready' : 'disabled',
        developerMeta: {
          wrapperKind: 'bundle',
          installPath: plugin.installPath,
          source: plugin.source,
        },
      });
    }

    // 4. Third-party single skills (deduplicated: project-local > global; skip absorbed/retired)
    const skillWinners = new Map<string, RegistrySkillRecord>();
    for (const skill of input.skills ?? []) {
      const canonical = skill.name.trim();
      if (!canonical) continue;
      if (isRetiredSystemSkill(canonical)) {
        continue;
      }
      if (ABSORBED_SYSTEM_SKILL_NAMES.has(canonical) || ABSORBED_OFFICIAL_SKILL_NAMES.has(canonical)) {
        continue;
      }
      const existing = skillWinners.get(canonical);
      if (!existing || (existing.scope === 'global' && skill.scope === 'project')) {
        skillWinners.set(canonical, skill);
      }
    }

    for (const skill of [...skillWinners.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      if (!includeUnsupported && !isPluginSupportedOnPlatform(skill.platforms, platform)) {
        continue;
      }
      const unifiedId = `skill:${skill.name}`;
      const overrideState = resolvePluginOverrideState(unifiedId, overrides);
      const effectiveEnabled = resolveEffectivePluginEnabled({
        pluginId: unifiedId,
        globalEnabled: skill.enabled,
        overrides,
      });

      const isOrgSkill =
        skill.scope === 'global' &&
        Boolean(skill.isOrgPlugin);

      views.push({
        id: unifiedId,
        name: skill.displayName || skill.name,
        ...(skill.version ? { version: skill.version } : {}),
        description: skill.description || skill.name,
        category: 'custom',
        origin: isOrgSkill ? 'organization' : skill.scope === 'project' ? 'project-local' : 'custom',
        ...(skill.platforms ? { platforms: [...skill.platforms] } : {}),
        enabled: skill.enabled,
        effectiveEnabled,
        ...(skill.disableModelInvocation !== undefined
          ? { disableModelInvocation: skill.disableModelInvocation }
          : {}),
        protected: false,
        projectOverrides: {
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          state: overrideState,
        },
        capabilities: {
          skills: [skill.name],
          commands: [],
          mcpServers: [],
          cliTools: [],
          hooks: [],
        },
        status: effectiveEnabled ? 'ready' : 'disabled',
        developerMeta: {
          wrapperKind: 'single-skill',
          installPath: skill.installPath,
          ...(isOrgSkill ? { source: 'hub-org' } : {}),
          ...(skill.teamSlug ? { teamSlug: skill.teamSlug } : {}),
          ...(skill.visibility ? { hubVisibility: skill.visibility } : {}),
        },
      });
    }

    // 5. Custom / community MCP servers (excluding official merged browser MCPs)
    for (const server of input.mcpServers ?? []) {
      if (!server.id || ABSORBED_OFFICIAL_MCP_IDS.has(server.id)) continue;
      const platforms = normalizeMcpPlatforms(server.platforms);
      if (!includeUnsupported && !isPluginSupportedOnPlatform(platforms, platform)) {
        continue;
      }
      const unifiedId = `mcp:${server.id}`;
      const globalEnabled = enabledMcpSet.has(server.id);
      const overrideState = resolvePluginOverrideState(unifiedId, overrides);
      const effectiveEnabled = resolveEffectivePluginEnabled({
        pluginId: unifiedId,
        globalEnabled,
        overrides,
      });
      const envEntries = Object.entries(server.env ?? {});
      const missingEnv = envEntries.some(([, val]) => !val || val.trim().length === 0);
      const status: PluginStatus = !effectiveEnabled
        ? 'disabled'
        : missingEnv
          ? 'needs_config'
          : 'ready';

      views.push({
        id: unifiedId,
        name: server.name || server.id,
        description: server.description || server.name || server.id,
        category: server.isBuiltin ? 'community' : 'custom',
        origin: server.isBuiltin ? 'marketplace' : 'custom',
        ...(platforms ? { platforms } : {}),
        enabled: globalEnabled,
        effectiveEnabled,
        protected: false,
        projectOverrides: {
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          state: overrideState,
        },
        capabilities: {
          skills: [],
          commands: [],
          mcpServers: [server.id],
          cliTools: [],
          hooks: [],
        },
        status,
        ...(envEntries.length > 0
          ? {
              setup: {
                authKind: 'env_keys',
                envFields: envEntries.map(([key, val]) => ({
                  key,
                  label: key,
                  configured: Boolean(val && val.trim().length > 0),
                  secret: /key|token|secret|pass/i.test(key),
                })),
              },
            }
          : {}),
        developerMeta: {
          wrapperKind: 'mcp-service',
        },
      });
    }

    // 6. User CLI tools
    for (const tool of input.cliTools ?? []) {
      if (!tool.name) continue;
      if (!includeUnsupported && !isPluginSupportedOnPlatform(tool.platforms, platform)) {
        continue;
      }
      const unifiedId = `tool:${tool.name}`;
      const overrideState = resolvePluginOverrideState(unifiedId, overrides);
      const effectiveEnabled = resolveEffectivePluginEnabled({
        pluginId: unifiedId,
        globalEnabled: tool.enabled,
        overrides,
      });
      const status: PluginStatus = !effectiveEnabled
        ? 'disabled'
        : (tool.missingEnvKeys?.length ?? 0) > 0
          ? 'needs_config'
          : 'ready';

      views.push({
        id: unifiedId,
        name: tool.name,
        description: tool.description || tool.name,
        category: 'custom',
        origin: 'custom',
        ...(tool.platforms ? { platforms: [...tool.platforms] } : {}),
        enabled: tool.enabled,
        effectiveEnabled,
        protected: false,
        projectOverrides: {
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          state: overrideState,
        },
        capabilities: {
          skills: [],
          commands: [],
          mcpServers: [],
          cliTools: [tool.name],
          hooks: [],
        },
        status,
        developerMeta: {
          wrapperKind: 'cli-tool',
          installPath: tool.installPath,
        },
      });
    }

    return views;
  }
}

export const unifiedPluginRegistry = new UnifiedPluginRegistry();

/**
 * Loads live local state from ~/.agenteam and returns the unified plugin list
 * for the requested workspace/agent (if any).
 */
export function listLiveUnifiedPlugins(options?: {
  workspacePath?: string;
  agentId?: string;
  platform?: NodeJS.Platform;
  includeUnsupportedPlatforms?: boolean;
}): UnifiedPluginView[] {
  const agenteamDir = getAgenTeamUserDir();
  const adminConfig = loadAdminConfig();
  const disabledGlobalSkills = readDisabledGlobalSkills(agenteamDir);
  const disabledSet = new Set(disabledGlobalSkills);
  const disableModelInvocationOverrides = readSkillDisableModelInvocationOverrides(
    join(agenteamDir, 'skills'),
  );


  const globalSkills = scanSkillDirectory(
    join(agenteamDir, 'skills'),
    'global',
    disabledSet,
    hubMembership(agenteamDir),
    disableModelInvocationOverrides,
  );
  const projectSkills: RegistrySkillRecord[] = [];
  if (options?.workspacePath) {
    projectSkills.push(
      ...scanSkillDirectory(
        join(options.workspacePath, '.claude', 'skills'),
        'project',
        disabledSet,
      ),
      ...scanSkillDirectory(
        join(options.workspacePath, '.agents', 'skills'),
        'project',
        disabledSet,
      ),
    );
  }

  const agents = Array.isArray(adminConfig.agents) ? adminConfig.agents : [];
  const targetAgent = options?.agentId
    ? agents.find((a) => a.id === options.agentId)
    : undefined;
  let resolvedWorkspacePath = options?.workspacePath;
  if (!resolvedWorkspacePath && options?.agentId) {
    try {
      const matchedProject = loadProjects().find((p) => p.agentId === options.agentId);
      if (matchedProject?.path) resolvedWorkspacePath = matchedProject.path;
    } catch {
      // Best-effort project lookup
    }
  }
  if (resolvedWorkspacePath && !options?.workspacePath) {
    projectSkills.push(
      ...scanSkillDirectory(
        join(resolvedWorkspacePath, '.claude', 'skills'),
        'project',
        disabledSet,
      ),
      ...scanSkillDirectory(
        join(resolvedWorkspacePath, '.agents', 'skills'),
        'project',
        disabledSet,
      ),
    );
  }

  const mcpServers = Array.isArray(adminConfig.mcpServers) ? adminConfig.mcpServers : [];
  const enabledMcpServerIds = Array.isArray(adminConfig.mcpEnabledServers)
    ? adminConfig.mcpEnabledServers
    : [];

  let installedPlugins: InstalledPluginItem[] = [];
  try {
    installedPlugins = listInstalledPlugins();
  } catch {
    installedPlugins = [];
  }

  const rawMailAccounts = (adminConfig as Record<string, unknown>).mailAccounts;
  const hasEnabledMailAccount = Array.isArray(rawMailAccounts)
    && rawMailAccounts.some((acc) => acc && typeof acc === 'object' && (acc as { enabled?: boolean }).enabled !== false);

  return unifiedPluginRegistry.build({
    platform: options?.platform,
    includeUnsupportedPlatforms: options?.includeUnsupportedPlatforms,
    workspaceId: targetAgent?.id ?? options?.agentId,
    workspacePath: resolvedWorkspacePath,
    agentOverrides: targetAgent?.pluginOverrides,
    disabledGlobalSkills,
    enabledMcpServerIds,
    enabledOfficialToolIds: adminConfig.enabledOfficialToolIds,
    disabledOfficialPlugins: Array.isArray(adminConfig.disabledOfficialPlugins)
      ? adminConfig.disabledOfficialPlugins.filter((id): id is string => typeof id === 'string')
      : [],
    configuredOfficialFeatures: {
      mail: hasEnabledMailAccount,
    },
    installedPlugins,
    skills: [...globalSkills, ...projectSkills],
    mcpServers,
  });
}

export interface SkillInvocationModeMutationResult {
  success: boolean;
  pluginId: string;
  skillName: string;
  disableModelInvocation: boolean;
  error?: string;
}

/**
 * Persists a user-level `disableModelInvocation` override for a single-skill
 * plugin in `~/.agenteam/skills-config.json` without mutating source SKILL.md.
 */
export function mutateLiveSkillInvocationMode(req: {
  pluginId: string;
  disableModelInvocation: boolean;
}): SkillInvocationModeMutationResult {
  const pluginId = req.pluginId.trim();
  if (!pluginId.startsWith('skill:')) {
    return {
      success: false,
      pluginId,
      skillName: '',
      disableModelInvocation: req.disableModelInvocation,
      error: 'Only single-skill plugins (skill:<name>) support manual-only invocation overrides.',
    };
  }
  const skillName = pluginId.slice('skill:'.length).trim();
  if (!skillName) {
    return {
      success: false,
      pluginId,
      skillName: '',
      disableModelInvocation: req.disableModelInvocation,
      error: 'Skill name is required.',
    };
  }

  const agenteamDir = getAgenTeamUserDir();
  const skillsDir = join(agenteamDir, 'skills');
  // Require a matching installed global skill under `~/.agenteam/skills`.
  // Project-local skills are configured via their workspace SKILL.md and must
  // never fall back to writing a bare name into the global skills-config.json.
  let overrideKey: string | null = null;
  if (existsSync(skillsDir)) {
    if (existsSync(join(skillsDir, skillName, 'SKILL.md'))) {
      overrideKey = skillName;
    } else {
      try {
        for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
          const skillMd = join(skillsDir, entry.name, 'SKILL.md');
          if (!existsSync(skillMd)) continue;
          const meta = parseFrontmatterMetadata(skillMd);
          if ((meta.name || entry.name).trim() === skillName) {
            overrideKey = entry.name;
            break;
          }
        }
      } catch {
        overrideKey = null;
      }
    }
  }
  if (!overrideKey) {
    return {
      success: false,
      pluginId,
      skillName,
      disableModelInvocation: req.disableModelInvocation,
      error: `Global skill '${skillName}' not found under ~/.agenteam/skills.`,
    };
  }

  const configPath = join(agenteamDir, 'skills-config.json');
  let existing: Record<string, unknown> = {};
  try {
    if (existsSync(configPath)) {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    }
  } catch {
    existing = {};
  }

  const rawMap =
    existing.disableModelInvocation
    && typeof existing.disableModelInvocation === 'object'
    && !Array.isArray(existing.disableModelInvocation)
      ? { ...(existing.disableModelInvocation as Record<string, boolean>) }
      : {};
  rawMap[overrideKey] = req.disableModelInvocation;
  if (overrideKey !== skillName && skillName in rawMap) {
    delete rawMap[skillName];
  }
  existing.disableModelInvocation = rawMap;
  existing.generation = (typeof existing.generation === 'number' ? existing.generation : 0) + 1;
  mkdirSync(agenteamDir, { recursive: true });
  const tmpPath = join(agenteamDir, `.skills-config-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, configPath);
  } finally {
    if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
  }
  invalidateGlobalSkillInventoryCache(skillsDir);

  return {
    success: true,
    pluginId,
    skillName,
    disableModelInvocation: req.disableModelInvocation,
  };
}

/**
 * Applies a global or workspace-scoped enable/disable mutation for a unified
 * plugin or an AgenTeam optional sub-feature.
 */
export async function mutateLiveUnifiedPlugin(
  req: UnifiedPluginToggleRequest,
): Promise<UnifiedPluginMutationResult> {
  const scope = req.scope ?? 'global';
  const rawPluginId = req.pluginId.trim();
  // Backward compatibility: legacy callers targeting `agenteam.mail` route to the standalone official `mail` plugin.
  const isLegacyMailFeature = rawPluginId === AGENTEAM_SYSTEM_PLUGIN_ID && req.featureId === OFFICIAL_MAIL_PLUGIN_ID;
  const pluginId = isLegacyMailFeature ? OFFICIAL_MAIL_PLUGIN_ID : rawPluginId;
  const featureId = isLegacyMailFeature ? undefined : req.featureId;
  if (!pluginId) {
    return {
      success: false,
      error: 'pluginId is required',
      pluginId,
      scope,
      enabled: req.enabled,
    };
  }

  // Protect core AgenTeam system plugin and locked core sub-features.
  if (pluginId === AGENTEAM_SYSTEM_PLUGIN_ID) {
    if (!featureId) {
      if (!req.enabled) {
        return {
          success: false,
          error: 'AgenTeam core system plugin cannot be disabled',
          pluginId,
          scope,
          enabled: true,
        };
      }
      return { success: true, pluginId, scope, enabled: true };
    }
    const isLockedCore = AGENTEAM_CORE_FEATURE_SPECS.some((spec) => spec.id === featureId);
    if (isLockedCore && !req.enabled) {
      return {
        success: false,
        error: `AgenTeam 核心子模块 '${featureId}' 受保护，不可禁用 (AgenTeam core feature '${featureId}' is protected and cannot be disabled)`,
        pluginId,
        featureId,
        scope,
        enabled: true,
      };
    }
    const optionalSpec = AGENTEAM_OPTIONAL_FEATURE_SPECS.find((spec) => spec.id === featureId);
    if (!isLockedCore && !optionalSpec) {
      const validIds = AGENTEAM_OPTIONAL_FEATURE_SPECS.map((spec) => spec.id).join(', ');
      return {
        success: false,
        error: `未知的 AgenTeam 子模块 '${featureId}'。可选子模块：${validIds}`,
        pluginId,
        featureId,
        scope,
        enabled: req.enabled,
      };
    }
    if (isLockedCore && req.enabled) {
      return {
        success: true,
        pluginId,
        featureId,
        scope,
        enabled: true,
      };
    }
  }

  // Workspace/agent-level override (Global SSOT + Project Override)
  if (scope === 'project') {
    if (!req.agentId) {
      return {
        success: false,
        error: 'agentId is required for project-scoped plugin overrides',
        pluginId,
        featureId,
        scope,
        enabled: req.enabled,
      };
    }
    let found = false;
    await atomicModifyConfig((cfg) => {
      const agents = Array.isArray(cfg.agents) ? [...cfg.agents] : [];
      const idx = agents.findIndex((a) => a.id === req.agentId);
      if (idx === -1) return cfg;
      found = true;
      const agent = { ...agents[idx] };
      const current = normalizeAgentPluginOverrides(agent.pluginOverrides);
      const nextEnabled = new Set(current.enabled ?? []);
      const nextDisabled = new Set(current.disabled ?? []);
      const nextFeatures = { ...(current.features ?? {}) };

      if (featureId) {
        nextFeatures[`${pluginId}.${featureId}`] = req.enabled;
      } else if (req.enabled) {
        nextEnabled.add(pluginId);
        nextDisabled.delete(pluginId);
        if (pluginId === OFFICIAL_MAIL_PLUGIN_ID) {
          delete nextFeatures.mail;
          delete nextFeatures[`${AGENTEAM_SYSTEM_PLUGIN_ID}.mail`];
        }
      } else {
        nextDisabled.add(pluginId);
        nextEnabled.delete(pluginId);
        if (pluginId === OFFICIAL_MAIL_PLUGIN_ID) {
          delete nextFeatures.mail;
          delete nextFeatures[`${AGENTEAM_SYSTEM_PLUGIN_ID}.mail`];
        }
      }

      agent.pluginOverrides = normalizeAgentPluginOverrides({
        enabled: [...nextEnabled],
        disabled: [...nextDisabled],
        features: nextFeatures,
      });
      // Keep backing workspace arrays in sync so all readers (sessions, CLI
      // gates, external runtimes, and UI panels) observe the project-scoped
      // toggle immediately without waiting for a new session.
      const officialToolId = officialToolIdForUnifiedPlugin(pluginId, featureId);
      if (officialToolId) {
        const synced = new Set(normalizeOfficialToolIds(agent.enabledOfficialToolIds));
        if (req.enabled) synced.add(officialToolId);
        else synced.delete(officialToolId);
        agent.enabledOfficialToolIds = [...synced];
      }
      if (!featureId) {
        const officialSpec = OFFICIAL_PLUGIN_SPECS.find((spec) => spec.id === pluginId);
        if (officialSpec && officialSpec.mcpServerIds.length > 0) {
          const nextMcp = new Set(agent.mcpEnabledServers ?? []);
          if (req.enabled) {
            nextMcp.add(officialSpec.mcpServerIds[0]);
          } else {
            for (const mcpId of officialSpec.mcpServerIds) nextMcp.delete(mcpId);
          }
          agent.mcpEnabledServers = [...nextMcp];
        }
        if (pluginId.startsWith('mcp:')) {
          const mcpId = pluginId.slice('mcp:'.length).trim();
          if (mcpId) {
            const nextMcp = new Set(agent.mcpEnabledServers ?? []);
            if (req.enabled) nextMcp.add(mcpId);
            else nextMcp.delete(mcpId);
            agent.mcpEnabledServers = [...nextMcp];
          }
        } else if (pluginId.startsWith('plugin:')) {
          const rawId = pluginId.slice('plugin:'.length).trim();
          if (rawId) {
            const nextPlugins = new Set(agent.enabledPluginIds ?? []);
            if (req.enabled) nextPlugins.add(rawId);
            else nextPlugins.delete(rawId);
            agent.enabledPluginIds = [...nextPlugins];
          }
        }
      }
      agents[idx] = agent;
      return { ...cfg, agents };
    });

    if (!found) {
      return {
        success: false,
        error: `Agent not found: ${req.agentId}`,
        pluginId,
        featureId,
        scope,
        enabled: req.enabled,
      };
    }

    return {
      success: true,
      pluginId,
      ...(featureId ? { featureId } : {}),
      scope,
      enabled: req.enabled,
    };
  }

  // Global toggle for AgenTeam optional sub-features
  if (pluginId === AGENTEAM_SYSTEM_PLUGIN_ID && featureId) {
    const optionalSpec = AGENTEAM_OPTIONAL_FEATURE_SPECS.find((spec) => spec.id === featureId);
    if (optionalSpec) {
      if (optionalSpec.officialToolId && isOfficialToolId(optionalSpec.officialToolId)) {
        const officialId = optionalSpec.officialToolId;
        await atomicModifyConfig((cfg) => {
          const current = new Set(normalizeOfficialToolIds(cfg.enabledOfficialToolIds));
          if (req.enabled) current.add(officialId);
          else current.delete(officialId);
          return { ...cfg, enabledOfficialToolIds: [...current] };
        });
      }
      if (optionalSpec.skills.length > 0) {
        const agenteamDir = getAgenTeamUserDir();
        const disabled = new Set(readDisabledGlobalSkills(agenteamDir));
        for (const skillName of optionalSpec.skills) {
          if (req.enabled) disabled.delete(skillName);
          else disabled.add(skillName);
        }
        writeDisabledGlobalSkills(agenteamDir, [...disabled]);
      }
      return {
        success: true,
        pluginId,
        featureId,
        scope,
        enabled: req.enabled,
      };
    }
  }

  // Global toggle
  const officialSpec = OFFICIAL_PLUGIN_SPECS.find((s) => s.id === pluginId);
  if (officialSpec) {
    if (officialSpec.officialToolId && isOfficialToolId(officialSpec.officialToolId)) {
      const officialId = officialSpec.officialToolId;
      await atomicModifyConfig((cfg) => {
        const current = new Set(normalizeOfficialToolIds(cfg.enabledOfficialToolIds));
        if (req.enabled) current.add(officialId);
        else current.delete(officialId);
        return { ...cfg, enabledOfficialToolIds: [...current] };
      });
      if (officialSpec.skills.length > 0) {
        const agenteamDir = getAgenTeamUserDir();
        const disabled = new Set(readDisabledGlobalSkills(agenteamDir));
        for (const skillName of officialSpec.skills) {
          if (req.enabled) disabled.delete(skillName);
          else disabled.add(skillName);
        }
        writeDisabledGlobalSkills(agenteamDir, [...disabled]);
      }
      return { success: true, pluginId, scope, enabled: req.enabled };
    }
    if (officialSpec.mcpServerIds.length > 0) {
      await atomicModifyConfig((cfg) => {
        const enabledMcp = new Set(cfg.mcpEnabledServers ?? []);
        if (req.enabled) {
          const alreadyHasMember = officialSpec.mcpServerIds.some((id) => enabledMcp.has(id));
          if (!alreadyHasMember) {
            enabledMcp.add(officialSpec.mcpServerIds[0]);
          }
        } else {
          for (const mcpId of officialSpec.mcpServerIds) enabledMcp.delete(mcpId);
        }
        return { ...cfg, mcpEnabledServers: [...enabledMcp] };
      });
      if (officialSpec.skills.length > 0) {
        const agenteamDir = getAgenTeamUserDir();
        const disabled = new Set(readDisabledGlobalSkills(agenteamDir));
        for (const skillName of officialSpec.skills) {
          if (req.enabled) disabled.delete(skillName);
          else disabled.add(skillName);
        }
        writeDisabledGlobalSkills(agenteamDir, [...disabled]);
      }
      return { success: true, pluginId, scope, enabled: req.enabled };
    }
    if (officialSpec.skills.length > 0) {
      const agenteamDir = getAgenTeamUserDir();
      const disabled = new Set(readDisabledGlobalSkills(agenteamDir));
      for (const skillName of officialSpec.skills) {
        if (req.enabled) disabled.delete(skillName);
        else disabled.add(skillName);
      }
      writeDisabledGlobalSkills(agenteamDir, [...disabled]);
      return { success: true, pluginId, scope, enabled: req.enabled };
    }
    // Official plugins without a backing tool / MCP / skill switch (e.g. the
    // Plaud connector) persist their global switch in config.json.
    await atomicModifyConfig((cfg) => {
      const next = new Set(
        Array.isArray(cfg.disabledOfficialPlugins)
          ? cfg.disabledOfficialPlugins.filter((id): id is string => typeof id === 'string')
          : [],
      );
      if (req.enabled) next.delete(pluginId);
      else next.add(pluginId);
      return { ...cfg, disabledOfficialPlugins: [...next] };
    });
    return { success: true, pluginId, scope, enabled: req.enabled };
  }

  if (pluginId.startsWith('plugin:')) {
    const rawId = pluginId.slice('plugin:'.length);
    await togglePlugin(rawId, req.enabled);
    return { success: true, pluginId, scope, enabled: req.enabled };
  }

  if (pluginId.startsWith('skill:')) {
    const skillName = pluginId.slice('skill:'.length);
    const agenteamDir = getAgenTeamUserDir();
    const disabled = new Set(readDisabledGlobalSkills(agenteamDir));
    if (req.enabled) disabled.delete(skillName);
    else disabled.add(skillName);
    writeDisabledGlobalSkills(agenteamDir, [...disabled]);
    return { success: true, pluginId, scope, enabled: req.enabled };
  }

  if (pluginId.startsWith('mcp:')) {
    const mcpId = pluginId.slice('mcp:'.length);
    await atomicModifyConfig((cfg) => {
      const enabledMcp = new Set(cfg.mcpEnabledServers ?? []);
      if (req.enabled) enabledMcp.add(mcpId);
      else enabledMcp.delete(mcpId);
      return { ...cfg, mcpEnabledServers: [...enabledMcp] };
    });
    return { success: true, pluginId, scope, enabled: req.enabled };
  }

  return {
    success: true,
    pluginId,
    ...(req.featureId ? { featureId: req.featureId } : {}),
    scope,
    enabled: req.enabled,
  };
}

export interface UnifiedPluginDoctorIssue {
  severity: 'error' | 'warning';
  code: string;
  pluginId?: string;
  message: string;
  suggestion?: string;
}

export interface RuntimeProjectionDirectoryHealth {
  key: string;
  path: string;
  exists: boolean;
  hasClaudeBundle: boolean;
  hasSkillsDir: boolean;
  hasCommandsDir: boolean;
  hasMcpConfig: boolean;
  skillCount: number;
}

export interface UnifiedPluginDoctorReport {
  healthy: boolean;
  platform: NodeJS.Platform;
  checkedAt: string;
  summary: {
    total: number;
    enabled: number;
    ready: number;
    needsConfig: number;
    error: number;
    disabled: number;
  };
  projections: {
    rootDir: string;
    rootExists: boolean;
    entries: RuntimeProjectionDirectoryHealth[];
    legacyWorkspaceSymlinkCount: number;
  };
  runtimes: Array<{
    runtime: 'claude-sdk' | 'agy-acp' | 'codex' | 'claude-code';
    projectionMechanism: string;
    ready: boolean;
  }>;
  issues: UnifiedPluginDoctorIssue[];
}

function inspectProjectionEntry(key: string, dirPath: string): RuntimeProjectionDirectoryHealth {
  const exists = existsSync(dirPath);
  const claudeBundleDir = join(dirPath, 'claude-bundle');
  const skillsDir = join(dirPath, 'skills');
  const commandsDir = join(dirPath, 'commands');
  const mcpConfigPath = join(dirPath, 'mcp.json');
  let skillCount = 0;
  if (exists && existsSync(skillsDir)) {
    try {
      skillCount = readdirSync(skillsDir, { withFileTypes: true }).filter(
        (e) => !e.name.startsWith('.') && (e.isDirectory() || e.isSymbolicLink()),
      ).length;
    } catch {
      skillCount = 0;
    }
  }
  return {
    key,
    path: dirPath,
    exists,
    hasClaudeBundle: exists && existsSync(claudeBundleDir),
    hasSkillsDir: exists && existsSync(skillsDir),
    hasCommandsDir: exists && existsSync(commandsDir),
    hasMcpConfig: exists && existsSync(mcpConfigPath),
    skillCount,
  };
}

/**
 * Read-only health check for unified plugins and private 4-runtime projections.
 */
export function diagnoseLiveUnifiedPlugins(options?: {
  agentId?: string;
  workspacePath?: string;
  platform?: NodeJS.Platform;
}): UnifiedPluginDoctorReport {
  const platform = options?.platform ?? process.platform;
  const agenteamDir = getAgenTeamUserDir();
  const plugins = listLiveUnifiedPlugins({
    agentId: options?.agentId,
    workspacePath: options?.workspacePath,
    platform,
  });

  const issues: UnifiedPluginDoctorIssue[] = [];
  let enabled = 0;
  let ready = 0;
  let needsConfig = 0;
  let errorCount = 0;
  let disabled = 0;

  for (const plugin of plugins) {
    if (plugin.effectiveEnabled) enabled += 1;
    if (plugin.status === 'ready') ready += 1;
    else if (plugin.status === 'needs_config') {
      needsConfig += 1;
      const missingKeys = (plugin.setup?.envFields ?? [])
        .filter((f) => !f.configured)
        .map((f) => f.key);
      issues.push({
        severity: 'warning',
        code: 'PLUGIN_NEEDS_CONFIG',
        pluginId: plugin.id,
        message: missingKeys.length > 0
          ? `插件 '${plugin.id}' 缺少必需环境变量：${missingKeys.join(', ')}`
          : `插件 '${plugin.id}' 已启用但尚未完成配置`,
        suggestion: `运行 agenteam plugin show ${plugin.id} 查看所需配置项。`,
      });
    } else if (plugin.status === 'error') {
      errorCount += 1;
      issues.push({
        severity: 'error',
        code: 'PLUGIN_ERROR',
        pluginId: plugin.id,
        message: `插件 '${plugin.id}' 状态异常`,
        suggestion: `运行 agenteam plugin show ${plugin.id} 检查安装目录与配置。`,
      });
    } else {
      disabled += 1;
    }

    if (plugin.id === AGENTEAM_SYSTEM_PLUGIN_ID) {
      for (const feat of plugin.features ?? []) {
        if (feat.enabled && feat.status === 'needs_config') {
          issues.push({
            severity: 'warning',
            code: 'FEATURE_NEEDS_CONFIG',
            pluginId: `${plugin.id}.${feat.id}`,
            message: `AgenTeam 子模块 '${feat.name}' (${feat.id}) 已开启但未完成配置`,
            suggestion: `运行 agenteam plugin show agenteam 查看子模块配置状态。`,
          });
        }
      }
    }
  }

  const rootDir = join(agenteamDir, 'run', 'runtime-projections');
  const rootExists = existsSync(rootDir);
  const entries: RuntimeProjectionDirectoryHealth[] = [];
  let workspaceToInspect = options?.workspacePath?.trim() || undefined;

  if (options?.agentId || options?.workspacePath) {
    if (!workspaceToInspect && options?.agentId) {
      try {
        workspaceToInspect = loadProjects().find((p) => p.agentId === options.agentId)?.path;
      } catch {
        workspaceToInspect = undefined;
      }
    }
    // Agent selection must resolve to the workspace-keyed projection the app
    // actually writes (ws-<hash>). Retain the legacy agent-keyed projection as
    // a fallback for existing deployments/tests that still carry it.
    const candidateKeys: string[] = [];
    if (workspaceToInspect) {
      candidateKeys.push(deriveWorkspaceProjectionKey(workspaceToInspect));
      if (options.agentId) {
        const legacyKey = deriveWorkspaceProjectionKey(workspaceToInspect, options.agentId);
        if (!candidateKeys.includes(legacyKey)) candidateKeys.push(legacyKey);
      }
    } else if (options.agentId) {
      candidateKeys.push(deriveWorkspaceProjectionKey('', options.agentId));
    }
    let selected: RuntimeProjectionDirectoryHealth | undefined;
    for (const key of candidateKeys) {
      const entry = inspectProjectionEntry(key, getPrivateRuntimeProjectionDir(key, agenteamDir));
      if (entry.exists) {
        selected = entry;
        break;
      }
      selected ??= entry;
    }
    if (selected) {
      entries.push(selected);
      if (!selected.exists) {
        issues.push({
          severity: 'error',
          code: 'PROJECTION_MISSING',
          message: `Selected runtime projection '${selected.key}' was not found at ${selected.path}`,
          suggestion: options.agentId
            ? `Start a session for Agent '${options.agentId}' to build its projection, or verify its workspace path.`
            : 'Verify --workspace points to the intended workspace, then start a session to build its projection.',
        });
      }
    }
  } else if (rootExists) {
    try {
      for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        entries.push(inspectProjectionEntry(entry.name, join(rootDir, entry.name)));
      }
    } catch {
      // Ignore transient FS read error
    }
  }

  let legacyWorkspaceSymlinkCount = 0;
  if (workspaceToInspect) {
    const managedSkillsRoot = join(agenteamDir, 'skills');
    const wsSkillsDir = join(workspaceToInspect, '.claude', 'skills');
    if (existsSync(wsSkillsDir)) {
      try {
        for (const entry of readdirSync(wsSkillsDir, { withFileTypes: true })) {
          if (isManagedSymlink(join(wsSkillsDir, entry.name), managedSkillsRoot)) {
            legacyWorkspaceSymlinkCount += 1;
          }
        }
      } catch {
        // Ignore read error
      }
    }
    if (legacyWorkspaceSymlinkCount > 0) {
      issues.push({
        severity: 'warning',
        code: 'LEGACY_WORKSPACE_SYMLINKS',
        message: `工作区 .claude/skills 仍存在 ${legacyWorkspaceSymlinkCount} 个旧版托管软链`,
        suggestion: '下次会话启动或执行配置同步时将自动迁移至私有投影目录并清理。',
      });
    }
  }

  const hasValidProjection = entries.some((e) => e.exists && e.hasSkillsDir);
  const runtimes: UnifiedPluginDoctorReport['runtimes'] = [
    {
      runtime: 'claude-sdk',
      projectionMechanism: 'SDK local plugin bundle (claude-bundle) + in-process/stdio/HTTP MCP',
      ready: !rootExists || entries.length === 0 || entries.some((e) => e.hasClaudeBundle || e.hasSkillsDir),
    },
    {
      runtime: 'agy-acp',
      projectionMechanism: 'LoopbackHttpMcpGateway + <agenteam-skills> prompt index + --add-dir',
      ready: existsSync(join(agenteamDir, 'skills')),
    },
    {
      runtime: 'codex',
      projectionMechanism: 'skills/extraRoots/set (private projection skills/) + -c mcp_servers.*',
      ready: !rootExists || entries.length === 0 || hasValidProjection,
    },
    {
      runtime: 'claude-code',
      projectionMechanism: '--plugin-dir <projection>/claude-bundle + --mcp-config <projection>/mcp.json',
      ready: !rootExists || entries.length === 0 || entries.some((e) => e.hasClaudeBundle),
    },
  ];

  const healthy = errorCount === 0 && !issues.some((i) => i.severity === 'error');
  return {
    healthy,
    platform,
    checkedAt: new Date().toISOString(),
    summary: {
      total: plugins.length,
      enabled,
      ready,
      needsConfig,
      error: errorCount,
      disabled,
    },
    projections: {
      rootDir,
      rootExists,
      entries,
      legacyWorkspaceSymlinkCount,
    },
    runtimes,
    issues,
  };
}
