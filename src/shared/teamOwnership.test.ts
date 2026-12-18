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

describe('teamOwnership dual identity and legacy null guards (P1-1)', () => {
  it('matches an old employee bound to project.id when the live project also has a separate agentId', () => {
    const dualProject: TeamOwnershipProject = {
      id: 'proj-legacy-id',
      agentId: 'agent-new',
      path: '/work/dual',
    };
    const legacyEmployee: TeamOwnershipEmployee = {
      id: 'emp-legacy-alias',
      teamAgentId: 'proj-legacy-id',
      activeSessionId: 'sess-legacy-alias',
      archivedSessionIds: [],
    };
    const context = createTeamOwnershipContext([dualProject], [legacyEmployee]);

    expect(context.liveTeamIds.has('agent-new')).toBe(true);
    expect(context.liveTeamIds.has('proj-legacy-id')).toBe(true);
    expect(isEmployeeOwnedByTeam(legacyEmployee, dualProject)).toBe(true);
    expect(isOrphanedTeamSession(
      { id: 'sess-legacy-alias', agentDir: '/work/dual', employeeId: 'emp-legacy-alias' },
      context,
    )).toBe(false);
    expect(isSessionOwnedByTeam(
      { id: 'sess-legacy-alias', agentDir: '/work/dual', employeeId: 'emp-legacy-alias' },
      dualProject,
      context,
    )).toBe(true);
    expect(filterTeamEmployeeSessions(
      [{ id: 'sess-legacy-alias', employeeId: 'emp-legacy-alias' }],
      [legacyEmployee],
      ['agent-new', 'proj-legacy-id'],
    ).map((s) => s.id)).toEqual(['sess-legacy-alias']);
  });

  it('strictly blocks an explicit dead teamAgentId even on a path-matched project', () => {
    const liveProject: TeamOwnershipProject = {
      id: 'proj-new',
      agentId: 'agent-new',
      path: WIN_TARGET,
    };
    const deadEmployee: TeamOwnershipEmployee = {
      id: 'emp-dead-explicit',
      teamAgentId: 'agent-deleted',
      activeSessionId: 'sess-dead-explicit',
      archivedSessionIds: [],
    };
    const context = createTeamOwnershipContext([liveProject], [deadEmployee]);

    expect(isEmployeeOwnedByTeam(deadEmployee, liveProject)).toBe(false);
    expect(isOrphanedTeamSession({
      id: 'sess-dead-explicit',
      agentDir: WIN_TARGET,
      employeeId: 'emp-dead-explicit',
    }, context)).toBe(true);
    expect(isSessionOwnedByTeam({
      id: 'sess-dead-explicit',
      agentDir: WIN_TARGET,
      employeeId: 'emp-dead-explicit',
    }, liveProject, context)).toBe(false);
    expect(isSessionOwnedByTeam({
      id: 'sess-dead-agent',
      agentDir: WIN_TARGET,
      agentId: 'agent-deleted',
    }, liveProject, context)).toBe(false);
  });

  it('retains legacy EmployeeRecord without teamAgentId without throwing or marking its sessions dead', () => {
    const liveProject: TeamOwnershipProject = {
      id: 'proj-new',
      agentId: 'agent-new',
      path: WIN_TARGET,
    };
    const legacyNull = {
      id: 'emp-null-team',
      teamAgentId: null,
      activeSessionId: 'sess-null-team',
      archivedSessionIds: [],
    } as unknown as TeamOwnershipEmployee;
    const legacyMissing = {
      id: 'emp-missing-team',
      activeSessionId: 'sess-missing-team',
      archivedSessionIds: [],
    } as unknown as TeamOwnershipEmployee;

    expect(() => createTeamOwnershipContext([liveProject], [legacyNull, legacyMissing])).not.toThrow();
    const context = createTeamOwnershipContext([liveProject], [legacyNull, legacyMissing]);
    expect(context.deadEmployeeSessionIds.has('sess-null-team')).toBe(false);
    expect(context.deadEmployeeSessionIds.has('sess-missing-team')).toBe(false);
    expect(isOrphanedTeamSession({
      id: 'sess-missing-team',
      agentDir: WIN_TARGET,
      employeeId: 'emp-missing-team',
    }, context)).toBe(false);
    expect(isSessionOwnedByTeam({
      id: 'sess-missing-team',
      agentDir: WIN_TARGET,
      employeeId: 'emp-missing-team',
    }, liveProject, context)).toBe(true);
    expect(filterTeamEmployeeSessions(
      [{ id: 'sess-missing-team', employeeId: 'emp-missing-team' }],
      [legacyMissing],
      ['agent-new'],
      { includeUnscopedLegacy: true },
    ).map((s) => s.id)).toEqual(['sess-missing-team']);
  });
});

it('rescues stale employee metadata only for a verified active desk in its own team', () => {
  const other = { id: 'other', agentId: 'other-agent', path: '/other' };
  const context = createTeamOwnershipContext([newTeam, other], [
    { id: 'b', teamAgentId: 'team-new', activeSessionId: 'shared', archivedSessionIds: ['archive'] },
    { id: 'c', teamAgentId: 'other-agent', activeSessionId: 'foreign' },
  ]);
  const session = { id: 'shared', employeeId: 'deleted-a', agentId: 'agent-new', agentDir: WIN_TARGET };
  expect(isOrphanedTeamSession(session, context)).toBe(false);
  expect(isSessionOwnedByTeam(session, newTeam, context)).toBe(true);
  const deleted = new Set(['shared']);
  const persisted = { id: 'shared', employeeId: 'deleted-a', agentDir: WIN_TARGET };
  expect(isSessionOwnedByTeam(persisted, newTeam, context, deleted)).toBe(true);
  for (const agentId of [null, '', 'other']) {
    expect(isSessionOwnedByTeam({ ...persisted, agentId }, newTeam, context, deleted)).toBe(false);
  }
  const ambiguous = createTeamOwnershipContext([newTeam, { ...other, path: WIN_TARGET }], [
    { id: 'b', teamAgentId: 'team-new', activeSessionId: 'shared' },
  ]);
  expect(isSessionOwnedByTeam(persisted, newTeam, ambiguous, deleted)).toBe(false);
  expect(isSessionOwnedByTeam(session, newTeam, ambiguous, deleted)).toBe(false);
  expect(isSessionOwnedByTeam(session, newTeam, context, deleted)).toBe(true);
  for (const employeeId of ['b', undefined]) {
    expect(isSessionOwnedByTeam({ ...session, employeeId }, newTeam, context, deleted)).toBe(false);
  }
  for (const invalid of [
    { ...session, id: 'archive' },
    { ...session, id: 'foreign' },
    { ...session, agentId: 'other-agent' },
    { ...session, agentId: 'agent-old-AAA' },
    { ...session, agentDir: '/other' },
    { ...session, employeeId: 'c' },
  ]) {
    expect(isOrphanedTeamSession(invalid, context)).toBe(true);
    expect(isSessionOwnedByTeam(invalid, newTeam, context)).toBe(false);
  }
});
