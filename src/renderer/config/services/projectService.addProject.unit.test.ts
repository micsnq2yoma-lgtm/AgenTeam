import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Project } from '../types';

const state = vi.hoisted(() => ({
  projects: [] as Project[],
  archive: null as unknown,
  writes: 0,
  archiveWrites: 0,
}));

vi.mock('./configStore', () => ({
  isBrowserDevMode: () => false,
  withProjectsLock: <T>(fn: () => Promise<T>) => fn(),
  ensureConfigDir: async () => undefined,
  getConfigDir: async () => '/cfg',
  PROJECTS_FILE: 'projects.json',
  safeLoadJson: async (path: string, validate?: (data: unknown) => boolean) => {
    const data = path.endsWith('removed-project-identities.json') ? state.archive : state.projects;
    if (data === null || data === undefined) return null;
    if (validate && !validate(data)) return null;
    return structuredClone(data);
  },
  safeWriteJson: async (path: string, data: unknown) => {
    if (path.endsWith('removed-project-identities.json')) {
      state.archiveWrites += 1;
      state.archive = structuredClone(data);
      return;
    }
    state.writes += 1;
    state.projects = structuredClone(data) as Project[];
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

import {
  addProject,
  findBlockingProject,
  patchProject,
  ProjectAlreadyExistsError,
  ProjectDisplayNameConflictError,
  updateProject,
} from './projectService';

function project(overrides: Partial<Project> & Pick<Project, 'id' | 'path'>): Project {
  return {
    name: overrides.path.split('/').pop() ?? 'p',
    lastOpened: '2026-01-01T00:00:00.000Z',
    providerId: null,
    permissionMode: null,
    ...overrides,
  };
}

describe('addProject create-only policy', () => {
  beforeEach(() => {
    state.projects = [];
    state.archive = null;
    state.writes = 0;
    state.archiveWrites = 0;
  });

  it('rejects an active workspace without touching any field', async () => {
    const existing = project({ id: 'a', path: '/work/app', displayName: 'Old', icon: 'fox' });
    state.projects = [existing];

    const error = await addProject('/work/app', { notification: 'deferred', onExisting: 'reject' }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ProjectAlreadyExistsError);
    expect((error as ProjectAlreadyExistsError).archived).toBe(false);
    expect((error as ProjectAlreadyExistsError).project.id).toBe('a');
    expect(state.writes).toBe(0);
    expect(state.projects).toEqual([existing]);
  });

  it('rejects an archived workspace and reports it as archived', async () => {
    state.projects = [project({ id: 'a', path: '/work/app', archivedAt: '2026-02-01T00:00:00.000Z' })];

    const error = await addProject('/work/app', { notification: 'deferred', onExisting: 'reject' }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ProjectAlreadyExistsError);
    expect((error as ProjectAlreadyExistsError).archived).toBe(true);
    expect(state.writes).toBe(0);
  });

  it('treats a hidden (soft-deleted) workspace as absent', async () => {
    state.projects = [project({ id: 'a', path: '/work/app', hidden: true })];

    const result = await addProject('/work/app', { notification: 'deferred', onExisting: 'reject' });

    expect(result.id).toBe('a');
    expect(state.writes).toBe(1);
  });

  it('keeps the default reuse behavior for other callers', async () => {
    state.projects = [project({ id: 'a', path: '/work/app' })];

    const result = await addProject('/work/app', { notification: 'deferred' });

    expect(result.id).toBe('a');
    expect(state.writes).toBe(1);
    expect(state.projects[0].lastOpened).not.toBe('2026-01-01T00:00:00.000Z');
  });

  it('creates a new workspace when the path is free', async () => {
    const result = await addProject('/work/new', { notification: 'deferred', onExisting: 'reject' });

    expect(result.path).toBe('/work/new');
    expect(state.projects.map((p) => p.path)).toEqual(['/work/new']);
  });

  it('rejects creating a project whose displayName duplicates an existing or archived project', async () => {
    state.projects = [
      project({ id: 'a', path: '/work/a', displayName: '日常项目' }),
      project({ id: 'b', path: '/work/b', displayName: 'Archived One', archivedAt: '2026-02-01T00:00:00.000Z' }),
    ];

    const err1 = await addProject('/work/c', {
      notification: 'deferred',
      onExisting: 'reject',
      displayName: '  日常项目 ',
    }).catch((e: unknown) => e);
    expect(err1).toBeInstanceOf(ProjectDisplayNameConflictError);
    expect((err1 as ProjectDisplayNameConflictError).archived).toBe(false);

    const err2 = await addProject('/work/d', {
      notification: 'deferred',
      onExisting: 'reject',
      displayName: 'archived one',
    }).catch((e: unknown) => e);
    expect(err2).toBeInstanceOf(ProjectDisplayNameConflictError);
    expect((err2 as ProjectDisplayNameConflictError).archived).toBe(true);
    expect(state.writes).toBe(0);
  });
});

describe('project displayName uniqueness on update/patch', () => {
  beforeEach(() => {
    state.projects = [];
    state.archive = null;
    state.writes = 0;
    state.archiveWrites = 0;
  });

  it('rejects renaming via patchProject or updateProject to another project displayName', async () => {
    const p1 = project({ id: 'a', path: '/work/a', displayName: 'Alpha' });
    const p2 = project({ id: 'b', path: '/work/b', displayName: 'Beta' });
    state.projects = [p1, p2];

    await expect(patchProject('b', { displayName: ' alpha ' }))
      .rejects.toBeInstanceOf(ProjectDisplayNameConflictError);
    await expect(updateProject({ ...p2, displayName: 'ALPHA' }))
      .rejects.toBeInstanceOf(ProjectDisplayNameConflictError);
    expect(state.writes).toBe(0);
  });

  it('keeps legacy duplicate-named projects editable for unrelated fields and allows reusing hidden project names', async () => {
    const legacyA = project({ id: 'a', path: '/work/a', displayName: 'Legacy' });
    const legacyB = project({ id: 'b', path: '/work/b', displayName: 'Legacy' });
    const hiddenC = project({ id: 'c', path: '/work/c', displayName: 'Removed', hidden: true });
    state.projects = [legacyA, legacyB, hiddenC];

    const patched = await patchProject('b', { icon: 'fox' });
    expect(patched?.icon).toBe('fox');

    const renamed = await patchProject('b', { displayName: 'Removed' });
    expect(renamed?.displayName).toBe('Removed');
  });
});

describe('findBlockingProject', () => {
  it('matches canonical path identity and ignores hidden projects', () => {
    const active = project({ id: 'a', path: '/work/app' });
    const hidden = project({ id: 'b', path: '/work/old', hidden: true });

    expect(findBlockingProject([active, hidden], '/work/app/')).toBe(active);
    expect(findBlockingProject([active, hidden], '/work/old')).toBeUndefined();
  });
});
