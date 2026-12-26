import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  evaluateAndPlanRecoveryNudge,
  readRecoveryNudgeRecord,
  type TargetInFlightSafetySnapshot,
} from './recovery-nudge';

const IDLE_SAFE: TargetInFlightSafetySnapshot = {
  sessionIdle: true,
  hasActiveTurn: false,
  hasActiveExternalProcess: false,
  hasRunningSubtasks: false,
};

describe('ISS-045 Wave 1 bounded idempotent recovery nudge', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agenteam-recovery-nudge-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('nudges at most once on watchdog_timeout with same idempotencyKey and stops on 2nd failure', async () => {
    const first = await evaluateAndPlanRecoveryNudge({
      idempotencyKey: 'req-watchdog-1',
      originalMessageId: 'msg-1',
      reasonCode: 'watchdog_timeout',
      matterId: 'matter-42',
      dataDir: tempDir,
      inspectTargetSafety: () => IDLE_SAFE,
    });

    expect(first.action).toBe('nudge_once');
    expect(first.recoveryCount).toBe(1);
    expect(first.keepMatterOpen).toBe(true);
    if (first.action === 'nudge_once') {
      expect(first.idempotencyKey).toBe('req-watchdog-1');
      expect(first.prompt).toContain('严禁重复执行已生效的合并或发版动作');
      expect(first.prompt).toContain('matter-42');
    }

    // Persisted record survives restart and blocks any second recovery nudge.
    const persisted = readRecoveryNudgeRecord('req-watchdog-1', tempDir);
    expect(persisted?.recoveryCount).toBe(1);

    const second = await evaluateAndPlanRecoveryNudge({
      idempotencyKey: 'req-watchdog-1',
      originalMessageId: 'msg-1',
      reasonCode: 'watchdog_timeout',
      matterId: 'matter-42',
      dataDir: tempDir,
      inspectTargetSafety: () => IDLE_SAFE,
    });
    expect(second.action).toBe('notify_caller_stalled');
    expect(second.keepMatterOpen).toBe(true);
    if (second.action === 'notify_caller_stalled') {
      expect(second.stalledCode).toBe('recovery_budget_exhausted');
    }
  });

  it('allows single recovery nudge for empty-reply needs_check when target is idle', async () => {
    const result = await evaluateAndPlanRecoveryNudge({
      idempotencyKey: 'req-empty-1',
      originalMessageId: 'msg-empty-1',
      reasonCode: 'needs_check',
      dataDir: tempDir,
      inspectTargetSafety: () => IDLE_SAFE,
    });
    expect(result.action).toBe('nudge_once');
    expect(result.recoveryCount).toBe(1);
    expect(result.keepMatterOpen).toBe(true);
  });

  it('refuses recovery nudge when target still has in-flight work (fail-closed)', async () => {
    const busy = await evaluateAndPlanRecoveryNudge({
      idempotencyKey: 'req-busy-1',
      originalMessageId: 'msg-busy-1',
      reasonCode: 'watchdog_timeout',
      dataDir: tempDir,
      inspectTargetSafety: () => ({
        sessionIdle: false,
        hasActiveTurn: false,
        hasActiveExternalProcess: true,
        hasRunningSubtasks: false,
      }),
    });
    expect(busy.action).toBe('notify_caller_stalled');
    expect(busy.keepMatterOpen).toBe(true);
    if (busy.action === 'notify_caller_stalled') {
      expect(busy.stalledCode).toBe('unsafe_in_flight_work');
    }
    expect(readRecoveryNudgeRecord('req-busy-1', tempDir)).toBeNull();
  });

  it('never nudges on explicit user/external abort or non-retryable errors', async () => {
    for (const reasonCode of ['session_aborted', 'user_cancelled', 'execution_stopped', 'quota_exhausted', 'safety_filter']) {
      const result = await evaluateAndPlanRecoveryNudge({
        idempotencyKey: `req-${reasonCode}`,
        originalMessageId: `msg-${reasonCode}`,
        reasonCode,
        dataDir: tempDir,
        inspectTargetSafety: () => IDLE_SAFE,
      });
      expect(result.action).toBe('notify_caller_stalled');
      if (result.action === 'notify_caller_stalled') {
        expect(result.stalledCode).toBe('non_retryable');
      }
    }
  });
});
