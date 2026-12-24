import type { ContentBlock } from '@/types/chat';
import {
  getSubagentContainerDurationMs,
  getSubagentContainerLifecycleStatus,
  isSubagentContainerRunning,
} from '@/components/tools/subagentActivity';
import { isSubagentContainerTool } from '@/components/tools/toolBadgeConfig';

export function isProcessBlockError(block: ContentBlock): boolean {
  if (block.type === 'thinking') {
    return Boolean(block.isFailed);
  }
  if (block.type !== 'tool_use' && block.type !== 'server_tool_use') {
    return false;
  }
  const tool = block.tool;
  if (!tool) return false;
  const isTaskTool = block.type === 'tool_use' && Boolean(tool.name) && isSubagentContainerTool(tool.name);
  const subagentStatus = isTaskTool ? getSubagentContainerLifecycleStatus(tool) : null;
  const status = tool.resultMeta?.status;
  return Boolean(
    tool.isError
    || tool.isFailed
    || status === 'declined'
    || subagentStatus === 'failed',
  );
}

export function isProcessBlockPending(block: ContentBlock): boolean {
  if (block.type !== 'tool_use' && block.type !== 'server_tool_use') return false;
  return block.tool?.resultMeta?.status === 'pending' && block.tool?.isLoading === true;
}

export function isProcessBlockStopped(block: ContentBlock): boolean {
  if (block.type === 'thinking') return Boolean(block.isStopped);
  if (block.type !== 'tool_use' && block.type !== 'server_tool_use') return false;
  const tool = block.tool;
  if (!tool) return false;
  const isTaskTool = block.type === 'tool_use' && Boolean(tool.name) && isSubagentContainerTool(tool.name);
  const subagentStatus = isTaskTool ? getSubagentContainerLifecycleStatus(tool) : null;
  return Boolean(tool.isStopped || subagentStatus === 'interrupted');
}

export function isProcessBlockRunning(
  block: ContentBlock,
  isStreaming: boolean,
  isLastBlock: boolean,
): boolean {
  if (!isStreaming) return false;
  if (block.type === 'thinking') {
    return block.isComplete !== true;
  }
  if (block.type === 'server_tool_use') {
    return Boolean(block.tool?.isLoading);
  }
  if (block.type !== 'tool_use' || !block.tool) return false;
  if (isProcessBlockPending(block)) return false;
  const isTaskTool = Boolean(block.tool.name) && isSubagentContainerTool(block.tool.name);
  if (isTaskTool) {
    return isSubagentContainerRunning(block.tool);
  }
  return Boolean(block.tool.isLoading ?? (isLastBlock && block.tool.result === undefined));
}

export function extractProcessErrorReason(block: ContentBlock): string {
  const raw = block.tool?.result;
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const firstLine = raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean) ?? '';
  if (firstLine.length <= 140) return firstLine;
  return `${firstLine.slice(0, 139)}…`;
}

export function computeProcessDurationSec(
  messageDurationMs: number | undefined,
  blocks: readonly ContentBlock[],
): number {
  if (typeof messageDurationMs === 'number' && Number.isFinite(messageDurationMs) && messageDurationMs > 0) {
    return Math.max(1, Math.round(messageDurationMs / 1000));
  }
  let totalMs = 0;
  for (const block of blocks) {
    if (block.type === 'thinking' && typeof block.thinkingDurationMs === 'number') {
      totalMs += Math.max(0, block.thinkingDurationMs);
    } else if (block.type === 'tool_use' && block.tool) {
      const subMs = getSubagentContainerDurationMs(block.tool);
      if (subMs !== null) totalMs += Math.max(0, subMs);
    }
  }
  return totalMs > 0 ? Math.max(1, Math.round(totalMs / 1000)) : 0;
}

export function getEarliestProcessStartMs(blocks: readonly ContentBlock[]): number | null {
  let earliest: number | null = null;
  for (const block of blocks) {
    const candidate =
      block.type === 'thinking'
        ? block.thinkingStartedAt
        : block.tool?.subagentLifecycle?.startedAt ?? block.tool?.taskStartTime;
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
      earliest = earliest === null ? candidate : Math.min(earliest, candidate);
    }
  }
  return earliest;
}
