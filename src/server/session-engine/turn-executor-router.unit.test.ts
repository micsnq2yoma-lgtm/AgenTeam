import { afterEach, describe, expect, it, vi } from 'vitest';
import { dirname, resolve as resolvePath } from 'node:path';
import type { ExecutionTarget, ExecutorKind } from '../../shared/executionTarget';
import type { CanonicalPermissionMode } from '../../shared/canonicalPermission';
import {
  DEFAULT_WARM_STANDBY_TTL_MS,
  TurnExecutorRouter,
  type RouterMetadataSyncPayload,
  type TurnExecutor,
  type TurnExecutorRequest,
  type TurnExecutorResult,
} from './turn-executor-router';

interface FakeExecutorController {
  executor: TurnExecutor;
  requests: TurnExecutorRequest[];
  appliedPermissions: CanonicalPermissionMode[];
  disposedReasons: string[];
  setPendingBackgroundWork: (pending: boolean) => void;
  settleBackgroundWork: () => void;
}

function createFakeExecutor(
  kind: ExecutorKind,
  instanceNumber: number,
  nativeSessionId: string,
): FakeExecutorController {
  const requests: TurnExecutorRequest[] = [];
  const appliedPermissions: CanonicalPermissionMode[] = [];
  const disposedReasons: string[] = [];
  let pendingBg = false;
  const settledListeners = new Set<() => void>();

  const executor: TurnExecutor = {
    id: `${kind}#${instanceNumber}`,
    kind,
    async executeTurn(request: TurnExecutorRequest): Promise<TurnExecutorResult> {
      requests.push(request);
      return {
        assistantText: `Reply from ${kind} for turn ${request.turnSeq}`,
        nativeSessionId,
        modelId: request.target.modelId,
      };
    },
    applyPermissionMode(mode: CanonicalPermissionMode) {
      appliedPermissions.push(mode);
    },
    hasPendingBackgroundWork() {
      return pendingBg;
    },
    onBackgroundWorkSettled(listener: () => void) {
      settledListeners.add(listener);
      return () => {
        settledListeners.delete(listener);
      };
    },
    dispose(reason: string) {
      disposedReasons.push(reason);
    },
  };

  return {
    executor,
    requests,
    appliedPermissions,
    disposedReasons,
    setPendingBackgroundWork(pending: boolean) {
      pendingBg = pending;
    },
    settleBackgroundWork() {
      pendingBg = false;
      for (const listener of Array.from(settledListeners)) {
        settledListeners.delete(listener);
        listener();
      }
    },
  };
}

const CLAUDE_TARGET: ExecutionTarget = {
  executor: 'claude-sdk',
  providerId: 'anthropic',
  modelId: 'claude-sonnet-4-6',
};

const AGY_TARGET: ExecutionTarget = {
  executor: 'agy-acp',
  providerId: 'antigravity-cli',
  modelId: 'gemini-2.5-pro',
  runtimeSource: 'system-cli',
};

describe('TurnExecutorRouter', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs end-to-end claude-sdk -> agy-acp -> claude-sdk with context pack, delta resume, and clean UI transcript', async () => {
    const controllers = new Map<string, FakeExecutorController>();
    let seq = 0;
    const syncPayloads: RouterMetadataSyncPayload[] = [];

    const router = new TurnExecutorRouter({
      sessionId: 'sess-e2e-1',
      initialTarget: CLAUDE_TARGET,
      createExecutor: (kind) => {
        seq += 1;
        const ctrl = createFakeExecutor(kind, seq, `${kind}-native-${seq}`);
        controllers.set(ctrl.executor.id, ctrl);
        return ctrl.executor;
      },
      onMetadataSync: (payload) => {
        syncPayloads.push(payload);
      },
    });

    const attPath = '/tmp/e2e-attachments/diagram.png';

    // Turn 1: claude-sdk initial turn with attachment
    const t1 = await router.runTurn({
      userText: 'Analyze the architecture diagram',
      attachments: [{ name: 'diagram.png', mimeType: 'image/png', localPath: attPath }],
    });
    expect(t1.turnSeq).toBe(1);
    expect(t1.reusedFromPool).toBe(false);
    expect(t1.projection.mode).toBe('initial-context-pack');
    expect(t1.projection.injectedPrefix).toBeUndefined();

    // Turn 2: claude-sdk same-engine native continuation (zero injection)
    const t2 = await router.runTurn({ userText: 'List the main bottlenecks' });
    expect(t2.turnSeq).toBe(2);
    expect(t2.reusedFromPool).toBe(true);
    expect(t2.projection.mode).toBe('same-engine-native');
    expect(t2.projection.injectedPrefix).toBeUndefined();
    expect(t2.projection.resumeNativeSessionId).toBe('claude-sdk-native-1');

    // Turn 3: mid-session switch to agy-acp -> initial-context-pack + --add-dir
    const t3 = await router.runTurn({
      target: AGY_TARGET,
      userText: 'Now refactor the router in TypeScript',
    });
    expect(t3.turnSeq).toBe(3);
    expect(t3.reusedFromPool).toBe(false);
    expect(t3.projection.mode).toBe('initial-context-pack');
    expect(t3.projection.injectedPrefix).toContain('<cross-runtime-context-pack');
    expect(t3.projection.injectedPrefix).toContain('Analyze the architecture diagram');
    expect(t3.projection.injectedPrefix).toContain(
      `[Attachment: diagram.png | mime=image/png | localPath=${attPath}]`,
    );
    expect(t3.projection.attachmentDirectories).toEqual([resolvePath(dirname(attPath))]);

    const agyCtrl = controllers.get(t3.executorId)!;
    expect(agyCtrl.requests[0].rawUserText).toBe('Now refactor the router in TypeScript');
    expect(agyCtrl.requests[0].effectivePrompt).toContain('<cross-runtime-context-pack');
    expect(agyCtrl.requests[0].effectivePrompt).toContain('Now refactor the router in TypeScript');

    // Turn 4: agy-acp same-engine continuation (zero injection)
    const t4 = await router.runTurn({ userText: 'Add unit tests for it' });
    expect(t4.turnSeq).toBe(4);
    expect(t4.reusedFromPool).toBe(true);
    expect(t4.projection.mode).toBe('same-engine-native');
    expect(t4.projection.injectedPrefix).toBeUndefined();
    expect(t4.projection.resumeNativeSessionId).toBe('agy-acp-native-2');

    // Turn 5: roundtrip back to claude-sdk -> warm reuse + delta-resume (only turns 3..4)
    const t5 = await router.runTurn({
      target: CLAUDE_TARGET,
      userText: 'Review the TypeScript changes',
    });
    expect(t5.turnSeq).toBe(5);
    expect(t5.executorId).toBe(t1.executorId);
    expect(t5.reusedFromPool).toBe(true);
    expect(t5.projection.mode).toBe('delta-resume');
    expect(t5.projection.resumeNativeSessionId).toBe('claude-sdk-native-1');
    expect(t5.projection.injectedPrefix).toContain('<cross-runtime-delta');
    expect(t5.projection.injectedPrefix).toContain('Now refactor the router in TypeScript');
    expect(t5.projection.injectedPrefix).toContain('Add unit tests for it');
    expect(t5.projection.injectedPrefix).not.toContain('Analyze the architecture diagram');

    // Transcript must remain completely clean (no cross-runtime XML in userText)
    for (const record of router.getTranscript()) {
      expect(record.userText).not.toContain('<cross-runtime-');
    }

    // Metadata sync includes both new activeTarget/nativeSessions and legacy projection
    const lastSync = syncPayloads[syncPayloads.length - 1];
    expect(lastSync.activeTarget).toEqual(CLAUDE_TARGET);
    expect(lastSync.turnSeq).toBe(5);
    expect(lastSync.nativeSessions['claude-sdk']?.lastSyncedTurnSeq).toBe(5);
    expect(lastSync.nativeSessions['agy-acp']?.lastSyncedTurnSeq).toBe(4);
    expect(lastSync.legacyProjection.sdkSessionId).toBe('claude-sdk-native-1');

    await router.dispose();
  });

  it('invalidates heterogeneous ghost cursors after rewindToTurn', async () => {
    let seq = 0;
    const router = new TurnExecutorRouter({
      sessionId: 'sess-rewind',
      initialTarget: CLAUDE_TARGET,
      createExecutor: (kind) => {
        seq += 1;
        return createFakeExecutor(kind, seq, `${kind}-native-${seq}`).executor;
      },
    });

    await router.runTurn({ userText: 'Turn 1' });
    await router.runTurn({ userText: 'Turn 2' });
    await router.runTurn({ target: AGY_TARGET, userText: 'Turn 3 on agy' });

    expect(router.getNativeSessions()['claude-sdk']?.lastSyncedTurnSeq).toBe(2);
    expect(router.getNativeSessions()['agy-acp']?.lastSyncedTurnSeq).toBe(3);

    const { invalidatedExecutors } = await router.rewindToTurn(2);
    expect(invalidatedExecutors).toEqual(['agy-acp']);
    expect(router.getTurnSeq()).toBe(2);
    expect(router.getTranscript()).toHaveLength(2);
    expect(router.getNativeSessions()['claude-sdk']?.lastSyncedTurnSeq).toBe(2);
    expect(router.getNativeSessions()['agy-acp']).toBeUndefined();

    // Next turn on agy-acp must recompile initial-context-pack (no ghost resume)
    const afterRewind = await router.runTurn({ target: AGY_TARGET, userText: 'New Turn 3' });
    expect(afterRewind.projection.mode).toBe('initial-context-pack');
    expect(afterRewind.projection.resumeNativeSessionId).toBeUndefined();

    await router.dispose();
  });

  it('reuses warm-standby executor within 5 minutes and evicts after 5 minutes TTL', async () => {
    vi.useFakeTimers();
    const controllers: FakeExecutorController[] = [];
    const disposedEvents: Array<{ kind: ExecutorKind; executorId: string; reason: string }> = [];

    const router = new TurnExecutorRouter({
      sessionId: 'sess-ttl',
      initialTarget: CLAUDE_TARGET,
      warmStandbyTtlMs: DEFAULT_WARM_STANDBY_TTL_MS,
      createExecutor: (kind) => {
        const ctrl = createFakeExecutor(kind, controllers.length + 1, `${kind}-s-${controllers.length + 1}`);
        controllers.push(ctrl);
        return ctrl.executor;
      },
      onExecutorDisposed: (info) => disposedEvents.push(info),
    });

    const t1 = await router.runTurn({ userText: 'Start on claude' });
    await router.runTurn({ target: AGY_TARGET, userText: 'Switch to agy' });

    // Advance 4 minutes -> claude-sdk is still warm-standby, not disposed
    await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
    expect(controllers[0].disposedReasons).toEqual([]);

    // Switch back within 5 minutes -> hot reuse, timer cancelled
    const t3 = await router.runTurn({ target: CLAUDE_TARGET, userText: 'Back to claude' });
    expect(t3.executorId).toBe(t1.executorId);
    expect(t3.reusedFromPool).toBe(true);

    // Now agy-acp is in warm-standby; advance full 5 minutes -> agy-acp evicted
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_STANDBY_TTL_MS);
    expect(controllers[1].disposedReasons).toEqual(['warm-standby-ttl-expired']);
    expect(disposedEvents).toEqual([
      { kind: 'agy-acp', executorId: controllers[1].executor.id, reason: 'warm-standby-ttl-expired' },
    ]);
    expect(router.getPoolSnapshot().map((e) => e.kind)).toEqual(['claude-sdk']);

    await router.dispose('session-closed');
    expect(controllers[0].disposedReasons).toEqual(['session-closed']);
  });

  it('defers warm-standby eviction while background subagents are still pending', async () => {
    vi.useFakeTimers();
    const controllers: FakeExecutorController[] = [];

    const router = new TurnExecutorRouter({
      sessionId: 'sess-fence',
      initialTarget: CLAUDE_TARGET,
      warmStandbyTtlMs: DEFAULT_WARM_STANDBY_TTL_MS,
      createExecutor: (kind) => {
        const ctrl = createFakeExecutor(kind, controllers.length + 1, `${kind}-s-${controllers.length + 1}`);
        controllers.push(ctrl);
        return ctrl.executor;
      },
    });

    await router.runTurn({ userText: 'Launch background subagent' });
    controllers[0].setPendingBackgroundWork(true);

    await router.runTurn({ target: AGY_TARGET, userText: 'Work on agy while subagent runs' });

    const claudeEntry = router.getPoolSnapshot().find((e) => e.kind === 'claude-sdk');
    expect(claudeEntry?.state).toBe('warm-standby');
    expect(claudeEntry?.waitingForBackgroundWork).toBe(true);
    expect(claudeEntry?.hasStandbyTimer).toBe(false);

    // Even after 10 minutes, background work fence prevents premature eviction
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(controllers[0].disposedReasons).toEqual([]);

    // Subagent finishes -> 5-minute TTL countdown starts now
    controllers[0].settleBackgroundWork();
    const afterSettle = router.getPoolSnapshot().find((e) => e.kind === 'claude-sdk');
    expect(afterSettle?.waitingForBackgroundWork).toBe(false);
    expect(afterSettle?.hasStandbyTimer).toBe(true);

    await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
    expect(controllers[0].disposedReasons).toEqual([]);

    await vi.advanceTimersByTimeAsync(1 * 60 * 1000);
    expect(controllers[0].disposedReasons).toEqual(['warm-standby-ttl-expired']);

    await router.dispose();
  });

  it('elevating permissionMode to full_access notifies active executor and releases pending permission prompts only', async () => {
    const controllers: FakeExecutorController[] = [];
    const router = new TurnExecutorRouter({
      sessionId: 'sess-perm',
      initialTarget: AGY_TARGET,
      initialPermissionMode: 'ask',
      createExecutor: (kind) => {
        const ctrl = createFakeExecutor(kind, controllers.length + 1, `${kind}-s-1`);
        controllers.push(ctrl);
        return ctrl.executor;
      },
    });

    await router.runTurn({ userText: 'Do something requiring permission' });

    const allowPerm = vi.fn().mockResolvedValue(true);
    const askHandler = vi.fn().mockResolvedValue(true);
    router.interactiveRegistry.register({
      requestId: 'perm-1',
      kind: 'permission',
      executorId: controllers[0].executor.id,
      executorKind: 'agy-acp',
      allowForFullAccess: allowPerm,
    });
    router.interactiveRegistry.register({
      requestId: 'ask-1',
      kind: 'ask_user',
      executorId: controllers[0].executor.id,
      executorKind: 'agy-acp',
      respondAskUserQuestion: askHandler,
    });

    const { releasedRequestIds } = await router.setPermissionMode('full_access');
    expect(releasedRequestIds).toEqual(['perm-1']);
    expect(allowPerm).toHaveBeenCalledTimes(1);
    expect(askHandler).not.toHaveBeenCalled();
    expect(controllers[0].appliedPermissions).toEqual(['full_access']);
    expect(router.interactiveRegistry.has('ask-1')).toBe(true);

    await router.dispose();
  });
});
