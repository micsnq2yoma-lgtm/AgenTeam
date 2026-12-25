import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isOpenClawImDriverSpec, IM_DRIVER_MIGRATION_HINT } from '../../shared/imDriverSniffer';
import { AGENTEAM_SYSTEM_PLUGIN_ID, OFFICIAL_BROWSER_PLUGIN_ID } from '../../shared/unifiedPlugin';
import { classifySidecarRequest } from '../sidecar-composition';
import { deriveWorkspaceProjectionKey } from '../utils/project-user-config-sync';

const mgmtMock = vi.hoisted(() => ({
  managementApi: vi.fn(),
}));

vi.mock('../utils/management-api-client', () => ({
  ADMIN_LOOPBACK_TIMEOUT_MS: 10_000,
  managementApi: mgmtMock.managementApi,
}));

import {
  handleHelp,
  handleImDriverInstall,
  handleImDriverList,
  handleImDriverRemove,
  handleImDriverUpdate,
  handleUnifiedPluginAdd,
  handleUnifiedPluginDoctor,
  handleUnifiedPluginList,
  handleUnifiedPluginRemove,
  handleUnifiedPluginShow,
  handleUnifiedPluginToggle,
} from '../admin-api';

describe('ISS-003 PR-4: unified plugin CLI server handlers & IM driver sniffer', () => {
  const tempDirs: string[] = [];
  let homeDir: string;
  let agenteamDir: string;
  let workspaceDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    const root = join(tmpdir(), `agenteam-pr4-cli-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    homeDir = join(root, 'home');
    agenteamDir = join(homeDir, '.agenteam');
    workspaceDir = join(root, 'workspace-alpha');
    mkdirSync(join(agenteamDir, 'skills', 'custom-global'), { recursive: true });
    mkdirSync(join(workspaceDir, '.claude', 'skills', 'repo-local-skill'), { recursive: true });
    tempDirs.push(root);

    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('USERPROFILE', homeDir);

    writeFileSync(
      join(agenteamDir, 'skills', 'custom-global', 'SKILL.md'),
      '---\nname: custom-global\ndescription: Global custom skill\n---\n# Global\n',
      'utf8',
    );
    writeFileSync(
      join(workspaceDir, '.claude', 'skills', 'repo-local-skill', 'SKILL.md'),
      '---\nname: repo-local-skill\ndescription: Project local skill\n---\n# Local\n',
      'utf8',
    );
    writeFileSync(
      join(agenteamDir, 'config.json'),
      JSON.stringify({
        agents: [{ id: 'agent-alpha', name: 'Alpha', enabled: true, channels: [] }],
        mcpServers: [
          {
            id: 'custom-api',
            name: 'Custom API MCP',
            type: 'stdio',
            command: 'node',
            args: ['server.js'],
            env: { SECRET_API_KEY: '' },
          },
        ],
        mcpEnabledServers: ['custom-api'],
      }),
      'utf8',
    );
    writeFileSync(
      join(agenteamDir, 'projects.json'),
      JSON.stringify([
        { id: 'proj-alpha', agentId: 'agent-alpha', name: 'Alpha', path: workspaceDir },
      ]),
      'utf8',
    );

    mgmtMock.managementApi.mockResolvedValue({ ok: true, plugins: [] });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sniffs OpenClaw IM channel driver specs accurately without false positives', () => {
    expect(isOpenClawImDriverSpec('@openclaw/feishu')).toBe(true);
    expect(isOpenClawImDriverSpec('@openclaw/feishu@1.2.3')).toBe(true);
    expect(isOpenClawImDriverSpec('openclaw-weixin')).toBe(true);
    expect(isOpenClawImDriverSpec('@tencent-weixin/openclaw-weixin@latest')).toBe(true);
    expect(isOpenClawImDriverSpec('qqbot')).toBe(true);
    expect(isOpenClawImDriverSpec('@sliverp/qqbot')).toBe(true);

    // Non-driver sources must NOT trigger IM driver routing
    expect(isOpenClawImDriverSpec('vercel-labs/skills')).toBe(false);
    expect(isOpenClawImDriverSpec('https://github.com/openclaw/demo')).toBe(false);
    expect(isOpenClawImDriverSpec('./openclaw-local-skill')).toBe(false);
    expect(isOpenClawImDriverSpec('file:///tmp/openclaw-skill')).toBe(false);
    expect(isOpenClawImDriverSpec('skill:openclaw-helper')).toBe(false);
    expect(isOpenClawImDriverSpec('mcp:custom-api')).toBe(false);
    expect(isOpenClawImDriverSpec('agenteam')).toBe(false);
    expect(isOpenClawImDriverSpec('autoclip')).toBe(false);
  });

  it('lists unified plugins with scope filtering and resolves detail with AgenTeam sub-features', async () => {
    const allRes = await handleUnifiedPluginList({ agentId: 'agent-alpha', scope: 'all' });
    expect(allRes.success).toBe(true);
    const list = allRes.data as Array<{ id: string; origin: string; protected: boolean }>;
    expect(list[0]).toMatchObject({ id: AGENTEAM_SYSTEM_PLUGIN_ID, protected: true });
    expect(list.some((p) => p.id === OFFICIAL_BROWSER_PLUGIN_ID)).toBe(true);
    expect(list.some((p) => p.id === 'skill:custom-global')).toBe(true);
    expect(list.some((p) => p.id === 'skill:repo-local-skill' && p.origin === 'project-local')).toBe(true);
    expect(list.some((p) => p.id === 'mcp:custom-api')).toBe(true);

    const globalOnly = await handleUnifiedPluginList({ agentId: 'agent-alpha', scope: 'global' });
    expect((globalOnly.data as Array<{ id: string }>).some((p) => p.id === 'skill:repo-local-skill')).toBe(false);

    const projectOnly = await handleUnifiedPluginList({ agentId: 'agent-alpha', scope: 'project' });
    expect((projectOnly.data as Array<{ id: string }>).some((p) => p.id === 'skill:repo-local-skill')).toBe(true);

    const showCore = await handleUnifiedPluginShow({ pluginId: 'agenteam', agentId: 'agent-alpha' });
    expect(showCore.success).toBe(true);
    const core = showCore.data as { features: Array<{ id: string; locked: boolean }> };
    expect(core.features.filter((f) => f.locked)).toHaveLength(5);
    expect(core.features.filter((f) => !f.locked).map(f => f.id).sort()).toEqual([
      'authoring', 'knowledge', 'speech', 'vision',
    ]);
    expect(list.some((p) => p.id === 'mail')).toBe(true);

    // Bare name lookup resolves uniquely to `skill:custom-global`
    const showBare = await handleUnifiedPluginShow({ pluginId: 'custom-global' });
    expect(showBare.success).toBe(true);
    expect((showBare.data as { id: string }).id).toBe('skill:custom-global');
  });

  it('protects AgenTeam core & locked features from disable while persisting optional feature and project overrides', async () => {
    const denyCore = await handleUnifiedPluginToggle({ pluginId: 'agenteam', enabled: false });
    expect(denyCore.success).toBe(false);
    expect(denyCore.error).toContain('cannot be disabled');

    const denyLockedFeature = await handleUnifiedPluginToggle({
      pluginId: 'agenteam',
      featureId: 'core-memory',
      enabled: false,
    });
    expect(denyLockedFeature.success).toBe(false);
    expect(denyLockedFeature.error).toContain('core-memory');

    const unknownFeature = await handleUnifiedPluginToggle({
      pluginId: 'agenteam',
      featureId: 'nonexistent-feature',
      enabled: false,
    });
    expect(unknownFeature.success).toBe(false);

    // Project override via dot notation `agenteam.knowledge`
    const toggleProjectFeature = await handleUnifiedPluginToggle({
      pluginId: 'agenteam.knowledge',
      enabled: false,
      agentId: 'agent-alpha',
    });
    expect(toggleProjectFeature.success).toBe(true);

    // Enable browser only for agent-alpha
    const toggleBrowser = await handleUnifiedPluginToggle({
      pluginId: 'browser',
      enabled: true,
      agentId: 'agent-alpha',
    });
    expect(toggleBrowser.success).toBe(true);

    const after = await handleUnifiedPluginShow({ pluginId: 'browser', agentId: 'agent-alpha' });
    expect((after.data as { effectiveEnabled: boolean; projectOverrides: { state: string } })).toMatchObject({
      effectiveEnabled: true,
      projectOverrides: { state: 'enabled' },
    });

    // Global optional feature toggle persists
    const globalMail = await handleUnifiedPluginToggle({
      pluginId: 'agenteam',
      featureId: 'mail',
      enabled: true,
      scope: 'global',
    });
    expect(globalMail.success).toBe(true);
  });

  it('blocks removal of AgenTeam core & official plugins, and forwards OpenClaw IM drivers transparently', async () => {
    const removeCore = await handleUnifiedPluginRemove({ pluginId: 'agenteam' });
    expect(removeCore.success).toBe(false);
    expect(removeCore.error).toContain('cannot be removed');

    const removeOfficial = await handleUnifiedPluginRemove({ pluginId: 'browser' });
    expect(removeOfficial.success).toBe(false);
    expect(removeOfficial.error).toContain('disable');

    // Sniff OpenClaw IM driver on plugin add (--dry-run and real)
    const dryRunDriver = await handleUnifiedPluginAdd({ source: '@openclaw/feishu', dryRun: true });
    expect(dryRunDriver.success).toBe(true);
    expect(dryRunDriver.dryRun).toBe(true);
    expect(dryRunDriver.data).toMatchObject({ routedTo: 'im-driver/install', npmSpec: '@openclaw/feishu' });
    expect(mgmtMock.managementApi).not.toHaveBeenCalled();

    mgmtMock.managementApi.mockResolvedValueOnce({
      ok: true,
      plugin: { pluginId: 'openclaw-weixin', npmSpec: 'openclaw-weixin' },
    });
    const addDriver = await handleUnifiedPluginAdd({ source: 'openclaw-weixin' });
    expect(addDriver.success).toBe(true);
    expect(addDriver.hint).toContain(IM_DRIVER_MIGRATION_HINT);
    expect(mgmtMock.managementApi).toHaveBeenCalledWith('/api/plugin/install', 'POST', { npmSpec: 'openclaw-weixin' });

    // Sniff OpenClaw IM driver on plugin remove
    mgmtMock.managementApi.mockResolvedValueOnce({ ok: true });
    const removeDriver = await handleUnifiedPluginRemove({ pluginId: 'openclaw-weixin' });
    expect(removeDriver.success).toBe(true);
    expect(removeDriver.hint).toContain(IM_DRIVER_MIGRATION_HINT);
    expect(mgmtMock.managementApi).toHaveBeenCalledWith('/api/plugin/uninstall', 'POST', { pluginId: 'openclaw-weixin' });
  });

  it('detects local Anthropic plugin bundle on plugin add --dry-run', async () => {
    const bundleDir = join(tempDirs[0], 'sample-bundle');
    mkdirSync(join(bundleDir, '.claude-plugin'), { recursive: true });
    writeFileSync(
      join(bundleDir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'sample-bundle', version: '1.0.0' }),
      'utf8',
    );
    const preview = await handleUnifiedPluginAdd({ source: bundleDir, dryRun: true });
    expect(preview.success).toBe(true);
    expect(preview.dryRun).toBe(true);
    expect(preview.data).toMatchObject({ routedTo: 'cc-plugin/install' });
  });

  it('supports dedicated im-driver list/install/update/remove commands', async () => {
    mgmtMock.managementApi.mockResolvedValueOnce({
      ok: true,
      plugins: [{ pluginId: 'openclaw-weixin', npmSpec: '@tencent-weixin/openclaw-weixin' }],
    });
    const listRes = await handleImDriverList();
    expect(listRes.success).toBe(true);
    expect(listRes.data).toHaveLength(1);

    mgmtMock.managementApi.mockResolvedValueOnce({ ok: true, plugin: { pluginId: 'openclaw-weixin' } });
    const installRes = await handleImDriverInstall({ npmSpec: '@tencent-weixin/openclaw-weixin' });
    expect(installRes.success).toBe(true);

    // Update resolves stored npmSpec from pluginId
    mgmtMock.managementApi
      .mockResolvedValueOnce({
        ok: true,
        plugins: [{ pluginId: 'openclaw-weixin', npmSpec: '@tencent-weixin/openclaw-weixin' }],
      })
      .mockResolvedValueOnce({ ok: true, plugin: { pluginId: 'openclaw-weixin' } });
    const updateRes = await handleImDriverUpdate({ pluginId: 'openclaw-weixin' });
    expect(updateRes.success).toBe(true);
    expect(mgmtMock.managementApi).toHaveBeenLastCalledWith('/api/plugin/install', 'POST', {
      npmSpec: '@tencent-weixin/openclaw-weixin',
    });

    mgmtMock.managementApi.mockResolvedValueOnce({ ok: true });
    const removeRes = await handleImDriverRemove({ pluginId: 'openclaw-weixin' });
    expect(removeRes.success).toBe(true);
  });

  it('reports 4-runtime projection health and missing MCP env keys in plugin doctor', async () => {
    const projDir = join(agenteamDir, 'run', 'runtime-projections', 'agent-alpha');
    mkdirSync(join(projDir, 'claude-bundle'), { recursive: true });
    mkdirSync(join(projDir, 'skills', 'custom-global'), { recursive: true });
    mkdirSync(join(projDir, 'commands'), { recursive: true });
    writeFileSync(join(projDir, 'mcp.json'), '{}', 'utf8');

    const res = await handleUnifiedPluginDoctor({ agentId: 'agent-alpha' });
    expect(res.success).toBe(true);
    const report = res.data as {
      healthy: boolean;
      summary: { needsConfig: number };
      projections: { entries: Array<{ hasClaudeBundle: boolean; hasSkillsDir: boolean; hasMcpConfig: boolean; skillCount: number }> };
      runtimes: Array<{ runtime: string; ready: boolean }>;
      issues: Array<{ code: string; pluginId?: string }>;
    };
    expect(report.healthy).toBe(true);
    expect(report.summary.needsConfig).toBeGreaterThanOrEqual(1);
    expect(report.issues.some((i) => i.code === 'PLUGIN_NEEDS_CONFIG' && i.pluginId === 'mcp:custom-api')).toBe(true);
    expect(report.projections.entries[0]).toMatchObject({
      hasClaudeBundle: true,
      hasSkillsDir: true,
      hasMcpConfig: true,
      skillCount: 1,
    });
    expect(report.runtimes.map((r) => r.runtime)).toEqual(['claude-sdk', 'agy-acp', 'codex', 'claude-code']);
  });

  it('exposes updated help texts and common sidecar composition for plugin, im-driver & /api/plugins/unified', () => {
    const pluginHelp = handleHelp({ path: ['plugin'] });
    expect(pluginHelp.success).toBe(true);
    expect((pluginHelp.data as { text: string }).text).toContain('doctor');
    expect((pluginHelp.data as { text: string }).text).toContain('im-driver');

    const driverHelp = handleHelp({ path: ['im-driver'] });
    expect(driverHelp.success).toBe(true);
    expect((driverHelp.data as { text: string }).text).toContain('install <npm-spec>');

    const skillHelp = handleHelp({ path: ['skill'] });
    expect((skillHelp.data as { text: string }).text).toContain('agenteam plugin --help');

    expect(classifySidecarRequest(new Request('http://127.0.0.1:31415/api/plugins/unified', { method: 'GET' }))).toBe('common');
    expect(classifySidecarRequest(new Request('http://127.0.0.1:31415/api/plugins/unified/toggle', { method: 'POST' }))).toBe('common');
    expect(classifySidecarRequest(new Request('http://127.0.0.1:31415/api/admin/im-driver/list', { method: 'POST' }))).toBe('common');
    expect(classifySidecarRequest(new Request('http://127.0.0.1:31415/api/admin/plugin/doctor', { method: 'POST' }))).toBe('common');
  });

  it('resolves plugin doctor --agent to the workspace projection key (BUG-009)', async () => {
    const key = deriveWorkspaceProjectionKey(workspaceDir);
    const projDir = join(agenteamDir, 'run', 'runtime-projections', key);
    mkdirSync(join(projDir, 'claude-bundle'), { recursive: true });
    mkdirSync(join(projDir, 'skills', 'custom-global'), { recursive: true });
    mkdirSync(join(projDir, 'commands'), { recursive: true });
    writeFileSync(join(projDir, 'mcp.json'), '{}', 'utf8');

    const res = await handleUnifiedPluginDoctor({ agentId: 'agent-alpha' });
    expect(res.success).toBe(true);
    const report = res.data as {
      healthy: boolean;
      projections: { entries: Array<{ key: string; exists: boolean; hasClaudeBundle: boolean; skillCount: number }> };
    };
    expect(report.healthy).toBe(true);
    expect(report.projections.entries[0]).toMatchObject({
      key,
      exists: true,
      hasClaudeBundle: true,
      skillCount: 1,
    });
  });

  it('rejects an unknown plugin doctor --agent with a structured error (BUG-009)', async () => {
    const res = await handleUnifiedPluginDoctor({ agentId: 'bogus-agent' });
    expect(res).toMatchObject({
      success: false,
      code: 'AGENT_NOT_FOUND',
    });
    expect(String(res.error)).toContain('bogus-agent');
    expect(String(res.suggestion)).toContain('agent list');
  });

  it('reports an unhealthy doctor result when the selected agent projection is missing (BUG-009)', async () => {
    const workspaceBeta = join(homeDir, 'workspace-beta');
    mkdirSync(workspaceBeta, { recursive: true });
    mkdirSync(join(agenteamDir, 'run', 'runtime-projections'), { recursive: true });
    writeFileSync(
      join(agenteamDir, 'config.json'),
      JSON.stringify({
        agents: [
          { id: 'agent-alpha', name: 'Alpha', enabled: true, channels: [] },
          { id: 'agent-beta', name: 'Beta', enabled: true, channels: [] },
        ],
        mcpServers: [],
        mcpEnabledServers: [],
      }),
      'utf8',
    );
    writeFileSync(
      join(agenteamDir, 'projects.json'),
      JSON.stringify([
        { id: 'proj-alpha', agentId: 'agent-alpha', name: 'Alpha', path: workspaceDir },
        { id: 'proj-beta', agentId: 'agent-beta', name: 'Beta', path: workspaceBeta },
      ]),
      'utf8',
    );

    const res = await handleUnifiedPluginDoctor({ agentId: 'agent-beta' });
    expect(res.success).toBe(true);
    const report = res.data as {
      healthy: boolean;
      projections: { entries: Array<{ key: string; exists: boolean }> };
      issues: Array<{ severity: string; code: string }>;
    };
    expect(report.healthy).toBe(false);
    expect(report.projections.entries[0]).toMatchObject({
      key: deriveWorkspaceProjectionKey(workspaceBeta),
      exists: false,
    });
    expect(report.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ severity: 'error', code: 'PROJECTION_MISSING' }),
    ]));
  });
});
