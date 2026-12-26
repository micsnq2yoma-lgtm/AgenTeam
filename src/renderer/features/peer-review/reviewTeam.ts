import { getSessions } from '@/api/sessionClient';
import { listEmployees } from '@/config/services/employeeService';
import { buildPeerReviewSeatSpecs, resolveEffectiveEmployeeTarget } from '../../../shared/employeeEffectiveTarget';
import { isLeaderEmployee } from '../../../shared/leaderEmployee';
import { isModeratorSeat } from '../../../shared/advisoryTeamPolicy';
import type { AdvisoryTeamCandidate } from './peerReviewConfig';

/** Re-read the active target at dispatch time. Do not silently add new seats. */
export async function snapshotReviewTeam(team: AdvisoryTeamCandidate) {
  const [all, sessions] = await Promise.all([listEmployees(), getSessions(team.workspacePath)]);
  if (!Array.isArray(all)) throw new Error();
  const active = new Map((Array.isArray(sessions) ? sessions : []).map(s => [s.id, s]));
  const employees = team.employees.map(previous => {
    const e = all.find(item => item.id === previous.id && item.teamAgentId === previous.teamAgentId);
    if (!e?.coordinatorGuardrails?.forbidDirectCodeWrites) throw new Error();
    return {
      ...e, defaultTarget: resolveEffectiveEmployeeTarget(e, active.get(e.activeSessionId)),
      isCoordinator: isLeaderEmployee(e) || isModeratorSeat(e),
    };
  });
  const snapshot = buildPeerReviewSeatSpecs({ employees });
  if (!snapshot.seats.length) throw new Error();
  return { ...team, employees, snapshot, moderatorEmployee: employees.find(e => e.isCoordinator) ?? null };
}
