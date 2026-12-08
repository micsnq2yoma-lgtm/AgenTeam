import type { EmployeeRecord } from '@/config/services/employeeService';

type LeaderEmployeeCandidate = Pick<EmployeeRecord, 'name' | 'roleTitle'>;

const LEADER_ROLE_TITLE_ZH_PATTERN = /(?:负责人|^(?:总控|主控)(?:智能体)?)$/;
const LEADER_ROLE_TITLE_EN_PATTERN = /^(?:(?:project|team|advisory|tech|engineering|product|execution)\s+)?lead(?:er)?$|^(?:team\s+)?coordinator$/i;

const LEADER_NAME_ZH_PATTERN = /负责人$/;
const LEADER_NAME_EN_PATTERN = /^(?:project|team|advisory)\s+lead(?:er)?$/i;

function normalizeLabel(value: string | undefined): string {
  return (value ?? '').trim().replace(/\s+/g, ' ');
}

/**
 * Identify whether a persisted EmployeeRecord represents a team leader
 * (e.g. built-in templates' Project Lead / Advisory Lead or equivalent roles).
 *
 * `EmployeeRecord` does not persist a separate `roleKind` flag, so recognition
 * checks `roleTitle` first (authoritative when present, preventing false
 * positives on non-leader executors/advisors) and falls back to `name` only
 * when `roleTitle` is unset. Non-employee sessions (including manually pinned
 * ones) pass `undefined` and always return `false`.
 */
export function isLeaderEmployee(employee?: LeaderEmployeeCandidate | null): boolean {
  if (!employee) return false;

  const roleTitle = normalizeLabel(employee.roleTitle);
  if (roleTitle) {
    return LEADER_ROLE_TITLE_ZH_PATTERN.test(roleTitle) || LEADER_ROLE_TITLE_EN_PATTERN.test(roleTitle);
  }

  const name = normalizeLabel(employee.name);
  if (!name) return false;
  return LEADER_NAME_ZH_PATTERN.test(name) || LEADER_NAME_EN_PATTERN.test(name);
}
