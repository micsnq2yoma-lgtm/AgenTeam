import { lstatSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { isPeerReviewOrigin, type SessionOrigin } from '../../shared/session-origin';
import type { RuntimeType } from '../../shared/types/runtime';
import { readEmployeesStoreStrict } from '../employees/employee-store';
import { coordinatorToolDenial } from '../employees/coordinator-guardrails';

export const PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED =
  'PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED';

export const PEER_REVIEW_AUTO_DENY_MESSAGE =
  '当前处于多模型独立只读评审模式，无人工交互授权，请仅使用只读工具基于现有上下文完成分析';

const SENSITIVE_HOST_SUBDIRS = [
  '.agenteam/sessions',
  '.agenteam/sessions-v2',
  '.agenteam/inbox-refs',
  '.agenteam/peer-reviews',
] as const;

const WRITE_TOOL_NAMES = new Set([
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const READ_TOOL_NAMES = new Set([
  'Read',
  'Glob',
  'Grep',
  'LS',
  'read_file',
  'list_dir',
  'find_by_name',
  'grep_search',
]);

const SHELL_TOOL_NAMES = new Set(['Bash', 'PowerShell', 'Shell']);

const PEER_REVIEW_READONLY_AGENTEAM_ACTIONS = new Set([
  'list',
  'show',
  'get',
  'state',
  'current',
  'status',
]);

function isPeerReviewDisallowedAgenteamCommand(command: string): boolean {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  const rawBin = tokens[0].replace(/^['"]|['"]$/g, '');
  const binName = rawBin.split(/[\\/]/).pop()?.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/i, '');
  if (binName !== 'agenteam') return false;
  // Require an explicit read-only action (group + action), e.g. `agenteam employee list`, `agenteam pool status`.
  const action = tokens[2]?.replace(/^['"]|['"]$/g, '').toLowerCase();
  if (!action || !PEER_REVIEW_READONLY_AGENTEAM_ACTIONS.has(action)) {
    return true;
  }
  return false;
}

/**
 * D4-A: Normalizes all paths placed into peer-review context packets, prompt
 * protocols, and referenced file lists to POSIX forward slashes (`C:/...`),
 * keeping `coordinator-guardrails.ts:159` backslash shell parsing untouched.
 */
export function toPosixReviewPath(rawPath: string): string {
  return rawPath.trim().replaceAll('\\', '/');
}

function isWithinDir(root: string, candidate: string): boolean {
  const delta = relative(root, candidate);
  return !isAbsolute(delta) && delta !== '..' && !delta.startsWith(`..${sep}`);
}

function isDriveRootOrFsRoot(p: string): boolean {
  const posix = toPosixReviewPath(p);
  return posix === '/' || /^[a-zA-Z]:\/?$/.test(posix);
}

export function isSensitiveHostPath(rawPath: string, homeDir?: string): boolean {
  const posix = toPosixReviewPath(rawPath).toLowerCase();
  for (const sub of SENSITIVE_HOST_SUBDIRS) {
    if (posix.includes(`/${sub}`) || posix.startsWith(sub) || posix.includes(`~/${sub}`)) {
      return true;
    }
  }
  if (homeDir) {
    try {
      const resolvedTarget = resolve(rawPath);
      const base = resolve(homeDir);
      for (const sub of SENSITIVE_HOST_SUBDIRS) {
        const sensitiveDir = resolve(base, ...sub.split('/'));
        if (resolvedTarget === sensitiveDir || isWithinDir(sensitiveDir, resolvedTarget)) {
          return true;
        }
      }
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Validates `callerWorkspacePath` before mounting via `--add-dir`:
 * must be an existing directory, non-empty, not a filesystem/drive root,
 * free of unnormalized `..` segments, and its realpath must not escape into
 * sensitive host `~/.agenteam/{sessions*,inbox-refs,peer-reviews}` directories.
 */
export function validateCallerWorkspacePath(
  callerWorkspacePath: string,
  homeDir?: string,
): string {
  const trimmed = callerWorkspacePath.trim();
  if (!trimmed) {
    throw new Error('PEER_REVIEW_INVALID_WORKSPACE: callerWorkspacePath must not be empty.');
  }
  const posixRaw = toPosixReviewPath(trimmed);
  if (posixRaw.startsWith('~') || posixRaw.split('/').includes('..') || isDriveRootOrFsRoot(posixRaw)) {
    throw new Error(`PEER_REVIEW_INVALID_WORKSPACE: disallowed callerWorkspacePath "${trimmed}".`);
  }
  let stat;
  try {
    lstatSync(trimmed);
    const real = realpathSync.native(trimmed);
    stat = statSync(real);
    if (!stat.isDirectory()) {
      throw new Error(`PEER_REVIEW_INVALID_WORKSPACE: "${trimmed}" is not a directory.`);
    }
    if (isDriveRootOrFsRoot(real) || isSensitiveHostPath(real, homeDir)) {
      throw new Error(`PEER_REVIEW_INVALID_WORKSPACE: "${trimmed}" resolves to a sensitive or root directory.`);
    }
    return toPosixReviewPath(real);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('PEER_REVIEW_INVALID_WORKSPACE:')) {
      throw err;
    }
    throw new Error(
      `PEER_REVIEW_INVALID_WORKSPACE: unable to verify "${trimmed}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export interface PeerReviewDeliveryGuardInput {
  employeeId?: string;
  runtime: RuntimeType;
  requestedPermissionMode?: string;
  advisoryTeamWorkspacePath: string;
  callerWorkspacePath?: string;
  homeDir?: string;
}

export interface PeerReviewLockedLaunchConfig {
  employeeId: string;
  runtime: RuntimeType;
  cwd: string;
  permissionMode: string;
  enforceReadOnlyGuardrail: true;
  additionalDirectories: string[];
  origin: SessionOrigin;
}

/**
 * Fail-closed pre-delivery assertion for every peer-review turn (R1/R2/Synthesis):
 * 1. Strictly reads employee roster (zero fail-open on cache/IO errors) and asserts
 *    `employeeId` exists. Under D1-A, legacy employees without persistent
 *    `forbidDirectCodeWrites: true` are admitted without mutating `employees.json`,
 *    while session-level read-only isolation is enforced unconditionally across all 4 runtimes.
 * 2. Locks `cwd` strictly to `advisoryTeamWorkspacePath` (`TeamWS`), NEVER `callerWorkspacePath`.
 * 3. Locks 4-runtime read-only permission modes (`claude-code`: `plan`, `antigravity`: `plan`,
 *    `codex`: `read-only-unattended`, `builtin`: `plan`) + `enforceReadOnlyGuardrail: true`.
 * 4. Mounts validated `callerWorkspacePath` read-only via `additionalDirectories` for
 *    `claude-code` / `antigravity` / `builtin`, while keeping `codex` `additionalDirectories`
 *    empty so `callerWorkspacePath` is NEVER added to `additionalWritableRoots`.
 */
export function assertPeerReviewReadOnlyDelivery(
  input: PeerReviewDeliveryGuardInput,
): PeerReviewLockedLaunchConfig {
  const employeeId = input.employeeId?.trim();
  if (!employeeId) {
    throw new Error(
      `${PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED}: peer-review session must bind a valid employeeId.`,
    );
  }

  let employees;
  try {
    employees = readEmployeesStoreStrict({ homeDir: input.homeDir }).employees;
  } catch (err) {
    throw new Error(
      `${PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED}: failed to strictly read employee roster (${err instanceof Error ? err.message : String(err)}).`,
    );
  }

  const employee = employees.find((item) => item.id === employeeId);
  if (!employee) {
    throw new Error(
      `${PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED}: employee "${employeeId}" not found in roster.`,
    );
  }

  const teamWs = validateCallerWorkspacePath(input.advisoryTeamWorkspacePath, input.homeDir);
  const validatedCallerWs = input.callerWorkspacePath?.trim()
    ? validateCallerWorkspacePath(input.callerWorkspacePath, input.homeDir)
    : undefined;

  let lockedPermissionMode: string;
  switch (input.runtime) {
    case 'claude-code':
      lockedPermissionMode = 'plan';
      if (lockedPermissionMode !== 'plan') {
        throw new Error(`${PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED}: claude-code must stay in plan mode.`);
      }
      break;
    case 'antigravity':
      lockedPermissionMode = 'plan';
      break;
    case 'codex':
      lockedPermissionMode = 'read-only-unattended';
      break;
    case 'builtin':
    default:
      lockedPermissionMode = 'plan';
      break;
  }

  // Codex treats additionalDirectories as additionalWritableRoots — NEVER pass callerWorkspacePath there.
  const additionalDirectories =
    validatedCallerWs && input.runtime !== 'codex' ? [validatedCallerWs] : [];

  return {
    employeeId,
    runtime: input.runtime,
    cwd: teamWs,
    permissionMode: lockedPermissionMode,
    enforceReadOnlyGuardrail: true,
    additionalDirectories,
    origin: { kind: 'desktop', surface: 'peer_review' },
  };
}

/**
 * Tool-level gate for `peer_review` turns (builtin & host callbacks):
 * - Denies ALL file write tools unconditionally (reviews deliver via stdout only).
 * - Denies reading sensitive host directories (`~/.agenteam/sessions*`, `inbox-refs`, `peer-reviews`).
 * - Delegates shell inspection checks to `coordinatorToolDenial` (preserving `coordinator-guardrails.ts:159` untouched).
 */
export function peerReviewToolDenial(
  ctx: {
    origin?: SessionOrigin;
    sessionId?: string;
    employeeId?: string;
    homeDir?: string;
    workspacePath?: string;
    cwd?: string;
    runtime?: RuntimeType;
  },
  toolName: string,
  input: unknown,
): string | undefined {
  if (!isPeerReviewOrigin(ctx.origin)) return undefined;

  if (WRITE_TOOL_NAMES.has(toolName)) {
    return `${PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED}: 评审回合禁止任何文件写入工具（${toolName}），请仅通过正文输出交稿。`;
  }

  const args = (input ?? {}) as Record<string, unknown>;
  if (READ_TOOL_NAMES.has(toolName)) {
    const candidatePaths = [
      args.file_path,
      args.path,
      args.Path,
      args.notebook_path,
      args.SearchPath,
      args.DirectoryPath,
      args.SearchDirectory,
    ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    for (const p of candidatePaths) {
      if (isSensitiveHostPath(p, ctx.homeDir)) {
        return `${PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED}: 评审回合禁止访问宿主敏感会话或评审目录。`;
      }
    }
  }

  const enforcedCtx = {
    ...ctx,
    origin: ctx.origin,
    forceForbidDirectCodeWrites: true,
  };

  if (SHELL_TOOL_NAMES.has(toolName)) {
    const coordinatorDenial = coordinatorToolDenial(enforcedCtx, toolName, input);
    if (coordinatorDenial) {
      return coordinatorDenial;
    }
    const command = typeof args.command === 'string' ? args.command : '';
    if (isPeerReviewDisallowedAgenteamCommand(command)) {
      return `${PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED}: 评审回合禁止通过 agenteam CLI 执行写入或委派命令。`;
    }
    return undefined;
  }

  return coordinatorToolDenial(enforcedCtx, toolName, input);
}

export interface PeerReviewAutoDenyResult {
  behavior: 'deny';
  message: string;
  interrupt: false;
}

/**
 * D1-A: `waiting_user_action` = `auto_deny_continue`.
 * Denies any interactive permission/question prompt in 0ms without aborting the seat turn.
 */
export function createPeerReviewAutoDenyHandler(): () => PeerReviewAutoDenyResult {
  return () => ({
    behavior: 'deny',
    message: PEER_REVIEW_AUTO_DENY_MESSAGE,
    interrupt: false,
  });
}
