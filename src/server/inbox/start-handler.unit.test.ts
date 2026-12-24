import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentConfig } from '../../shared/types/agent';
import type { SessionMetadata } from '../types/session';
import { normalizeSessionRuntimeIdentity } from '../utils/session-runtime-identity';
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

  it('persists hidden ephemeral identity before admitting a read-only dispatch', async () => {
    mocks.createMaterializedSessionMetadata.mockReturnValueOnce({
      id: 'fresh-session', agentDir: context.workspacePath, runtime: 'builtin',
      providerId: 'deepseek', model: 'deepseek-chat', permissionMode: 'plan',
    });
    const result = await handleFreshSessionStart(message, {
      ...context, runtime: 'builtin', runtimeSource: undefined, temporaryDispatch: true,
      providerIdOverride: 'deepseek', modelOverride: 'deepseek-chat', permissionModeOverride: 'plan',
    }, async (_text, options) => ({
      queueId: options.queueId, queued: true,
      dispatchAcceptance: Promise.resolve(await options.beforeDispatch()),
    }));
    expect(result.accepted).toBe(true);
    expect(mocks.saveSessionMetadata).toHaveBeenCalledWith(expect.objectContaining({
      hidden: true, ephemeral: true, sessionKind: 'ephemeral', permissionMode: 'plan',
    }));
    expect(mocks.saveSessionMetadata.mock.calls[0][0].employeeId).toBeUndefined();
  });

  it('rejects a writable temporary seat before the first metadata write', async () => {
    const result = await handleFreshSessionStart(message, {
      ...context, temporaryDispatch: true, permissionModeOverride: 'auto',
    }, vi.fn());
    expect(result.accepted).toBe(false);
    expect(mocks.saveSessionMetadata).not.toHaveBeenCalled();
  });

  it('admits a read-only Codex temporary dispatch with read-only-unattended permission mode', async () => {
    mocks.createMaterializedSessionMetadata.mockReturnValue({
      id: 'fresh-session',
      agentDir: context.workspacePath,
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      providerId: 'codex-sub',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'medium',
      permissionMode: 'read-only-unattended',
    });
    const result = await handleFreshSessionStart(message, {
      ...context,
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      managedCodexProviderReady: true,
      temporaryDispatch: true,
      providerIdOverride: 'codex-sub',
      modelOverride: 'gpt-6.3-astra',
      reasoningEffortOverride: 'medium',
      permissionModeOverride: 'read-only-unattended',
    }, async (_text, options) => ({
      queueId: options.queueId,
      queued: true,
      dispatchAcceptance: Promise.resolve(await options.beforeDispatch()),
    }));

    expect(result.accepted).toBe(true);
    expect(mocks.saveSessionMetadata).toHaveBeenCalledWith(expect.objectContaining({
      hidden: true,
      ephemeral: true,
      sessionKind: 'ephemeral',
      runtime: 'codex',
      permissionMode: 'read-only-unattended',
      model: 'gpt-6.3-astra',
      providerId: 'codex-sub',
      reasoningEffort: 'medium',
    }));
    expect(mocks.saveSessionMetadata.mock.calls[0][0].employeeId).toBeUndefined();
  });

  it('admits a managed isolated-write temporary dispatch when all host isolation invariants hold', async () => {
    const worktreePath = '/target/agenteam-0123456789abcdef0123456789abcdef';
    mocks.createMaterializedSessionMetadata.mockReturnValue({
      id: 'fresh-session',
      agentDir: worktreePath,
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      providerId: 'codex-sub',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'medium',
      permissionMode: 'auto-edit',
    });
    const result = await handleFreshSessionStart(message, {
      ...context,
      workspacePath: worktreePath,
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      managedCodexProviderReady: true,
      temporaryDispatch: true,
      temporaryDispatchIsolation: {
        mode: 'isolated-write',
        worktreePath,
        primaryWorkspacePath: '/target/workspace',
        leaseOwnerId: message.messageId,
        trustedInternalHost: true,
      },
      providerIdOverride: 'codex-sub',
      modelOverride: 'gpt-6.3-astra',
      reasoningEffortOverride: 'medium',
      permissionModeOverride: 'auto-edit',
    }, async (_text, options) => ({
      queueId: options.queueId,
      queued: true,
      dispatchAcceptance: Promise.resolve(await options.beforeDispatch()),
    }));

    expect(result.accepted).toBe(true);
    expect(mocks.saveSessionMetadata).toHaveBeenCalledWith(expect.objectContaining({
      hidden: true,
      ephemeral: true,
      sessionKind: 'ephemeral',
      agentDir: worktreePath,
      permissionMode: 'auto-edit',
      model: 'gpt-6.3-astra',
      providerId: 'codex-sub',
      reasoningEffort: 'medium',
    }));
    expect(mocks.saveSessionMetadata.mock.calls[0][0].employeeId).toBeUndefined();
  });

  it.each([
    {
      name: 'untrusted external caller',
      isolation: {
        mode: 'isolated-write' as const,
        worktreePath: '/target/agenteam-0123456789abcdef0123456789abcdef',
        primaryWorkspacePath: '/target/workspace',
        leaseOwnerId: message.messageId,
        trustedInternalHost: false,
      },
      workspacePath: '/target/agenteam-0123456789abcdef0123456789abcdef',
      employeeId: undefined,
    },
    {
      name: 'primary workspace target (not isolated)',
      isolation: {
        mode: 'isolated-write' as const,
        worktreePath: '/target/agenteam-0123456789abcdef0123456789abcdef',
        primaryWorkspacePath: '/target/agenteam-0123456789abcdef0123456789abcdef',
        leaseOwnerId: message.messageId,
        trustedInternalHost: true,
      },
      workspacePath: '/target/agenteam-0123456789abcdef0123456789abcdef',
      employeeId: undefined,
    },
    {
      name: 'non-managed shared directory path',
      isolation: {
        mode: 'isolated-write' as const,
        worktreePath: '/target/shared-workspace',
        primaryWorkspacePath: '/target/workspace',
        leaseOwnerId: message.messageId,
        trustedInternalHost: true,
      },
      workspacePath: '/target/shared-workspace',
      employeeId: undefined,
    },
    {
      name: 'mismatched leaseOwnerId',
      isolation: {
        mode: 'isolated-write' as const,
        worktreePath: '/target/agenteam-0123456789abcdef0123456789abcdef',
        primaryWorkspacePath: '/target/workspace',
        leaseOwnerId: 'other-dispatch-message',
        trustedInternalHost: true,
      },
      workspacePath: '/target/agenteam-0123456789abcdef0123456789abcdef',
      employeeId: undefined,
    },
    {
      name: 'non-empty employeeId on isolated write',
      isolation: {
        mode: 'isolated-write' as const,
        worktreePath: '/target/agenteam-0123456789abcdef0123456789abcdef',
        primaryWorkspacePath: '/target/workspace',
        leaseOwnerId: message.messageId,
        trustedInternalHost: true,
      },
      workspacePath: '/target/agenteam-0123456789abcdef0123456789abcdef',
      employeeId: 'emp-1',
    },
  ])('fails closed for writable temporary dispatch with $name', async ({ isolation, workspacePath, employeeId }) => {
    mocks.createMaterializedSessionMetadata.mockReturnValue({
      id: 'fresh-session',
      agentDir: workspacePath,
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      providerId: 'codex-sub',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'medium',
      permissionMode: 'auto-edit',
    });
    const result = await handleFreshSessionStart(message, {
      ...context,
      workspacePath,
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      managedCodexProviderReady: true,
      temporaryDispatch: true,
      temporaryDispatchIsolation: isolation,
      providerIdOverride: 'codex-sub',
      modelOverride: 'gpt-6.3-astra',
      reasoningEffortOverride: 'medium',
      permissionModeOverride: 'auto-edit',
      ...(employeeId ? { employeeId } : {}),
    }, vi.fn());

    expect(result.accepted).toBe(false);
    expect(mocks.saveSessionMetadata).not.toHaveBeenCalled();
  });

  it('rejects isolated-write temporary dispatch when permissionModeOverride is missing or permission drifts', async () => {
    const worktreePath = '/target/agenteam-0123456789abcdef0123456789abcdef';
    mocks.createMaterializedSessionMetadata.mockReturnValue({
      id: 'fresh-session',
      agentDir: worktreePath,
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      providerId: 'codex-sub',
      model: 'gpt-6.3-astra',
      permissionMode: 'auto-edit',
    });
    const missingPerm = await handleFreshSessionStart(message, {
      ...context,
      workspacePath: worktreePath,
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      managedCodexProviderReady: true,
      temporaryDispatch: true,
      temporaryDispatchIsolation: {
        mode: 'isolated-write',
        worktreePath,
        primaryWorkspacePath: '/target/workspace',
        leaseOwnerId: message.messageId,
        trustedInternalHost: true,
      },
      providerIdOverride: 'codex-sub',
      modelOverride: 'gpt-6.3-astra',
    }, vi.fn());
    expect(missingPerm.accepted).toBe(false);
    expect(mocks.saveSessionMetadata).not.toHaveBeenCalled();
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

  it('projects the resolved runtimeSource/providerExecutionIdentity and cleans stale provider metadata on fresh start overrides', async () => {
    const inject: FreshSessionInjector = async (_text, options) => ({
      queued: true,
      dispatchAcceptance: Promise.resolve(await options.beforeDispatch()),
    });

    // system-cli Codex -> managed Codex: runtimeSource and runtime-backed
    // identity are applied on top of the materialized source metadata.
    mocks.createMaterializedSessionMetadata.mockReturnValueOnce({
      id: 'fresh-session',
      agentDir: '/target/workspace',
      runtime: 'codex',
      runtimeSource: 'system-cli',
      model: 'gpt-5.3-codex',
      title: 'Review this change',
      createdAt: '2026-08-01T00:00:00.000Z',
      lastActiveAt: '2026-08-01T00:00:00.000Z',
    });
    const managedRes = await handleFreshSessionStart(message, {
      ...context,
      runtime: 'codex',
      runtimeSource: 'system-cli',
      runtimeOverride: 'codex',
      managedCodexProviderReady: true,
      providerIdOverride: 'codex-sub',
      modelOverride: 'gpt-6.3-astra',
    }, inject);
    expect(managedRes).toMatchObject({
      accepted: true,
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      providerId: 'codex-sub',
      model: 'gpt-6.3-astra',
    });
    expect(mocks.saveSessionMetadata).toHaveBeenLastCalledWith(expect.objectContaining({
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      providerId: 'codex-sub',
      model: 'gpt-6.3-astra',
      providerExecutionIdentity: expect.objectContaining({
        providerId: 'codex-sub',
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        model: 'gpt-6.3-astra',
      }),
    }));

    // Builtin -> Antigravity: stale providerRoute/providerExecutionIdentity/providerId
    // from the source snapshot are removed instead of persisting a hybrid target.
    mocks.createMaterializedSessionMetadata.mockReturnValueOnce({
      id: 'fresh-session',
      agentDir: '/target/workspace',
      runtime: 'builtin',
      providerId: 'deepseek',
      model: 'deepseek-chat',
      permissionMode: 'auto',
      providerRoute: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-chat' },
      providerExecutionIdentity: {
        kind: 'runtime-backed-provider',
        providerId: 'deepseek',
        runtime: 'builtin',
        model: 'deepseek-chat',
      },
      title: 'Review this change',
      createdAt: '2026-08-01T00:00:00.000Z',
      lastActiveAt: '2026-08-01T00:00:00.000Z',
    });
    const switched = await handleFreshSessionStart(message, {
      ...context,
      runtime: 'builtin',
      runtimeSource: undefined,
      runtimeOverride: 'antigravity',
      modelOverride: 'gemini-4-neon',
      permissionModeOverride: 'auto',
    }, inject);
    expect(switched).toMatchObject({
      accepted: true,
      runtime: 'antigravity',
      model: 'gemini-4-neon',
      // Explicit override is normalized in the builtin source runtime first
      // (`auto` = ask) and translated without escalation to Agy accept-edits.
      permissionMode: 'accept-edits',
    });
    const calls = mocks.saveSessionMetadata.mock.calls;
    const saved = calls[calls.length - 1]?.[0] as Record<string, unknown>;
    expect(saved).toMatchObject({
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      model: 'gemini-4-neon',
      permissionMode: 'accept-edits',
    });
    expect(saved).not.toHaveProperty('providerId');
    expect(saved).not.toHaveProperty('providerRoute');
    expect(saved).not.toHaveProperty('providerExecutionIdentity');
  });

  it('cleans inherited Codex effort for the target Builtin provider protocol and rejects managed Codex when not ready', async () => {
    const inject: FreshSessionInjector = async (_text, options) => ({
      queued: true,
      dispatchAcceptance: Promise.resolve(await options.beforeDispatch()),
    });

    for (const [protocol, expectedEffort] of [
      ['anthropic', 'default'],
      ['openai', 'minimal'],
    ] as const) {
      mocks.createMaterializedSessionMetadata.mockReturnValueOnce({
        id: 'fresh-session',
        agentDir: '/target/workspace',
        runtime: 'codex',
        runtimeSource: 'system-cli',
        model: 'gpt-5.3-codex',
        reasoningEffort: 'minimal',
        permissionMode: 'auto-edit',
        title: 'Review this change',
        createdAt: '2026-08-01T00:00:00.000Z',
        lastActiveAt: '2026-08-01T00:00:00.000Z',
      });
      const res = await handleFreshSessionStart(message, {
        ...context,
        runtime: 'codex',
        runtimeSource: 'system-cli',
        runtimeOverride: 'builtin',
        providerIdOverride: 'deepseek',
        modelOverride: 'deepseek-chat',
        resolveProviderApiProtocol: () => protocol,
      }, inject);
      expect(res).toMatchObject({
        accepted: true,
        runtime: 'builtin',
        providerId: 'deepseek',
        reasoningEffort: expectedEffort,
        permissionMode: 'auto',
      });
      expect(mocks.saveSessionMetadata).toHaveBeenLastCalledWith(expect.objectContaining({
        runtime: 'builtin',
        providerId: 'deepseek',
        reasoningEffort: expectedEffort,
        permissionMode: 'auto',
      }));
    }

    mocks.createMaterializedSessionMetadata.mockReturnValueOnce({
      id: 'fresh-session',
      agentDir: '/target/workspace',
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      model: 'gemini-4-neon-medium',
      reasoningEffort: 'max',
      permissionMode: 'dangerously-skip-permissions',
      title: 'Review this change',
      createdAt: '2026-08-01T00:00:00.000Z',
      lastActiveAt: '2026-08-01T00:00:00.000Z',
    });
    mocks.saveSessionMetadata.mockClear();
    const notReady = await handleFreshSessionStart(message, {
      ...context,
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      managedCodexProviderReady: false,
      runtimeOverride: 'codex',
      providerIdOverride: 'codex-sub',
      modelOverride: 'gpt-6.3-astra',
    }, inject);
    expect(notReady).toEqual({
      accepted: false,
      reason: 'Managed Codex provider is not ready',
    });
    expect(mocks.saveSessionMetadata).not.toHaveBeenCalled();

    // Inherited Antigravity max -> Codex xhigh and full-access -> no-restrictions.
    mocks.createMaterializedSessionMetadata.mockReturnValueOnce({
      id: 'fresh-session',
      agentDir: '/target/workspace',
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      model: 'gemini-4-neon-medium',
      reasoningEffort: 'max',
      permissionMode: 'dangerously-skip-permissions',
      title: 'Review this change',
      createdAt: '2026-08-01T00:00:00.000Z',
      lastActiveAt: '2026-08-01T00:00:00.000Z',
    });
    const toCodex = await handleFreshSessionStart(message, {
      ...context,
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      runtimeOverride: 'codex',
      modelOverride: 'gpt-6.3-astra',
    }, inject);
    expect(toCodex).toMatchObject({
      accepted: true,
      runtime: 'codex',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'xhigh',
      permissionMode: 'no-restrictions',
    });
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

describe('handleFreshSessionStart authoritative runtimeBinding contract (real materialization)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.getSessionMetadata.mockReturnValue(null);
    mocks.saveSessionMetadata.mockResolvedValue(undefined);
    mocks.claimPreparedSessionForTurnAdmission.mockResolvedValue({ status: 'claimed' });
    mocks.deleteSession.mockResolvedValue({ deleted: true });
    const actualMaterialization = await vi.importActual<
      typeof import('../utils/session-materialization')
    >('../utils/session-materialization');
    mocks.createMaterializedSessionMetadata.mockImplementation(
      actualMaterialization.createMaterializedSessionMetadata,
    );
  });

  const acceptImmediately: FreshSessionInjector = async (_text, options) => ({
    queued: true,
    dispatchAcceptance: Promise.resolve(await options.beforeDispatch()),
  });

  it('recomputes authoritative runtimeBinding for codex/system-cli -> codex-sub managed-provider', async () => {
    const agent = {
      id: 'agent-codex',
      name: 'Codex Agent',
      runtime: 'codex',
      runtimeConfig: { source: 'system-cli', model: 'gpt-5.3-codex' },
    } as AgentConfig;

    const result = await handleFreshSessionStart(
      message,
      {
        sessionId: 'fresh-session',
        workspacePath: '/target/workspace',
        agent,
        runtime: 'codex',
        runtimeSource: 'system-cli',
        managedCodexProviderReady: true,
        runtimeOverride: 'codex',
        providerIdOverride: 'codex-sub',
        modelOverride: 'gpt-6.3-astra',
      },
      acceptImmediately,
    );

    expect(result).toMatchObject({
      accepted: true,
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      providerId: 'codex-sub',
      model: 'gpt-6.3-astra',
    });

    const saved = mocks.saveSessionMetadata.mock.calls.at(-1)?.[0] as SessionMetadata;
    expect(saved.runtimeBinding).toEqual({
      family: 'managed-provider',
      id: 'managed-codex',
      providerId: 'codex-sub',
      implementationVersion: expect.any(String),
    });
    expect(saved.runtimeBindingCompatibility).toBeUndefined();
    expect(saved.runtime).toBe('codex');
    expect(saved.runtimeSource).toBe('managed-provider');
    expect(saved.providerId).toBe('codex-sub');
    expect(saved.providerExecutionIdentity).toMatchObject({
      kind: 'runtime-backed-provider',
      providerId: 'codex-sub',
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      model: 'gpt-6.3-astra',
    });

    const normalized = normalizeSessionRuntimeIdentity(saved);
    expect(normalized.runtimeBinding).toEqual(saved.runtimeBinding);
    expect(normalized.runtime).toBe('codex');
    expect(normalized.runtimeSource).toBe('managed-provider');
    expect(normalized.providerId).toBe('codex-sub');
    expect(normalized.providerExecutionIdentity).toEqual(saved.providerExecutionIdentity);
  });

  it('recomputes authoritative runtimeBinding when switching codex managed-provider -> system-cli (runtimeSourceChanged)', async () => {
    const agent = {
      id: 'agent-managed-codex',
      name: 'Managed Codex Agent',
      runtime: 'codex',
      providerId: 'codex-sub',
      runtimeConfig: { source: 'managed-provider', model: 'gpt-6.3-astra' },
    } as AgentConfig;

    const result = await handleFreshSessionStart(
      message,
      {
        sessionId: 'fresh-session',
        workspacePath: '/target/workspace',
        agent,
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        managedCodexProviderReady: true,
        runtimeOverride: 'codex',
        providerIdOverride: 'codex-cli',
        modelOverride: 'gpt-5.4',
      },
      acceptImmediately,
    );

    expect(result).toMatchObject({
      accepted: true,
      runtime: 'codex',
      runtimeSource: 'system-cli',
      model: 'gpt-5.4',
    });

    const saved = mocks.saveSessionMetadata.mock.calls.at(-1)?.[0] as SessionMetadata;
    expect(saved.runtimeBinding).toEqual({ family: 'external', id: 'codex' });
    expect(saved.runtimeBindingCompatibility).toBeUndefined();
    expect(saved.runtime).toBe('codex');
    expect(saved.runtimeSource).toBe('system-cli');
    expect(saved.providerId).toBeUndefined();
    expect(saved.providerExecutionIdentity).toBeUndefined();

    const normalized = normalizeSessionRuntimeIdentity(saved);
    expect(normalized.runtimeBinding).toEqual({ family: 'external', id: 'codex' });
    expect(normalized.runtime).toBe('codex');
    expect(normalized.runtimeSource).toBe('system-cli');
    expect(normalized.providerId).toBeUndefined();
  });

  it('recomputes authoritative runtimeBinding for builtin -> antigravity and preserves non-escalating permission translation', async () => {
    const agent = {
      id: 'agent-builtin',
      name: 'Builtin Agent',
      runtime: 'builtin',
      providerId: 'deepseek',
      model: 'deepseek-chat',
      permissionMode: 'auto',
    } as AgentConfig;

    const result = await handleFreshSessionStart(
      message,
      {
        sessionId: 'fresh-session',
        workspacePath: '/target/workspace',
        agent,
        runtime: 'builtin',
        runtimeOverride: 'antigravity',
        modelOverride: 'gemini-4-neon',
        permissionModeOverride: 'auto',
      },
      acceptImmediately,
    );

    expect(result).toMatchObject({
      accepted: true,
      runtime: 'antigravity',
      model: 'gemini-4-neon',
      permissionMode: 'accept-edits',
    });

    const saved = mocks.saveSessionMetadata.mock.calls.at(-1)?.[0] as SessionMetadata;
    expect(saved.runtimeBinding).toEqual({ family: 'external', id: 'antigravity' });
    expect(saved.runtimeBindingCompatibility).toBeUndefined();
    expect(saved.runtime).toBe('antigravity');
    expect(saved.runtimeSource).toBe('system-cli');
    expect(saved.permissionMode).toBe('accept-edits');
    expect(saved.providerId).toBeUndefined();
    expect(saved.providerRoute).toBeUndefined();
    expect(saved.providerExecutionIdentity).toBeUndefined();

    const normalized = normalizeSessionRuntimeIdentity(saved);
    expect(normalized.runtimeBinding).toEqual({ family: 'external', id: 'antigravity' });
    expect(normalized.runtime).toBe('antigravity');
    expect(normalized.runtimeSource).toBe('system-cli');
    expect(normalized.permissionMode).toBe('accept-edits');
  });

  it('recomputes authoritative runtimeBinding for antigravity -> codex and codex -> builtin with cross-runtime effort/permission translation', async () => {
    const agyAgent = {
      id: 'agent-agy',
      name: 'Agy Agent',
      runtime: 'antigravity',
      runtimeConfig: {
        source: 'system-cli',
        model: 'gemini-4-neon-high',
        permissionMode: 'dangerously-skip-permissions',
      },
    } as AgentConfig;

    const toCodex = await handleFreshSessionStart(
      message,
      {
        sessionId: 'fresh-session',
        workspacePath: '/target/workspace',
        agent: agyAgent,
        runtime: 'antigravity',
        runtimeSource: 'system-cli',
        runtimeOverride: 'codex',
        modelOverride: 'gpt-6.3-astra',
        reasoningEffortOverride: 'max',
      },
      acceptImmediately,
    );
    expect(toCodex).toMatchObject({
      accepted: true,
      runtime: 'codex',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'xhigh',
      permissionMode: 'no-restrictions',
    });
    const savedCodex = mocks.saveSessionMetadata.mock.calls.at(-1)?.[0] as SessionMetadata;
    expect(savedCodex.runtimeBinding).toEqual({ family: 'external', id: 'codex' });
    expect(normalizeSessionRuntimeIdentity(savedCodex).runtimeBinding).toEqual({
      family: 'external',
      id: 'codex',
    });

    const codexAgent = {
      id: 'agent-codex-2',
      name: 'Codex Agent 2',
      runtime: 'codex',
      runtimeConfig: {
        source: 'system-cli',
        model: 'gpt-5.3-codex',
        permissionMode: 'auto-edit',
      },
    } as AgentConfig;

    const toBuiltin = await handleFreshSessionStart(
      message,
      {
        sessionId: 'fresh-session',
        workspacePath: '/target/workspace',
        agent: codexAgent,
        runtime: 'codex',
        runtimeSource: 'system-cli',
        runtimeOverride: 'builtin',
        providerIdOverride: 'deepseek',
        modelOverride: 'deepseek-chat',
        resolveProviderApiProtocol: () => 'anthropic',
      },
      acceptImmediately,
    );
    expect(toBuiltin).toMatchObject({
      accepted: true,
      runtime: 'builtin',
      providerId: 'deepseek',
      model: 'deepseek-chat',
      permissionMode: 'auto',
    });
    const savedBuiltin = mocks.saveSessionMetadata.mock.calls.at(-1)?.[0] as SessionMetadata;
    expect(savedBuiltin.runtimeBinding).toEqual({
      family: 'integrated',
      id: 'claude-agent-sdk',
      implementationVersion: expect.any(String),
    });
    expect(savedBuiltin.runtime).toBe('builtin');
    expect(savedBuiltin.runtimeSource).toBeUndefined();
    const normalizedBuiltin = normalizeSessionRuntimeIdentity(savedBuiltin);
    expect(normalizedBuiltin.runtimeBinding).toEqual(savedBuiltin.runtimeBinding);
    expect(normalizedBuiltin.runtime).toBe('builtin');
    expect(normalizedBuiltin.runtimeSource).toBeUndefined();
  });
});
