/** A session can be displayed without granting either claimant authority. */
export function uniqueActiveEmployee<T extends { activeSessionId: string }>(
  employees: readonly T[], sessionId: string,
): T | undefined {
  let found: T | undefined;
  for (const employee of employees) {
    if (employee.activeSessionId !== sessionId) continue;
    if (found) return undefined;
    found = employee;
  }
  return found;
}
