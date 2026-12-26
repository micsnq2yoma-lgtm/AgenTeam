import { getSessions } from '@/api/sessionClient';
import { listEmployees } from '@/config/services/employeeService';
import {
  buildPeerReviewSeatSpecs,
  resolveEffectiveEmployeeTarget,
} from '../../../shared/employeeEffectiveTarget';
import { isLeaderEmployee } from '../../../shared/leaderEmployee';
import { isModeratorSeat } from '../../../shared/advisoryTeamPolicy';
import { selectedReviewIds, type AdvisoryTeamCandidate } from './peerReviewConfig';

/** Re-read the active target at dispatch time. Do not silently add new seats. */
export async function snapshotReviewTeam(team: AdvisoryTeamCandidate) {
  const [all, sessions] = await Promise.all([listEmployees(), getSessions(team.workspacePath)]);
  if (!Array.isArray(all)) throw new Error();
  const active = new Map((Array.isArray(sessions) ? sessions : []).map((s) => [s.id, s]));
  const explicitEmployeeIds = selectedReviewIds(team);
  if (explicitEmployeeIds.length < 2) throw new Error();
  const employees = team.employees
    .filter((e) => explicitEmployeeIds.includes(e.id) || e.id === team.moderatorEmployee?.id)
    .map((previous) => {
      const e = all.find((item) => item.id === previous.id && item.teamAgentId === previous.teamAgentId);
      if (!e) throw new Error();
      return {
        ...e,
        defaultTarget: resolveEffectiveEmployeeTarget(e, active.get(e.activeSessionId)),
        isCoordinator: isLeaderEmployee(e) || isModeratorSeat(e),
      };
    });
  const snapshot = buildPeerReviewSeatSpecs({ employees, explicitEmployeeIds });
  if (snapshot.seats.length < 2) throw new Error();
  return {
    ...team,
    employees,
    snapshot,
    moderatorEmployee: employees.find((e) => e.id === team.moderatorEmployee?.id) ?? null,
  };
}
