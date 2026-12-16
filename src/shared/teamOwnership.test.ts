import { describe, expect, it } from 'vitest';

import {
  collectTeamEmployeeSessionIds,
  createTeamOwnershipContext,
  filterTeamEmployeeSessions,
  isEmployeeOwnedByTeam,
  isOrphanedTeamSession,
  isSessionOwnedByTeam,
  teamIdForProject,
  type TeamOwnershipEmployee,
  type TeamOwnershipProject,
  type TeamOwnershipSession,
} from './teamOwnership';

const WIN_TARGET = 'C:\\Users\\alice\\.agenteam\\projects\\AAA';

const newTeam: TeamOwnershipProject = {
  id: 'team-new',
  agentId: 'agent-new',
  path: WIN_TARGET,
};

const deadEmployees: TeamOwnershipEmployee[] = [
  {
    id: 'emp-old-lead',
    teamAgentId: 'agent-old-AAA',
    activeSessionId: 'sess-old-lead',
    archivedSessionIds: ['sess-old-archived'],
  },
  {
    id: 'emp-old-two',
    teamAgentId: 'agent-old-aaa',
    activeSessionId: 'sess-old-two',
    archivedSessionIds: [],
  },
];

const legacyOrphanSessions: TeamOwnershipSession[] = [
  { id: 'sess-old-lead', agentDir: WIN_TARGET, employeeId: 'emp-old-lead' },
  { id: 'sess-old-archived', agentDir: WIN_TARGET },
  { id: 'sess-old-two', agentDir: 'c:/users/alice/.agenteam/projects/aaa/' },
];

describe('teamOwnership', () => {
  it('uses agentId as the ownership identity and falls back to project id', () => {
    expect(teamIdForProject(newTeam)).toBe('agent-new');
    expect(teamIdForProject({ id: 'proj-only', path: WIN_TARGET })).toBe('proj-only');
    expect(teamIdForProject({ id: 'proj', agentId: '  ', path: WIN_TARGET })).toBe('proj');
  });

  it('never mounts legacy orphan sessions of deleted AAA/aaa teams onto a new blank team at the same Windows path', () => {
    const context = createTeamOwnershipContext([newTeam], deadEmployees);

    // The new team is live, but has no employees claiming any of the old sessions.
    expect(context.liveTeamIds.has('agent-new')).toBe(true);
    expect(context.liveTeamIds.has('agent-old-AAA')).toBe(false);
    expect(context.liveTeamIds.has('agent-old-aaa')).toBe(false);

    for (const session of legacyOrphanSessions) {
      expect(isOrphanedTeamSession(session, context)).toBe(true);
      expect(isSessionOwnedByTeam(session, newTeam, context)).toBe(false);
    }
  });

  it('rejects a session whose explicit employee or agentId belongs to a deleted team', () => {
    const context = createTeamOwnershipContext([newTeam], []);
    expect(isOrphanedTeamSession(
      { id: 'sess-dead-employee', agentDir: WIN_TARGET, employeeId: 'emp-missing' },
      context,
    )).toBe(true);
    expect(isOrphanedTeamSession(
      { id: 'sess-dead-team', agentDir: WIN_TARGET, agentId: 'agent-old-AAA' },
      context,
    )).toBe(true);
    expect(isSessionOwnedByTeam(
      { id: 'sess-dead-team', agentDir: WIN_TARGET, agentId: 'agent-old-AAA' },
      newTeam,
      context,
    )).toBe(false);
  });

  it('keeps live team employee sessions and ordinary sessions visible', () => {
    const liveProject: TeamOwnershipProject = {
      id: 'team-live',
      agentId: 'agent-live',
      path: '/work/live',
    };
    const liveEmployee: TeamOwnershipEmployee = {
      id: 'emp-live',
      teamAgentId: 'agent-live',
      activeSessionId: 'sess-live-emp',
      archivedSessionIds: ['sess-live-archived'],
    };
    const context = createTeamOwnershipContext([liveProject], [liveEmployee, ...deadEmployees]);

    for (const session of [
      { id: 'sess-live-emp', agentDir: '/work/live', employeeId: 'emp-live' },
      { id: 'sess-live-archived', agentDir: '/work/live/' },
      { id: 'sess-live-ordinary', agentDir: '/work/live' },
    ]) {
      expect(isOrphanedTeamSession(session, context)).toBe(false);
      expect(isSessionOwnedByTeam(session, liveProject, context)).toBe(true);
    }
    expect(isEmployeeOwnedByTeam(liveEmployee, liveProject)).toBe(true);
    expect(isEmployeeOwnedByTeam(deadEmployees[0], liveProject)).toBe(false);
  });

  it('keeps external remove-from-list and re-import history visible without cross-team claims', () => {
    const externalProject: TeamOwnershipProject = {
      id: 'team-ext',
      agentId: 'agent-ext',
      path: '/work/external',
    };
    const ordinaryExternal: TeamOwnershipSession = {
      id: 'sess-ext-history',
      agentDir: '/work/external',
    };
    const context = createTeamOwnershipContext([externalProject], []);
    expect(isSessionOwnedByTeam(ordinaryExternal, externalProject, context)).toBe(true);

    // An external session left at the old path belongs to its own path only.
    const reusedPathTeam: TeamOwnershipProject = {
      id: 'team-new',
      agentId: 'agent-new',
      path: '/work/other',
    };
    expect(isSessionOwnedByTeam(
      ordinaryExternal,
      reusedPathTeam,
      createTeamOwnershipContext([reusedPathTeam], []),
    )).toBe(false);
  });

  it('filters team employee tab sessions to surviving employee bindings of this team only', () => {
    const liveEmployees: TeamOwnershipEmployee[] = [
      {
        id: 'emp-live',
        teamAgentId: 'agent-live',
        activeSessionId: 'sess-live',
        archivedSessionIds: ['sess-live-old'],
      },
      {
        id: 'emp-dead-team',
        teamAgentId: 'agent-dead',
        activeSessionId: 'sess-dead-team',
        archivedSessionIds: [],
      },
    ];
    expect(Array.from(collectTeamEmployeeSessionIds(liveEmployees, 'agent-live')))
      .toEqual(['sess-live', 'sess-live-old']);
    const kept = filterTeamEmployeeSessions(
      [
        { id: 'sess-live', employeeId: 'emp-live' },
        { id: 'sess-live-old' },
        { id: 'sess-unrelated' },
        { id: 'sess-dead-team', employeeId: 'emp-dead-team' },
      ],
      liveEmployees,
      'agent-live',
    );
    expect(kept.map((item) => item.id)).toEqual(['sess-live', 'sess-live-old']);
  });
});
