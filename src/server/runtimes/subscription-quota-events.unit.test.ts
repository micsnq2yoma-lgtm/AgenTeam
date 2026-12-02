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
});
