/** Version shared with Rust's SYSTEM_SKILLS_VERSION contract. */
export const SYSTEM_SKILLS_VERSION = '103';

/**
 * Canonical Skill names that are part of AgenTeam's always-available runtime
 * contract.
 *
 * The effective project/global winner for these names cannot be disabled as
 * an ordinary Skill. The task, memory and knowledge-curator skills back managed
 * workflows, while agenteam-cli, agenteam-docs and agenteam-knowledge are the
 * product's baseline operation, product-knowledge and library-retrieval surfaces.
 */
export const REQUIRED_SYSTEM_SKILLS = [
  'agenteam-task-alignment',
  'agenteam-memory',
  'agenteam-memory-update',
  'agenteam-memory-gardener',
  'agenteam-memory-molt',
  'agenteam-cli',
  'agenteam-anydoc',
  'agenteam-speech-recognition',
  'agenteam-mail',
  'agenteam-task-automation',
  'agenteam-docs',
  'agenteam-knowledge',
  'agenteam-knowledge-curator',
  'agenteam-user-profile',
  'agenteam-proactive',
] as const;

export type RequiredSystemSkill = typeof REQUIRED_SYSTEM_SKILLS[number];

/**
 * Product workflow turns need stronger admission than an ordinary required
 * Skill name. The hash binds the turn to the exact app-shipped instructions;
 * Runtime adapters additionally prove that their birth inventory revision is
 * still current before dispatch.
 */
export interface ProductSystemSkillRequirement {
  name: 'agenteam-task-alignment';
  sourceLocalId: 'agenteam-task-alignment';
  systemSkillsVersion: typeof SYSTEM_SKILLS_VERSION;
  contentSha256: string;
}

export const TASK_ALIGNMENT_SKILL_REQUIREMENT: ProductSystemSkillRequirement = {
  name: 'agenteam-task-alignment',
  sourceLocalId: 'agenteam-task-alignment',
  systemSkillsVersion: SYSTEM_SKILLS_VERSION,
  contentSha256: '1177792977afc174bf16bd5302accdc59829c9693dcba397105dc0ac9dbd51ea',
};

export type SystemSkillAdmissionRequirement =
  | RequiredSystemSkill
  | ProductSystemSkillRequirement;

export function isProductSystemSkillRequirement(
  value: SystemSkillAdmissionRequirement,
): value is ProductSystemSkillRequirement {
  return typeof value === 'object' && value !== null;
}

/** Renderer input is untrusted; only the compiled product contract is valid. */
export function assertKnownProductSystemSkillRequirement(
  value: unknown,
): ProductSystemSkillRequirement {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid product system Skill requirement');
  }
  const candidate = value as Record<string, unknown>;
  const expected = TASK_ALIGNMENT_SKILL_REQUIREMENT;
  if (
    candidate.name !== expected.name
    || candidate.sourceLocalId !== expected.sourceLocalId
    || candidate.systemSkillsVersion !== expected.systemSkillsVersion
    || candidate.contentSha256 !== expected.contentSha256
    || Object.keys(candidate).some(key => ![
      'name',
      'sourceLocalId',
      'systemSkillsVersion',
      'contentSha256',
    ].includes(key))
  ) {
    throw new Error('Unknown or stale product system Skill requirement');
  }
  return expected;
}

const REQUIRED_SYSTEM_SKILL_SET = new Set<string>(REQUIRED_SYSTEM_SKILLS);

/**
 * Product-owned system skills retired after rebrand or workflow consolidation.
 * Kept in lockstep with `RETIRED_SYSTEM_SKILLS` in `src-tauri/src/commands.rs`
 * so both Rust startup sync and Node startup seeding/migration share one list.
 */
export const RETIRED_SYSTEM_SKILLS = [
  'myagents-sensor',
  'task-alignment',
  'task-implement',
  'myagents-cli',
  'myagents-anydoc',
  'myagents-docs',
  'myagents-memory-update',
  'myagents-memory-gardener',
  'myagents-memory-molt',
  'myagents-speech-recognition',
  'myagents-task-alignment',
  'myagents-task-automation',
  // v99: Plaud is a recording connector now; its Agent tool skill is retired.
  'agenteam-plaud',
] as const;

export type RetiredSystemSkill = typeof RETIRED_SYSTEM_SKILLS[number];

const RETIRED_SYSTEM_SKILL_SET = new Set<string>(RETIRED_SYSTEM_SKILLS);

export function isRequiredSystemSkill(name: string): name is RequiredSystemSkill {
  return REQUIRED_SYSTEM_SKILL_SET.has(name);
}

export function isRetiredSystemSkill(name: string): name is RetiredSystemSkill {
  return RETIRED_SYSTEM_SKILL_SET.has(name.toLowerCase());
}

export function isLegacyBundledSeedSkipName(name: string): boolean {
  const lower = name.toLowerCase();
  return RETIRED_SYSTEM_SKILL_SET.has(lower) || lower.startsWith('myagents-');
}

/** Canonicalize persisted disabled names so required contracts stay enabled. */
export function withoutRequiredSystemSkills(names: readonly unknown[]): string[] {
  return names.filter((name): name is string => (
    typeof name === 'string' && !isRequiredSystemSkill(name)
  ));
}

function dedupeSkillNames(
  names: readonly unknown[],
  filter: (name: string) => boolean,
): { list: string[]; changed: boolean } {
  const seen = new Set<string>();
  const list: string[] = [];
  let changed = false;
  for (const raw of names) {
    if (typeof raw !== 'string') {
      changed = true;
      continue;
    }
    if (!filter(raw)) {
      changed = true;
      continue;
    }
    if (seen.has(raw)) {
      changed = true;
      continue;
    }
    seen.add(raw);
    list.push(raw);
  }
  return { list, changed };
}

/**
 * Deduplicate `seeded` and `disabled` arrays in `skills-config.json` and purge
 * retired system skill names (while preserving required system skills enabled).
 */
export function sanitizeSkillsConfigLists(input: {
  seeded?: readonly unknown[];
  disabled?: readonly unknown[];
}): { seeded: string[]; disabled: string[]; changed: boolean } {
  const seededResult = dedupeSkillNames(
    Array.isArray(input.seeded) ? input.seeded : [],
    (name) => !isRetiredSystemSkill(name) && !name.toLowerCase().startsWith('myagents-'),
  );
  const disabledResult = dedupeSkillNames(
    Array.isArray(input.disabled) ? input.disabled : [],
    (name) => !isRequiredSystemSkill(name) && !isRetiredSystemSkill(name),
  );
  return {
    seeded: seededResult.list,
    disabled: disabledResult.list,
    changed: seededResult.changed || disabledResult.changed,
  };
}
