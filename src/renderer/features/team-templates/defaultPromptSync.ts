import { patchProject as defaultPatchProject } from '@/config/services/projectService';
import type { EmployeeRecord } from '@/config/services/employeeService';
import type { Project, ProjectPatch } from '@/config/types';
import { isLeaderEmployee } from '../../../shared/leaderEmployee';
import {
  buildTeamMdWithWorkDir,
  getBuiltinTeamTemplate,
  getMemberIdentityPrompt,
  getTemplateModePrompts,
  resolveMemberPresetId,
  resolvePromptLocale,
  type PromptLocale,
  type TeamTemplateId,
  type TemplateDomainMode,
} from './builtinTemplates';
import { writeWorkspaceTextFile as defaultWriteWorkspaceTextFile } from './templateProvisioner';

/** Hard UTF-8 byte ceiling for L2 per-employee IDENTITY.md files (ISS-005). */
export const EMPLOYEE_IDENTITY_MAX_BYTES = 4096;

const utf8Encoder = new TextEncoder();

export function isBuiltinTeamTemplateId(
  value: string | undefined | null,
): value is TeamTemplateId {
  return value === 'project-execution' || value === 'advisory-team';
}

/**
 * Hard guard: only projects with no explicit `templateSource` (legacy teams) or
 * `templateSource === 'builtin'` may be overwritten by built-in prompt templates.
 * Teams created via `imported-team-bundle` or custom `user` templates are protected.
 */
export function canSyncDefaultPromptsForProject(
  project: Pick<Project, 'templateSource'> | null | undefined,
): boolean {
  if (!project?.templateSource) return true;
  return project.templateSource === 'builtin';
}

export function resolvePrimaryLinkedWorkDir(
  project: Pick<Project, 'workingDirectories'> | null | undefined,
): string | undefined {
  const dirs = project?.workingDirectories;
  if (!dirs || dirs.length === 0) return undefined;
  for (const mount of dirs) {
    const trimmed = mount?.path?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

export interface DefaultPromptSyncDefaults {
  detectedTemplateId: TeamTemplateId | null;
  detectedDomainMode: TemplateDomainMode;
  linkedWorkDir: string | undefined;
  locale: PromptLocale;
}

/**
 * Inspect the current Project to derive automatic defaults for the
 * "Sync default prompts" confirmation dialog:
 * - `detectedTemplateId`: only `'project-execution'` or `'advisory-team'`;
 *   otherwise `null` so legacy / manually-created teams choose explicitly.
 * - `detectedDomainMode`: `'coding'` when `workingDirectories` is non-empty,
 *   otherwise `'general'`.
 */
export function resolveDefaultPromptSyncDefaults(
  project: Pick<Project, 'templateId' | 'templateSource' | 'workingDirectories'> | null | undefined,
  language?: string,
): DefaultPromptSyncDefaults {
  const detectedTemplateId =
    canSyncDefaultPromptsForProject(project) && isBuiltinTeamTemplateId(project?.templateId)
      ? project.templateId
      : null;
  const linkedWorkDir = resolvePrimaryLinkedWorkDir(project);
  const detectedDomainMode: TemplateDomainMode = linkedWorkDir ? 'coding' : 'general';
  return {
    detectedTemplateId,
    detectedDomainMode,
    linkedWorkDir,
    locale: resolvePromptLocale(language),
  };
}

/**
 * Enforce a strict `< 4096` UTF-8 byte ceiling on an `IDENTITY.md` payload
 * without splitting multi-byte UTF-8 code points (body <= 4094 B + `\n` <= 4095 B).
 */
export function clampIdentityPromptToMaxBytes(
  content: string,
  maxBytes = EMPLOYEE_IDENTITY_MAX_BYTES,
): string {
  const trimmed = content.trim();
  if (!trimmed) return '';
  const withNewline = `${trimmed}\n`;
  if (utf8Encoder.encode(withNewline).byteLength < maxBytes) {
    return withNewline;
  }

  let acc = '';
  let byteLen = 0;
  // Reserve 2 bytes so body + trailing '\n' stays strictly < maxBytes (<= 4095 B).
  const budget = Math.max(0, maxBytes - 2);
  for (const ch of trimmed) {
    const chBytes = utf8Encoder.encode(ch).byteLength;
    if (byteLen + chBytes > budget) break;
    acc += ch;
    byteLen += chBytes;
  }
  return acc ? `${acc.trimEnd()}\n` : '';
}

/**
 * Assemble the synced `TEAM.md` content directly from the single-source
 * built-in template and preserve the linked working directory section when set.
 */
export function buildSyncedTeamMd(
  templateId: TeamTemplateId,
  domainMode: TemplateDomainMode,
  linkedWorkDir: string | undefined,
  language?: string,
): string {
  const template = getBuiltinTeamTemplate(templateId);
  const locale = resolvePromptLocale(language);
  const rawTeamMd = getTemplateModePrompts(template, domainMode).teamMd[locale];
  return buildTeamMdWithWorkDir(rawTeamMd, linkedWorkDir, locale);
}

/**
 * Resolve the latest built-in default `IDENTITY.md` for a team member based on
 * whether they are the team lead (`lead`) or another member/advisor (`member`).
 */
export function buildSyncedEmployeeIdentityMd(
  templateId: TeamTemplateId,
  domainMode: TemplateDomainMode,
  employee: Pick<EmployeeRecord, 'name' | 'roleTitle'>,
  language?: string,
): string {
  const template = getBuiltinTeamTemplate(templateId);
  const roleKind = isLeaderEmployee(employee) ? 'lead' : 'member';
  const presetId =
    resolveMemberPresetId(template, roleKind)
    ?? resolveMemberPresetId(template, 'member')
    ?? template.members[0]?.id;
  if (!presetId) return '';
  const raw = getMemberIdentityPrompt(template, domainMode, presetId, language);
  return clampIdentityPromptToMaxBytes(raw, EMPLOYEE_IDENTITY_MAX_BYTES);
}

export interface SyncTeamDefaultPromptsInput {
  workspacePath: string;
  project?: Project | null;
  templateId: TeamTemplateId;
  domainMode: TemplateDomainMode;
  language?: string;
  syncTeamMd: boolean;
  syncIdentities: boolean;
  employees?: readonly Pick<EmployeeRecord, 'id' | 'name' | 'roleTitle'>[];
  writeFile?: (workspacePath: string, relativePath: string, content: string) => Promise<void>;
  patchProject?: (projectId: string, updates: ProjectPatch) => Promise<Project | null>;
}

export interface SyncTeamDefaultPromptsResult {
  teamMd: string | null;
  writtenFiles: string[];
  updatedEmployeeCount: number;
  recordedTemplateId: boolean;
}

/**
 * Sync built-in default prompts into an existing team workspace.
 *
 * Safety invariants (never violated):
 * - Only writes `TEAM.md` + `CLAUDE.md` (when `syncTeamMd` is true) and
 *   `employees/<id>/IDENTITY.md` (when `syncIdentities` is true, <= 4 KB UTF-8).
 * - NEVER touches `SOUL.md`, `02-SOUL.md`, `MEMORY.md`, `04-MEMORY.md`,
 *   `memory/`, or `USER.md`.
 * - Records `templateId` on the Project if it previously had no built-in
 *   `templateId`, enabling automatic detection on future syncs.
 */
export async function syncTeamDefaultPrompts(
  input: SyncTeamDefaultPromptsInput,
): Promise<SyncTeamDefaultPromptsResult> {
  const {
    workspacePath,
    project,
    templateId,
    domainMode,
    language,
    syncTeamMd,
    syncIdentities,
    employees = [],
    writeFile = defaultWriteWorkspaceTextFile,
    patchProject = (id, updates) => defaultPatchProject(id, updates),
  } = input;

  if (!canSyncDefaultPromptsForProject(project)) {
    throw new Error(
      `Refusing to overwrite default prompts for protected team (templateSource=${String(project?.templateSource)})`,
    );
  }

  if (!syncTeamMd && !syncIdentities) {
    return {
      teamMd: null,
      writtenFiles: [],
      updatedEmployeeCount: 0,
      recordedTemplateId: false,
    };
  }

  const writtenFiles: string[] = [];
  let teamMd: string | null = null;

  if (syncTeamMd) {
    const linkedWorkDir = resolvePrimaryLinkedWorkDir(project);
    teamMd = buildSyncedTeamMd(templateId, domainMode, linkedWorkDir, language);
    await writeFile(workspacePath, 'TEAM.md', teamMd);
    writtenFiles.push('TEAM.md');
    await writeFile(workspacePath, 'CLAUDE.md', teamMd);
    writtenFiles.push('CLAUDE.md');
  }

  let updatedEmployeeCount = 0;
  if (syncIdentities && employees.length > 0) {
    for (const employee of employees) {
      const identityMd = buildSyncedEmployeeIdentityMd(
        templateId,
        domainMode,
        employee,
        language,
      );
      if (!identityMd) continue;
      const relativePath = `employees/${employee.id}/IDENTITY.md`;
      await writeFile(workspacePath, relativePath, identityMd);
      writtenFiles.push(relativePath);
      updatedEmployeeCount += 1;
    }
  }

  let recordedTemplateId = false;
  if (project?.id && project.templateId !== templateId) {
    try {
      await patchProject(project.id, {
        templateId,
        templateSource: 'builtin',
      });
      recordedTemplateId = true;
    } catch (err) {
      // Prompt files are already written on disk; keep metadata update non-fatal
      // so callers always refresh the rendered TEAM.md view instead of throwing.
      console.warn('[defaultPromptSync] Failed to persist templateId on project:', err);
    }
  }

  return {
    teamMd,
    writtenFiles,
    updatedEmployeeCount,
    recordedTemplateId,
  };
}
