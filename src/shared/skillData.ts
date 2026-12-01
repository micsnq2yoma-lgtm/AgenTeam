/**
 * Skill personal data directory contract.
 *
 * Skills must keep user-owned data (for example a reimbursement purpose list)
 * outside their installed folder, because `skill add --force` and
 * `skill remove` replace or delete that folder. The product provides one
 * per-user root and every runtime that may execute Skill scripts receives it
 * through {@link SKILL_DATA_ROOT_ENV}, so Skills never guess home paths.
 *
 * The Rust integrated terminal injects the same variable; the literal values
 * are pinned by `skillData.parity.test.ts`.
 */

/** Environment variable carrying the absolute skill-data root. */
export const SKILL_DATA_ROOT_ENV = 'AGENTEAM_SKILL_DATA_ROOT';

/** Directory name of the root inside the AgenTeam data directory. */
export const SKILL_DATA_DIR_NAME = 'skill-data';

/**
 * A Skill folder name is safe to join under the data root only when it is a
 * single, non-special path segment. Installed Skill folder names already pass
 * the installer's checks; this guards the data-directory join independently.
 */
export function isSafeSkillDataName(name: string): boolean {
  return name.length > 0
    && name.length <= 128
    && name !== '.'
    && name !== '..'
    && !/[\\/\0:]/u.test(name)
    && name.trim() === name;
}
