import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMetadata } from '../types/session';
import type { UnifiedPluginView } from '../../shared/unifiedPlugin';

const mocks = vi.hoisted(() => ({
  getSessionMetadata: vi.fn(),
  updateSessionMetadata: vi.fn(),
  getSessionEngine: vi.fn(),
  loadProjects: vi.fn(),
  getDefaultEnabledPluginIdsForWorkspace: vi.fn(),
  getEffectivePluginIdsForSession: vi.fn(),
  getDefaultEnabledOfficialToolIdsForWorkspace: vi.fn(),
  getEffectiveOfficialToolIdsForSession: vi.fn(),
  getEffectiveMcpServers: vi.fn(),
  getAllMcpServers: vi.fn(),
  getEnabledMcpServerIds: vi.fn(),
  listLiveUnifiedPlugins: vi.fn(),
  canManageSessionExtensions: vi.fn(),
  engine: {
    getCurrentSessionContext: vi.fn(),
    isBusy: vi.fn(),
    updateMcpServers: vi.fn(),
    updateEnabledPluginIds: vi.fn(),
    updateOfficialToolIds: vi.fn(),
    refreshSessionCapabilities: vi.fn(),
  },
}));

vi.mock('../SessionStore', () => ({
  getSessionMetadata: mocks.getSessionMetadata,
  updateSessionMetadata: mocks.updateSessionMetadata,
}));
vi.mock('../session-engine', () => ({
  getSessionEngine: mocks.getSessionEngine,
}));
vi.mock('../utils/admin-config', () => ({
  loadProjects: mocks.loadProjects,
  getDefaultEnabledOfficialToolIdsForWorkspace: mocks.getDefaultEnabledOfficialToolIdsForWorkspace,
  getEffectiveOfficialToolIdsForSession: mocks.getEffectiveOfficialToolIdsForSession,
  getEffectiveMcpServers: mocks.getEffectiveMcpServers,
  getAllMcpServers: mocks.getAllMcpServers,
  getEnabledMcpServerIds: mocks.getEnabledMcpServerIds,
}));
vi.mock('./store', () => ({
  getDefaultEnabledPluginIdsForWorkspace: mocks.getDefaultEnabledPluginIdsForWorkspace,
  getEffectivePluginIdsForSession: mocks.getEffectivePluginIdsForSession,
}));
vi.mock('./unified-registry', () => ({
  listLiveUnifiedPlugins: mocks.listLiveUnifiedPlugins,
}));
vi.mock('../../shared/teamAi', () => ({
  canManageSessionExtensions: mocks.canManageSessionExtensions,
}));

import {
  deriveSessionPluginSelection,
  resetSessionUnifiedPlugins,
  toggleSessionUnifiedPlugin,
} from './session-plugin-selection';

function metadata(overrides: Partial<SessionMetadata> = {}): SessionMetadata {
  return {
    id: 'session-1',
    agentDir: 'C:\\work',
    title: 'Session',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastActiveAt: '2026-01-01T00:00:00.000Z',
    configSnapshotAt: '2026-01-01T00:00:00.000Z',
    enabledPluginIds: [],
    mcpEnabledServers: [],
    enabledOfficialToolIds: [],
    runtime: 'builtin',
    ...overrides,
  };
}

function plugin(overrides: Partial<UnifiedPluginView> & Pick<UnifiedPluginView, 'id' | 'name'>): UnifiedPluginView {
  return {
    description: overrides.name,
    category: 'custom',
    origin: 'custom',
    enabled: true,
    effectiveEnabled: true,
    protected: false,
    capabilities: { skills: [], commands: [], mcpServers: [], cliTools: [], hooks: [] },
    status: 'ready',
    ...overrides,
  };
}

describe('session-plugin-selection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadProjects.mockReturnValue([
      { id: 'project-1', path: 'C:\\work', agentId: 'agent-1' },
    ]);
    mocks.getDefaultEnabledPluginIdsForWorkspace.mockReturnValue(['alpha']);
    mocks.getEffectivePluginIdsForSession.mockReturnValue(['alpha']);
    mocks.getDefaultEnabledOfficialToolIdsForWorkspace.mockReturnValue(['mail']);
    mocks.getEffectiveOfficialToolIdsForSession.mockReturnValue(['mail']);
    mocks.getEffectiveMcpServers.mockReturnValue([
      { id: 'feishu', name: '飞书' },
      { id: 'github', name: 'GitHub' },
    ]);
    mocks.getAllMcpServers.mockReturnValue([
      { id: 'feishu', name: '飞书' },
      { id: 'github', name: 'GitHub' },
    ]);
    mocks.getEnabledMcpServerIds.mockReturnValue(['feishu', 'github']);
    mocks.canManageSessionExtensions.mockReturnValue(true);
    mocks.getSessionEngine.mockReturnValue(mocks.engine);
    mocks.engine.getCurrentSessionContext.mockReturnValue({ sessionId: 'session-1' });
    mocks.engine.isBusy.mockReturnValue(false);
    mocks.engine.updateMcpServers.mockResolvedValue({ success: true });
    mocks.engine.updateEnabledPluginIds.mockResolvedValue({ success: true });
    mocks.engine.updateOfficialToolIds.mockResolvedValue({ success: true });
    mocks.engine.refreshSessionCapabilities.mockResolvedValue({ success: true });
  });

  it('derives legacy per-category selections from the complete session override object', () => {
    const selection = deriveSessionPluginSelection({
      agentDir: 'C:\\work',
      metadata: metadata(),
      overrides: {
        enabled: ['mcp:github', 'skill:literature'],
        disabled: ['browser'],
      },
    });

    expect(selection.plugins).toEqual(['alpha']);
    expect(selection.mcpServerIds).toEqual(['feishu', 'github']);
    expect(selection.officialToolIds).toEqual(['mail']);
  });

  it('writes only Session metadata + applies the live runtime for an explicit override', async () => {
    const initial = metadata({ providerEnvJson: '{"apiKey":"secret"}' });
    mocks.getSessionMetadata.mockReturnValue(initial);
    mocks.updateSessionMetadata.mockImplementation(async (_id, updates) => ({
      ...initial,
      ...updates,
    }));
    mocks.listLiveUnifiedPlugins.mockReturnValue([
      plugin({
        id: 'mcp:github',
        name: 'GitHub',
        origin: 'marketplace',
        capabilities: { skills: [], commands: [], mcpServers: ['github'], cliTools: [], hooks: [] },
        developerMeta: { wrapperKind: 'mcp-service' },
      }),
    ]);

    const result = await toggleSessionUnifiedPlugin({
      agentId: 'agent-1',
      sessionId: 'session-1',
      pluginId: 'mcp:github',
      enabled: true,
    });

    expect(result.success).toBe(true);
    expect(result.metadata?.providerEnvJson).toBe('[redacted]');
    expect(mocks.updateSessionMetadata).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({
        pluginOverrides: { enabled: ['mcp:github'] },
        enabledPluginIds: ['alpha'],
        mcpEnabledServers: ['feishu', 'github'],
        enabledOfficialToolIds: ['mail'],
      }),
    );
    expect(mocks.engine.updateMcpServers).toHaveBeenCalled();
    expect(mocks.engine.updateEnabledPluginIds).toHaveBeenCalledWith(['alpha']);
    expect(mocks.engine.updateOfficialToolIds).toHaveBeenCalledWith(['mail']);
  });

  it('rejects protected plugins without writing Session state', async () => {
    mocks.getSessionMetadata.mockReturnValue(metadata());
    mocks.listLiveUnifiedPlugins.mockReturnValue([
      plugin({
        id: 'agenteam',
        name: 'AgenTeam',
        category: 'system',
        origin: 'system-core',
        protected: true,
      }),
    ]);

    const result = await toggleSessionUnifiedPlugin({
      agentId: 'agent-1',
      sessionId: 'session-1',
      pluginId: 'agenteam',
      enabled: false,
    });

    expect(result.success).toBe(false);
    expect(mocks.updateSessionMetadata).not.toHaveBeenCalled();
  });

  it('restores workspace defaults on reset and refreshes skill capabilities', async () => {
    const initial = metadata({
      pluginOverrides: { disabled: ['skill:literature'] },
      mcpEnabledServers: ['feishu'],
    });
    mocks.getSessionMetadata.mockReturnValue(initial);
    mocks.updateSessionMetadata.mockImplementation(async (_id, updates) => ({
      ...initial,
      ...updates,
    }));

    const result = await resetSessionUnifiedPlugins({
      agentId: 'agent-1',
      sessionId: 'session-1',
    });

    expect(result.success).toBe(true);
    expect(mocks.updateSessionMetadata).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({
        pluginOverrides: undefined,
        enabledPluginIds: ['alpha'],
        mcpEnabledServers: ['feishu', 'github'],
        enabledOfficialToolIds: ['mail'],
      }),
    );
    expect(mocks.engine.refreshSessionCapabilities).toHaveBeenCalled();
  });
});
