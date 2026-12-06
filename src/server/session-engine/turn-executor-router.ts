import {
  legacyMetadataFromExecutionTarget,
  type ExecutionTarget,
  type ExecutorKind,
  type NativeThreadMap,
} from '../../shared/executionTarget';
import type { CanonicalPermissionMode } from '../../shared/canonicalPermission';
import {
  DeltaHandoffProjector,
  invalidateNativeCursorsAfterRewind,
  mergeNativeThreadCursor,
  type ActiveTaskState,
  type ContextProjectionResult,
  type DeltaHandoffProjectorOptions,
  type TranscriptAttachmentRef,
  type TranscriptToolSummary,
  type TranscriptTurnRecord,
} from './context-bridge';
import { InteractiveRequestRegistry } from './interactive-registry';

export const DEFAULT_WARM_STANDBY_TTL_MS = 5 * 60 * 1000;

export interface TurnExecutorRequest {
  sessionId: string;
  turnSeq: number;
  target: ExecutionTarget;
  /** Original user message as shown in UI (never contains cross-runtime prefix). */
  rawUserText: string;
  /** Prompt delivered to the underlying executor (may include injectedPrefix). */
  effectivePrompt: string;
  injectedPrefix?: string;
  resumeNativeSessionId?: string;
  attachmentDirectories: string[];
  attachments?: TranscriptAttachmentRef[];
  permissionMode: CanonicalPermissionMode;
  interactiveRegistry: InteractiveRequestRegistry;
}

export interface TurnExecutorResult {
  assistantText: string;
  toolSummaries?: TranscriptToolSummary[];
  nativeSessionId?: string;
  modelId?: string;
  timestamp?: string;
}

export interface TurnExecutor {
  readonly id: string;
  readonly kind: ExecutorKind;
  executeTurn(request: TurnExecutorRequest): Promise<TurnExecutorResult>;
  applyPermissionMode?(mode: CanonicalPermissionMode): Promise<void> | void;
  stopTurn?(): Promise<boolean> | boolean;
  /**
   * Subagent fence: returns true while this executor still has active background
   * subagents/tasks that must finish before warm-standby TTL countdown starts.
   */
  hasPendingBackgroundWork?(): boolean;
  /**
   * Registers a callback invoked once pending background work settles.
   * May return an unsubscribe function.
   */
  onBackgroundWorkSettled?(listener: () => void): (() => void) | void;
  dispose(reason: string): Promise<void> | void;
}

export type TurnExecutorFactory = (
  kind: ExecutorKind,
  context: {
    sessionId: string;
    target: ExecutionTarget;
    permissionMode: CanonicalPermissionMode;
    interactiveRegistry: InteractiveRequestRegistry;
  },
) => Promise<TurnExecutor> | TurnExecutor;

export interface RouterMetadataSyncPayload {
  sessionId: string;
  activeTarget: ExecutionTarget;
  nativeSessions: NativeThreadMap;
  turnSeq: number;
  legacyProjection: ReturnType<typeof legacyMetadataFromExecutionTarget>;
}

export interface TurnExecutorRouterOptions {
  sessionId: string;
  initialTarget: ExecutionTarget;
  initialNativeSessions?: NativeThreadMap;
  initialTurnSeq?: number;
  initialTranscript?: TranscriptTurnRecord[];
  initialPermissionMode?: CanonicalPermissionMode;
  warmStandbyTtlMs?: number;
  projectorOptions?: DeltaHandoffProjectorOptions;
  interactiveRegistry?: InteractiveRequestRegistry;
  createExecutor: TurnExecutorFactory;
  onMetadataSync?: (payload: RouterMetadataSyncPayload) => Promise<void> | void;
  onExecutorDisposed?: (info: { kind: ExecutorKind; executorId: string; reason: string }) => void;
}

export interface RunTurnInput {
  userText: string;
  target?: ExecutionTarget;
  attachments?: TranscriptAttachmentRef[];
  activeTaskState?: ActiveTaskState;
}

export interface RunTurnOutput {
  turnSeq: number;
  target: ExecutionTarget;
  projection: ContextProjectionResult;
  result: TurnExecutorResult;
  nativeSessions: NativeThreadMap;
  executorId: string;
  reusedFromPool: boolean;
}

interface PoolEntry {
  kind: ExecutorKind;
  executor: TurnExecutor;
  state: 'active' | 'warm-standby';
  standbyTimer?: ReturnType<typeof setTimeout>;
  unsubscribeSettled?: () => void;
  waitingForBackgroundWork: boolean;
}

export interface PoolEntrySnapshot {
  kind: ExecutorKind;
  executorId: string;
  state: 'active' | 'warm-standby';
  waitingForBackgroundWork: boolean;
  hasStandbyTimer: boolean;
}

function targetsEqual(a: ExecutionTarget, b: ExecutionTarget): boolean {
  return (
    a.executor === b.executor
    && a.providerId === b.providerId
    && a.modelId === b.modelId
    && a.reasoningEffort === b.reasoningEffort
    && a.runtimeSource === b.runtimeSource
  );
}

/**
 * Core per-session turn router supporting seamless mid-session switching across
 * heterogeneous executors (`claude-sdk` <-> `agy-acp` <-> `codex-cli` <-> `gemini-cli`).
 *
 * Key responsibilities:
 * - Decouples session identity from any single runtime process.
 * - Maintains an isolated pool per `ExecutorKind` with a 5-minute warm-standby TTL
 *   and a background subagent fence that defers eviction until subagents finish.
 * - Bridges context via `DeltaHandoffProjector` without polluting UI user messages.
 * - Routes interactive prompts through a unified `InteractiveRequestRegistry`.
 */
export class TurnExecutorRouter {
  readonly sessionId: string;
  readonly interactiveRegistry: InteractiveRequestRegistry;

  private readonly warmStandbyTtlMs: number;
  private readonly projector: DeltaHandoffProjector;
  private readonly createExecutor: TurnExecutorFactory;
  private readonly onMetadataSync?: (payload: RouterMetadataSyncPayload) => Promise<void> | void;
  private readonly onExecutorDisposed?: (info: {
    kind: ExecutorKind;
    executorId: string;
    reason: string;
  }) => void;

  private activeTarget: ExecutionTarget;
  private nativeSessions: NativeThreadMap;
  private turnSeq: number;
  private transcript: TranscriptTurnRecord[];
  private permissionMode: CanonicalPermissionMode;
  private readonly pool = new Map<ExecutorKind, PoolEntry>();
  private disposed = false;

  constructor(options: TurnExecutorRouterOptions) {
    this.sessionId = options.sessionId;
    this.activeTarget = { ...options.initialTarget };
    this.nativeSessions = { ...(options.initialNativeSessions ?? {}) };
    this.turnSeq = options.initialTurnSeq ?? 0;
    this.transcript = [...(options.initialTranscript ?? [])];
    this.permissionMode = options.initialPermissionMode ?? 'auto';
    this.warmStandbyTtlMs = options.warmStandbyTtlMs ?? DEFAULT_WARM_STANDBY_TTL_MS;
    this.projector = new DeltaHandoffProjector(options.projectorOptions);
    this.interactiveRegistry = options.interactiveRegistry ?? new InteractiveRequestRegistry();
    this.createExecutor = options.createExecutor;
    this.onMetadataSync = options.onMetadataSync;
    this.onExecutorDisposed = options.onExecutorDisposed;
  }

  getActiveTarget(): ExecutionTarget {
    return { ...this.activeTarget };
  }

  getNativeSessions(): NativeThreadMap {
    return { ...this.nativeSessions };
  }

  getTurnSeq(): number {
    return this.turnSeq;
  }

  getTranscript(): readonly TranscriptTurnRecord[] {
    return this.transcript;
  }

  getPermissionMode(): CanonicalPermissionMode {
    return this.permissionMode;
  }

  getPoolSnapshot(): PoolEntrySnapshot[] {
    return Array.from(this.pool.values()).map((entry) => ({
      kind: entry.kind,
      executorId: entry.executor.id,
      state: entry.state,
      waitingForBackgroundWork: entry.waitingForBackgroundWork,
      hasStandbyTimer: Boolean(entry.standbyTimer),
    }));
  }

  /**
   * Switches the active ExecutionTarget in place without recreating the session
   * or restarting the sidecar. If the executor kind changes, the previous active
   * executor transitions to warm-standby (respecting its background work fence).
   */
  async switchActiveTarget(nextTarget: ExecutionTarget): Promise<void> {
    this.assertNotDisposed();
    const prevKind = this.activeTarget.executor;
    const changed = !targetsEqual(this.activeTarget, nextTarget);
    this.activeTarget = { ...nextTarget };

    if (prevKind !== nextTarget.executor) {
      const prevEntry = this.pool.get(prevKind);
      if (prevEntry && prevEntry.state === 'active') {
        this.transitionToWarmStandby(prevEntry);
      }
      const nextEntry = this.pool.get(nextTarget.executor);
      if (nextEntry) {
        this.activatePoolEntry(nextEntry);
      }
    }

    if (changed) {
      await this.syncMetadata();
    }
  }

  /**
   * Updates the session permission mode, notifies the active executor, and
   * automatically releases pending `permission` prompts when elevated to `full_access`.
   */
  async setPermissionMode(mode: CanonicalPermissionMode): Promise<{ releasedRequestIds: string[] }> {
    this.assertNotDisposed();
    this.permissionMode = mode;

    const activeEntry = this.pool.get(this.activeTarget.executor);
    if (activeEntry?.executor.applyPermissionMode) {
      await activeEntry.executor.applyPermissionMode(mode);
    }

    let releasedRequestIds: string[] = [];
    if (mode === 'full_access') {
      releasedRequestIds = await this.interactiveRegistry.releasePendingForFullAccess();
    }
    return { releasedRequestIds };
  }

  async runTurn(input: RunTurnInput): Promise<RunTurnOutput> {
    this.assertNotDisposed();
    if (input.target && !targetsEqual(this.activeTarget, input.target)) {
      await this.switchActiveTarget(input.target);
    }

    const target = { ...this.activeTarget };
    const nextTurnSeq = this.turnSeq + 1;

    const projection = this.projector.project({
      targetExecutor: target.executor,
      currentTurnSeq: this.turnSeq,
      nativeSessions: this.nativeSessions,
      turns: this.transcript,
      activeTaskState: input.activeTaskState,
    });

    const effectivePrompt = projection.injectedPrefix
      ? `${projection.injectedPrefix}\n\n${input.userText}`
      : input.userText;

    const { entry, reused } = await this.acquireExecutor(target);
    const result = await entry.executor.executeTurn({
      sessionId: this.sessionId,
      turnSeq: nextTurnSeq,
      target,
      rawUserText: input.userText,
      effectivePrompt,
      injectedPrefix: projection.injectedPrefix,
      resumeNativeSessionId: projection.resumeNativeSessionId,
      attachmentDirectories: projection.attachmentDirectories,
      attachments: input.attachments,
      permissionMode: this.permissionMode,
      interactiveRegistry: this.interactiveRegistry,
    });

    this.turnSeq = nextTurnSeq;
    const timestamp = result.timestamp ?? new Date().toISOString();
    this.transcript.push({
      turnSeq: nextTurnSeq,
      userText: input.userText,
      assistantText: result.assistantText,
      toolSummaries: result.toolSummaries,
      attachments: input.attachments,
      executor: target.executor,
      modelId: result.modelId ?? target.modelId,
      timestamp,
    });

    const nativeSessionId = result.nativeSessionId ?? projection.resumeNativeSessionId;
    if (nativeSessionId) {
      this.nativeSessions = mergeNativeThreadCursor(
        this.nativeSessions,
        target.executor,
        nativeSessionId,
        nextTurnSeq,
        timestamp,
      );
    }

    await this.syncMetadata();

    return {
      turnSeq: nextTurnSeq,
      target,
      projection,
      result,
      nativeSessions: this.getNativeSessions(),
      executorId: entry.executor.id,
      reusedFromPool: reused,
    };
  }

  /**
   * Rewinds the unified session transcript to `rewindTurnSeq` and invalidates
   * any heterogeneous native cursors whose `lastSyncedTurnSeq > rewindTurnSeq`
   * to prevent ghost memory from surviving a rewind.
   */
  async rewindToTurn(rewindTurnSeq: number): Promise<{ invalidatedExecutors: ExecutorKind[] }> {
    this.assertNotDisposed();
    const clampedSeq = Math.max(0, Math.floor(rewindTurnSeq));
    this.transcript = this.transcript.filter((turn) => turn.turnSeq <= clampedSeq);
    this.turnSeq = Math.min(this.turnSeq, clampedSeq);

    const prevKeys = Object.keys(this.nativeSessions) as ExecutorKind[];
    this.nativeSessions = invalidateNativeCursorsAfterRewind(this.nativeSessions, clampedSeq);
    const invalidatedExecutors = prevKeys.filter((kind) => !this.nativeSessions[kind]);

    await this.syncMetadata();
    return { invalidatedExecutors };
  }

  async stopActiveTurn(): Promise<boolean> {
    const activeEntry = this.pool.get(this.activeTarget.executor);
    if (!activeEntry?.executor.stopTurn) return false;
    return Boolean(await activeEntry.executor.stopTurn());
  }

  async dispose(reason = 'session-closed'): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    const entries = Array.from(this.pool.values());
    this.pool.clear();

    for (const entry of entries) {
      this.clearStandbyHandles(entry);
    }

    await this.interactiveRegistry.cancelAll(reason);

    await Promise.allSettled(
      entries.map(async (entry) => {
        try {
          await entry.executor.dispose(reason);
        } finally {
          this.onExecutorDisposed?.({
            kind: entry.kind,
            executorId: entry.executor.id,
            reason,
          });
        }
      }),
    );
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error(`TurnExecutorRouter for session ${this.sessionId} has been disposed`);
    }
  }

  private async acquireExecutor(
    target: ExecutionTarget,
  ): Promise<{ entry: PoolEntry; reused: boolean }> {
    // Demote any other currently active executor to warm-standby.
    for (const other of this.pool.values()) {
      if (other.kind !== target.executor && other.state === 'active') {
        this.transitionToWarmStandby(other);
      }
    }

    const existing = this.pool.get(target.executor);
    if (existing) {
      this.activatePoolEntry(existing);
      if (existing.executor.applyPermissionMode) {
        await existing.executor.applyPermissionMode(this.permissionMode);
      }
      return { entry: existing, reused: true };
    }

    const executor = await this.createExecutor(target.executor, {
      sessionId: this.sessionId,
      target,
      permissionMode: this.permissionMode,
      interactiveRegistry: this.interactiveRegistry,
    });

    const entry: PoolEntry = {
      kind: target.executor,
      executor,
      state: 'active',
      waitingForBackgroundWork: false,
    };
    this.pool.set(target.executor, entry);
    return { entry, reused: false };
  }

  private activatePoolEntry(entry: PoolEntry): void {
    this.clearStandbyHandles(entry);
    entry.state = 'active';
    entry.waitingForBackgroundWork = false;
  }

  private transitionToWarmStandby(entry: PoolEntry): void {
    this.clearStandbyHandles(entry);
    entry.state = 'warm-standby';

    const hasPendingBg = Boolean(entry.executor.hasPendingBackgroundWork?.());
    if (hasPendingBg && entry.executor.onBackgroundWorkSettled) {
      entry.waitingForBackgroundWork = true;
      const unsub = entry.executor.onBackgroundWorkSettled(() => {
        entry.unsubscribeSettled = undefined;
        entry.waitingForBackgroundWork = false;
        if (this.disposed || entry.state !== 'warm-standby') return;
        if (entry.executor.hasPendingBackgroundWork?.()) {
          // Still has pending background work; re-arm fence.
          this.transitionToWarmStandby(entry);
          return;
        }
        this.armStandbyTimer(entry);
      });
      if (typeof unsub === 'function') {
        entry.unsubscribeSettled = unsub;
      }
      return;
    }

    entry.waitingForBackgroundWork = false;
    this.armStandbyTimer(entry);
  }

  private armStandbyTimer(entry: PoolEntry): void {
    if (entry.standbyTimer) {
      clearTimeout(entry.standbyTimer);
      entry.standbyTimer = undefined;
    }
    const timer = setTimeout(() => {
      entry.standbyTimer = undefined;
      if (this.disposed || entry.state !== 'warm-standby') return;
      if (entry.executor.hasPendingBackgroundWork?.()) {
        this.transitionToWarmStandby(entry);
        return;
      }
      void this.evictPoolEntry(entry, 'warm-standby-ttl-expired');
    }, this.warmStandbyTtlMs);
    timer.unref?.();
    entry.standbyTimer = timer;
  }

  private clearStandbyHandles(entry: PoolEntry): void {
    if (entry.standbyTimer) {
      clearTimeout(entry.standbyTimer);
      entry.standbyTimer = undefined;
    }
    if (entry.unsubscribeSettled) {
      try {
        entry.unsubscribeSettled();
      } catch {
        // ignore
      }
      entry.unsubscribeSettled = undefined;
    }
  }

  private async evictPoolEntry(entry: PoolEntry, reason: string): Promise<void> {
    const current = this.pool.get(entry.kind);
    if (current !== entry) return;
    this.pool.delete(entry.kind);
    this.clearStandbyHandles(entry);
    await this.interactiveRegistry.cancelAll(reason, { executorId: entry.executor.id });
    try {
      await entry.executor.dispose(reason);
    } finally {
      this.onExecutorDisposed?.({
        kind: entry.kind,
        executorId: entry.executor.id,
        reason,
      });
    }
  }

  private async syncMetadata(): Promise<void> {
    if (!this.onMetadataSync) return;
    await this.onMetadataSync({
      sessionId: this.sessionId,
      activeTarget: this.getActiveTarget(),
      nativeSessions: this.getNativeSessions(),
      turnSeq: this.turnSeq,
      legacyProjection: legacyMetadataFromExecutionTarget(this.activeTarget, this.nativeSessions),
    });
  }
}
