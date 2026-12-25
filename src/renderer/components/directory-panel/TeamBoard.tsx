import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEmployeeCapsules, type Capsule } from '@/api/employeeCapsules';
import { AlertIcon, LoaderIcon, TeamIcon, UserIcon } from '@/components/icons';
import { useEmployees } from '@/hooks/useEmployees';
import { useSessionActivity, type SessionActivity } from '@/hooks/useSessionActivity';
import { usePassiveSessionMetadata } from '@/hooks/useTaskCenterData';
import { formatTime } from '@/utils/taskCenterUtils';
import { isLeaderEmployee } from '../../../shared/leaderEmployee';
import { stripSystemWrapper } from '../../../shared/sessionTitle';
import type { EmployeeRecord } from '../../../shared/types/employee';

type MemberStatus = Capsule['status'] | 'completed' | 'idle';

const CLOCK_TICK_MS = 60_000;

/** A question outranks a failure, a failure outranks progress, progress outranks waiting. */
function resolveMemberStatus(
  activity: SessionActivity | undefined,
  capsule: Capsule | undefined,
): MemberStatus {
  if (activity === 'waiting_for_user' || capsule?.status === 'needs_you') return 'needs_you';
  if (activity === 'error' || capsule?.status === 'error') return 'error';
  if (activity === 'running' || capsule?.status === 'working') return 'working';
  if (capsule) return capsule.status;
  return activity === 'completed' ? 'completed' : 'idle';
}

const STATUS_TONE: Record<MemberStatus, string> = {
  needs_you: 'rounded-full bg-[var(--accent-warm-subtle)] px-2 py-0.5 font-medium text-[var(--accent-text)]',
  error: 'text-[var(--error)]',
  working: 'text-[var(--ink-secondary)]',
  waiting_agents: 'text-[var(--ink-muted)]',
  waiting_external: 'text-[var(--ink-muted)]',
  completed: 'text-[var(--success)]',
  idle: 'text-[var(--ink-muted)]',
};

/**
 * Live projection of the current team. Mounted only while its tab is visible,
 * and fed exclusively by app-level stores that already push their own changes.
 */
export function TeamBoard({
  agentDir,
  teamAgentIds,
  sessionId,
  onOpenSession,
}: {
  agentDir: string;
  teamAgentIds: readonly string[];
  sessionId?: string | null;
  onOpenSession?: (sessionId: string, title: string) => void;
}) {
  const { t } = useTranslation('chat');
  const employees = useEmployees();
  const activity = useSessionActivity();
  const capsules = useEmployeeCapsules(employees);
  const [now, setNow] = useState(() => new Date());

  // Keeps "today / yesterday" labels right across midnight; reads no data.
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const members = useMemo(() => {
    const team = employees.filter((employee) => teamAgentIds.includes(employee.teamAgentId));
    return [
      ...team.filter((employee) => isLeaderEmployee(employee)),
      ...team.filter((employee) => !isLeaderEmployee(employee)),
    ];
  }, [employees, teamAgentIds]);

  if (members.length <= 1) {
    return (
      <div
        data-testid="team-board"
        className="flex h-full flex-col items-center justify-center gap-2 px-6 text-sm text-[var(--ink-muted)]"
      >
        <TeamIcon className="h-5 w-5" />
        {t('workspaceFiles.directory.teamBoard.empty')}
      </div>
    );
  }

  const rows = members.map((employee) => {
    const capsule = capsules[employee.activeSessionId];
    return {
      employee,
      count: capsule?.count ?? 0,
      status: resolveMemberStatus(activity.get(employee.activeSessionId), capsule),
    };
  });
  const working = rows.filter((row) => row.status === 'working').length;
  const awaiting = rows.filter((row) => row.status === 'needs_you').length;

  return (
    <div data-testid="team-board" className="flex h-full min-h-0 flex-col">
      <div
        data-testid="team-board-summary"
        className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 px-4 pb-2 pt-3 text-xs text-[var(--ink-muted)]"
      >
        <span>{t('workspaceFiles.directory.teamBoard.members', { count: members.length })}</span>
        <span>{t('workspaceFiles.directory.teamBoard.working', { count: working })}</span>
        <span className={awaiting > 0 ? 'font-medium text-[var(--accent-text)]' : ''}>
          {t('workspaceFiles.directory.teamBoard.awaiting', { count: awaiting })}
        </span>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain px-3 pb-3 pt-1">
        {rows.map(({ employee, status, count }) => (
          <MemberCard
            key={employee.id}
            agentDir={agentDir}
            employee={employee}
            status={status}
            waitingCount={count}
            isCurrent={employee.activeSessionId === sessionId}
            now={now}
            onOpenSession={onOpenSession}
          />
        ))}
      </div>
    </div>
  );
}

function MemberCard({
  agentDir,
  employee,
  status,
  waitingCount,
  isCurrent,
  now,
  onOpenSession,
}: {
  agentDir: string;
  employee: EmployeeRecord;
  status: MemberStatus;
  waitingCount: number;
  isCurrent: boolean;
  now: Date;
  onOpenSession?: (sessionId: string, title: string) => void;
}) {
  const { t } = useTranslation('chat');
  const session = usePassiveSessionMetadata(agentDir, employee.activeSessionId);
  const leader = isLeaderEmployee(employee);
  const MemberIcon = leader ? TeamIcon : UserIcon;
  const preview = stripSystemWrapper(session?.lastMessagePreview ?? '');
  // Machine-to-machine envelopes are not something a person can read.
  const action = preview.startsWith('<') ? '' : preview;
  const role = employee.roleTitle?.trim();
  const detail = action || (role !== employee.name ? role : '');

  return (
    <button
      type="button"
      data-member-kind={leader ? 'leader' : 'member'}
      data-member-status={status}
      aria-current={isCurrent || undefined}
      onClick={() => {
        if (!isCurrent) onOpenSession?.(employee.activeSessionId, employee.name);
      }}
      className={`flex w-full shrink-0 items-start gap-2.5 rounded-[var(--radius-lg)] border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-border)]/30 ${
        isCurrent
          ? 'cursor-default border-[var(--line)] bg-[var(--paper-inset)]'
          : 'border-[var(--line-subtle)] hover:border-[var(--line)] hover:bg-[var(--hover-bg)]'
      }`}
    >
      <MemberIcon
        className={`mt-0.5 h-4 w-4 shrink-0 ${leader ? 'text-[var(--accent-warm)]' : 'text-[var(--ink-muted)]'}`}
      />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-[var(--ink)]" title={employee.name}>
            {employee.name}
          </span>
          <span className={`inline-flex shrink-0 items-center gap-1 text-xs ${STATUS_TONE[status]}`}>
            {status === 'working' && (
              <LoaderIcon className="h-3 w-3 animate-spin motion-reduce:animate-none" />
            )}
            {status === 'error' && <AlertIcon className="h-3 w-3" />}
            {t(`workspaceFiles.directory.teamBoard.status.${status}`, { count: waitingCount })}
          </span>
        </span>
        <span className="mt-1 flex min-w-0 items-center gap-2 text-xs text-[var(--ink-muted)]">
          <span className="min-w-0 flex-1 truncate" title={detail || undefined}>{detail}</span>
          <span className="shrink-0">
            {formatTime(session?.lastActiveAt ?? employee.updatedAt, now)}
          </span>
        </span>
      </span>
    </button>
  );
}
