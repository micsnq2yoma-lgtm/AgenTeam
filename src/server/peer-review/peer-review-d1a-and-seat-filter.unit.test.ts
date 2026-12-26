import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildPeerReviewSeatSpecs } from '../../shared/employeeEffectiveTarget';
import type {
  CreatePeerReviewRunRequest,
  PeerReviewRun,
  PeerReviewSeatSpec,
} from '../../shared/types/peer-review';
import {
  assertCoordinatorRuntimePermission,
  coordinatorPreToolUse,
  coordinatorToolDenial,
  shouldEnforceReadOnlyGuardrail,
} from '../employees/coordinator-guardrails';
import { resolveEmployeesFilePath, writeEmployees } from '../employees/employee-store';
import { handlePeerReviewRoute } from '../routes/peer-review';
import { saveSessionMetadata } from '../SessionStore';
import { createMaterializedSessionMetadata } from '../utils/session-materialization';
import {
  PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED,
  assertPeerReviewReadOnlyDelivery,
  peerReviewToolDenial,
  toPosixReviewPath,
} from './guardrails';
import {
  DEFAULT_PEER_REVIEW_POLICY,
  PeerReviewOrchestrator,
  type SeatTurnRunner,
} from './orchestrator';
import type { PeerReviewRustClient } from './rust-client';
import { bindExistingAdvisoryTeam } from './team-binding';

let scratchHome: string;
let teamWs: string;
let callerWs: string;
let peerReviewSessionId: string;
let normalDesktopSessionId: string;

function sha256File(p: string): string {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

function makeFakeRustClient(): PeerReviewRustClient {
  let runState: PeerReviewRun | null = null;
  let rev = 1;

  const ensureRun = (): PeerReviewRun => {
    if (!runState) throw new Error('run not created');
    return structuredClone(runState);
  };

  return {
    createOrGetRun: vi.fn(async (req: CreatePeerReviewRunRequest) => {
      const now = Date.now();
      runState = {
        schemaVersion: 1,
        runId: req.runId ?? 'pr-d1a-run-1',
        callerSessionId: req.callerSessionId,
        idempotencyKey: req.idempotencyKey,
        teamId: req.teamId ?? null,
        roundMode: req.roundMode,
        phase: 'pending',
        revision: 1,
        fence: 1,
        assemblyNonce: 'asm-d1a-1',
        policy: { ...DEFAULT_PEER_REVIEW_POLICY, ...(req.policy ?? {}) },
        seats: req.seats.map((spec, idx) => ({
          spec,
          ballotNonce: `nonce-${idx + 1}`,
          r1: {
            attempt: 1,
            status: 'pending',
            progressVersion: 0,
            lastActivityAtMs: now,
            blindSuspect: false,
            toolAuditHits: [],
          },
          ballots: [],
        })),
        synthesis: {
          attempt: 1,
          status: 'pending',
          progressVersion: 0,
          lastActivityAtMs: now,
          blindSuspect: false,
          toolAuditHits: [],
        },
        decisionState: {
          status: 'pending',
          consumed: false,
          selections: {},
        },
        decisionHistory: [],
        outbox: [],
        lateDroppedCount: 0,
        createdAtMs: now,
        updatedAtMs: now,
      };
      return { ok: true, created: true, run: ensureRun() };
    }),
    getRun: vi.fn(async () => ensureRun()),
    listSessionRuns: vi.fn(async () => (runState ? [ensureRun()] : [])),
    updateSeatState: vi.fn(async (_runId, req) => {
      if (!runState) throw new Error('run not created');
      if (req.target === 'synthesis') {
        if (req.status) runState.synthesis.status = req.status;
        if (req.runSessionId) runState.synthesis.runSessionId = req.runSessionId;
      } else {
        const seat = runState.seats.find((s) => s.spec.seatId === req.seatId);
        if (seat) {
          if (req.target === 'r2' && !seat.r2) {
            seat.r2 = {
              attempt: req.attempt,
              status: 'pending',
              progressVersion: 0,
              lastActivityAtMs: Date.now(),
              blindSuspect: false,
              toolAuditHits: [],
            };
          }
          const slot = req.target === 'r2' ? seat.r2! : seat.r1;
          if (req.status) slot.status = req.status;
          if (req.runSessionId) slot.runSessionId = req.runSessionId;
          if (typeof req.progressVersion === 'number') {
            slot.progressVersion = req.progressVersion;
          }
        }
      }
      runState.revision = ++rev;
      return ensureRun();
    }),
    advanceRun: vi.fn(async (_runId, req) => {
      if (!runState) throw new Error('run not created');
      runState.phase = req.targetPhase;
      runState.revision = ++rev;
      return ensureRun();
    }),
    ingestSink: vi.fn(async (_runId, req) => {
      if (!runState) throw new Error('run not created');
      if (req.target === 'synthesis') {
        runState.synthesis.status = req.terminalStatus;
        if (req.terminalStatus === 'succeeded') {
          runState.phase = 'wait_for_user';
          runState.cardPayload = {
            runId: runState.runId,
            revision: rev + 1,
            consensusTier: 'unanimous',
            participatingSeats: runState.seats.map((s) => s.spec.seatId),
            absentSeats: [],
            dimensions: [],
            summaryMarkdown: req.markdownReport ?? 'ok',
            markdownFallback: req.markdownFallback ?? false,
            structuredData: req.cardPayload ?? null,
            draftRefs: [],
          };
        }
      } else {
        const seat = runState.seats.find((s) => s.spec.seatId === req.seatId);
        if (seat) {
          const slot = req.target === 'r2' ? seat.r2! : seat.r1;
          slot.status = req.terminalStatus;
          if (req.ballots) seat.ballots = req.ballots;
        }
      }
      runState.revision = ++rev;
      return {
        ok: true,
        accepted: true,
        currentFence: runState.fence,
        revision: runState.revision,
        run: ensureRun(),
      };
    }),
    cancelRun: vi.fn(),
    submitDecision: vi.fn(),
    ackOutbox: vi.fn(),
  };
}

beforeAll(async () => {
  scratchHome = mkdtempSync(join(tmpdir(), 'agenteam-pr-d1a-seats-'));
  vi.stubEnv('AGENTEAM_DATA_DIR', join(scratchHome, '.agenteam'));
  vi.stubEnv('HOME', scratchHome);
  vi.stubEnv('USERPROFILE', scratchHome);

  mkdirSync(join(scratchHome, '.agenteam', 'sessions-v2'), { recursive: true });
  teamWs = join(scratchHome, 'legacy-advisory-ws');
  callerWs = join(scratchHome, 'business-repo');
  mkdirSync(join(teamWs, '.claude', 'rules'), { recursive: true });
  mkdirSync(join(teamWs, 'employees', 'seat-legacy'), { recursive: true });
  mkdirSync(callerWs, { recursive: true });

  writeFileSync(join(teamWs, 'CLAUDE.md'), '# Legacy Advisory Team\nDO NOT MUTATE\n');
  writeFileSync(join(teamWs, 'AGENTS.md'), '# Legacy Agents\n');
  writeFileSync(join(teamWs, '.claude', 'rules', '01-IDENTITY.md'), '# Legacy Rule\n');
  writeFileSync(join(teamWs, 'employees', 'seat-legacy', 'IDENTITY.md'), '# Legacy Seat\n');

  writeEmployees(
    [
      {
        id: 'emp-legacy-undef',
        teamAgentId: 'team-advisory',
        name: 'Gemini 顾问',
        roleTitle: '架构评审',
        activeSessionId: 'active-legacy-undef',
        archivedSessionIds: [],
        defaultTarget: { executor: 'agy-acp', providerId: 'antigravity-cli', modelId: 'gemini-4-neon' },
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
      {
        id: 'emp-legacy-false',
        teamAgentId: 'team-advisory',
        name: 'GPT 顾问',
        roleTitle: '安全评审',
        activeSessionId: 'active-legacy-false',
        archivedSessionIds: [],
        coordinatorGuardrails: { forbidDirectCodeWrites: false },
        defaultTarget: { executor: 'managed-codex', providerId: 'codex-sub', modelId: 'gpt-5.5' },
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
      {
        id: 'emp-mod',
        teamAgentId: 'team-advisory',
        name: '圆桌主持专员',
        roleTitle: '主持人',
        activeSessionId: 'active-mod',
        archivedSessionIds: [],
        defaultTarget: { executor: 'claude-sdk', providerId: 'deepseek', modelId: 'deepseek-chat' },
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
      {
        id: 'emp-archived',
        teamAgentId: 'team-advisory',
        name: '已归档顾问',
        roleTitle: '架构评审',
        activeSessionId: 'active-archived',
        archivedSessionIds: [],
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
        ...({ status: 'archived' } as Record<string, unknown>),
      },
      {
        id: 'emp-other-team',
        teamAgentId: 'team-other',
        name: '其他团队成员',
        roleTitle: '开发',
        activeSessionId: 'active-other',
        archivedSessionIds: [],
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    ],
    { homeDir: scratchHome },
  );

  peerReviewSessionId = 'sess-peer-review-legacy-false';
  const prMeta = createMaterializedSessionMetadata({
    agentDir: teamWs,
    sessionId: peerReviewSessionId,
    scenario: 'desktop',
    runtimeOverride: 'builtin',
    title: '多模型评审 · GPT 顾问',
    titleSource: 'user',
    origin: { kind: 'desktop', surface: 'peer_review' },
  });
  prMeta.employeeId = 'emp-legacy-false';
  await saveSessionMetadata(prMeta);

  normalDesktopSessionId = 'sess-normal-desktop-legacy-false';
  const normalMeta = createMaterializedSessionMetadata({
    agentDir: teamWs,
    sessionId: normalDesktopSessionId,
    scenario: 'desktop',
    runtimeOverride: 'builtin',
    title: '普通桌面对话 · GPT 顾问',
    titleSource: 'user',
    origin: { kind: 'desktop', surface: 'launcher_input' },
  });
  normalMeta.employeeId = 'emp-legacy-false';
  await saveSessionMetadata(normalMeta);
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(scratchHome, { recursive: true, force: true });
});

describe('D1-A: session-level forced read-only isolation for legacy employees (zero roster mutation)', () => {
  it('binds legacy unguarded employees with ok=true, requiresGuardrailConfirmation=false, and 0-byte mutation to employees.json & soul files', async () => {
    const employeesJsonPath = resolveEmployeesFilePath({ homeDir: scratchHome });
    const watchedFiles = [
      employeesJsonPath,
      join(teamWs, 'CLAUDE.md'),
      join(teamWs, 'AGENTS.md'),
      join(teamWs, '.claude', 'rules', '01-IDENTITY.md'),
      join(teamWs, 'employees', 'seat-legacy', 'IDENTITY.md'),
    ];
    const before = watchedFiles.map((path) => ({ path, sha: sha256File(path) }));

    const result = await bindExistingAdvisoryTeam({
      teamWorkspacePath: teamWs,
      employeeIds: ['emp-legacy-undef', 'emp-legacy-false'],
      homeDir: scratchHome,
    });

    expect(result.ok).toBe(true);
    expect(result.requiresGuardrailConfirmation).toBe(false);
    expect(result.patchedEmployeeIds).toEqual([]);
    expect(result.missingEmployeeIds).toEqual([]);
    expect(result.boundEmployeeIds).toEqual(['emp-legacy-undef', 'emp-legacy-false']);

    for (const snap of before) {
      expect(sha256File(snap.path), snap.path).toBe(snap.sha);
    }
  });

  it('allows unguarded legacy employees across all 4 runtimes in assertPeerReviewReadOnlyDelivery while locking cwd=TeamWS & read-only modes', () => {
    const cases: Array<{
      employeeId: string;
      runtime: 'builtin' | 'claude-code' | 'codex' | 'antigravity';
      expectedMode: string;
      expectedAdditionalDirs: string[];
    }> = [
      {
        employeeId: 'emp-legacy-undef',
        runtime: 'builtin',
        expectedMode: 'plan',
        expectedAdditionalDirs: [toPosixReviewPath(callerWs)],
      },
      {
        employeeId: 'emp-legacy-false',
        runtime: 'claude-code',
        expectedMode: 'plan',
        expectedAdditionalDirs: [toPosixReviewPath(callerWs)],
      },
      {
        employeeId: 'emp-legacy-undef',
        runtime: 'codex',
        expectedMode: 'read-only-unattended',
        expectedAdditionalDirs: [],
      },
      {
        employeeId: 'emp-legacy-false',
        runtime: 'antigravity',
        expectedMode: 'plan',
        expectedAdditionalDirs: [toPosixReviewPath(callerWs)],
      },
    ];

    for (const c of cases) {
      const cfg = assertPeerReviewReadOnlyDelivery({
        employeeId: c.employeeId,
        runtime: c.runtime,
        advisoryTeamWorkspacePath: teamWs,
        callerWorkspacePath: callerWs,
        homeDir: scratchHome,
      });
      expect(cfg.cwd).toBe(toPosixReviewPath(teamWs));
      expect(cfg.permissionMode).toBe(c.expectedMode);
      expect(cfg.enforceReadOnlyGuardrail).toBe(true);
      expect(cfg.additionalDirectories).toEqual(c.expectedAdditionalDirs);
      expect(cfg.origin).toEqual({ kind: 'desktop', surface: 'peer_review' });
    }
  });

  it('runs a full R1 -> R2 -> Synthesis PeerReviewOrchestrator flow with 2 unguarded legacy employees without mutating employees.json', async () => {
    const employeesJsonPath = resolveEmployeesFilePath({ homeDir: scratchHome });
    const beforeSha = sha256File(employeesJsonPath);
    const rustClient = makeFakeRustClient();

    const seats: PeerReviewSeatSpec[] = [
      {
        seatId: 'emp-legacy-undef',
        employeeId: 'emp-legacy-undef',
        displayName: 'Gemini 顾问',
        runtime: 'antigravity',
        modelId: 'gemini-4-neon',
        votingEnabled: true,
      },
      {
        seatId: 'emp-legacy-false',
        employeeId: 'emp-legacy-false',
        displayName: 'GPT 顾问',
        runtime: 'codex',
        modelId: 'gpt-5.5',
        votingEnabled: true,
      },
    ];

    const runner: SeatTurnRunner = vi.fn(async (input) => {
      expect(input.lockedConfig.enforceReadOnlyGuardrail).toBe(true);
      expect(input.lockedConfig.cwd).toBe(toPosixReviewPath(teamWs));
      expect(input.lockedConfig.origin).toEqual({ kind: 'desktop', surface: 'peer_review' });
      await input.callbacks.onDispatched(`run-sess-${input.target}-${input.seat.seatId}`);
      if (input.target === 'synthesis') {
        return {
          status: 'succeeded' as const,
          rawContent: [
            '```json',
            JSON.stringify({
              summaryMarkdown: '## 共识结论\n同意方案 A',
              dimensions: [{ dimensionId: 'D1', recommendedChoice: 'A' }],
            }),
            '```',
          ].join('\n'),
        };
      }
      return {
        status: 'succeeded' as const,
        rawContent: [
          `评审意见 (${input.target})`,
          '```json',
          JSON.stringify({
            nonce: input.ballotNonce,
            ballots: [{ dimensionId: 'D1', choice: 'A', stance: 'agree', rationale: 'solid' }],
          }),
          '```',
        ].join('\n'),
      };
    });

    const orchestrator = new PeerReviewOrchestrator(rustClient, runner);
    const created = await rustClient.createOrGetRun({
      callerSessionId: 'caller-main-1',
      idempotencyKey: 'idem-d1a-full',
      teamId: 'team-advisory',
      roundMode: 'two_round',
      seats,
    });

    const finalRun = await orchestrator.executeCreatedRun(created.run, {
      request: {
        callerSessionId: 'caller-main-1',
        idempotencyKey: 'idem-d1a-full',
        teamId: 'team-advisory',
        roundMode: 'two_round',
        seats,
      },
      contextPacket: '请评审架构方案',
      advisoryTeamWorkspacePath: teamWs,
      callerWorkspacePath: callerWs,
      synthesizerSeat: {
        seatId: 'emp-mod',
        employeeId: 'emp-mod',
        displayName: '圆桌主持专员',
        runtime: 'builtin',
        votingEnabled: false,
      },
      homeDir: scratchHome,
    });

    expect(finalRun.phase).toBe('wait_for_user');
    expect(finalRun.cardPayload?.summaryMarkdown).toContain('共识结论');
    expect(sha256File(employeesJsonPath)).toBe(beforeSha);
  });

  it('enforces 100% fail-closed read-only across all 4 runtimes for forbidDirectCodeWrites=false legacy employee in peer_review session, with zero impact on normal desktop session', () => {
    const prCtx = {
      sessionId: peerReviewSessionId,
      employeeId: 'emp-legacy-false',
      homeDir: scratchHome,
      workspacePath: teamWs,
      cwd: teamWs,
      origin: { kind: 'desktop' as const, surface: 'peer_review' as const },
    };

    // 1. builtin write tools denied (including TeamWS .md files!)
    for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'write_file', 'edit_file']) {
      const targetPath = tool === 'NotebookEdit'
        ? { notebook_path: join(teamWs, 'note.ipynb') }
        : { file_path: join(teamWs, 'note.md') };
      expect(peerReviewToolDenial(prCtx, tool, targetPath), tool).toContain(
        PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED,
      );
      // coordinatorToolDenial / coordinatorPreToolUse also blocks code writes in callerWs
      if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) {
        const codeTarget = tool === 'NotebookEdit'
          ? { notebook_path: join(callerWs, 'app.ts') }
          : { file_path: join(callerWs, 'app.ts') };
        expect(coordinatorToolDenial({ ...prCtx, runtime: 'builtin' }, tool, codeTarget)).toContain(
          'COORDINATOR_WRITE_DENIED',
        );
        expect(
          coordinatorPreToolUse({ ...prCtx, runtime: 'builtin' }, tool, codeTarget)?.hookSpecificOutput
            .permissionDecision,
        ).toBe('deny');
      }
    }

    // 2. builtin shell write / backslash / delegation bypass denied
    const deniedCommands = [
      'echo hi > a.ts',
      'Set-Content a.ts "hack"',
      'git commit -m "sneaky"',
      'rm -rf src',
      'node -e "console.log(1)"',
      'git status C:\\Users\\jielu\\project',
      'agenteam employee send emp-other-team --prompt "edit code"',
      'agenteam session send sess-1 --prompt "edit code"',
      'agenteam matter create --title "sneaky"',
      'agenteam dispatch enqueue --task x',
    ];
    for (const command of deniedCommands) {
      const denial = peerReviewToolDenial(
        { ...prCtx, runtime: 'builtin' },
        'Bash',
        { command },
      );
      expect(denial, `expected denial for: ${command}`).toBeTruthy();
    }

    // 3. builtin legitimate read-only inspection & non-sensitive Read allowed; sensitive host Read denied
    expect(
      peerReviewToolDenial({ ...prCtx, runtime: 'builtin' }, 'Bash', { command: 'git status' }),
    ).toBeUndefined();
    expect(
      peerReviewToolDenial({ ...prCtx, runtime: 'builtin' }, 'Bash', { command: 'rg foo' }),
    ).toBeUndefined();
    expect(
      peerReviewToolDenial({ ...prCtx, runtime: 'builtin' }, 'Bash', { command: 'agenteam employee list' }),
    ).toBeUndefined();
    expect(
      peerReviewToolDenial({ ...prCtx, runtime: 'builtin' }, 'Read', {
        file_path: join(callerWs, 'src', 'index.ts'),
      }),
    ).toBeUndefined();
    expect(
      peerReviewToolDenial({ ...prCtx, runtime: 'builtin' }, 'Read', {
        file_path: join(scratchHome, '.agenteam', 'sessions-v2', 'other.jsonl'),
      }),
    ).toContain(PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED);
    expect(
      peerReviewToolDenial({ ...prCtx, runtime: 'builtin' }, 'Read', {
        file_path: join(scratchHome, '.agenteam', 'peer-reviews', 'run-1', 'seat.md'),
      }),
    ).toContain(PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED);

    // 4. claude-code: session-only lookup (without passing origin explicitly) enforces guardrail & plan-only
    const ccCtx = {
      sessionId: peerReviewSessionId,
      employeeId: 'emp-legacy-false',
      homeDir: scratchHome,
      runtime: 'claude-code' as const,
    };
    expect(shouldEnforceReadOnlyGuardrail(ccCtx)).toBe(true);
    expect(() => assertCoordinatorRuntimePermission(ccCtx, 'plan')).not.toThrow();
    for (const mode of ['default', 'acceptEdits', 'auto', 'bypassPermissions', 'dangerously-skip-permissions']) {
      expect(() => assertCoordinatorRuntimePermission(ccCtx, mode), mode).toThrow(
        'COORDINATOR_WRITE_DENIED',
      );
    }

    // 5. codex: enforces guardrail & rejects unauthorized modes
    const codexCtx = {
      sessionId: peerReviewSessionId,
      employeeId: 'emp-legacy-false',
      homeDir: scratchHome,
      runtime: 'codex' as const,
    };
    expect(shouldEnforceReadOnlyGuardrail(codexCtx)).toBe(true);
    expect(() => assertCoordinatorRuntimePermission(codexCtx, 'read-only-unattended')).not.toThrow();
    expect(() => assertCoordinatorRuntimePermission(codexCtx, 'full_access')).toThrow(
      'COORDINATOR_WRITE_DENIED',
    );

    // 6. antigravity: enforces guardrail & rejects full_access
    const agyCtx = {
      sessionId: peerReviewSessionId,
      employeeId: 'emp-legacy-false',
      homeDir: scratchHome,
      runtime: 'antigravity' as const,
    };
    expect(shouldEnforceReadOnlyGuardrail(agyCtx)).toBe(true);
    expect(() => assertCoordinatorRuntimePermission(agyCtx, 'plan')).not.toThrow();
    expect(() => assertCoordinatorRuntimePermission(agyCtx, 'full_access')).toThrow(
      'COORDINATOR_WRITE_DENIED',
    );

    // 7. Control: SAME employee in a normal desktop session (non-peer_review) is NOT forced read-only
    const normalCtx = {
      sessionId: normalDesktopSessionId,
      employeeId: 'emp-legacy-false',
      homeDir: scratchHome,
      workspacePath: teamWs,
      cwd: callerWs,
      runtime: 'builtin' as const,
    };
    expect(shouldEnforceReadOnlyGuardrail(normalCtx)).toBe(false);
    expect(
      coordinatorToolDenial(normalCtx, 'Write', { file_path: join(callerWs, 'app.ts') }),
    ).toBeUndefined();
    expect(
      coordinatorToolDenial(normalCtx, 'Bash', { command: 'echo ok > out.txt' }),
    ).toBeUndefined();
    expect(() =>
      assertCoordinatorRuntimePermission({ ...normalCtx, runtime: 'claude-code' }, 'acceptEdits'),
    ).not.toThrow();
  });
});

describe('selectedSeatEmployeeIds seat filtering and structured 400 validation gates', () => {
  const sampleEmployees = [
    {
      id: 'emp-legacy-undef',
      name: 'Gemini 顾问',
      roleTitle: '架构评审',
      status: 'active',
      defaultTarget: { runtime: 'antigravity', providerId: 'antigravity-cli', model: 'gemini-4-neon' },
    },
    {
      id: 'emp-legacy-false',
      name: 'GPT 顾问',
      roleTitle: '安全评审',
      status: 'active',
      defaultTarget: { runtime: 'codex', providerId: 'codex-sub', model: 'gpt-5.5' },
    },
    {
      id: 'emp-mod',
      name: '圆桌主持专员',
      roleTitle: '主持人',
      status: 'active',
      defaultTarget: { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-chat' },
    },
  ];

  it('buildPeerReviewSeatSpecs excludes moderator by default, respects empty selectedSeatEmployeeIds=[], and includes explicitly selected moderator', () => {
    const defaultSnap = buildPeerReviewSeatSpecs({ employees: sampleEmployees });
    expect(defaultSnap.seats.map((s) => s.employeeId)).toEqual([
      'emp-legacy-undef',
      'emp-legacy-false',
    ]);
    expect(defaultSnap.excludedModeratorIds).toEqual(['emp-mod']);

    // Explicit empty array MUST NOT fall back to selecting all employees
    const emptySnap = buildPeerReviewSeatSpecs({
      employees: sampleEmployees,
      selectedSeatEmployeeIds: [],
    });
    expect(emptySnap.seats).toEqual([]);

    // Explicit selection deduplicates and allows explicitly opting in a moderator seat
    const withMod = buildPeerReviewSeatSpecs({
      employees: sampleEmployees,
      selectedSeatEmployeeIds: ['emp-legacy-undef', 'emp-mod', 'emp-legacy-undef'],
    });
    expect(withMod.seats.map((s) => s.employeeId)).toEqual(['emp-legacy-undef', 'emp-mod']);
    expect(withMod.excludedModeratorIds).toEqual([]);
  });

  it('POST /api/peer-review/start deduplicates selectedSeatEmployeeIds, auto-populates explicitly selected moderator seat, and starts normally', async () => {
    const createOrGetRun = vi.fn(async (req: CreatePeerReviewRunRequest) => ({
      ok: true,
      created: false,
      run: { runId: 'pr-selected-ok', seats: req.seats } as unknown as PeerReviewRun,
    }));

    const req = new Request('http://127.0.0.1/api/peer-review/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        request: {
          callerSessionId: 'caller-1',
          idempotencyKey: 'idem-seat-ok',
          teamId: 'team-advisory',
          roundMode: 'two_round',
          selectedSeatEmployeeIds: ['emp-legacy-undef', 'emp-mod', 'emp-legacy-undef'],
          seats: [],
        },
        contextPacket: 'ctx',
        advisoryTeamWorkspacePath: teamWs,
        synthesizerSeat: {
          seatId: 'emp-mod',
          employeeId: 'emp-mod',
          displayName: '圆桌主持专员',
          runtime: 'builtin',
          votingEnabled: false,
        },
      }),
    });

    const resp = await handlePeerReviewRoute('/api/peer-review/start', req, {
      rustClient: { createOrGetRun } as unknown as PeerReviewRustClient,
      orchestrator: {} as PeerReviewOrchestrator,
      decisionDispatcher: { dispatchDecisionToMainSession: vi.fn() },
      homeDir: scratchHome,
      loadConfigImpl: () => ({ projects: [], agents: [] }) as never,
    });

    expect(resp?.status).toBe(200);
    expect(createOrGetRun).toHaveBeenCalledTimes(1);
    const passed = createOrGetRun.mock.calls[0][0];
    expect(passed.seats.map((s) => s.employeeId)).toEqual(['emp-legacy-undef', 'emp-mod']);
    expect(passed.seats.every((s) => s.votingEnabled)).toBe(true);
  });

  it('POST /api/peer-review/start rejects < 2 effective seats with 400 PEER_REVIEW_MIN_SEATS_REQUIRED before calling Rust', async () => {
    for (const selectedSeatEmployeeIds of [[], ['emp-legacy-undef'], ['emp-legacy-undef', 'emp-legacy-undef']]) {
      const createOrGetRun = vi.fn();
      const req = new Request('http://127.0.0.1/api/peer-review/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          request: {
            callerSessionId: 'caller-1',
            idempotencyKey: `idem-min-${selectedSeatEmployeeIds.length}`,
            teamId: 'team-advisory',
            roundMode: 'one_round',
            selectedSeatEmployeeIds,
            seats: [],
          },
          contextPacket: 'ctx',
          advisoryTeamWorkspacePath: teamWs,
          synthesizerSeat: {
            seatId: 'emp-mod',
            employeeId: 'emp-mod',
            displayName: '圆桌主持专员',
            runtime: 'builtin',
            votingEnabled: false,
          },
        }),
      });

      const resp = await handlePeerReviewRoute('/api/peer-review/start', req, {
        rustClient: { createOrGetRun } as unknown as PeerReviewRustClient,
        orchestrator: {} as PeerReviewOrchestrator,
        decisionDispatcher: { dispatchDecisionToMainSession: vi.fn() },
        homeDir: scratchHome,
        loadConfigImpl: () => ({ projects: [], agents: [] }) as never,
      });

      expect(resp?.status).toBe(400);
      const body = (await resp?.json()) as { ok: boolean; code?: string };
      expect(body.ok).toBe(false);
      expect(body.code).toBe('PEER_REVIEW_MIN_SEATS_REQUIRED');
      expect(createOrGetRun).toHaveBeenCalledTimes(0);
    }
  });

  it('POST /api/peer-review/start rejects cross-team, missing, or archived employee IDs with 400 PEER_REVIEW_INVALID_SEAT_SELECTION before calling Rust', async () => {
    const invalidCases = [
      ['emp-legacy-undef', 'emp-other-team'],
      ['emp-legacy-undef', 'emp-does-not-exist'],
      ['emp-legacy-undef', 'emp-archived'],
    ];

    for (const selectedSeatEmployeeIds of invalidCases) {
      const createOrGetRun = vi.fn();
      const req = new Request('http://127.0.0.1/api/peer-review/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          request: {
            callerSessionId: 'caller-1',
            idempotencyKey: 'idem-invalid-seat',
            teamId: 'team-advisory',
            roundMode: 'one_round',
            selectedSeatEmployeeIds,
            seats: [],
          },
          contextPacket: 'ctx',
          advisoryTeamWorkspacePath: teamWs,
          synthesizerSeat: {
            seatId: 'emp-mod',
            employeeId: 'emp-mod',
            displayName: '圆桌主持专员',
            runtime: 'builtin',
            votingEnabled: false,
          },
        }),
      });

      const resp = await handlePeerReviewRoute('/api/peer-review/start', req, {
        rustClient: { createOrGetRun } as unknown as PeerReviewRustClient,
        orchestrator: {} as PeerReviewOrchestrator,
        decisionDispatcher: { dispatchDecisionToMainSession: vi.fn() },
        homeDir: scratchHome,
        loadConfigImpl: () => ({ projects: [], agents: [] }) as never,
      });

      expect(resp?.status).toBe(400);
      const body = (await resp?.json()) as { ok: boolean; code?: string };
      expect(body.ok).toBe(false);
      expect(body.code).toBe('PEER_REVIEW_INVALID_SEAT_SELECTION');
      expect(createOrGetRun).toHaveBeenCalledTimes(0);
    }
  });
});
