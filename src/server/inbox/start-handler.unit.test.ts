import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentConfig } from '../../shared/types/agent';
import type { PendingInboxMessage } from './types';

const mocks = vi.hoisted(() => ({
  claimPreparedSessionForTurnAdmission: vi.fn(),
  deleteSession: vi.fn(),
  getSessionMetadata: vi.fn(),
  saveSessionMetadata: vi.fn(),
  createMaterializedSessionMetadata: vi.fn(),
}));

vi.mock('../SessionStore', () => ({
  claimPreparedSessionForTurnAdmission: mocks.claimPreparedSessionForTurnAdmission,
  deleteSession: mocks.deleteSession,
  getSessionMetadata: mocks.getSessionMetadata,
  saveSessionMetadata: mocks.saveSessionMetadata,
}));

vi.mock('../utils/session-materialization', () => ({
  createMaterializedSessionMetadata: mocks.createMaterializedSessionMetadata,
}));

import { handleFreshSessionStart, type FreshSessionInjector } from './start-handler';

const message: PendingInboxMessage = {
  messageId: 'message-1',
  fromSessionId: 'source-session',
  fromLabel: 'Source Agent',
  toSessionId: 'fresh-session',
  text: 'Review this change',
  replyBack: true,
  kind: 'request',
};

const context = {
  sessionId: 'fresh-session',
  workspacePath: '/target/workspace',
  agent: { id: 'agent-1', name: 'Target' } as AgentConfig,
  runtime: 'codex' as const,
  runtimeSource: 'system-cli' as const,
};

describe('handleFreshSessionStart', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSessionMetadata.mockReturnValue(null);
    mocks.saveSessionMetadata.mockResolvedValue(undefined);
    mocks.createMaterializedSessionMetadata.mockReturnValue({
      id: 'fresh-session',
      agentDir: '/target/workspace',
      title: 'Review this change',
      createdAt: '2026-08-01T00:00:00.000Z',
      lastActiveAt: '2026-08-01T00:00:00.000Z',
    });
    mocks.claimPreparedSessionForTurnAdmission.mockResolvedValue({ status: 'claimed' });
    mocks.deleteSession.mockResolvedValue({ deleted: true });
  });

  it('commits prepared metadata at dispatch acceptance and returns without terminal output', async () => {
    const inject = vi.fn<FreshSessionInjector>(async (_text, options) => {
      const acceptance = await options.beforeDispatch();
      return {
        queued: true,
        queueId: options.queueId,
        dispatchAcceptance: Promise.resolve(acceptance),
      };
    });

    const result = await handleFreshSessionStart(message, {
      ...context,
      permissionPolicy: { defaultPermissionMode: 'fullAgency', projectPermissionMode: null },
    }, inject);

    expect(result).toEqual({ accepted: true, title: 'Review this change' });
    expect(mocks.createMaterializedSessionMetadata).toHaveBeenCalledWith(expect.objectContaining({
      permissionPolicy: { defaultPermissionMode: 'fullAgency', projectPermissionMode: null },
    }));
    expect(mocks.saveSessionMetadata).toHaveBeenCalledWith(expect.objectContaining({
      id: 'fresh-session',
      materializationState: 'prepared',
      materializationSourceSessionId: 'message-1',
    }));
    expect(mocks.claimPreparedSessionForTurnAdmission).toHaveBeenCalledWith(
      'fresh-session',
      'message-1',
      expect.objectContaining({ lastMessagePreview: undefined }),
    );
    expect(inject).toHaveBeenCalledWith(
      expect.stringContaining('Review this change'),
      expect.objectContaining({
        queueId: 'message-1',
        inboxMeta: expect.objectContaining({
          fromSessionId: 'source-session',
          originalMessageId: 'message-1',
        }),
      }),
    );
    expect(mocks.deleteSession).not.toHaveBeenCalled();
  });

  it('rolls back prepared metadata on an explicit Runtime dispatch rejection', async () => {
    mocks.claimPreparedSessionForTurnAdmission.mockResolvedValue({
      status: 'conflict',
      error: 'not owner',
    });
    const inject: FreshSessionInjector = async (_text, options) => ({
      queued: true,
      dispatchAcceptance: Promise.resolve(await options.beforeDispatch()),
    });

    const result = await handleFreshSessionStart(message, context, inject);

    expect(result.accepted).toBe(false);
    expect(result.reason).toContain('prepared admission conflict');
    expect(mocks.deleteSession).toHaveBeenCalledWith('fresh-session', {
      kind: 'prepared-materialization-rollback',
      sourceSessionId: 'message-1',
    });
  });

  it('keeps an irreversibly admitted Session accepted when the adapter later reports an error', async () => {
    const inject: FreshSessionInjector = async (_text, options) => {
      const acceptance = await options.beforeDispatch();
      return {
        queued: false,
        error: 'runtime startup failed after admission',
        dispatchAcceptance: Promise.resolve(acceptance),
      };
    };

    const result = await handleFreshSessionStart(message, {
      ...context,
      permissionPolicy: { defaultPermissionMode: 'fullAgency', projectPermissionMode: null },
    }, inject);

    expect(result).toEqual({ accepted: true, title: 'Review this change' });
    expect(mocks.createMaterializedSessionMetadata).toHaveBeenCalledWith(expect.objectContaining({
      permissionPolicy: { defaultPermissionMode: 'fullAgency', projectPermissionMode: null },
    }));
    expect(mocks.deleteSession).not.toHaveBeenCalled();
  });

  it('preserves an unconfirmed dispatch without rolling back or inviting retry', async () => {
    const inject: FreshSessionInjector = async () => ({
      queued: false,
      error: 'runtime termination could not be confirmed',
      terminationUnconfirmed: true,
      dispatchAcceptance: Promise.resolve({ accepted: false, error: 'ACK unavailable' }),
    });

    const result = await handleFreshSessionStart(message, context, inject);

    expect(result).toEqual({
      accepted: null,
      unconfirmed: true,
      reason: 'runtime termination could not be confirmed',
    });
    expect(mocks.deleteSession).not.toHaveBeenCalled();
  });

  it('uses the committed Session row as authority when the adapter throws after admission', async () => {
    mocks.getSessionMetadata
      .mockReturnValueOnce(null)
      .mockReturnValueOnce({ id: 'fresh-session', materializationState: undefined });
    const inject: FreshSessionInjector = async (_text, options) => {
      await options.beforeDispatch();
      throw new Error('adapter failed after the claim');
    };

    await expect(handleFreshSessionStart(message, context, inject)).resolves.toEqual({
      accepted: true,
      title: 'Review this change',
    });
    expect(mocks.deleteSession).not.toHaveBeenCalled();
  });

  it('persists explicit custom title with titleSource=user so auto-title never overwrites it', async () => {
    mocks.createMaterializedSessionMetadata.mockImplementation((params: {
      title?: string;
      titleSource?: 'default' | 'auto' | 'user';
    }) => ({
      id: 'fresh-session',
      agentDir: '/target/workspace',
      runtime: 'codex',
      title: params.title ?? 'New Chat',
      titleSource: params.titleSource,
      createdAt: '2026-08-01T00:00:00.000Z',
      lastActiveAt: '2026-08-01T00:00:00.000Z',
    }));
    const inject: FreshSessionInjector = async (_text, options) => ({
      queued: true,
      dispatchAcceptance: Promise.resolve(await options.beforeDispatch()),
    });

    const result = await handleFreshSessionStart(message, {
      ...context,
      titleOverride: 'Gemini 员工四号',
    }, inject);

    expect(result).toEqual({ accepted: true, title: 'Gemini 员工四号' });
    expect(mocks.createMaterializedSessionMetadata).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Gemini 员工四号',
      titleSource: 'user',
    }));
    expect(mocks.saveSessionMetadata).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Gemini 员工四号',
      titleSource: 'user',
    }));
  });

  it('upgrades Antigravity default slug when only reasoningEffortOverride is supplied and supports family/slug forms', async () => {
    const inject: FreshSessionInjector = async (_text, options) => ({
      queued: true,
      dispatchAcceptance: Promise.resolve(await options.beforeDispatch()),
    });

    // Case 1: Agent default is `gemini-4-neon-medium`, caller only specifies `--reasoning-effort high`.
    mocks.createMaterializedSessionMetadata.mockReturnValueOnce({
      id: 'fresh-session',
      agentDir: '/target/workspace',
      runtime: 'antigravity',
      model: 'gemini-4-neon-medium',
      title: 'Gemini 员工四号',
      titleSource: 'user',
      createdAt: '2026-08-01T00:00:00.000Z',
      lastActiveAt: '2026-08-01T00:00:00.000Z',
    });
    const upgraded = await handleFreshSessionStart(message, {
      ...context,
      runtime: 'antigravity',
      titleOverride: 'Gemini 员工四号',
      reasoningEffortOverride: 'high',
    }, inject);
    expect(upgraded).toEqual({
      accepted: true,
      title: 'Gemini 员工四号',
      model: 'gemini-4-neon-high',
      reasoningEffort: 'high',
    });
    expect(mocks.saveSessionMetadata).toHaveBeenLastCalledWith(expect.objectContaining({
      model: 'gemini-4-neon-high',
      reasoningEffort: 'high',
    }));

    // Case 2: Caller specifies folded family `--model gemini-4-neon --reasoning-effort high`.
    mocks.createMaterializedSessionMetadata.mockReturnValueOnce({
      id: 'fresh-session',
      agentDir: '/target/workspace',
      runtime: 'antigravity',
      model: 'gemini-4-neon-medium',
      title: 'Review this change',
      createdAt: '2026-08-01T00:00:00.000Z',
      lastActiveAt: '2026-08-01T00:00:00.000Z',
    });
    const familyForm = await handleFreshSessionStart(message, {
      ...context,
      runtime: 'antigravity',
      modelOverride: 'gemini-4-neon',
      reasoningEffortOverride: 'high',
    }, inject);
    expect(familyForm).toEqual({
      accepted: true,
      title: 'Review this change',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
    });

    // Case 3: Caller specifies full cold slug `--model gemini-4-neon-high` without `--reasoning-effort`.
    mocks.createMaterializedSessionMetadata.mockReturnValueOnce({
      id: 'fresh-session',
      agentDir: '/target/workspace',
      runtime: 'antigravity',
      model: 'gemini-4-neon-medium',
      title: 'Review this change',
      createdAt: '2026-08-01T00:00:00.000Z',
      lastActiveAt: '2026-08-01T00:00:00.000Z',
    });
    const slugForm = await handleFreshSessionStart(message, {
      ...context,
      runtime: 'antigravity',
      modelOverride: 'gemini-4-neon-high',
    }, inject);
    expect(slugForm).toEqual({
      accepted: true,
      title: 'Review this change',
      model: 'gemini-4-neon-high',
      reasoningEffort: 'high',
    });
  });

  it('persists model and reasoningEffort across Builtin, Codex, and Claude Code runtimes', async () => {
    const inject: FreshSessionInjector = async (_text, options) => ({
      queued: true,
      dispatchAcceptance: Promise.resolve(await options.beforeDispatch()),
    });

    // Builtin: updates model, reasoningEffort, and providerRoute consistently.
    mocks.createMaterializedSessionMetadata.mockReturnValueOnce({
      id: 'fresh-session',
      agentDir: '/target/workspace',
      runtime: 'builtin',
      providerId: 'deepseek',
      model: 'deepseek-chat',
      title: 'Builtin Task',
      titleSource: 'user',
      createdAt: '2026-08-01T00:00:00.000Z',
      lastActiveAt: '2026-08-01T00:00:00.000Z',
    });
    const builtinRes = await handleFreshSessionStart(message, {
      ...context,
      runtime: 'builtin',
      runtimeSource: undefined,
      titleOverride: 'Builtin Task',
      modelOverride: 'deepseek-reasoner',
      reasoningEffortOverride: 'max',
    }, inject);
    expect(builtinRes).toEqual({
      accepted: true,
      title: 'Builtin Task',
      model: 'deepseek-reasoner',
      reasoningEffort: 'max',
    });
    expect(mocks.saveSessionMetadata).toHaveBeenLastCalledWith(expect.objectContaining({
      model: 'deepseek-reasoner',
      reasoningEffort: 'max',
      providerRoute: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-reasoner' },
    }));

    // Codex: persists model and effort.
    mocks.createMaterializedSessionMetadata.mockReturnValueOnce({
      id: 'fresh-session',
      agentDir: '/target/workspace',
      runtime: 'codex',
      model: 'gpt-5.3-codex',
      title: 'Codex Task',
      createdAt: '2026-08-01T00:00:00.000Z',
      lastActiveAt: '2026-08-01T00:00:00.000Z',
    });
    const codexRes = await handleFreshSessionStart(message, {
      ...context,
      runtime: 'codex',
      modelOverride: 'gpt-5.4',
      reasoningEffortOverride: 'xhigh',
    }, inject);
    expect(codexRes).toEqual({
      accepted: true,
      title: 'Codex Task',
      model: 'gpt-5.4',
      reasoningEffort: 'xhigh',
    });

    // Claude Code: accepts valid SDK effort and rejects unsupported 'minimal'.
    mocks.createMaterializedSessionMetadata.mockReturnValueOnce({
      id: 'fresh-session',
      agentDir: '/target/workspace',
      runtime: 'claude-code',
      model: 'claude-sonnet-4-6',
      title: 'CC Task',
      createdAt: '2026-08-01T00:00:00.000Z',
      lastActiveAt: '2026-08-01T00:00:00.000Z',
    });
    const ccRes = await handleFreshSessionStart(message, {
      ...context,
      runtime: 'claude-code',
      modelOverride: 'claude-opus-4-6',
      reasoningEffortOverride: 'high',
    }, inject);
    expect(ccRes).toEqual({
      accepted: true,
      title: 'CC Task',
      model: 'claude-opus-4-6',
      reasoningEffort: 'high',
    });

    mocks.createMaterializedSessionMetadata.mockReturnValueOnce({
      id: 'fresh-session',
      agentDir: '/target/workspace',
      runtime: 'claude-code',
      model: 'claude-sonnet-4-6',
      title: 'CC Bad',
      createdAt: '2026-08-01T00:00:00.000Z',
      lastActiveAt: '2026-08-01T00:00:00.000Z',
    });
    const ccBad = await handleFreshSessionStart(message, {
      ...context,
      runtime: 'claude-code',
      reasoningEffortOverride: 'minimal',
    }, inject);
    expect(ccBad.accepted).toBe(false);
    expect(ccBad.reason).toContain('Claude Code does not support');
  });

  it('applies heterogeneous runtime, providerId, permissionMode, and employeeId overrides during fresh start', async () => {
    const inject = vi.fn<FreshSessionInjector>(async (_text, options) => {
      const acceptance = await options.beforeDispatch();
      return {
        queued: true,
        queueId: options.queueId,
        dispatchAcceptance: Promise.resolve(acceptance),
      };
    });
    mocks.createMaterializedSessionMetadata.mockReturnValueOnce({
      id: 'fresh-session',
      agentDir: '/target/workspace',
      runtime: 'builtin',
      providerId: 'deepseek',
      model: 'deepseek-chat',
      permissionMode: 'auto',
      title: 'DeepSeek Employee',
      createdAt: '2026-08-01T00:00:00.000Z',
      lastActiveAt: '2026-08-01T00:00:00.000Z',
    });

    const result = await handleFreshSessionStart(
      message,
      {
        ...context,
        runtimeOverride: 'builtin',
        providerIdOverride: 'deepseek',
        modelOverride: 'deepseek-reasoner',
        permissionModeOverride: 'full_access',
        employeeId: 'emp-ds-1',
      },
      inject,
    );

    expect(result).toMatchObject({
      accepted: true,
      runtime: 'builtin',
      providerId: 'deepseek',
      model: 'deepseek-reasoner',
      permissionMode: 'fullAgency',
      employeeId: 'emp-ds-1',
    });
    expect(mocks.saveSessionMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'fresh-session',
        employeeId: 'emp-ds-1',
        runtime: 'builtin',
        providerId: 'deepseek',
        model: 'deepseek-reasoner',
        permissionMode: 'fullAgency',
      }),
    );
  });

  it('rejects a pre-existing target Session without modifying persistence', async () => {
    mocks.getSessionMetadata.mockReturnValue({ id: 'fresh-session' });
    const inject = vi.fn<FreshSessionInjector>();

    const result = await handleFreshSessionStart(message, context, inject);

    expect(result).toEqual({
      accepted: false,
      reason: 'target Session metadata already exists',
    });
    expect(mocks.saveSessionMetadata).not.toHaveBeenCalled();
    expect(inject).not.toHaveBeenCalled();
  });
});
