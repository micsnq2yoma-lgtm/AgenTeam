import type { RuntimeType } from '../../shared/types/runtime';
import type { MessageUsage } from '../types/session';
import { observedContextTokens } from '../utils/context-occupancy';
import type { ToolWatchdogHint } from './types';

export const EXTERNAL_WATCHDOG_DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
export const EXTERNAL_WATCHDOG_ACTIVE_TOOL_TIMEOUT_MS = Number.POSITIVE_INFINITY;
export const EXTERNAL_WATCHDOG_TIMER_GRACE_MS = 5 * 60 * 1000;
export const EXTERNAL_WATCHDOG_TIMER_DEFAULT_TIMEOUT_MS = Number.POSITIVE_INFINITY;
export const EXTERNAL_WATCHDOG_TIMER_MAX_TIMEOUT_MS = Number.POSITIVE_INFINITY;
export const EXTERNAL_WATCHDOG_LONG_RUNNING_MAX_TIMEOUT_MS = Number.POSITIVE_INFINITY;

export const CODEX_LONG_CONTEXT_THRESHOLD_TOKENS = 1_000_000;
export const CODEX_LONG_CONTEXT_MIN_TIMEOUT_MS = 30 * 60 * 1000;
export const CODEX_LONG_CONTEXT_MAX_TIMEOUT_MS = 60 * 60 * 1000;
export const CODEX_LONG_CONTEXT_EXTRA_PER_MILLION_MS = 5 * 60 * 1000;
export const CODEX_WATCHDOG_ESTIMATED_BYTES_PER_TOKEN = 4;

export interface WatchdogContextMessage {
  content: string;
}

export interface ActiveExternalToolWatchdogEntry {
  toolUseId: string;
  toolName: string;
  startedAt: number;
  hint?: ToolWatchdogHint;
}

export type ExternalWatchdogBudgetReason =
  | 'default'
  | 'codex_long_context'
  | 'active_tool'
  | 'declared_timer'
  | 'long_running_tool';

export interface ExternalWatchdogDecision {
  timeoutMs: number;
  reason: ExternalWatchdogBudgetReason;
  activeToolName?: string;
}

export function estimatedContextTokensFromMessages(
  messages: WatchdogContextMessage[],
  extraText = '',
): number {
  let bytes = Buffer.byteLength(extraText, 'utf8');
  for (const message of messages) {
    bytes += Buffer.byteLength(message.content, 'utf8');
  }
  return Math.ceil(bytes / CODEX_WATCHDOG_ESTIMATED_BYTES_PER_TOKEN);
}

function finiteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Current-window occupancy for the watchdog budget and its `[perf]` log.
 *
 * Prefer the runtime's explicit context snapshot (`contextOccupiedTokens`),
 * then the current turn's per-call usage, then the Codex byte estimate. Never
 * fall back to session-lifetime persisted usage totals: those are billing
 * aggregates across every turn and can reach hundreds of millions of tokens,
 * which is not a context-window measurement (observed as `contextTokens=6.24`
 * 亿 in Antigravity). Passing the bogus value also inflated Codex's long-context
 * watchdog scaling.
 */
export function watchdogContextTokens(sources: {
  contextTokens?: number | null;
  turnUsage?: MessageUsage | null;
  estimatedInputTokens?: number | null;
}): number {
  const reported = finiteNonNegative(sources.contextTokens);
  if (reported > 0) return reported;
  return Math.max(
    observedContextTokens(sources.turnUsage),
    finiteNonNegative(sources.estimatedInputTokens),
  );
}

export function externalRuntimeWatchdogTimeoutMs(
  runtimeType: RuntimeType,
  usage: MessageUsage | null | undefined,
): number {
  if (runtimeType !== 'codex') return EXTERNAL_WATCHDOG_DEFAULT_TIMEOUT_MS;

  const tokens = observedContextTokens(usage);
  if (tokens < CODEX_LONG_CONTEXT_THRESHOLD_TOKENS) {
    return EXTERNAL_WATCHDOG_DEFAULT_TIMEOUT_MS;
  }

  const scaledTimeout = EXTERNAL_WATCHDOG_DEFAULT_TIMEOUT_MS
    + Math.ceil(tokens / 1_000_000) * CODEX_LONG_CONTEXT_EXTRA_PER_MILLION_MS;

  return Math.min(
    CODEX_LONG_CONTEXT_MAX_TIMEOUT_MS,
    Math.max(CODEX_LONG_CONTEXT_MIN_TIMEOUT_MS, scaledTimeout),
  );
}

const ACTIVE_TOOL_REASON_PRIORITY: Record<'active_tool' | 'long_running_tool' | 'declared_timer', number> = {
  active_tool: 1,
  long_running_tool: 2,
  declared_timer: 3,
};

function budgetForActiveTool(
  entry: ActiveExternalToolWatchdogEntry,
): { timeoutMs: number; reason: 'active_tool' | 'declared_timer' | 'long_running_tool' } {
  const hint = entry.hint;
  if (hint?.kind === 'timer') {
    return {
      timeoutMs: EXTERNAL_WATCHDOG_TIMER_MAX_TIMEOUT_MS,
      reason: 'declared_timer',
    };
  }

  if (hint?.kind === 'long_running') {
    return {
      timeoutMs: EXTERNAL_WATCHDOG_LONG_RUNNING_MAX_TIMEOUT_MS,
      reason: 'long_running_tool',
    };
  }

  return {
    timeoutMs: EXTERNAL_WATCHDOG_ACTIVE_TOOL_TIMEOUT_MS,
    reason: 'active_tool',
  };
}

/**
 * Resolve the effective inactivity budget for an external runtime turn.
 *
 * Pure LLM waits keep the 10-minute baseline (or Codex >=1M context scaling)
 * so hung streams are still caught promptly. In-flight tools (e.g. Bash,
 * long-running scripts, or declared timers such as Antigravity's `schedule`)
 * have no inactivity timeout cap and revert automatically to the pure LLM
 * baseline once the tool completes.
 */
export function resolveExternalWatchdogBudget(
  runtimeType: RuntimeType,
  usage: MessageUsage | null | undefined,
  activeTools: Iterable<ActiveExternalToolWatchdogEntry> = [],
): ExternalWatchdogDecision {
  const baseTimeoutMs = externalRuntimeWatchdogTimeoutMs(runtimeType, usage);
  let decision: ExternalWatchdogDecision = {
    timeoutMs: baseTimeoutMs,
    reason: baseTimeoutMs > EXTERNAL_WATCHDOG_DEFAULT_TIMEOUT_MS ? 'codex_long_context' : 'default',
  };

  for (const entry of activeTools) {
    const toolBudget = budgetForActiveTool(entry);
    if (toolBudget.timeoutMs > decision.timeoutMs) {
      decision = {
        timeoutMs: toolBudget.timeoutMs,
        reason: toolBudget.reason,
        activeToolName: entry.toolName,
      };
    } else if (toolBudget.timeoutMs === decision.timeoutMs) {
      const currentPriority =
        decision.reason === 'active_tool'
        || decision.reason === 'long_running_tool'
        || decision.reason === 'declared_timer'
          ? ACTIVE_TOOL_REASON_PRIORITY[decision.reason]
          : 0;
      if (ACTIVE_TOOL_REASON_PRIORITY[toolBudget.reason] > currentPriority) {
        decision = {
          timeoutMs: toolBudget.timeoutMs,
          reason: toolBudget.reason,
          activeToolName: entry.toolName,
        };
      }
    }
  }

  return decision;
}

export function formatExternalWatchdogTimeoutError(
  minutes: number,
  decision: ExternalWatchdogDecision,
): string {
  if (decision.activeToolName) {
    if (decision.reason === 'declared_timer') {
      return `External runtime timed out while waiting on scheduled timer "${decision.activeToolName}" (no activity for ${minutes} minutes). Work did not complete. Continue or retry to resume.`;
    }
    return `External runtime timed out while running tool "${decision.activeToolName}" (no activity for ${minutes} minutes). Work did not complete. Continue or retry to resume.`;
  }
  return `External runtime timed out (no activity for ${minutes} minutes). Work did not complete. Continue or retry to resume.`;
}
