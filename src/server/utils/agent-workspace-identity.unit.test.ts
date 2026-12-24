import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AdminAppConfig, ProjectSlim } from './admin-config';

const state = vi.hoisted(() => ({
  config: { defaultPermissionMode: 'auto', agents: [] } as AdminAppConfig,
  projects: [] as ProjectSlim[],
  writes: [] as string[],
  failProjectOnce: false,
  failConfigOnce: false,
  lockTail: Promise.resolve() as Promise<void>,
}));

vi.mock('../sse', () => ({ broadcast: vi.fn() }));
vi.mock('./management-api-client', () => ({ managementApi: vi.fn(async () => ({ ok: true })) }));
import { managementApi } from './management-api-client';
vi.mock('./admin-config', async importOriginal => {
  const actual = await importOriginal<typeof import('./admin-config')>();
  return {
    ...actual,
    loadConfig: vi.fn(() => state.config),
    loadProjects: vi.fn(() => state.projects),
    withAgentConfigIntentLock: vi.fn(async (run: () => Promise<unknown>) => {
      let release!: () => void;
      const prior = state.lockTail;
      state.lockTail = new Promise<void>(resolve => { release = resolve; });
      await prior;
      try {
        return await run();
      } finally {
        release();
      }
    }),
    atomicModifyProjects: vi.fn(async (modify: (projects: ProjectSlim[]) => ProjectSlim[] | Promise<ProjectSlim[]>) => {
      state.writes.push('projects');
      if (state.failProjectOnce) {
        state.failProjectOnce = false;
        throw new Error('projects write interrupted');
      }
      state.projects = await modify(state.projects);
      return state.projects;
    }),
    atomicModifyConfig: vi.fn(async (modify: (config: AdminAppConfig) => AdminAppConfig) => {
      state.writes.push('config');
      if (state.failConfigOnce) {
        state.failConfigOnce = false;
        throw new Error('config write interrupted');
      }
      state.config = modify(state.config);
      return state.config;
    }),
  };
});

import { handleTeamCreate } from '../employees/admin-handlers';
import {
  registerWorkspaceAgent,
  resolvePersistedAgentWorkspaceRegistry,
  resolvePersistedAgentWorkspaceConflict,
  validateWorkspaceForRegistration,
} from './agent-workspace-identity';

function project(overrides: Partial<ProjectSlim> = {}): ProjectSlim {
  return {
    id: 'project-1',
    name: 'Workspace',
    path: '/repo/current',
    ...overrides,
  };
}

describe('persisted Agent workspace identity', () => {
  let tempWorkspace: string | null = null;

  beforeEach(() => {
    state.config = { defaultPermissionMode: 'auto', agents: [] };
    state.projects = [project()];
    state.writes = [];
    state.failProjectOnce = false;
    state.failConfigOnce = false;
    state.lockTail = Promise.resolve();
  });

  afterEach(() => {
    if (tempWorkspace) rmSync(tempWorkspace, { recursive: true, force: true });
    tempWorkspace = null;
  });

  function workspace(): string {
    tempWorkspace ??= mkdtempSync(
      join(tmpdir(), '.agenteam-agent-register-'),
    );
    return tempWorkspace;
  }

  function conflict() {
    state.projects = [project({ agentId: 'shared' }), project({ id: 'split', path: '/other', agentId: 'shared', hidden: true }),
      project({ id: 'unrelated', path: '/unrelated' })];
    state.config.agents = [{ id: 'shared', name: 'Original', enabled: false, channels: [{ id: 'channel', type: 'telegram', enabled: false, botToken: 'preserve' }] }];
    return { agentId: 'shared', keepProjectId: 'project-1', expectedClaims: state.projects.slice(0, 2).map(({ id, path }) => ({ id, path })) };
  }

  it('stops while claims are still ambiguous and commits only the chosen group using latest config', async () => {
    const choice = conflict();
    const stop = vi.fn(async () => {
      expect(state.projects.filter(p => p.agentId === 'shared')).toHaveLength(2);
      state.config.agents![0].name = 'Latest';
    });
    await resolvePersistedAgentWorkspaceConflict(choice, stop);
    expect(stop).toHaveBeenCalledOnce();
    expect(state.writes).toEqual(['projects', 'config']);
    expect(managementApi).toHaveBeenCalledWith('/api/app/config-changed', 'POST', {}, { timeoutMs: 2_000 });
    expect(state.projects[0].agentId).toBe('shared');
    expect(state.projects[1]).toMatchObject({ hidden: true });
    expect(state.projects[1].agentId).not.toBe('shared');
    expect(state.projects[2].agentId).toBeUndefined();
    expect(state.config.agents![0]).toMatchObject({ name: 'Latest', channels: [{ id: 'channel', botToken: 'preserve' }] });
  });

  it('does not change claims when stopping fails or the choice is stale', async () => {
    const choice = conflict();
    await expect(resolvePersistedAgentWorkspaceConflict(choice, async () => { throw new Error('cannot stop'); })).rejects.toThrow('cannot stop');
    expect(state.projects.filter(p => p.agentId === 'shared')).toHaveLength(2);
    const stop = vi.fn();
    state.projects[1].path = '/changed';
    await expect(resolvePersistedAgentWorkspaceConflict(choice, stop)).rejects.toThrow('Refresh');
    expect(stop).not.toHaveBeenCalled();
  });

  it('reports incomplete materialization, then normal reconciliation reuses the saved independent ID', async () => {
    const choice = conflict();
    state.projects[1].templateId = 'atmer';
    state.projects[1].templateSource = 'builtin';
    state.failConfigOnce = true;
    await expect(resolvePersistedAgentWorkspaceConflict(choice, async () => {})).rejects.toMatchObject({ code: 'AGENT_MATERIALIZATION_DEFERRED' });
    const independentId = state.projects[1].agentId;
    expect(independentId).not.toBe('shared');
    expect(state.config.agents).toHaveLength(1);
    await resolvePersistedAgentWorkspaceRegistry();
    expect(state.config.agents!.filter(a => a.id === independentId)).toHaveLength(1);
    expect(state.projects[1].agentId).toBe(independentId);
    expect(state.config.agents!.find(a => a.id === independentId)?.channels).toEqual([]);
    expect(state.config.agents!.find(a => a.id === independentId)?.heartbeat?.enabled).toBe(true);
  });

  it('does not write Agent config when the Project write fails', async () => {
    const choice = conflict();
    const before = structuredClone({ config: state.config, projects: state.projects });
    state.failProjectOnce = true;
    await expect(resolvePersistedAgentWorkspaceConflict(choice, vi.fn())).rejects.toThrow('projects write interrupted');
    expect({ config: state.config, projects: state.projects }).toEqual(before);
    expect(state.writes).toEqual(['projects']);
  });

  it('commits Project.agentId before creating the pathless Agent record', async () => {
    const result = await resolvePersistedAgentWorkspaceRegistry();

    expect(state.writes).toEqual(['projects', 'config']);
    expect(result.projects[0].agentId).toBeTruthy();
    expect(result.config.agents).toEqual([
      expect.objectContaining({ id: result.projects[0].agentId, name: 'Workspace' }),
    ]);
    expect(result.config.agents?.[0]).not.toHaveProperty('workspacePath');
    expect(result.agentProjections[0]).toMatchObject({
      agentId: result.projects[0].agentId,
      workspacePath: '/repo/current',
      association: 'project-linked',
    });
  });

  it('rebuilds a stale Project link with the same id after an interrupted Agent write', async () => {
    state.projects = [project({ agentId: 'stale-agent-id' })];

    const result = await resolvePersistedAgentWorkspaceRegistry();

    expect(result.config.agents?.map(agent => agent.id)).toEqual(['stale-agent-id']);
    expect(result.projects[0].agentId).toBe('stale-agent-id');
  });

  it('recovers a Project-first birth after the Agent write is interrupted', async () => {
    state.failConfigOnce = true;

    const interrupted = await resolvePersistedAgentWorkspaceRegistry();
    const persistedAgentId = state.projects[0].agentId;
    expect(persistedAgentId).toBeTruthy();
    expect(state.config.agents).toEqual([]);
    expect(interrupted.repairDeferred).toBe(true);
    expect(interrupted.agentProjections).toEqual([]);

    const retried = await resolvePersistedAgentWorkspaceRegistry();
    expect(retried.projects[0].agentId).toBe(persistedAgentId);
    expect(retried.config.agents?.map(agent => agent.id)).toEqual([persistedAgentId]);
  });

  it('keeps a deterministic legacy match usable when Project repair persistence is deferred', async () => {
    state.projects = [project()];
    state.config = {
      defaultPermissionMode: 'auto',
      agents: [{
        id: 'legacy-agent',
        name: 'Legacy',
        enabled: true,
        workspacePath: '/repo/current',
      } as unknown as NonNullable<AdminAppConfig['agents']>[number]],
    };
    state.failProjectOnce = true;

    const result = await resolvePersistedAgentWorkspaceRegistry();

    expect(result.repairDeferred).toBe(true);
    expect(result.projects[0].agentId).toBe('legacy-agent');
    expect(result.agentProjections).toContainEqual(expect.objectContaining({
      agentId: 'legacy-agent',
      workspacePath: '/repo/current',
    }));
    expect(state.projects[0].agentId).toBeUndefined();
  });

  it('does not create an Agent when the Project link write is interrupted', async () => {
    state.failProjectOnce = true;

    await expect(resolvePersistedAgentWorkspaceRegistry())
      .rejects.toThrow('projects write interrupted');
    expect(state.projects[0].agentId).toBeUndefined();
    expect(state.config.agents).toEqual([]);
  });

  it('serializes concurrent births to one Project link and one Agent id', async () => {
    const [first, second] = await Promise.all([
      resolvePersistedAgentWorkspaceRegistry(),
      resolvePersistedAgentWorkspaceRegistry(),
    ]);

    const persistedAgentId = state.projects[0].agentId;
    expect(persistedAgentId).toBeTruthy();
    expect(state.config.agents?.map(agent => agent.id)).toEqual([persistedAgentId]);
    expect(first.projects[0].agentId).toBe(persistedAgentId);
    expect(second.projects[0].agentId).toBe(persistedAgentId);
  });

  it('keeps an exact id link authoritative when its historical path disagrees', async () => {
    state.projects = [project({ agentId: 'selected' })];
    state.config = {
      defaultPermissionMode: 'auto',
      agents: [{
        id: 'selected',
        name: 'Selected',
        enabled: true,
        workspacePath: '/repo/old',
      } as unknown as NonNullable<AdminAppConfig['agents']>[number]],
    };

    const result = await resolvePersistedAgentWorkspaceRegistry();

    expect(result.agentProjections[0]).toMatchObject({
      agentId: 'selected',
      workspacePath: '/repo/current',
    });
    expect(result.createdAgentIds).toEqual([]);
  });

  it('registers an existing absolute directory Project-first and is idempotent', async () => {
    state.projects = [];

    const first = await registerWorkspaceAgent(workspace());
    const lastOpened = state.projects[0].lastOpened;
    const second = await registerWorkspaceAgent(workspace());

    expect(first).toMatchObject({
      created: true,
      workspacePath: workspace(),
      archived: false,
    });
    expect(second).toMatchObject({
      created: false,
      projectId: first.projectId,
      agentId: first.agentId,
      workspacePath: workspace(),
    });
    expect(state.projects).toHaveLength(1);
    expect(state.config.agents).toHaveLength(1);
    expect(state.projects[0].lastOpened).toBe(lastOpened);
  });

  it('serializes concurrent registration to one Project and Agent identity', async () => {
    state.projects = [];

    const [first, second] = await Promise.all([
      registerWorkspaceAgent(workspace()),
      registerWorkspaceAgent(workspace()),
    ]);

    expect(first.agentId).toBe(second.agentId);
    expect(first.projectId).toBe(second.projectId);
    expect(state.projects).toHaveLength(1);
    expect(state.config.agents?.map((agent) => agent.id)).toEqual([
      first.agentId,
    ]);
  });

  it('reuses the committed Project identity after an interrupted Agent materialization', async () => {
    state.projects = [];
    state.failConfigOnce = true;

    await expect(registerWorkspaceAgent(workspace())).rejects.toMatchObject({
      code: 'AGENT_MATERIALIZATION_DEFERRED',
    });
    const committedAgentId = state.projects[0].agentId;
    const retried = await registerWorkspaceAgent(workspace());

    expect(retried.agentId).toBe(committedAgentId);
    expect(state.projects).toHaveLength(1);
    expect(state.config.agents?.map((agent) => agent.id)).toEqual([
      committedAgentId,
    ]);
  });

  it('reuses a legacy path-backed Agent id when creating its Project selector', async () => {
    const workspacePath = workspace();
    state.projects = [];
    state.config = {
      defaultPermissionMode: 'auto',
      agents: [
        {
          id: 'legacy-agent',
          name: 'Legacy',
          enabled: false,
          workspacePath,
        } as unknown as NonNullable<AdminAppConfig['agents']>[number],
      ],
    };

    const result = await registerWorkspaceAgent(workspacePath);

    expect(result.agentId).toBe('legacy-agent');
    expect(state.projects).toEqual([
      expect.objectContaining({ agentId: 'legacy-agent', path: workspacePath }),
    ]);
    expect(state.config.agents).toHaveLength(1);
  });

  it('fails closed for invalid, non-directory, and archived workspaces', async () => {
    await expect(registerWorkspaceAgent('relative/path')).rejects.toMatchObject(
      {
        code: 'WORKSPACE_PATH_NOT_ABSOLUTE',
      },
    );
    const file = join(workspace(), 'file.txt');
    writeFileSync(file, 'not a directory');
    await expect(registerWorkspaceAgent(file)).rejects.toMatchObject({
      code: 'WORKSPACE_PATH_NOT_DIRECTORY',
    });
    await expect(registerWorkspaceAgent(process.platform === 'win32' ? 'C:\\Windows' : '/etc')).rejects.toMatchObject({
      code: 'WORKSPACE_PATH_UNSAFE',
    });

    state.projects = [
      project({ path: workspace(), archivedAt: '2026-09-19T00:00:00.000Z' }),
    ];
    await expect(registerWorkspaceAgent(workspace())).rejects.toMatchObject({
      code: 'WORKSPACE_ARCHIVED',
    });
  });

  describe('handleTeamCreate + real registerWorkspaceAgent managed projects path guard', () => {
    const extraTempDirs: string[] = [];

    afterEach(() => {
      for (const dir of extraTempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    function makeFakeDataDir(): string {
      const root = mkdtempSync(join(tmpdir(), 'agenteam-managed-home-'));
      extraTempDirs.push(root);
      const dataDir = join(root, '.agenteam');
      mkdirSync(dataDir, { recursive: true });
      return dataDir;
    }

    it('creates default managed workspace under <dataDir>/projects/<name> and auto-suffixes <name>-2 on collision', async () => {
      state.projects = [];
      state.config = { defaultPermissionMode: 'auto', agents: [] };
      const dataDir = makeFakeDataDir();

      const first = await handleTeamCreate(
        {
          name: 'AgenTeam',
          permissionMode: 'dangerously-skip-permissions',
          templateSource: 'imported-team-bundle',
        },
        { homeDir: dataDir },
      );

      expect(first.success).toBe(true);
      expect(first.workspacePath).toBe(join(dataDir, 'projects', 'AgenTeam'));
      expect(existsSync(join(dataDir, 'projects', 'AgenTeam'))).toBe(true);

      const second = await handleTeamCreate(
        {
          name: 'AgenTeam',
          permissionMode: 'dangerously-skip-permissions',
          templateSource: 'imported-team-bundle',
        },
        { homeDir: dataDir },
      );

      expect(second.success).toBe(true);
      expect(second.workspacePath).toBe(join(dataDir, 'projects', 'AgenTeam-2'));
      expect(existsSync(join(dataDir, 'projects', 'AgenTeam-2'))).toBe(true);
    });

    it('enables proactive heartbeat and memory evolution by default for newly created teams', async () => {
      state.projects = [];
      state.config = { defaultPermissionMode: 'auto', agents: [] };
      const dataDir = makeFakeDataDir();

      const result = await handleTeamCreate(
        {
          name: 'DefaultProactiveTeam',
          permissionMode: 'dangerously-skip-permissions',
          templateSource: 'imported-team-bundle',
        },
        { homeDir: dataDir },
      );

      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({
        heartbeatEnabled: true,
        memoryAutoUpdateEnabled: true,
        memoryEvolutionEnabled: true,
      });
      expect(state.config.agents).toHaveLength(1);
      expect(state.config.agents?.[0]).toMatchObject({
        enabled: true,
        permissionMode: 'dangerously-skip-permissions',
        heartbeat: expect.objectContaining({ enabled: true }),
        memoryAutoUpdate: expect.objectContaining({ enabled: true }),
        memoryEvolution: expect.objectContaining({ enabled: true }),
      });
      expect(state.projects[0]).toMatchObject({ isAgent: true });
    });

    it('keeps an existing explicitly disabled team disabled when handleTeamCreate re-registers its workspace', async () => {
      const dataDir = makeFakeDataDir();
      const workspacePath = join(dataDir, 'projects', 'ExistingDisabledTeam');
      mkdirSync(workspacePath, { recursive: true });
      state.projects = [{
        id: 'existing-project',
        name: 'ExistingDisabledTeam',
        path: workspacePath,
        agentId: 'existing-agent',
        templateSource: 'imported-team-bundle',
      }];
      state.config = {
        defaultPermissionMode: 'auto',
        agents: [{
          id: 'existing-agent',
          name: 'ExistingDisabledTeam',
          enabled: false,
          channels: [],
          heartbeat: { enabled: false, intervalMinutes: 180 },
          memoryAutoUpdate: {
            enabled: false,
            intervalHours: 48,
            queryThreshold: 5,
            updateWindowStart: '21:00',
            updateWindowEnd: '09:00',
          },
          memoryEvolution: { enabled: false },
        }],
      };

      const result = await handleTeamCreate(
        {
          name: 'ExistingDisabledTeam',
          workspacePath,
          templateSource: 'imported-team-bundle',
        },
        { homeDir: dataDir },
      );

      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({
        heartbeatEnabled: false,
        memoryAutoUpdateEnabled: false,
        memoryEvolutionEnabled: false,
      });
      expect(state.config.agents?.[0]).toMatchObject({
        id: 'existing-agent',
        enabled: false,
        heartbeat: { enabled: false, intervalMinutes: 180 },
        memoryAutoUpdate: { enabled: false, intervalHours: 48 },
        memoryEvolution: { enabled: false },
      });
      expect(state.projects[0].isAgent).toBeUndefined();
    });

    it('allows explicit --workspace-path pointing to a single-level child under <dataDir>/projects/<name>', async () => {
      state.projects = [];
      state.config = { defaultPermissionMode: 'auto', agents: [] };
      const dataDir = makeFakeDataDir();
      const explicitDir = join(dataDir, 'projects', 'CustomTeam');

      const res = await handleTeamCreate(
        {
          name: 'CustomTeam',
          workspacePath: explicitDir,
          permissionMode: 'dangerously-skip-permissions',
          templateSource: 'imported-team-bundle',
        },
        { homeDir: dataDir },
      );

      expect(res.success).toBe(true);
      expect(res.workspacePath).toBe(explicitDir);
      expect(existsSync(explicitDir)).toBe(true);
    });

    it('strictly blocks filesystem root, <dataDir>, <dataDir>/projects, private subdirs, traversal, multi-level nesting, and symlinks without leaving empty dirs', async () => {
      state.projects = [];
      state.config = { defaultPermissionMode: 'auto', agents: [] };
      const dataDir = makeFakeDataDir();
      const fsRoot = parse(dataDir).root;

      const blockedPaths = [
        fsRoot,
        dataDir,
        join(dataDir, 'projects'),
        join(dataDir, 'credentials'),
        join(dataDir, 'sessions'),
        join(dataDir, 'projects', '..', 'credentials'),
        join(dataDir, 'projects', 'nested', 'deep'),
      ];

      for (const badPath of blockedPaths) {
        const existedBefore = existsSync(badPath);
        const res = await handleTeamCreate(
          { name: 'EvilTeam', workspacePath: badPath },
          { homeDir: dataDir },
        );
        expect(res.success, `Expected rejection for ${badPath}`).toBe(false);
        expect(res.code, `Expected WORKSPACE_PATH_UNSAFE for ${badPath}`).toBe('WORKSPACE_PATH_UNSAFE');
        if (!existedBefore) {
          expect(existsSync(badPath), `Must not leave orphan dir for ${badPath}`).toBe(false);
        }
      }

      // Symlink / NTFS junction inside <dataDir>/projects pointing to private <dataDir>/credentials
      const credsDir = join(dataDir, 'credentials');
      const projectsDir = join(dataDir, 'projects');
      mkdirSync(credsDir, { recursive: true });
      mkdirSync(projectsDir, { recursive: true });
      const evilLink = join(projectsDir, 'evil-link');
      let linkCreated = false;
      try {
        symlinkSync(credsDir, evilLink, process.platform === 'win32' ? 'junction' : 'dir');
        linkCreated = true;
      } catch {
        // Ignore if environment forbids symlink/junction creation
      }
      if (process.platform === 'win32') {
        expect(linkCreated).toBe(true);
      }
      if (linkCreated) {
        const linkRes = await handleTeamCreate(
          { name: 'LinkEscape', workspacePath: evilLink },
          { homeDir: dataDir },
        );
        expect(linkRes.success).toBe(false);
        expect(linkRes.code).toBe('WORKSPACE_PATH_UNSAFE');
      }
    });

    it('rejects Windows namespace prefixes, UNC aliases, reserved/illegal names, and junction-aliased dataDir', () => {
      const dataDir = makeFakeDataDir();
      const normalizedWin = dataDir.replace(/\//g, '\\');
      const normalizedPosix = dataDir.replace(/\\/g, '/');
      const uncShareWin = normalizedWin.replace(/^([A-Za-z]):/, '$1$');
      const uncSharePosix = normalizedPosix.replace(/^([A-Za-z]):/, '$1$');

      const namespaceAndUncPaths = [
        `\\\\?\\${normalizedWin}\\credentials`,
        `\\\\.\\${normalizedWin}\\credentials`,
        `\\\\?\\${normalizedWin}`,
        `\\\\?\\${normalizedWin}\\projects`,
        `//?/${normalizedPosix}/credentials`,
        `//./${normalizedPosix}/credentials`,
        `\\\\localhost\\${uncShareWin}\\credentials`,
        `//localhost/${uncSharePosix}/credentials`,
        `\\/?/${normalizedPosix}/credentials`,
        `/\\?\\${normalizedWin}\\credentials`,
        `/\\localhost\\${uncShareWin}\\credentials`,
      ];
      for (const bad of namespaceAndUncPaths) {
        expect(() => validateWorkspaceForRegistration(bad, { requireExisting: false, dataDir })).toThrow(
          expect.objectContaining({ code: 'WORKSPACE_PATH_UNSAFE' }),
        );
      }

      // Reserved device names (including CONIN$/CONOUT$/space-before-dot) and illegal chars
      for (const badSegment of ['CONIN$', 'CONOUT$', 'CON .txt', 'bad:name', 'bad*name', 'bad?name']) {
        const badPath = join(dataDir, 'projects', badSegment);
        expect(() => validateWorkspaceForRegistration(badPath, { requireExisting: false, dataDir })).toThrow(
          expect.objectContaining({ code: 'WORKSPACE_PATH_UNSAFE' }),
        );
      }

      // Junction/symlink alias pointing to dataDir itself must still protect dataDir/credentials
      const aliasParent = mkdtempSync(join(tmpdir(), 'agenteam-datadir-alias-'));
      extraTempDirs.push(aliasParent);
      const aliasedDataDir = join(aliasParent, 'linked-agenteam');
      let aliasCreated = false;
      try {
        symlinkSync(dataDir, aliasedDataDir, process.platform === 'win32' ? 'junction' : 'dir');
        aliasCreated = true;
      } catch {
        // Ignore if environment forbids symlink creation on non-Windows
      }
      if (process.platform === 'win32') {
        expect(aliasCreated).toBe(true);
      }
      if (aliasCreated) {
        const credsViaReal = join(dataDir, 'credentials');
        mkdirSync(credsViaReal, { recursive: true });
        expect(() =>
          validateWorkspaceForRegistration(credsViaReal, {
            requireExisting: true,
            dataDir: aliasedDataDir,
          }),
        ).toThrow(expect.objectContaining({ code: 'WORKSPACE_PATH_UNSAFE' }));
      }
    });

    it('rolls back newly created workspace directory on downstream registration failure, while preserving pre-existing directories', async () => {
      state.projects = [];
      state.config = { defaultPermissionMode: 'auto', agents: [] };
      const dataDir = makeFakeDataDir();

      // Case A: Newly created directory must be cleaned up when registerWorkspace fails
      const newDir = join(dataDir, 'projects', 'RollbackTeam');
      state.failProjectOnce = true;
      const failNew = await handleTeamCreate(
        { name: 'RollbackTeam', workspacePath: newDir },
        { homeDir: dataDir },
      );
      expect(failNew.success).toBe(false);
      expect(existsSync(newDir)).toBe(false);

      // Case B: Pre-existing directory must NOT be deleted when registration fails
      const existingDir = join(dataDir, 'projects', 'PreExistingTeam');
      mkdirSync(existingDir, { recursive: true });
      const sentinelFile = join(existingDir, 'keep.txt');
      writeFileSync(sentinelFile, 'do not delete', 'utf8');
      state.failProjectOnce = true;
      const failExisting = await handleTeamCreate(
        { name: 'PreExistingTeam', workspacePath: existingDir },
        { homeDir: dataDir },
      );
      expect(failExisting.success).toBe(false);
      expect(existsSync(existingDir)).toBe(true);
      expect(existsSync(sentinelFile)).toBe(true);
    });

    it('accepts default ~/.agenteam/projects/<name> lexically while rejecting ~/.agenteam/projects, private subdirs, and Windows reserved names', () => {
      const realDataDir = resolve(homedir(), '.agenteam');
      const allowed = join(realDataDir, 'projects', 'NonExistentSafeTeam-v0814');
      expect(validateWorkspaceForRegistration(allowed, { requireExisting: false })).toBe(allowed);

      for (const unsafe of [
        realDataDir,
        join(realDataDir, 'projects'),
        join(realDataDir, 'credentials'),
        join(realDataDir, 'sessions-v2'),
        join(realDataDir, 'projects', '..', 'hub'),
        join(realDataDir, 'projects', 'a', 'b'),
        join(realDataDir, 'projects', 'CON'),
      ]) {
        expect(() => validateWorkspaceForRegistration(unsafe, { requireExisting: false })).toThrow(
          expect.objectContaining({ code: 'WORKSPACE_PATH_UNSAFE' }),
        );
      }
    });
  });
});
