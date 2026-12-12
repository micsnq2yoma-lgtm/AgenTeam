import type { EmployeeDefaultTarget } from '@/config/services/employeeService';
import {
  MEETING_ALL_MENTION_TOKEN,
  MEETING_EUNUCH_MENTION_TOKEN,
  type MeetingRosterEmployee,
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

const TEAM_DOT_PALETTE = [
  '#c46644',
  '#b88630',
  '#4c886a',
  '#5676a8',
  '#8c609e',
  '#4d7c8a',
  '#7b6d8d',
  '#8f6b3e',
  '#4f7d5b',
  '#9c5666',
] as const;

/** Deterministic warm-editorial dot color for a team identifier. */
export function getDeterministicTeamColor(teamId: string): string {
  let hash = 0;
  for (let i = 0; i < teamId.length; i++) {
    hash = ((hash << 5) - hash + teamId.charCodeAt(i)) | 0;
  }
  const index = Math.abs(hash) % TEAM_DOT_PALETTE.length;
  return TEAM_DOT_PALETTE[index] ?? TEAM_DOT_PALETTE[0];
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

export function formatEmployeeRuntimeMeta(employee: MeetingEmployeeWithMeta): string {
  const target = employee.defaultTarget;
  if (target) {
    const parts = [formatRuntimeName(target.runtime), target.model?.trim() ?? ''].filter(Boolean);
    if (parts.length > 0) return parts.join(' · ');
  }
  return employee.roleTitle?.trim() || '';
}
