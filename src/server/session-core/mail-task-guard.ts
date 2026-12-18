import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve, sep } from 'node:path';

/**
 * Unattended Builtin tool-surface narrowing for scheduled Tasks authorized to
 * access mail (Mail Connector Phase 2, Plan AAA).
 *
 * Defense-in-depth against Prompt Injection exfiltration: when a scheduled Task
 * holds a mail authorization entry (or config cannot be safely parsed), Builtin
 * `canUseTool` and `PreToolUse` hooks enforce a strict default-deny allowlist:
 *   - structured `agenteam mail` read-only / safe-attachment subcommands only
 *     (never `draft-reply`, never unknown flags like `--port`);
 *   - structured `agenteam anydoc` local conversion/status/list/cancel/wait
 *     subcommands with `--file` and `--output` canonically contained inside
 *     the Task's workspace (symlinks/junctions escaping the workspace rejected);
 *   - NO `agenteam task` subcommands (blocks `task trigger test --spec-file`,
 *     `task create-direct`, `task run-now`, etc.) and NO arbitrary Bash;
 *   - file tools strictly inside the canonical workspace root (fail-closed on
 *     missing/unrecognized path args or symlink/junction escapes);
 *   - NO WebFetch, WebSearch, or external MCP tools.
 */

const PATH_REQUIRED_FILE_TOOLS = new Set([
  'Read',
  'NotebookRead',
  'Write',
  'Edit',
  'MultiEdit',
]);

const WORKSPACE_SCOPED_SEARCH_TOOLS = new Set([
  'Glob',
  'Grep',
  'LS',
]);

// Reject any shell metacharacter, tilde expansion, backslash escape, brace/glob
// expansion, subshell, comment, or variable expansion at the raw command string
// layer so the executing shell cannot rewrite literal argv.
const FORBIDDEN_SHELL_CHARS = /[;&|`><$%~\\{}*?[\]()#!]/;

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

const MAIL_SUBCOMMAND_FLAGS: Record<string, { valueFlags: Set<string>; boolFlags: Set<string> }> = {
  accounts: {
    valueFlags: new Set(),
    boolFlags: new Set(['--json', '--help', '-h']),
  },
  search: {
    valueFlags: new Set(['--account', '--mailbox', '--since', '--text', '--limit']),
    boolFlags: new Set(['--unseen', '--json', '--help', '-h']),
  },
  read: {
    valueFlags: new Set(['--account', '--uid', '--uid-validity', '--mailbox']),
    boolFlags: new Set(['--json', '--help', '-h']),
  },
  attachment: {
    valueFlags: new Set(['--account', '--uid', '--uid-validity', '--index', '--mailbox']),
    boolFlags: new Set(['--json', '--help', '-h']),
  },
};

export interface MailAccessPolicyLike {
  authorizedTasks?: Array<{ taskId?: string }>;
}

export interface MailTaskGuardActivation {
  active: boolean;
  reason: 'authorized' | 'config_unreadable_fail_closed' | 'not_authorized';
}

export function isMailAuthorizedTask(
  taskId: string | undefined | null,
  config: { mailAccessPolicy?: MailAccessPolicyLike } | null | undefined,
): boolean {
  const id = taskId?.trim();
  if (!id) return false;
  const list = config?.mailAccessPolicy?.authorizedTasks;
  if (!Array.isArray(list)) return false;
  return list.some((entry) => entry?.taskId === id);
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function tryReadJsonObject(filePath: string): { ok: true; value: Record<string, unknown> } | { ok: false } {
  try {
    const raw = readFileSync(filePath, 'utf-8');
    const parsed: unknown = JSON.parse(stripBom(raw));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

/**
 * Evaluate whether the unattended mail-task tool guard must be active for a
 * cron Task turn directly from disk. Fails CLOSED (active = true) whenever
 * `config.json` (and `.bak`) exist but cannot be read or parsed, so a transient
 * corruption or atomic-replace race can never reopen the full tool surface.
 */
export function evaluateMailTaskGuardActivation(
  taskId: string | undefined | null,
  configPath: string,
): MailTaskGuardActivation {
  const id = taskId?.trim();
  if (!id) {
    return { active: false, reason: 'not_authorized' };
  }
  const hasPrimary = existsSync(configPath);
  const bakPath = `${configPath}.bak`;
  const hasBak = existsSync(bakPath);
  if (!hasPrimary && !hasBak) {
    return { active: false, reason: 'not_authorized' };
  }
  if (hasPrimary) {
    const primary = tryReadJsonObject(configPath);
    if (!primary.ok) {
      // P1-1R: if the primary config exists but is corrupt/unreadable, never
      // fall back to a potentially stale `.bak` that might return not_authorized.
      return { active: true, reason: 'config_unreadable_fail_closed' };
    }
    return isMailAuthorizedTask(id, primary.value as { mailAccessPolicy?: MailAccessPolicyLike })
      ? { active: true, reason: 'authorized' }
      : { active: false, reason: 'not_authorized' };
  }
  if (hasBak) {
    const backup = tryReadJsonObject(bakPath);
    if (backup.ok) {
      return isMailAuthorizedTask(id, backup.value as { mailAccessPolicy?: MailAccessPolicyLike })
        ? { active: true, reason: 'authorized' }
        : { active: false, reason: 'not_authorized' };
    }
  }
  return { active: true, reason: 'config_unreadable_fail_closed' };
}

function normalizePathKey(pathValue: string): string {
  return process.platform === 'win32' ? pathValue.toLowerCase() : pathValue;
}

function isPrefixInside(root: string, target: string): boolean {
  const normRoot = normalizePathKey(root);
  const normTarget = normalizePathKey(target);
  if (normTarget === normRoot) return true;
  const rootWithSep = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normTarget.startsWith(rootWithSep);
}

/**
 * Verify that `candidatePath` resolves canonically inside `workspacePath`:
 *   1. `workspacePath` must exist and canonicalize via `realpathSync`.
 *   2. Lexical resolution must stay inside the lexical workspace root.
 *   3. No existing ancestor (nor the target itself) between the workspace root
 *      and `candidatePath` may be a symlink / junction escaping the workspace.
 *   4. The nearest existing ancestor's `realpathSync` must stay inside the
 *      canonical workspace root.
 * Fails closed (`false`) on any missing workspace, invalid path, or I/O error.
 */
export function isCanonicalPathInsideWorkspace(
  workspacePath: string,
  candidatePath: string,
): boolean {
  if (!workspacePath.trim() || !candidatePath.trim() || candidatePath.includes('\0')) {
    return false;
  }
  let realWorkspace: string;
  try {
    realWorkspace = realpathSync(workspacePath);
  } catch {
    return false;
  }

  const lexicalWorkspace = resolve(workspacePath);
  const resolvedTarget = isAbsolute(candidatePath)
    ? resolve(candidatePath)
    : resolve(lexicalWorkspace, candidatePath);

  if (!isPrefixInside(lexicalWorkspace, resolvedTarget) && !isPrefixInside(realWorkspace, resolvedTarget)) {
    return false;
  }

  // Walk upward from `resolvedTarget` until we find the nearest existing path.
  // Reject any symlink/junction along the existing chain inside the workspace.
  let probe = resolvedTarget;
  const visited = new Set<string>();
  while (!visited.has(probe)) {
    visited.add(probe);
    try {
      const stat = lstatSync(probe);
      if (stat.isSymbolicLink()) {
        return false;
      }
      const realProbe = realpathSync(probe);
      if (!isPrefixInside(realWorkspace, realProbe)) {
        return false;
      }
      // Also check every intermediate existing ancestor up to workspace root
      // so a symlinked parent directory cannot disguise a non-existent child.
      let ancestor = probe;
      while (
        normalizePathKey(ancestor) !== normalizePathKey(lexicalWorkspace)
        && normalizePathKey(ancestor) !== normalizePathKey(realWorkspace)
      ) {
        const parent = dirname(ancestor);
        if (parent === ancestor) break;
        const parentStat = lstatSync(parent);
        if (parentStat.isSymbolicLink()) {
          return false;
        }
        const realParent = realpathSync(parent);
        if (!isPrefixInside(realWorkspace, realParent)) {
          return false;
        }
        ancestor = parent;
      }
      return true;
    } catch {
      const parent = dirname(probe);
      if (parent === probe) {
        return false;
      }
      probe = parent;
    }
  }
  return false;
}

/**
 * Stricter variant for `--file` inputs: the target file MUST already exist on
 * disk, MUST NOT be a symlink, and MUST canonicalize inside the workspace root.
 */
export function isExistingCanonicalFileInsideWorkspace(
  workspacePath: string,
  candidatePath: string,
): boolean {
  if (!isCanonicalPathInsideWorkspace(workspacePath, candidatePath)) {
    return false;
  }
  const lexicalWorkspace = resolve(workspacePath);
  const resolvedTarget = isAbsolute(candidatePath)
    ? resolve(candidatePath)
    : resolve(lexicalWorkspace, candidatePath);
  try {
    const stat = lstatSync(resolvedTarget);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return false;
    }
    const realWorkspace = realpathSync(workspacePath);
    const realTarget = realpathSync(resolvedTarget);
    return isPrefixInside(realWorkspace, realTarget);
  } catch {
    return false;
  }
}

/**
 * Strict, shell-free argv tokenizer. Supports single/double quotes for paths
 * with spaces, rejects any shell metacharacter, expansion/glob/escape char,
 * control char, or unclosed quote at the raw command string layer.
 */
export function tokenizeSafeCommand(command: string): string[] | null {
  if (!command.trim() || hasAsciiControlChar(command) || FORBIDDEN_SHELL_CHARS.test(command)) {
    return null;
  }
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let tokenStarted = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      tokenStarted = true;
      continue;
    }
    if (ch === ' ') {
      if (tokenStarted) {
        tokens.push(current);
        current = '';
        tokenStarted = false;
      }
      continue;
    }
    current += ch;
    tokenStarted = true;
  }

  if (quote !== null) {
    return null;
  }
  if (tokenStarted) {
    tokens.push(current);
  }
  return tokens.length > 0 ? tokens : null;
}

function splitFlagToken(token: string): { flag: string; inlineValue?: string } {
  const eq = token.indexOf('=');
  if (eq > 0 && token.startsWith('--')) {
    return { flag: token.slice(0, eq), inlineValue: token.slice(eq + 1) };
  }
  return { flag: token };
}

function validateMailCliArgs(args: string[]): string | null {
  if (args.length === 0) {
    return 'Missing `agenteam mail` subcommand.';
  }
  const subcommand = args[0];
  if (subcommand === '--help' || subcommand === '-h') {
    return args.length === 1 ? null : 'Unexpected arguments after `agenteam mail --help`.';
  }
  const spec = MAIL_SUBCOMMAND_FLAGS[subcommand];
  if (!spec) {
    return `Subcommand \`agenteam mail ${subcommand}\` is blocked during mail-authorized unattended Task turns.`;
  }
  for (let i = 1; i < args.length; i += 1) {
    const raw = args[i];
    if (!raw.startsWith('-')) {
      return `Unexpected positional argument \`${raw}\` in \`agenteam mail ${subcommand}\`.`;
    }
    const { flag, inlineValue } = splitFlagToken(raw);
    if (spec.boolFlags.has(flag)) {
      if (inlineValue !== undefined) {
        return `Boolean flag \`${flag}\` does not accept a value.`;
      }
      continue;
    }
    if (spec.valueFlags.has(flag)) {
      if (inlineValue !== undefined) {
        if (!inlineValue.trim()) return `Flag \`${flag}\` requires a non-empty value.`;
        continue;
      }
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        return `Flag \`${flag}\` requires a value.`;
      }
      i += 1;
      continue;
    }
    return `Flag \`${flag}\` is not allowed in \`agenteam mail ${subcommand}\` during mail-authorized unattended Task turns.`;
  }
  return null;
}

function validateAnydocCliArgs(args: string[], workspacePath: string): string | null {
  if (args.length === 0) {
    return 'Missing `agenteam anydoc` subcommand.';
  }
  const subcommand = args[0];
  if (subcommand === '--help' || subcommand === '-h') {
    return args.length === 1 ? null : 'Unexpected arguments after `agenteam anydoc --help`.';
  }

  if (subcommand === 'convert') {
    let fileArg: string | null = null;
    let outputArg: string | null = null;
    for (let i = 1; i < args.length; i += 1) {
      const raw = args[i];
      if (!raw.startsWith('-')) {
        return `Unexpected positional argument \`${raw}\` in \`agenteam anydoc convert\`.`;
      }
      const { flag, inlineValue } = splitFlagToken(raw);
      if (flag === '--wait' || flag === '--json' || flag === '--help' || flag === '-h') {
        if (inlineValue !== undefined) {
          return `Boolean flag \`${flag}\` does not accept a value.`;
        }
        continue;
      }
      if (flag === '--file' || flag === '--output' || flag === '--password') {
        const value = inlineValue !== undefined ? inlineValue : args[i + 1];
        if (!value || (inlineValue === undefined && value.startsWith('-'))) {
          return `Flag \`${flag}\` requires a value.`;
        }
        if (inlineValue === undefined) i += 1;
        if (flag === '--file') {
          if (fileArg !== null) return '`agenteam anydoc convert` accepts at most one `--file`.';
          fileArg = value;
        } else if (flag === '--output') {
          if (outputArg !== null) return '`agenteam anydoc convert` accepts at most one `--output`.';
          outputArg = value;
        }
        continue;
      }
      return `Flag \`${flag}\` is not allowed in \`agenteam anydoc convert\` during mail-authorized unattended Task turns.`;
    }

    if (args.includes('--help') || args.includes('-h')) {
      return null;
    }
    if (!fileArg || /^[a-z][a-z0-9+.-]*:\/\//i.test(fileArg)) {
      return '`agenteam anydoc convert` requires a local `--file` path inside the Task workspace.';
    }
    if (!isExistingCanonicalFileInsideWorkspace(workspacePath, fileArg)) {
      return '`agenteam anydoc convert --file` must be an existing non-symlink file canonically inside the Task workspace.';
    }
    if (outputArg !== null && !isCanonicalPathInsideWorkspace(workspacePath, outputArg)) {
      return '`agenteam anydoc convert --output` must resolve canonically inside the Task workspace.';
    }
    return null;
  }

  if (subcommand === 'list') {
    for (let i = 1; i < args.length; i += 1) {
      const raw = args[i];
      if (!raw.startsWith('-')) {
        return `Unexpected positional argument \`${raw}\` in \`agenteam anydoc list\`.`;
      }
      const { flag, inlineValue } = splitFlagToken(raw);
      if (flag === '--json' || flag === '--help' || flag === '-h') {
        if (inlineValue !== undefined) return `Boolean flag \`${flag}\` does not accept a value.`;
        continue;
      }
      if (flag === '--limit') {
        const value = inlineValue !== undefined ? inlineValue : args[i + 1];
        if (!value || !/^\d+$/.test(value)) {
          return '`--limit` must be a positive integer.';
        }
        if (inlineValue === undefined) i += 1;
        continue;
      }
      return `Flag \`${flag}\` is not allowed in \`agenteam anydoc list\`.`;
    }
    return null;
  }

  if (subcommand === 'status' || subcommand === 'wait' || subcommand === 'cancel') {
    let jobIds = 0;
    let isHelp = false;
    for (let i = 1; i < args.length; i += 1) {
      const raw = args[i];
      if (raw === '--help' || raw === '-h') {
        isHelp = true;
        continue;
      }
      if (raw === '--json') {
        continue;
      }
      if (raw.startsWith('-')) {
        return `Flag \`${raw}\` is not allowed in \`agenteam anydoc ${subcommand}\`.`;
      }
      jobIds += 1;
    }
    if (!isHelp && jobIds !== 1) {
      return `\`agenteam anydoc ${subcommand}\` requires exactly one <job-id>.`;
    }
    return null;
  }

  return `Subcommand \`agenteam anydoc ${subcommand}\` is blocked during mail-authorized unattended Task turns.`;
}

function validateAllowedBashCommand(command: string, workspacePath: string): string | null {
  const argv = tokenizeSafeCommand(command);
  if (!argv) {
    return 'Unsafe or malformed Bash command is blocked during mail-authorized unattended Task turns.';
  }
  if (argv[0] !== 'agenteam') {
    return 'Only allowlisted `agenteam mail` and `agenteam anydoc` commands are allowed during mail-authorized unattended Task turns.';
  }
  const group = argv[1];
  if (group === 'mail') {
    return validateMailCliArgs(argv.slice(2));
  }
  if (group === 'anydoc') {
    return validateAnydocCliArgs(argv.slice(2), workspacePath);
  }
  return `Command \`agenteam ${group ?? ''}\` is blocked during mail-authorized unattended Task turns.`;
}

function collectCandidatePaths(input: unknown): string[] {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return [];
  }
  const record = input as Record<string, unknown>;
  const paths: string[] = [];
  const pathKeys = [
    'file_path',
    'filePath',
    'path',
    'notebook_path',
    'notebookPath',
    'target_file',
    'targetFile',
    'directory',
    'dir',
    'cwd',
  ];
  for (const key of pathKeys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      paths.push(value.trim());
    }
  }
  return paths;
}

export function mailAuthorizedTaskToolDenied(params: {
  toolName: string;
  input: unknown;
  workspacePath: string;
  mcpServer?: unknown;
}): string | null {
  const { toolName, input, workspacePath, mcpServer } = params;

  if (toolName.startsWith('mcp__') || mcpServer !== undefined) {
    return 'External MCP tools are blocked during mail-authorized unattended Task turns.';
  }

  if (toolName === 'Bash') {
    const command =
      input && typeof input === 'object' && typeof (input as Record<string, unknown>).command === 'string'
        ? ((input as Record<string, unknown>).command as string)
        : '';
    return validateAllowedBashCommand(command, workspacePath);
  }

  if (PATH_REQUIRED_FILE_TOOLS.has(toolName)) {
    const paths = collectCandidatePaths(input);
    if (paths.length === 0) {
      return `Tool \`${toolName}\` must specify an explicit path inside the Task workspace during mail-authorized unattended Task turns.`;
    }
    for (const targetPath of paths) {
      if (!isCanonicalPathInsideWorkspace(workspacePath, targetPath)) {
        return `File access outside the Task workspace (${targetPath}) is blocked during mail-authorized unattended Task turns.`;
      }
    }
    return null;
  }

  if (WORKSPACE_SCOPED_SEARCH_TOOLS.has(toolName)) {
    if (!workspacePath.trim() || !existsSync(workspacePath)) {
      return `Workspace path is unavailable for \`${toolName}\` during mail-authorized unattended Task turns.`;
    }
    const paths = collectCandidatePaths(input);
    for (const targetPath of paths) {
      if (!isCanonicalPathInsideWorkspace(workspacePath, targetPath)) {
        return `Workspace search outside the Task workspace (${targetPath}) is blocked during mail-authorized unattended Task turns.`;
      }
    }
    // Reject absolute, traversal, or symlink-prefixed glob patterns that could reach outside the workspace.
    if (input && typeof input === 'object' && typeof (input as Record<string, unknown>).pattern === 'string') {
      const pattern = ((input as Record<string, unknown>).pattern as string).trim();
      const segments = pattern.split(/[\\/]/);
      if (isAbsolute(pattern) || segments.includes('..') || pattern.startsWith('~')) {
        return `Search pattern escaping the Task workspace (${pattern}) is blocked during mail-authorized unattended Task turns.`;
      }
      const staticPrefix: string[] = [];
      for (const seg of segments) {
        if (!seg || /[*?[\]{}]/.test(seg)) break;
        staticPrefix.push(seg);
      }
      if (staticPrefix.length > 0) {
        const prefixPath = resolve(workspacePath, ...staticPrefix);
        if (!isCanonicalPathInsideWorkspace(workspacePath, prefixPath)) {
          return `Search pattern traversing a symlink outside the Task workspace (${pattern}) is blocked during mail-authorized unattended Task turns.`;
        }
      }
    }
    return null;
  }

  return `Tool \`${toolName}\` is blocked during mail-authorized unattended Task turns (allowed: workspace file tools and allowlisted \`agenteam mail\` / \`agenteam anydoc\` commands).`;
}
