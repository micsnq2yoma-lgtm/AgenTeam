import type { SessionMessage } from '../types/session';
import {
  LOCAL_COMMAND_OUTPUT_TAG,
  SESSION_EVENT_TAG,
  SPACE_ISSUE_CONTEXT_TAG,
  parseLeadingSystemReminder,
} from '../../shared/systemReminder';
import {
  normalizeSessionOrigin,
  type SessionOrigin,
} from '../../shared/session-origin';

export const CLIENT_HISTORY_AUXILIARY_MAX_BYTES = 256 * 1024;
const MAX_JSON_SHRINK_DEPTH = 8;
const LEGACY_OMITTED_ARRAY_ITEMS_PATTERN = /^\[history display truncated: omitted (\d+) array items\]$/;

interface StructuredShrinkLimits {
  thinkingBytes: number;
  toolStringBytes: number;
  parsedInputStringBytes: number;
  rawToolStringBytes: number;
  jsonArrayItems: number;
  omitDuplicateInput: boolean;
  minimalToolDetails: boolean;
}

const STRUCTURED_SHRINK_PASSES: StructuredShrinkLimits[] = [
  {
    thinkingBytes: 8 * 1024,
    toolStringBytes: 2 * 1024,
    parsedInputStringBytes: 2 * 1024,
    rawToolStringBytes: 4 * 1024,
    jsonArrayItems: 80,
    omitDuplicateInput: true,
    minimalToolDetails: false,
  },
  {
    thinkingBytes: 2 * 1024,
    toolStringBytes: 768,
    parsedInputStringBytes: 768,
    rawToolStringBytes: 1024,
    jsonArrayItems: 40,
    omitDuplicateInput: true,
    minimalToolDetails: false,
  },
  {
    thinkingBytes: 1024,
    toolStringBytes: 256,
    parsedInputStringBytes: 256,
    rawToolStringBytes: 384,
    jsonArrayItems: 20,
    omitDuplicateInput: true,
    minimalToolDetails: false,
  },
  {
    thinkingBytes: 512,
    toolStringBytes: 192,
    parsedInputStringBytes: 192,
    rawToolStringBytes: 256,
    jsonArrayItems: 12,
    omitDuplicateInput: true,
    minimalToolDetails: true,
  },
];

function utf8Size(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function sliceUtf8(value: string, maxBytes: number, fromEnd = false): string {
  if (maxBytes <= 0 || value.length === 0) return '';
  if (utf8Size(value) <= maxBytes) return value;

  let lo = 0;
  let hi = value.length;
  let best = 0;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = fromEnd ? value.slice(value.length - mid) : value.slice(0, mid);
    if (utf8Size(candidate) <= maxBytes) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return fromEnd ? value.slice(value.length - best) : value.slice(0, best);
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function truncateStringForHistory(value: string, maxBytes: number): string {
  const size = utf8Size(value);
  if (size <= maxBytes) return value;

  const marker = `\n\n... [history display truncated: original ${formatBytes(size)}; full content is preserved in the local session file]`;
  const markerBytes = utf8Size(marker);
  const headBytes = Math.max(0, maxBytes - markerBytes);
  return `${sliceUtf8(value, headBytes)}${marker}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStructuredBlockArray(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value)
    && value.length > 0
    && value.every((block) => isRecord(block) && typeof block.type === 'string');
}

function parseStructuredBlocks(content: string): Record<string, unknown>[] | null {
  if (!content.startsWith('[') || !content.includes('"type"')) return null;
  try {
    const parsed = JSON.parse(content) as unknown;
    return isStructuredBlockArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractTextPreview(content: string, maxLen: number): string {
  const blocks = parseStructuredBlocks(content);
  if (blocks) {
    return blocks
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text as string)
      .join('')
      .slice(0, maxLen);
  }
  return content.slice(0, maxLen);
}

export function resolveVisibleUserTurnText(text: string): string | null {
  const reminder = parseLeadingSystemReminder(text);
  if (!reminder.hasReminder) {
    return text;
  }
  if (reminder.visibleText) return reminder.visibleText;
  return null;
}

/**
 * Whether a persisted user row represents a human-authored query. This is for
 * Memory and human-query analytics only; Session activity/recency is owned by
 * the admitted turn lifecycle and must not use this classifier.
 */
export function isHumanUserMessage(
  message: Pick<SessionMessage, 'content' | 'attachments'>,
  origin?: SessionOrigin,
): boolean {
  const reminder = parseLeadingSystemReminder(message.content);
  if (
    reminder.kind === 'MEMORY_UPDATE'
    || reminder.kind === 'HEARTBEAT'
    || reminder.kind === 'CRON_TASK'
    || reminder.kind === SPACE_ISSUE_CONTEXT_TAG
    || reminder.kind === LOCAL_COMMAND_OUTPUT_TAG
    || reminder.kind === SESSION_EVENT_TAG
  ) {
    return false;
  }
  const normalizedOrigin = normalizeSessionOrigin(origin);
  const hasKnownOrigin = Boolean(
    normalizedOrigin
    && (normalizedOrigin.kind !== 'unknown' || normalizedOrigin.surface !== 'unknown'),
  );
  if (hasKnownOrigin) {
    if (
      normalizedOrigin!.kind === 'automation'
      || normalizedOrigin!.kind === 'registered-agent'
      || normalizedOrigin!.kind === 'session-inbox'
      || normalizedOrigin!.surface === 'memory_update'
      || normalizedOrigin!.surface === 'channel_heartbeat'
    ) return false;
  }

  const hasVisibleText = reminder.hasReminder
    ? reminder.visibleText.trim().length > 0
    : message.content.trim().length > 0;
  return hasVisibleText || Boolean(message.attachments?.length);
}

export function resolveLastVisibleTurnPreview(
  messages: Pick<SessionMessage, 'role' | 'content'>[],
  maxLen = 60,
): { found: boolean; preview?: string } {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'user') continue;
    const reminder = parseLeadingSystemReminder(msg.content);
    if (reminder.kind === LOCAL_COMMAND_OUTPUT_TAG || reminder.kind === SESSION_EVENT_TAG) continue;
    const visibleText = reminder.hasReminder ? reminder.visibleText || null : msg.content;
    if (visibleText === null) continue;
    const preview = extractTextPreview(visibleText, maxLen).trim();
    if (!preview) continue;
    return {
      found: true,
      preview,
    };
  }

  return { found: false };
}

function shrinkJsonValueForHistory(value: unknown, maxStringBytes: number, maxArrayItems: number, depth = 0): unknown {
  if (typeof value === 'string') {
    return truncateStringForHistory(value, maxStringBytes);
  }
  if (typeof value !== 'object' || value === null) return value;

  if (depth >= MAX_JSON_SHRINK_DEPTH) {
    return '[history display truncated: nested value too deep; full content is preserved in the local session file]';
  }

  if (Array.isArray(value)) {
    const items = value
      .slice(0, maxArrayItems)
      .map((item) => shrinkJsonValueForHistory(item, maxStringBytes, maxArrayItems, depth + 1));
    if (value.length > maxArrayItems) {
      items.push(`[history display truncated: omitted ${value.length - maxArrayItems} array items]`);
    }
    return items;
  }

  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    output[key] = shrinkJsonValueForHistory(child, maxStringBytes, maxArrayItems, depth + 1);
  }
  return output;
}

function shrinkJsonStringForHistory(value: string, maxStringBytes: number, maxArrayItems: number, rawStringBytes: number): string {
  // Plain tool output often cannot start a JSON value. Avoid throwing on every pass.
  if (!/^[\x20\t\r\n]*[{"[\-0-9tfn]/.test(value)) {
    return truncateStringForHistory(value, rawStringBytes);
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return JSON.stringify(shrinkJsonValueForHistory(parsed, maxStringBytes, maxArrayItems), null, 2);
  } catch {
    return truncateStringForHistory(value, rawStringBytes);
  }
}

function parsePositiveInt(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function extractLegacyOmittedCount(value: unknown): number {
  if (typeof value !== 'string') return 0;
  const match = LEGACY_OMITTED_ARRAY_ITEMS_PATTERN.exec(value.trim());
  if (!match) return 0;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function selectRetainedSubagentCallIndices(
  calls: Record<string, unknown>[],
  maxItems: number,
): number[] {
  if (maxItems <= 0 || calls.length === 0) return [];
  if (calls.length <= maxItems) {
    return calls.map((_, index) => index);
  }

  const activeIndices: number[] = [];
  for (let i = 0; i < calls.length; i++) {
    if (calls[i].isLoading === true) {
      activeIndices.push(i);
    }
  }

  if (activeIndices.length >= maxItems) {
    return activeIndices.slice(activeIndices.length - maxItems);
  }

  const selected = new Set<number>(activeIndices);
  const remaining = maxItems - selected.size;
  const tailQuota = Math.max(1, Math.ceil(remaining * 0.75));
  let tailAdded = 0;

  for (let i = calls.length - 1; i >= 0 && tailAdded < tailQuota; i--) {
    if (!selected.has(i)) {
      selected.add(i);
      tailAdded++;
    }
  }

  const headQuota = remaining - tailAdded;
  let headAdded = 0;
  for (let i = 0; i < calls.length && headAdded < headQuota; i++) {
    if (!selected.has(i)) {
      selected.add(i);
      headAdded++;
    }
  }

  return [...selected].sort((a, b) => a - b);
}

function shrinkSubagentCallForHistory(
  call: Record<string, unknown>,
  limits: StructuredShrinkLimits,
): Record<string, unknown> {
  const output: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(call)) {
    // Preserve stable identity and lifecycle fields intact.
    if (
      key === 'id'
      || key === 'name'
      || key === 'isLoading'
      || key === 'isError'
      || key === 'isStopped'
      || key === 'isFailed'
      || key === 'streamIndex'
    ) {
      output[key] = value;
      continue;
    }

    if (limits.minimalToolDetails && (key === 'input' || key === 'parsedInput' || key === 'inputJson')) {
      continue;
    }

    if (limits.omitDuplicateInput && key === 'input' && typeof call.inputJson === 'string') {
      continue;
    }

    if (key === 'result' || key === 'inputJson') {
      output[key] = typeof value === 'string'
        ? shrinkJsonStringForHistory(value, limits.toolStringBytes, limits.jsonArrayItems, limits.rawToolStringBytes)
        : shrinkJsonValueForHistory(value, limits.toolStringBytes, limits.jsonArrayItems);
      continue;
    }

    if (key === 'parsedInput' || key === 'input') {
      output[key] = shrinkJsonValueForHistory(value, limits.parsedInputStringBytes, limits.jsonArrayItems);
      continue;
    }

    if (typeof value === 'string') {
      output[key] = truncateStringForHistory(value, limits.rawToolStringBytes);
    } else if (typeof value === 'object' && value !== null) {
      output[key] = shrinkJsonValueForHistory(value, limits.toolStringBytes, limits.jsonArrayItems);
    } else {
      output[key] = value;
    }
  }

  return output;
}

function shrinkSubagentCallsForHistory(
  value: unknown,
  existingOmitted: unknown,
  limits: StructuredShrinkLimits,
): { calls: Record<string, unknown>[]; omittedCount: number } {
  const baseOmitted = parsePositiveInt(existingOmitted);
  if (!Array.isArray(value)) {
    return { calls: [], omittedCount: baseOmitted };
  }

  const validCalls: Record<string, unknown>[] = [];
  let legacyOmitted = 0;

  for (const entry of value) {
    if (isRecord(entry)) {
      validCalls.push(entry);
    } else {
      legacyOmitted += extractLegacyOmittedCount(entry);
    }
  }

  const retainedIndices = selectRetainedSubagentCallIndices(validCalls, limits.jsonArrayItems);
  const calls = retainedIndices.map((index) => shrinkSubagentCallForHistory(validCalls[index], limits));
  const omittedCount = baseOmitted + legacyOmitted + (validCalls.length - calls.length);

  return { calls, omittedCount };
}

function shrinkToolForHistory(tool: Record<string, unknown>, limits: StructuredShrinkLimits): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  const hasSubagentCalls = 'subagentCalls' in tool;

  for (const [key, value] of Object.entries(tool)) {
    if (key === 'id' || key === 'name') {
      output[key] = value;
      continue;
    }

    if (key === 'subagentCallsOmittedCount') {
      if (!hasSubagentCalls) {
        const preserved = parsePositiveInt(value);
        if (preserved > 0) output[key] = preserved;
      }
      continue;
    }

    if (key === 'subagentCalls') {
      const { calls, omittedCount } = shrinkSubagentCallsForHistory(
        value,
        tool.subagentCallsOmittedCount,
        limits,
      );
      output.subagentCalls = calls;
      if (omittedCount > 0) {
        output.subagentCallsOmittedCount = omittedCount;
      }
      continue;
    }

    if (limits.minimalToolDetails && (key === 'input' || key === 'parsedInput' || key === 'inputJson')) {
      continue;
    }

    if (limits.omitDuplicateInput && key === 'input' && typeof tool.inputJson === 'string') {
      continue;
    }

    if (key === 'result' || key === 'inputJson') {
      output[key] = typeof value === 'string'
        ? shrinkJsonStringForHistory(value, limits.toolStringBytes, limits.jsonArrayItems, limits.rawToolStringBytes)
        : shrinkJsonValueForHistory(value, limits.toolStringBytes, limits.jsonArrayItems);
      continue;
    }

    if (key === 'parsedInput' || key === 'input') {
      output[key] = shrinkJsonValueForHistory(value, limits.parsedInputStringBytes, limits.jsonArrayItems);
      continue;
    }

    if (typeof value === 'string') {
      output[key] = truncateStringForHistory(value, limits.rawToolStringBytes);
    } else if (typeof value === 'object' && value !== null) {
      output[key] = shrinkJsonValueForHistory(value, limits.toolStringBytes, limits.jsonArrayItems);
    } else {
      output[key] = value;
    }
  }

  return output;
}

/** Count compact JSON array punctuation and escaped UTF-8 exactly. Stop a
 * failing pass before allocating or shrinking the remaining blocks. */
function fitHistoryBlocks(
  blocks: Record<string, unknown>[],
  limits?: StructuredShrinkLimits,
): Record<string, unknown>[] | null {
  const output: Record<string, unknown>[] | undefined = limits ? [] : undefined;
  let bytes = 2; // []
  for (const original of blocks) {
    const block = limits ? { ...original } : original;
    if (limits && typeof block.thinking === 'string') {
      block.thinking = truncateStringForHistory(block.thinking, limits.thinkingBytes);
    }
    if (limits && isRecord(block.tool)) {
      block.tool = shrinkToolForHistory(block.tool, limits);
    }
    if (typeof block.text !== 'string') {
      if (bytes > 2) bytes++; // comma between auxiliary blocks
      bytes += utf8Size(JSON.stringify(block));
      if (bytes > CLIENT_HISTORY_AUXILIARY_MAX_BYTES) return null;
    }
    output?.push(block);
  }
  return output ?? blocks;
}

function shrinkStructuredContentForClient(content: string): string | null {
  const blocks = parseStructuredBlocks(content);
  if (!blocks) return null;

  // The budget belongs to auxiliary history, never to user-visible prose.
  if (fitHistoryBlocks(blocks)) return content;
  // Only thinking and tool fields change before the minimal fallback.
  if (blocks.some(b => typeof b.text !== 'string' && (typeof b.thinking === 'string' || isRecord(b.tool)))) {
    for (const limits of STRUCTURED_SHRINK_PASSES) {
      const shrunk = fitHistoryBlocks(blocks, limits);
      if (shrunk) return JSON.stringify(shrunk);
    }
  }

  const minimalBlocks = blocks.map((block) => {
    if (typeof block.text === 'string') return block;
    const output: Record<string, unknown> = {
      type: block.type,
      ...(typeof block.id === 'string' ? { id: block.id } : {}),
    };
    if (typeof block.thinking === 'string') {
      output.thinking = truncateStringForHistory(block.thinking, 512);
      output.isComplete = block.isComplete;
      output.thinkingDurationMs = block.thinkingDurationMs;
    }
    if (isRecord(block.tool)) {
      const tool: Record<string, unknown> = {};
      for (const key of ['id', 'name', 'isLoading', 'isError', 'isStopped', 'isFailed', 'streamIndex', 'subagentLifecycle']) {
        if (key in block.tool) tool[key] = block.tool[key];
      }
      if (typeof block.tool.result === 'string') {
        tool.result = truncateStringForHistory(block.tool.result, 256);
      }
      if (Array.isArray(block.tool.subagentCalls) || parsePositiveInt(block.tool.subagentCallsOmittedCount) > 0) {
        const rawCalls = Array.isArray(block.tool.subagentCalls) ? block.tool.subagentCalls : [];
        const validCalls: Record<string, unknown>[] = [];
        let legacyOmitted = 0;
        for (const entry of rawCalls) {
          if (isRecord(entry)) validCalls.push(entry);
          else legacyOmitted += extractLegacyOmittedCount(entry);
        }
        const latestRunning = [...validCalls].reverse().find((call) => call.isLoading === true);
        const kept = latestRunning ? [{
          ...(typeof latestRunning.id === 'string' ? { id: latestRunning.id } : {}),
          ...(typeof latestRunning.name === 'string' ? { name: latestRunning.name } : {}),
          isLoading: true,
          ...(typeof latestRunning.isError === 'boolean' ? { isError: latestRunning.isError } : {}),
        }] : [];
        const omittedCount = parsePositiveInt(block.tool.subagentCallsOmittedCount)
          + legacyOmitted
          + (validCalls.length - kept.length);
        if (kept.length > 0) tool.subagentCalls = kept;
        if (omittedCount > 0) tool.subagentCallsOmittedCount = omittedCount;
      }
      output.tool = tool;
    }
    return output;
  });

  if (fitHistoryBlocks(minimalBlocks)) return JSON.stringify(minimalBlocks);
  return JSON.stringify(capBlockCountForHistory(minimalBlocks, CLIENT_HISTORY_AUXILIARY_MAX_BYTES));
}

/** Keep head/tail auxiliary blocks, and EVERY prose block at its original position. */
function capBlockCountForHistory(
  blocks: Record<string, unknown>[],
  maxBytes: number,
): Record<string, unknown>[] {
  const auxiliary = blocks.flatMap((block, index) => typeof block.text === 'string' ? [] : [index]);
  const retained = new Set<number>();
  let used = 2;
  let lo = 0;
  let hi = auxiliary.length - 1;
  let takeHead = true;
  while (lo <= hi) {
    const index = auxiliary[takeHead ? lo : hi];
    const cost = utf8Size(JSON.stringify(blocks[index])) + 1;
    if (used + cost > Math.floor(maxBytes * 0.9)) break;
    used += cost;
    retained.add(index);
    if (takeHead) lo++; else hi--;
    takeHead = !takeHead;
  }
  const omitted = auxiliary.length - retained.size;
  let marked = false;
  return blocks.flatMap((block, index) => {
    if (typeof block.text === 'string' || retained.has(index)) return [block];
    if (marked) return [];
    marked = true;
    return [{
      type: 'text',
      text: `\n... [history display truncated: ${omitted} auxiliary blocks omitted; full content is preserved in the local session file] ...\n`,
    }];
  });
}

export function shrinkSessionMessageForClient(message: SessionMessage): SessionMessage {
  const size = utf8Size(message.content);
  if (size <= CLIENT_HISTORY_AUXILIARY_MAX_BYTES) return message;

  const structuredContent = shrinkStructuredContentForClient(message.content);
  const content = structuredContent ?? message.content;

  return { ...message, content };
}

export function shrinkSessionMessagesForClient(messages: SessionMessage[]): SessionMessage[] {
  return messages.map(shrinkSessionMessageForClient);
}

/** Same auxiliary projection as REST, preserving the legacy string/array shape. */
export function shrinkReplayContentForClient(content: string | unknown[]): string | unknown[] {
  const serialized = typeof content === 'string' ? content : JSON.stringify(content);
  if (utf8Size(serialized) <= CLIENT_HISTORY_AUXILIARY_MAX_BYTES) return content;
  const shrunk = shrinkStructuredContentForClient(serialized);
  if (shrunk === null || shrunk === serialized) return content;
  return typeof content === 'string' ? shrunk : JSON.parse(shrunk) as unknown[];
}
