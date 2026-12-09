import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  IMAGE_UNDERSTANDING_TOOL_ID,
  MAIL_TOOL_ID,
  SPEECH_RECOGNITION_TOOL_ID,
} from '../../shared/official-tools';
import type { SessionMetadata } from '../types/session';
import {
  getDefaultEnabledOfficialToolIdsForWorkspace,
  getEffectiveOfficialToolIdsForSession,
  loadConfig,
  resolveWorkspaceConfig,
} from '../utils/admin-config';
import { getEffectivePluginIdsForSession } from './store';
import { mutateLiveUnifiedPlugin } from './unified-registry';
import { resolveEffectiveProjectCapabilities } from '../project-capabilities';
import { createGlobalSkillInventorySnapshot } from '../global-skill-inventory';
import {
  extractAgentPluginOverrideDeltas,
  mergeWorkspaceAndSessionPluginIds,
} from './effective-plugin-inheritance';

describe('all-plugins dynamic inheritance for existing snapshotted sessions', () => {
  let scratch: string;
  let workspaceDir: string;
  let configDir: string;
  const envKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  let previousHome: string | undefined;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'agenteam-plugin-inherit-'));
    workspaceDir = join(scratch, 'team-workspace');
    configDir = join(scratch, '.agenteam');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    previousHome = process.env[envKey];
    process.env[envKey] = scratch;
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env[envKey];
    else process.env[envKey] = previousHome;
    rmSync(scratch, { recursive: true, force: true });
  });

  it('inherits newly enabled official tools, MCP servers, and plugins into an existing snapshotted session', async () => {
    writeFileSync(
      join(configDir, 'projects.json'),
      JSON.stringify([
        {
          id: 'proj-1',
          name: 'Team Workspace',
          path: workspaceDir,
          agentId: 'agent-1',
        },
      ]),
      'utf8',
    );
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({
        agents: [
          {
            id: 'agent-1',
            name: 'Main Agent',
            workspacePath: workspaceDir,
            enabled: true,
            channels: [],
            enabledOfficialToolIds: [],
            mcpEnabledServers: [],
            enabledPluginIds: [],
          },
        ],
        enabledOfficialToolIds: [MAIL_TOOL_ID, SPEECH_RECOGNITION_TOOL_ID],
        officialToolSettings: {
          mail: { accounts: [{ id: 'acc-1', enabled: true }] },
        },
        mcpServers: [
          { id: 'feishu-mcp', name: 'Feishu', type: 'stdio', command: 'node', isBuiltin: false },
        ],
        mcpEnabledServers: ['feishu-mcp'],
        plugins: [
          { id: 'org-plugin-1', name: 'Org Plugin', installPath: join(scratch, 'p1') },
        ],
        enabledPlugins: { 'org-plugin-1': true },
      }),
      'utf8',
    );

    // Pre-existing session born with empty frozen snapshot arrays
    const oldSessionMeta: SessionMetadata = {
      id: 'existing-main-session',
      agentDir: workspaceDir,
      title: 'Main Chat',
      createdAt: '2026-12-01T00:00:00.000Z',
      lastActiveAt: '2026-12-01T00:00:00.000Z',
      configSnapshotAt: '2026-12-01T00:00:00.000Z',
      enabledOfficialToolIds: [],
      mcpEnabledServers: [],
      enabledPluginIds: [],
    };

    // Enable mail, speech feature, MCP, and org plugin for this team via unified Plugin Center
    const mailRes = await mutateLiveUnifiedPlugin({
      pluginId: 'mail',
      enabled: true,
      scope: 'project',
      agentId: 'agent-1',
    });
    expect(mailRes.success).toBe(true);

    const speechRes = await mutateLiveUnifiedPlugin({
      pluginId: 'agenteam',
      featureId: 'speech',
      enabled: true,
      scope: 'project',
      agentId: 'agent-1',
    });
    expect(speechRes.success).toBe(true);

    const mcpRes = await mutateLiveUnifiedPlugin({
      pluginId: 'mcp:feishu-mcp',
      enabled: true,
      scope: 'project',
      agentId: 'agent-1',
    });
    expect(mcpRes.success).toBe(true);

    const pluginRes = await mutateLiveUnifiedPlugin({
      pluginId: 'plugin:org-plugin-1',
      enabled: true,
      scope: 'project',
      agentId: 'agent-1',
    });
    expect(pluginRes.success).toBe(true);

    // Backing arrays are synchronized immediately
    const cfg = loadConfig();
    expect(cfg.agents?.[0]?.enabledOfficialToolIds).toEqual(
      expect.arrayContaining([MAIL_TOOL_ID, SPEECH_RECOGNITION_TOOL_ID]),
    );
    expect(cfg.agents?.[0]?.mcpEnabledServers).toContain('feishu-mcp');
    expect(cfg.agents?.[0]?.enabledPluginIds).toContain('org-plugin-1');

    // Existing snapshotted session dynamically inherits ALL newly enabled plugins
    expect(getEffectiveOfficialToolIdsForSession(workspaceDir, oldSessionMeta)).toEqual(
      expect.arrayContaining([MAIL_TOOL_ID, SPEECH_RECOGNITION_TOOL_ID]),
    );
    const resolved = resolveWorkspaceConfig(workspaceDir, oldSessionMeta, { includeMcp: true });
    expect(resolved.enabledOfficialToolIds).toEqual(
      expect.arrayContaining([MAIL_TOOL_ID, SPEECH_RECOGNITION_TOOL_ID]),
    );
    expect(resolved.mcpServers.map((s) => s.id)).toEqual(['feishu-mcp']);
    expect(getEffectivePluginIdsForSession(workspaceDir, oldSessionMeta.enabledPluginIds)).toContain(
      'org-plugin-1',
    );

    // Disabling mail at the team level immediately revokes it from existing sessions too
    await mutateLiveUnifiedPlugin({
      pluginId: 'mail',
      enabled: false,
      scope: 'project',
      agentId: 'agent-1',
    });
    const sessionWithOldMail: SessionMetadata = {
      ...oldSessionMeta,
      enabledOfficialToolIds: [MAIL_TOOL_ID],
    };
    expect(getEffectiveOfficialToolIdsForSession(workspaceDir, sessionWithOldMail)).not.toContain(
      MAIL_TOOL_ID,
    );
    expect(getDefaultEnabledOfficialToolIdsForWorkspace(workspaceDir)).not.toContain(MAIL_TOOL_ID);
  });

  it('honors team-level pluginOverrides for Skills and bumps capability revision for turn-boundary hot reload', async () => {
    const skillDir = join(configDir, 'skills', 'org-eent-pbs');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: org-eent-pbs\ndescription: Org PBS Skill\n---\n# PBS\n',
      'utf8',
    );
    writeFileSync(
      join(configDir, 'projects.json'),
      JSON.stringify([
        { id: 'proj-1', name: 'Team', path: workspaceDir, agentId: 'agent-1' },
      ]),
      'utf8',
    );
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({
        agents: [
          {
            id: 'agent-1',
            name: 'Main Agent',
            workspacePath: workspaceDir,
            enabled: true,
            channels: [],
          },
        ],
      }),
      'utf8',
    );

    const before = resolveEffectiveProjectCapabilities(workspaceDir, {
      globalSkillInventory: createGlobalSkillInventorySnapshot(),
    });
    expect(before.enabledSkills.map((s) => s.canonicalName)).toContain('org-eent-pbs');

    // Disable skill at team level via Plugin Center
    await mutateLiveUnifiedPlugin({
      pluginId: 'skill:org-eent-pbs',
      enabled: false,
      scope: 'project',
      agentId: 'agent-1',
    });
    const afterDisable = resolveEffectiveProjectCapabilities(workspaceDir, {
      globalSkillInventory: createGlobalSkillInventorySnapshot(),
    });
    expect(afterDisable.enabledSkills.map((s) => s.canonicalName)).not.toContain('org-eent-pbs');
    expect(afterDisable.revision).not.toBe(before.revision);

    // Re-enable skill at team level -> revision updates again for next-turn hot reload
    await mutateLiveUnifiedPlugin({
      pluginId: 'skill:org-eent-pbs',
      enabled: true,
      scope: 'project',
      agentId: 'agent-1',
    });
    const afterEnable = resolveEffectiveProjectCapabilities(workspaceDir, {
      globalSkillInventory: createGlobalSkillInventorySnapshot(),
    });
    expect(afterEnable.enabledSkills.map((s) => s.canonicalName)).toContain('org-eent-pbs');
    expect(afterEnable.revision).not.toBe(afterDisable.revision);
  });

  it('extracts plugin override deltas and merges workspace + session selections cleanly', () => {
    const deltas = extractAgentPluginOverrideDeltas({
      enabled: ['mail', 'mcp:tavily', 'plugin:acme-ext', 'skill:org-pbs'],
      disabled: ['mcp:legacy', 'plugin:old-ext'],
      features: { 'agenteam.vision': true, 'agenteam.speech': false },
    });
    expect(deltas.officialTools.enabled).toEqual(
      expect.arrayContaining([MAIL_TOOL_ID, IMAGE_UNDERSTANDING_TOOL_ID]),
    );
    expect(deltas.officialTools.disabled).toContain(SPEECH_RECOGNITION_TOOL_ID);
    expect(deltas.mcpServers.enabled).toContain('tavily');
    expect(deltas.mcpServers.disabled).toContain('legacy');
    expect(deltas.plugins.enabled).toContain('acme-ext');
    expect(deltas.plugins.disabled).toContain('old-ext');
    expect(deltas.skills.enabled).toContain('org-pbs');

    expect(
      mergeWorkspaceAndSessionPluginIds({
        workspaceIds: ['a', 'b'],
        sessionIds: ['c', 'blocked'],
        workspaceDisabledIds: ['blocked'],
      }),
    ).toEqual(['a', 'b', 'c']);
  });

  it('lets a Session-only override disable a workspace-inherited plugin and tool', () => {
    writeFileSync(
      join(configDir, 'projects.json'),
      JSON.stringify([
        { id: 'proj-1', name: 'Team Workspace', path: workspaceDir, agentId: 'agent-1' },
      ]),
      'utf8',
    );
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({
        agents: [
          {
            id: 'agent-1',
            name: 'Main Agent',
            workspacePath: workspaceDir,
            enabled: true,
            channels: [],
            enabledPluginIds: ['keep', 'drop'],
            enabledOfficialToolIds: [MAIL_TOOL_ID],
          },
        ],
        enabledOfficialToolIds: [MAIL_TOOL_ID],
        officialToolSettings: { mail: { accounts: [{ id: 'acc-1', enabled: true }] } },
      }),
      'utf8',
    );

    expect(
      getEffectivePluginIdsForSession(workspaceDir, [], null, {
        disabled: ['plugin:drop'],
      }),
    ).toEqual(['keep']);
    expect(
      getEffectivePluginIdsForSession(workspaceDir, [], null, {
        enabled: ['plugin:new'],
      }),
    ).toEqual(expect.arrayContaining(['keep', 'drop', 'new']));

    const session = {
      id: 'session-1',
      agentDir: workspaceDir,
      title: 'Session',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastActiveAt: '2026-01-01T00:00:00.000Z',
      configSnapshotAt: '2026-01-01T00:00:00.000Z',
      enabledOfficialToolIds: [MAIL_TOOL_ID],
      pluginOverrides: { disabled: ['mail'] },
    } as SessionMetadata;
    expect(getEffectiveOfficialToolIdsForSession(workspaceDir, session)).not.toContain(
      MAIL_TOOL_ID,
    );
  });
});
