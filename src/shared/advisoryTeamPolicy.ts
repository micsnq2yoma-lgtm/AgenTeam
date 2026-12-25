import type { CoordinatorGuardrails, EmployeeRecord } from './types/employee';
import type { RuntimeType } from './types/runtime';

export const ADVISORY_TEAM_TEMPLATE_ID = 'advisory-team';

export const ADVISORY_TEAM_COORDINATOR_GUARDRAILS: Readonly<CoordinatorGuardrails> = Object.freeze({
  forbidDirectCodeWrites: true,
});

export const ADVISORY_TEAM_READONLY_PERMISSION_MODES: Readonly<Record<RuntimeType, string>> = Object.freeze({
  'claude-code': 'plan',
  antigravity: 'plan',
  codex: 'read-only-unattended',
  builtin: 'plan',
});

export const PEER_REVIEW_BLIND_LABEL = '独立初审（未提供他席内容 · 已工具审计）';
export const PEER_REVIEW_HOMOGENEOUS_LABEL = '同源模型多视角';
export const PEER_REVIEW_HETEROGENEOUS_LABEL = '异构多模型';

const MODERATOR_NAME_OR_ROLE_RE =
  /(?:^|[\s·\-_/（(])(?:主持|主持人|圆桌主持|圆桌主持人|总装|moderator|advisory[-_\s]?lead|facilitator|chair)(?:$|[\s·\-_/）)])/i;

export function resolveAdvisoryTeamReadOnlyPermissionMode(runtime: RuntimeType): string {
  return ADVISORY_TEAM_READONLY_PERMISSION_MODES[runtime] ?? 'plan';
}

/**
 * Ensures any employee created under the `advisory-team` template carries the
 * mandatory `forbidDirectCodeWrites: true` guardrail (preventing the P0
 * `full_access` unguarded default).
 */
export function enforceAdvisoryTeamEmployeeGuardrails<
  T extends { coordinatorGuardrails?: CoordinatorGuardrails } & Record<string, unknown>,
>(employee: T, templateId?: string | null): T & { coordinatorGuardrails?: CoordinatorGuardrails } {
  if (templateId !== ADVISORY_TEAM_TEMPLATE_ID) {
    return employee;
  }
  return {
    ...employee,
    coordinatorGuardrails: {
      ...employee.coordinatorGuardrails,
      forbidDirectCodeWrites: true,
    },
  };
}

/**
 * Returns true when an employee acts as a non-voting moderator/lead seat
 * (e.g. "主持", "圆桌主持", "Moderator", "advisory-lead") that should be
 * excluded from R1/R2 voting seats by default unless explicitly selected.
 */
export function isModeratorSeat(
  employee: Pick<EmployeeRecord, 'name' | 'roleTitle'> & {
    id?: string;
    roleId?: string;
    isCoordinator?: boolean;
  },
): boolean {
  if (employee.isCoordinator === true) return true;
  if (employee.roleId && /^advisory[-_]?lead$/i.test(employee.roleId.trim())) return true;
  const name = employee.name?.trim() ?? '';
  const roleTitle = employee.roleTitle?.trim() ?? '';
  return MODERATOR_NAME_OR_ROLE_RE.test(name) || MODERATOR_NAME_OR_ROLE_RE.test(roleTitle);
}
