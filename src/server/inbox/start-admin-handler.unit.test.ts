import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  cancellableFetch: vi.fn(),
  resolvePersistedAgentWorkspaceRegistry: vi.fn(),
  agentWorkspaceIdentityFailure: vi.fn((error: unknown) => ({
    error: error instanceof Error ? error.message : String(error),
  })),
  getSessionMetadata: vi.fn(),
}));

vi.mock('../session-engine/activity-reporter', () => ({ currentSessionActivityToken: () => 'activity-proof' }));
vi.mock('../utils/cancellation', () => ({ cancellableFetch: mocks.cancellableFetch }));
vi.mock('../utils/agent-workspace-identity', () => ({
  resolvePersistedAgentWorkspaceRegistry: mocks.resolvePersistedAgentWorkspaceRegistry,
  agentWorkspaceIdentityFailure: mocks.agentWorkspaceIdentityFailure,
}));
vi.mock('../SessionStore', () => ({ getSessionMetadata: mocks.getSessionMetadata }));

import { handleAdminSessionStart } from './start-admin-handler';

function registry(archived = false) {
  const identity = {
    agentId: 'agent-1',
    workspacePath: '/target/workspace',
    agent: { id: 'agent-1', name: 'Target', enabled: false },
    projectId: 'project-1',
    association: 'project-linked',
    canMutateProjectLifecycle: true,
    project: {
      id: 'project-1',
      name: 'Target',
      path: '/target/workspace',
      agentId: 'agent-1',
      ...(archived ? { archivedAt: '2026-08-01T00:00:00.000Z' } : {}),
    },
  };
  return {
    identities: [identity],
    agentProjections: [identity],
    diagnostics: [],
  };
}

describe('handleAdminSessionStart', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.AGENTEAM_MANAGEMENT_PORT = '43123';
    mocks.resolvePersistedAgentWorkspaceRegistry.mockResolvedValue(registry());
    mocks.getSessionMetadata.mockReturnValue({ title: 'Source chat', agentDir: '/source' });
  });

  it('returns a non-blocking accepted receipt from Rust admission', async () => {
    mocks.cancellableFetch.mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      outcome: {
        status: 'accepted',
        agentId: 'agent-1',
        sessionId: 'fresh-session',
        messageId: 'message-1',
        replyBack: true,
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const result = await handleAdminSessionStart('source-session', {
      agentId: 'agent-1',
      prompt: 'Review this',
      resultMode: 'ref',
      replyBack: true,
    }, 'internal-session');

    expect(result).toEqual({
      status: 200,
      response: {
        accepted: true,
        asynchronous: true,
        agentId: 'agent-1',
        sessionId: 'fresh-session',
        messageId: 'message-1',
        replyBack: true,
        resultDelivery: 'send.result',
      },
    });
    expect(JSON.parse(mocks.cancellableFetch.mock.calls[0][1].body)).toMatchObject({ resultMode: 'ref' });
    expect(mocks.cancellableFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:43123/api/inbox/start-session',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'X-AgenTeam-Session-Activity-Token': 'activity-proof' }),
        body: expect.not.stringContaining('birthFingerprint'),
      }),
      { timeoutMs: 180_000 },
    );
  });

  it('preserves IDs and warns against automatic retry when admission is unconfirmed', async () => {
    mocks.cancellableFetch.mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      outcome: {
        status: 'unconfirmed',
        agentId: 'agent-1',
        sessionId: 'fresh-session',
        messageId: 'message-1',
        replyBack: true,
        reason: 'ACK lost',
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const result = await handleAdminSessionStart('source-session', {
      agentId: 'agent-1',
      prompt: 'Review this',
    }, 'internal-session');

    expect(result.status).toBe(502);
    expect(result.response).toMatchObject({
      accepted: null,
      unconfirmed: true,
      sessionId: 'fresh-session',
      messageId: 'message-1',
      error: { code: 'admission_unconfirmed' },
      recoveryHint: {
        recoveryCommand: 'agenteam session list --agent agent-1',
        message: expect.stringContaining('do not automatically resend'),
      },
    });
  });

  it('treats a management transport failure as admission unconfirmed', async () => {
    mocks.cancellableFetch.mockRejectedValue(new Error('timeout'));

    const result = await handleAdminSessionStart('source-session', {
      agentId: 'agent-1',
      prompt: 'Review this',
    }, 'internal-session');

    expect(result).toMatchObject({
      status: 502,
      response: {
        accepted: null,
        unconfirmed: true,
        error: { code: 'admission_unconfirmed' },
      },
    });
  });

  it('treats an incomplete success receipt as admission unconfirmed', async () => {
    mocks.cancellableFetch.mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      outcome: { status: 'accepted' },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const result = await handleAdminSessionStart('source-session', {
      agentId: 'agent-1',
      prompt: 'Review this',
    }, 'internal-session');

    expect(result).toMatchObject({
      status: 502,
      response: {
        accepted: null,
        unconfirmed: true,
        error: { code: 'admission_unconfirmed' },
      },
    });
  });

  it('admits an external source without a Session identity and forces one-way delivery', async () => {
    mocks.cancellableFetch.mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      outcome: {
        status: 'accepted',
        agentId: 'agent-1',
        sessionId: 'fresh-session',
        messageId: 'message-1',
        replyBack: false,
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const result = await handleAdminSessionStart('', {
      agentId: 'agent-1',
      prompt: 'External work',
      replyBack: true,
    }, 'external-cli');

    expect(result.response).toMatchObject({ accepted: true, replyBack: false });
    const request = mocks.cancellableFetch.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(String(request.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      sourceKind: 'external-cli',
      fromLabel: 'External CLI',
      replyBack: false,
    });
    expect(body).not.toHaveProperty('fromSessionId');
  });

  it('forwards optional title, model, and reasoningEffort and returns effective receipt fields', async () => {
    mocks.cancellableFetch.mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      outcome: {
        status: 'accepted',
        agentId: 'agent-1',
        sessionId: 'fresh-session',
        messageId: 'message-1',
        replyBack: true,
        title: 'Gemini 员工四号',
        model: 'gemini-4-neon-high',
        reasoningEffort: 'high',
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const result = await handleAdminSessionStart('source-session', {
      agentId: 'agent-1',
      prompt: 'Review this',
      title: '  Gemini 员工四号  ',
      model: ' gemini-4-neon ',
      reasoningEffort: 'HIGH',
    }, 'internal-session');

    expect(result).toEqual({
      status: 200,
      response: {
        accepted: true,
        asynchronous: true,
        agentId: 'agent-1',
        sessionId: 'fresh-session',
        messageId: 'message-1',
        replyBack: true,
        title: 'Gemini 员工四号',
        model: 'gemini-4-neon-high',
        reasoningEffort: 'high',
        resultDelivery: 'send.result',
      },
    });
    const request = mocks.cancellableFetch.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(String(request.body))).toMatchObject({
      agentId: 'agent-1',
      prompt: 'Review this',
      title: 'Gemini 员工四号',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
    });
  });

  it('rejects invalid title, model, or reasoningEffort before delivery', async () => {
    for (const badBody of [
      { agentId: 'agent-1', prompt: 'Review', title: '   ' },
      { agentId: 'agent-1', prompt: 'Review', title: 'x'.repeat(121) },
      { agentId: 'agent-1', prompt: 'Review', model: '' },
      { agentId: 'agent-1', prompt: 'Review', reasoningEffort: 'insane' },
    ]) {
      const result = await handleAdminSessionStart('source-session', badBody, 'internal-session');
      expect(result.status).toBe(400);
      expect(result.response.accepted).toBe(false);
    }
    expect(mocks.cancellableFetch).not.toHaveBeenCalled();
  });

  it('allows validated heterogeneous employee overrides (runtime, providerId, permissionMode, employeeId) and rejects invalid values', async () => {
    mocks.cancellableFetch.mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      outcome: {
        status: 'accepted',
        agentId: 'agent-1',
        sessionId: 'fresh-session',
        messageId: 'message-1',
        replyBack: true,
        runtime: 'antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
        permissionMode: 'full_access',
        employeeId: 'emp-gemini-4',
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const result = await handleAdminSessionStart('source-session', {
      agentId: 'agent-1',
      prompt: 'Review this',
      runtime: 'antigravity',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      permissionMode: 'full_access',
      employeeId: 'emp-gemini-4',
    }, 'internal-session');

    expect(result.status).toBe(200);
    expect(result.response).toMatchObject({
      accepted: true,
      runtime: 'antigravity',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      permissionMode: 'full_access',
      employeeId: 'emp-gemini-4',
    });
    const request = mocks.cancellableFetch.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(String(request.body))).toMatchObject({
      runtime: 'antigravity',
      permissionMode: 'full_access',
      employeeId: 'emp-gemini-4',
    });

    for (const badOverride of [
      { agentId: 'agent-1', prompt: 'Review', runtime: 'unknown-runtime' },
      { agentId: 'agent-1', prompt: 'Review', permissionMode: 'godMode' },
      { agentId: 'agent-1', prompt: 'Review', providerId: 'has spaces' },
      { agentId: 'agent-1', prompt: 'Review', employeeId: '../escape' },
    ]) {
      const bad = await handleAdminSessionStart('source-session', badOverride, 'internal-session');
      expect(bad.status).toBe(400);
      expect(bad.response.accepted).toBe(false);
    }
  });

  it('rejects privileged caller configuration overrides before delivery', async () => {
    for (const field of [
      'runtimeSource',
      'providerRoute',
      'providerExecutionIdentity',
      'providerEnvJson',
      'runtimeConfig',
      'mcp',
      'mcpEnabledServers',
      'tools',
      'enabledOfficialToolIds',
      'plugins',
      'enabledPluginIds',
      'knowledgeBaseIds',
      'workspacePath',
    ]) {
      const result = await handleAdminSessionStart('source-session', {
        agentId: 'agent-1',
        prompt: 'Review this',
        [field]: 'forbidden-value',
      }, 'internal-session');

      expect(result).toMatchObject({
        status: 400,
        response: { error: { code: 'target_config_override_forbidden' } },
      });
    }
    expect(mocks.cancellableFetch).not.toHaveBeenCalled();
  });

  it('requires a source Session and rejects archived targets', async () => {
    const missingSource = await handleAdminSessionStart('', {
      agentId: 'agent-1',
      prompt: 'Review this',
    }, 'internal-session');
    expect(missingSource.response).toMatchObject({
      error: { code: 'caller_session_required' },
    });

    mocks.resolvePersistedAgentWorkspaceRegistry.mockResolvedValue(registry(true));
    const archived = await handleAdminSessionStart('source-session', {
      agentId: 'agent-1',
      prompt: 'Review this',
    }, 'internal-session');
    expect(archived.response).toMatchObject({ error: { code: 'agent_archived' } });
    expect(mocks.cancellableFetch).not.toHaveBeenCalled();
  });
});
