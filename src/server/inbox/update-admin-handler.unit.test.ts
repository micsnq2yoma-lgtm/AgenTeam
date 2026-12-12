import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMetadata } from '../types/session';

const mocks = vi.hoisted(() => ({
  getSessionMetadata: vi.fn(),
  updateSessionMetadata: vi.fn(),
  cancellableFetch: vi.fn(),
  syncEmployeeNameForSession: vi.fn(),
  assertUniqueEmployeeNameForSessionRename: vi.fn(),
}));

vi.mock('../SessionStore', () => ({
  getSessionMetadata: mocks.getSessionMetadata,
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
    notifySessionMetadataChanged: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe('handleAdminSessionUpdate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.AGENTEAM_MANAGEMENT_PORT = '43123';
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
    expect(mocks.cancellableFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:43123/api/session/sync-config',
      expect.objectContaining({ method: 'POST' }),
      { timeoutMs: 12_000 },
    );
    expect(mocks.syncEmployeeNameForSession).toHaveBeenCalledWith(
      'session-1',
      'Gemini 员工四号',
    );
    // The global invalidation must fire even though the remote Sidecar sync
    // also succeeded; every desktop window needs the new title.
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
    // A failed best-effort notification must never roll back the saved title.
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
    mocks.cancellableFetch.mockResolvedValue(
      new Response(JSON.stringify({ ok: true, active: false, synced: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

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

  it('allows validated heterogeneous runtime, providerId, and permissionMode updates', async () => {
    const existing = makeSession({
      runtime: 'builtin',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      permissionMode: 'auto',
    });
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

    const updated = await handleAdminSessionUpdate(
      {
        sessionId: 'session-1',
        runtime: 'codex',
        model: 'gpt-5.3-codex',
        permissionMode: 'full_access',
      },
      makeDeps(),
    );

    expect(updated.status).toBe(200);
    expect(updated.response).toMatchObject({
      success: true,
      session: {
        id: 'session-1',
        runtime: 'codex',
        model: 'gpt-5.3-codex',
        permissionMode: 'no-restrictions',
      },
    });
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
});
