import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMetadata } from '../types/session';

const mocks = vi.hoisted(() => ({
  getSessionMetadata: vi.fn(),
  createSession: vi.fn(),
  deleteSession: vi.fn(),
  publishSessionForHandoff: vi.fn(),
  updateSessionMetadata: vi.fn(),
  cancellableFetch: vi.fn(),
  syncEmployeeNameForSession: vi.fn(),
  syncEmployeeConfigForSession: vi.fn(),
  rebindEmployeeForContinuationSession: vi.fn(),
  findEmployeeByActiveSessionId: vi.fn(),
  assertUniqueEmployeeNameForSessionRename: vi.fn(),
}));

vi.mock('../SessionStore', () => ({
  getSessionMetadata: mocks.getSessionMetadata,
  createSession: mocks.createSession,
  deleteSession: mocks.deleteSession,
  publishSessionForHandoff: mocks.publishSessionForHandoff,
  updateSessionMetadata: mocks.updateSessionMetadata,
}));

vi.mock('../utils/cancellation', () => ({
  cancellableFetch: mocks.cancellableFetch,
}));

vi.mock('../employees/employee-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../employees/employee-store')>();
  return {
    ...actual,
    syncEmployeeNameForSession: mocks.syncEmployeeNameForSession,
    syncEmployeeConfigForSession: mocks.syncEmployeeConfigForSession,
    rebindEmployeeForContinuationSession: mocks.rebindEmployeeForContinuationSession,
    findEmployeeByActiveSessionId: mocks.findEmployeeByActiveSessionId,
    assertUniqueEmployeeNameForSessionRename: mocks.assertUniqueEmployeeNameForSessionRename,
  };
});

import { handleAdminSessionUpdate, type AdminSessionUpdateDeps } from './update-admin-handler';

function makeSession(overrides: Partial<SessionMetadata> = {}): SessionMetadata {
  return {
    id: 'session-1',
    agentDir: '/workspace/app',
    title: 'Initial Title',
    createdAt: '2026-12-06T00:00:00.000Z',
    lastActiveAt: '2026-12-06T00:00:00.000Z',
    runtime: 'antigravity',
    model: 'gemini-4-neon-medium',
    reasoningEffort: 'medium',
    configSnapshotAt: '2026-12-06T00:00:00.000Z',
    ...overrides,
  };
}

function makeDeps(overrides: Partial<AdminSessionUpdateDeps> = {}): AdminSessionUpdateDeps {
  return {
    currentSessionId: 'caller-session',
    isSystemMaintenanceSession: () => false,
    resolveBaselineSnapshot: () => ({}),
    syncCurrentSidecar: vi.fn(async () => true),
    getSessionActivity: vi.fn(async () => 'idle' as const),
    notifySessionMetadataChanged: vi.fn(async () => undefined),
    ...overrides,
  };
}

const employeeReceipt = { ok: true, matched: 1, updatedIds: ['emp-1'] };

function mockContinuation(existing: SessionMetadata, continuationId = 'continuation-1'): void {
  mocks.createSession.mockImplementation(async (agentDir: string, snapshot: Partial<SessionMetadata>) => ({
    agentDir,
    title: existing.title,
    createdAt: '2026-12-07T00:00:00.000Z',
    lastActiveAt: '2026-12-07T00:00:00.000Z',
    ...snapshot,
    id: continuationId,
  }));
}

describe('handleAdminSessionUpdate', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    process.env.AGENTEAM_MANAGEMENT_PORT = '43123';
    mocks.publishSessionForHandoff.mockResolvedValue(true);
    mocks.deleteSession.mockResolvedValue({ deleted: true });
    mocks.syncEmployeeConfigForSession.mockResolvedValue(employeeReceipt);
    mocks.rebindEmployeeForContinuationSession.mockResolvedValue(employeeReceipt);
    mocks.findEmployeeByActiveSessionId.mockReturnValue(undefined);
    mocks.syncEmployeeNameForSession.mockReturnValue(undefined);
    mocks.assertUniqueEmployeeNameForSessionRename.mockReturnValue(undefined);
    mocks.cancellableFetch.mockResolvedValue(
      new Response(JSON.stringify({ ok: true, active: false, synced: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  });

  it('renames a session with titleSource=user, upgrades Antigravity slug on effort change, and live-syncs via management API', async () => {
    const existing = makeSession();
    mocks.getSessionMetadata.mockReturnValue(existing);
    mocks.updateSessionMetadata.mockImplementation(async (_id, updates) => ({
      ...existing,
      ...updates,
    }));
    mocks.cancellableFetch.mockResolvedValue(
      new Response(JSON.stringify({ ok: true, active: true, synced: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const notifySessionMetadataChanged = vi.fn(async () => undefined);
    const result = await handleAdminSessionUpdate(
      {
        sessionId: 'session-1',
        title: '  Gemini 员工四号  ',
        reasoningEffort: 'HIGH',
      },
      makeDeps({ notifySessionMetadataChanged }),
    );

    expect(result.status).toBe(200);
    expect(result.response).toEqual({
      success: true,
      session: {
        id: 'session-1',
        title: 'Gemini 员工四号',
        titleSource: 'user',
        runtime: 'antigravity',
        model: 'gemini-4-neon-high',
        reasoningEffort: 'high',
      },
      liveSynced: true,
      employeeSync: employeeReceipt,
    });
    expect(mocks.updateSessionMetadata).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({
        title: 'Gemini 员工四号',
        titleSource: 'user',
        model: 'gemini-4-neon-high',
        reasoningEffort: 'high',
      }),
      expect.any(Function),
    );
    expect(mocks.syncEmployeeConfigForSession).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({
        runtime: 'antigravity',
        model: 'gemini-4-neon-high',
        reasoningEffort: 'high',
      }),
    );
    expect(mocks.syncEmployeeConfigForSession.mock.calls[0]?.[1]).not.toHaveProperty('permissionMode');
    expect(mocks.cancellableFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:43123/api/session/sync-config',
      expect.objectContaining({ method: 'POST' }),
      { timeoutMs: 12_000 },
    );
    expect(mocks.syncEmployeeNameForSession).toHaveBeenCalledWith(
      'session-1',
      'Gemini 员工四号',
    );
    expect(notifySessionMetadataChanged).toHaveBeenCalledWith({
      sessionId: 'session-1',
      agentDir: '/workspace/app',
      title: 'Gemini 员工四号',
    });
  });

  it('notifies the global sidebar channel even when the target Sidecar is offline', async () => {
    const existing = makeSession();
    mocks.getSessionMetadata.mockReturnValue(existing);
    mocks.updateSessionMetadata.mockImplementation(async (_id, updates) => ({
      ...existing,
      ...updates,
    }));
    mocks.cancellableFetch.mockResolvedValue(
      new Response(JSON.stringify({ ok: true, active: false, synced: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const notifySessionMetadataChanged = vi.fn(async () => {
      throw new Error('management channel offline');
    });

    const result = await handleAdminSessionUpdate(
      { sessionId: 'session-1', title: 'Idle Rename' },
      makeDeps({ notifySessionMetadataChanged }),
    );

    expect(result.status).toBe(200);
    expect(result.response.liveSynced).toBe(false);
    expect(result.response.session?.title).toBe('Idle Rename');
    expect(notifySessionMetadataChanged).toHaveBeenCalledWith({
      sessionId: 'session-1',
      agentDir: '/workspace/app',
      title: 'Idle Rename',
    });
    expect(mocks.updateSessionMetadata).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ title: 'Idle Rename', titleSource: 'user' }),
      expect.any(Function),
    );
  });

  it('syncs directly when updating the current Sidecar session and preserves providerRoute for Builtin', async () => {
    const existing = makeSession({
      id: 'self-session',
      runtime: 'builtin',
      providerId: 'deepseek',
      model: 'deepseek-chat',
      reasoningEffort: 'default',
    });
    mocks.getSessionMetadata.mockReturnValue(existing);
    mocks.updateSessionMetadata.mockImplementation(async (_id, updates) => ({
      ...existing,
      ...updates,
    }));
    const syncCurrentSidecar = vi.fn(async () => true);

    const result = await handleAdminSessionUpdate(
      {
        sessionId: 'self-session',
        model: 'deepseek-reasoner',
        reasoningEffort: 'max',
      },
      makeDeps({ currentSessionId: 'self-session', syncCurrentSidecar }),
    );

    expect(result.status).toBe(200);
    expect(result.response.liveSynced).toBe(true);
    expect(mocks.updateSessionMetadata).toHaveBeenCalledWith(
      'self-session',
      expect.objectContaining({
        model: 'deepseek-reasoner',
        reasoningEffort: 'max',
        providerRoute: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-reasoner' },
      }),
      expect.any(Function),
    );
    expect(syncCurrentSidecar).toHaveBeenCalledWith({
      sessionId: 'self-session',
      model: 'deepseek-reasoner',
      reasoningEffort: 'max',
    });
    expect(mocks.cancellableFetch).not.toHaveBeenCalled();
  });

  it('persists cleanly with liveSynced=false when target Sidecar is not running', async () => {
    const existing = makeSession({
      runtime: 'codex',
      model: 'gpt-5.3-codex',
      reasoningEffort: 'medium',
    });
    mocks.getSessionMetadata.mockReturnValue(existing);
    mocks.updateSessionMetadata.mockImplementation(async (_id, updates) => ({
      ...existing,
      ...updates,
    }));

    const result = await handleAdminSessionUpdate(
      { sessionId: 'session-1', reasoningEffort: 'xhigh' },
      makeDeps(),
    );

    expect(result.status).toBe(200);
    expect(result.response).toMatchObject({
      success: true,
      session: {
        id: 'session-1',
        model: 'gpt-5.3-codex',
        reasoningEffort: 'xhigh',
      },
      liveSynced: false,
    });
  });

  it('switches cross-runtime by creating a continuation Session bound to target runtime, rebinding Employees, and leaving the predecessor unchanged', async () => {
    const existing = makeSession({
      id: 'emp-session-1',
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      model: 'gemini-4-neon-max',
      reasoningEffort: 'max',
      permissionMode: 'dangerously-skip-permissions',
      runtimeSessionId: 'agy-native-123',
      sdkSessionId: 'sdk-old-123',
      activeTarget: {
        executor: 'agy-acp',
        providerId: 'antigravity-cli',
        modelId: 'gemini-4-neon-max',
        runtimeSource: 'system-cli',
      },
      runtimeBinding: { family: 'external', id: 'antigravity' },
      providerEnvJson: '{"secret":"must-not-copy"}',
      origin: { kind: 'session-inbox', surface: 'session_send' },
      employeeId: 'emp-1',
    });
    mocks.getSessionMetadata.mockReturnValue(existing);
    mockContinuation(existing);

    const syncCurrentSidecar = vi.fn(async () => true);
    const notifySessionMetadataChanged = vi.fn(async () => undefined);
    const getSessionActivity = vi.fn(async () => 'idle' as const);

    const result = await handleAdminSessionUpdate(
      {
        sessionId: 'emp-session-1',
        runtime: 'codex',
        providerId: 'codex-sub',
        model: 'gpt-6.3-astra',
      },
      makeDeps({
        currentSessionId: 'emp-session-1',
        syncCurrentSidecar,
        notifySessionMetadataChanged,
        getSessionActivity,
      }),
    );

    expect(result.status).toBe(200);
    expect(result.response).toMatchObject({
      success: true,
      liveSynced: false,
      runtimeChanged: true,
      runtimeSourceChanged: true,
      previousSessionId: 'emp-session-1',
      continuationOf: { sessionId: 'emp-session-1', at: expect.any(String) },
      employeeSync: employeeReceipt,
      session: {
        id: 'continuation-1',
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        providerId: 'codex-sub',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'xhigh',
        permissionMode: 'no-restrictions',
      },
    });
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    const [createdDir, snapshot] = mocks.createSession.mock.calls[0] as [
      string,
      Partial<SessionMetadata>,
    ];
    expect(createdDir).toBe('/workspace/app');
    expect(snapshot).toMatchObject({
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      providerId: 'codex-sub',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'xhigh',
      permissionMode: 'no-restrictions',
      origin: { kind: 'session-inbox', surface: 'session_send' },
      employeeId: 'emp-1',
      continuationOf: { sessionId: 'emp-session-1', at: expect.any(String) },
      providerExecutionIdentity: {
        kind: 'runtime-backed-provider',
        providerId: 'codex-sub',
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        model: 'gpt-6.3-astra',
      },
    });
    for (const staleKey of [
      'activeTarget',
      'sdkSessionId',
      'runtimeSessionId',
      'runtimeBinding',
      'runtimeBindingCompatibility',
      'providerEnvJson',
    ]) {
      expect(snapshot).not.toHaveProperty(staleKey);
    }
    expect(mocks.publishSessionForHandoff).toHaveBeenCalledWith('continuation-1');
    expect(mocks.rebindEmployeeForContinuationSession).toHaveBeenCalledWith(
      'emp-session-1',
      'continuation-1',
      {
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        providerId: 'codex-sub',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'xhigh',
        permissionMode: 'no-restrictions',
      },
    );
    expect(mocks.updateSessionMetadata).not.toHaveBeenCalled();
    expect(mocks.syncEmployeeConfigForSession).not.toHaveBeenCalled();
    expect(syncCurrentSidecar).not.toHaveBeenCalled();
    expect(mocks.cancellableFetch).not.toHaveBeenCalled();
    expect(notifySessionMetadataChanged).toHaveBeenCalledWith({
      sessionId: 'emp-session-1',
      agentDir: '/workspace/app',
      title: 'Initial Title',
    });
    expect(notifySessionMetadataChanged).toHaveBeenCalledWith({
      sessionId: 'continuation-1',
      agentDir: '/workspace/app',
      title: 'Initial Title',
    });
  });

  it('stamps the bound employee id on a continuation born from an unlabelled predecessor session', async () => {
    const existing = makeSession({
      id: 'emp-session-unlabelled',
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      model: 'gemini-4-neon-max',
      origin: { kind: 'desktop', surface: 'session_fork' },
    });
    mocks.getSessionMetadata.mockReturnValue(existing);
    mockContinuation(existing);
    mocks.findEmployeeByActiveSessionId.mockReturnValue({ id: 'emp-9', activeSessionId: existing.id });

    const result = await handleAdminSessionUpdate(
      { sessionId: existing.id, runtime: 'codex', providerId: 'codex-sub', model: 'gpt-6.3-astra' },
      makeDeps({ currentSessionId: existing.id }),
    );

    expect(result.status).toBe(200);
    expect(mocks.findEmployeeByActiveSessionId).toHaveBeenCalledWith(existing.id, { readOnly: true });
    const snapshot = mocks.createSession.mock.calls[0]?.[1] as Partial<SessionMetadata>;
    expect(snapshot.employeeId).toBe('emp-9');
  });

  it('cleans stale codex-sub identity and invalid minimal effort when switching from codex to antigravity', async () => {
    const existing = makeSession({
      id: 'session-codex',
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      providerId: 'codex-sub',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'minimal',
      permissionMode: 'no-restrictions',
      providerExecutionIdentity: {
        kind: 'runtime-backed-provider',
        providerId: 'codex-sub',
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        model: 'gpt-6.3-astra',
      },
    });
    mocks.getSessionMetadata.mockReturnValue(existing);
    mocks.createSession.mockImplementation(async (agentDir: string, snapshot: Partial<SessionMetadata>) => ({
      agentDir,
      title: existing.title,
      createdAt: '2026-12-07T00:00:00.000Z',
      lastActiveAt: '2026-12-07T00:00:00.000Z',
      ...snapshot,
      id: 'continuation-2',
    }));

    const result = await handleAdminSessionUpdate(
      {
        sessionId: 'session-codex',
        runtime: 'antigravity',
        model: 'gemini-4-neon',
      },
      makeDeps({ getSessionActivity: vi.fn(async () => 'idle' as const) }),
    );

    expect(result.status).toBe(200);
    expect(result.response).toMatchObject({
      success: true,
      liveSynced: false,
      runtimeChanged: true,
      session: {
        id: 'continuation-2',
        runtime: 'antigravity',
        runtimeSource: 'system-cli',
        model: 'gemini-4-neon',
        reasoningEffort: 'default',
        permissionMode: 'dangerously-skip-permissions',
      },
    });
    const snapshot = mocks.createSession.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(snapshot).toMatchObject({
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      model: 'gemini-4-neon',
      reasoningEffort: 'default',
      permissionMode: 'dangerously-skip-permissions',
    });
    expect(snapshot).not.toHaveProperty('providerId');
    expect(snapshot).not.toHaveProperty('providerExecutionIdentity');
    expect(snapshot).not.toHaveProperty('providerRoute');
  });

  it('translates permission modes without escalation across builtin/antigravity/codex boundaries', async () => {
    const cases: Array<{
      existing: Partial<SessionMetadata>;
      body: Record<string, unknown>;
      expectedPermission: string;
      expectedRuntime: string;
    }> = [
      {
        existing: { runtime: 'builtin', permissionMode: 'auto', model: 'claude-sonnet-4-6' },
        body: { runtime: 'antigravity', model: 'gemini-4-neon' },
        expectedPermission: 'accept-edits',
        expectedRuntime: 'antigravity',
      },
      {
        existing: { runtime: 'antigravity', runtimeSource: 'system-cli', permissionMode: 'auto', model: 'gemini-4-neon-medium' },
        body: { runtime: 'builtin', model: 'claude-sonnet-4-6' },
        expectedPermission: 'smartAuto',
        expectedRuntime: 'builtin',
      },
      {
        existing: { runtime: 'builtin', permissionMode: 'fullAgency', model: 'claude-sonnet-4-6' },
        body: { runtime: 'codex', model: 'gpt-5.3-codex' },
        expectedPermission: 'no-restrictions',
        expectedRuntime: 'codex',
      },
      {
        existing: { runtime: 'codex', runtimeSource: 'system-cli', permissionMode: 'auto-edit', model: 'gpt-5.3-codex' },
        body: { runtime: 'antigravity', model: 'gemini-4-neon' },
        expectedPermission: 'accept-edits',
        expectedRuntime: 'antigravity',
      },
      {
        // Explicit override is normalized in the source runtime first: builtin
        // `auto` (= ask) must not become antigravity `auto` (smart approval).
        existing: { runtime: 'builtin', model: 'claude-sonnet-4-6' },
        body: { runtime: 'antigravity', model: 'gemini-4-neon', permissionMode: 'auto' },
        expectedPermission: 'accept-edits',
        expectedRuntime: 'antigravity',
      },
      {
        existing: { runtime: 'builtin', model: 'claude-sonnet-4-6' },
        body: { runtime: 'antigravity', model: 'gemini-4-neon', permissionMode: 'no-restrictions' },
        expectedPermission: 'dangerously-skip-permissions',
        expectedRuntime: 'antigravity',
      },
      {
        existing: { runtime: 'antigravity', runtimeSource: 'system-cli', permissionMode: 'dangerously-skip-permissions', model: 'gemini-4-neon-medium' },
        body: { runtime: 'codex', model: 'gpt-5.3-codex' },
        expectedPermission: 'no-restrictions',
        expectedRuntime: 'codex',
      },
    ];

    for (const testCase of cases) {
      vi.resetAllMocks();
      const existing = makeSession({ id: 'perm-session', ...testCase.existing });
      mocks.getSessionMetadata.mockReturnValue(existing);
      mockContinuation(existing);
      mocks.publishSessionForHandoff.mockResolvedValue(true);
      mocks.rebindEmployeeForContinuationSession.mockResolvedValue(employeeReceipt);
      const result = await handleAdminSessionUpdate(
        { sessionId: 'perm-session', ...testCase.body },
        makeDeps(),
      );
      expect(result.status).toBe(200);
      expect(result.response.session?.runtime).toBe(testCase.expectedRuntime);
      expect(result.response.session?.permissionMode).toBe(testCase.expectedPermission);
    }
  });

  it('cleans inherited reasoning effort per target runtime and provider protocol and rejects explicit invalid levels', async () => {
    // Antigravity max -> Codex xhigh (already covered end-to-end) and Codex
    // minimal/none inherited by builtin cleaned by provider protocol.
    const cases: Array<{
      existing: Partial<SessionMetadata>;
      body: Record<string, unknown>;
      protocol?: 'anthropic' | 'openai';
      expectedEffort: string;
    }> = [
      {
        existing: { runtime: 'antigravity', runtimeSource: 'system-cli', model: 'gemini-4-neon-max', reasoningEffort: 'max' },
        body: { runtime: 'codex', model: 'gpt-6.3-astra' },
        expectedEffort: 'xhigh',
      },
      {
        existing: { runtime: 'codex', runtimeSource: 'system-cli', model: 'gpt-5.3-codex', reasoningEffort: 'minimal', permissionMode: 'auto-edit' },
        body: { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-chat' },
        protocol: 'anthropic',
        expectedEffort: 'default',
      },
      {
        existing: { runtime: 'codex', runtimeSource: 'system-cli', model: 'gpt-5.3-codex', reasoningEffort: 'minimal', permissionMode: 'auto-edit' },
        body: { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-chat' },
        protocol: 'openai',
        expectedEffort: 'minimal',
      },
      {
        existing: { runtime: 'codex', runtimeSource: 'system-cli', model: 'gpt-5.3-codex', reasoningEffort: 'none', permissionMode: 'auto-edit' },
        body: { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-chat' },
        protocol: 'openai',
        expectedEffort: 'default',
      },
    ];

    for (const testCase of cases) {
      vi.resetAllMocks();
      const existing = makeSession({ id: 'effort-session', ...testCase.existing });
      mocks.getSessionMetadata.mockReturnValue(existing);
      mockContinuation(existing);
      mocks.publishSessionForHandoff.mockResolvedValue(true);
      mocks.rebindEmployeeForContinuationSession.mockResolvedValue(employeeReceipt);
      const result = await handleAdminSessionUpdate(
        { sessionId: 'effort-session', ...testCase.body },
        makeDeps({
          resolveProviderApiProtocol: testCase.protocol ? () => testCase.protocol : undefined,
        }),
      );
      expect(result.status).toBe(200);
      expect(result.response.session?.reasoningEffort).toBe(testCase.expectedEffort);
    }

    vi.resetAllMocks();
    const existing = makeSession({ id: 'effort-invalid', runtime: 'antigravity', runtimeSource: 'system-cli' });
    mocks.getSessionMetadata.mockReturnValue(existing);
    const invalid = await handleAdminSessionUpdate(
      { sessionId: 'effort-invalid', reasoningEffort: 'minimal' },
      makeDeps(),
    );
    expect(invalid.status).toBe(400);
    expect(invalid.response.code).toBe('invalid_reasoning_effort');
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.updateSessionMetadata).not.toHaveBeenCalled();
  });

  it('rejects cross-runtime switches without any writes when activity is busy or unavailable (fail closed)', async () => {
    const existing = makeSession({
      id: 'busy-session',
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      model: 'gemini-4-neon-medium',
    });
    mocks.getSessionMetadata.mockReturnValue(existing);

    for (const busyState of ['running', 'waiting_user_action', 'starting', 'background'] as const) {
      const result = await handleAdminSessionUpdate(
        { sessionId: 'busy-session', runtime: 'codex', model: 'gpt-6.3-astra' },
        makeDeps({ getSessionActivity: vi.fn(async () => busyState) }),
      );
      expect(result.status).toBe(409);
      expect(result.response.code).toBe('session_running_runtime_switch_rejected');
    }

    for (const probe of [
      vi.fn(async () => null),
      vi.fn(async () => 'unavailable'),
      vi.fn(async () => 'something-else'),
      vi.fn(async () => { throw new Error('SESSION_STATE_UNAVAILABLE'); }),
    ]) {
      const result = await handleAdminSessionUpdate(
        { sessionId: 'busy-session', runtime: 'codex', model: 'gpt-6.3-astra' },
        makeDeps({ getSessionActivity: probe }),
      );
      expect(result.status).toBe(503);
      expect(result.response.code).toBe('session_activity_unavailable');
    }

    const missingDependency = await handleAdminSessionUpdate(
      { sessionId: 'busy-session', runtime: 'codex', model: 'gpt-6.3-astra' },
      { ...makeDeps(), getSessionActivity: undefined },
    );
    expect(missingDependency.status).toBe(503);
    expect(missingDependency.response.code).toBe('session_activity_unavailable');
    expect(missingDependency.response.error).toContain('activity_probe_dependency_missing');

    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.publishSessionForHandoff).not.toHaveBeenCalled();
    expect(mocks.deleteSession).not.toHaveBeenCalled();
    expect(mocks.updateSessionMetadata).not.toHaveBeenCalled();
    expect(mocks.rebindEmployeeForContinuationSession).not.toHaveBeenCalled();
    expect(mocks.syncEmployeeConfigForSession).not.toHaveBeenCalled();
  });

  it('rolls back the continuation Session when the predecessor becomes busy before employee rebind', async () => {
    const existing = makeSession({
      id: 'race-session',
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
    });
    mocks.getSessionMetadata.mockReturnValue(existing);
    mockContinuation(existing);
    const getSessionActivity = vi
      .fn()
      .mockResolvedValueOnce('idle')
      .mockResolvedValueOnce('running');

    const result = await handleAdminSessionUpdate(
      { sessionId: 'race-session', runtime: 'codex', model: 'gpt-6.3-astra' },
      makeDeps({ getSessionActivity }),
    );

    expect(result.status).toBe(409);
    expect(result.response.code).toBe('session_running_runtime_switch_rejected');
    expect(mocks.deleteSession).toHaveBeenCalledWith('continuation-1', { kind: 'user-delete' });
    expect(mocks.rebindEmployeeForContinuationSession).not.toHaveBeenCalled();
    expect(mocks.updateSessionMetadata).not.toHaveBeenCalled();
  });

  it('rolls back the continuation Session when publish fails or throws', async () => {
    const existing = makeSession({ id: 'publish-session', runtime: 'antigravity', runtimeSource: 'system-cli' });
    mocks.getSessionMetadata.mockReturnValue(existing);
    mockContinuation(existing);
    mocks.publishSessionForHandoff.mockResolvedValueOnce(false);

    const failed = await handleAdminSessionUpdate(
      { sessionId: 'publish-session', runtime: 'codex', model: 'gpt-6.3-astra' },
      makeDeps(),
    );
    expect(failed.status).toBe(503);
    expect(failed.response.code).toBe('continuation_publish_failed');
    expect(mocks.deleteSession).toHaveBeenCalledWith('continuation-1', { kind: 'user-delete' });
    expect(mocks.rebindEmployeeForContinuationSession).not.toHaveBeenCalled();

    mocks.deleteSession.mockClear();
    mocks.publishSessionForHandoff.mockRejectedValueOnce(new Error('disk full'));
    const thrown = await handleAdminSessionUpdate(
      { sessionId: 'publish-session', runtime: 'codex', model: 'gpt-6.3-astra' },
      makeDeps(),
    );
    expect(thrown.status).toBe(503);
    expect(thrown.response.code).toBe('continuation_publish_failed');
    expect(mocks.deleteSession).toHaveBeenCalledWith('continuation-1', { kind: 'user-delete' });
  });

  it('rolls back the continuation Session when employee rebind returns failure or throws', async () => {
    const existing = makeSession({ id: 'rebind-session', runtime: 'antigravity', runtimeSource: 'system-cli' });
    mocks.getSessionMetadata.mockReturnValue(existing);
    mockContinuation(existing);
    const failureReceipt = { ok: false, matched: 0, updatedIds: [], error: 'store locked' };
    mocks.rebindEmployeeForContinuationSession.mockResolvedValueOnce(failureReceipt);

    const failed = await handleAdminSessionUpdate(
      { sessionId: 'rebind-session', runtime: 'codex', model: 'gpt-6.3-astra' },
      makeDeps(),
    );
    expect(failed.status).toBe(500);
    expect(failed.response.code).toBe('employee_rebind_failed');
    expect(failed.response.employeeSync).toEqual(failureReceipt);
    expect(mocks.deleteSession).toHaveBeenCalledWith('continuation-1', { kind: 'user-delete' });

    mocks.deleteSession.mockClear();
    mocks.rebindEmployeeForContinuationSession.mockRejectedValueOnce(new Error('EACCES'));
    const thrown = await handleAdminSessionUpdate(
      { sessionId: 'rebind-session', runtime: 'codex', model: 'gpt-6.3-astra' },
      makeDeps(),
    );
    expect(thrown.status).toBe(500);
    expect(thrown.response.code).toBe('employee_rebind_failed');
    expect(mocks.deleteSession).toHaveBeenCalledWith('continuation-1', { kind: 'user-delete' });
  });

  it('derives source runtime identity for legacy fields, detects codex managed/system source switches, and avoids cross handling on title-only edits', async () => {
    // Legacy builtin carrier with stale providerId codex-sub is managed Codex.
    // Title-only edit must not rewrite runtime fields or create a continuation.
    const legacy = makeSession({
      id: 'legacy-session',
      runtime: 'builtin',
      runtimeSource: undefined,
      providerId: 'codex-sub',
      model: 'gpt-6.3-astra',
    });
    mocks.getSessionMetadata.mockReturnValue(legacy);
    mocks.updateSessionMetadata.mockImplementation(async (_id, updates) => ({
      ...legacy,
      ...updates,
    }));

    const titleOnly = await handleAdminSessionUpdate(
      { sessionId: 'legacy-session', title: 'Renamed Only' },
      makeDeps(),
    );
    expect(titleOnly.status).toBe(200);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.updateSessionMetadata).toHaveBeenCalledWith(
      'legacy-session',
      { title: 'Renamed Only', titleSource: 'user' },
      expect.any(Function),
    );

    // Codex managed-provider -> system-cli through providerId codex-cli is a
    // real source switch and must enter the continuation path.
    vi.resetAllMocks();
    const managed = makeSession({
      id: 'codex-managed',
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      providerId: 'codex-sub',
      model: 'gpt-6.3-astra',
      permissionMode: 'no-restrictions',
      providerExecutionIdentity: {
        kind: 'runtime-backed-provider',
        providerId: 'codex-sub',
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        model: 'gpt-6.3-astra',
      },
    });
    mocks.getSessionMetadata.mockReturnValue(managed);
    mockContinuation(managed);
    mocks.publishSessionForHandoff.mockResolvedValue(true);
    mocks.rebindEmployeeForContinuationSession.mockResolvedValue(employeeReceipt);

    const switched = await handleAdminSessionUpdate(
      { sessionId: 'codex-managed', providerId: 'codex-cli' },
      makeDeps(),
    );
    expect(switched.status).toBe(200);
    expect(switched.response).toMatchObject({
      runtimeChanged: false,
      runtimeSourceChanged: true,
      previousSessionId: 'codex-managed',
      session: {
        id: 'continuation-1',
        runtime: 'codex',
        runtimeSource: 'system-cli',
        model: 'gpt-6.3-astra',
        permissionMode: 'no-restrictions',
      },
    });
    const snapshot = mocks.createSession.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(snapshot).not.toHaveProperty('providerId');
    expect(snapshot).not.toHaveProperty('providerExecutionIdentity');
  });

  it('reports liveSynced=false and skips the partial Sidecar push for same-runtime providerId/permissionMode changes', async () => {
    const providerExisting = makeSession({
      id: 'provider-session',
      runtime: 'builtin',
      providerId: 'deepseek',
      model: 'deepseek-chat',
      permissionMode: 'auto',
    });
    mocks.getSessionMetadata.mockReturnValue(providerExisting);
    mocks.updateSessionMetadata.mockImplementation(async (_id, updates) => ({
      ...providerExisting,
      ...updates,
    }));
    const syncCurrentSidecar = vi.fn(async () => true);

    const providerChanged = await handleAdminSessionUpdate(
      {
        sessionId: 'provider-session',
        title: 'Provider Rename',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
      },
      makeDeps({ currentSessionId: 'provider-session', syncCurrentSidecar }),
    );
    expect(providerChanged.status).toBe(200);
    expect(providerChanged.response.liveSynced).toBe(false);
    expect(syncCurrentSidecar).not.toHaveBeenCalled();
    expect(mocks.cancellableFetch).not.toHaveBeenCalled();
    expect(mocks.syncEmployeeConfigForSession).toHaveBeenCalledWith(
      'provider-session',
      expect.objectContaining({
        runtime: 'builtin',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
      }),
    );

    vi.resetAllMocks();
    const permissionExisting = makeSession({
      id: 'permission-session',
      runtime: 'builtin',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      permissionMode: 'auto',
    });
    mocks.getSessionMetadata.mockReturnValue(permissionExisting);
    mocks.updateSessionMetadata.mockImplementation(async (_id, updates) => ({
      ...permissionExisting,
      ...updates,
    }));
    mocks.syncEmployeeConfigForSession.mockResolvedValue(employeeReceipt);
    const syncCurrentSidecar2 = vi.fn(async () => true);

    const permissionChanged = await handleAdminSessionUpdate(
      { sessionId: 'permission-session', permissionMode: 'smartAuto' },
      makeDeps({ currentSessionId: 'permission-session', syncCurrentSidecar: syncCurrentSidecar2 }),
    );
    expect(permissionChanged.status).toBe(200);
    expect(permissionChanged.response.liveSynced).toBe(false);
    expect(permissionChanged.response.session?.permissionMode).toBe('smartAuto');
    expect(syncCurrentSidecar2).not.toHaveBeenCalled();
    expect(mocks.cancellableFetch).not.toHaveBeenCalled();
    expect(mocks.syncEmployeeConfigForSession).toHaveBeenCalledWith(
      'permission-session',
      expect.objectContaining({ permissionMode: 'smartAuto' }),
    );
  });

  it('rejects forbidden overrides, empty updates, unknown sessions, and remote ma-session:1 targets', async () => {
    const forbidden = await handleAdminSessionUpdate(
      { sessionId: 'session-1', title: 'Ok', workspacePath: '/etc' },
      makeDeps(),
    );
    expect(forbidden.status).toBe(400);
    expect(forbidden.response.code).toBe('target_config_override_forbidden');

    const empty = await handleAdminSessionUpdate({ sessionId: 'session-1' }, makeDeps());
    expect(empty.status).toBe(400);
    expect(empty.response.code).toBe('invalid_args');

    const remote = await handleAdminSessionUpdate(
      { sessionId: 'ma-session:1:net:dev:agent:sess', title: 'Remote' },
      makeDeps(),
    );
    expect(remote.status).toBe(400);
    expect(remote.response.code).toBe('remote_session_update_unsupported');

    mocks.getSessionMetadata.mockReturnValue(null);
    const missing = await handleAdminSessionUpdate(
      { sessionId: 'missing-session', title: 'New Name' },
      makeDeps(),
    );
    expect(missing.status).toBe(404);
    expect(missing.response.code).toBe('session_not_found');

    mocks.getSessionMetadata.mockReturnValue(makeSession());
    const sys = await handleAdminSessionUpdate(
      { sessionId: 'session-1', title: 'Hack' },
      makeDeps({ isSystemMaintenanceSession: () => true }),
    );
    expect(sys.status).toBe(403);
    expect(sys.response.code).toBe('session_not_editable');
  });

  it('rejects invalid runtime/provider/model combinations without writing dirty metadata', async () => {
    const existing = makeSession({
      id: 'session-validate',
      runtime: 'antigravity',
      model: 'gemini-4-neon-medium',
    });
    mocks.getSessionMetadata.mockReturnValue(existing);

    const invalidCases: Array<{ body: Record<string, unknown>; expectedCode: string }> = [
      {
        body: { sessionId: 'session-validate', runtime: 'unknown-rt' },
        expectedCode: 'invalid_runtime',
      },
      {
        body: { sessionId: 'session-validate', runtime: 'builtin', providerId: 'codex-sub', model: 'gpt-6.3-astra' },
        expectedCode: 'invalid_provider_id',
      },
      {
        body: { sessionId: 'session-validate', runtime: 'antigravity', providerId: 'deepseek' },
        expectedCode: 'invalid_provider_id',
      },
      {
        body: { sessionId: 'session-validate', runtime: 'codex', model: 'claude-sonnet-4-6' },
        expectedCode: 'invalid_model',
      },
      {
        body: { sessionId: 'session-validate', runtime: 'codex', permissionMode: 'bogus-mode' },
        expectedCode: 'invalid_permission_mode',
      },
    ];

    for (const testCase of invalidCases) {
      mocks.updateSessionMetadata.mockClear();
      mocks.syncEmployeeConfigForSession.mockClear();
      mocks.createSession.mockClear();
      const result = await handleAdminSessionUpdate(testCase.body, makeDeps());
      expect(result.status).toBe(400);
      expect(result.response.success).toBe(false);
      expect(result.response.code).toBe(testCase.expectedCode);
      expect(mocks.updateSessionMetadata).not.toHaveBeenCalled();
      expect(mocks.syncEmployeeConfigForSession).not.toHaveBeenCalled();
      expect(mocks.createSession).not.toHaveBeenCalled();
    }
  });

  it('folds continuation title sync into the locked rebindEmployeeForContinuationSession transaction instead of an unlocked second write', async () => {
    const existing = makeSession({
      id: 'emp-session-rename',
      runtime: 'builtin',
      providerId: 'deepseek',
      model: 'deepseek-chat',
      permissionMode: 'fullAgency',
    });
    mocks.getSessionMetadata.mockReturnValue(existing);
    mockContinuation(existing, 'continuation-rename');
    mocks.publishSessionForHandoff.mockResolvedValue(true);
    mocks.rebindEmployeeForContinuationSession.mockResolvedValue(employeeReceipt);

    const result = await handleAdminSessionUpdate(
      {
        sessionId: 'emp-session-rename',
        title: 'Renamed Continuation',
        runtime: 'codex',
        providerId: 'codex-sub',
        model: 'gpt-6.3-astra',
      },
      makeDeps(),
    );

    expect(result.status).toBe(200);
    expect(mocks.rebindEmployeeForContinuationSession).toHaveBeenCalledWith(
      'emp-session-rename',
      'continuation-rename',
      {
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        providerId: 'codex-sub',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'medium',
        permissionMode: 'no-restrictions',
        title: 'Renamed Continuation',
      },
    );
    expect(mocks.syncEmployeeNameForSession).not.toHaveBeenCalled();
  });

  it('normalizes legacy codex providerId=codex-cli before diffing so title-only updates stay in-place without providerIdChanged', async () => {
    const legacyCodex = makeSession({
      id: 'legacy-codex-cli',
      runtime: 'codex',
      runtimeSource: 'system-cli',
      providerId: 'codex-cli',
      model: 'gpt-5.4',
      permissionMode: 'no-restrictions',
    });
    mocks.getSessionMetadata.mockReturnValue(legacyCodex);
    mocks.updateSessionMetadata.mockImplementation(async (_id, updates) => ({
      ...legacyCodex,
      ...updates,
    }));
    const syncCurrentSidecar = vi.fn(async () => true);

    const result = await handleAdminSessionUpdate(
      {
        sessionId: 'legacy-codex-cli',
        title: 'Legacy Codex Rename',
      },
      makeDeps({ currentSessionId: 'legacy-codex-cli', syncCurrentSidecar }),
    );

    expect(result.status).toBe(200);
    expect(result.response).toMatchObject({
      success: true,
      liveSynced: true,
      session: {
        id: 'legacy-codex-cli',
        title: 'Legacy Codex Rename',
        runtime: 'codex',
        runtimeSource: 'system-cli',
      },
    });
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.syncEmployeeConfigForSession).not.toHaveBeenCalled();
    expect(mocks.updateSessionMetadata).toHaveBeenCalledWith(
      'legacy-codex-cli',
      { title: 'Legacy Codex Rename', titleSource: 'user' },
      expect.any(Function),
    );
  });
});
