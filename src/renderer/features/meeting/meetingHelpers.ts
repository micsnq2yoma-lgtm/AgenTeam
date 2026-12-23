import type { EmployeeDefaultTarget } from '@/config/services/employeeService';
import {
  MEETING_ALL_MENTION_TOKEN,
  MEETING_EUNUCH_MENTION_TOKEN,
  type MeetingRosterEmployee,
  type MeetingTeamDirectoryEntry,
} from '../../../shared/meetingMentions';
import type { MeetingMentionTarget } from '../../../shared/types/meeting';

export interface MeetingEmployeeWithMeta extends MeetingRosterEmployee {
  defaultTarget?: EmployeeDefaultTarget;
}

export interface MeetingModelOption {
  id: string;
  label: string;
  sub: string;
  isGlobal?: boolean;
  providerId?: string;
  model?: string;
}

/** High-distinction 10-color warm-editorial palette for team dots (zero collisions for first 10 teams). */
export const MEETING_TEAM_DOT_PALETTE = [
  '#c46644', // terracotta
  '#b88630', // warm ochre
  '#3f8f6b', // jade green
  '#4f78b5', // slate blue
  '#8c5ea8', // plum violet
  '#2f8a96', // teal
  '#c45a78', // rose crimson
  '#6d7f3c', // olive moss
  '#b86d28', // burnt amber
  '#5e6b8a', // indigo grey
] as const;

/**
 * Assigns distinct colors to visible teams in deterministic list order
 * so UUID team IDs never collide within the first 10 teams.
 */
export function buildTeamColorMap(
  visibleTeams: readonly MeetingTeamDirectoryEntry[],
): Map<string, string> {
  const map = new Map<string, string>();
  visibleTeams.forEach((team, idx) => {
    if (team.agentId) {
      map.set(team.agentId, MEETING_TEAM_DOT_PALETTE[idx % MEETING_TEAM_DOT_PALETTE.length]!);
    }
  });
  return map;
}

export function getDeterministicTeamColor(
  teamId: string,
  teamColorMap?: ReadonlyMap<string, string>,
): string {
  // Legacy EmployeeRecords may have no teamAgentId; never crash on undefined.
  const safeTeamId = typeof teamId === 'string' ? teamId : '';
  const mapped = teamColorMap?.get(safeTeamId);
  if (mapped) return mapped;
  let hash = 0;
  for (let i = 0; i < safeTeamId.length; i++) {
    hash = ((hash << 5) - hash + safeTeamId.charCodeAt(i)) | 0;
  }
  const index = Math.abs(hash) % MEETING_TEAM_DOT_PALETTE.length;
  return MEETING_TEAM_DOT_PALETTE[index] ?? MEETING_TEAM_DOT_PALETTE[0];
}

/**
 * Disambiguates duplicate employee names (e.g., multiple teams having a "项目负责人")
 * by prefixing `teamName·` when more than one visible employee shares the same name.
 */
export function resolveEmployeeMentionDisplayName(
  employee: Pick<MeetingRosterEmployee, 'name' | 'teamAgentId'>,
  teamName: string | undefined,
  allEmployees: readonly Pick<MeetingRosterEmployee, 'name'>[],
): string {
  const trimmedName = employee.name.trim();
  const trimmedTeam = teamName?.trim() ?? '';
  if (!trimmedTeam) return trimmedName;
  let sameNameCount = 0;
  for (const candidate of allEmployees) {
    if (candidate.name.trim() === trimmedName) {
      sameNameCount += 1;
      if (sameNameCount > 1) break;
    }
  }
  return sameNameCount > 1 ? `${trimmedTeam}·${trimmedName}` : trimmedName;
}

export function mentionTargetKey(target: MeetingMentionTarget): string {
  switch (target.kind) {
    case 'all_leaders':
      return 'all_leaders';
    case 'assistant':
      return 'assistant';
    case 'employee':
      return `employee:${target.employeeId}`;
    case 'session':
      return `session:${target.sessionId}`;
  }
}

export function mentionTargetToken(target: MeetingMentionTarget): string {
  switch (target.kind) {
    case 'all_leaders':
      return MEETING_ALL_MENTION_TOKEN;
    case 'assistant':
      return MEETING_EUNUCH_MENTION_TOKEN;
    case 'employee':
    case 'session':
      return `@${target.displayName}`;
  }
}

function formatRuntimeName(runtime?: string): string {
  switch (runtime) {
    case 'builtin':
      return 'AgenTeam';
    case 'antigravity':
      return 'Antigravity';
    case 'claude-code':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    default:
      return runtime?.trim() ?? '';
  }
}

export function formatEmployeeRuntimeMeta(
  employee: MeetingEmployeeWithMeta,
  teamFallbackMeta?: string,
): string {
  const target = employee.defaultTarget;
  if (target) {
    const parts = [formatRuntimeName(target.runtime), target.model?.trim() ?? ''].filter(Boolean);
    if (parts.length > 0) return parts.join(' · ');
  }
  if (teamFallbackMeta?.trim()) return teamFallbackMeta.trim();
  return employee.roleTitle?.trim() || '';
}
