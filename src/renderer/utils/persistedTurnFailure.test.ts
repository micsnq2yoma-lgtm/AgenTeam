import { describe, expect, it } from 'vitest';
import type { TranscriptTurn } from '../../shared/sessionTranscript';
import { resolvePersistedTurnFailure } from './persistedTurnFailure';

const translate = (key: string, options?: Record<string, unknown>) =>
  options ? `${key}|${JSON.stringify(options)}` : key;

function turn(overrides: Partial<TranscriptTurn>): TranscriptTurn {
  return {
    id: 'turn-1',
    rootUserMessageId: 'user-1',
    startedAt: '2026-12-02T19:00:00.000Z',
    status: 'complete',
    ...overrides,
  };
}

describe('resolvePersistedTurnFailure', () => {
  it('restores a quota failure with the provider reset time', () => {
    const failure = resolvePersistedTurnFailure(
      [
        turn({
          status: 'error',
          terminalOutcome: {
            status: 'error',
            reason: 'quota_exhausted',
            quotaWindow: 'five_hour',
            resetAt: '2026-12-03T04:50:00.000Z',
          },
        }),
      ],
      undefined,
      translate,
    );

    expect(failure?.userMessageId).toBe('user-1');
    expect(failure?.message).toContain('chat:shell.agentError.quotaExhaustedWithReset');
    expect(failure?.message).toContain('"window":"chat:shell.agentError.quotaWindowFiveHour"');
    expect(failure?.message).toMatch(/"time":"\d{2}:\d{2}"/);
  });

  it('does not resurrect an older error after a newer successful turn', () => {
    expect(
      resolvePersistedTurnFailure(
        [
          turn({ id: 'turn-1', status: 'error' }),
          turn({ id: 'turn-2', status: 'complete' }),
        ],
        undefined,
        translate,
      ),
    ).toBeNull();
  });

  it('does not show a banner for a user stop', () => {
    expect(
      resolvePersistedTurnFailure(
        [
          turn({
            status: 'stopped',
            terminalOutcome: { status: 'stopped', reason: 'user_stop' },
          }),
        ],
        undefined,
        translate,
      ),
    ).toBeNull();
  });

  it('falls back to a generic explanation for legacy error turns without detail', () => {
    expect(
      resolvePersistedTurnFailure(
        [turn({ status: 'error' })],
        undefined,
        translate,
      )?.message,
    ).toBe('chat:shell.agentError.previousFailureNoDetail');
  });

  it('uses the persisted safe message for other failures', () => {
    expect(
      resolvePersistedTurnFailure(
        [
          turn({
            status: 'error',
            terminalOutcome: {
              status: 'error',
              reason: 'api_error',
              message: '(429) 限流 / 额度受限',
            },
          }),
        ],
        undefined,
        translate,
      )?.message,
    ).toBe('(429) 限流 / 额度受限');
  });

  it('falls back to the assistant row marker for legacy V1 history', () => {
    expect(
      resolvePersistedTurnFailure(
        undefined,
        [
          { id: 'user-7', role: 'user' },
          { id: 'assistant-af', role: 'assistant', terminalStatus: 'error' },
        ],
        translate,
      ),
    ).toEqual({
      message: 'chat:shell.agentError.previousFailureNoDetail',
      userMessageId: 'user-7',
    });
  });
});
