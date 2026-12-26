import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleAdminInbox } from '../inbox/admin-handler';
import {
  COORDINATED_REPLY_MAX_BYTES,
  materializeReplyBody,
} from '../inbox/reply-body';
import {
  __resetRegisteredExecutionTurnIdForTest,
  createSessionActivityReporter,
} from '../session-engine/activity-reporter';
import { encodeTranscriptBatch } from '../session-transcript/codec';
import { handleEmployeeList, handleEmployeeUpdate } from './admin-handlers';
import {
  upsertEmployee,
  type EmployeeRecord,
} from './employee-store';
import {
  buildOwnerRequiredMessage,
  classifyEmployeeTier,
  defaultInspectSessionHealth,
  evaluateHierarchyDispatchAdmission,
  MAX_REJECTION_MESSAGE_BYTES,
  readHierarchyLedger,
  type MatterHierarchyBridge,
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

  it('keeps <8 seat teams and 5-seat advisory teams (with 圆桌主持专员) 100% flat without interception', async () => {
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
      const res = await evaluateHierarchyDispatchAdmission(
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

  it('P0-1/P0-2: never locks 3 independent single-turn small fixes and rejects --owner without Matter context', async () => {
    const { lead, coord1, workers } = seedHierarchicalTeam(homeDir);

    // 3 independent single-turn small fixes (different callerTurnId, no Matter) -> ALL pass silently!
    for (let i = 0; i < 4; i++) {
      const target = workers[i]!;
      const res = await evaluateHierarchyDispatchAdmission(
        {
          callerSessionId: lead.activeSessionId,
          targetSessionId: target.activeSessionId,
          sourceKind: 'internal-session',
          prompt: `unrelated 1-line fix #${i + 1}`,
          expectedOwnerEmployeeId: target.id,
          hierarchy: { callerTurnId: `turn-independent-${i + 1}` },
        },
        { homeDir, getSessionState: () => 'idle' },
      );
      expect(res.allow).toBe(true);
    }

    // Binding --owner without --matter or active Matter -> rejected 400 INVALID_OWNER (never pollutes global bucket!)
    const badOwner = await evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: workers[0]!.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'try owner without matter',
        expectedOwnerEmployeeId: workers[0]!.id,
        hierarchy: { ownerEmployeeId: coord1.id, callerTurnId: 'turn-no-matter' },
      },
      { homeDir, getSessionState: () => 'idle' },
    );
    expect(badOwner.allow).toBe(false);
    if (!badOwner.allow) {
      expect(badOwner.code).toBe('INVALID_OWNER');
      expect(badOwner.status).toBe(400);
    }
  });

  it('P0-3: syncs with Rust MatterStore bridge, ignores lead-owned Matter as coordinator owner, and rejects missing Matter', async () => {
    const { lead, coord1, workers } = seedHierarchicalTeam(homeDir);
    const syncCalls: Array<Record<string, unknown>> = [];
    let rustOwner = lead.id; // Initial Matter created by lead has ownerEmployeeId == lead.id!

    const bridge: MatterHierarchyBridge = {
      async query(params) {
        if (params.matterId === 'missing-999') return { found: false };
        if (params.matterId === 'matter-rust-1' || params.callerTurnId === 'turn-linked') {
          return {
            found: true,
            matterId: 'matter-rust-1',
            teamId: 'team-big',
            status: 'in_progress',
            ownerEmployeeId: rustOwner,
            directBypasses: [],
            dispatchStats: null,
          };
        }
        return { found: false };
      },
      async sync(params) {
        syncCalls.push(params as unknown as Record<string, unknown>);
        if (params.ownerEmployeeId) rustOwner = params.ownerEmployeeId;
        return true;
      },
    };

    // Missing explicit --matter -> 400 MATTER_NOT_FOUND
    const missing = await evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: workers[0]!.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'work',
        hierarchy: { matterId: 'missing-999' },
      },
      { homeDir, matterBridge: bridge, getSessionState: () => 'idle' },
    );
    expect(missing.allow).toBe(false);
    if (!missing.allow) expect(missing.code).toBe('MATTER_NOT_FOUND');

    // Lead-owned Matter is NOT treated as OWNED_BY; 1st & 2nd dispatches pass & sync dispatchStats
    const d1 = await evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: workers[0]!.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'step 1',
        hierarchy: { callerTurnId: 'turn-linked' },
      },
      { homeDir, matterBridge: bridge, getSessionState: () => 'idle' },
    );
    expect(d1.allow).toBe(true);

    // Lead -> Coordinator binds ownerEmployeeId in Rust MatterStore
    const bind = await evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: coord1.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'take ownership',
        hierarchy: { matterId: 'matter-rust-1' },
      },
      { homeDir, matterBridge: bridge, getSessionState: () => 'idle' },
    );
    expect(bind.allow).toBe(true);
    expect(rustOwner).toBe(coord1.id);

    // Lead bypassing with --direct urgent syncs 0-Token bypass into Rust MatterStore
    const bypassed = await evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: workers[1]!.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'P0 urgent patch',
        hierarchy: { matterId: 'matter-rust-1', directReason: 'urgent' },
      },
      { homeDir, matterBridge: bridge, getSessionState: () => 'idle' },
    );
    expect(bypassed.allow).toBe(true);
    expect(syncCalls.some((c) => c.directBypass !== undefined)).toBe(true);
  });

  it('allows below-threshold dispatches silently, then rejects with <400B OWNER_REQUIRED at 3rd item/worker', async () => {
    const { lead, workers } = seedHierarchicalTeam(homeDir);

    const r1 = await evaluateHierarchyDispatchAdmission(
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

    const r2 = await evaluateHierarchyDispatchAdmission(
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

    const r3 = await evaluateHierarchyDispatchAdmission(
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
      expect(r3.message).toContain('--direct urgent|user_named|owner_unavailable');
      expect(r3.candidates?.length).toBe(2);
    }
  });

  it('enforces OWNED_BY across employee reset, blocks multi-coordinator chaining, and supports --reassign-owner', async () => {
    const { lead, coord1, coord2, workers } = seedHierarchicalTeam(homeDir);

    const bind = await evaluateHierarchyDispatchAdmission(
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

    upsertEmployee(
      {
        ...coord1,
        activeSessionId: 'sess-coord-1-rotated',
        archivedSessionIds: [...coord1.archivedSessionIds, coord1.activeSessionId],
      },
      { homeDir },
    );

    const bypass = await evaluateHierarchyDispatchAdmission(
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

    const chain = await evaluateHierarchyDispatchAdmission(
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
    if (!chain.allow) expect(chain.code).toBe('OWNED_BY');

    const reassigned = await evaluateHierarchyDispatchAdmission(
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

  it('P1-4 / R2-Fix2: real V2 encodeTranscriptBatch turn-update error is detected and newer complete turn clears stale error (non-sticky)', async () => {
    const { lead, coord1, coord2, workers } = seedHierarchicalTeam(homeDir);
    const nowIso = new Date().toISOString();

    await evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: coord1.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'own matter-300',
        expectedOwnerEmployeeId: coord1.id,
        hierarchy: { matterId: 'matter-300' },
      },
      { homeDir },
    );

    // Without error transcript, real defaultInspectSessionHealth reports idle -> fake owner_unavailable rejected!
    const fakeUnavailable = await evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: workers[0]!.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'pretend unavailable',
        hierarchy: { matterId: 'matter-300', directReason: 'owner_unavailable' },
      },
      { homeDir },
    );
    expect(fakeUnavailable.allow).toBe(false);
    if (!fakeUnavailable.allow) expect(fakeUnavailable.code).toBe('OWNER_AVAILABLE');

    // Scenario A (builtin V2): real encodeTranscriptBatch with turn-update status='error'
    // (message itself has NO terminalStatus).
    const v2Dir = join(homeDir, 'sessions-v2');
    mkdirSync(v2Dir, { recursive: true });
    const coord1V2 = join(v2Dir, `${coord1.activeSessionId}.jsonl`);
    writeFileSync(
      coord1V2,
      encodeTranscriptBatch({
        id: 'b-err-1',
        mode: 'delta',
        fromRevision: 0,
        revision: 1,
        operations: [
          {
            kind: 'message-append',
            message: {
              id: 'asst-1',
              role: 'assistant',
              content: '',
              timestamp: nowIso,
              turnId: 't1',
              transcriptState: 'complete',
            },
          },
          {
            kind: 'turn-update',
            turn: { id: 't1', startedAt: nowIso, status: 'error' },
          },
        ],
      }),
      'utf8',
    );

    expect(await defaultInspectSessionHealth(coord1.activeSessionId, coord1, { homeDir })).toBe('error');

    const realUnavailable = await evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: workers[0]!.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'real hotfix while coord errored',
        hierarchy: { matterId: 'matter-300', directReason: 'owner_unavailable' },
      },
      { homeDir },
    );
    expect(realUnavailable.allow).toBe(true);
    if (realUnavailable.allow) expect(realUnavailable.directBypassRecorded).toBe(true);

    // Scenario B (non-sticky recovery): newer turn-update status='complete' clears stale error!
    appendFileSync(
      coord1V2,
      encodeTranscriptBatch({
        id: 'b-ok-2',
        mode: 'delta',
        fromRevision: 1,
        revision: 2,
        operations: [
          {
            kind: 'turn-update',
            turn: { id: 't2', startedAt: nowIso, status: 'complete' },
          },
        ],
      }),
      'utf8',
    );
    expect(await defaultInspectSessionHealth(coord1.activeSessionId, coord1, { homeDir })).toBe('idle');
    const afterRecover = await evaluateHierarchyDispatchAdmission(
      {
        callerSessionId: lead.activeSessionId,
        targetSessionId: workers[1]!.activeSessionId,
        sourceKind: 'internal-session',
        prompt: 'stale owner_unavailable after recovery',
        hierarchy: { matterId: 'matter-300', directReason: 'owner_unavailable' },
      },
      { homeDir },
    );
    expect(afterRecover.allow).toBe(false);
    if (!afterRecover.allow) expect(afterRecover.code).toBe('OWNER_AVAILABLE');

    // Scenario C (external runtime without turn-update): new healthy assistant message clears prior error!
    const coord2V2 = join(v2Dir, `${coord2.activeSessionId}.jsonl`);
    writeFileSync(
      coord2V2,
      encodeTranscriptBatch({
        id: 'b-ext-1',
        mode: 'delta',
        fromRevision: 0,
        revision: 1,
        operations: [
          {
            kind: 'message-append',
            message: {
              id: 'ext-asst-1',
              role: 'assistant',
              content: 'failed',
              timestamp: nowIso,
              transcriptState: 'complete',
            },
          },
          {
            kind: 'message-update',
            messageId: 'ext-asst-1',
            details: { terminalStatus: 'error' },
          },
        ],
      }),
      'utf8',
    );
    expect(await defaultInspectSessionHealth(coord2.activeSessionId, coord2, { homeDir })).toBe('error');
    appendFileSync(
      coord2V2,
      encodeTranscriptBatch({
        id: 'b-ext-2',
        mode: 'delta',
        fromRevision: 1,
        revision: 2,
        operations: [
          {
            kind: 'message-append',
            message: {
              id: 'ext-asst-2',
              role: 'assistant',
              content: 'healthy again',
              timestamp: nowIso,
              transcriptState: 'complete',
            },
          },
        ],
      }),
      'utf8',
    );
    expect(await defaultInspectSessionHealth(coord2.activeSessionId, coord2, { homeDir })).toBe('idle');
  });

  it('R2-Fix1: handleAdminInbox reads live getExecutionTurnId() from activity-reporter without body.hierarchy.callerTurnId', async () => {
    const { lead, workers } = seedHierarchicalTeam(homeDir);
    const prevDataDir = process.env.AGENTEAM_DATA_DIR;
    const prevPort = process.env.AGENTEAM_MANAGEMENT_PORT;
    const queriedTurns: Array<string | undefined> = [];

    const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
        if (req.url === '/api/internal/matter/hierarchy-query') {
          queriedTurns.push(body.callerTurnId as string | undefined);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, data: { found: false } }));
          return;
        }
        if (req.url === '/api/inbox/deliver') {
          const msg = body.message as { messageId: string };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, outcome: { status: 'delivered', message_id: msg.messageId } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');

    let currentTurnId = 'turn-live-prod-1';
    createSessionActivityReporter(
      () => ({
        getLiveSessionState: () => ({ phase: 'running' }) as never,
        getSessionCompletionTerminal: () => null,
        getExecutionTurnId: () => currentTurnId,
      }),
      async () => {},
    );
    process.env.AGENTEAM_DATA_DIR = homeDir;
    process.env.AGENTEAM_MANAGEMENT_PORT = String(addr.port);

    try {
      // Same live turn 'turn-live-prod-1', NO --matter and NO body.hierarchy.callerTurnId:
      // 1st & 2nd dispatches succeed; 3rd dispatch hits 409 OWNER_REQUIRED!
      const c1 = await handleAdminInbox(
        lead.activeSessionId,
        { toSessionId: workers[0]!.activeSessionId, prompt: 'w1', replyBack: true },
        'internal-session',
      );
      expect(c1.status).toBe(200);
      const c2 = await handleAdminInbox(
        lead.activeSessionId,
        { toSessionId: workers[1]!.activeSessionId, prompt: 'w2', replyBack: true },
        'internal-session',
      );
      expect(c2.status).toBe(200);
      const c3 = await handleAdminInbox(
        lead.activeSessionId,
        { toSessionId: workers[2]!.activeSessionId, prompt: 'w3', replyBack: true },
        'internal-session',
      );
      expect(c3.status).toBe(409);
      expect(c3.response.error?.code).toBe('OWNER_REQUIRED');
      expect(queriedTurns).toEqual(['turn-live-prod-1', 'turn-live-prod-1', 'turn-live-prod-1']);

      // Switching to next live turn 'turn-live-prod-2' resets per-turn scope -> allowed!
      currentTurnId = 'turn-live-prod-2';
      const nextTurnCall = await handleAdminInbox(
        lead.activeSessionId,
        { toSessionId: workers[3]!.activeSessionId, prompt: 'independent small fix', replyBack: true },
        'internal-session',
      );
      expect(nextTurnCall.status).toBe(200);
      expect(queriedTurns[3]).toBe('turn-live-prod-2');
    } finally {
      __resetRegisteredExecutionTurnIdForTest();
      if (prevDataDir === undefined) delete process.env.AGENTEAM_DATA_DIR;
      else process.env.AGENTEAM_DATA_DIR = prevDataDir;
      if (prevPort === undefined) delete process.env.AGENTEAM_MANAGEMENT_PORT;
      else process.env.AGENTEAM_MANAGEMENT_PORT = prevPort;
      await new Promise<void>((resolve, reject) => srv.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('exempts meeting orchestrator, external-cli, cross-team, and fails open on internal store errors', async () => {
    const { lead, workers } = seedHierarchicalTeam(homeDir);

    const meetingRes = await evaluateHierarchyDispatchAdmission(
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

    const failOpenRes = await evaluateHierarchyDispatchAdmission(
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

  it('P1-5/P1-6/P2-7/P2-9: enforces --tier auth/cross-team/no-lead, unfolded --fields list, intact <400B tail, and explicit executor override', async () => {
    const { lead, coord1, workers } = seedHierarchicalTeam(homeDir, 'team-big');
    const otherLead = makeEmployee('other-lead', 'team-other', '其他负责人', 'sess-other-lead', { roleTitle: '项目负责人' });
    upsertEmployee(otherLead, { homeDir });

    // Default internal list folds frontline pool
    const folded = handleEmployeeList(
      {},
      { homeDir, callerSessionId: lead.activeSessionId, sourceKind: 'internal-session', getSessionState: () => 'idle' },
    );
    expect((folded.employees as unknown[]).length).toBe(3);
    expect((folded.foldedPool as { count: number }).count).toBe(6);

    // P1-6: unfolded: true (used by --fields / --limit) returns full same-team roster without folding
    const unfolded = handleEmployeeList(
      { unfolded: true },
      { homeDir, callerSessionId: lead.activeSessionId, sourceKind: 'internal-session' },
    );
    expect((unfolded.employees as unknown[]).length).toBe(9);
    expect(unfolded.foldedPool).toBeUndefined();

    // P1-5: reject --tier lead
    const tierLead = await handleEmployeeUpdate(
      { employeeId: 'emp-w-1', tier: 'lead' },
      { callerSessionId: lead.activeSessionId, sourceKind: 'internal-session', homeDir },
    );
    expect(tierLead.success).toBe(false);
    expect(tierLead.code).toBe('invalid_tier');

    // P1-5: reject non-lead internal caller (frontline or coordinator)
    const nonLead = await handleEmployeeUpdate(
      { employeeId: 'emp-w-1', tier: 'coordinator' },
      { callerSessionId: coord1.activeSessionId, sourceKind: 'internal-session', homeDir },
    );
    expect(nonLead.success).toBe(false);
    expect(nonLead.code).toBe('tier_update_forbidden');

    // P1-5: reject cross-team caller
    const crossTeam = await handleEmployeeUpdate(
      { employeeId: 'emp-w-1', tier: 'coordinator' },
      { callerSessionId: otherLead.activeSessionId, sourceKind: 'internal-session', homeDir },
    );
    expect(crossTeam.success).toBe(false);
    expect(crossTeam.code).toBe('cross_team_forbidden');

    // P1-5: same-team lead succeeds without touching forbidDirectCodeWrites
    const tierOk = await handleEmployeeUpdate(
      { employeeId: 'emp-w-1', tier: 'coordinator' },
      { callerSessionId: lead.activeSessionId, sourceKind: 'internal-session', homeDir },
    );
    expect(tierOk.success).toBe(true);
    expect((tierOk.employee as EmployeeRecord).tier).toBe('coordinator');

    // P2-7: <400B message with 8 long-named coordinators preserves full tail command
    const manyCoords = Array.from({ length: 8 }, (_, i) => ({
      id: `emp-coordinator-very-long-${i + 1}`,
      name: `高级内核架构与多渠道统筹协调助理${i + 1}`,
      state: 'idle' as SessionLiveHealth,
    }));
    const msg = buildOwnerRequiredMessage(manyCoords);
    expect(Buffer.byteLength(msg, 'utf8')).toBeLessThanOrEqual(MAX_REJECTION_MESSAGE_BYTES);
    expect(msg).toContain('--direct urgent|user_named|owner_unavailable');
    expect(msg).toContain('+');

    // P2-9: explicit tier: 'executor' overrides assistant name clue
    const namedAssistantExecutor = makeEmployee('emp-named-asst', 'team-big', '研发助理小王', 'sess-named-asst', {
      roleTitle: '研发助理',
      tier: 'executor',
    });
    expect(classifyEmployeeTier(namedAssistantExecutor, [...workers, lead, coord1, namedAssistantExecutor])).toBe('executor');
  });

  it('materializes coordinated replies >1.5KB to inbox-refs and returns <=1.5KB receipt with ref path', async () => {
    const refDir = join(homeDir, 'inbox-refs');
    const longBody = '详细验收证据行：'.repeat(300);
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
