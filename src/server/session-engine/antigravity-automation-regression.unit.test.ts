import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ANTIGRAVITY_FULL_ACCESS,
  getMaxPermissionForRuntime,
  resolveScheduledTurnPermissionMode,
} from '../../shared/types/runtime';
import {
  getAgyAcpPermissionPolicy,
  runtimeToCanonicalPermissionMode,
} from '../../shared/canonicalPermission';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  type ExecutionTarget,
  type ExecutorKind,
} from '../../shared/executionTarget';
import {
  buildAntigravitySpawnArgs,
  FORBIDDEN_ANTIGRAVITY_CLI_FLAGS,
} from '../runtimes/antigravity';
import {
  TurnExecutorRouter,
  type TurnExecutor,
  type TurnExecutorRequest,
} from './turn-executor-router';

describe('Antigravity Cron/Goal automation & subagent fence regression (Phase 3B)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('grants Antigravity Cron/Goal unattended turns full_access via host auto-allow without forbidden CLI flags', () => {
    const maxMode = getMaxPermissionForRuntime('antigravity');
    expect(maxMode).toBe(ANTIGRAVITY_FULL_ACCESS);

    const goalMode = resolveScheduledTurnPermissionMode('goal', undefined, 'plan', 'antigravity');
    expect(goalMode).toBe(ANTIGRAVITY_FULL_ACCESS);

    const cronMode = resolveScheduledTurnPermissionMode('cron', undefined, undefined, 'antigravity');
    expect(cronMode).toBe(ANTIGRAVITY_FULL_ACCESS);

    const canonical = runtimeToCanonicalPermissionMode('antigravity', goalMode);
    expect(canonical).toBe('full_access');

    const acpPolicy = getAgyAcpPermissionPolicy(canonical);
    expect(acpPolicy).toEqual({
      acpMode: 'accept-edits',
      hostAutoAllow: true,
      hostEnforceReadOnly: false,
    });

    const spawnArgs = buildAntigravitySpawnArgs('agy', ['/workspace'], () => true);
    for (const forbidden of FORBIDDEN_ANTIGRAVITY_CLI_FLAGS) {
      expect(spawnArgs).not.toContain(forbidden);
    }
    expect(spawnArgs).toEqual(['agy', 'acp', '--process-per-session', '--add-dir', expect.any(String)]);
  });

  it('protects running agy-acp background subagents across an in-place hot switch to claude-sdk until settled', async () => {
    let agySubagentRunning = true;
    const settledListeners: Array<() => void> = [];
    const disposed: Array<{ kind: ExecutorKind; reason: string }> = [];
    const executedRequests: TurnExecutorRequest[] = [];

    const agyTarget: ExecutionTarget = {
      executor: 'agy-acp',
      providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
      modelId: 'gemini-4-neon',
      reasoningEffort: 'high',
      runtimeSource: 'system-cli',
    };
    const claudeTarget: ExecutionTarget = {
      executor: 'claude-sdk',
      providerId: 'anthropic-sub',
      modelId: 'claude-sonnet-4-6',
      reasoningEffort: 'high',
    };

    const router = new TurnExecutorRouter({
      sessionId: 'goal-session-1',
      initialTarget: agyTarget,
      initialPermissionMode: 'full_access',
      warmStandbyTtlMs: 30_000,
      createExecutor: (kind) => {
        const exec: TurnExecutor = {
          id: `exec-${kind}`,
          kind,
          async executeTurn(req) {
            executedRequests.push(req);
            return {
              assistantText: `${kind} handled turn ${req.turnSeq}`,
              nativeSessionId: `${kind}-native-thread`,
            };
          },
          hasPendingBackgroundWork: kind === 'agy-acp' ? () => agySubagentRunning : () => false,
          onBackgroundWorkSettled: kind === 'agy-acp'
            ? (listener) => {
                settledListeners.push(listener);
              }
            : undefined,
          dispose(reason) {
            disposed.push({ kind, reason });
          },
        };
        return exec;
      },
    });

    // Turn 1 runs on Antigravity (Goal turn spawns background subagent).
    const turn1 = await router.runTurn({
      userText: 'Start overnight goal sweep',
      activeTaskState: {
        goalObjective: 'Finish Phase 3B verification',
        goalStatus: 'running',
        planItems: [
          { content: 'Verify IM hot switch', status: 'in_progress' },
          { content: 'Verify Cron/Goal', status: 'pending' },
        ],
      },
    });
    expect(turn1.target.executor).toBe('agy-acp');
    expect(turn1.turnSeq).toBe(1);

    // Hot-switch in place to Claude SDK while Antigravity background subagent is still running.
    await router.switchActiveTarget(claudeTarget);
    const turn2 = await router.runTurn({
      userText: 'Review intermediate findings on Claude',
      activeTaskState: {
        goalObjective: 'Finish Phase 3B verification',
        goalStatus: 'running',
        planItems: [
          { content: 'Summarize subagent output', status: 'in_progress' },
        ],
      },
    });
    expect(turn2.target.executor).toBe('claude-sdk');
    expect(turn2.turnSeq).toBe(2);
    // Delta handoff carries activeTaskState and turn 1 summary to Claude without losing session context.
    expect(executedRequests[1].effectivePrompt).toContain('Finish Phase 3B verification');
    expect(executedRequests[1].effectivePrompt).toContain('agy-acp handled turn 1');

    // Even after 5x warm-standby TTL elapses, agy-acp MUST NOT be disposed while subagent is pending!
    await vi.advanceTimersByTimeAsync(150_000);
    expect(disposed.some(entry => entry.kind === 'agy-acp')).toBe(false);

    // Subagent finishes and signals settlement; warm-standby TTL now cleanly reclaims agy-acp.
    agySubagentRunning = false;
    for (const notify of settledListeners) notify();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(disposed.some(entry => entry.kind === 'agy-acp')).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(disposed.some(entry => entry.kind === 'agy-acp' && entry.reason === 'warm-standby-ttl-expired')).toBe(true);

    // Switching back to Antigravity resumes its persisted native thread cursor seamlessly!
    await router.switchActiveTarget(agyTarget);
    const turn3 = await router.runTurn({ userText: 'Continue goal on Antigravity' });
    expect(turn3.target.executor).toBe('agy-acp');
    expect(executedRequests[2].resumeNativeSessionId).toBe('agy-acp-native-thread');
    // Only delta since lastSyncedTurnSeq (turn 2) is handed off, not duplicating turn 1.
    expect(executedRequests[2].effectivePrompt).toContain('claude-sdk handled turn 2');
    expect(executedRequests[2].effectivePrompt).not.toContain('agy-acp handled turn 1');

    await router.dispose('test-complete');
  });
});
