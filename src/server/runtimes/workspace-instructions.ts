import { coordinatorInstructions } from '../employees/coordinator-guardrails';
// Cross-Runtime Workspace Instructions & Layered Soul Assembly (ISS-005)
//
// Reads layered instruction files uniformly across all four runtimes:
//   - L0 Global User Profile: ~/.agenteam/profile/USER.md (falls back to
//     .claude/rules/03-USER.md when absent; deduplicates when both exist)
//   - L1 Team Soul: <workspace>/TEAM.md + soul/SOUL.md + soul/MEMORY.md
//     (100% backward-compatible with CLAUDE.md + .claude/CLAUDE.md + .claude/rules/*.md)
//   - L2 Employee Persona: <workspace>/employees/<employeeId>/IDENTITY.md or
//     ~/.agenteam/sessions-v2/<sessionId>.persona.md (hard-capped at 4 KB,
//     injected as <agenteam-employee-persona>; NEVER written into .claude/rules/)
//
// Format is replicated from Claude Code's getClaudeMds() in utils/claudemd.ts:
//   "Contents of {absolutePath} (project instructions, checked into the codebase):\n\n{content}"
//
// Security hardening (v0.1.68+):
//   - Symlinks rejected: companion files and directory entries use lstat semantics.
//     Prevents a repo-local symlink from exfiltrating files outside the workspace
//     (e.g. `.claude/rules/x.md -> ~/.ssh/id_rsa`) into the model prompt.
//   - Recursion depth bounded (MAX_DEPTH) to defuse symlink loops on directories.
//   - File count / per-file size / total size caps to prevent prompt inflation attacks
//     and excessive context usage.

import { createHash } from 'crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, statSync, type Dirent } from 'fs';
import { dirname, extname, join, relative } from 'path';

import {
  findEmployeeBySessionId,
  resolveEmployeeIdentityPath,
  resolveGlobalUserProfilePath,
  resolveSessionPersonaPath,
} from '../employees/employee-store';
import { workspacePathsEqual } from '../../shared/workspacePath';

// ─── Constants (replicated from Claude Code utils/claudemd.ts) ───

const MEMORY_INSTRUCTION_PROMPT =
  'Codebase and user instructions are shown below. Be sure to adhere to these instructions. ' +
  'IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.';

const PROJECT_DESCRIPTION = '(project instructions, checked into the codebase)';
const GLOBAL_OWNER_DESCRIPTION = '(global user profile, authoritative across all teams)';
const TEAM_USER_SUPPLEMENT_DESCRIPTION =
  '(team-specific user observations supplementing the global user profile)';

// ─── Resource limits (security hardening) ───
//
// These bounds are intentionally generous — a well-maintained project's
// CLAUDE.md + rules is typically under 50KB. Bounds are here to defuse
// pathological / malicious inputs, not to constrain normal use.

const MAX_DEPTH = 8;                       // rules/ recursion depth
const MAX_FILES = 64;                      // max rule files injected
const MAX_BYTES_PER_FILE = 256 * 1024;     // 256KB per file
const MAX_TOTAL_BYTES = 1 * 1024 * 1024;   // 1MB aggregate

/**
 * Hard byte cap for L2 employee persona injection so per-employee identity
 * never blows past Antigravity's 20K rule budget or crowds out shared team soul.
 */
export const MAX_EMPLOYEE_PERSONA_BYTES = 4 * 1024;
const PERSONA_TRUNCATION_SUFFIX = '\n\n[... employee persona truncated to 4KB budget ...]';

// ─── Types ───

interface WorkspaceInstruction {
  path: string;     // absolute path
  content: string;  // trimmed content
  description?: string;
}

interface CollectBudget {
  totalBytes: number;
  truncated: boolean;
}

export interface LayeredSoulOptions {
  /** Override `~/.agenteam` root directory (for tests or custom installations). */
  homeDir?: string;
  /** Override the exact L0 global user profile path (`~/.agenteam/profile/USER.md`). */
  userProfilePath?: string;
  /**
   * ISS-005 Phase 3: Active runtime execution directory (`cwd`).
   * When it differs from `soulHomeDir`, runtimes natively discover project rules
   * inside `executionCwd` rather than `soulHomeDir`, so the full team soul from
   * `soulHomeDir` is injected and SHA-256 deduplicated against `executionCwd`.
   */
  executionCwd?: string;
}

export interface EmployeePersonaResolveOptions {
  runtime?: import('../../shared/types/runtime').RuntimeType;
  workspacePath?: string;
  sessionId?: string;
  employeeId?: string;
  /** Explicit inline persona text (takes highest precedence when non-empty). */
  personaText?: string;
  /** Override `~/.agenteam` root directory (for tests or custom installations). */
  homeDir?: string;
}

export interface ResolvedEmployeePersona {
  employeeId?: string;
  source: 'inline' | 'workspace-identity' | 'session-persona';
  sourcePath?: string;
  content: string;
  truncated: boolean;
  originalBytes: number;
  effectiveBytes: number;
}

// ─── File reading helpers ───

/** Read a single regular file if it exists, non-symlink, and within size cap. */
function isInstructionDirectory(path: string): boolean {
  try { return lstatSync(path).isDirectory(); } catch { return false; }
}

function readIfExists(filePath: string, description?: string): WorkspaceInstruction | null {
  try {
    if (!existsSync(filePath)) return null;
    // lstat — we reject symlinks at the file level, just like for directory entries.
    // A repo-level `CLAUDE.md -> /etc/passwd` should not get injected.
    const st = lstatSync(filePath);
    if (!st.isFile()) return null;
    if (st.size > MAX_BYTES_PER_FILE) {
      console.warn(`[workspace-instructions] Skipping oversized file (${st.size} bytes > ${MAX_BYTES_PER_FILE}): ${filePath}`);
      return null;
    }
    const content = readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, '').trim();
    if (!content) return null;
    return { path: filePath, content, ...(description ? { description } : {}) };
  } catch {
    return null;
  }
}

/**
 * Safely read a file inside a workspace subdirectory, rejecting symlinks on
 * every intermediate directory segment and the leaf file itself.
 */
function readWorkspaceSegmentFile(
  workspacePath: string,
  segments: readonly string[],
  description?: string,
): WorkspaceInstruction | null {
  let cursor = workspacePath;
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = join(cursor, segments[i]!);
    if (!isInstructionDirectory(cursor)) return null;
  }
  return readIfExists(join(cursor, segments[segments.length - 1]!), description);
}

/**
 * Recursively collect .md files from a rules directory.
 *
 * Safety:
 *   - Symlinks (file and directory) are skipped — Dirent.isSymbolicLink() on
 *     readdirSync({ withFileTypes: true }) uses lstat semantics.
 *   - Depth bounded by MAX_DEPTH to defuse symlink loops that escape the isSymbolicLink
 *     check on bizarre filesystems.
 *   - File count bounded by MAX_FILES.
 *   - Per-file and total byte budgets enforced.
 *
 * Sort-by-name kept for determinism (mirrors Claude Code's processMdRules()).
 */
function collectRuleFiles(
  dir: string,
  out: WorkspaceInstruction[],
  budget: CollectBudget,
  depth = 0,
  maxTotalBytes = MAX_TOTAL_BYTES,
): void {
  if (depth > MAX_DEPTH) {
    if (!budget.truncated) {
      console.warn(`[workspace-instructions] rules/ recursion depth exceeded (${MAX_DEPTH}) at ${dir}`);
      budget.truncated = true;
    }
    return;
  }
  if (out.length >= MAX_FILES) return;

  let entries: Dirent[];
  try {
    if (!isInstructionDirectory(dir)) return;
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // ENOENT / EACCES — silently skip
  }
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

  for (const ent of entries) {
    if (out.length >= MAX_FILES) {
      if (!budget.truncated) {
        console.warn(`[workspace-instructions] rule file count cap reached (${MAX_FILES})`);
        budget.truncated = true;
      }
      return;
    }

    // Reject symlinks at both the file and directory level.
    // Dirent from readdirSync({ withFileTypes: true }) uses lstat — symlinks
    // surface as isSymbolicLink() rather than their target type.
    if (ent.isSymbolicLink()) continue;

    const full = join(dir, ent.name);

    if (ent.isDirectory()) {
      collectRuleFiles(full, out, budget, depth + 1, maxTotalBytes);
      continue;
    }

    if (!ent.isFile() || extname(ent.name).toLowerCase() !== '.md') continue;

    // Size caps (per-file + aggregate) checked via lstat — Dirent doesn't carry size.
    let size: number;
    try {
      size = statSync(full).size;
    } catch {
      continue;
    }
    if (size > MAX_BYTES_PER_FILE) {
      console.warn(`[workspace-instructions] Skipping oversized rule file (${size} bytes): ${full}`);
      continue;
    }
    if (budget.totalBytes + size > maxTotalBytes) {
      if (!budget.truncated) {
        console.warn(`[workspace-instructions] Total rules size cap reached (${maxTotalBytes} bytes) at ${full}`);
        budget.truncated = true;
      }
      return;
    }

    try {
      const content = readFileSync(full, 'utf-8').replace(/^\uFEFF/, '').trim();
      if (!content) continue;
      out.push({ path: full, content });
      budget.totalBytes += size;
    } catch {
      // skip unreadable entries
    }
  }
}

// ─── L0 Global User Profile + L1 Team Soul helpers ───

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isWorkspaceUserRulePath(workspacePath: string, filePath: string): boolean {
  const rel = relative(workspacePath, filePath).replaceAll('\\', '/').toLowerCase();
  return rel === '.claude/rules/03-user.md';
}

// Policy is owned by Rust. Resolve against the soul home, never a mounted cwd.
// A shared home has one native rule audience. For explicit injection use the
// intersection when the current principal cannot be distinguished.
function profileAccess(workspace: string, options?: LayeredSoulOptions) {
  const home = dirname(dirname(resolveGlobalUserProfilePath({ homeDir: options?.homeDir })));
  const memory = join(home, 'knowledge', 'memory');
  const policy = join(memory, 'reader-policy.json');
  try {
    if (!existsSync(policy)) return true;
    const { blocked } = JSON.parse(readFileSync(policy, 'utf8'));
    if (!Array.isArray(blocked)) return false;
    if (!blocked.length) return true;
    const projects: { agentId?: string; path: string; teamHomePath?: string }[] =
      JSON.parse(readFileSync(join(home, 'projects.json'), 'utf8').replace(/^\uFEFF/, ''));
    const owners = projects.filter(p => workspacePathsEqual(workspace, p.teamHomePath || p.path));
    return owners.length > 0 && owners.every(p => p.agentId && !blocked.includes(p.agentId));
  } catch {
    return false;
  }
}

function verifiedProfile(entry: WorkspaceInstruction, options?: LayeredSoulOptions): boolean {
  const home = dirname(dirname(resolveGlobalUserProfilePath({ homeDir: options?.homeDir })));
  const relativePath = relative(home, entry.path).replaceAll('\\', '/');
  const identity = sha256Text(relativePath);
  const receipt = join(home, 'knowledge', 'memory', 'profile-receipts', identity + '.json');
  try {
    if (!existsSync(receipt)) return true; // pre-migration or unmanaged legacy profile
    const state = JSON.parse(readFileSync(receipt, 'utf8'));
    const raw = readFileSync(entry.path, 'utf8');
    return state.identity === identity && !state.conflict && !state.pending
      && state.sha256 === sha256Text(raw) && raw.replace(/^\uFEFF/, '').trim() === entry.content;
  } catch {
    return false;
  }
}

function layeredProfile(workspace: string, options?: LayeredSoulOptions) {
  const allowed = profileAccess(workspace, options);
  const global = allowed ? readGlobalOwnerProfile(options) : null;
  return {
    globalProfile: global && verifiedProfile(global, options) ? global : null,
    rules: () => readClaudeRulesOnly(workspace).filter(rule =>
      !isWorkspaceUserRulePath(workspace, rule.path) || (allowed && verifiedProfile(rule, options))),
  };
}

function readGlobalOwnerProfile(options?: LayeredSoulOptions): WorkspaceInstruction | null {
  const profilePath = options?.userProfilePath?.trim()
    || resolveGlobalUserProfilePath({ homeDir: options?.homeDir });
  // Also reject a symlinked parent `profile/` directory.
  if (!isInstructionDirectory(dirname(profilePath))) return null;
  return readIfExists(profilePath, GLOBAL_OWNER_DESCRIPTION);
}

/**
 * When both L0 global `USER.md` and workspace `.claude/rules/03-USER.md` exist,
 * strip lines already present in the global profile so only team-specific
 * observations remain as a lightweight supplement.
 */
export function extractTeamUserProfileSupplement(
  globalProfile: string,
  workspaceUserProfile: string,
): string {
  if (sha256Text(globalProfile.trim()) === sha256Text(workspaceUserProfile.trim())) {
    return '';
  }
  const globalLines = new Set(
    globalProfile
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
  );
  const uniqueLines: string[] = [];
  for (const rawLine of workspaceUserProfile.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    // Skip HTML comments and divider lines when checking whether real new facts exist.
    if (/^<!--.*-->$/.test(trimmed) || /^-{3,}$/.test(trimmed)) continue;
    if (globalLines.has(trimmed)) continue;
    uniqueLines.push(rawLine);
  }
  // If only markdown headings remain without body lines, treat as empty supplement.
  const hasSubstantiveLine = uniqueLines.some((line) => !/^#{1,6}\s/.test(line.trim()));
  if (!hasSubstantiveLine) return '';
  return uniqueLines.join('\n').trim();
}

/**
 * Read new-layout L1 Team Soul files (`TEAM.md`, `soul/SOUL.md`, `soul/MEMORY.md`).
 * Backward-compatible with legacy `CLAUDE.md` and `.claude/rules/*.md`.
 */
function readNewLayoutTeamSoulFiles(workspacePath: string): WorkspaceInstruction[] {
  const files: WorkspaceInstruction[] = [];
  const teamMd = readIfExists(join(workspacePath, 'TEAM.md'));
  if (teamMd) files.push(teamMd);
  const soulMd = readWorkspaceSegmentFile(workspacePath, ['soul', 'SOUL.md']);
  if (soulMd) files.push(soulMd);
  const memoryMd = readWorkspaceSegmentFile(workspacePath, ['soul', 'MEMORY.md']);
  if (memoryMd) files.push(memoryMd);
  return files;
}

/**
 * Read only .claude/rules/*.md (for Codex — CLAUDE.md itself is loaded natively via -c flag).
 */
function readClaudeRulesOnly(workspacePath: string): WorkspaceInstruction[] {
  const rules: WorkspaceInstruction[] = [];
  if (!isInstructionDirectory(join(workspacePath, '.claude'))) return rules;
  const budget: CollectBudget = { totalBytes: 0, truncated: false };
  collectRuleFiles(join(workspacePath, '.claude', 'rules'), rules, budget);
  return rules;
}

/**
 * Merge L0 global user profile with legacy `.claude/rules/*.md`:
 * - If global `USER.md` exists, place it first and reduce workspace `03-USER.md`
 *   to team-specific unique supplement (or drop it completely if duplicated).
 * - If global `USER.md` does not exist, preserve workspace `03-USER.md` verbatim.
 */
function applyGlobalOwnerProfileToRules(
  workspacePath: string,
  rules: WorkspaceInstruction[],
  globalProfile: WorkspaceInstruction | null,
): WorkspaceInstruction[] {
  if (!globalProfile) return rules;
  const processed: WorkspaceInstruction[] = [];
  for (const rule of rules) {
    if (!isWorkspaceUserRulePath(workspacePath, rule.path)) {
      processed.push(rule);
      continue;
    }
    const supplement = extractTeamUserProfileSupplement(globalProfile.content, rule.content);
    if (supplement) {
      processed.push({
        path: rule.path,
        content: supplement,
        description: TEAM_USER_SUPPLEMENT_DESCRIPTION,
      });
    }
  }
  return processed;
}

function dedupeBySha256(
  entries: readonly WorkspaceInstruction[],
  initialSeen?: Set<string>,
): WorkspaceInstruction[] {
  const seen = initialSeen ? new Set(initialSeen) : new Set<string>();
  const out: WorkspaceInstruction[] = [];
  for (const entry of entries) {
    const hash = sha256Text(entry.content);
    if (seen.has(hash)) continue;
    seen.add(hash);
    out.push(entry);
  }
  return out;
}

// ─── L2 Employee Persona (4 KB hard cap, isolated from .claude/rules/) ───

/**
 * Truncate UTF-8 text to at most `maxBytes` without splitting multi-byte characters.
 */
export function truncateUtf8ToByteLimit(
  text: string,
  maxBytes: number = MAX_EMPLOYEE_PERSONA_BYTES,
): { content: string; truncated: boolean; originalBytes: number; effectiveBytes: number } {
  const trimmed = text.trim();
  const originalBytes = Buffer.byteLength(trimmed, 'utf8');
  if (originalBytes <= maxBytes) {
    return {
      content: trimmed,
      truncated: false,
      originalBytes,
      effectiveBytes: originalBytes,
    };
  }
  const suffixBytes = Buffer.byteLength(PERSONA_TRUNCATION_SUFFIX, 'utf8');
  const headBudget = Math.max(0, maxBytes - suffixBytes);
  let bytes = 0;
  let endIndex = 0;
  for (const ch of trimmed) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > headBudget) break;
    bytes += chBytes;
    endIndex += ch.length;
  }
  const head = trimmed.slice(0, endIndex).trimEnd();
  const content = headBudget > 0 ? `${head}${PERSONA_TRUNCATION_SUFFIX}` : trimmed.slice(0, 0);
  return {
    content,
    truncated: true,
    originalBytes,
    effectiveBytes: Buffer.byteLength(content, 'utf8'),
  };
}

/**
 * Resolve L2 employee persona from:
 *   1. explicit inline `personaText`
 *   2. `<workspace>/employees/<employeeId>/IDENTITY.md`
 *   3. `~/.agenteam/sessions-v2/<sessionId>.persona.md`
 *
 * Enforces symlink rejection, safe identifier checks, and the 4 KB byte cap.
 */
export function resolveEmployeePersona(
  options: EmployeePersonaResolveOptions,
): ResolvedEmployeePersona | null {
  const explicit = options.personaText?.trim();
  const employeeIdFromOption = options.employeeId?.trim() || undefined;
  const resolvedEmployeeId =
    employeeIdFromOption
    ?? (options.sessionId
      ? findEmployeeBySessionId(options.sessionId, { homeDir: options.homeDir })?.id
      : undefined);

  if (explicit) {
    const capped = truncateUtf8ToByteLimit(explicit, MAX_EMPLOYEE_PERSONA_BYTES);
    return {
      ...(resolvedEmployeeId ? { employeeId: resolvedEmployeeId } : {}),
      source: 'inline',
      ...capped,
    };
  }

  if (options.workspacePath && resolvedEmployeeId) {
    const identityPath = resolveEmployeeIdentityPath(options.workspacePath, resolvedEmployeeId);
    if (identityPath) {
      // Reject symlinks on `employees/`, `<employeeId>/`, and `IDENTITY.md`.
      const entry = readWorkspaceSegmentFile(options.workspacePath, [
        'employees',
        resolvedEmployeeId,
        'IDENTITY.md',
      ]);
      if (entry) {
        const capped = truncateUtf8ToByteLimit(entry.content, MAX_EMPLOYEE_PERSONA_BYTES);
        return {
          employeeId: resolvedEmployeeId,
          source: 'workspace-identity',
          sourcePath: entry.path,
          ...capped,
        };
      }
    }
  }

  if (options.sessionId) {
    const personaPath = resolveSessionPersonaPath(options.sessionId, { homeDir: options.homeDir });
    if (personaPath && isInstructionDirectory(dirname(personaPath))) {
      const entry = readIfExists(personaPath);
      if (entry) {
        const capped = truncateUtf8ToByteLimit(entry.content, MAX_EMPLOYEE_PERSONA_BYTES);
        return {
          ...(resolvedEmployeeId ? { employeeId: resolvedEmployeeId } : {}),
          source: 'session-persona',
          sourcePath: entry.path,
          ...capped,
        };
      }
    }
  }

  return null;
}

/**
 * Format L2 employee persona as an isolated `<agenteam-employee-persona>` prompt block.
 */
export function formatEmployeePersonaBlock(options: EmployeePersonaResolveOptions): string {
  const resolved = resolveEmployeePersona(options);
  const instructions = coordinatorInstructions(options);
  if (!resolved || !resolved.content) return instructions;
  const safeContent = resolved.content.replaceAll(
    '</agenteam-employee-persona>',
    '&lt;/agenteam-employee-persona&gt;',
  );
  const attrs = [
    resolved.employeeId ? `employee-id="${resolved.employeeId.replaceAll('"', '')}"` : '',
    `source="${resolved.source}"`,
  ].filter(Boolean);
  return [
    `<agenteam-employee-persona ${attrs.join(' ')}>`,
    'This section defines your individual employee identity and role boundaries for this session.',
    'It takes precedence over generic placeholder identity while remaining subject to L0 owner preferences and L1 team rules.',
    '',
    safeContent,
    '</agenteam-employee-persona>',
    ...(instructions ? [instructions] : []),
  ].join('\n');
}

// ─── Snapshot (Memory Refresh tracking) ───

/**
 * Snapshot of the instruction files a Runtime loads at Session birth
 * (`TEAM.md`, `soul/SOUL.md`, `soul/MEMORY.md`, `CLAUDE.md`, `.claude/CLAUDE.md`,
 * and `.claude/rules`), with the same symlink rejection and size, count and depth
 * caps. Paths are workspace-relative with `/` separators.
 */
export function readWorkspaceInstructionSnapshot(
  workspacePath: string,
): Array<{ path: string; content: string }> {
  const instructions: WorkspaceInstruction[] = [];
  const budget: CollectBudget = { totalBytes: 0, truncated: false };
  const candidates: Array<WorkspaceInstruction | null> = [
    readIfExists(join(workspacePath, 'TEAM.md')),
    readWorkspaceSegmentFile(workspacePath, ['soul', 'SOUL.md']),
    readWorkspaceSegmentFile(workspacePath, ['soul', 'MEMORY.md']),
    readIfExists(join(workspacePath, 'CLAUDE.md')),
    isInstructionDirectory(join(workspacePath, '.claude'))
      ? readIfExists(join(workspacePath, '.claude', 'CLAUDE.md'))
      : null,
  ];
  for (const instruction of candidates) {
    if (!instruction) continue;
    const bytes = Buffer.byteLength(instruction.content, 'utf8');
    if (budget.totalBytes + bytes > MAX_TOTAL_BYTES) break;
    budget.totalBytes += bytes;
    instructions.push(instruction);
  }
  if (isInstructionDirectory(join(workspacePath, '.claude'))) {
    collectRuleFiles(join(workspacePath, '.claude', 'rules'), instructions, budget);
  }
  return instructions.map(({ path, content }) => ({
    path: relative(workspacePath, path).replaceAll('\\', '/'),
    content,
  }));
}

// ─── Formatting (replicates Claude Code getClaudeMds() output) ───

function formatInstructions(instructions: WorkspaceInstruction[]): string {
  if (instructions.length === 0) return '';

  const blocks = instructions.map(
    ({ path, content, description }) =>
      `Contents of ${path} ${description ?? PROJECT_DESCRIPTION}:\n\n${content}`,
  );

  return `${MEMORY_INSTRUCTION_PROMPT}\n\n${blocks.join('\n\n')}`;
}

// ─── Runtime-specific resolvers ───

export interface AntigravitySkillIndexEntry {
  name: string;
  description?: string;
  skillMdPath: string;
  disableModelInvocation?: boolean;
}

/**
 * Format an `<agenteam-skills>` progressive-disclosure index for Antigravity
 * `systemPrompt.append` without writing any files into the user's workspace.
 */
export function formatAntigravitySkillsIndex(
  skills: readonly AntigravitySkillIndexEntry[],
): string {
  const entries = skills.filter(
    (skill) =>
      skill.disableModelInvocation !== true
      && skill.name.trim().length > 0
      && skill.skillMdPath.trim().length > 0,
  );
  if (entries.length === 0) return '';
  const lines = entries.map((skill) => {
    const desc = skill.description?.trim();
    return desc
      ? `- ${skill.name.trim()} (${skill.skillMdPath.trim()}): ${desc}`
      : `- ${skill.name.trim()} (${skill.skillMdPath.trim()})`;
  });
  return [
    '<agenteam-skills>',
    'Active AgenTeam skills available on demand (read the referenced SKILL.md when a task matches):',
    ...lines,
    '</agenteam-skills>',
  ].join('\n');
}

/**
 * Format an `<agenteam-workspace-layout>` prompt block when the team's Soul Home
 * (`soulHomeDir`) is decoupled from the runtime execution working directory (`executionCwd`).
 */
export function formatDualDirectoryLayoutNotice(params: {
  soulHomeDir?: string;
  executionCwd?: string;
  additionalReadWriteDirs?: readonly string[];
}): string {
  const soulHomeDir = params.soulHomeDir?.trim() ?? '';
  const executionCwd = params.executionCwd?.trim() ?? '';
  if (!soulHomeDir || !executionCwd || workspacePathsEqual(soulHomeDir, executionCwd)) {
    return '';
  }
  const extraDirs = (params.additionalReadWriteDirs ?? [])
    .map((dir) => dir.trim())
    .filter((dir) => dir.length > 0 && !workspacePathsEqual(dir, executionCwd) && !workspacePathsEqual(dir, soulHomeDir));

  const lines = [
    '<agenteam-workspace-layout>',
    `Execution Working Directory (cwd): ${executionCwd}`,
    `Team Soul & Memory Home (trusted read/write): ${soulHomeDir}`,
    ...(extraDirs.length > 0 ? [`Additional Mounted Directories: ${extraDirs.join(', ')}`] : []),
    '',
    'Directory boundary rules:',
    '- Run repository commands (git, build, tests, code edits) directly in your current working directory (Execution Working Directory).',
    '- Read and write team soul, memory logs (`memory/`), drafts (`drafts/`), temporary work (`workspace/`), and employee persona files ONLY inside Team Soul & Memory Home.',
    '- NEVER write AgenTeam memory, soul, or persona files into the Execution Working Directory so external Git repositories stay 100% clean.',
    '</agenteam-workspace-layout>',
  ];
  return lines.join('\n');
}

function isDualDirectoryLayout(soulHomeDir: string, executionCwd?: string): boolean {
  const trimmedExec = executionCwd?.trim() ?? '';
  return Boolean(trimmedExec && soulHomeDir && !workspacePathsEqual(soulHomeDir, trimmedExec));
}

function readLegacyClaudeRootFiles(workspacePath: string): WorkspaceInstruction[] {
  const names = isInstructionDirectory(join(workspacePath, '.claude'))
    ? ['CLAUDE.md', '.claude/CLAUDE.md']
    : ['CLAUDE.md'];
  return names
    .map((name) => readIfExists(join(workspacePath, name)))
    .filter((entry): entry is WorkspaceInstruction => entry !== null);
}

/**
 * Builtin SDK & Claude Code CLI supplement:
 * - Single-directory mode (`soulHomeDir === executionCwd`): both runtimes natively
 *   load `CLAUDE.md`, `.claude/CLAUDE.md`, and `.claude/rules/*.md`, so we only
 *   append L0 global `USER.md` and L1 new-layout `TEAM.md`/`soul/*` (zero noise
 *   for legacy workspaces).
 * - Dual-directory mode (`soulHomeDir !== executionCwd`): native discovery runs in
 *   `executionCwd` (external code repo), so we hash `executionCwd`'s native Claude
 *   files to avoid duplication and inject the complete L0 + L1 Team Soul from
 *   `soulHomeDir` (both new layout and legacy `CLAUDE.md`/`.claude/rules/*.md`).
 */
export function resolveNativeClaudeLayeredSoulInstructions(
  workspacePath: string,
  options?: LayeredSoulOptions,
): string {
  const dualMode = isDualDirectoryLayout(workspacePath, options?.executionCwd);
  const nativeRoot = dualMode ? options!.executionCwd!.trim() : workspacePath;

  const nativeSeen = new Set<string>();
  const nativeClaude = [
    ...readLegacyClaudeRootFiles(nativeRoot),
    ...readClaudeRulesOnly(nativeRoot),
  ];
  for (const entry of nativeClaude) {
    nativeSeen.add(sha256Text(entry.content));
  }

  const { globalProfile, rules } = layeredProfile(workspacePath, options);
  const candidates: WorkspaceInstruction[] = [];
  if (globalProfile) {
    // Always inject the global user profile when present, even if workspace
    // 03-USER.md is absent or differs, and explicitly mark it authoritative.
    candidates.push(globalProfile);
    nativeSeen.delete(sha256Text(globalProfile.content));
  }
  candidates.push(...readNewLayoutTeamSoulFiles(workspacePath));

  if (dualMode) {
    // Native Claude discovery ran in `executionCwd`, not `soulHomeDir`; include
    // soulHomeDir's legacy CLAUDE.md and .claude/rules/*.md so team soul is intact.
    candidates.push(...readLegacyClaudeRootFiles(workspacePath));
    candidates.push(
      ...applyGlobalOwnerProfileToRules(
        workspacePath,
        rules(),
        globalProfile,
      ),
    );
  }

  const deduped = dedupeBySha256(candidates, nativeSeen);
  return formatInstructions(deduped);
}

/**
 * Antigravity (`agy`) resolver:
 *   - Native files `AGENTS.md` / `GEMINI.md` in `executionCwd` (or `soulHomeDir`) are hashed first for deduplication
 *   - L0 global user profile (`~/.agenteam/profile/USER.md`, authoritative)
 *   - L1 new-layout team soul (`TEAM.md`, `soul/SOUL.md`, `soul/MEMORY.md`)
 *   - L1 legacy fallback (`CLAUDE.md`, `.claude/CLAUDE.md`, `.claude/rules/*.md`,
 *     with `03-USER.md` deduplicated/supplemented when L0 global profile exists)
 *   - In dual-directory mode, also overlays external repo's `CLAUDE.md`/`.claude/rules/*.md`
 *     with SHA-256 deduplication so engineering conventions stack cleanly
 *   - Progressive-disclosure `<agenteam-skills>` index
 */
export function resolveAntigravityWorkspaceInstructions(
  workspacePath: string,
  options?: LayeredSoulOptions & { skills?: readonly AntigravitySkillIndexEntry[] },
): string {
  const dualMode = isDualDirectoryLayout(workspacePath, options?.executionCwd);
  const nativeRoot = dualMode ? options!.executionCwd!.trim() : workspacePath;

  // Antigravity natively discovers AGENTS.md and GEMINI.md at the active cwd.
  // Hash them so we skip injecting copies with identical content (saves agy's 20K rule budget).
  const seenHashes = new Set<string>();
  for (const nativeFile of ['AGENTS.md', 'GEMINI.md']) {
    const nativeEntry = readIfExists(join(nativeRoot, nativeFile));
    if (nativeEntry) seenHashes.add(sha256Text(nativeEntry.content));
  }

  const { globalProfile, rules } = layeredProfile(workspacePath, options);
  const newLayout = readNewLayoutTeamSoulFiles(workspacePath);
  const legacyRoot = readLegacyClaudeRootFiles(workspacePath);
  const legacyRules = applyGlobalOwnerProfileToRules(
    workspacePath,
    rules(),
    globalProfile,
  );

  const externalRepoOverlay: WorkspaceInstruction[] = dualMode
    ? [
        ...readLegacyClaudeRootFiles(nativeRoot),
        ...readClaudeRulesOnly(nativeRoot).filter(rule => !isWorkspaceUserRulePath(nativeRoot, rule.path)),
      ]
    : [];

  const candidates: WorkspaceInstruction[] = [
    ...(globalProfile ? [globalProfile] : []),
    ...newLayout,
    ...legacyRoot,
    ...legacyRules,
    ...externalRepoOverlay,
  ];

  const deduped = dedupeBySha256(candidates, seenHashes);

  const sections: string[] = [];
  const formattedRules = formatInstructions(deduped);
  if (formattedRules) sections.push(formattedRules);
  const skillsIndex = options?.skills ? formatAntigravitySkillsIndex(options.skills) : '';
  if (skillsIndex) sections.push(skillsIndex);
  return sections.join('\n\n');
}

/**
 * Codex resolver:
 * CLAUDE.md at the active cwd is loaded natively via `-c project_doc_fallback_filenames=["CLAUDE.md"]`.
 * - Single-directory mode: injects L0 + L1 new-layout + deduplicated `.claude/rules/*.md`.
 * - Dual-directory mode: native discovery runs in `executionCwd`, so injects the full
 *   `soulHomeDir` L0 + L1 (including `soulHomeDir/CLAUDE.md`) plus external repo's
 *   `.claude/rules/*.md`, all SHA-256 deduplicated against `executionCwd/CLAUDE.md`.
 */
export function resolveCodexWorkspaceInstructions(
  workspacePath: string,
  options?: LayeredSoulOptions,
): string {
  const dualMode = isDualDirectoryLayout(workspacePath, options?.executionCwd);
  const nativeRoot = dualMode ? options!.executionCwd!.trim() : workspacePath;

  const seenHashes = new Set<string>();
  const nativeClaudeMd = readIfExists(join(nativeRoot, 'CLAUDE.md'));
  if (nativeClaudeMd) seenHashes.add(sha256Text(nativeClaudeMd.content));

  const { globalProfile, rules } = layeredProfile(workspacePath, options);
  const newLayout = readNewLayoutTeamSoulFiles(workspacePath);
  const soulLegacyRoot = dualMode ? readLegacyClaudeRootFiles(workspacePath) : [];
  const legacyRules = applyGlobalOwnerProfileToRules(
    workspacePath,
    rules(),
    globalProfile,
  );
  const externalRepoRules = dualMode ? readClaudeRulesOnly(nativeRoot).filter(rule => !isWorkspaceUserRulePath(nativeRoot, rule.path)) : [];

  const candidates: WorkspaceInstruction[] = [
    ...(globalProfile ? [globalProfile] : []),
    ...newLayout,
    ...soulLegacyRoot,
    ...legacyRules,
    ...externalRepoRules,
  ];

  return formatInstructions(dedupeBySha256(candidates, seenHashes));
}
