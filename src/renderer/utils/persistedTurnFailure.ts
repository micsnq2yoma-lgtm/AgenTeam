import type { TranscriptTurn } from '../../shared/sessionTranscript';

type Translate = (key: string, options?: Record<string, unknown>) => string;

type LegacyMessage = {
  id: string;
  role: 'user' | 'assistant';
  terminalStatus?: 'stopped' | 'error';
};

export type PersistedTurnFailure = {
  message: string;
  userMessageId: string | null;
};

/**
 * Rebuild the failure banner from persisted history. This is deliberately
 * separate from the live `chat:agent-error` event so a Sidecar exit or app
 * restart does not erase the reason a turn failed.
 *
 * Only the most recent turn can surface a banner: an older failure must not
 * reappear after a newer success or a user stop.
 */
export function resolvePersistedTurnFailure(
  turns: readonly TranscriptTurn[] | undefined,
  legacyMessages: readonly LegacyMessage[] | undefined,
  t: Translate,
): PersistedTurnFailure | null {
  if (turns && turns.length > 0) {
    const turn = turns[turns.length - 1];
    if (!turn || turn.status !== 'error') return null;
    const outcome = turn.terminalOutcome;
    if (outcome?.reason === 'user_stop') return null;
    return {
      message: describeOutcome(outcome, t),
      userMessageId: turn.rootUserMessageId ?? null,
    };
  }

  // Legacy V1 history has no turn rows; the assistant row's terminalStatus is
  // the only durable fact. Never invent a provider-specific reason for it.
  if (!legacyMessages || legacyMessages.length === 0) return null;
  for (let index = legacyMessages.length - 1; index >= 0; index -= 1) {
    const message = legacyMessages[index];
    if (message.role !== 'assistant' || message.terminalStatus !== 'error') continue;
    let userMessageId: string | null = null;
    for (let probe = index - 1; probe >= 0; probe -= 1) {
      if (legacyMessages[probe].role === 'user') {
        userMessageId = legacyMessages[probe].id;
        break;
      }
    }
    return {
      message: t('chat:shell.agentError.previousFailureNoDetail'),
      userMessageId,
    };
  }
  return null;
}

function describeOutcome(
  outcome: TranscriptTurn['terminalOutcome'],
  t: Translate,
): string {
  if (!outcome) return t('chat:shell.agentError.previousFailureNoDetail');
  if (outcome.reason === 'quota_exhausted') {
    const window = outcome.quotaWindow === 'five_hour'
      ? t('chat:shell.agentError.quotaWindowFiveHour')
      : outcome.quotaWindow === 'seven_day'
        ? t('chat:shell.agentError.quotaWindowWeekly')
        : t('chat:shell.agentError.quotaWindowCurrent');
    const time = formatLocalClockTime(outcome.resetAt);
    return time
      ? t('chat:shell.agentError.quotaExhaustedWithReset', { window, time })
      : t('chat:shell.agentError.quotaExhausted', { window });
  }
  if (outcome.reason === 'runtime_exit') {
    return t('chat:shell.agentError.runtimeEnded');
  }
  const message = outcome.message?.trim();
  return message || t('chat:shell.agentError.previousFailureNoDetail');
}

export function formatLocalClockTime(iso: string | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return date.toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return '';
  }
}
