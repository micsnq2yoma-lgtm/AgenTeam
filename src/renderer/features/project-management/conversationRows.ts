import type { SessionMetadata } from '@/api/sessionClient';
import type { MatterRecord, MatterSourceAnchor } from '../../../shared/types/matter';
import { stripSystemWrapper } from '../../../shared/sessionTitle';

export interface Draft {
  title: string;
  progress?: string;
  workspaceId?: string;
  owner?: string;
  anchor: MatterSourceAnchor;
}
type DesktopSource =
  | { sourceKind: 'manual'; sessionId?: string }
  | { sourceKind: 'legacy_migration'; legacyId: string; sessionId?: string }
  | { sourceKind: 'goal'; goalId: string; sessionId: string };
export function desktopAnchor(source: DesktopSource): MatterSourceAnchor {
  return { sessionId: '', messageId: '', turnId: '', quote: '', channelKind: 'desktop', ...source };
}

export function cleanTitle(raw: string) {
  const clean =
    stripSystemWrapper(raw ?? '')
      .replace(/<[^>]*>/g, ' ')
      .replace(
        /(?:bearer|password|secret|token|api[_-]?key|密码|密钥)\s*[:=：]?\s*\S+|(?:sk-|gh[pousr]_|github_pat_|eyJ)[\w.-]+/gi,
        ' ',
      )
      .replace(/(?:https?:\/\/|[a-z]:[\\/]|[\\/])\S*|[\w-]{28,}/gi, ' ')
      .replace(/^(?:\s|你好[，,！!]?|麻烦你?|请帮我|帮我|请你?|谢谢)+/u, '')
      .split(/[。！？\n]/)[0]
      ?.trim() ?? '';
  return /[\p{L}\p{N}]/u.test(clean) ? Array.from(clean).slice(0, 26).join('') : '';
}

const comparable = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const sameText = (a: string, b: string) => comparable(a) === comparable(b);

/** Card subtitle: progress, then the original quote; empty when it would only repeat the title. */
export function matterSubtitle({ title, progressSummary, sourceAnchor: { quote } }: MatterRecord) {
  const progress = progressSummary.trim();
  if (progress && !sameText(progress, title)) return progress;
  return sameText(quote, title) || sameText(cleanTitle(quote), title) ? '' : quote.trim();
}

export function candidateSubtitle({ title, sourceAnchor }: MatterRecord) {
  const quote = cleanTitle(sourceAnchor.quote);
  return sameText(quote, title) ? '' : quote;
}

export function projectTitle(m: MatterRecord, roots: number, fallback = '') {
  if (m.confidenceTier !== 'candidate' || m.hostAutoTitle !== true || m.lockedFields.includes('title'))
    return m.title;
  return cleanTitle(roots > 1 ? m.sourceAnchor.quote : m.title) || fallback;
}
export function desktopRows(rows: readonly SessionMetadata[], admitted: ReadonlySet<string>) {
  return rows
    .filter((s) => admitted.has(s.id) && cleanTitle(s.title) && Number.isFinite(Date.parse(s.lastActiveAt)))
    .sort((a, b) => Date.parse(b.lastActiveAt) - Date.parse(a.lastActiveAt))
    .slice(0, 5);
}
