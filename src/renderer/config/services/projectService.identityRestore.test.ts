import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Project } from '../types';
import type { AgentConfig } from '../../../shared/types/agent';

const state = vi.hoisted(() => ({
  files: new Map<string, unknown>(),
}));

vi.mock('./configStore', () => ({
  isBrowserDevMode: () => false,
  withProjectsLock: <T>(fn: () => Promise<T>) => fn(),
  ensureConfigDir: async () => undefined,
  getConfigDir: async () => '/cfg',
  PROJECTS_FILE: 'projects.json',
  safeLoadJson: async (path: string, validate?: (data: unknown) => boolean) => {
    const data = state.files.get(path);
    if (data === undefined) return null;
    if (validate && !validate(data)) return null;
    return structuredClone(data);
  },
  safeWriteJson: async (path: string, data: unknown) => {
    state.files.set(path, structuredClone(data));
  },
}));

vi.mock('./configEvents', () => ({ notifyConfigChanged: vi.fn() }));

vi.mock('@/utils/browserMock', () => ({
  mockLoadProjects: vi.fn(() => []),
  mockSaveProjects: vi.fn(),
  mockAddProject: vi.fn(),
}));

vi.mock('@tauri-apps/api/path', () => ({
  join: async (...parts: string[]) => parts.join('/'),
  basename: async (path: string) => path.split('/').filter(Boolean).pop() ?? '',
}));

import { addProject, loadProjects, removeOrHideProject } from './projectService';
import {
  createTeamOwnershipContext,
  filterTeamEmployeeSessions,
  isEmployeeOwnedByTeam,
  isOrphanedTeamSession,
  isSessionOwnedByTeam,
} from '../../../shared/teamOwnership';
import { reconcileAgentWorkspaceIdentities } from '../../../shared/agentWorkspaceIdentity';

const PROJECTS_PATH = '/cfg/projects.json';
const ARCHIVE_PATH = '/cfg/removed-project-identities.json';

function seedFiles(projects: Project[], archive?: unknown) {
  state.files.set(PROJECTS_PATH, projects);
  if (archive === undefined) state.files.delete(ARCHIVE_PATH);
  else state.files.set(ARCHIVE_PATH, archive);
}

describe('external workspace remove -> reimport identity restore', () => {
  beforeEach(() => {
    state.files.clear();
  });

  it('restores the original project/agent identity and keeps employees, sessions, tasks and config attached', async () => {
    const original: Project = {
      id: 'proj-original',
      agentId: 'agent-original',
      isAgent: true,
      name: 'TeamA',
      displayName: 'My Team A',
      path: '/Users/me/External/TeamA',
      icon: 'fox',
      providerId: 'prov-1',
      permissionMode: 'fullAgency',
      lastOpened: '2026-01-01T00:00:00.000Z',
    };
    const agents: AgentConfig[] = [{
      id: 'agent-original',
      name: 'My Team A',
      enabled: true,
      channels: [],
      providerId: 'prov-1',
    }];
    const employees = [
      {
        id: 'emp-1',
        teamAgentId: 'agent-original',
        activeSessionId: 'sess-active',
        archivedSessionIds: ['sess-archived'],
      },
    ];
    const sessions = [
      { id: 'sess-active', agentDir: original.path, agentId: 'agent-original', employeeId: 'emp-1' },
      { id: 'sess-archived', agentDir: original.path, agentId: 'agent-original' },
    ];
    const tasks = [{ id: 'task-1', workspaceId: 'agent-original' }];
    seedFiles([original]);

    // 1. Remove from list only (external folder is preserved on disk).
    const removal = await removeOrHideProject(original.id, { preserveIdentity: true });
    expect(removal?.action).toBe('removed');
    expect(await loadProjects()).toEqual([]);
    expect(state.files.get(ARCHIVE_PATH)).toMatchObject({
      version: 1,
      entries: [{
        path: original.path,
        project: expect.objectContaining({ id: 'proj-original', agentId: 'agent-original' }),
      }],
    });

    // 2. Re-import the same directory: original project + agent identity restored.
    const reimported = await addProject(original.path, { notification: 'deferred', onExisting: 'reject' });
    expect(reimported.id).toBe('proj-original');
    expect(reimported.agentId).toBe('agent-original');
    expect(reimported.displayName).toBe('My Team A');
    expect(reimported.icon).toBe('fox');
    expect(reimported.providerId).toBe('prov-1');
    expect(reimported.permissionMode).toBe('fullAgency');
    expect(reimported.path).toBe(original.path);
    expect(reimported.lastOpened).not.toBe(original.lastOpened);
    expect(state.files.get(ARCHIVE_PATH)).toEqual({ version: 1, entries: [] });

    const projects = await loadProjects();
    expect(projects.map((p) => p.id)).toEqual(['proj-original']);

    // 3. Config reconciliation keeps the existing AgentConfig (no new UUID).
    const reconciled = reconcileAgentWorkspaceIdentities(projects, agents, {});
    expect(reconciled.createdAgentIds).toEqual([]);
    expect(reconciled.relinkedProjectIds).toEqual([]);
    expect(reconciled.agents.map((agent) => agent.id)).toEqual(['agent-original']);

    // 4. Existing employees, sessions and tasks still belong to the restored team.
    const context = createTeamOwnershipContext(projects, employees);
    for (const session of sessions) {
      expect(isOrphanedTeamSession(session, context)).toBe(false);
      expect(isSessionOwnedByTeam(session, projects[0], context)).toBe(true);
    }
    expect(isEmployeeOwnedByTeam(employees[0], projects[0])).toBe(true);
    expect(filterTeamEmployeeSessions(sessions, employees, 'agent-original')).toHaveLength(2);
    expect(reconciled.agents.find((agent) => agent.id === reimported.agentId)).toEqual(agents[0]);
    expect(tasks.filter((task) => task.workspaceId === reimported.agentId).map((task) => task.id)).toEqual(['task-1']);
  });

  it('purges archived identity mappings when removing for a fresh team cleanup', async () => {
    const oldProject: Project = {
      id: 'old-project',
      agentId: 'old-agent',
      name: 'TeamA',
      path: '/Users/me/.agenteam/projects/TeamA',
      lastOpened: '2026-01-01T00:00:00.000Z',
      providerId: null,
      permissionMode: null,
    };
    const unrelated = {
      path: '/Users/me/External/Other',
      project: {
        id: 'keep-project',
        agentId: 'keep-agent',
        name: 'Other',
        path: '/Users/me/External/Other',
        lastOpened: '2026-01-01T00:00:00.000Z',
        providerId: null,
        permissionMode: null,
      },
    };
    seedFiles([oldProject], {
      version: 1,
      entries: [
        { path: oldProject.path, project: oldProject },
        unrelated,
      ],
    });

    await removeOrHideProject(oldProject.id, { preserveIdentity: false });

    expect(state.files.get(ARCHIVE_PATH)).toEqual({ version: 1, entries: [unrelated] });

    const fresh = await addProject(oldProject.path, { notification: 'deferred', onExisting: 'reject' });
    expect(fresh.id).not.toBe('old-project');
    expect(fresh.agentId).toBeUndefined();
  });

  it('does not mint a duplicate identity when the archived project id conflicts with a live project', async () => {
    const archivedProject: Project = {
      id: 'proj-archived',
      agentId: 'agent-archived',
      name: 'TeamA',
      path: '/Users/me/External/TeamA',
      lastOpened: '2026-01-01T00:00:00.000Z',
      providerId: null,
      permissionMode: null,
    };
    const liveConflict: Project = {
      id: 'proj-other',
      agentId: 'agent-archived',
      name: 'Other',
      path: '/Users/me/External/Other',
      lastOpened: '2026-01-01T00:00:00.000Z',
      providerId: null,
      permissionMode: null,
    };
    seedFiles([liveConflict], {
      version: 1,
      entries: [{ path: archivedProject.path, project: archivedProject }],
    });

    const reimported = await addProject(archivedProject.path, { notification: 'deferred', onExisting: 'reject' });
    expect(reimported.id).not.toBe('proj-archived');
    expect(reimported.agentId).toBeUndefined();
    expect(state.files.get(ARCHIVE_PATH)).toEqual({ version: 1, entries: [] });
  });
});
