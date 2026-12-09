/**
 * Agent overview projection — turns teams (projects) and their active
 * conversations into the pixel office snapshot. Pure and unit-tested; the
 * canvas only draws it.
 *
 * Mapping (product vocabulary → overview):
 *  - 团队 (Project)            → 团队工区 (a department room with hanging signboard + memory blackboard)
 *  - 智能体 (a conversation)   → a seated agent at a desk
 *  - 自动化任务 (cron / task)  → identified via `isAutomationHistoryOrigin`;
 *    shown ONLY while currently running (`working` / `scheduled`), deduplicated
 *    by `cronTaskId`. Finished automation runs are hidden so completed tasks
 *    do not clutter the floor. Ordinary agents that merely had a scheduled task
 *    attached (`origin` is desktop / agent-channel) are never misclassified.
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
import { isAutomationHistoryOrigin } from '../../../shared/session-origin';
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

function isAutomationSession(session: SessionMetadata): boolean {
  return isAutomationHistoryOrigin(session.origin, {
    cronTaskId: session.cronTaskId,
    source: session.source,
  });
}

function isRunningAutomationStatus(status: EmployeeStatus): boolean {
  return status === 'working' || status === 'scheduled';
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

interface Staffer {
  /** The conversation the seated agent opens: the most recent run for a running automation task. */
  session: SessionMetadata;
  status: EmployeeStatus;
  isAutomation: boolean;
}

/**
 * Seat one agent per ordinary conversation, and at most one per automation task
 * — strictly when that automation task is currently running. Completed/idle
 * automation runs are hidden; ordinary agents that once had a `cronTaskId`
 * attached remain visible because `isAutomationHistoryOrigin` honours birth
 * origin first. Input must be sorted by recent activity.
 */
function staffersFor(
  sessions: readonly SessionMetadata[],
  sessionTags: ReadonlyMap<string, readonly SessionTag[]>,
  now: number,
): Staffer[] {
  const candidates: Staffer[] = [];
  const automationByTask = new Map<string, Staffer>();

  for (const session of sessions) {
    const status = employeeStatus(session, sessionTags.get(session.id), now);
    const isAutomation = isAutomationSession(session);

    if (isAutomation) {
      const taskId = session.cronTaskId?.trim();
      const existing = taskId ? automationByTask.get(taskId) : undefined;
      if (existing) {
        if (STATUS_PRIORITY.indexOf(status) < STATUS_PRIORITY.indexOf(existing.status)) {
          existing.status = status;
        }
        continue;
      }
      const staffer: Staffer = { session, status, isAutomation: true };
      candidates.push(staffer);
      if (taskId) automationByTask.set(taskId, staffer);
      continue;
    }

    candidates.push({ session, status, isAutomation: false });
  }

  return candidates.filter((staffer) => !staffer.isAutomation || isRunningAutomationStatus(staffer.status));
}

export function buildTeamOffice({
  projects,
  sessions,
  sessionTags,
  now,
}: {
  projects: readonly Project[];
  sessions: readonly SessionMetadata[];
  sessionTags: ReadonlyMap<string, readonly SessionTag[]>;
  now: number;
}): TeamOffice {
  const departments = [...projects]
    .sort((a, b) => (Date.parse(b.lastOpened ?? '') || 0) - (Date.parse(a.lastOpened ?? '') || 0))
    .slice(0, MAX_DEPARTMENTS);
  const sessionsByProject = new Map<string, SessionMetadata[]>();
  for (const session of sessions) {
    if (session.systemMaintenanceKind) continue;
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
    const all = staffersFor(sorted, sessionTags, now);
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
