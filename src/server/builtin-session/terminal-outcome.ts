import type { TranscriptTurnTerminalOutcome } from '../../shared/sessionTranscript';
import { describeTerminalReason } from '../../shared/terminalReason';

/** Keep persisted terminal copy short; provider bodies may be long and noisy. */
const MAX_TERMINAL_MESSAGE_CHARS = 500;

export interface TerminalRateLimitSnapshot {
  windowKey: string;
  status: string | null;
  resetsAt: number | null;
}

export interface TerminalOutcomeInput {
  status: 'error' | 'stopped' | 'interrupted';
  /** Raw/internal error. Used only to classify, never persisted verbatim when unsafe. */
  error?: string | null;
  /** Already user-facing text. Preferred over `error` for the persisted sentence. */
  userFacingError?: string | null;
  terminalReason?: string | null;
  apiErrorStatus?: number | null;
  rateLimit?: TerminalRateLimitSnapshot | null;
  provider?: string | null;
  runtime?: string | null;
  userStopped?: boolean;
}

/**
 * Build the persisted turn outcome from facts already present at the terminal
 * boundary. This is the single shape stored on the transcript turn; the
 * renderer localizes quota messages from the structured fields instead of
 * depending on a live event.
 */
export function buildTerminalOutcome(input: TerminalOutcomeInput): TranscriptTurnTerminalOutcome {
  const base: TranscriptTurnTerminalOutcome = {
    status: input.status,
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.runtime ? { runtime: input.runtime } : {}),
  };
  if (input.status === 'stopped' || input.userStopped) {
    return { ...base, status: 'stopped', reason: 'user_stop' };
  }

  const httpStatus = typeof input.apiErrorStatus === 'number'
    && Number.isInteger(input.apiErrorStatus)
    && input.apiErrorStatus >= 100
    && input.apiErrorStatus <= 599
    ? input.apiErrorStatus
    : undefined;
  const quotaWindow = typeof input.rateLimit?.windowKey === 'string' && input.rateLimit.windowKey
    ? input.rateLimit.windowKey
    : undefined;
  const resetAt = normalizeResetAt(input.rateLimit?.resetsAt);
  const rateLimitRejected = input.rateLimit?.status === 'rejected';

  const quotaExhausted = rateLimitRejected
    || input.terminalReason === 'blocking_limit'
    || Boolean(quotaWindow)
    || looksLikeQuotaWindow(input.error);
  if (quotaExhausted) {
    return {
      ...base,
      reason: 'quota_exhausted',
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(quotaWindow ? { quotaWindow } : {}),
      ...(resetAt ? { resetAt } : {}),
      message: formatQuotaFallbackMessage(quotaWindow, resetAt),
    };
  }
  const safeReasonDetail = describeTerminalReason(input.terminalReason)?.detail;
  if (httpStatus === 429 || looksLikeQuotaError(input.error)) {
    const message = safeReasonDetail
      ?? sanitizeTerminalMessage(input.userFacingError ?? input.error);
    return {
      ...base,
      reason: 'rate_limit',
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(resetAt ? { resetAt } : {}),
      ...(message ? { message } : {}),
    };
  }

  const reason = classifyReason(input.terminalReason, input.error);
  // Process-exit strings are internal noise; the renderer shows a localized
  // generic failure instead of leaking SIGTERM / AbortError wording. Known
  // terminal reasons persist the safe description, not a raw provider body.
  const message = reason === 'runtime_exit'
    ? undefined
    : safeReasonDetail ?? sanitizeTerminalMessage(input.userFacingError ?? input.error);
  return {
    ...base,
    reason,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(quotaWindow ? { quotaWindow } : {}),
    ...(resetAt ? { resetAt } : {}),
    ...(message ? { message } : {}),
  };
}

export function formatQuotaFallbackMessage(windowKey: string | undefined, resetAt: string | undefined): string {
  const window = windowKey === 'five_hour'
    ? '5 小时'
    : windowKey === 'seven_day'
      ? '每周'
      : '当前';
  const head = `Claude ${window}额度已用尽，本轮未完成。`;
  const time = resetAt ? formatLocalClockTime(resetAt) : '';
  return time ? `${head}服务端返回的重置时间为 ${time}（本地时间）。` : head;
}

function classifyReason(terminalReason: string | null | undefined, error: string | null | undefined): string {
  if (terminalReason === 'api_error') return 'api_error';
  if (terminalReason === 'prompt_too_long') return 'context_limit';
  if (terminalReason === 'model_error') return 'model_error';
  if (terminalReason === 'image_error') return 'image_error';
  if (terminalReason === 'blocking_limit') return 'quota_exhausted';
  if (terminalReason === 'max_turns') return 'max_turns';
  if (terminalReason === 'budget_exhausted') return 'budget_exhausted';
  if (typeof error === 'string' && /SIGTERM|SIGKILL|SIGINT|process terminated|AbortError/i.test(error)) {
    return 'runtime_exit';
  }
  return 'runtime_error';
}

function looksLikeQuotaError(error: string | null | undefined): boolean {
  return typeof error === 'string' && /5-hour limit|5 hour limit|usage limit|quota|额度|rate limit/i.test(error);
}

function looksLikeQuotaWindow(error: string | null | undefined): boolean {
  return typeof error === 'string' && /5-hour limit|5 hour limit/i.test(error);
}

function normalizeResetAt(value: number | null | undefined): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function sanitizeTerminalMessage(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const singleLine = value.replace(/\s+/g, ' ').trim();
  if (!singleLine) return undefined;
  return singleLine.length > MAX_TERMINAL_MESSAGE_CHARS
    ? `${singleLine.slice(0, MAX_TERMINAL_MESSAGE_CHARS)}…`
    : singleLine;
}

function formatLocalClockTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return date.toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return '';
  }
}
