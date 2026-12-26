import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  COORDINATED_REPLY_MAX_BYTES,
  materializeReplyBody,
} from '../inbox/reply-body';
import { handleEmployeeList, handleEmployeeUpdate } from './admin-handlers';
import {
  upsertEmployee,
  type EmployeeRecord,
} from './employee-store';
import {
  evaluateHierarchyDispatchAdmission,
  MAX_REJECTION_MESSAGE_BYTES,
  readHierarchyLedger,
  type SessionLiveHealth,
} from './hierarchy-policy';

function makeEmployee(
  id: string,
  teamAgentId: string,
  name: string,
  sessionId: string,
  extra: Partial<EmployeeRecord> = {},
): EmployeeRecord {
  const now = new Date().toISOString();
  return {
    id,
    teamAgentId,
    name,
    activeSessionId: sessionId,
    archivedSessionIds: ['old-sess-1', 'old-sess-2'],
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

function seedHierarchicalTeam(homeDir: string, teamId = 'team-big') {
  const lead = makeEmployee('emp-lead', teamId, '项目负责人', 'sess-lead', {
    roleTitle: '项目负责人',
  });
  const coord1 = makeEmployee('emp-coord-1', teamId, '内核与渠道助理', 'sess-coord-1', {
    roleTitle: '内核与渠道助理',
    tier: 'coordinator',
  });
  const coord2 = makeEmployee('emp-coord-2', teamId, '平台与生态助理', 'sess-coord-2', {
    roleTitle: '平台与生态助理',
    tier: 'coordinator',
  });
  const workers = Array.from({ length: 6 }, (_, i) =>
    makeEmployee(`emp-w-${i + 1}`, teamId, `研发员工${i + 1}`, `sess-w-${i + 1}`, {
      defaultTarget: {
        executor: 'agy-acp',
        providerId: 'antigravity-cli',
        modelId: 'gemini-4-neon',
        reasoningEffort: 'medium',
        runtimeSource: 'system-cli',
      },
    }),
  );
  for (const emp of [lead, coord1, coord2, ...workers]) {
    upsertEmployee(emp, { homeDir });
  }
  return { lead, coord1, coord2, workers };
}

describe('ISS-045 Wave 2 unified hierarchy dispatch admission, folding & short receipt', () => {
  let homeDir: string;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'agenteam-iss045-w2-'));
  });

  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
  });

  it('keeps <8 seat teams and 5-seat advisory teams (with 圆桌主持专员) 100% flat without interception', () => {
    const advisoryMembers = [
      makeEmployee('adv-lead', 'team-adv', '顾问团队负责人', 'sess-adv-lead', { roleTitle: '顾问团队负责人' }),
      makeEmployee('adv-host', 'team-adv', '圆桌主持专员', 'sess-adv-host', { roleTitle: '圆桌主持专员' }),
      makeEmployee('adv-1', 'team-adv', 'Claude 顾问', 'sess-adv-1', { roleTitle: '架构顾问' }),
      makeEmployee('adv-2', 'team-adv', 'Gemini 顾问', 'sess-adv-2', { roleTitle: '架构顾问' }),
      makeEmployee('adv-3', 'team-adv', 'GPT 顾问', 'sess-adv-3', { roleTitle: '架构顾问' }),
    ];
    for (const emp of advisoryMembers) {
      upsertEmployee(emp, { homeDir });
    }

    for (let i = 0; i < 10; i++) {
      const target = advisoryMembers[2 + (i % 3)]!;
      const res = evaluateHierarchyDispatchAdmission(
        {
          callerSessionId: 'sess-adv-lead',
          targetSessionId: target.activeSessionId,
          sourceKind: 'internal-session',
          prompt: `round ${i}`,
          expectedOwnerEmployeeId: target.id,
        },
        { homeDir },
      );
      expect(res.allow).toBe(true);
      if (res.allow) {
        expect(res.exemptReason).toBe('flat_team');
      }
    }
  });

  it('allows below-threshold dispatches silently, then rejects with <400B OWNER_REQUIRED at 3rd item/worker', () => {
    const { lead, workers } = seedHierarchicalTeam(homeDir);

    // 1st and 2nd frontline dispatches: below threshold (workItems < 3, distinctWorkers < 3)
    const r1 = evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: workers[0]!.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'small fix 1',
        expectedOwnerEmployeeId: workers[0]!.id,
        hierarchy: { matterId: 'matter-100' },
      },
      { homeDir, getSessionState: () => 'idle' },
    );
    expect(r1.allow).toBe(true);

    const r2 = evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: workers[1]!.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'small fix 2',
        expectedOwnerEmployeeId: workers[1]!.id,
        hierarchy: { matterId: 'matter-100' },
      },
      { homeDir, getSessionState: () => 'idle' },
    );
    expect(r2.allow).toBe(true);

    // 3rd dispatch hits threshold -> OWNER_REQUIRED with <400 UTF-8 bytes & inline candidates
    const r3 = evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: workers[2]!.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'third item hits gate',
        expectedOwnerEmployeeId: workers[2]!.id,
        hierarchy: { matterId: 'matter-100' },
      },
      { homeDir, getSessionState: () => 'idle' },
    );
    expect(r3.allow).toBe(false);
    if (!r3.allow) {
      expect(r3.code).toBe('OWNER_REQUIRED');
      expect(r3.status).toBe(409);
      expect(Buffer.byteLength(r3.message, 'utf8')).toBeLessThanOrEqual(MAX_REJECTION_MESSAGE_BYTES);
      expect(r3.message).toContain('emp-coord-1');
      expect(r3.candidates?.length).toBe(2);
    }
  });

  it('enforces OWNED_BY across employee reset, blocks multi-coordinator chaining, and supports --reassign-owner', () => {
    const { lead, coord1, coord2, workers } = seedHierarchicalTeam(homeDir);

    // Lead delegates matter-200 to coord1 -> binds ownerEmployeeId = emp-coord-1
    const bind = evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: coord1.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'own matter-200',
        expectedOwnerEmployeeId: coord1.id,
        hierarchy: { matterId: 'matter-200' },
      },
      { homeDir, getSessionState: () => 'idle' },
    );
    expect(bind.allow).toBe(true);

    // Simulate coord1 `employee reset` rotating activeSessionId -> ownerEmployeeId stays bound!
    upsertEmployee(
      {
        ...coord1,
        activeSessionId: 'sess-coord-1-rotated',
        archivedSessionIds: [...coord1.archivedSessionIds, coord1.activeSessionId],
      },
      { homeDir },
    );

    // Lead bypassing bound owner to frontline worker -> OWNED_BY (<400B)
    const bypass = evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: workers[0]!.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'bypass owner',
        expectedOwnerEmployeeId: workers[0]!.id,
        hierarchy: { matterId: 'matter-200' },
      },
      { homeDir, getSessionState: () => 'idle' },
    );
    expect(bypass.allow).toBe(false);
    if (!bypass.allow) {
      expect(bypass.code).toBe('OWNED_BY');
      expect(bypass.ownerEmployeeId).toBe('emp-coord-1');
      expect(Buffer.byteLength(bypass.message, 'utf8')).toBeLessThanOrEqual(MAX_REJECTION_MESSAGE_BYTES);
    }

    // Multi-coordinator chaining (coord1 -> coord2 without --reassign-owner) -> OWNED_BY
    const chain = evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: 'sess-coord-1-rotated',
        targetSessionId: coord2.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'pass to coord2',
        expectedOwnerEmployeeId: coord2.id,
        hierarchy: { matterId: 'matter-200' },
      },
      { homeDir, getSessionState: () => 'idle' },
    );
    expect(chain.allow).toBe(false);
    if (!chain.allow) {
      expect(chain.code).toBe('OWNED_BY');
    }

    // Explicit --reassign-owner transfers ownership cleanly
    const reassigned = evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: coord2.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'handover matter-200',
        expectedOwnerEmployeeId: coord2.id,
        hierarchy: { matterId: 'matter-200', reassignOwnerEmployeeId: coord2.id },
      },
      { homeDir, getSessionState: () => 'idle' },
    );
    expect(reassigned.allow).toBe(true);
    const ledger = readHierarchyLedger({ homeDir });
    expect(ledger.scopes['matter:matter-200']?.ownerEmployeeId).toBe(coord2.id);
    expect(ledger.scopes['matter:matter-200']?.reassignments).toHaveLength(1);
  });

  it('validates --direct reasons, blocks fake owner_unavailable, and mirrors valid bypasses with 0-Token audit', () => {
    const { lead, coord1, workers } = seedHierarchicalTeam(homeDir);

    // Bind owner = coord1
    evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: coord1.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'own matter-300',
        expectedOwnerEmployeeId: coord1.id,
        hierarchy: { matterId: 'matter-300' },
      },
      { homeDir, getSessionState: () => 'idle' },
    );

    // Disallowed legacy reason `single_fix` -> rejected
    const badReason = evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: workers[0]!.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'try single_fix',
        hierarchy: { matterId: 'matter-300', directReason: 'single_fix' },
      },
      { homeDir, getSessionState: () => 'idle' },
    );
    expect(badReason.allow).toBe(false);
    if (!badReason.allow) expect(badReason.code).toBe('INVALID_DIRECT_REASON');

    // Fake owner_unavailable when coord1 is healthy idle -> OWNER_AVAILABLE
    const fakeUnavailable = evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: workers[0]!.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'pretend unavailable',
        hierarchy: { matterId: 'matter-300', directReason: 'owner_unavailable' },
      },
      { homeDir, getSessionState: () => 'idle' },
    );
    expect(fakeUnavailable.allow).toBe(false);
    if (!fakeUnavailable.allow) expect(fakeUnavailable.code).toBe('OWNER_AVAILABLE');

    // Genuine owner_unavailable when coord1 is stalled -> allowed + audited in ledger
    const healthMap: Record<string, SessionLiveHealth> = { 'sess-coord-1': 'stalled' };
    const realUnavailable = evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: workers[0]!.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'real hotfix while coord stalled',
        hierarchy: { matterId: 'matter-300', directReason: 'owner_unavailable' },
      },
      { homeDir, getSessionState: (sid) => healthMap[sid] ?? 'idle' },
    );
    expect(realUnavailable.allow).toBe(true);
    if (realUnavailable.allow) expect(realUnavailable.directBypassRecorded).toBe(true);

    const ledger = readHierarchyLedger({ homeDir });
    expect(ledger.scopes['matter:matter-300']?.directBypasses).toHaveLength(1);
    expect(ledger.scopes['matter:matter-300']?.directBypasses[0]?.reason).toBe('owner_unavailable');
  });

  it('exempts meeting orchestrator, external-cli, cross-team, and fails open on internal store errors', () => {
    const { lead, workers } = seedHierarchicalTeam(homeDir);

    // Meeting orchestrator exemption
    const meetingRes = evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: workers[0]!.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'meeting forward',
        hierarchy: { meetingExempt: true, matterId: 'matter-400' },
      },
      { homeDir },
    );
    expect(meetingRes.allow).toBe(true);
    if (meetingRes.allow) expect(meetingRes.exemptReason).toBe('meeting_orchestrator');

    // External CLI exemption
    const extRes = evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: '',
        targetSessionId: workers[0]!.activeSessionId,
        sourceKind: 'external-cli',
        prompt: 'human cli send',
      },
      { homeDir },
    );
    expect(extRes.allow).toBe(true);

    // Internal exception -> MUST Fail-Open
    const failOpenRes = evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: workers[0]!.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'during disk corruption',
      },
      {
        homeDir,
        readStore: () => {
          throw new Error('simulated EIO store failure');
        },
      },
    );
    expect(failOpenRes.allow).toBe(true);
    if (failOpenRes.allow) expect(failOpenRes.failOpen).toBe(true);
  });

  it('folds frontline pool in default internal employee list, strips archivedSessionIds, and expands with --all', async () => {
    const { lead } = seedHierarchicalTeam(homeDir, 'team-big');
    // Add another team to confirm default same-team scoping hides cross-team seats.
    upsertEmployee(makeEmployee('other-1', 'team-other', '其他团队员工', 'sess-other-1'), { homeDir });

    // Default internal list: same-team only, lead + 2 coordinators visible, 6 workers folded
    const folded = handleEmployeeList(
      {},
      { homeDir, callerSessionId: lead.activeSessionId, sourceKind: 'internal-session', getSessionState: () => 'idle' },
    );
    expect(folded.success).toBe(true);
    const visibleRows = folded.employees as Array<Record<string, unknown>>;
    expect(visibleRows).toHaveLength(3);
    expect(visibleRows.every((r) => r.archivedSessionIds === undefined)).toBe(true);
    const pool = folded.foldedPool as { count: number; idle: number; hint: string };
    expect(pool.count).toBe(6);
    expect(pool.idle).toBe(6);
    expect(pool.hint).toContain('--all');

    // `--all`: full expanded roster including cross-team seats & archivedSessionIds
    const expanded = handleEmployeeList(
      { all: true },
      { homeDir, callerSessionId: lead.activeSessionId, sourceKind: 'internal-session' },
    );
    expect((expanded.employees as unknown[]).length).toBe(10);

    // Tier-only update via handleEmployeeUpdate (decoupled from forbidDirectCodeWrites)
    const tierRes = await handleEmployeeUpdate(
      { employeeId: 'emp-w-1', tier: 'coordinator' },
      { callerSessionId: lead.activeSessionId, sourceKind: 'internal-session', homeDir },
    );
    expect(tierRes.success).toBe(true);
    const updatedEmp = tierRes.employee as EmployeeRecord;
    expect(updatedEmp.tier).toBe('coordinator');
    expect(updatedEmp.coordinatorGuardrails?.forbidDirectCodeWrites).toBeUndefined();
  });

  it('materializes coordinated replies >1.5KB to inbox-refs and returns <=1.5KB receipt with ref path', async () => {
    const refDir = join(homeDir, 'inbox-refs');
    const longBody = '详细验收证据行：'.repeat(300); // > 6KB UTF-8
    const materialized = await materializeReplyBody(longBody, {
      messageId: 'msg-coord-long',
      refDir,
      status: 'ok',
      maxInlineBytes: COORDINATED_REPLY_MAX_BYTES,
    });

    expect(materialized.refPath).toBeTruthy();
    expect(existsSync(materialized.refPath!)).toBe(true);
    expect(readFileSync(materialized.refPath!, 'utf8')).toBe(longBody);
    expect(Buffer.byteLength(materialized.text, 'utf8')).toBeLessThanOrEqual(COORDINATED_REPLY_MAX_BYTES);
    expect(materialized.text).toContain(`ref: ${materialized.refPath}`);
  });
});
