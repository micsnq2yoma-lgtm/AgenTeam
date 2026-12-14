import { isLeaderEmployee, type LeaderEmployeeCandidate } from './leaderEmployee';
import type { MeetingMentionTarget } from './types/meeting';

export const MEETING_ALL_MENTION_TOKEN = '@所有人';
export const MEETING_EUNUCH_MENTION_TOKEN = '@公公（会议助理）';
export const MEETING_ASSISTANT_MENTION_TOKEN = '@会议助理';
export const MAX_MEETING_MENTIONS_PER_MESSAGE = 20;
export const MEETING_DISPATCH_CONFIRM_THRESHOLD = 5;

export interface MeetingRosterEmployee extends LeaderEmployeeCandidate {
  id: string;
  teamAgentId: string;
  name: string;
  roleTitle?: string;
  activeSessionId: string;
}

export interface MeetingTeamDirectoryEntry {
  agentId: string;
  name: string;
  archived?: boolean;
  visible?: boolean;
}

export interface ExpandedMeetingTarget {
  targetType: 'employee' | 'session';
  employeeId?: string;
  sessionId?: string;
  teamAgentId?: string;
  teamName?: string;
  displayName: string;
}

export interface ExpandedMeetingMentions {
  targets: ExpandedMeetingTarget[];
  mentionAssistant: boolean;
  mentionAllLeaders: boolean;
  truncatedByLimit: boolean;
}

/**
 * Pure helper to expand structured meeting mentions (including `@所有人` and
 * `@会议助理`) and deduplicate targets.
 *
 * - `@所有人` expands to leaders across all visible, non-archived teams via `isLeaderEmployee`.
 * - Overlapping `@所有人` + explicit `@leader` deduplicates by `employeeId` (and by `sessionId` when applicable).
 * - Order is preserved deterministically; capped at `maxTargets` (default 20).
 */
export function expandMeetingMentions(
  mentions: readonly MeetingMentionTarget[],
  employees: readonly MeetingRosterEmployee[],
  teams: readonly MeetingTeamDirectoryEntry[],
  maxTargets: number = MAX_MEETING_MENTIONS_PER_MESSAGE,
): ExpandedMeetingMentions {
  const teamById = new Map<string, MeetingTeamDirectoryEntry>();
  for (const team of teams) {
    if (team.agentId) teamById.set(team.agentId, team);
  }

  let mentionAssistant = false;
  let mentionAllLeaders = false;
  const targets: ExpandedMeetingTarget[] = [];
  const seenEmployeeIds = new Set<string>();
  const seenSessionIds = new Set<string>();
  let truncatedByLimit = false;

  const pushTarget = (target: ExpandedMeetingTarget) => {
    if (target.employeeId && seenEmployeeIds.has(target.employeeId)) return;
    if (target.sessionId && seenSessionIds.has(target.sessionId)) return;
    if (targets.length >= maxTargets) {
      truncatedByLimit = true;
      return;
    }
    if (target.employeeId) seenEmployeeIds.add(target.employeeId);
    if (target.sessionId) seenSessionIds.add(target.sessionId);
    targets.push(target);
  };

  for (const mention of mentions) {
    if (mention.kind === 'assistant') {
      mentionAssistant = true;
      continue;
    }
    if (mention.kind === 'all_leaders') {
      mentionAllLeaders = true;
      for (const emp of employees) {
        const team = teamById.get(emp.teamAgentId);
        if (team && (team.archived || team.visible === false)) continue;
        if (!isLeaderEmployee(emp)) continue;
        pushTarget({
          targetType: 'employee',
          employeeId: emp.id,
          sessionId: emp.activeSessionId || undefined,
          teamAgentId: emp.teamAgentId,
          teamName: team?.name,
          displayName: emp.name,
        });
      }
      continue;
    }
    if (mention.kind === 'employee') {
      const empId = mention.employeeId.trim();
      if (!empId) continue;
      const emp = employees.find((item) => item.id === empId);
      const teamAgentId = mention.teamAgentId ?? emp?.teamAgentId;
      const team = teamAgentId ? teamById.get(teamAgentId) : undefined;
      pushTarget({
        targetType: 'employee',
        employeeId: empId,
        sessionId: emp?.activeSessionId || undefined,
        teamAgentId,
        teamName: mention.teamName ?? team?.name,
        displayName: mention.displayName.trim() || emp?.name || empId,
      });
      continue;
    }
    if (mention.kind === 'session') {
      const sid = mention.sessionId.trim();
      if (!sid) continue;
      const team = mention.teamAgentId ? teamById.get(mention.teamAgentId) : undefined;
      pushTarget({
        targetType: 'session',
        sessionId: sid,
        teamAgentId: mention.teamAgentId,
        teamName: mention.teamName ?? team?.name,
        displayName: mention.displayName.trim() || sid,
      });
    }
  }

  return {
    targets,
    mentionAssistant,
    mentionAllLeaders,
    truncatedByLimit,
  };
}

/**
 * Strip leading Markdown blockquote lines (`> ...`, such as meeting message
 * quote headers `> 引用 <sender>：<preview>`) and following blank lines so
 * shortcut `@` mentions inside quoted text never re-trigger dispatches or
 * assistant turns.
 */
export function stripLeadingQuoteLines(text: string): string {
  const lines = text.split(/\r?\n/);
  let idx = 0;
  while (idx < lines.length && lines[idx]!.trim() === '') idx += 1;
  let sawQuote = false;
  while (idx < lines.length && lines[idx]!.trimStart().startsWith('>')) {
    sawQuote = true;
    idx += 1;
  }
  if (!sawQuote) return text;
  while (idx < lines.length && lines[idx]!.trim() === '') idx += 1;
  return lines.slice(idx).join('\n');
}

/**
 * Detect whether raw message text contains `@所有人` or `@会议助理` tokens
 * as fallback when the user types them manually without picking from the menu.
 * Leading quote lines (`> ...`) are stripped first so quoted text never
 * triggers unintended dispatches.
 */
export function extractTextShortcutMentions(text: string): MeetingMentionTarget[] {
  const body = stripLeadingQuoteLines(text);
  const result: MeetingMentionTarget[] = [];
  if (/(?:^|[\s,，。；;、])@所有人(?=$|[\s,，。；;、:：!！?？])/u.test(body)) {
    result.push({ kind: 'all_leaders', displayName: '所有人' });
  }
  if (
    /(?:^|[\s,，。；;、])@公公（会议助理）(?=$|[\s,，。；;、:：!！?？])/u.test(body)
    || /(?:^|[\s,，。；;、])@会议助理(?=$|[\s,，。；;、:：!！?？])/u.test(body)
  ) {
    result.push({ kind: 'assistant', displayName: '公公（会议助理）' });
  }
  return result;
}
