import { describe, expect, it } from 'vitest';

import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  areExecutionTargetsEqual,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  defaultProviderIdForExecutor,
  EXECUTOR_KINDS,
  executionTargetFromLegacyMetadata,
  executorKindFromLegacyRuntime,
  invalidateNativeThreadsAfterTurn,
  isExecutorKind,
  legacyMetadataFromExecutionTarget,
  nativeThreadMapFromLegacyMetadata,
  parseExecutionTarget,
  parseNativeThreadMap,
  SYSTEM_CODEX_PROVIDER_ID,
  upsertNativeThreadCursor,
  type ExecutionTarget,
  type NativeThreadMap,
} from './executionTarget';
import {
  ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID,
  CODEX_SUBSCRIPTION_PROVIDER_ID,
  SUBSCRIPTION_PROVIDER_ID,
} from './config-types';

describe('executionTarget contract', () => {
  it('defines the 5 canonical executor kinds and distinct Antigravity CLI provider ID', () => {
    expect(EXECUTOR_KINDS).toEqual([
      'claude-sdk',
      'agy-acp',
      'managed-codex',
      'system-codex',
      'claude-code',
    ]);
    expect(ANTIGRAVITY_CLI_PROVIDER_ID).toBe('antigravity-cli');
    expect(ANTIGRAVITY_CLI_PROVIDER_ID).not.toBe(ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID);
    expect(isExecutorKind('agy-acp')).toBe(true);
    expect(isExecutorKind('unknown')).toBe(false);
  });

  it.each([
    {
      name: 'builtin default Anthropic subscription session',
      legacy: {
        runtime: 'builtin' as const,
        providerId: SUBSCRIPTION_PROVIDER_ID,
        model: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
        sdkSessionId: 'sdk-sess-1',
        lastActiveAt: '2026-12-06T09:00:00.000Z',
        stats: { messageCount: 4 },
      },
      expectedTarget: {
        executor: 'claude-sdk',
        providerId: SUBSCRIPTION_PROVIDER_ID,
        modelId: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
      } satisfies ExecutionTarget,
      expectedCursorKey: 'claude-sdk' as const,
      expectedNativeId: 'sdk-sess-1',
    },
    {
      name: 'builtin third-party API provider session (DeepSeek)',
      legacy: {
        runtime: 'builtin' as const,
        providerId: 'deepseek',
        model: 'deepseek-chat',
        sdkSessionId: 'sdk-ds-2',
        lastActiveAt: '2026-12-06T09:01:00.000Z',
        turnSeq: 7,
      },
      expectedTarget: {
        executor: 'claude-sdk',
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
      } satisfies ExecutionTarget,
      expectedCursorKey: 'claude-sdk' as const,
      expectedNativeId: 'sdk-ds-2',
    },
    {
      name: 'managed Codex session (codex + managed-provider)',
      legacy: {
        runtime: 'codex' as const,
        runtimeSource: 'managed-provider' as const,
        providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
        model: 'gpt-5.4-codex',
        reasoningEffort: 'medium',
        runtimeSessionId: 'thr-managed-1',
        lastActiveAt: '2026-12-06T09:02:00.000Z',
        stats: { messageCount: 3 },
      },
      expectedTarget: {
        executor: 'managed-codex',
        providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
        modelId: 'gpt-5.4-codex',
        reasoningEffort: 'medium',
        runtimeSource: 'managed-provider',
      } satisfies ExecutionTarget,
      expectedCursorKey: 'managed-codex' as const,
      expectedNativeId: 'thr-managed-1',
    },
    {
      name: 'system Codex CLI session',
      legacy: {
        runtime: 'codex' as const,
        runtimeSource: 'system-cli' as const,
        model: 'o3',
        runtimeSessionId: 'thr-sys-9',
        lastActiveAt: '2026-12-06T09:03:00.000Z',
        stats: { messageCount: 2 },
      },
      expectedTarget: {
        executor: 'system-codex',
        providerId: SYSTEM_CODEX_PROVIDER_ID,
        modelId: 'o3',
        runtimeSource: 'system-cli',
      } satisfies ExecutionTarget,
      expectedCursorKey: 'system-codex' as const,
      expectedNativeId: 'thr-sys-9',
    },
    {
      name: 'official Antigravity CLI session',
      legacy: {
        runtime: 'antigravity' as const,
        runtimeSource: 'system-cli' as const,
        model: 'gemini-4-neon',
        reasoningEffort: 'xhigh',
        runtimeSessionId: 'agy-conv-42',
        lastActiveAt: '2026-12-06T09:04:00.000Z',
        stats: { messageCount: 5 },
      },
      expectedTarget: {
        executor: 'agy-acp',
        providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
        modelId: 'gemini-4-neon',
        reasoningEffort: 'xhigh',
        runtimeSource: 'system-cli',
      } satisfies ExecutionTarget,
      expectedCursorKey: 'agy-acp' as const,
      expectedNativeId: 'agy-conv-42',
    },
    {
      name: 'Claude Code CLI session',
      legacy: {
        runtime: 'claude-code' as const,
        runtimeSource: 'system-cli' as const,
        model: 'sonnet',
        runtimeSessionId: 'cc-sess-8',
        lastActiveAt: '2026-12-06T09:05:00.000Z',
        stats: { messageCount: 1 },
      },
      expectedTarget: {
        executor: 'claude-code',
        providerId: CLAUDE_CODE_CLI_PROVIDER_ID,
        modelId: 'sonnet',
        runtimeSource: 'system-cli',
      } satisfies ExecutionTarget,
      expectedCursorKey: 'claude-code' as const,
      expectedNativeId: 'cc-sess-8',
    },
  ])('losslessly round-trips $name between legacy SessionMetadata and ExecutionTarget', ({
    legacy,
    expectedTarget,
    expectedCursorKey,
    expectedNativeId,
  }) => {
    const target = executionTargetFromLegacyMetadata(legacy);
    expect(target).toEqual(expectedTarget);

    const cursors = nativeThreadMapFromLegacyMetadata(legacy);
    expect(cursors[expectedCursorKey]?.nativeSessionId).toBe(expectedNativeId);

    const projected = legacyMetadataFromExecutionTarget(target, cursors);
    const roundTripped = executionTargetFromLegacyMetadata(projected);
    expect(areExecutionTargetsEqual(roundTripped, target)).toBe(true);
    expect(nativeThreadMapFromLegacyMetadata(projected)[expectedCursorKey]?.nativeSessionId).toBe(expectedNativeId);
  });

  it('routes builtin carrier with managed codex or antigravity-cli providerId to dedicated executors', () => {
    expect(executorKindFromLegacyRuntime({ runtime: 'builtin', providerId: CODEX_SUBSCRIPTION_PROVIDER_ID })).toBe('managed-codex');
    expect(executorKindFromLegacyRuntime({ runtime: 'builtin', providerId: ANTIGRAVITY_CLI_PROVIDER_ID })).toBe('agy-acp');
    expect(executorKindFromLegacyRuntime({ runtime: undefined, providerId: undefined })).toBe('claude-sdk');
    expect(defaultProviderIdForExecutor('agy-acp')).toBe(ANTIGRAVITY_CLI_PROVIDER_ID);
  });

  it('upserts and rewinds multi-executor NativeThreadMap without losing unaffected cursors', () => {
    let map: NativeThreadMap = {};
    map = upsertNativeThreadCursor(map, 'claude-sdk', {
      nativeSessionId: 'sdk-1',
      lastSyncedTurnSeq: 3,
      updatedAt: '2026-12-06T09:00:00.000Z',
    });
    map = upsertNativeThreadCursor(map, 'agy-acp', {
      nativeSessionId: 'agy-1',
      lastSyncedTurnSeq: 5,
      updatedAt: '2026-12-06T09:05:00.000Z',
    });

    const rewound = invalidateNativeThreadsAfterTurn(map, 3);
    expect(rewound['claude-sdk']?.nativeSessionId).toBe('sdk-1');
    expect(rewound['agy-acp']).toBeUndefined();
  });

  it('validates persisted ExecutionTarget and NativeThreadMap payloads defensively', () => {
    expect(parseExecutionTarget({
      executor: 'agy-acp',
      modelId: 'gemini-4-carbon',
      reasoningEffort: 'medium',
    })).toEqual({
      executor: 'agy-acp',
      providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
      modelId: 'gemini-4-carbon',
      reasoningEffort: 'medium',
      runtimeSource: 'system-cli',
    });
    expect(parseExecutionTarget({ executor: 'invalid', modelId: 'x' })).toBeUndefined();
    expect(parseExecutionTarget(null)).toBeUndefined();

    expect(parseNativeThreadMap({
      'agy-acp': { nativeSessionId: 'conv-1', lastSyncedTurnSeq: 4, updatedAt: '2026-12-06T09:00:00.000Z' },
      'claude-sdk': { nativeSessionId: '', lastSyncedTurnSeq: 2, updatedAt: '2026-12-06T09:00:00.000Z' },
      'system-codex': { nativeSessionId: 'thr-1', lastSyncedTurnSeq: -1, updatedAt: '2026-12-06T09:00:00.000Z' },
    })).toEqual({
      'agy-acp': { nativeSessionId: 'conv-1', lastSyncedTurnSeq: 4, updatedAt: '2026-12-06T09:00:00.000Z' },
    });
  });
});
