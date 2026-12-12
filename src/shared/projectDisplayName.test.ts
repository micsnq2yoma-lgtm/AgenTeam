import { describe, expect, it } from 'vitest';
import {
  findProjectWithDuplicateDisplayName,
  normalizeProjectDisplayName,
  resolveProjectDisplayName,
  resolveTeamDisplayName,
  suggestUniqueProjectDisplayName,
} from './projectDisplayName';

const makeProject = (overrides: {
  id: string;
  name: string;
  displayName?: string;
  hidden?: boolean;
  internal?: boolean;
}) => overrides;

describe('projectDisplayName', () => {
  it('resolves displayName over name and normalizes case and surrounding whitespace', () => {
    expect(resolveProjectDisplayName({ name: 'folder', displayName: '  My App  ' })).toBe('My App');
    expect(resolveProjectDisplayName({ name: '  folder  ', displayName: '   ' })).toBe('folder');
    expect(normalizeProjectDisplayName('  Daily Project  ')).toBe('daily project');
  });

  it('detects duplicates case-insensitively, includes archived projects, ignores hidden/internal, and excludes self', () => {
    const projects = [
      makeProject({ id: 'p1', name: 'daily', displayName: '日常项目' }),
      makeProject({ id: 'p2', name: 'App' }),
      makeProject({ id: 'p3', name: 'gone', displayName: 'Deleted', hidden: true }),
      makeProject({ id: 'p4', name: 'sys', displayName: 'Internal', internal: true }),
    ];

    expect(findProjectWithDuplicateDisplayName(projects, ' 日常项目 ')?.id).toBe('p1');
    expect(findProjectWithDuplicateDisplayName(projects, 'app')?.id).toBe('p2');
    expect(findProjectWithDuplicateDisplayName(projects, 'app', 'p2')).toBeUndefined();
    expect(findProjectWithDuplicateDisplayName(projects, 'Deleted')).toBeUndefined();
    expect(findProjectWithDuplicateDisplayName(projects, 'Internal')).toBeUndefined();
    expect(findProjectWithDuplicateDisplayName(projects, '   ')).toBeUndefined();
  });

  it('suggests unique numbered display names when collisions exist', () => {
    const projects = [
      makeProject({ id: 'p1', name: 'app' }),
      makeProject({ id: 'p2', name: 'app-2', displayName: 'APP-2' }),
    ];

    expect(suggestUniqueProjectDisplayName(projects, 'fresh')).toBe('fresh');
    expect(suggestUniqueProjectDisplayName(projects, 'app')).toBe('app-3');
    expect(suggestUniqueProjectDisplayName(projects, 'app', 'p1')).toBe('app');
  });

  it('resolves team display name with priority displayName > project.name > agent.name > path basename', () => {
    expect(
      resolveTeamDisplayName({
        project: {
          name: 'Yintu',
          displayName: 'EENT',
          path: 'C:\\Users\\jielu\\.agenteam\\projects\\Yintu',
        },
        agent: { name: 'EENT' },
        workspacePath: 'C:\\Users\\jielu\\.agenteam\\projects\\Yintu',
      }),
    ).toBe('EENT');

    // Falls back to project.name when displayName is absent/blank (matching GlobalSidebar & duplicate checks)
    expect(
      resolveTeamDisplayName({
        project: {
          name: 'Test Workspace',
          displayName: '   ',
          path: '/test-workspace',
        },
        agent: { name: 'Test Agent' },
        workspacePath: '/test-workspace',
      }),
    ).toBe('Test Workspace');

    // Falls back to agent.name when project has no displayName or name
    expect(
      resolveTeamDisplayName({
        agent: { name: 'EENT' },
        workspacePath: 'C:\\Users\\jielu\\.agenteam\\projects\\Yintu',
      }),
    ).toBe('EENT');

    // Falls back to folder basename (Windows and POSIX) when project/agent are unavailable
    expect(
      resolveTeamDisplayName({
        workspacePath: 'C:\\Users\\jielu\\.agenteam\\projects\\Yintu\\',
      }),
    ).toBe('Yintu');
    expect(
      resolveTeamDisplayName({
        workspacePath: '/Users/dev/.agenteam/projects/advisor/',
      }),
    ).toBe('advisor');
    expect(resolveTeamDisplayName({})).toBe('');
  });
});
