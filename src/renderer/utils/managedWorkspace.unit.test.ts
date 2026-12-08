import { describe, expect, it } from 'vitest';

import { isManagedTeamWorkspacePath } from './managedWorkspace';

describe('isManagedTeamWorkspacePath', () => {
  it('accepts strict descendants under ~/.agenteam/projects on POSIX and Windows', () => {
    expect(
      isManagedTeamWorkspacePath(
        '/Users/me/.agenteam/projects/项目执行团队',
        '/Users/me/.agenteam/projects',
      ),
    ).toBe(true);

    expect(
      isManagedTeamWorkspacePath(
        'C:\\Users\\jielu\\.agenteam\\projects\\项目执行团队\\',
        'c:/users/jielu/.agenteam/projects',
      ),
    ).toBe(true);
  });

  it('rejects the managed root itself, path traversal, sibling prefix collisions, and external repos', () => {
    const root = '/Users/me/.agenteam/projects';
    expect(isManagedTeamWorkspacePath(root, root)).toBe(false);
    expect(isManagedTeamWorkspacePath(`${root}/`, root)).toBe(false);
    expect(isManagedTeamWorkspacePath(`${root}/../other`, root)).toBe(false);
    expect(isManagedTeamWorkspacePath('/Users/me/.agenteam/projects-backup/team', root)).toBe(false);
    expect(isManagedTeamWorkspacePath('/Users/me/Desktop/my-repo', root)).toBe(false);
    expect(isManagedTeamWorkspacePath('C:\\Users\\jielu\\Desktop\\AgenTeam', 'C:\\Users\\jielu\\.agenteam\\projects')).toBe(false);
    expect(isManagedTeamWorkspacePath(null, root)).toBe(false);
    expect(isManagedTeamWorkspacePath(`${root}/team`, null)).toBe(false);
  });
});
