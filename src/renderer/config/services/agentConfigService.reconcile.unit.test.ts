import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppConfig, Project } from '../types';

const state = vi.hoisted(() => ({
  config: undefined as unknown as AppConfig,
  projects: [] as Project[],
  events: [] as string[],
  failProjectsOnce: false,
  failConfigOnce: false,
  intentTail: Promise.resolve() as Promise<void>,
}));

vi.mock('./appConfigService', () => ({
  loadAppConfig: vi.fn(async () => state.config),
  atomicModifyConfig: vi.fn(async (modify: (config: AppConfig) => AppConfig) => {
    state.events.push('config');
    const next = modify(state.config);
    if (state.failConfigOnce) {
      state.failConfigOnce = false;
      throw new Error('config write interrupted');
    }
    state.config = next;
    return state.config;
  }),
  notifyConfigChanged: vi.fn(),
}));

vi.mock('./projectService', () => ({
  loadProjects: vi.fn(async () => state.projects),
  saveProjects: vi.fn(async (projects: Project[]) => {
    state.events.push('projects');
    if (state.failProjectsOnce) {
      state.failProjectsOnce = false;
      throw new Error('projects write interrupted');
    }
    state.projects = projects;
  }),
}));

vi.mock('./configStore', () => ({
  withProjectsLock: vi.fn(async <T>(run: () => Promise<T>) => run()),
  withAgentConfigIntentLock: vi.fn(async <T>(run: () => Promise<T>) => {
    let release!: () => void;
    const prior = state.intentTail;
    state.intentTail = new Promise<void>(resolve => { release = resolve; });
    await prior;
    try {
      return await run();
    } finally {
      release();
    }
  }),
}));

import { reconcilePersistedAgentWorkspaceIdentities } from './agentConfigService';

function initialConfig(): AppConfig {
  return {
    defaultPermissionMode: 'auto',
    themeId: 'agenteam-warm',
    appearanceMode: 'system',
    minimizeToTray: true,
    showDevTools: false,
    autoStart: false,
    osNotifications: true,
    notificationSound: true,
    agents: [],
  };
}

function initialProject(): Project {
  return {
    id: 'project-1',
    name: 'Workspace',
    path: '/repo/current',
    providerId: null,
    permissionMode: null,
  };
}

describe('Renderer Project-first Agent reconciliation', () => {
  beforeEach(() => {
    state.config = initialConfig();
    state.projects = [initialProject()];
    state.events = [];
    state.failProjectsOnce = false;
    state.failConfigOnce = false;
    state.intentTail = Promise.resolve();
  });

  it('persists Project.agentId before creating a pathless Agent', async () => {
    const result = await reconcilePersistedAgentWorkspaceIdentities();

    expect(state.events).toEqual(['projects', 'config']);
    expect(result.projects[0].agentId).toBeTruthy();
    expect(result.config.agents?.map(agent => agent.id)).toEqual([result.projects[0].agentId]);
    expect(result.config.agents?.[0]).not.toHaveProperty('workspacePath');
  });

  it('does not create an Agent when the Project write is interrupted', async () => {
    state.failProjectsOnce = true;

    await expect(reconcilePersistedAgentWorkspaceIdentities())
      .rejects.toThrow('projects write interrupted');
    expect(state.projects[0].agentId).toBeUndefined();
    expect(state.config.agents).toEqual([]);
    expect(state.events).toEqual(['projects']);
  });

  it('reuses the persisted Project id after an interrupted Agent write', async () => {
    state.failConfigOnce = true;

    await expect(reconcilePersistedAgentWorkspaceIdentities())
      .rejects.toThrow('config write interrupted');
    const persistedAgentId = state.projects[0].agentId;
    expect(persistedAgentId).toBeTruthy();
    expect(state.config.agents).toEqual([]);

    const retried = await reconcilePersistedAgentWorkspaceIdentities();
    expect(retried.projects[0].agentId).toBe(persistedAgentId);
    expect(retried.config.agents?.map(agent => agent.id)).toEqual([persistedAgentId]);
  });

  it('serializes concurrent births to one Project link and one Agent record', async () => {
    const [first, second] = await Promise.all([
      reconcilePersistedAgentWorkspaceIdentities(),
      reconcilePersistedAgentWorkspaceIdentities(),
    ]);

    const persistedAgentId = state.projects[0].agentId;
    expect(persistedAgentId).toBeTruthy();
    expect(state.config.agents?.map(agent => agent.id)).toEqual([persistedAgentId]);
    expect(first.projects[0].agentId).toBe(persistedAgentId);
    expect(second.projects[0].agentId).toBe(persistedAgentId);
  });

  it('creates newly reconciled Agents with proactive heartbeat and memory enabled by default', async () => {
    const result = await reconcilePersistedAgentWorkspaceIdentities();

    expect(result.createdAgents).toHaveLength(1);
    expect(state.projects[0]).toMatchObject({ isAgent: true });
    expect(state.config.agents?.[0]).toMatchObject({
      enabled: true,
      heartbeat: expect.objectContaining({ enabled: true }),
      memoryAutoUpdate: expect.objectContaining({ enabled: true }),
      memoryEvolution: expect.objectContaining({ enabled: true }),
    });
    expect(result.createdAgents[0]).toMatchObject({
      enabled: true,
      heartbeat: expect.objectContaining({ enabled: true }),
      memoryAutoUpdate: expect.objectContaining({ enabled: true }),
      memoryEvolution: expect.objectContaining({ enabled: true }),
    });
  });

  it('preserves an existing explicitly disabled Agent across startup reconciliation', async () => {
    const disabledAgent = {
      id: 'existing',
      name: 'Existing',
      enabled: false,
      channels: [],
      heartbeat: { enabled: false, intervalMinutes: 180 },
      memoryAutoUpdate: {
        enabled: false,
        intervalHours: 48 as const,
        queryThreshold: 5,
        updateWindowStart: '21:00',
        updateWindowEnd: '09:00',
      },
      memoryEvolution: { enabled: false },
    };
    state.projects = [{ ...initialProject(), agentId: 'existing' }];
    state.config = { ...initialConfig(), agents: [disabledAgent] };
    const before = structuredClone(state.config);

    const first = await reconcilePersistedAgentWorkspaceIdentities();
    const second = await reconcilePersistedAgentWorkspaceIdentities();

    expect(first.createdAgents).toEqual([]);
    expect(second.createdAgents).toEqual([]);
    expect(state.config).toEqual(before);
    expect(state.config.agents?.[0]).toMatchObject({
      id: 'existing',
      enabled: false,
      heartbeat: { enabled: false, intervalMinutes: 180 },
      memoryEvolution: { enabled: false },
    });
    expect(state.projects[0].isAgent).toBeUndefined();
    expect(state.events).toEqual([]);
  });
});
