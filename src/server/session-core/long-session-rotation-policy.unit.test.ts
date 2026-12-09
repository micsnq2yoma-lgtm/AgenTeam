import { describe, expect, it } from 'vitest';

import {
  DEFAULT_LONG_SESSION_ROTATION_CONFIG,
  buildLongSessionRotationReminder,
  evaluateLongSessionRotation,
  resolveLongSessionRotationConfig,
  type LongSessionRotationConfig,
} from './long-session-rotation-policy';

const ENABLED: LongSessionRotationConfig = {
  enabled: true,
  turnThreshold: 80,
  contextUsedPercentThreshold: 85,
  cooldownTurns: 20,
};

describe('resolveLongSessionRotationConfig', () => {
  it('is disabled by default so existing users see no change', () => {
    expect(resolveLongSessionRotationConfig({})).toEqual(DEFAULT_LONG_SESSION_ROTATION_CONFIG);
  });

  it('reads opt-in and threshold overrides', () => {
    expect(resolveLongSessionRotationConfig({
      AGENTEAM_LONG_SESSION_ROTATION: 'remind',
      AGENTEAM_LONG_SESSION_ROTATION_TURNS: '120',
      AGENTEAM_LONG_SESSION_ROTATION_CONTEXT_PERCENT: '90',
      AGENTEAM_LONG_SESSION_ROTATION_COOLDOWN_TURNS: '30',
    })).toEqual({
      enabled: true,
      turnThreshold: 120,
      contextUsedPercentThreshold: 90,
      cooldownTurns: 30,
    });
  });

  it('keeps conservative fallbacks for invalid values', () => {
    expect(resolveLongSessionRotationConfig({
      AGENTEAM_LONG_SESSION_ROTATION: 'yes-please',
      AGENTEAM_LONG_SESSION_ROTATION_TURNS: '-1',
    })).toMatchObject({ enabled: false, turnThreshold: 80 });
  });
});

describe('evaluateLongSessionRotation', () => {
  it('never fires while disabled', () => {
    expect(evaluateLongSessionRotation(
      { turnCount: 200, contextUsedPercent: 99, idleBoundary: true },
      { ...ENABLED, enabled: false },
    )).toMatchObject({ shouldRemind: false, reason: 'disabled' });
  });

  it('never fires outside an idle boundary', () => {
    expect(evaluateLongSessionRotation(
      { turnCount: 200, contextUsedPercent: 99, idleBoundary: false },
      ENABLED,
    )).toMatchObject({ shouldRemind: false, reason: 'not-idle' });
  });

  it('stays quiet below both thresholds', () => {
    expect(evaluateLongSessionRotation(
      { turnCount: 10, contextUsedPercent: 40, idleBoundary: true },
      ENABLED,
    )).toMatchObject({ shouldRemind: false, reason: 'below-thresholds', thresholdHits: [] });
  });

  it('fires when either threshold is crossed at an idle boundary', () => {
    const byTurns = evaluateLongSessionRotation(
      { turnCount: 80, contextUsedPercent: 10, idleBoundary: true },
      ENABLED,
    );
    expect(byTurns).toMatchObject({ shouldRemind: true, thresholdHits: ['turns'] });

    const byContext = evaluateLongSessionRotation(
      { turnCount: 3, contextUsedPercent: 86, idleBoundary: true },
      ENABLED,
    );
    expect(byContext).toMatchObject({ shouldRemind: true, thresholdHits: ['context'] });
  });

  it('ignores an unknown context percentage but still honours turns', () => {
    expect(evaluateLongSessionRotation(
      { turnCount: 90, contextUsedPercent: null, idleBoundary: true },
      ENABLED,
    )).toMatchObject({ shouldRemind: true, thresholdHits: ['turns'] });
  });

  it('honours the cooldown window', () => {
    expect(evaluateLongSessionRotation(
      { turnCount: 90, contextUsedPercent: 99, idleBoundary: true, lastReminderTurn: 80 },
      ENABLED,
    )).toMatchObject({ shouldRemind: false, reason: 'cooldown' });

    expect(evaluateLongSessionRotation(
      { turnCount: 100, contextUsedPercent: 99, idleBoundary: true, lastReminderTurn: 80 },
      ENABLED,
    )).toMatchObject({ shouldRemind: true });
  });
});

describe('buildLongSessionRotationReminder', () => {
  it('states the threshold facts and forbids unilateral archiving', () => {
    const decision = evaluateLongSessionRotation(
      { turnCount: 95, contextUsedPercent: 88, idleBoundary: true },
      ENABLED,
    );
    const reminder = buildLongSessionRotationReminder(decision);

    expect(reminder).toContain('<agenteam-long-session>');
    expect(reminder).toContain('95 turns');
    expect(reminder).toContain('context ~88%');
    expect(reminder).toContain('without the user\'s explicit agreement');
    expect(reminder).not.toContain('archive automatically');
  });

  it('omits unknown context facts', () => {
    const reminder = buildLongSessionRotationReminder({
      shouldRemind: true,
      thresholdHits: ['turns'],
      turnCount: 120,
      contextUsedPercent: null,
    });
    expect(reminder).toContain('120 turns');
    expect(reminder).not.toContain('context');
  });
});
