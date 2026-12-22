import type { SessionMetadata } from '@/api/sessionClient';
import type { MatterRecord, MatterSourceAnchor } from '../../../shared/types/matter';
import { stripSystemWrapper } from '../../../shared/sessionTitle';
import { excludedHistory } from './recovery';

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

export function projectTitle(m: MatterRecord, roots: number, fallback = '') {
  if (m.confidenceTier !== 'candidate' || m.hostAutoTitle !== true || m.lockedFields.includes('title'))
    return m.title;
  return cleanTitle(roots > 1 ? m.sourceAnchor.quote : m.title) || fallback;
}
export function safeDesktop(s: SessionMetadata) {
  return (
    !excludedHistory(s) &&
    !s.cronTaskId &&
    !s.systemMaintenanceKind &&
    !s.sessionKind &&
    (!s.source || s.source === 'desktop') &&
    s.origin?.kind === 'desktop' &&
    /^(launcher_input|agent_card|new_chat_button|assistant|agent_setup|floating_ball|session_fork|cmd_k)$/.test(
      s.origin.surface,
    ) &&
    !/^\s*<(?:system-reminder|CRON_TASK|agenteam-session-event|heartbeat)/i.test(
      s.lastMessagePreview || s.title,
    )
  );
}
export function desktopRows(rows: readonly SessionMetadata[]) {
  return rows
    .filter((s) => safeDesktop(s) && cleanTitle(s.title) && Number.isFinite(Date.parse(s.lastActiveAt)))
    .sort((a, b) => Date.parse(b.lastActiveAt) - Date.parse(a.lastActiveAt))
    .slice(0, 5);
}
export function isLive(m: MatterRecord) {
  return (
    m.confidenceTier === 'candidate' &&
    m.status === 'in_progress' &&
    !m.hostBlocked &&
    (m.hostGoalActive || (m.pendingDelegations ?? 0) > 0)
  );
}
