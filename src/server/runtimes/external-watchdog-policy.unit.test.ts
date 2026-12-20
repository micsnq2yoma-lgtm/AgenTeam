import { describe, expect, it } from 'vitest';

import {
  CODEX_LONG_CONTEXT_MAX_TIMEOUT_MS,
  CODEX_LONG_CONTEXT_MIN_TIMEOUT_MS,
  EXTERNAL_WATCHDOG_ACTIVE_TOOL_TIMEOUT_MS,
  EXTERNAL_WATCHDOG_DEFAULT_TIMEOUT_MS,
  EXTERNAL_WATCHDOG_LONG_RUNNING_MAX_TIMEOUT_MS,
  EXTERNAL_WATCHDOG_TIMER_DEFAULT_TIMEOUT_MS,
  EXTERNAL_WATCHDOG_TIMER_GRACE_MS,
  EXTERNAL_WATCHDOG_TIMER_MAX_TIMEOUT_MS,
  estimatedContextTokensFromMessages,
  externalRuntimeWatchdogTimeoutMs,
  formatExternalWatchdogTimeoutError,
  resolveExternalWatchdogBudget,
  watchdogContextTokens,
} from './external-watchdog-policy';

describe('externalRuntimeWatchdogTimeoutMs', () => {
  it('keeps the default timeout for non-Codex runtimes', () => {
    expect(externalRuntimeWatchdogTimeoutMs('claude-code', { inputTokens: 8_000_000, outputTokens: 0 })).toBe(
      EXTERNAL_WATCHDOG_DEFAULT_TIMEOUT_MS,
    );
  });

  it('keeps the default timeout for small Codex contexts', () => {
    expect(externalRuntimeWatchdogTimeoutMs('codex', { inputTokens: 999_999, outputTokens: 0 })).toBe(
      EXTERNAL_WATCHDOG_DEFAULT_TIMEOUT_MS,
    );
  });

  it('uses a larger minimum timeout for million-token Codex contexts', () => {
    expect(externalRuntimeWatchdogTimeoutMs('codex', { inputTokens: 1_000_000, outputTokens: 0 })).toBe(
      CODEX_LONG_CONTEXT_MIN_TIMEOUT_MS,
    );
  });

  it('scales Codex timeout with multi-million token contexts and caps it', () => {
    expect(externalRuntimeWatchdogTimeoutMs('codex', { inputTokens: 6_514_414, outputTokens: 0 })).toBe(
      45 * 60 * 1000,
    );
    expect(externalRuntimeWatchdogTimeoutMs('codex', { inputTokens: 20_000_000, outputTokens: 0 })).toBe(
      CODEX_LONG_CONTEXT_MAX_TIMEOUT_MS,
    );
  });
});

// observedContextTokens / resolveContextOccupancyTokens moved to
// src/server/utils/context-occupancy.{ts,unit.test.ts} — they are consumed by
// BOTH runtime families, not just the external watchdog (cross-review 0.2.32).

describe('estimatedContextTokensFromMessages', () => {
  it('estimates pre-usage context size from persisted message content and the new turn text', () => {
    expect(estimatedContextTokensFromMessages([
      { content: 'a'.repeat(16) },
      { content: '界'.repeat(4) },
    ], 'b'.repeat(4))).toBe(8);
  });
});

describe('watchdogContextTokens', () => {
  it('prefers the adapter-reported current window over a 624M session-lifetime usage total', () => {
    expect(watchdogContextTokens({
      contextTokens: 180_000,
      turnUsage: { inputTokens: 624_000_000, outputTokens: 0 },
    })).toBe(180_000);
  });

  it('falls back to the current turn usage (input+cache) and the byte estimate', () => {
    expect(watchdogContextTokens({
      turnUsage: { inputTokens: 1_000, cacheReadTokens: 2_000, outputTokens: 5 },
    })).toBe(3_000);
    expect(watchdogContextTokens({
      turnUsage: { inputTokens: 1_000, outputTokens: 0 },
      estimatedInputTokens: 4_000,
    })).toBe(4_000);
  });

  it('returns zero when no current-window source exists, never a lifetime aggregate', () => {
    expect(watchdogContextTokens({})).toBe(0);
    expect(watchdogContextTokens({ contextTokens: 0, turnUsage: null })).toBe(0);
  });
});

describe('resolveExternalWatchdogBudget', () => {
  it('keeps the 10-minute default when no tools are active', () => {
    expect(resolveExternalWatchdogBudget('antigravity', null, [])).toEqual({
      timeoutMs: EXTERNAL_WATCHDOG_DEFAULT_TIMEOUT_MS,
      reason: 'default',
    });
  });

  it('disables inactivity timeout for active standard tools like Bash without changing the LLM baseline', () => {
    expect(resolveExternalWatchdogBudget('antigravity', null, [
      { toolUseId: 'bash-1', toolName: 'Bash', startedAt: 1000 },
    ])).toEqual({
      timeoutMs: Number.POSITIVE_INFINITY,
      reason: 'active_tool',
      activeToolName: 'Bash',
    });
    expect(EXTERNAL_WATCHDOG_ACTIVE_TOOL_TIMEOUT_MS).toBe(Number.POSITIVE_INFINITY);
  });

  it('disables inactivity timeout for declared one-shot and recurring timers without a ceiling', () => {
    const twentyMinutesMs = 20 * 60 * 1000;
    expect(resolveExternalWatchdogBudget('antigravity', null, [
      {
        toolUseId: 'sched-1',
        toolName: 'Tool',
        startedAt: 1000,
        hint: { kind: 'timer', durationMs: twentyMinutesMs },
      },
    ])).toEqual({
      timeoutMs: Number.POSITIVE_INFINITY,
      reason: 'declared_timer',
      activeToolName: 'Tool',
    });

    expect(resolveExternalWatchdogBudget('antigravity', null, [
      {
        toolUseId: 'sched-long',
        toolName: 'Tool',
        startedAt: 1000,
        hint: { kind: 'timer', durationMs: 6 * 60 * 60 * 1000 },
      },
    ])).toEqual({
      timeoutMs: Number.POSITIVE_INFINITY,
      reason: 'declared_timer',
      activeToolName: 'Tool',
    });

    expect(resolveExternalWatchdogBudget('antigravity', null, [
      {
        toolUseId: 'sched-cron',
        toolName: 'Tool',
        startedAt: 1000,
        hint: { kind: 'timer', recurring: true },
      },
    ])).toEqual({
      timeoutMs: Number.POSITIVE_INFINITY,
      reason: 'declared_timer',
      activeToolName: 'Tool',
    });
    expect(EXTERNAL_WATCHDOG_TIMER_DEFAULT_TIMEOUT_MS).toBe(Number.POSITIVE_INFINITY);
    expect(EXTERNAL_WATCHDOG_TIMER_MAX_TIMEOUT_MS).toBe(Number.POSITIVE_INFINITY);
    expect(EXTERNAL_WATCHDOG_TIMER_GRACE_MS).toBeGreaterThan(0);
  });

  it('disables inactivity timeout for explicit long_running tool hints without a 2-hour cap', () => {
    expect(resolveExternalWatchdogBudget('claude-code', null, [
      {
        toolUseId: 'build-1',
        toolName: 'Bash',
        startedAt: 1000,
        hint: { kind: 'long_running', maxTimeoutMs: 45 * 60 * 1000 },
      },
    ])).toEqual({
      timeoutMs: Number.POSITIVE_INFINITY,
      reason: 'long_running_tool',
      activeToolName: 'Bash',
    });

    expect(resolveExternalWatchdogBudget('claude-code', null, [
      {
        toolUseId: 'build-huge',
        toolName: 'Bash',
        startedAt: 1000,
        hint: { kind: 'long_running', maxTimeoutMs: 10 * 60 * 60 * 1000 },
      },
    ]).timeoutMs).toBe(Number.POSITIVE_INFINITY);
    expect(EXTERNAL_WATCHDOG_LONG_RUNNING_MAX_TIMEOUT_MS).toBe(Number.POSITIVE_INFINITY);
  });

  it('keeps unlimited budget when tools run under Codex long-context and prioritizes declared_timer metadata', () => {
    expect(resolveExternalWatchdogBudget('codex', { inputTokens: 6_514_414, outputTokens: 0 }, [
      { toolUseId: 'bash-1', toolName: 'Bash', startedAt: 1000 },
    ])).toEqual({
      timeoutMs: Number.POSITIVE_INFINITY,
      reason: 'active_tool',
      activeToolName: 'Bash',
    });

    expect(resolveExternalWatchdogBudget('codex', { inputTokens: 6_514_414, outputTokens: 0 }, [
      { toolUseId: 'bash-1', toolName: 'Bash', startedAt: 1000 },
      { toolUseId: 'sched-1', toolName: 'Tool', startedAt: 2000, hint: { kind: 'timer', durationMs: 50 * 60 * 1000 } },
    ])).toEqual({
      timeoutMs: Number.POSITIVE_INFINITY,
      reason: 'declared_timer',
      activeToolName: 'Tool',
    });
  });
});

describe('formatExternalWatchdogTimeoutError', () => {
  it('keeps the standard message for pure LLM waits and names the tool for tool/timer waits', () => {
    expect(formatExternalWatchdogTimeoutError(10, {
      timeoutMs: EXTERNAL_WATCHDOG_DEFAULT_TIMEOUT_MS,
      reason: 'default',
    })).toBe('External runtime timed out (no activity for 10 minutes). Work did not complete. Continue or retry to resume.');

    expect(formatExternalWatchdogTimeoutError(30, {
      timeoutMs: EXTERNAL_WATCHDOG_ACTIVE_TOOL_TIMEOUT_MS,
      reason: 'active_tool',
      activeToolName: 'Bash',
    })).toBe('External runtime timed out while running tool "Bash" (no activity for 30 minutes). Work did not complete. Continue or retry to resume.');

    expect(formatExternalWatchdogTimeoutError(25, {
      timeoutMs: 25 * 60 * 1000,
      reason: 'declared_timer',
      activeToolName: 'Tool',
    })).toBe('External runtime timed out while waiting on scheduled timer "Tool" (no activity for 25 minutes). Work did not complete. Continue or retry to resume.');
  });
});
