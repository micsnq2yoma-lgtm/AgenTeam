// Long-session rotation advisory — pure policy.
//
// Very long-lived Sessions progressively raise the cost of every Turn (history
// re-read, cache misses). The safe lever is a *gentle advisory* at an idle turn
// boundary, never an interruption: the assistant may mention that a fresh
// session would be cheaper for the next task, but must not archive, reset or
// stop anything without the user's explicit agreement.
//
// Defaults are conservative and opt-in (disabled unless configured), so no
// existing user's workflow changes.

export interface LongSessionRotationConfig {
  enabled: boolean;
  /** Completed-turn count at which the advisory may fire. */
  turnThreshold: number;
  /** Last measured context usage (%) at which the advisory may fire. */
  contextUsedPercentThreshold: number;
  /** Do not advise again within this many completed turns. */
  cooldownTurns: number;
}

export const DEFAULT_LONG_SESSION_ROTATION_CONFIG: LongSessionRotationConfig = {
  enabled: false,
  turnThreshold: 80,
  contextUsedPercentThreshold: 85,
  cooldownTurns: 20,
};

function readPositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

function readEnabled(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'on' || normalized === 'remind';
}

/// Opt-in via `AGENTEAM_LONG_SESSION_ROTATION=remind` (also accepts 1/true/on).
export function resolveLongSessionRotationConfig(
  env: Record<string, string | undefined> = process.env,
): LongSessionRotationConfig {
  return {
    enabled: readEnabled(env.AGENTEAM_LONG_SESSION_ROTATION),
    turnThreshold: readPositiveInt(
      env.AGENTEAM_LONG_SESSION_ROTATION_TURNS,
      DEFAULT_LONG_SESSION_ROTATION_CONFIG.turnThreshold,
    ),
    contextUsedPercentThreshold: readPositiveInt(
      env.AGENTEAM_LONG_SESSION_ROTATION_CONTEXT_PERCENT,
      DEFAULT_LONG_SESSION_ROTATION_CONFIG.contextUsedPercentThreshold,
    ),
    cooldownTurns: readPositiveInt(
      env.AGENTEAM_LONG_SESSION_ROTATION_COOLDOWN_TURNS,
      DEFAULT_LONG_SESSION_ROTATION_CONFIG.cooldownTurns,
    ),
  };
}

export type LongSessionRotationSkipReason =
  | 'disabled'
  | 'not-idle'
  | 'below-thresholds'
  | 'cooldown';

export type LongSessionThresholdHit = 'turns' | 'context';

export interface LongSessionRotationInput {
  /** Completed turns in this Session (monotonic `turnSeq`). */
  turnCount: number;
  /** Last measured context usage; null when the runtime has not reported it. */
  contextUsedPercent?: number | null;
  /** True only at a safe turn boundary with no work in flight. */
  idleBoundary: boolean;
  /** `turnCount` when this Session last received an advisory, if any. */
  lastReminderTurn?: number | null;
}

export interface LongSessionRotationDecision {
  shouldRemind: boolean;
  reason?: LongSessionRotationSkipReason;
  thresholdHits: LongSessionThresholdHit[];
  turnCount: number;
  contextUsedPercent?: number | null;
}

export function evaluateLongSessionRotation(
  input: LongSessionRotationInput,
  config: LongSessionRotationConfig = DEFAULT_LONG_SESSION_ROTATION_CONFIG,
): LongSessionRotationDecision {
  const thresholdHits: LongSessionThresholdHit[] = [];
  if (input.turnCount >= config.turnThreshold) thresholdHits.push('turns');
  if (
    input.contextUsedPercent !== null
    && input.contextUsedPercent !== undefined
    && input.contextUsedPercent >= config.contextUsedPercentThreshold
  ) {
    thresholdHits.push('context');
  }

  const base = {
    thresholdHits,
    turnCount: input.turnCount,
    contextUsedPercent: input.contextUsedPercent ?? null,
  };

  if (!config.enabled) return { ...base, shouldRemind: false, reason: 'disabled' };
  if (!input.idleBoundary) return { ...base, shouldRemind: false, reason: 'not-idle' };
  if (thresholdHits.length === 0) return { ...base, shouldRemind: false, reason: 'below-thresholds' };
  if (
    input.lastReminderTurn !== null
    && input.lastReminderTurn !== undefined
    && input.turnCount - input.lastReminderTurn < config.cooldownTurns
  ) {
    return { ...base, shouldRemind: false, reason: 'cooldown' };
  }
  return { ...base, shouldRemind: true };
}

/// Gentle, non-interrupting system hint. Explicitly forbids unilateral
/// archiving so the advisory can never destroy the user's working state.
export function buildLongSessionRotationReminder(decision: LongSessionRotationDecision): string {
  const facts: string[] = [];
  if (decision.thresholdHits.includes('turns')) {
    facts.push(`${decision.turnCount} turns`);
  }
  if (
    decision.thresholdHits.includes('context')
    && decision.contextUsedPercent !== null
    && decision.contextUsedPercent !== undefined
  ) {
    facts.push(`context ~${Math.round(decision.contextUsedPercent)}%`);
  }
  const summary = facts.length > 0 ? ` (${facts.join('; ')})` : '';
  return [
    '<system-reminder>',
    '<agenteam-long-session>',
    `This conversation has grown long${summary}. You are at an idle turn boundary.`,
    'Continue the current task normally. If the user starts a different task, briefly mention that a fresh session keeps this one intact and may respond faster; never archive, reset, or stop anything, and never start a new session, without the user\'s explicit agreement.',
    '</agenteam-long-session>',
    '</system-reminder>',
  ].join('\n');
}
