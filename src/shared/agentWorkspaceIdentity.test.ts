import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  buildAgentForProject,
  reconcileAgentWorkspaceIdentities,
  resolveAgentWorkspaceProjections,
  resolveAgentWorkspaceClaimConflict,
  type AgentWorkspaceAgentRecord,
  type AgentWorkspaceProjectRecord,
} from './agentWorkspaceIdentity';
import type { Project } from './config-types';
import {
  DEFAULT_HEARTBEAT_CONFIG,
  DEFAULT_MEMORY_AUTO_UPDATE_CONFIG,
  DEFAULT_MEMORY_EVOLUTION_CONFIG,
} from './types/im';

const compatibilityFixture = JSON.parse(readFileSync(
  new URL('./fixtures/agent-workspace-compatibility.json', import.meta.url),
  'utf8',
)) as {
  projects: TestProject[];
  agents: TestAgent[];
  expectedProjections: Array<{
    agentId: string;
    workspacePath: string;
    association: string;
  }>;
};

interface TestProject extends AgentWorkspaceProjectRecord {
  hidden?: boolean;
  archivedAt?: string;
}

interface TestAgent extends AgentWorkspaceAgentRecord {
  name: string;
  enabled: boolean;
}

function project(id: string, path: string, agentId?: string): TestProject {
  return { id, name: id, path, agentId };
}

function agent(id: string, workspacePath?: string, enabled = false): TestAgent {
  return { id, name: id, enabled, ...(workspacePath ? { workspacePath } : {}) } as TestAgent;
}

function reconcile(projects: TestProject[], agents: TestAgent[]) {
  let nextId = 0;
  return reconcileAgentWorkspaceIdentities(projects, agents, {
    buildAgent: (_source, requestedId) => agent(requestedId ?? `created-${++nextId}`),
  });
}

describe('explicit Agent claim conflict choice', () => {
  const projects = [project('keep', '/moved', 'shared'),
    { ...project('split', '/old', 'shared'), hidden: true, archivedAt: '2026-01-01' },
    project('unrelated', '/unrelated')];
  const agents = [agent('shared', '/old', true)];
  const choice = { agentId: 'shared', keepProjectId: 'keep', expectedClaims: projects.slice(0, 2).map(({ id, path }) => ({ id, path })) };
  const options = { buildAgent: (_p: TestProject, id?: string) => agent(id ?? 'independent') };

  it('preserves the keeper and metadata, and never repairs unrelated Projects', () => {
    const result = resolveAgentWorkspaceClaimConflict(projects, agents, choice, options);
    expect(result.projects.map(p => p.agentId)).toEqual(['shared', 'independent', undefined]);
    expect(result.projects[1]).toMatchObject({ hidden: true, archivedAt: '2026-01-01' });
    expect(result.agents[0]).toBe(agents[0]);
    expect(result.createdAgentIds).toEqual(['independent']);
    expect(result.diagnostics).toEqual([]);
    expect(projects[1].agentId).toBe('shared');
  });

  it('rejects a changed selection, repeated request and unrelated corruption in the same group', () => {
    expect(() => resolveAgentWorkspaceClaimConflict(projects, agents, { ...choice, keepProjectId: 'unrelated' }, options)).toThrow('Refresh');
    expect(() => resolveAgentWorkspaceClaimConflict(projects.map(p => p.id === 'split' ? { ...p, path: '/changed' } : p), agents, choice, options)).toThrow('Refresh');
    const repaired = resolveAgentWorkspaceClaimConflict(projects, agents, choice, options);
    expect(() => resolveAgentWorkspaceClaimConflict(repaired.projects, repaired.agents, choice, options)).toThrow('Refresh');
    expect(() => resolveAgentWorkspaceClaimConflict(projects, [...agents, agent('shared')], choice, options)).toThrow('Refresh');
  });

  it('reserves claims outside the repair group while allowing existing independent legacy identity', () => {
    const result = resolveAgentWorkspaceClaimConflict(projects, [...agents, agent('legacy', '/old')], choice, options);
    expect(result.projects[1].agentId).toBe('legacy');
    expect(result.createdAgentIds).toEqual([]);
  });
});

describe('reconcileAgentWorkspaceIdentities', () => {
  it('projects existing identities without births when no builder is supplied', () => {
    const projects = [project('legacy', '/legacy', 'stale'), project('missing', '/missing', 'unborn')];
    const agents = [agent('first', '/legacy', true), agent('extra', '/legacy')];
    const result = reconcileAgentWorkspaceIdentities(projects, agents, {});
    expect(result.projects[0]).toMatchObject({ agentId: 'first', isAgent: true });
    expect(result.projects[1]).toEqual(projects[1]);
    expect(result.createdAgentIds).toEqual([]);
    expect(result.agents).toEqual(agents);
    expect(result.identities.map(item => item.agentId)).toEqual(['first']);
    expect(projects[0].agentId).toBe('stale');
    expect(projects[0].isAgent).toBeUndefined();
  });

  it('shares explicit claim and conflict decisions with maintenance when projecting without births', () => {
    const projects = [
      project('legacy', '/legacy'), project('owner', '/moved', 'reserved'),
      project('conflict-a', '/a', 'shared'), project('conflict-b', '/b', 'shared'),
    ];
    const agents = [agent('reserved', '/legacy'), agent('available', '/legacy'), agent('shared')];
    const projection = reconcileAgentWorkspaceIdentities(projects, agents, {});
    const maintenance = reconcile(projects, agents);
    expect(projection.projects).toEqual(maintenance.projects);
    expect(projection.diagnostics).toEqual(maintenance.diagnostics);
    expect(projection.projects.map(item => item.agentId)).toEqual(['available', 'reserved', 'shared', 'shared']);
    expect(projection.identities.map(item => item.projectId)).toEqual(['legacy', 'owner']);
    expect(projection.createdAgentIds).toEqual([]);
  });

  it('retains workspace conflict evidence from an unselectable Project', () => {
    const projects = [project('', '/same', 'bad'), project('ambiguous', '/same', 'affected'), project('healthy', '/healthy', 'good')];
    const agents = [agent('bad'), agent('affected'), agent('good')];
    for (const result of [reconcile(projects, agents), resolveAgentWorkspaceProjections(projects, agents)]) {
      expect(result.agentProjections.map(item => item.agentId)).toEqual(['good']);
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'DUPLICATE_PROJECT_WORKSPACE', projectIds: ['', 'ambiguous'] }));
    }
    expect(reconcile(projects, agents).projects).toEqual(projects);
    expect(reconcile(projects, agents).agents).toEqual(agents);
  });

  it('isolates a missing Agent id without changing the row or hiding healthy identities', () => {
    const bad = { name: 'historical row', enabled: false } as TestAgent;
    const result = reconcile([project('healthy', '/healthy', 'good')], [agent('good'), bad]);
    expect(result.identities.map(item => item.agentId)).toEqual(['good']);
    expect(result.agents).toContain(bad);
    expect(result.changed).toBe(false);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'INVALID_AGENT_IDENTITY' }));
  });

  it('isolates duplicate IDs in both read-only and repairing projections without choosing a winner', () => {
    const projects = [project('bad-project', '/bad', 'duplicate'), project('healthy', '/healthy', 'good')];
    const agents = [agent('duplicate'), agent('duplicate'), agent('good')];
    for (const result of [reconcile(projects, agents), resolveAgentWorkspaceProjections(projects, agents)]) {
      expect(result.agentProjections.map(item => item.agentId)).toEqual(['good']);
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'DUPLICATE_AGENT_ID', agentIds: ['duplicate'], projectIds: ['bad-project'] }));
    }
    expect(reconcile(projects, agents).createdAgentIds).toEqual([]);
  });

  it('does not let unrelated legacy evidence override a healthy explicit Project claim', () => {
    const bad = { name: 'old row', workspacePath: '/healthy' } as unknown as TestAgent;
    const result = reconcile([project('healthy', '/healthy', 'good')], [agent('good'), bad]);
    expect(result.identities.map(item => item.agentId)).toEqual(['good']);
    expect(result.changed).toBe(false);
  });

  it('does not recreate an Agent claimed by both an invalid and a valid Project', () => {
    const result = reconcile([project('bad', '', 'shared'), project('other', '/other', 'shared'), project('healthy', '/healthy', 'good')], [agent('shared'), agent('good')]);
    expect(result.identities.map(item => item.agentId)).toEqual(['good']);
    expect(result.createdAgentIds).toEqual([]);
  });

  it('preserves a missing-id legacy row and its associated project without inventing a replacement', () => {
    const bad = { name: 'historical row', enabled: true, workspacePath: '/bad' } as unknown as TestAgent;
    const result = reconcile([project('bad-project', '/bad'), project('healthy', '/healthy', 'good')], [bad, agent('good')]);
    expect(result.identities.map(item => item.agentId)).toEqual(['good']);
    expect(result.createdAgentIds).toEqual([]);
    expect(result.projects[0].agentId).toBeUndefined();
    expect(result.agents[0]).toBe(bad);
  });

  it.each(['missing-id', 'missing-path', 'duplicate-id'])('isolates %s Projects while retaining their source rows', kind => {
    const invalid = project(kind === 'missing-id' ? '' : 'bad', kind === 'missing-path' ? '' : '/bad', 'bad-agent');
    const projects = [invalid, ...(kind === 'duplicate-id' ? [project('bad', '/other', 'other-agent')] : []), project('healthy', '/healthy', 'good')];
    const agents = [agent('bad-agent'), agent('other-agent'), agent('good')];
    const result = reconcile(projects, agents);
    expect(result.identities.map(item => item.agentId)).toEqual(['good']);
    expect(result.projects).toEqual(projects);
    expect(result.agents).toEqual(agents);
    expect(result.createdAgentIds).toEqual([]);
  });

  it('matches the shared TS/Rust compatibility projection fixture', () => {
    const result = resolveAgentWorkspaceProjections(
      compatibilityFixture.projects,
      compatibilityFixture.agents,
    );

    expect(result.agentProjections.map(({ agentId, workspacePath, association }) => ({
      agentId,
      workspacePath,
      association,
    }))).toEqual(compatibilityFixture.expectedProjections);
  });

  it('creates and links the one required Agent identity without mutating its inputs', () => {
    const projects = [project('project-1', '/work/one')];
    const agents: TestAgent[] = [];

    const result = reconcile(projects, agents);

    expect(result.changed).toBe(true);
    expect(result.createdAgentIds).toEqual(['created-1']);
    expect(result.projects[0]).toMatchObject({
      agentId: 'created-1',
    });
    expect(result.projects[0].isAgent).toBeUndefined();
    expect(result.agents[0]).not.toHaveProperty('workspacePath');
    expect(result.identities[0]).toMatchObject({
      projectId: 'project-1',
      agentId: 'created-1',
      workspacePath: '/work/one',
    });
    expect(projects[0].agentId).toBeUndefined();
    expect(agents).toEqual([]);
  });

  it('repairs a stale link from the first canonical workspace match', () => {
    const result = reconcile(
      [project('project-1', 'C:\\Users\\Me\\Workspace', 'missing-agent')],
      [
        agent('agent-first', 'c:/users/me/workspace/'),
        agent('agent-second', 'C:\\USERS\\ME\\WORKSPACE'),
      ],
    );

    expect(result.createdAgentIds).toEqual([]);
    expect(result.relinkedProjectIds).toEqual(['project-1']);
    expect(result.projects[0].agentId).toBe('agent-first');
  });

  it('uses a valid explicit link before legacy path evidence and projects extras through Project.path', () => {
    const result = reconcile(
      [project('project-1', '/work/moved', 'agent-linked')],
      [
        agent('agent-extra', '/work/moved'),
        agent('agent-linked', '/work/old-location'),
      ],
    );

    expect(result.identities[0]).toMatchObject({
      agentId: 'agent-linked',
      workspacePath: '/work/moved',
    });
    expect(result.projects[0].agentId).toBe('agent-linked');
    expect(result.agentProjections).toEqual(expect.arrayContaining([
      expect.objectContaining({
        agentId: 'agent-extra',
        association: 'legacy-project',
        workspacePath: '/work/moved',
        canMutateProjectLifecycle: false,
      }),
      expect.objectContaining({
        agentId: 'agent-linked',
        association: 'project-linked',
        workspacePath: '/work/moved',
        canMutateProjectLifecycle: true,
      }),
    ]));
  });

  it('preserves orphan Agents and exposes their old path only through compatibility projection', () => {
    const orphan = agent('orphan', '/work/orphan');
    const result = reconcile([project('project-1', '/work/one')], [orphan]);

    expect(result.agents.map(item => item.id)).toEqual(['orphan', 'created-1']);
    expect(result.identities.map(item => item.agentId)).toEqual(['created-1']);
    expect(result.agentProjections).toContainEqual(expect.objectContaining({
      agentId: 'orphan',
      association: 'legacy-orphan',
      workspacePath: '/work/orphan',
      canMutateProjectLifecycle: false,
    }));
  });

  it('reuses a stale id when no legacy Agent matches', () => {
    const result = reconcile(
      [project('project-1', '/work/one', 'stale-agent-id')],
      [],
    );

    expect(result.projects[0].agentId).toBe('stale-agent-id');
    expect(result.createdAgentIds).toEqual(['stale-agent-id']);
    expect(result.agents[0]).toEqual(expect.objectContaining({ id: 'stale-agent-id' }));
    expect(result.agents[0]).not.toHaveProperty('workspacePath');
  });

  it('isolates duplicate canonical Project workspaces while preserving healthy identities', () => {
    const result = reconcile(
      [
        project('project-1', 'D:\\Work'),
        project('project-2', 'd:/work/'),
        project('project-healthy', '/healthy', 'agent-healthy'),
      ],
      [agent('agent-healthy', '/healthy')],
    );

    expect(result.identities.map(identity => identity.projectId)).toEqual(['project-healthy']);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'DUPLICATE_PROJECT_WORKSPACE',
      projectIds: ['project-1', 'project-2'],
    }));
  });

  it('isolates duplicate explicit Agent claims while preserving healthy identities', () => {
    const result = reconcile(
      [
        project('project-one', '/one', 'agent-one'),
        project('project-two', '/two', 'agent-one'),
        project('project-healthy', '/healthy', 'agent-healthy'),
      ],
      [agent('agent-one', '/one'), agent('agent-healthy', '/healthy')],
    );

    expect(result.identities.map(identity => identity.projectId)).toEqual(['project-healthy']);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'AGENT_ASSIGNED_TO_MULTIPLE_PROJECTS',
      agentIds: ['agent-one'],
      projectIds: ['project-one', 'project-two'],
    }));
  });

  it('keeps hidden and archived Projects in the identity invariant', () => {
    const projects = [
      { ...project('hidden', '/work/hidden'), hidden: true },
      { ...project('archived', '/work/archived'), archivedAt: '2026-08-01T00:00:00.000Z' },
    ];
    const result = reconcile(projects, []);

    expect(result.identities).toHaveLength(2);
    expect(result.projects.every(item => item.agentId)).toBe(true);
  });

  it('only promotes the legacy isAgent projection for enabled Agents', () => {
    const result = reconcile(
      [project('disabled-project', '/disabled'), project('enabled-project', '/enabled')],
      [agent('disabled-agent', '/disabled'), agent('enabled-agent', '/enabled', true)],
    );

    expect(result.projects[0].isAgent).toBeUndefined();
    expect(result.projects[1].isAgent).toBe(true);
  });
});

describe('buildAgentForProject proactive defaults', () => {
  function buildSource(overrides: Partial<Project> = {}): Project {
    return {
      id: 'project-1',
      name: 'workspace',
      path: '/work/workspace',
      providerId: null,
      permissionMode: null,
      ...overrides,
    };
  }

  it('enables proactive Agent mode and all three child features when no defaults are passed', () => {
    const agent = buildAgentForProject(buildSource(), { agentId: 'agent-1' });

    expect(agent.enabled).toBe(true);
    expect(agent.heartbeat).toEqual(DEFAULT_HEARTBEAT_CONFIG);
    expect(agent.memoryAutoUpdate).toEqual(DEFAULT_MEMORY_AUTO_UPDATE_CONFIG);
    expect(agent.memoryEvolution).toEqual(DEFAULT_MEMORY_EVOLUTION_CONFIG);
  });

  it('respects explicit disabled master and child defaults', () => {
    const disabledMaster = buildAgentForProject(buildSource(), {
      agentId: 'agent-1',
      agentDefaults: { enabled: false },
    });
    expect(disabledMaster.enabled).toBe(false);
    expect(disabledMaster.heartbeat).toBeUndefined();
    expect(disabledMaster.memoryAutoUpdate).toBeUndefined();
    expect(disabledMaster.memoryEvolution).toBeUndefined();

    const disabledChild = buildAgentForProject(buildSource(), {
      agentId: 'agent-2',
      agentDefaults: { enabled: true, memoryAutoUpdate: { ...DEFAULT_MEMORY_AUTO_UPDATE_CONFIG, enabled: false } },
    });
    expect(disabledChild.enabled).toBe(true);
    expect(disabledChild.memoryAutoUpdate).toMatchObject({ enabled: false });
    expect(disabledChild.heartbeat?.enabled).toBe(true);
    expect(disabledChild.memoryEvolution?.enabled).toBe(true);
  });

  it('keeps an archived workspace disabled by default', () => {
    const archived = buildAgentForProject(buildSource({ archivedAt: '2026-08-01T00:00:00.000Z' }), {
      agentId: 'agent-archived',
    });
    expect(archived.enabled).toBe(false);
    expect(archived.heartbeat).toBeUndefined();
    expect(archived.memoryAutoUpdate).toBeUndefined();
    expect(archived.memoryEvolution).toBeUndefined();
  });

  it('creates an enabled Agent and promotes isAgent when reconciling a new workspace', () => {
    const freshProjects: TestProject[] = [{ id: 'fresh', name: 'Fresh', path: '/fresh' }];
    const result = reconcileAgentWorkspaceIdentities(
      freshProjects,
      [] as TestAgent[],
      {
        buildAgent: (source, requestedAgentId) =>
          buildAgentForProject(source as unknown as Project, { agentId: requestedAgentId }) as unknown as TestAgent,
      },
    );

    expect(result.createdAgentIds).toHaveLength(1);
    expect(result.projects[0]).toMatchObject({ isAgent: true });
    expect(result.projects[0].agentId).toBe(result.createdAgentIds[0]);
    expect(result.agents[0]).toMatchObject({
      enabled: true,
      heartbeat: expect.objectContaining({ enabled: true }),
      memoryAutoUpdate: expect.objectContaining({ enabled: true }),
      memoryEvolution: expect.objectContaining({ enabled: true }),
    });
  });

  it('never re-enables an existing explicitly disabled Agent during reconciliation', () => {
    const existing = {
      id: 'existing',
      name: 'Existing',
      enabled: false,
      channels: [],
      heartbeat: { enabled: false, intervalMinutes: 180 },
      memoryAutoUpdate: { ...DEFAULT_MEMORY_AUTO_UPDATE_CONFIG, enabled: false },
      memoryEvolution: { enabled: false },
    };
    const linkedProjects: TestProject[] = [{ id: 'linked', name: 'Linked', path: '/linked', agentId: 'existing' }];
    const result = reconcileAgentWorkspaceIdentities(
      linkedProjects,
      [existing] as unknown as TestAgent[],
      {
        buildAgent: (source, requestedAgentId) =>
          buildAgentForProject(source as unknown as Project, { agentId: requestedAgentId }) as unknown as TestAgent,
      },
    );

    expect(result.changed).toBe(false);
    expect(result.createdAgentIds).toEqual([]);
    expect(result.agents[0]).toMatchObject({ enabled: false, heartbeat: { enabled: false } });
    expect(result.projects[0].isAgent).toBeUndefined();
  });
});
