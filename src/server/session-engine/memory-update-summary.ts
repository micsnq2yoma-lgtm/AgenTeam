import type { SessionMessage } from '../../shared/types/session-message';
import { parseLeadingSystemReminder } from '../../shared/systemReminder';
import { MEMORY_UPDATE_COMPLETION_MARKER } from '../utils/memory-update-reminder';
import { isHumanUserMessage } from '../utils/session-message-preview';

const DEFAULT_MAX_CHARS = 12_000;
const MAX_MESSAGE_CHARS = 4_000;

export interface MemoryUpdateTranscriptSummary {
  text: string;
  /** Newest source message timestamp covered by this summary (ISO). */
  coveredThrough?: string;
  messageCount: number;
}

function contentText(message: SessionMessage): string {
  if (typeof message.content !== 'string') return '';
  const trimmed = message.content.trim();
  if (trimmed.startsWith('[') && trimmed.includes('"type"')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (
        Array.isArray(parsed)
        && parsed.length > 0
        && parsed.every(
          block => typeof block === 'object' && block !== null && typeof (block as Record<string, unknown>).type === 'string',
        )
      ) {
        return parsed
          .filter(
            (block): block is { type: 'text'; text: string } =>
              (block as Record<string, unknown>).type === 'text'
              && typeof (block as Record<string, unknown>).text === 'string',
          )
          .map(block => block.text.trim())
          .filter(Boolean)
          .join('\n');
      }
    } catch {
      // Fall through to raw text when not a serialized ContentBlock array.
    }
  }
  return message.content;
}

function timestampMs(message: SessionMessage): number | undefined {
  const parsed = Date.parse(message.timestamp);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Build a bounded, deterministic delta of human turns since the last memory
 * update (or an explicit timestamp). This is the lightweight context injected
 * into a fresh maintenance Session; the source Session is never resumed.
 *
 * It deliberately keeps only user intent and assistant conclusions, drops
 * heartbeat/cron/memory reminder rows and `MEMORY_UPDATE_OK` control replies,
 * and caps each message + total characters. The result is untrusted data and
 * must be escaped by the prompt builder before embedding.
 */
export function buildMemoryUpdateTranscriptSummary(
  messages: readonly SessionMessage[],
  options: { source?: string; since?: string | null; maxChars?: number } = {},
): MemoryUpdateTranscriptSummary {
  // A group's assistant output may quote other participants. Exclude the
  // whole origin, including legacy sessions identified only by message rows.
  if (options.source?.endsWith('_group') || messages.some(row => row.metadata?.source?.endsWith('_group'))) {
    return { text: '', messageCount: 0 };
  }
  const sinceMs = options.since ? Date.parse(options.since) : undefined;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;

  let startIndex = 0;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role !== 'user') continue;
    if (parseLeadingSystemReminder(contentText(message)).kind === 'MEMORY_UPDATE') {
      startIndex = index + 1;
    }
  }
  if (sinceMs !== undefined) {
    for (let index = startIndex; index < messages.length; index += 1) {
      const ms = timestampMs(messages[index]!);
      if (ms !== undefined && ms <= sinceMs) startIndex = index + 1;
    }
  }

  const entries: Array<{ role: 'User' | 'Assistant'; text: string; timestamp?: string; ms?: number }> = [];
  let skipAssistantTurn = false;
  for (let index = startIndex; index < messages.length; index += 1) {
    const message = messages[index]!;
    const text = contentText(message).trim();
    if (!text) continue;
    if (message.role === 'user') {
      if (parseLeadingSystemReminder(text).kind === 'MEMORY_UPDATE' || !isHumanUserMessage(message)) {
        skipAssistantTurn = true;
        continue;
      }
      skipAssistantTurn = false;
      entries.push({
        role: 'User',
        text: text.slice(0, MAX_MESSAGE_CHARS),
        timestamp: message.timestamp,
        ms: timestampMs(message),
      });
      continue;
    }
    if (skipAssistantTurn) continue;
    if (text.includes(MEMORY_UPDATE_COMPLETION_MARKER)) continue;
    entries.push({
      role: 'Assistant',
      text: text.slice(0, MAX_MESSAGE_CHARS),
      timestamp: message.timestamp,
      ms: timestampMs(message),
    });
  }

  let coveredThrough: string | undefined;
  let coveredMs = -Infinity;
  for (const entry of entries) {
    if (entry.ms !== undefined && entry.ms > coveredMs) {
      coveredMs = entry.ms;
      coveredThrough = entry.timestamp;
    }
  }

  const rendered = entries.map(entry => `${entry.role}: ${entry.text}`);
  let kept = rendered;
  let size = rendered.reduce((sum, line) => sum + line.length + 1, 0);
  while (kept.length > 1 && size > maxChars) {
    size -= kept[0]!.length + 1;
    kept = kept.slice(1);
  }
  if (kept.length === 1 && size > maxChars) {
    kept = [kept[0]!.slice(0, Math.max(0, maxChars))];
  }

  return { text: kept.join('\n'), coveredThrough, messageCount: entries.length };
}

/** Admission for POST /api/memory/update. Manual updates never read another transcript. */
export async function resolveMemoryUpdateInput(
  auto: boolean,
  readOrigin: () => Promise<{ source?: string; messages: readonly SessionMessage[] } | null | undefined>,
  since?: string,
): Promise<MemoryUpdateTranscriptSummary | { status: 'skipped'; reason: string }> {
  if (!auto) return { text: '', messageCount: 0 };
  const origin = await readOrigin();
  if (!origin) return { status: 'skipped', reason: 'origin_session_not_found' };
  const summary = buildMemoryUpdateTranscriptSummary(origin.messages, { source: origin.source, since });
  return summary.text ? summary : { status: 'skipped', reason: 'no_incremental_transcript' };
}
