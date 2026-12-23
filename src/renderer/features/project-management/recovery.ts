import type { SessionData } from '@/api/sessionClient';

function groupEvidence(row: unknown): boolean {
  if (!row || typeof row !== 'object') return true;
  const value = row as { source?: string; sourceType?: string; imGroup?: boolean; groupId?: string;
    sessionKind?: string; origin?: { imGroup?: boolean } };
  return Boolean(value.imGroup || value.groupId || value.origin?.imGroup || value.sessionKind === 'meeting'
    || value.sourceType === 'group' || /group/i.test(value.source ?? ''));
}

export function recoveryAnchor(row: SessionData) {
  if (groupEvidence(row)) return null;
  for (const msg of row.messages) {
    if (groupEvidence(msg) || ('metadata' in msg && msg.metadata && groupEvidence(msg.metadata))) return null;
  }
  for (const msg of [...row.messages].reverse()) {
    if (msg.role !== 'user' || !msg.id?.trim()) continue;
    const content: unknown = msg.content;
    const quote = (typeof content === 'string' ? content : Array.isArray(content)
      ? content.filter(b => b?.type === 'text').map(b => b.text).join('\n') : '').trim().slice(0, 240);
    if (/^<(?:system-reminder|CRON_TASK|agenteam-session-event|heartbeat)/i.test(quote)) continue;
    if (quote) return { messageId: msg.id, turnId: msg.turnId ?? msg.id, quote };
  }
  return null;
}
