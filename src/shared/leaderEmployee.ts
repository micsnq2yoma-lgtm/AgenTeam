export interface LeaderEmployeeCandidate {
  name?: string;
  roleTitle?: string;
}

const LEADER_ROLE_TITLE_ZH_PATTERN = /(?:负责人|^(?:总控|主控)(?:智能体)?)$/;
const LEADER_ROLE_TITLE_EN_PATTERN =
  /^(?:(?:project|team|advisory|tech|engineering|product|execution)\s+)?lead(?:er)?$|^(?:team\s+)?coordinator$/i;

const LEADER_NAME_ZH_PATTERN = /负责人$/;
const LEADER_NAME_EN_PATTERN = /^(?:project|team|advisory)\s+lead(?:er)?$/i;

function normalizeLabel(value: string | undefined): string {
  return (value ?? '').trim().replace(/\s+/g, ' ');
}

/**
 * Shared pure policy identifying whether a persisted employee record represents
 * a team leader (used by both Renderer sidebar/UI and Node meeting orchestrator).
 *
 * Checks `roleTitle` first (authoritative when present) and falls back to `name`
 * only when `roleTitle` is unset.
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
