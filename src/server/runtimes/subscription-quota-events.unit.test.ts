import { describe, expect, it } from 'vitest';

import { ClaudeCodeRuntime } from './claude-code';
import { CodexRuntime } from './codex';
import type { UnifiedEvent, UnifiedEventCallback } from './types';

describe('runtime quota events', () => {
  it('turns a Claude Code rate_limit_event into a quota reading instead of a "Rate limited" warning', () => {
    const runtime = new ClaudeCodeRuntime() as unknown as { parseLine(line: string): UnifiedEvent | UnifiedEvent[] | null };
    const event = runtime.parseLine(JSON.stringify({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed', utilization: 0.31, rateLimitType: 'five_hour', resetsAt: 1_796_301_600 },
      uuid: 'u',
      session_id: 's',
    }));
    // Claude Code sends this on every quota change; it used to surface as a
    // warn-level log in the chat log panel even while requests were allowed.
    expect(event).toEqual({
      kind: 'subscription_quota',
      readings: [expect.objectContaining({ provider: 'claude', windowKey: 'five_hour', utilization: 31, status: 'allowed', source: 'claude-code' })],
    });
    expect(runtime.parseLine(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }))).toBeNull();
  });

  it('reads the Codex account rate limit snapshot instead of dropping it', () => {
    const runtime = new CodexRuntime();
    const parse = (runtime as unknown as {
      parseNotification: (proc: { threadId: string; currentTurnId: string }, method: string, params: unknown, emit: UnifiedEventCallback) => UnifiedEvent | UnifiedEvent[] | null;
    }).parseNotification.bind(runtime);
    const event = parse(
      { threadId: 'main', currentTurnId: 'turn' },
      'account/rateLimits/updated',
      { rateLimits: { primary: { usedPercent: 64, windowDurationMins: 300, resetsAt: 1_796_300_000 }, secondary: null } },
      () => {},
    );
    expect(event).toEqual({
      kind: 'subscription_quota',
      readings: [expect.objectContaining({ provider: 'codex', windowKey: 'codex:primary', utilization: 64, windowMinutes: 300 })],
    });
  });

  it('reads Claude Code quota over the stream-json control plane', async () => {
    const runtime = new ClaudeCodeRuntime();
    const internals = runtime as unknown as { parseLine(line: string): UnifiedEvent | UnifiedEvent[] | null };
    const written: Record<string, unknown>[] = [];
    const process = {
      exited: false,
      writeLine: async (line: string) => { written.push(JSON.parse(line)); },
    } as unknown as Parameters<NonNullable<typeof runtime.readSubscriptionQuota>>[0];
    const pending = runtime.readSubscriptionQuota(process);
    await Promise.resolve();
    const request = written[0] as { type: string; request_id: string; request: Record<string, unknown> };
    expect(request.type).toBe('control_request');
    expect(request.request).toEqual({ subtype: 'get_usage', skip_behaviors: true });
    expect(internals.parseLine(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: request.request_id, response: {
        rate_limits_available: true,
        rate_limits: { five_hour: { utilization: 92, resets_at: null } },
      } },
    }))).toBeNull();
    expect(await pending).toEqual([expect.objectContaining({ provider: 'claude', windowKey: 'five_hour', utilization: 92, source: 'claude-code' })]);
  });

  it('treats a Claude Code reply without usage data as nothing to read', async () => {
    const runtime = new ClaudeCodeRuntime();
    const internals = runtime as unknown as { parseLine(line: string): unknown };
    const written: { request_id: string }[] = [];
    const process = { exited: false, writeLine: async (line: string) => { written.push(JSON.parse(line)); } } as never;
    const pending = runtime.readSubscriptionQuota(process);
    await Promise.resolve();
    internals.parseLine(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: written[0].request_id, response: { rate_limits_available: true, rate_limits: null } } }));
    expect(await pending).toBeNull();
    const failing = runtime.readSubscriptionQuota(process);
    await Promise.resolve();
    internals.parseLine(JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: written[1].request_id, error: 'Unsupported control request' } }));
    await expect(failing).rejects.toThrow('Unsupported control request');
  });

  it('reads the Codex rate limits on demand with the same snapshot shape', async () => {
    const runtime = new CodexRuntime();
    const calls: [string, unknown][] = [];
    const process = {
      exited: false,
      rpc: { call: async (method: string, params: unknown) => {
        calls.push([method, params]);
        return { rateLimits: { limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1_796_301_600 } } };
      } },
    } as never;
    const readings = await runtime.readSubscriptionQuota(process);
    expect(calls).toEqual([['account/rateLimits/read', {}]]);
    expect(readings).toEqual([expect.objectContaining({ provider: 'codex', windowKey: 'codex:primary', utilization: 100, status: 'rejected' })]);
  });
});
