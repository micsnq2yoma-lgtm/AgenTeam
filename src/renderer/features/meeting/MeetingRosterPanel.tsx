import { memo, useMemo, useState } from 'react';
import { CloseIcon, ExternalIcon } from '@/components/icons';
import type { SessionActivity } from '@/hooks/useSessionActivity';

import { isLeaderEmployee } from '../../../shared/leaderEmployee';
import type { MeetingTeamDirectoryEntry } from '../../../shared/meetingMentions';
import type { MeetingMentionTarget } from '../../../shared/types/meeting';
import {
  buildTeamColorMap,
  formatEmployeeRuntimeMeta,
  getDeterministicTeamColor,
  resolveEmployeeMentionDisplayName,
  type MeetingEmployeeWithMeta,
} from './meetingHelpers';

export interface MeetingRosterPanelProps {
  open: boolean;
  employees: readonly MeetingEmployeeWithMeta[];
  teams: readonly MeetingTeamDirectoryEntry[];
  teamFallbackMetaById?: ReadonlyMap<string, string>;
  runningSessionIds?: ReadonlySet<string>;
  sessionActivity?: ReadonlyMap<string, SessionActivity>;
  /** Measured floating composer height; reserves scroll clearance so the last row is never covered. */
  composerHeight?: number | null;
  onClose: () => void;
  onSelectMention: (target: MeetingMentionTarget) => void;
  onOpenSession?: (sessionId: string) => void;
}

export const MEETING_ROSTER_MIN_BOTTOM_PADDING_PX = 64;

export function resolveMeetingRosterBottomPaddingPx(composerHeight?: number | null): number {
  const measured = typeof composerHeight === 'number' && Number.isFinite(composerHeight) && composerHeight > 0
    ? Math.ceil(composerHeight)
    : 0;
  return Math.max(MEETING_ROSTER_MIN_BOTTOM_PADDING_PX, measured + 16);
}

export const MeetingRosterPanel = memo(function MeetingRosterPanel({
  open,
  employees,
  teams,
  teamFallbackMetaById,
  runningSessionIds,
  sessionActivity,
  composerHeight = null,
  onClose,
  onSelectMention,
  onOpenSession,
}: MeetingRosterPanelProps) {
  const [searchQuery, setSearchQuery] = useState('');

  const visibleTeams = useMemo(
    () => teams.filter((team) => !team.archived && team.visible !== false && Boolean(team.agentId)),
    [teams],
  );

  const visibleTeamsById = useMemo(() => {
    const map = new Map<string, MeetingTeamDirectoryEntry>();
    for (const team of visibleTeams) {
      map.set(team.agentId, team);
    }
    return map;
  }, [visibleTeams]);

  const teamColorMap = useMemo(
    () => buildTeamColorMap(visibleTeams),
    [visibleTeams],
  );

  const allVisibleEmployees = useMemo(
    () => employees.filter((emp) => teams.length === 0 || visibleTeamsById.has(emp.teamAgentId)),
    [employees, teams.length, visibleTeamsById],
  );

  const { leaders, members } = useMemo(() => {
    const q = searchQuery.trim().toLocaleLowerCase();
    const filtered = allVisibleEmployees.filter((emp) => {
      if (!q) return true;
      const teamName = visibleTeamsById.get(emp.teamAgentId)?.name ?? '';
      return (
        emp.name.toLocaleLowerCase().includes(q)
        || (emp.roleTitle?.toLocaleLowerCase().includes(q) ?? false)
        || teamName.toLocaleLowerCase().includes(q)
      );
    });

    const nextLeaders: MeetingEmployeeWithMeta[] = [];
    const nextMembers: MeetingEmployeeWithMeta[] = [];
    for (const emp of filtered) {
      if (isLeaderEmployee(emp)) {
        nextLeaders.push(emp);
      } else {
        nextMembers.push(emp);
      }
    }
    return { leaders: nextLeaders, members: nextMembers };
  }, [allVisibleEmployees, searchQuery, visibleTeamsById]);

  if (!open) return null;

  const bottomPadding = resolveMeetingRosterBottomPaddingPx(composerHeight);

  const renderRow = (emp: MeetingEmployeeWithMeta, isLeader: boolean) => {
    const team = visibleTeamsById.get(emp.teamAgentId);
    const teamName = team?.name ?? '';
    const dotColor = getDeterministicTeamColor(emp.teamAgentId, teamColorMap);
    const isRunning = Boolean(emp.activeSessionId && runningSessionIds?.has(emp.activeSessionId));
    const activityStatus = emp.activeSessionId ? sessionActivity?.get(emp.activeSessionId) : undefined;
    const isCompleted = !isRunning && activityStatus === 'completed';
    const metaText = formatEmployeeRuntimeMeta(emp, teamFallbackMetaById?.get(emp.teamAgentId));
    const hasSecondRow = Boolean(metaText);

    const handlePick = () => {
      onSelectMention({
        kind: 'employee',
        employeeId: emp.id,
        displayName: resolveEmployeeMentionDisplayName(emp, teamName || undefined, allVisibleEmployees),
        teamAgentId: emp.teamAgentId,
        teamName: teamName || undefined,
      });
    };

    return (
      <div
        key={emp.id}
        role="button"
        tabIndex={0}
        onClick={handlePick}
        onDoubleClick={() => {
          if (emp.activeSessionId && onOpenSession) {
            onOpenSession(emp.activeSessionId);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handlePick();
          }
        }}
        className={`meeting-roster-row group${isRunning ? ' is-speaking' : ''}${
          hasSecondRow ? '' : ' is-compact'
        }`}
        data-testid={`meeting-roster-row-${emp.id}`}
        data-roster-section={isLeader ? 'leader' : 'member'}
      >
        <span
          className={`meeting-native-dot${
            isRunning ? ' is-running' : isCompleted ? ' is-done' : ''
          }`}
          data-roster-status={isRunning ? 'running' : isCompleted ? 'completed' : 'idle'}
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          <div
            className="flex items-center justify-between gap-2"
            data-testid={`meeting-roster-primary-${emp.id}`}
          >
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <span
                className={`min-w-0 truncate text-xs leading-snug text-[var(--ink)] ${
                  isLeader ? 'font-semibold' : 'font-medium'
                }`}
              >
                {emp.name}
              </span>
              {isRunning && (
                <span
                  className="shrink-0 text-xs font-semibold text-[var(--accent)]"
                  data-testid={`meeting-roster-running-tag-${emp.id}`}
                >
                  {isLeader ? '奏报中' : '思考中'}
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {emp.activeSessionId && onOpenSession && (
                <button
                  type="button"
                  title="查看会话"
                  aria-label={`查看 ${emp.name} 会话`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenSession(emp.activeSessionId);
                  }}
                  className="rounded p-0.5 text-[var(--ink-muted)] opacity-0 transition-opacity hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] focus-visible:opacity-100 group-hover:opacity-100"
                >
                  <ExternalIcon className="h-3 w-3" />
                </button>
              )}
              {teamName && (
                <span
                  className="meeting-team-chip text-xs"
                  title={teamName}
                  data-testid={`meeting-roster-team-chip-${emp.id}`}
                >
                  <span
                    className="meeting-team-dot"
                    style={{ backgroundColor: dotColor }}
                    aria-hidden="true"
                  />
                  <span className="truncate">{teamName}</span>
                </span>
              )}
            </div>
          </div>
          {hasSecondRow && (
            <div
              className="mt-0.5 flex items-center justify-between gap-1.5"
              data-testid={`meeting-roster-meta-${emp.id}`}
            >
              <span className="min-w-0 truncate text-xs leading-tight text-[var(--ink-muted)]">
                {metaText}
              </span>
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <aside
      className="meeting-roster-panel"
      aria-label="会议成员"
      data-testid="meeting-roster-panel"
    >
      <div className="flex items-center justify-between border-b border-[var(--line)] px-3.5 py-2.5">
        <div className="min-w-0">
          <div className="text-sm font-semibold leading-tight text-[var(--ink)]">会议成员</div>
          <div className="mt-0.5 text-xs text-[var(--ink-muted)]">智能体会议 · 全员预览</div>
        </div>
        <button
          type="button"
          onClick={onClose}
          title="收起成员栏"
          aria-label="收起成员栏"
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
          data-testid="meeting-roster-close"
        >
          <CloseIcon className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="px-3 pb-1 pt-2">
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="搜索成员 / 团队..."
          aria-label="搜索会议成员"
          className="w-full rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-2.5 py-1 text-xs text-[var(--ink)] outline-none focus:border-[var(--accent)]"
          data-testid="meeting-roster-search"
        />
      </div>

      <div
        className="min-h-0 flex-1 overflow-y-auto px-2.5 pt-1"
        style={{ paddingBottom: `${bottomPadding}px` }}
        data-bottom-padding={bottomPadding}
        data-testid="meeting-roster-list"
      >
        <div className="flex items-center justify-between px-1.5 py-1 text-xs font-semibold text-[var(--ink-secondary)]">
          <span>在朝负责人（大臣） {leaders.length}</span>
          <span className="font-medium text-[var(--accent)]">点一下 @ 它</span>
        </div>
        {leaders.length > 0 ? (
          leaders.map((emp) => renderRow(emp, true))
        ) : (
          <div className="px-2 py-1.5 text-xs text-[var(--ink-muted)]">暂无匹配的负责人</div>
        )}

        <div className="mx-1.5 my-2 h-px bg-[var(--line)]" aria-hidden="true" />

        <div className="flex items-center justify-between px-1.5 py-1 text-xs font-semibold text-[var(--ink-secondary)]">
          <span>团队成员（助手） {members.length}</span>
        </div>
        {members.length > 0 ? (
          members.map((emp) => renderRow(emp, false))
        ) : (
          <div className="px-2 py-1.5 text-xs text-[var(--ink-muted)]">暂无匹配的团队成员</div>
        )}
      </div>
    </aside>
  );
});
