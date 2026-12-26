import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEmployeeCapsules, type Capsule } from '@/api/employeeCapsules';
import { matterList, subscribeMatterChanged } from '@/api/matterClient';
import type { MatterRecord } from '../../../shared/types/matter';
import { ModelVendorIcon } from '@/components/ModelVendorIcon';
import { TeamIcon, UserIcon } from '@/components/icons';
import { useEmployees } from '@/hooks/useEmployees';
import { useSessionActivity, type SessionActivity } from '@/hooks/useSessionActivity';
import { usePassiveWorkspaceSessions } from '@/hooks/useTaskCenterData';
import { isTauriEnvironment } from '@/utils/browserMock';
import { listenWithCleanup } from '@/utils/tauriListen';
import { formatTime } from '@/utils/taskCenterUtils';
import { isLeaderEmployee } from '../../../shared/leaderEmployee';
import { stripSystemWrapper } from '../../../shared/sessionTitle';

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

const RECENT_MS = 30 * 60_000;
const key = 'workspaceFiles.directory.teamBoard';

function publicText(raw = '') {
  const text = stripSystemWrapper(raw).trim();
  if (/^(?:<|&lt;|\[\s*[{"]|\{\s*"|\$\s+|#!|(?:powershell|pwsh|cmd|bash|node|npm|git|cargo)\s)|agenteam-session-event|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|[a-z]:[\\/]|(?:^|[\s\x60"'(（：])(?:~?\/(?=\S)|\\\\)|\x60\x60\x60/i.test(text)) return '';
  return text;
}

function useBoardMatters(enabled: boolean) {
  const [items, setItems] = useState<MatterRecord[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let generation = 0;
    const refresh = async () => {
      const request = ++generation;
      // A failed read says nothing about whether a pending question was resolved.
      const next = await matterList().catch(() => null);
      if (request === generation && next !== null) setItems(next);
    };
    const unsubscribe = subscribeMatterChanged(refresh);
    const controller = new AbortController();
    if (isTauriEnvironment()) {
      void listenWithCleanup('matter:changed', refresh, controller.signal);
    }
    void refresh();
    return () => {
      generation++;
      controller.abort();
      unsubscribe();
    };
  }, [enabled]);
  return items;
}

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

  // Re-evaluate recency and decision expiry without polling the store.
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

  const { sessions } = usePassiveWorkspaceSessions([agentDir]);
  const byId = useMemo(() => new Map(sessions.map(item => [item.id, item])), [sessions]);
  const matters = useBoardMatters(members.length > 1);
  const [expanded, setExpanded] = useState(false);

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
    const session = byId.get(employee.activeSessionId);
    const time = session?.lastActiveAt || employee.updatedAt;
    return {
      employee, session, time, age: now.getTime() - Date.parse(time),
      count: capsule?.count ?? 0,
      status: resolveMemberStatus(activity.get(employee.activeSessionId), capsule),
    };
  });
  const recent = new Set(rows.filter(row => row.status === 'completed' && row.age >= 0 && row.age <= RECENT_MS)
    .sort((a, b) => a.age - b.age).slice(0, 3));
  const history = rows.filter(row => row.status === 'idle' || (row.status === 'completed' && !recent.has(row)));
  const active = rows.filter(row => !history.includes(row));
  const decisions = matters.flatMap(matter => {
    if (!teamAgentIds.includes(matter.teamId) || matter.confidenceTier !== 'confirmed'
      || matter.status !== 'needs_me' || (matter.snoozedUntilMs ?? 0) > now.getTime()) return [];
    const decision = matter.decisions.find(item =>
      item.status === 'pending' && (item.expiresAtMs ?? Infinity) > now.getTime());
    if (!decision) return [];
    const source = decision.sourceSessionId || matter.sourceAnchor?.sessionId;
    const member = members.find(person => person.activeSessionId === source)
      ?? members.find(person => capsules[person.activeSessionId]?.matterId === matter.id
        && capsules[person.activeSessionId]?.status === 'needs_you')
      ?? members.find(person => person.id === matter.ownerEmployeeId);
    if (!member) return [];
    return [{ id: matter.id, member, target: source || member.activeSessionId,
      prompt: publicText(decision.prompt) || publicText(matter.title) || t(`${key}.status.needs_you`) }];
  });
  const working = rows.filter(row => row.status === 'working').length;
  const waiting = new Set(rows.filter(row => row.status === 'needs_you').map(row => row.employee.id));
  for (const item of decisions) waiting.add(item.member.id);

  function renderMember({ employee, session, time, status, count }: typeof rows[number], compact: boolean) {
    const leader = isLeaderEmployee(employee);
    const Icon = leader ? TeamIcon : UserIcon;
    const current = employee.activeSessionId === sessionId;
    const model = session?.model || employee.defaultTarget?.model;
    const label = t(`${key}.status.${status}`, { count });
    const preview = publicText(session?.lastMessagePreview);
    return (
      <button type="button" key={employee.id} data-member-kind={leader ? 'leader' : 'member'}
        data-member-status={status} aria-current={current || undefined}
        onClick={() => { if (!current) onOpenSession?.(employee.activeSessionId, employee.name); }}
        className={`block w-full border-t border-[var(--line)] text-left text-sm text-[var(--ink)] focus-visible:outline-offset-[-2px] ${compact ? 'py-2' : 'py-[13px]'} ${current ? 'cursor-default' : 'hover:bg-[var(--hover-bg)]'}`}>
        <span className="flex items-center gap-[9px]">
          {model ? <ModelVendorIcon modelId={model} className="size-[18px] shrink-0" /> : <Icon className="size-[18px] shrink-0" />}
          <span className="min-w-0 flex-1 truncate font-semibold" title={employee.name}>{employee.name}</span>
          <span className="shrink-0 text-xs tabular-nums text-[var(--ink-muted)]">{compact ? label : formatTime(time, now)}</span>
        </span>
        {!compact && (
          <span className="ml-[27px] mt-[5px] flex items-start justify-between gap-2.5 text-[var(--ink-secondary)]">
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <span className={status === 'working' && preview ? 'sr-only' : status === 'error' ? 'text-[var(--error)]' : ''}>{label}</span>
              {preview && <span className={status === 'working' ? 'line-clamp-2' : 'mt-1 line-clamp-2'} title={preview}>{preview}</span>}
            </span>
            {!current && onOpenSession && <span className="shrink-0 text-[var(--accent-text)]">{t(`${key}.locate`)}</span>}
          </span>
        )}
      </button>
    );
  }

  return (
    <div data-testid="team-board" className="flex h-full min-h-0 flex-col">
      <div data-testid="team-board-summary" className="flex shrink-0 flex-wrap gap-x-4 gap-y-1 px-4 pb-2.5 pt-3 text-xs text-[var(--ink-secondary)]">
        <span>{t(`${key}.members`, { count: members.length })}</span>
        <span>{t(`${key}.working`, { count: working })}</span>
        <span>{t(`${key}.awaiting`, { count: waiting.size })}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-[18px] pb-3">
        {decisions.map(({ id, member, target, prompt }) => (
          <button type="button" key={id} data-testid="board-decision" disabled={!onOpenSession || target === sessionId}
            onClick={() => onOpenSession?.(target, member.name)}
            className="block w-full border-t border-[var(--line)] pb-3.5 pt-3 text-left text-sm text-[var(--ink)]">
            <span className="flex items-start gap-2 font-medium [overflow-wrap:anywhere]">
              <span aria-hidden className="mt-1.5 size-[7px] shrink-0 rounded-full bg-[var(--error)]" />
              {prompt}
            </span>
            {onOpenSession && target !== sessionId && <span className="ml-[15px] mt-2.5 inline-flex h-8 items-center rounded-lg border border-[var(--line)] px-3 hover:bg-[var(--hover-bg)]">{t(`${key}.decide`)}</span>}
          </button>
        ))}
        {active.length > 0 && <section aria-label={t(`${key}.active`)}>{active.map(row => renderMember(row, false))}</section>}
        {history.length > 0 && (
          <button type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
            className="flex w-full items-center justify-between border-t border-[var(--line)] py-3 text-sm text-[var(--ink-secondary)] hover:text-[var(--ink)]">
            {t(`${key}.history`, { count: history.length })}
            <span aria-hidden>{expanded ? '−' : '+'}</span>
          </button>
        )}
        {expanded && history.map(row => renderMember(row, true))}
      </div>
    </div>
  );
}
