import {
  CODEX_SUBSCRIPTION_PROVIDER_ID,
  SUBSCRIPTION_PROVIDER_ID,
} from './config-types';
import type { RuntimeSource, RuntimeType } from './types/runtime';

/**
 * Canonical provider ID for the compliant local official `agy` CLI bridge.
 *
 * Distinct from `ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID` (`'antigravity-sub'`),
 * which reverse-proxied Google OAuth through CLIProxy and remains permanently
 * hidden / blocked.
 */
export const ANTIGRAVITY_CLI_PROVIDER_ID = 'antigravity-cli';
export const SYSTEM_CODEX_PROVIDER_ID = 'codex-cli';
export const CLAUDE_CODE_CLI_PROVIDER_ID = 'claude-code-cli';

/**
 * Unified execution engines supported by `ProductSession` Turn routing.
 */
export const EXECUTOR_KINDS = [
  'claude-sdk',
  'agy-acp',
  'managed-codex',
  'system-codex',
  'claude-code',
] as const;

export type ExecutorKind = (typeof EXECUTOR_KINDS)[number];

/**
 * Per-turn execution target decoupled from `ProductSession` identity.
 */
export interface ExecutionTarget {
  executor: ExecutorKind;
  providerId: string;
  modelId: string;
  reasoningEffort?: string;
  runtimeSource?: RuntimeSource;
}

/**
 * Native thread / conversation cursor owned by one executor within a single
 * `ProductSession`. Enables native prompt-cache resume when switching back to
 * an executor and delta-only handoff for turns executed elsewhere.
 */
export interface NativeThreadCursor {
  nativeSessionId: string;
  lastSyncedTurnSeq: number;
  updatedAt: string;
}

export type NativeThreadMap = Partial<Record<ExecutorKind, NativeThreadCursor>>;

/**
 * Subset of legacy `SessionMetadata` fields projected to/from `ExecutionTarget`
 * and `NativeThreadMap`.
 */
export interface LegacySessionTargetFields {
  runtime?: RuntimeType | string | null;
  runtimeSource?: RuntimeSource | string | null;
  providerId?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  runtimeSessionId?: string | null;
  sdkSessionId?: string | null;
  lastActiveAt?: string | null;
  turnSeq?: number | null;
  stats?: { messageCount?: number | null } | null;
}

export interface LegacySessionTargetProjection {
  runtime: RuntimeType;
  runtimeSource?: RuntimeSource;
  providerId?: string;
  model?: string;
  reasoningEffort?: string;
  runtimeSessionId?: string;
  sdkSessionId?: string;
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isRuntimeSource(value: unknown): value is RuntimeSource {
  return value === 'integrated' || value === 'system-cli' || value === 'managed-provider';
}

export function isExecutorKind(value: unknown): value is ExecutorKind {
  return typeof value === 'string' && (EXECUTOR_KINDS as readonly string[]).includes(value);
}

/**
 * Canonical default `providerId` for an executor when no explicit provider is set.
 */
export function defaultProviderIdForExecutor(executor: ExecutorKind): string {
  switch (executor) {
    case 'claude-sdk':
      return SUBSCRIPTION_PROVIDER_ID;
    case 'agy-acp':
      return ANTIGRAVITY_CLI_PROVIDER_ID;
    case 'managed-codex':
      return CODEX_SUBSCRIPTION_PROVIDER_ID;
    case 'system-codex':
      return SYSTEM_CODEX_PROVIDER_ID;
    case 'claude-code':
      return CLAUDE_CODE_CLI_PROVIDER_ID;
  }
}

/**
 * Canonical `runtimeSource` carried by each executor kind.
 */
export function runtimeSourceForExecutor(executor: ExecutorKind): RuntimeSource | undefined {
  switch (executor) {
    case 'claude-sdk':
      return undefined;
    case 'managed-codex':
      return 'managed-provider';
    case 'agy-acp':
    case 'system-codex':
    case 'claude-code':
      return 'system-cli';
  }
}

/**
 * Resolve the unified `ExecutorKind` from legacy `SessionMetadata` runtime fields.
 */
export function executorKindFromLegacyRuntime(input: {
  runtime?: RuntimeType | string | null;
  runtimeSource?: RuntimeSource | string | null;
  providerId?: string | null;
}): ExecutorKind {
  const runtime = nonEmpty(input.runtime) ?? 'builtin';
  const source = nonEmpty(input.runtimeSource);
  const providerId = nonEmpty(input.providerId);

  if (runtime === 'antigravity') return 'agy-acp';
  if (runtime === 'claude-code') return 'claude-code';
  if (runtime === 'codex') {
    if (source === 'managed-provider' || providerId === CODEX_SUBSCRIPTION_PROVIDER_ID) {
      return 'managed-codex';
    }
    return 'system-codex';
  }

  // Builtin carrier: Managed Codex and Official Antigravity CLI providers route
  // to their dedicated executors even when legacy `runtime` is `'builtin'`.
  if (providerId === CODEX_SUBSCRIPTION_PROVIDER_ID) {
    return 'managed-codex';
  }
  if (providerId === ANTIGRAVITY_CLI_PROVIDER_ID) {
    return 'agy-acp';
  }
  return 'claude-sdk';
}

/**
 * Project a unified `ExecutorKind` back onto legacy `runtime` + `runtimeSource`.
 */
export function legacyRuntimeForExecutor(executor: ExecutorKind): {
  runtime: RuntimeType;
  runtimeSource?: RuntimeSource;
} {
  switch (executor) {
    case 'claude-sdk':
      return { runtime: 'builtin' };
    case 'agy-acp':
      return { runtime: 'antigravity', runtimeSource: 'system-cli' };
    case 'managed-codex':
      return { runtime: 'codex', runtimeSource: 'managed-provider' };
    case 'system-codex':
      return { runtime: 'codex', runtimeSource: 'system-cli' };
    case 'claude-code':
      return { runtime: 'claude-code', runtimeSource: 'system-cli' };
  }
}

/**
 * Lossless projection from legacy `SessionMetadata` fields into `ExecutionTarget`.
 */
export function executionTargetFromLegacyMetadata(
  meta: LegacySessionTargetFields,
): ExecutionTarget {
  const executor = executorKindFromLegacyRuntime(meta);
  const explicitProviderId = nonEmpty(meta.providerId);
  const providerId = executor === 'claude-sdk'
    ? (explicitProviderId ?? SUBSCRIPTION_PROVIDER_ID)
    : defaultProviderIdForExecutor(executor);
  const modelId = nonEmpty(meta.model) ?? '';
  const reasoningEffort = nonEmpty(meta.reasoningEffort);
  const runtimeSource = runtimeSourceForExecutor(executor);

  return {
    executor,
    providerId,
    modelId,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(runtimeSource ? { runtimeSource } : {}),
  };
}

/**
 * Extract any persisted legacy native thread ID (`sdkSessionId` / `runtimeSessionId`)
 * into a `NativeThreadMap` for zero-migration compatibility with existing sessions.
 */
export function nativeThreadMapFromLegacyMetadata(
  meta: LegacySessionTargetFields,
  fallbackUpdatedAt = new Date(0).toISOString(),
): NativeThreadMap {
  const executor = executorKindFromLegacyRuntime(meta);
  const nativeSessionId = executor === 'claude-sdk'
    ? nonEmpty(meta.sdkSessionId)
    : nonEmpty(meta.runtimeSessionId);
  if (!nativeSessionId) return {};

  const rawTurnSeq = typeof meta.turnSeq === 'number' && Number.isFinite(meta.turnSeq) && meta.turnSeq >= 0
    ? Math.floor(meta.turnSeq)
    : typeof meta.stats?.messageCount === 'number' && Number.isFinite(meta.stats.messageCount) && meta.stats.messageCount >= 0
      ? Math.floor(meta.stats.messageCount)
      : 0;
  const updatedAt = nonEmpty(meta.lastActiveAt) ?? fallbackUpdatedAt;

  return {
    [executor]: {
      nativeSessionId,
      lastSyncedTurnSeq: rawTurnSeq,
      updatedAt,
    },
  };
}

/**
 * Lossless projection from `ExecutionTarget` (+ optional `NativeThreadMap`) back
 * onto legacy `SessionMetadata` fields so older readers remain 100% compatible.
 */
export function legacyMetadataFromExecutionTarget(
  target: ExecutionTarget,
  nativeThreads?: NativeThreadMap,
): LegacySessionTargetProjection {
  const { runtime, runtimeSource } = legacyRuntimeForExecutor(target.executor);
  const model = nonEmpty(target.modelId);
  const reasoningEffort = nonEmpty(target.reasoningEffort);
  const cursor = nativeThreads?.[target.executor];
  const cursorId = nonEmpty(cursor?.nativeSessionId);

  const projection: LegacySessionTargetProjection = {
    runtime,
    ...(runtimeSource ? { runtimeSource } : {}),
    ...(target.executor === 'claude-sdk' || target.executor === 'managed-codex'
      ? { providerId: nonEmpty(target.providerId) ?? defaultProviderIdForExecutor(target.executor) }
      : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };

  if (cursorId) {
    if (target.executor === 'claude-sdk') {
      projection.sdkSessionId = cursorId;
    } else {
      projection.runtimeSessionId = cursorId;
    }
  }

  return projection;
}

/**
 * Immutably upsert a single executor's native cursor inside `NativeThreadMap`.
 */
export function upsertNativeThreadCursor(
  map: NativeThreadMap | undefined,
  executor: ExecutorKind,
  cursor: NativeThreadCursor,
): NativeThreadMap {
  return {
    ...(map ?? {}),
    [executor]: {
      nativeSessionId: cursor.nativeSessionId,
      lastSyncedTurnSeq: Math.max(0, Math.floor(cursor.lastSyncedTurnSeq)),
      updatedAt: cursor.updatedAt,
    },
  };
}

/**
 * Drop any native cursor whose `lastSyncedTurnSeq` lies past a rewind target so
 * executors cannot resume stale "ghost memory" after conversation rewind.
 */
export function invalidateNativeThreadsAfterTurn(
  map: NativeThreadMap | undefined,
  targetTurnSeq: number,
): NativeThreadMap {
  if (!map) return {};
  const next: NativeThreadMap = {};
  for (const executor of EXECUTOR_KINDS) {
    const cursor = map[executor];
    if (cursor && cursor.lastSyncedTurnSeq <= targetTurnSeq) {
      next[executor] = cursor;
    }
  }
  return next;
}

/**
 * Validate and normalize an untrusted persisted `ExecutionTarget`.
 */
export function parseExecutionTarget(value: unknown): ExecutionTarget | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!isExecutorKind(record.executor)) return undefined;
  if (typeof record.modelId !== 'string') return undefined;

  const providerId = nonEmpty(record.providerId) ?? defaultProviderIdForExecutor(record.executor);
  const modelId = record.modelId.trim();
  const reasoningEffort = nonEmpty(record.reasoningEffort);
  const runtimeSource = isRuntimeSource(record.runtimeSource)
    ? record.runtimeSource
    : runtimeSourceForExecutor(record.executor);

  return {
    executor: record.executor,
    providerId,
    modelId,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(runtimeSource ? { runtimeSource } : {}),
  };
}

/**
 * Validate and normalize an untrusted persisted `NativeThreadMap`.
 */
export function parseNativeThreadMap(value: unknown): NativeThreadMap {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const result: NativeThreadMap = {};
  for (const executor of EXECUTOR_KINDS) {
    const raw = record[executor];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const nativeSessionId = nonEmpty(entry.nativeSessionId);
    const updatedAt = nonEmpty(entry.updatedAt);
    const seq = entry.lastSyncedTurnSeq;
    if (
      !nativeSessionId
      || !updatedAt
      || typeof seq !== 'number'
      || !Number.isFinite(seq)
      || seq < 0
    ) {
      continue;
    }
    result[executor] = {
      nativeSessionId,
      lastSyncedTurnSeq: Math.floor(seq),
      updatedAt,
    };
  }
  return result;
}

export function areExecutionTargetsEqual(
  a: ExecutionTarget | undefined,
  b: ExecutionTarget | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.executor === b.executor
    && a.providerId === b.providerId
    && a.modelId === b.modelId
    && (a.reasoningEffort ?? undefined) === (b.reasoningEffort ?? undefined)
    && (a.runtimeSource ?? undefined) === (b.runtimeSource ?? undefined);
}
