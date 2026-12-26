// ISS-045 Wave 1: Turn-settlement bounded idempotent recovery nudge.
//
// Rules (strictly fail-closed):
// 1. Only invoked at a turn settlement event (never a periodic polling timer).
// 2. Only eligible for unintentional abnormal termination (e.g. watchdog_timeout,
//    process_crashed, abnormal_termination, runtime_interrupted) or empty-reply
//    `needs_check` without completion proof/waiting condition.
// 3. Never retries explicit user/external aborts (`session_aborted`, `user_cancelled`,
//    `execution_stopped`, `quota_exhausted`, `safety_filter`).
// 4. Persists `recoveryCount` on disk so across restarts at most ONE recovery
//    nudge is ever issued per idempotencyKey (`recoveryCount <= 1`).
// 5. Before nudging, verifies target session has ZERO in-flight work (idle, no
//    active turn, no active external process, no running subtasks).
// 6. Reuses the original `idempotencyKey` and instructs the agent to inspect
//    existing workspace/Git/PR state first and never repeat merges or releases.
// 7. Always keeps any associated Matter open (`keepMatterOpen: true`).

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveAgenteamDataDir } from '../utils/data-root';

export const MAX_RECOVERY_NUDGES = 1;

const RETRYABLE_REASON_CODES: ReadonlySet<string> = new Set([
  'watchdog_timeout',
  'process_crashed',
  'abnormal_termination',
  'runtime_interrupted',
  'needs_check',
  'empty_response_needs_check',
]);

const NON_RETRYABLE_REASON_CODES: ReadonlySet<string> = new Set([
  'session_aborted',
  'user_cancelled',
  'execution_stopped',
  'quota_exhausted',
  'safety_filter',
]);

export interface TargetInFlightSafetySnapshot {
  sessionIdle: boolean;
  hasActiveTurn: boolean;
  hasActiveExternalProcess: boolean;
  hasRunningSubtasks: boolean;
}

export interface RecoveryNudgeRecord {
  idempotencyKey: string;
  originalMessageId: string;
  recoveryCount: number;
  lastReasonCode: string;
  updatedAtMs: number;
}

export interface RecoveryNudgeInput {
  idempotencyKey: string;
  originalMessageId: string;
  reasonCode: string;
  matterId?: string;
  /** Explicit data directory override (required in tests to isolate from real ~/.agenteam). */
  dataDir?: string;
  nowMs?: number;
  inspectTargetSafety: () => TargetInFlightSafetySnapshot | Promise<TargetInFlightSafetySnapshot>;
}

export type RecoveryNudgeDecision =
  | {
      action: 'nudge_once';
      idempotencyKey: string;
      originalMessageId: string;
      recoveryCount: number;
      reasonCode: string;
      prompt: string;
      keepMatterOpen: true;
    }
  | {
      action: 'notify_caller_stalled';
      idempotencyKey: string;
      originalMessageId: string;
      recoveryCount: number;
      reasonCode: string;
      stalledCode: 'non_retryable' | 'unsafe_in_flight_work' | 'recovery_budget_exhausted';
      keepMatterOpen: true;
    };

function recoveryFilePath(idempotencyKey: string, dataDir?: string): string {
  const root = dataDir ?? resolveAgenteamDataDir();
  const dir = join(root, 'inbox-recovery');
  mkdirSync(dir, { recursive: true });
  const hash = createHash('sha256').update(idempotencyKey).digest('hex');
  return join(dir, `${hash}.json`);
}

export function readRecoveryNudgeRecord(
  idempotencyKey: string,
  dataDir?: string,
): RecoveryNudgeRecord | null {
  const path = recoveryFilePath(idempotencyKey, dataDir);
  if (!existsSync(path)) return null;
  const corruptFallback: RecoveryNudgeRecord = {
    idempotencyKey,
    originalMessageId: '',
    recoveryCount: MAX_RECOVERY_NUDGES,
    lastReasonCode: 'corrupt_recovery_record',
    updatedAtMs: 0,
  };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<RecoveryNudgeRecord>;
    if (
      typeof parsed.idempotencyKey === 'string'
      && typeof parsed.originalMessageId === 'string'
      && typeof parsed.recoveryCount === 'number'
      && Number.isFinite(parsed.recoveryCount)
    ) {
      return {
        idempotencyKey: parsed.idempotencyKey,
        originalMessageId: parsed.originalMessageId,
        recoveryCount: parsed.recoveryCount,
        lastReasonCode: typeof parsed.lastReasonCode === 'string' ? parsed.lastReasonCode : '',
        updatedAtMs: typeof parsed.updatedAtMs === 'number' ? parsed.updatedAtMs : 0,
      };
    }
    return corruptFallback;
  } catch {
    // Fail-closed: a corrupt persisted recovery file must NEVER reset budget to 0.
    return corruptFallback;
  }
}

function writeRecoveryNudgeRecord(record: RecoveryNudgeRecord, dataDir?: string): void {
  const path = recoveryFilePath(record.idempotencyKey, dataDir);
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2), 'utf8');
  renameSync(tmp, path);
}

export function buildRecoveryNudgePrompt(params: {
  idempotencyKey: string;
  originalMessageId: string;
  reasonCode: string;
  matterId?: string;
}): string {
  const lines = [
    `[RECOVERY NUDGE · idempotencyKey=${params.idempotencyKey} · originalMessageId=${params.originalMessageId} · reason=${params.reasonCode}]`,
    '上一回合异常中断/空回复恢复核查，请先检查工作区/Git/PR 已有进展，严禁重复执行已生效的合并或发版动作。',
    '如工作已完成请直接给出结论与证据路径；如存在阻塞或待决策项请明确回报。',
  ];
  if (params.matterId) {
    lines.push(`关联事项保持未结（matterId=${params.matterId}）。`);
  }
  return lines.join('\n');
}

export function isTargetSafeForRecoveryNudge(snapshot: TargetInFlightSafetySnapshot): boolean {
  return (
    snapshot.sessionIdle
    && !snapshot.hasActiveTurn
    && !snapshot.hasActiveExternalProcess
    && !snapshot.hasRunningSubtasks
  );
}

export type LiveTargetSafetyInspector = (
  sessionId: string,
) => TargetInFlightSafetySnapshot | Promise<TargetInFlightSafetySnapshot>;

let registeredLiveTargetSafetyInspector: LiveTargetSafetyInspector | null = null;

/**
 * Register the host sidecar's live SessionEngine safety inspector.
 * Kept in this leaf module so `inbox/reply-deliver` can query live session
 * activity without creating a circular dependency on `session-engine`.
 */
export function registerLiveTargetSafetyInspector(
  inspector: LiveTargetSafetyInspector | null,
): void {
  registeredLiveTargetSafetyInspector = inspector;
}

export async function inspectRegisteredTargetSafety(
  sessionId: string,
): Promise<TargetInFlightSafetySnapshot> {
  if (!registeredLiveTargetSafetyInspector) {
    return {
      sessionIdle: false,
      hasActiveTurn: true,
      hasActiveExternalProcess: false,
      hasRunningSubtasks: false,
    };
  }
  return await registeredLiveTargetSafetyInspector(sessionId);
}

/**
 * Evaluate and atomically consume the single recovery nudge budget (<= 1 across restarts)
 * at a turn-settlement event.
 */
export async function evaluateAndPlanRecoveryNudge(
  input: RecoveryNudgeInput,
): Promise<RecoveryNudgeDecision> {
  const reason = input.reasonCode.trim();
  const existing = readRecoveryNudgeRecord(input.idempotencyKey, input.dataDir);
  const currentCount = existing?.recoveryCount ?? 0;

  if (NON_RETRYABLE_REASON_CODES.has(reason) || !RETRYABLE_REASON_CODES.has(reason)) {
    return {
      action: 'notify_caller_stalled',
      idempotencyKey: input.idempotencyKey,
      originalMessageId: input.originalMessageId,
      recoveryCount: currentCount,
      reasonCode: reason,
      stalledCode: 'non_retryable',
      keepMatterOpen: true,
    };
  }

  if (currentCount >= MAX_RECOVERY_NUDGES) {
    return {
      action: 'notify_caller_stalled',
      idempotencyKey: input.idempotencyKey,
      originalMessageId: input.originalMessageId,
      recoveryCount: currentCount,
      reasonCode: reason,
      stalledCode: 'recovery_budget_exhausted',
      keepMatterOpen: true,
    };
  }

  let safety: TargetInFlightSafetySnapshot;
  try {
    safety = await input.inspectTargetSafety();
  } catch {
    return {
      action: 'notify_caller_stalled',
      idempotencyKey: input.idempotencyKey,
      originalMessageId: input.originalMessageId,
      recoveryCount: currentCount,
      reasonCode: reason,
      stalledCode: 'unsafe_in_flight_work',
      keepMatterOpen: true,
    };
  }

  if (!isTargetSafeForRecoveryNudge(safety)) {
    return {
      action: 'notify_caller_stalled',
      idempotencyKey: input.idempotencyKey,
      originalMessageId: input.originalMessageId,
      recoveryCount: currentCount,
      reasonCode: reason,
      stalledCode: 'unsafe_in_flight_work',
      keepMatterOpen: true,
    };
  }

  const nextCount = currentCount + 1;
  writeRecoveryNudgeRecord(
    {
      idempotencyKey: input.idempotencyKey,
      originalMessageId: input.originalMessageId,
      recoveryCount: nextCount,
      lastReasonCode: reason,
      updatedAtMs: input.nowMs ?? Date.now(),
    },
    input.dataDir,
  );

  return {
    action: 'nudge_once',
    idempotencyKey: input.idempotencyKey,
    originalMessageId: input.originalMessageId,
    recoveryCount: nextCount,
    reasonCode: reason,
    prompt: buildRecoveryNudgePrompt({
      idempotencyKey: input.idempotencyKey,
      originalMessageId: input.originalMessageId,
      reasonCode: reason,
      matterId: input.matterId,
    }),
    keepMatterOpen: true,
  };
}
