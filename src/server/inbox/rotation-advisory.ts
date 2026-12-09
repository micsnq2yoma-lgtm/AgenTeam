// Appends the long-session rotation advisory to an inbound prompt at a safe
// idle boundary. Kept deliberately quiet: opt-in via environment configuration,
// cooldown per Session, and the reminder itself forbids unilateral archiving.

import { getSessionMetadata } from '../SessionStore';
import {
  buildLongSessionRotationReminder,
  evaluateLongSessionRotation,
  resolveLongSessionRotationConfig,
  type LongSessionRotationConfig,
} from '../session-core/long-session-rotation-policy';

export interface RotationAdvisoryOptions {
  config?: LongSessionRotationConfig;
  /** Live runtime busy probe; when omitted the drain admission is treated as a boundary. */
  isBusy?: () => boolean;
}

/** `turnCount` recorded when a Session last received the advisory. */
const lastReminderTurnBySession = new Map<string, number>();

export function resetLongSessionRotationAdvisoryForTest(): void {
  lastReminderTurnBySession.clear();
}

/// Returns `prompt` unchanged unless the session is long, idle at a turn
/// boundary and past the per-session cooldown.
export function maybeAppendLongSessionRotationReminder(
  prompt: string,
  sessionId: string,
  options: RotationAdvisoryOptions = {},
): string {
  const config = options.config ?? resolveLongSessionRotationConfig();
  if (!config.enabled) return prompt;

  const metadata = getSessionMetadata(sessionId);
  if (!metadata) return prompt;

  const turnCount = metadata.turnSeq ?? metadata.stats?.messageCount ?? 0;
  const decision = evaluateLongSessionRotation(
    {
      turnCount,
      contextUsedPercent: metadata.lastContextUsage?.usedPercent ?? null,
      idleBoundary: !(options.isBusy?.() ?? false),
      lastReminderTurn: lastReminderTurnBySession.get(sessionId) ?? null,
    },
    config,
  );
  if (!decision.shouldRemind) return prompt;

  lastReminderTurnBySession.set(sessionId, turnCount);
  return `${prompt}\n\n${buildLongSessionRotationReminder(decision)}`;
}
