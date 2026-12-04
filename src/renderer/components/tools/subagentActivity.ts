import type { ContentBlock, SubagentToolCall, ToolUseSimple } from '@/types/chat';
import type {
  SubagentLifecycle,
  SubagentLifecycleStatus,
} from '../../../shared/types/subagent-lifecycle';
import { mergeSubagentLifecycleUpdate } from '../../../shared/types/subagent-lifecycle';

/**
 * Tools that render as an expandable sub-agent container (a card holding a nested
 * `subagentCalls` trace). Single source of truth for builtin Task/Agent and
 * Codex CollabAgent spawn cards.
 */
export function isSubagentContainerTool(name: string): boolean {
  return name === 'Task' || name === 'Agent' || name === 'CollabAgent';
}

/**
 * Builtin SDK Task/Agent tools are background by default as of current Agent SDK:
 * omitted `run_in_background` means background; only explicit false means sync.
 * Codex `CollabAgent` is a AgenTeam-normalized external runtime card and keeps
 * its own lifecycle semantics, so it is intentionally excluded here.
 */
export function isBackgroundSubagentTool(
  tool: Pick<ToolUseSimple, 'name' | 'parsedInput'> | null | undefined,
): boolean {
  if (!tool || (tool.name !== 'Task' && tool.name !== 'Agent')) return false;
  const input = tool.parsedInput as { run_in_background?: unknown } | undefined;
  return input?.run_in_background !== false;
}

const LEGACY_OMITTED_SUBAGENT_CALLS_PATTERN = /^\[history display truncated: omitted (\d+) array items\]$/;

function parsePositiveSafeInt(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function extractLegacyOmittedSubagentCallsCount(value: unknown): number {
  if (typeof value !== 'string') return 0;
  const match = LEGACY_OMITTED_SUBAGENT_CALLS_PATTERN.exec(value.trim());
  if (!match) return 0;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

export function isValidSubagentCall(value: unknown): value is SubagentToolCall {
  return typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && typeof (value as { name?: unknown }).name === 'string'
    && (value as { name: string }).name.trim().length > 0;
}

export interface SanitizedSubagentCalls {
  calls: SubagentToolCall[];
  omittedCount: number;
  droppedInvalidCount: number;
}

/**
 * Filter malformed entries (e.g. legacy truncation sentinel strings, nulls,
 * or objects missing a valid `name`) out of `subagentCalls`, while preserving
 * both structured `subagentCallsOmittedCount` and any omitted count encoded in
 * legacy sentinel strings so users still see that records were truncated.
 */
export function sanitizeSubagentCalls(
  tool: Pick<ToolUseSimple, 'subagentCalls' | 'subagentCallsOmittedCount'> | null | undefined,
): SanitizedSubagentCalls {
  const explicitOmitted = parsePositiveSafeInt(tool?.subagentCallsOmittedCount);
  const rawCalls = tool?.subagentCalls as unknown;
  if (!Array.isArray(rawCalls)) {
    return { calls: [], omittedCount: explicitOmitted, droppedInvalidCount: 0 };
  }

  const calls: SubagentToolCall[] = [];
  let legacyOmitted = 0;
  let droppedInvalidCount = 0;

  for (const entry of rawCalls) {
    if (isValidSubagentCall(entry)) {
      calls.push(entry);
      continue;
    }
    const parsedLegacy = extractLegacyOmittedSubagentCallsCount(entry);
    if (parsedLegacy > 0) {
      legacyOmitted += parsedLegacy;
    } else {
      droppedInvalidCount++;
    }
  }

  return {
    calls,
    omittedCount: explicitOmitted + legacyOmitted,
    droppedInvalidCount,
  };
}

export function getSubagentCallTotalCount(
  tool: Pick<ToolUseSimple, 'subagentCalls' | 'subagentCallsOmittedCount'> | null | undefined,
): number {
  const { calls, omittedCount } = sanitizeSubagentCalls(tool);
  return calls.length + omittedCount;
}

export function isSubagentCallRunning(call: Pick<SubagentToolCall, 'isLoading'> | null | undefined): boolean {
  return typeof call === 'object' && call !== null && call.isLoading === true;
}

export function hasRunningSubagentCall(tool: Pick<ToolUseSimple, 'subagentCalls' | 'subagentCallsOmittedCount'> | null | undefined): boolean {
  return sanitizeSubagentCalls(tool).calls.some(isSubagentCallRunning);
}

/**
 * A container is active while either the parent tool itself is still executing
 * or a nested sub-agent trace entry is still streaming. This distinction matters
 * for Codex: `spawnAgent` completes as soon as the child thread is created, but
 * the child thread can keep producing nested tools for minutes afterward.
 */
export function isSubagentContainerRunning(tool: Pick<ToolUseSimple, 'name' | 'isLoading' | 'result' | 'subagentCalls' | 'subagentLifecycle'> | null | undefined): boolean {
  if (!tool || !isSubagentContainerTool(tool.name)) return false;
  if (tool.subagentLifecycle) {
    return tool.subagentLifecycle.status === 'running';
  }
  return (tool.isLoading === true && !tool.result) || hasRunningSubagentCall(tool);
}

export function getSubagentContainerLifecycleStatus(
  tool: Pick<ToolUseSimple, 'name' | 'subagentLifecycle'> | null | undefined,
): SubagentLifecycleStatus | null {
  if (!tool || !isSubagentContainerTool(tool.name)) return null;
  return tool.subagentLifecycle?.status ?? null;
}

export function getSubagentContainerDurationMs(
  tool: Pick<ToolUseSimple, 'name' | 'subagentLifecycle'> | null | undefined,
  now = Date.now(),
): number | null {
  const lifecycle = tool && isSubagentContainerTool(tool.name) ? tool.subagentLifecycle : undefined;
  if (!lifecycle) return null;
  if (lifecycle.timingVerified === false) return null;
  const end = lifecycle.status === 'running' ? now : lifecycle.finishedAt ?? lifecycle.startedAt;
  return Math.max(0, end - lifecycle.startedAt);
}

/**
 * Apply one monotonic lifecycle update to the shared Renderer content shape.
 * Consumers retain ownership of their message state; this helper only keeps
 * Tab and Companion projection semantics identical.
 */
export function applySubagentLifecycleToContent(
  content: ContentBlock[],
  parentToolUseId: string,
  lifecycle: SubagentLifecycle,
): ContentBlock[] | null {
  const index = content.findIndex(
    block => block.type === 'tool_use' && block.tool?.id === parentToolUseId,
  );
  if (index === -1) return null;
  const block = content[index];
  if (block.type !== 'tool_use' || !block.tool) return null;
  const current = block.tool.subagentLifecycle;
  const next = mergeSubagentLifecycleUpdate(current, lifecycle);
  if (next === current) return content;
  const updated = [...content];
  updated[index] = {
    ...block,
    tool: {
      ...block.tool,
      subagentLifecycle: next,
    },
  };
  return updated;
}
