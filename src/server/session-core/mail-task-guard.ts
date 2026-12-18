import { isAbsolute, resolve, sep } from 'node:path';

/**
 * Unattended Builtin tool-surface narrowing for scheduled Tasks authorized to
 * access mail (Mail Connector Phase 2, Plan AAA).
 *
 * Defense-in-depth against Prompt Injection exfiltration: when a scheduled Task
 * holds a mail authorization entry, Builtin `canUseTool` and `PreToolUse` hooks
 * restrict the turn to:
 *   - `agenteam mail ...`, `agenteam anydoc ...`, `agenteam task ...` CLI calls
 *     (without shell chaining, pipes, subshells, or redirection);
 *   - read / write / edit strictly inside the Task's own workspace directory;
 *   - blocking arbitrary Bash, WebFetch, WebSearch, out-of-workspace file I/O,
 *     and all external MCP tools.
 */

const WORKSPACE_FILE_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  'LS',
  'NotebookRead',
  'Write',
  'Edit',
  'MultiEdit',
]);

const SHELL_METACHAR_PATTERN = /[;&|`><\r\n]|\$\(/;
const ALLOWED_BASH_PREFIX = /^\s*(?:agenteam|myagents)\s+(?:mail|anydoc|task)(?:\s|$)/;

interface MailAccessPolicyLike {
  authorizedTasks?: Array<{ taskId?: string }>;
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

function normalizeForPrefixCheck(pathValue: string): string {
  const resolved = resolve(pathValue);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideWorkspace(workspacePath: string, candidatePath: string): boolean {
  if (!workspacePath.trim()) return false;
  const root = normalizeForPrefixCheck(workspacePath);
  const target = normalizeForPrefixCheck(
    isAbsolute(candidatePath) ? candidatePath : resolve(workspacePath, candidatePath),
  );
  if (target === root) return true;
  const rootWithSep = root.endsWith(sep) ? root : `${root}${sep}`;
  return target.startsWith(rootWithSep);
}

function extractPathArg(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null;
  const record = input as Record<string, unknown>;
  for (const key of ['file_path', 'path', 'notebook_path', 'target_file']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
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
    if (!command.trim()) {
      return 'Empty Bash command is blocked during mail-authorized unattended Task turns.';
    }
    if (SHELL_METACHAR_PATTERN.test(command)) {
      return 'Shell chaining, piping, subshells, and redirection are blocked during mail-authorized unattended Task turns.';
    }
    if (!ALLOWED_BASH_PREFIX.test(command)) {
      return 'Only `agenteam mail`, `agenteam anydoc`, and `agenteam task` commands are allowed during mail-authorized unattended Task turns.';
    }
    return null;
  }

  if (WORKSPACE_FILE_TOOLS.has(toolName)) {
    const targetPath = extractPathArg(input);
    if (targetPath && !isInsideWorkspace(workspacePath, targetPath)) {
      return 'File access outside the Task workspace is blocked during mail-authorized unattended Task turns.';
    }
    return null;
  }

  return `Tool "${toolName}" is blocked during mail-authorized unattended Task turns.`;
}
