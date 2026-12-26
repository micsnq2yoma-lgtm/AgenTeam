import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { coordinatorToolDenial } from '../employees/coordinator-guardrails';
import { writeEmployees } from '../employees/employee-store';
import {
  PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED,
  assertPeerReviewReadOnlyDelivery,
  createPeerReviewAutoDenyHandler,
  peerReviewToolDenial,
  toPosixReviewPath,
  validateCallerWorkspacePath,
} from './guardrails';
import { applyAdvisoryTeamMemberDefaults, bindExistingAdvisoryTeam } from './team-binding';
import { auditPeerReviewToolTrajectory } from './tool-audit';

let scratchHome: string;
let teamWs: string;
let callerWs: string;

function sha256File(p: string): string {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

beforeAll(async () => {
  scratchHome = mkdtempSync(join(tmpdir(), 'agenteam-pr-guardrails-'));
  vi.stubEnv('AGENTEAM_DATA_DIR', join(scratchHome, '.agenteam'));
  vi.stubEnv('HOME', scratchHome);
  vi.stubEnv('USERPROFILE', scratchHome);

  mkdirSync(join(scratchHome, '.agenteam', 'sessions-v2'), { recursive: true });
  teamWs = join(scratchHome, 'advisory-team-ws');
  callerWs = join(scratchHome, 'business-repo');
  mkdirSync(join(teamWs, '.claude', 'rules'), { recursive: true });
  mkdirSync(join(teamWs, 'employees', 'seat-legacy'), { recursive: true });
  mkdirSync(callerWs, { recursive: true });

  writeFileSync(join(teamWs, 'CLAUDE.md'), '# Legacy Advisory Team\nDO NOT TOUCH\n');
  writeFileSync(join(teamWs, 'AGENTS.md'), '# Legacy Agents\n');
  writeFileSync(join(teamWs, '.claude', 'rules', '01-IDENTITY.md'), '# Legacy Rule\n');
  writeFileSync(join(teamWs, 'employees', 'seat-legacy', 'IDENTITY.md'), '# Legacy Seat\n');

  writeEmployees(
    [
      {
        id: 'emp-guarded',
        teamAgentId: 'advisory-agent',
        name: 'Gemini 顾问',
        roleTitle: '架构评审',
        activeSessionId: 'orig-active-session-1',
        archivedSessionIds: [],
        coordinatorGuardrails: { forbidDirectCodeWrites: true },
        createdAt: '2026-12-25T00:00:00.000Z',
        updatedAt: '2026-12-25T00:00:00.000Z',
      },
      {
        id: 'emp-unguarded',
        teamAgentId: 'advisory-agent',
        name: '老团队顾问',
        roleTitle: '旧席位',
        activeSessionId: 'orig-active-session-2',
        archivedSessionIds: [],
        createdAt: '2026-12-25T00:00:00.000Z',
        updatedAt: '2026-12-25T00:00:00.000Z',
      },
    ],
    { homeDir: scratchHome },
  );
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(scratchHome, { recursive: true, force: true });
});

describe('4-runtime peer-review read-only guardrails, TeamWS lock, D4-A & legacy binding (#48b Matrix 2)', () => {
  it('enforces fail-closed pre-delivery assertions and locks cwd=TeamWS + 4-runtime read-only modes', () => {
    // Missing employeeId -> fail-closed
    expect(() =>
      assertPeerReviewReadOnlyDelivery({
        employeeId: '',
        runtime: 'antigravity',
        advisoryTeamWorkspacePath: teamWs,
        callerWorkspacePath: callerWs,
        homeDir: scratchHome,
      }),
    ).toThrow(PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED);

    // D1-A: Unguarded legacy employee is admitted without persistent guardrail mutation,
    // while per-turn read-only mode & enforceReadOnlyGuardrail are unconditionally locked.
    const unguarded = assertPeerReviewReadOnlyDelivery({
      employeeId: 'emp-unguarded',
      runtime: 'claude-code',
      advisoryTeamWorkspacePath: teamWs,
      callerWorkspacePath: callerWs,
      homeDir: scratchHome,
    });
    expect(unguarded.permissionMode).toBe('plan');
    expect(unguarded.enforceReadOnlyGuardrail).toBe(true);
    expect(unguarded.cwd).toBe(toPosixReviewPath(teamWs));
    expect(unguarded.origin).toEqual({ kind: 'desktop', surface: 'peer_review' });

    // Guarded employee across all 4 runtimes
    const cc = assertPeerReviewReadOnlyDelivery({
      employeeId: 'emp-guarded',
      runtime: 'claude-code',
      advisoryTeamWorkspacePath: teamWs,
      callerWorkspacePath: callerWs,
      homeDir: scratchHome,
    });
    expect(cc.permissionMode).toBe('plan');
    expect(cc.enforceReadOnlyGuardrail).toBe(true);
    expect(cc.cwd).toBe(toPosixReviewPath(teamWs));
    expect(cc.additionalDirectories).toEqual([toPosixReviewPath(callerWs)]);
    expect(cc.origin).toEqual({ kind: 'desktop', surface: 'peer_review' });

    const codex = assertPeerReviewReadOnlyDelivery({
      employeeId: 'emp-guarded',
      runtime: 'codex',
      advisoryTeamWorkspacePath: teamWs,
      callerWorkspacePath: callerWs,
      homeDir: scratchHome,
    });
    expect(codex.permissionMode).toBe('read-only-unattended');
    expect(codex.cwd).toBe(toPosixReviewPath(teamWs));
    // Codex MUST NOT add callerWorkspacePath to additionalDirectories (writableRoots)
    expect(codex.additionalDirectories).toEqual([]);

    const agy = assertPeerReviewReadOnlyDelivery({
      employeeId: 'emp-guarded',
      runtime: 'antigravity',
      advisoryTeamWorkspacePath: teamWs,
      callerWorkspacePath: callerWs,
      homeDir: scratchHome,
    });
    expect(agy.permissionMode).toBe('plan');
    expect(agy.additionalDirectories).toEqual([toPosixReviewPath(callerWs)]);

    // Sensitive host directory rejected as callerWorkspacePath
    expect(() =>
      validateCallerWorkspacePath(join(scratchHome, '.agenteam', 'sessions-v2'), scratchHome),
    ).toThrow('PEER_REVIEW_INVALID_WORKSPACE');
  });

  it('D4-A: normalizes review paths to forward slashes while coordinator-guardrails.ts:159 still rejects backslash commands', () => {
    expect(toPosixReviewPath('C:\\Users\\jielu\\project\\src\\index.ts')).toBe(
      'C:/Users/jielu/project/src/index.ts',
    );
    // Contract lock: backslash in shell command MUST still be denied under forbidDirectCodeWrites
    const denial = coordinatorToolDenial(
      {
        employeeId: 'emp-guarded',
        homeDir: scratchHome,
        workspacePath: teamWs,
        runtime: 'builtin',
      },
      'Bash',
      { command: 'git status C:\\Users\\jielu\\project' },
    );
    expect(denial).toContain('COORDINATOR_WRITE_DENIED');
  });

  it('blocks write tools and sensitive host reads in peer_review turns and flags blindSuspect in tool trajectory audit', () => {
    const writeDeny = peerReviewToolDenial(
      { origin: { kind: 'desktop', surface: 'peer_review' }, employeeId: 'emp-guarded', homeDir: scratchHome },
      'Write',
      { file_path: join(teamWs, 'draft.md') },
    );
    expect(writeDeny).toContain(PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED);

    const readDeny = peerReviewToolDenial(
      { origin: { kind: 'desktop', surface: 'peer_review' }, employeeId: 'emp-guarded', homeDir: scratchHome },
      'Read',
      { file_path: join(scratchHome, '.agenteam', 'sessions-v2', 'other.jsonl') },
    );
    expect(readDeny).toContain(PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED);

    const cleanAudit = auditPeerReviewToolTrajectory(
      [{ toolName: 'Read', input: { file_path: toPosixReviewPath(join(callerWs, 'README.md')) } }],
      { ownSessionId: 'sess-self', otherSeatSessionIds: ['sess-other'], homeDir: scratchHome },
    );
    expect(cleanAudit.blindSuspect).toBe(false);
    expect(cleanAudit.toolAuditHits).toEqual([]);

    const suspectAudit = auditPeerReviewToolTrajectory(
      [
        { toolName: 'Read', input: { file_path: '~/.agenteam/peer-reviews/run-1/seat-b.md' } },
        { toolName: 'Edit', input: { file_path: 'src/index.ts' } },
        { toolName: 'Grep', input: { pattern: 'sess-other' } },
      ],
      { ownSessionId: 'sess-self', otherSeatSessionIds: ['sess-other'], homeDir: scratchHome },
    );
    expect(suspectAudit.blindSuspect).toBe(true);
    expect(suspectAudit.toolAuditHits.length).toBeGreaterThanOrEqual(3);

    const autoDeny = createPeerReviewAutoDenyHandler()();
    expect(autoDeny.behavior).toBe('deny');
    expect(autoDeny.interrupt).toBe(false);
  });

  it('binds legacy advisory team with 0-byte mutation to soul files and requires explicit confirmGuardrailPatch', async () => {
    const soulFiles = [
      join(teamWs, 'CLAUDE.md'),
      join(teamWs, 'AGENTS.md'),
      join(teamWs, '.claude', 'rules', '01-IDENTITY.md'),
      join(teamWs, 'employees', 'seat-legacy', 'IDENTITY.md'),
    ];
    const before = soulFiles.map((f) => ({ path: f, sha: sha256File(f), mtimeMs: statSync(f).mtimeMs }));

    const memberDefaults = applyAdvisoryTeamMemberDefaults(
      { runtime: 'codex' as const, permissionMode: 'full_access' },
      'advisory-team',
    );
    expect(memberDefaults.permissionMode).toBe('read-only-unattended');
    expect(memberDefaults.coordinatorGuardrails?.forbidDirectCodeWrites).toBe(true);

    // D1-A: Without confirmGuardrailPatch -> binds directly with ok=true, 0-byte mutation to employees.json & soul files
    const unconfirmed = await bindExistingAdvisoryTeam({
      teamWorkspacePath: teamWs,
      employeeIds: ['emp-guarded', 'emp-unguarded'],
      confirmGuardrailPatch: false,
      homeDir: scratchHome,
    });
    expect(unconfirmed.ok).toBe(true);
    expect(unconfirmed.requiresGuardrailConfirmation).toBe(false);
    expect(unconfirmed.patchedEmployeeIds).toEqual([]);
    expect(unconfirmed.unguardedEmployeeIds).toEqual(['emp-unguarded']);

    // With explicit confirmGuardrailPatch: true -> patches employee record only, 0 bytes touched on soul files
    const confirmed = await bindExistingAdvisoryTeam({
      teamWorkspacePath: teamWs,
      employeeIds: ['emp-guarded', 'emp-unguarded'],
      confirmGuardrailPatch: true,
      homeDir: scratchHome,
    });
    expect(confirmed.ok).toBe(true);
    expect(confirmed.patchedEmployeeIds).toEqual(['emp-unguarded']);

    for (const snap of before) {
      expect(sha256File(snap.path)).toBe(snap.sha);
      expect(statSync(snap.path).mtimeMs).toBe(snap.mtimeMs);
    }
  });
});
