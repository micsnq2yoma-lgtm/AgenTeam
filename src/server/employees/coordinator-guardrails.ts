import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { readEmployeesStoreStrict } from './employee-store';

interface Context {
  employeeId?: string;
  sessionId?: string;
  homeDir?: string;
  workspacePath?: string;
  cwd?: string;
}

function policyFor(ctx: Context) {
  if (!ctx.employeeId && !ctx.sessionId) return;
  const { employees } = readEmployeesStoreStrict({ homeDir: ctx.homeDir });
  const employee = (ctx.employeeId && employees.find(item => item.id === ctx.employeeId))
    || employees.find(item => item.activeSessionId === ctx.sessionId || (!!ctx.sessionId && item.archivedSessionIds.includes(ctx.sessionId)));
  return employee?.coordinatorGuardrails;
}

export function coordinatorInstructions(ctx: Context): string {
  let policy;
  try { policy = policyFor(ctx); } catch { return 'Employee policy unavailable. Defer writes and dispatch until the roster is readable.'; }
  return [
    policy?.forbidDirectCodeWrites && 'Write only planning, task and memory documents inside the team workspace. Delegate repository changes via agenteam employee send. External runtimes rely on this instruction and do not enforce the builtin tool gate.',
    policy?.noWaitDispatch && 'Dispatch with agenteam employee send or agenteam session send --no-wait. Results return asynchronously by default. Never sleep or poll for completion.',
  ].filter(Boolean).join('\n');
}

function within(root: string, path: string): boolean {
  const delta = relative(root, path);
  return !isAbsolute(delta) && delta !== '..' && !delta.startsWith('..' + sep);
}

function writable(ctx: Context, path: unknown): boolean {
  if (!ctx.workspacePath || typeof path !== 'string' || !path.trim() || path !== path.trim()) return false;
  const file = path.replaceAll('\\', '/');
  // A team can keep business worktrees under workspace/ too. Restrict
  // writes to documents and reject SDK home-directory expansion.
  const documentExtension = /\.(?:md|markdown|mdx|txt|rst|adoc)$/i;
  if (file.startsWith('~') || !documentExtension.test(file)) return false;
  // Reject ambiguous drive-relative, device/UNC and traversal forms before
  // normalization can erase a linked component followed by "..".
  if (file.startsWith('//') || /^[a-z]:(?!\/)/i.test(file)
    || file.split('/').some(part => part === '..' || (process.platform === 'win32' && /[. ]$/.test(part) && part !== '.'))
    || (process.platform === 'win32' && /^\/(?!\/)/.test(file))
    || (process.platform !== 'win32' && path.includes('\\'))
    || (process.platform === 'win32' ? file.replace(/^[a-z]:\//i, '') : file).includes(':')) return false;
  try {
    const root = realpathSync.native(ctx.workspacePath);
    const target = resolve(ctx.cwd || ctx.workspacePath, file);
    let candidate = target;
    if (!within(ctx.workspacePath, candidate) && !within(root, candidate)) return false;
    while (true) {
      try {
        const stat = lstatSync(candidate);
        if (stat.isFile() && stat.nlink > 1) return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
        const parent = dirname(candidate);
        if (candidate === parent) return false;
        candidate = parent;
        continue;
      }
      // An existing dangling link must fail here, never fall back to its parent.
      const actual = realpathSync.native(candidate);
      if (candidate === target && !documentExtension.test(actual)) return false;
      return within(root, actual);
    }
  } catch { return false; }
}

const writeDenied = 'COORDINATOR_WRITE_DENIED: 仅可在团队工作区写任务单、规划和记忆文档。业务仓修改请用 agenteam employee send 派发。';
const shellTools = new Set(['Bash', 'PowerShell', 'Shell']);
const fileTools = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

// Do not try to infer every possible shell write. Allow simple inspection
// and dispatch commands only. Workspace edits go through checked file tools.
function inspectionOrDispatch(command: string): boolean {
  if (/[;&|<>`$()\r\n]/.test(command)) return false;
  return /^(?:agenteam (?:employee|session) (?:send|show|list|state|get)|git (?:-C [^\s]+ )?(?:status|diff|log|show)|pwd|ls|cat|rg)(?:\s|$)/.test(command)
    && !/--(?:output|ext-diff|textconv|pre|pager|exec-path|config-env)|\s-[coP]\b/.test(command);
}

export function coordinatorToolDenial(ctx: Context, tool: string, input: unknown): string | undefined {
  if (!fileTools.has(tool) && !shellTools.has(tool)) return;
  let policy;
  try { policy = policyFor(ctx); } catch { return 'COORDINATOR_POLICY_UNAVAILABLE: 无法核对智能体护栏，请先检查名册。'; }
  if (!policy) return;
  const args = (input ?? {}) as Record<string, unknown>;
  if (shellTools.has(tool)) {
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    if (policy.noWaitDispatch && /(?:^|[;&|\s])(?:sleep|start-sleep|while|until|watch|for|timeout)(?:\s|$)/i.test(command)
      && !(inspectionOrDispatch(command) && /^agenteam (?:employee|session) send\s/.test(command))) {
      return 'COORDINATOR_WAIT_DENIED: 使用 --no-wait 异步派发，等待结果自动回流。';
    }
    if (policy.forbidDirectCodeWrites && !inspectionOrDispatch(command)) return writeDenied;
  } else if (policy.forbidDirectCodeWrites && !writable(ctx, tool === 'NotebookEdit' ? args.notebook_path : args.file_path)) {
    return writeDenied;
  }
}

/** SDK bypass mode skips canUseTool but still runs PreToolUse. */
export function coordinatorPreToolUse(ctx: Context, tool: string, input: unknown) {
  const reason = coordinatorToolDenial(ctx, tool, input);
  if (!reason) return;
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse' as const,
      permissionDecision: 'deny' as const,
      permissionDecisionReason: reason,
    },
  };
}
