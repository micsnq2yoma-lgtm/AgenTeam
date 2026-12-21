import { classifySidecarRequest } from '../../server/sidecar-composition';
import { routeSessionSend } from '../../server/inbox/admin-handler';
import { describe, expect, it, vi } from 'vitest';
import {
  countPendingNeedsMeMatters,
  isExecutableDeliverablePath,
  isSafeHttpUrl,
  submitMatterDecision,
} from './matterClient';
import type { MatterDecision, MatterRecord } from '../../shared/types/matter';

const deliver = vi.hoisted(() => vi.fn());
vi.mock('../../server/utils/cancellation', () => ({ cancellableFetch: deliver }));
vi.mock('../../server/SessionStore', () => ({
  getSessionMetadata: () => ({ agentDir: '/workspace' }), getSessionData: () => null,
}));
vi.mock('../../server/employees/employee-store', () => ({
  readEmployees: () => [], isSessionDeleted: () => false,
}));

function makeDecision(overrides: Partial<MatterDecision> = {}): MatterDecision {
  return {
    decisionId: 'dec-1',
    kind: 'business_choice',
    prompt: '采用方案 A 还是方案 B？',
    options: ['方案 A', '方案 B'],
    sourceSessionId: 'sess-origin-1',
    sourceGeneration: 1,
    sourceTurnId: 'turn-1',
    requestId: 'req-1',
    expiresAtMs: null,
    status: 'pending',
    claimedActionId: null,
    claimedRevision: null,
    answer: null,
    resolvedAtMs: null,
    ...overrides,
  };
}

function makeMatter(overrides: Partial<MatterRecord> = {}): MatterRecord {
  return {
    id: 'm-1',
    revision: 2,
    createdAtMs: 1000,
    updatedAtMs: 2000,
    status: 'needs_me',
    title: '发版方案拍板',
    progressSummary: '等待确认',
    teamId: 'team-1',
    workspaceId: 'ws-1',
    ownerEmployeeId: 'emp-1',
    participantEmployeeIds: [],
    initiativeId: null,
    requireHumanAcceptance: false,
    acceptedAtMs: null,
    sourceAnchor: {
      sessionId: 'sess-origin-1',
      messageId: 'msg-1',
      turnId: 'turn-1',
      quote: '请确认发版方案',
      channelKind: 'desktop',
    },
    lockedFields: [],
    decisions: [makeDecision()],
    deliverables: [],
    linkedWatcherTaskIds: [],
    confidenceTier: 'confirmed',
    expiresAtMs: null,
    undoHistory: [],
    ...overrides,
  };
}

describe('matterClient helpers & 3A decision submission', () => {
  it('counts ONLY confirmed needs_me matters with pending/confirming decisions for the sidebar red badge', () => {
    const matters: MatterRecord[] = [
      makeMatter({ id: 'm-pending', status: 'needs_me', decisions: [makeDecision({ status: 'pending' })] }),
      makeMatter({ id: 'm-confirming', status: 'needs_me', decisions: [makeDecision({ status: 'confirming' })] }),
      makeMatter({ id: 'm-in-progress', status: 'in_progress', decisions: [] }),
      makeMatter({ id: 'm-candidate', status: 'needs_me', confidenceTier: 'candidate', decisions: [makeDecision({ status: 'pending' })] }),
      makeMatter({ id: 'm-delivered', status: 'delivered', decisions: [] }),
      makeMatter({ id: 'm-archived', status: 'archived', decisions: [] }),
    ];

    expect(countPendingNeedsMeMatters(matters)).toBe(2);
    expect(countPendingNeedsMeMatters([matters[2]!, matters[3]!, matters[4]!, matters[5]!])).toBe(0);
  });

  it('keeps decision in confirming (does NOT clear badge) when inbox returns queued only (3A contract)', async () => {
    const matter = makeMatter();
    const decision = matter.decisions[0]!;
    const claimFn = vi.fn().mockResolvedValue({
      id: matter.id,
      decisionId: decision.decisionId,
      actionId: 'act-fixed',
      answer: '方案 A',
      revision: 3,
    });
    const confirmFn = vi.fn();
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, queued: true }),
    });

    const result = await submitMatterDecision(
      { matter, decision, answer: '方案 A', actionId: 'act-fixed' },
      { claimFn, confirmFn, fetchFn: fetchFn as unknown as typeof import('@/api/apiFetch').apiFetch },
    );

    expect(claimFn).toHaveBeenCalledTimes(1);
    expect(confirmFn).not.toHaveBeenCalled();
    expect(result).toEqual({
      status: 'confirming',
      actionId: 'act-fixed',
      revision: 3,
      reason: 'awaiting_receipt',
      detail: undefined,
    });
  });

  it('confirms receipt and clears badge ONLY after verified delivery', async () => {
    const matter = makeMatter();
    const decision = matter.decisions[0]!;
    const claimFn = vi.fn().mockResolvedValue({
      id: matter.id,
      decisionId: decision.decisionId,
      actionId: 'act-fixed',
      answer: '方案 A',
      revision: 3,
    });
    const resolvedMatter = makeMatter({
      revision: 4,
      status: 'in_progress',
      decisions: [makeDecision({ status: 'resolved', answer: '方案 A' })],
    });
    const confirmFn = vi.fn().mockResolvedValue(resolvedMatter);
    vi.stubEnv('AGENTEAM_MANAGEMENT_PORT', '43123');
    vi.stubEnv('AGENTEAM_SIDECAR_ROLE', 'global');
    deliver.mockImplementationOnce(async (url, options) => {
      expect(url).toBe('http://127.0.0.1:43123/api/inbox/deliver');
      const { message } = JSON.parse(options.body);
      expect(message).toMatchObject({ toSessionId: decision.sourceSessionId, replyBack: false });
      return Response.json({ ok: true, outcome: { status: 'delivered', message_id: message.messageId } });
    });
    const fetchFn = vi.fn(async (path: string, options: RequestInit) => {
      expect(classifySidecarRequest(new Request('http://localhost' + path, options))).toBe('common');
      return Response.json(await routeSessionSend(JSON.parse(String(options.body)), 'internal-session', () => ''));
    });

    const result = await submitMatterDecision(
      { matter, decision, answer: '方案 A', actionId: 'act-fixed' },
      { claimFn, confirmFn, fetchFn: fetchFn as unknown as typeof import('@/api/apiFetch').apiFetch },
    );

    vi.unstubAllEnvs();
    expect(deliver, JSON.stringify(result)).toHaveBeenCalledOnce();
    expect(fetchFn.mock.calls[0][0]).toBe('/api/admin/session/send');
    expect(JSON.parse(String(fetchFn.mock.calls[0][1].body))).toMatchObject({
      toSessionId: decision.sourceSessionId, messageId: 'act-fixed', replyBack: false,
    });
    expect(confirmFn).toHaveBeenCalledWith({
      id: matter.id,
      decisionId: decision.decisionId,
      actionId: 'act-fixed',
    });
    expect(result).toEqual({
      status: 'resolved',
      matter: resolvedMatter,
      actionId: 'act-fixed',
    });
  });

  it('never remotely approves approval decisions and reports session_unavailable on 404 without rerouting', async () => {
    const approvalMatter = makeMatter({
      decisions: [makeDecision({ kind: 'approval' })],
    });
    const claimFn = vi.fn();
    const resApproval = await submitMatterDecision(
      { matter: approvalMatter, decision: approvalMatter.decisions[0]!, answer: '批准' },
      { claimFn },
    );
    expect(resApproval.status).toBe('confirming');
    if (resApproval.status === 'confirming') {
      expect(resApproval.reason).toBe('navigate_approval');
    }
    expect(claimFn).not.toHaveBeenCalled();

    const matter = makeMatter();
    const claimFn2 = vi.fn().mockResolvedValue({
      id: matter.id,
      decisionId: 'dec-1',
      actionId: 'act-404',
      answer: '方案 A',
      revision: 3,
    });
    const fetch404 = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    const res404 = await submitMatterDecision(
      { matter, decision: matter.decisions[0]!, answer: '方案 A', actionId: 'act-404' },
      { claimFn: claimFn2, fetchFn: fetch404 as unknown as typeof import('@/api/apiFetch').apiFetch },
    );
    expect(res404).toMatchObject({ status: 'confirming', reason: 'session_unavailable' });
  });

  it('rejects an unrelated delivery receipt', async () => {
    const matter = makeMatter();
    const confirmFn = vi.fn();
    const result = await submitMatterDecision(
      { matter, decision: matter.decisions[0]!, answer: 'yes', actionId: 'act' },
      { claimFn: vi.fn().mockResolvedValue({ revision: 3 }), confirmFn,
        fetchFn: async () => Response.json({ success: true, delivered: true, messageId: 'other' }) },
    );
    expect(result.status).toBe('confirming');
    expect(confirmFn).not.toHaveBeenCalled();
  });

  it('blocks executable local extensions and restricts URLs to http/https', () => {
    expect(isExecutableDeliverablePath('C:/tmp/run.exe')).toBe(true);
    expect(isExecutableDeliverablePath('C:/tmp/script.ps1')).toBe(true);
    expect(isExecutableDeliverablePath('C:/tmp/setup.msi')).toBe(true);
    expect(isExecutableDeliverablePath('C:/tmp/report.pdf')).toBe(false);

    expect(isSafeHttpUrl('https://github.com/org/repo/pull/393')).toBe(true);
    expect(isSafeHttpUrl('http://localhost:3000')).toBe(true);
    expect(isSafeHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeHttpUrl('file:///C:/Windows/System32/cmd.exe')).toBe(false);
  });
});
