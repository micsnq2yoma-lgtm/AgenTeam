import { isLeaderEmployee } from '../../../shared/leaderEmployee';
import type { ChannelConfig } from '../../../shared/types/agent';
import type { EmployeeRecord } from './employeeService';

export interface ResolvedTeamLeaderBinding {
  boundEmployeeId: string;
  defaultSessionId: string;
}

/**
 * Resolve the team's leader employee for default IM channel binding.
 *
 * Uses the shared `isLeaderEmployee` single source of truth and matches the
 * Rust `team_commands::leader_binding_for_team_in_dir` ordering:
 * deterministic ascending `(createdAt, id)`. Returns `null` when the team
 * has no leader employee with a non-empty `activeSessionId` (never falls back
 * to a non-leader member).
 */
export function resolveTeamLeaderBinding(
  employees: readonly EmployeeRecord[],
): ResolvedTeamLeaderBinding | null {
  const ordered = [...employees].sort((a, b) => {
    const createdCmp = (a.createdAt ?? '').localeCompare(b.createdAt ?? '');
    return createdCmp !== 0 ? createdCmp : a.id.localeCompare(b.id);
  });
  const leader = ordered.find(
    emp => isLeaderEmployee(emp) && emp.activeSessionId.trim().length > 0,
  );
  if (!leader) return null;
  return {
    boundEmployeeId: leader.id,
    defaultSessionId: leader.activeSessionId.trim(),
  };
}

/**
 * Build a consistent ChannelConfig binding patch when the user selects a target
 * session or explicitly clears the channel's default binding in UI.
 *
 * Keeps `boundEmployeeId` synchronized with `defaultSessionId` so a previously
 * bound leader employee never shadows a manually chosen session, and records
 * `bindingExplicitlyCleared: true` when the user clears the binding so backend
 * startup fallback respects the explicit choice.
 */
export function buildChannelBindingPatch(
  nextSessionId: string | undefined,
  employees: readonly EmployeeRecord[],
): Pick<ChannelConfig, 'defaultSessionId' | 'boundEmployeeId' | 'bindingExplicitlyCleared'> {
  const trimmed = nextSessionId?.trim();
  if (!trimmed) {
    return {
      defaultSessionId: undefined,
      boundEmployeeId: undefined,
      bindingExplicitlyCleared: true,
    };
  }
  const matchedEmployee = employees.find(
    emp => emp.activeSessionId.trim() === trimmed,
  );
  return {
    defaultSessionId: trimmed,
    boundEmployeeId: matchedEmployee?.id,
    bindingExplicitlyCleared: undefined,
  };
}
