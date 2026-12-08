/**
 * Agent overview projection — turns teams (projects) and their active
 * conversations into the pixel office snapshot. Pure and unit-tested; the
 * canvas only draws it.
 *
 * Mapping (product vocabulary → overview):
 *  - 团队 (Project)            → 团队工区 (a department room with hanging signboard + memory blackboard)
 *  - 智能体 (a conversation)   → a seated agent at a desk
 *  - 自动化任务 (cron / task)  → governed by the shared sessionVisibility policy
 *    (hidden by default including running runs, matching GlobalSidebar; when
 *    enabled, collapsed to one desk per `cronTaskId` showing the most recent
 *    run with the liveliest status across runs). Ordinary agents that merely
 *    had a scheduled task attached remain visible because
 *    `isAutomationHistoryOrigin` honours birth origin first.
 *
 * Action design follows what each conversation is actually doing, never a
 * random "busy" animation:
 *  - background completion running   → working   (typing, screen on)
 *  - scheduled task running          → thinking  (定时值守)
 *  - bound to an online IM channel   → reading   (值守聊天)
 *  - untouched for a week            → paused    (休息中, greyed)
 *  - otherwise                       → idle      (待命)
 */

import type { SessionMetadata } from '@/api/sessionClient';
import type { Project } from '@/config/types';
import type { SessionTag } from '@/hooks/useTaskCenterData';
import {
  collapseAutomationSessionsByTask,
  filterVisibleSessions,
} from '@/utils/sessionVisibility';
import { normalizeWorkspacePathIdentity } from '../../../shared/workspacePath';

import type { PixelAction } from './pixel/characters';
import type { OfficePerson, OfficeSnapshot } from './pixel/office';
import { modelFamilyFor, type ModelFamily } from './pixel/types';

/**
 * Upper bound of agents seated in one room. The adaptive layout can now grow a
 * room to 6-8 desk columns across several rows, so 24-30 agent teams render in
 * full instead of folding most of their staff behind a `+N` badge. Only truly
 * extreme teams fall back to the badge.
 */
export const STAFF_PER_PROJECT = 32;
export const MAX_DEPARTMENTS = 20;
export const RESTING_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export type EmployeeStatus = 'working' | 'scheduled' | 'on-call' | 'idle' | 'resting';

export const STATUS_ACTION: Record<EmployeeStatus, PixelAction> = {
  working: 'working',
  scheduled: 'thinking',
  'on-call': 'reading',
  idle: 'idle',
  resting: 'paused',
};

export interface TeamOfficeEntry {
  personId: string;
  kind: 'employee';
  project: Project;
  session: SessionMetadata;
  status: EmployeeStatus;
}

export interface TeamOffice {
  snapshot: OfficeSnapshot;
  entries: ReadonlyMap<string, TeamOfficeEntry>;
  /** Teams with more agents than seats, keyed by project id. */
  hiddenStaff: ReadonlyMap<string, number>;
  counts: { projects: number; employees: number; working: number };
}

export function employeeStatus(
  session: SessionMetadata,
  tags: readonly SessionTag[] | undefined,
  now: number,
): EmployeeStatus {
  if (tags?.some((tag) => tag.type === 'background')) return 'working';
  if (tags?.some((tag) => tag.type === 'cron')) return 'scheduled';
  if (tags?.some((tag) => tag.type === 'im')) return 'on-call';
  const lastActive = Date.parse(session.lastActiveAt);
  if (Number.isFinite(lastActive) && now - lastActive > RESTING_AFTER_MS) return 'resting';
  return 'idle';
}

function familyFor(model: string | null | undefined, runtime: string | undefined, fallback: ModelFamily): ModelFamily {
  const family = modelFamilyFor(runtime, model ?? undefined);
  return family === 'other' && !model && !runtime ? fallback : family;
}

function byRecentActivity(a: SessionMetadata, b: SessionMetadata): number {
  return (Date.parse(b.lastActiveAt) || 0) - (Date.parse(a.lastActiveAt) || 0);
}

/** Most visible status first: one seated automation agent standing for several runs shows the liveliest. */
const STATUS_PRIORITY: readonly EmployeeStatus[] = ['working', 'scheduled', 'on-call', 'idle', 'resting'];

function compareStatusPriority(a: EmployeeStatus, b: EmployeeStatus): number {
  return STATUS_PRIORITY.indexOf(a) - STATUS_PRIORITY.indexOf(b);
}

const EMPTY_ARCHIVED_SESSION_IDS: ReadonlySet<string> = new Set();

export function buildTeamOffice({
  projects,
  sessions,
  sessionTags,
  now,
  showAutomationSessions = false,
  archivedEmployeeSessionIds = EMPTY_ARCHIVED_SESSION_IDS,
}: {
  projects: readonly Project[];
  sessions: readonly SessionMetadata[];
  sessionTags: ReadonlyMap<string, readonly SessionTag[]>;
  now: number;
  showAutomationSessions?: boolean;
  archivedEmployeeSessionIds?: ReadonlySet<string>;
}): TeamOffice {
  const departments = [...projects]
    .sort((a, b) => (Date.parse(b.lastOpened ?? '') || 0) - (Date.parse(a.lastOpened ?? '') || 0))
    .slice(0, MAX_DEPARTMENTS);

  const visibleSessions = filterVisibleSessions(sessions, {
    showAutomationSessions,
    archivedEmployeeSessionIds,
  });

  const sessionsByProject = new Map<string, SessionMetadata[]>();
  for (const session of visibleSessions) {
    const key = normalizeWorkspacePathIdentity(session.agentDir);
    const list = sessionsByProject.get(key) ?? [];
    list.push(session);
    sessionsByProject.set(key, list);
  }

  const people: OfficePerson[] = [];
  const entries = new Map<string, TeamOfficeEntry>();
  const hiddenStaff = new Map<string, number>();
  let employees = 0;
  let working = 0;

  for (const project of departments) {
    const sorted = (sessionsByProject.get(normalizeWorkspacePathIdentity(project.path)) ?? []).sort(byRecentActivity);
    const all = collapseAutomationSessionsByTask(
      sorted,
      (session) => employeeStatus(session, sessionTags.get(session.id), now),
      compareStatusPriority,
    );
    const staff = all.slice(0, STAFF_PER_PROJECT);
    if (all.length > staff.length) hiddenStaff.set(project.id, all.length - staff.length);
    const projectName = project.displayName || project.name;
    const projectFamily = familyFor(project.model, undefined, 'claude');

    staff.forEach(({ session, status }) => {
      const personId = `session:${session.id}`;
      employees += 1;
      if (status === 'working') working += 1;
      people.push({
        agentId: personId,
        departmentId: project.id,
        name: session.title || projectName,
        title: session.title,
        model: session.model ?? '',
        eye: familyFor(session.model, session.runtime, projectFamily),
        isLead: false,
        anim: STATUS_ACTION[status],
        bubble: status === 'working' ? session.title || null : null,
        pendingCards: 0,
      });
      entries.set(personId, { personId, kind: 'employee', project, session, status });
    });
  }

  return {
    snapshot: {
      at: new Date(now).toISOString(),
      departments: departments.map((project) => ({
        id: project.id,
        name: project.displayName || project.name,
        icon: project.icon ?? '',
      })),
      people,
    },
    entries,
    hiddenStaff,
    counts: { projects: departments.length, employees, working },
  };
}
