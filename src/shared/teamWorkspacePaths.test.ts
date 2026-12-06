import { describe, expect, it } from 'vitest';

import { resolveTeamWorkspacePaths } from './teamWorkspacePaths';

describe('resolveTeamWorkspacePaths (ISS-005 Phase 3)', () => {
  it('falls back to single-directory mode when no workingDirectories are mounted', () => {
    const legacy = resolveTeamWorkspacePaths({
      path: 'C:\\Users\\alice\\.agenteam\\projects\\AgenTeam',
    });
    expect(legacy).toEqual({
      soulHomeDir: 'C:\\Users\\alice\\.agenteam\\projects\\AgenTeam',
      executionCwd: 'C:\\Users\\alice\\.agenteam\\projects\\AgenTeam',
      additionalReadWriteDirs: [],
      isDualDirectoryMode: false,
    });

    const explicitSoulHome = resolveTeamWorkspacePaths({
      path: 'C:\\Users\\alice\\.agenteam\\projects\\AgenTeam',
      teamHomePath: 'C:\\Users\\alice\\.agenteam\\teams\\agenteam',
      workingDirectories: [],
    });
    expect(explicitSoulHome).toEqual({
      soulHomeDir: 'C:\\Users\\alice\\.agenteam\\teams\\agenteam',
      executionCwd: 'C:\\Users\\alice\\.agenteam\\teams\\agenteam',
      additionalReadWriteDirs: [],
      isDualDirectoryMode: false,
    });
  });

  it('decouples executionCwd to primary external repo and includes soulHomeDir in additionalReadWriteDirs', () => {
    const resolved = resolveTeamWorkspacePaths({
      path: 'C:\\Users\\alice\\.agenteam\\projects\\AgenTeam',
      workingDirectories: [
        {
          id: 'repo-main',
          path: 'C:\\Users\\alice\\Desktop\\AgenTeam',
          label: 'AgenTeam Main',
          primary: true,
        },
      ],
    });

    expect(resolved).toEqual({
      soulHomeDir: 'C:\\Users\\alice\\.agenteam\\projects\\AgenTeam',
      executionCwd: 'C:\\Users\\alice\\Desktop\\AgenTeam',
      additionalReadWriteDirs: ['C:\\Users\\alice\\.agenteam\\projects\\AgenTeam'],
      isDualDirectoryMode: true,
      activeWorkdirId: 'repo-main',
    });
  });

  it('selects employee-assigned workdirId over primary and grants read/write to soulHomeDir and sibling repos', () => {
    const project = {
      path: '/home/alice/.agenteam/projects/AgenTeam',
      teamHomePath: '/home/alice/.agenteam/teams/agenteam',
      workingDirectories: [
        { id: 'repo-desktop', path: '/home/alice/code/AgenTeam', primary: true },
        { id: 'repo-hub', path: '/home/alice/code/AgenTeam-Hub' },
        { id: 'repo-proto', path: '/home/alice/code/AgenTeam-Protocol' },
      ],
    };

    const forHubEmployee = resolveTeamWorkspacePaths(project, { workdirId: 'repo-hub' });
    expect(forHubEmployee.soulHomeDir).toBe('/home/alice/.agenteam/teams/agenteam');
    expect(forHubEmployee.executionCwd).toBe('/home/alice/code/AgenTeam-Hub');
    expect(forHubEmployee.isDualDirectoryMode).toBe(true);
    expect(forHubEmployee.activeWorkdirId).toBe('repo-hub');
    expect(forHubEmployee.additionalReadWriteDirs).toEqual([
      '/home/alice/.agenteam/teams/agenteam',
      '/home/alice/.agenteam/projects/AgenTeam',
      '/home/alice/code/AgenTeam',
      '/home/alice/code/AgenTeam-Protocol',
    ]);

    // Unknown workdirId falls back to primary mount
    const fallback = resolveTeamWorkspacePaths(project, { workdirId: 'non-existent' });
    expect(fallback.executionCwd).toBe('/home/alice/code/AgenTeam');
    expect(fallback.activeWorkdirId).toBe('repo-desktop');
  });

  it('deduplicates identical paths across casing/slashes and keeps single-directory flag when mount equals soulHomeDir', () => {
    const resolved = resolveTeamWorkspacePaths({
      path: 'C:\\Users\\alice\\.agenteam\\projects\\AgenTeam',
      workingDirectories: [
        { id: 'same', path: 'c:/users/alice/.agenteam/projects/agenteam/', primary: true },
        { id: 'dup', path: 'C:\\Users\\alice\\.agenteam\\projects\\AgenTeam' },
        { id: 'extra', path: 'C:\\Users\\alice\\Desktop\\AgenTeam' },
        { id: 'extra-dup', path: 'c:/users/alice/desktop/agenteam/' },
      ],
    });

    expect(resolved.isDualDirectoryMode).toBe(false);
    expect(resolved.additionalReadWriteDirs).toEqual(['C:\\Users\\alice\\Desktop\\AgenTeam']);
  });
});
