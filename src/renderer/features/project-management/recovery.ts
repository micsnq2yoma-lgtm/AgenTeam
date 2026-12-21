import type { SessionData } from '@/api/sessionClient';
import { isLegacyImChannelSource } from '../../../shared/session-origin';

export function excludedHistory(row: unknown): boolean {
  if (!row || typeof row !== 'object') return true;
  const value = row as { source?: string; sourceType?: string; imGroup?: boolean; groupId?: string;
    sessionKind?: string; origin?: { imGroup?: boolean; kind?: string; surface?: string } };
  return Boolean(value.imGroup || value.groupId || value.origin?.imGroup || value.sessionKind === 'meeting'
    || value.sourceType === 'group' || /group/i.test(value.source ?? '') || isLegacyImChannelSource(value.source)
    || value.origin?.kind === 'agent-channel' || value.origin?.surface === 'channel_message');
}

export function recoveryAnchor(row: SessionData) {
  if (excludedHistory(row)) return null;
  for (const msg of row.messages) {
    if (excludedHistory(msg) || ('metadata' in msg && msg.metadata && excludedHistory(msg.metadata))) return null;
  }
  for (const msg of [...row.messages].reverse()) {
    if (msg.role !== 'user' || !msg.id?.trim()) continue;
    const content: unknown = msg.content;
    const quote = (typeof content === 'string' ? content : Array.isArray(content)
      ? content.filter(b => b?.type === 'text').map(b => b.text).join('\n') : '').trim().slice(0, 240);
    if (quote) return { messageId: msg.id, turnId: msg.turnId ?? msg.id, quote };
  }
  return null;
}
