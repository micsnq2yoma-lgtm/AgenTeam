import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  evaluateAndPlanRecoveryNudge,
  readRecoveryNudgeRecord,
  type TargetInFlightSafetySnapshot,
} from './recovery-nudge';
import { deliverInboxReply } from './reply-deliver';
import {
  markInboxRequestDispatched,
  readInboxRequestRecord,
  registerInboxRequest,
} from './delivery-guard';
import type { InboxTurnMeta, PendingInboxMessage } from './types';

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

interface CapturedDeliverRequest {
  message: PendingInboxMessage;
}

async function startMockDeliverServer(
  onDeliver: (body: CapturedDeliverRequest) => { status: number; body: Record<string, unknown> },
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as CapturedDeliverRequest;
      const result = onDeliver(parsed);
      res.writeHead(result.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind mock deliver server');
  }
  return {
    port: address.port,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe('deliverInboxReply production recovery-nudge wiring', () => {
  let tempDir: string;
  const prevEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agenteam-reply-recovery-wiring-'));
    for (const key of ['AGENTEAM_DATA_DIR', 'AGENTEAM_MANAGEMENT_PORT', 'AGENTEAM_SIDECAR_ID']) {
      prevEnv[key] = process.env[key];
    }
    process.env.AGENTEAM_DATA_DIR = tempDir;
    process.env.AGENTEAM_SIDECAR_ID = 'sidecar-test-recovery';
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  function createMeta(originalMessageId: string): InboxTurnMeta {
    return {
      fromSessionId: 'session-caller',
      fromLabel: 'Caller',
      replyBack: true,
      originalMessageId,
      originalSnippet: 'Run verification task',
    };
  }

  it('nudges self once on 1st watchdog_timeout without settling originalMessageId, then delivers ok receipt when recovery succeeds', async () => {
    const delivered: PendingInboxMessage[] = [];
    const srv = await startMockDeliverServer((req) => {
      delivered.push(req.message);
      return {
        status: 200,
        body: { ok: true, outcome: { status: 'delivered', message_id: req.message.messageId } },
      };
    });
    process.env.AGENTEAM_MANAGEMENT_PORT = String(srv.port);

    try {
      const reqId = 'req-wiring-watchdog-ok';
      registerInboxRequest({
        messageId: reqId,
        fromSessionId: 'session-caller',
        toSessionId: 'session-worker',
        sourceKind: 'internal-session',
        replyBack: true,
      });
      markInboxRequestDispatched(reqId, 'accepted');

      const firstDelivered = await deliverInboxReply(
        'session-worker',
        createMeta(reqId),
        {
          text: '',
          terminalStatus: 'error',
          error: { code: 'watchdog_timeout', message: 'Turn exceeded 30-minute watchdog timeout' },
        },
        { recoveryDataDir: tempDir, inspectTargetSafety: () => IDLE_SAFE },
      );

      expect(firstDelivered).toBe(true);
      expect(delivered).toHaveLength(1);
      // 1st attempt must nudge self (not notify caller) and reuse originalMessageId.
      expect(delivered[0]?.toSessionId).toBe('session-worker');
      expect(delivered[0]?.kind).toBe('request');
      expect(delivered[0]?.replyBack).toBe(true);
      expect(delivered[0]?.messageId).toBe(reqId);
      // Registry must NOT be marked terminal yet so the recovery turn's reply is accepted.
      expect(readInboxRequestRecord(reqId)?.state).toBe('awaiting_reply');
      expect(readRecoveryNudgeRecord(reqId, tempDir)?.recoveryCount).toBe(1);

      // Recovery turn succeeds with real answer -> caller receives status: 'ok'.
      const secondDelivered = await deliverInboxReply(
        'session-worker',
        createMeta(reqId),
        { text: 'Verified workspace state and completed task.', terminalStatus: 'complete' },
        { recoveryDataDir: tempDir, inspectTargetSafety: () => IDLE_SAFE },
      );

      expect(secondDelivered).toBe(true);
      expect(delivered).toHaveLength(2);
      expect(delivered[1]?.toSessionId).toBe('session-caller');
      expect(delivered[1]?.kind).toBe('reply');
      expect(delivered[1]?.sessionEvent?.type).toBe('send.result');
      if (delivered[1]?.sessionEvent?.type === 'send.result') {
        expect(delivered[1].sessionEvent.status).toBe('ok');
        expect(delivered[1].sessionEvent.terminalReason).toBe('completed');
        expect(delivered[1].sessionEvent.requestEventId).toBe(reqId);
      }
      expect(readInboxRequestRecord(reqId)?.state).toBe('replied');
    } finally {
      await srv.close();
    }
  });

  it('notifies caller with errorCode and recovery_budget_exhausted when recovery turn also ends empty needs_check', async () => {
    const delivered: PendingInboxMessage[] = [];
    const srv = await startMockDeliverServer((req) => {
      delivered.push(req.message);
      return {
        status: 200,
        body: { ok: true, outcome: { status: 'delivered', message_id: req.message.messageId } },
      };
    });
    process.env.AGENTEAM_MANAGEMENT_PORT = String(srv.port);

    try {
      const reqId = 'req-wiring-empty-exhausted';
      registerInboxRequest({
        messageId: reqId,
        fromSessionId: 'session-caller',
        toSessionId: 'session-worker',
        sourceKind: 'internal-session',
        replyBack: true,
      });
      markInboxRequestDispatched(reqId, 'accepted');

      // 1st empty reply -> nudge self once.
      const first = await deliverInboxReply(
        'session-worker',
        createMeta(reqId),
        { text: '   ', terminalStatus: 'complete' },
        { recoveryDataDir: tempDir, inspectTargetSafety: () => IDLE_SAFE },
      );
      expect(first).toBe(true);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.toSessionId).toBe('session-worker');
      expect(readInboxRequestRecord(reqId)?.state).toBe('awaiting_reply');

      // 2nd empty reply (recoveryCount === 1) -> budget exhausted, notify caller immediately.
      const second = await deliverInboxReply(
        'session-worker',
        createMeta(reqId),
        { text: '', terminalStatus: 'complete' },
        { recoveryDataDir: tempDir, inspectTargetSafety: () => IDLE_SAFE },
      );
      expect(second).toBe(true);
      expect(delivered).toHaveLength(2);
      expect(delivered[1]?.toSessionId).toBe('session-caller');
      expect(delivered[1]?.kind).toBe('reply');
      expect(delivered[1]?.sessionEvent?.type).toBe('send.result');
      if (delivered[1]?.sessionEvent?.type === 'send.result') {
        expect(delivered[1].sessionEvent.terminalReason).toBe('needs_check');
        expect(delivered[1].sessionEvent.errorCode).toBe('empty_response_needs_check');
        expect(delivered[1].sessionEvent.stalledCode).toBe('recovery_budget_exhausted');
      }
      expect(delivered[1]?.text).toContain('recovery_budget_exhausted');
      expect(readInboxRequestRecord(reqId)?.state).toBe('replied');
    } finally {
      await srv.close();
    }
  });

  it('falls back immediately to notifying caller when self-nudge delivery fails (fail-safe)', async () => {
    const delivered: PendingInboxMessage[] = [];
    const srv = await startMockDeliverServer((req) => {
      delivered.push(req.message);
      if (req.message.toSessionId === 'session-worker') {
        return { status: 500, body: { ok: false, error: 'management port unavailable' } };
      }
      return {
        status: 200,
        body: { ok: true, outcome: { status: 'delivered', message_id: req.message.messageId } },
      };
    });
    process.env.AGENTEAM_MANAGEMENT_PORT = String(srv.port);

    try {
      const reqId = 'req-wiring-failsafe';
      registerInboxRequest({
        messageId: reqId,
        fromSessionId: 'session-caller',
        toSessionId: 'session-worker',
        sourceKind: 'internal-session',
        replyBack: true,
      });
      markInboxRequestDispatched(reqId, 'accepted');

      const result = await deliverInboxReply(
        'session-worker',
        createMeta(reqId),
        {
          text: '',
          terminalStatus: 'error',
          error: { code: 'watchdog_timeout', message: 'Timed out' },
        },
        { recoveryDataDir: tempDir, inspectTargetSafety: () => IDLE_SAFE },
      );

      expect(result).toBe(true);
      expect(delivered).toHaveLength(2);
      expect(delivered[0]?.toSessionId).toBe('session-worker');
      expect(delivered[1]?.toSessionId).toBe('session-caller');
      if (delivered[1]?.sessionEvent?.type === 'send.result') {
        expect(delivered[1].sessionEvent.errorCode).toBe('watchdog_timeout');
        expect(delivered[1].sessionEvent.stalledCode).toBe('recovery_dispatch_failed');
      }
      expect(readInboxRequestRecord(reqId)?.state).toBe('replied');
    } finally {
      await srv.close();
    }
  });
});
