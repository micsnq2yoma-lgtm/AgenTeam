import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMetadata } from '../types/session';

const getSessionMetadata = vi.fn<(sessionId: string) => SessionMetadata | null>();

vi.mock('../SessionStore', () => ({
  getSessionMetadata: (sessionId: string) => getSessionMetadata(sessionId),
}));

const { maybeAppendLongSessionRotationReminder, resetLongSessionRotationAdvisoryForTest } =
  await import('./rotation-advisory');

const CONFIG = {
  enabled: true,
  turnThreshold: 80,
  contextUsedPercentThreshold: 85,
  cooldownTurns: 20,
};

function metadata(overrides: Partial<SessionMetadata> = {}): SessionMetadata {
  return {
    id: 'session-long',
    agentDir: '/tmp/agent',
    title: 'Long session',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastActiveAt: '2026-01-02T00:00:00.000Z',
    turnSeq: 95,
    lastContextUsage: {
      contextTokens: 180_000,
      contextWindow: 200_000,
      usedPercent: 90,
      source: 'builtin',
      windowSource: 'runtime',
    },
    ...overrides,
  } as SessionMetadata;
}

describe('maybeAppendLongSessionRotationReminder', () => {
  beforeEach(() => {
    getSessionMetadata.mockReset();
    resetLongSessionRotationAdvisoryForTest();
  });

  it('leaves prompts untouched when the feature is disabled', () => {
    const prompt = 'original prompt';
    expect(maybeAppendLongSessionRotationReminder(prompt, 'session-long', {
      config: { ...CONFIG, enabled: false },
    })).toBe(prompt);
    expect(getSessionMetadata).not.toHaveBeenCalled();
  });

  it('appends one gentle reminder at an idle boundary', () => {
    getSessionMetadata.mockReturnValue(metadata());
    const result = maybeAppendLongSessionRotationReminder('original prompt', 'session-long', {
      config: CONFIG,
    });
    expect(result.startsWith('original prompt\n\n')).toBe(true);
    expect(result).toContain('<agenteam-long-session>');
    expect(result).toContain('95 turns');
  });

  it('respects the cooldown for the same session', () => {
    getSessionMetadata.mockReturnValue(metadata());
    const first = maybeAppendLongSessionRotationReminder('p', 'session-long', { config: CONFIG });
    expect(first).toContain('<agenteam-long-session>');

    const second = maybeAppendLongSessionRotationReminder('p', 'session-long', { config: CONFIG });
    expect(second).toBe('p');
  });

  it('stays quiet while the runtime is busy', () => {
    getSessionMetadata.mockReturnValue(metadata());
    const result = maybeAppendLongSessionRotationReminder('p', 'session-long', {
      config: CONFIG,
      isBusy: () => true,
    });
    expect(result).toBe('p');
  });

  it('does nothing when the session is unknown or short', () => {
    getSessionMetadata.mockReturnValue(null);
    expect(maybeAppendLongSessionRotationReminder('p', 'missing', { config: CONFIG })).toBe('p');

    getSessionMetadata.mockReturnValue(metadata({ turnSeq: 3, lastContextUsage: undefined }));
    expect(maybeAppendLongSessionRotationReminder('p', 'session-long', { config: CONFIG })).toBe('p');
  });
});
