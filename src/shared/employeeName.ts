export const EMPLOYEE_NAME_DUPLICATE_CODE = 'EMPLOYEE_NAME_DUPLICATE';
export const DEFAULT_EMPLOYEE_DISPLAY_NAME = '未命名智能体';

export interface EmployeeNameLike {
  id: string;
  /** Missing/empty on legacy incomplete records; both live project aliases are accepted. */
  teamAgentId?: string | null;
  name: string;
  activeSessionId?: string;
  createdAt?: string;
  updatedAt?: string;
}

function normalizeTeamTargets(teamAgentId: string | readonly string[] | null | undefined): Set<string> {
  const values = typeof teamAgentId === 'string' ? [teamAgentId] : (teamAgentId ?? []);
  const targets = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed) targets.add(trimmed);
  }
  return targets;
}

function employeeTeamTarget(employee: Pick<EmployeeNameLike, 'teamAgentId'>): string {
  return typeof employee.teamAgentId === 'string' ? employee.teamAgentId.trim() : '';
}

/**
 * Normalize an employee display name for per-team uniqueness comparison:
 * trim outer whitespace, collapse consecutive whitespace runs to one space,
 * and fold case to lowercase.
 */
export function normalizeEmployeeNameKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function formatDuplicateEmployeeNameError(name: string): string {
  const display = name.trim() || DEFAULT_EMPLOYEE_DISPLAY_NAME;
  return `当前团队已存在同名智能体「${display}」`;
}

export function findDuplicateEmployeeInTeam<T extends EmployeeNameLike>(
  employees: readonly T[],
  teamAgentId: string | readonly string[] | null | undefined,
  candidateName: string,
  excludeEmployeeId?: string,
): T | undefined {
  const targetKey = normalizeEmployeeNameKey(candidateName);
  const targets = normalizeTeamTargets(teamAgentId);
  if (targets.size === 0 || !targetKey) return undefined;
  return employees.find(
    (emp) =>
      targets.has(employeeTeamTarget(emp))
      && emp.id !== excludeEmployeeId
      && normalizeEmployeeNameKey(emp.name) === targetKey,
  );
}

/**
 * Allocate a unique display name within a team by appending ` (2)`, ` (3)`, ...
 * when the base name's normalized key is already taken. Mutates `usedKeys` to
 * record the newly allocated key.
 */
export function allocateUniqueEmployeeName(
  baseName: string,
  usedKeys: Set<string>,
): string {
  const base = baseName.trim() || DEFAULT_EMPLOYEE_DISPLAY_NAME;
  const baseKey = normalizeEmployeeNameKey(base);
  if (!usedKeys.has(baseKey)) {
    usedKeys.add(baseKey);
    return base;
  }
  let suffix = 2;
  while (true) {
    const candidate = `${base} (${suffix})`;
    const candidateKey = normalizeEmployeeNameKey(candidate);
    if (!usedKeys.has(candidateKey)) {
      usedKeys.add(candidateKey);
      return candidate;
    }
    suffix += 1;
  }
}

function parseTimestampMs(raw?: string): number {
  if (!raw) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(raw.trim());
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

export interface DeduplicatedEmployeeRename {
  employeeId: string;
  activeSessionId: string;
  previousName: string;
  nextName: string;
}

/**
 * Idempotently deduplicate same-team employee name collisions.
 * Keeps the most recently active record (`updatedAt` DESC, then `createdAt` DESC,
 * then original index ASC) with its original name and renames older collisions
 * to `原名 (2)`, `原名 (3)`, ...
 */
export function deduplicateTeamEmployeeNames<T extends EmployeeNameLike>(
  employees: readonly T[],
): { employees: T[]; renamed: DeduplicatedEmployeeRename[] } {
  const teamIndices = new Map<string, number[]>();
  for (let i = 0; i < employees.length; i += 1) {
    const teamId = employees[i]!.teamAgentId ?? '';
    // Legacy incomplete records without a team identity never share a bucket:
    // grouping them together would rename unrelated historical employees.
    if (!teamId.trim()) continue;
    let bucket = teamIndices.get(teamId);
    if (!bucket) {
      bucket = [];
      teamIndices.set(teamId, bucket);
    }
    bucket.push(i);
  }

  let next: T[] | null = null;
  const renamed: DeduplicatedEmployeeRename[] = [];

  for (const indices of teamIndices.values()) {
    const byKey = new Map<string, number[]>();
    for (const idx of indices) {
      const key = normalizeEmployeeNameKey(employees[idx]!.name);
      let group = byKey.get(key);
      if (!group) {
        group = [];
        byKey.set(key, group);
      }
      group.push(idx);
    }

    let hasDuplicate = false;
    for (const group of byKey.values()) {
      if (group.length > 1) {
        hasDuplicate = true;
        break;
      }
    }
    if (!hasDuplicate) continue;

    if (!next) {
      next = employees.map((item) => ({ ...item }));
    }

    const usedKeys = new Set<string>(byKey.keys());
    const duplicateGroups = Array.from(byKey.values())
      .filter((group) => group.length > 1)
      .sort((a, b) => a[0]! - b[0]!);

    for (const group of duplicateGroups) {
      const sorted = [...group].sort((a, b) => {
        const updatedDiff = parseTimestampMs(next![b]!.updatedAt) - parseTimestampMs(next![a]!.updatedAt);
        if (updatedDiff !== 0) return updatedDiff;
        const createdDiff = parseTimestampMs(next![b]!.createdAt) - parseTimestampMs(next![a]!.createdAt);
        if (createdDiff !== 0) return createdDiff;
        return a - b;
      });

      for (let i = 1; i < sorted.length; i += 1) {
        const idx = sorted[i]!;
        const target = next[idx]!;
        const previousName = target.name;
        const nextName = allocateUniqueEmployeeName(previousName, usedKeys);
        target.name = nextName;
        renamed.push({
          employeeId: target.id,
          activeSessionId: target.activeSessionId ?? '',
          previousName,
          nextName,
        });
      }
    }
  }

  return {
    employees: next ?? [...employees],
    renamed,
  };
}
