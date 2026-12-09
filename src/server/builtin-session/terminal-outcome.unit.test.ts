import { describe, expect, it } from 'vitest';
import { buildTerminalOutcome } from './terminal-outcome';

describe('buildTerminalOutcome', () => {
  it('records the rejected five-hour window and reset instant', () => {
    const outcome = buildTerminalOutcome({
      status: 'error',
      error: "You've hit your 5-hour limit",
      userFacingError: '(429) 限流 / 额度受限',
      terminalReason: 'api_error',
      apiErrorStatus: 429,
      rateLimit: {
        windowKey: 'five_hour',
        status: 'rejected',
        resetsAt: Date.UTC(2026, 11, 3, 4, 50),
      },
      provider: 'anthropic-sub',
      runtime: 'builtin',
    });

    expect(outcome).toMatchObject({
      status: 'error',
      reason: 'quota_exhausted',
      httpStatus: 429,
      quotaWindow: 'five_hour',
      resetAt: '2026-12-03T04:50:00.000Z',
      provider: 'anthropic-sub',
      runtime: 'builtin',
    });
    expect(outcome.message).toContain('5 小时额度已用尽');
  });

  it('separates a user stop from a provider failure', () => {
    expect(
      buildTerminalOutcome({
        status: 'stopped',
        userStopped: true,
        runtime: 'builtin',
      }),
    ).toMatchObject({ status: 'stopped', reason: 'user_stop' });
  });

  it('classifies a non-quota API failure and keeps a bounded safe message', () => {
    const outcome = buildTerminalOutcome({
      status: 'error',
      error: 'provider returned 500',
      userFacingError: `(500) provider failed\n${'x'.repeat(900)}`,
      terminalReason: 'api_error',
      apiErrorStatus: 500,
      runtime: 'builtin',
    });

    expect(outcome).toMatchObject({
      status: 'error',
      reason: 'api_error',
      httpStatus: 500,
    });
    expect(outcome.message).not.toContain('\n');
    expect(outcome.message?.length).toBeLessThanOrEqual(501);
  });

  it('does not persist internal process-exit wording', () => {
    expect(
      buildTerminalOutcome({
        status: 'error',
        error: 'AbortError: process terminated with SIGTERM',
        runtime: 'builtin',
      }),
    ).toMatchObject({ status: 'error', reason: 'runtime_exit' });
  });

  it('classifies a plain 429 without a quota window as rate_limit', () => {
    expect(
      buildTerminalOutcome({
        status: 'error',
        error: 'too many requests',
        terminalReason: 'api_error',
        apiErrorStatus: 429,
        runtime: 'builtin',
      }),
    ).toMatchObject({ status: 'error', reason: 'rate_limit', httpStatus: 429 });
  });
});
