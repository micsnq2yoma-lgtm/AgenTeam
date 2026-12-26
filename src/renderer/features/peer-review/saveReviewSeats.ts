import { buildEmployeeDefaultTarget, provisionEmployeeSession } from '../team-templates/templateProvisioner';
import {
  ADVISORY_TEAM_COORDINATOR_GUARDRAILS,
  resolveAdvisoryTeamReadOnlyPermissionMode,
} from '../../../shared/advisoryTeamPolicy';
import type { RuntimeType } from '../../../shared/types/runtime';
import { deleteSession, updateSession } from '@/api/sessionClient';
import { createEmployee } from '@/config/services/employeeService';
import type { TemplateMemberDraft } from '@/features/team-templates/builtinTemplates';
import type { AdvisoryTeamCandidate } from './peerReviewConfig';

export interface SeatEditState {
  employeeId: string;
  draft: TemplateMemberDraft;
  dirty: boolean;
  isNew?: boolean;
}

// Keep existing employee records intact. The active session is authoritative at dispatch.
export async function saveReviewSeats(candidate: AdvisoryTeamCandidate, seats: SeatEditState[]) {
  let ids = seats.map((s) => s.employeeId);
  const dirtySeats = seats.filter((item) => item.dirty && !item.isNew);
  await Promise.all(
    dirtySeats.map(async (item) => {
      const { runtime, providerId, model, reasoningEffort } = item.draft;
      const defaultTarget = { runtime, providerId, model, reasoningEffort };
      const emp = candidate.employees.find((e) => e.id === item.employeeId);
      if (emp?.activeSessionId) {
        const { buildEmployeeSessionTargetPatch } = await import(
          '@/components/AgentSettings/TeamEmployeesTab'
        );
        await updateSession(emp.activeSessionId, buildEmployeeSessionTargetPatch(defaultTarget));
      } else throw new Error();
    }),
  );
  const added = seats.find((item) => item.isNew);
  if (added) {
    const { name, runtime, providerId, model, reasoningEffort, roleTitle } = added.draft;
    const session = await provisionEmployeeSession({
      agentDir: candidate.workspacePath,
      name,
      runtime,
      providerId,
      model,
      reasoningEffort,
      permissionMode: 'plan',
      advisoryReadOnly: true,
    });
    try {
      const created = await createEmployee({
        name,
        roleTitle,
        teamAgentId: candidate.teamId,
        activeSessionId: session.id,
        defaultTarget: buildEmployeeDefaultTarget(added.draft),
        coordinatorGuardrails: ADVISORY_TEAM_COORDINATOR_GUARDRAILS,
        permissionMode: resolveAdvisoryTeamReadOnlyPermissionMode(runtime as RuntimeType),
      });
      ids = ids.map((id) => (id === added.employeeId ? created.id : id));
    } catch (error) {
      await deleteSession(session.id);
      throw error;
    }
  }
  return ids;
}
