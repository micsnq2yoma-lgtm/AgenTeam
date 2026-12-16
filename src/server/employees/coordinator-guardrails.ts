import { lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { EmployeeRecord } from '../../shared/types/employee';
import type { RuntimeType } from '../../shared/types/runtime';
import { readEmployeesStoreStrict, resolveEmployeesFilePath } from './employee-store';

interface Context {
  employeeId?: string;
  sessionId?: string;
  homeDir?: string;
  workspacePath?: string;
  cwd?: string;
  runtime?: RuntimeType;
}

// Scope fallback to the exact roster and session. Successful reads, including
// an explicit disable, always supersede the previous policy.
const lastPolicy = new Map<string, NonNullable<EmployeeRecord['coordinatorGuardrails']>>();

function policyFor(ctx: Context) {
  if (!ctx.employeeId && !ctx.sessionId) return;
  const path = resolveEmployeesFilePath(ctx);
  const key = JSON.stringify([path, ctx.sessionId || ctx.employeeId]);
  try {
    if (lastPolicy.has(key)) lstatSync(path); // missing roster also counts as a read failure
    const { employees } = readEmployeesStoreStrict(ctx);
    const employee = (ctx.employeeId && employees.find(item => item.id === ctx.employeeId))
      || employees.find(item => item.activeSessionId === ctx.sessionId || (!!ctx.sessionId && item.archivedSessionIds.includes(ctx.sessionId)));
    const policy = employee?.coordinatorGuardrails;
    if (policy) lastPolicy.set(key, policy);
    else lastPolicy.delete(key);
    return policy;
  } catch {
    return lastPolicy.get(key);
  }
}

export function coordinatorInstructions(ctx: Context): string {
  const policy = policyFor(ctx);
  const builtin = !ctx.runtime || ctx.runtime === 'builtin';
  return [
    policy?.forbidDirectCodeWrites && [
      'Write planning, task and memory documents only. Use absolute paths under the team workspace:',
      ctx.workspacePath || '(team path unavailable, defer writes)',
      'The execution directory may be outside it. Delegate code changes via agenteam employee send.',
      builtin
        ? 'Builtin tool gate active. Use Write/Edit for documents. Run one simple inspection (git status/diff/log, gh pr view/checks/diff, gh issue view, rg, find, head, tail, wc, agenteam list/show commands) or agenteam employee/session send at a time.'
        : 'External runtimes rely on this instruction and do not enforce the builtin tool gate.',
    ].join(' '),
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
      if (!within(root, actual)) return false;
      if (candidate === target && !documentExtension.test(actual)) return false;
      // lstat sees the symlink itself, not the link count of its destination.
      const resolved = statSync(actual);
      return !resolved.isFile() || resolved.nlink <= 1;
    }
  } catch { return false; }
}

const writeDenied = 'COORDINATOR_WRITE_DENIED: 仅可在团队工作区写任务单、规划和记忆文档。业务仓修改请用 agenteam employee send 派发。';
const shellTools = new Set(['Bash', 'PowerShell', 'Shell']);
const fileTools = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

// Parse a deliberately small shell subset. Unsupported expansion or escaping
// invalidates inspection, but quoted separators stay part of the argument.
function shellWords(command: string) {
  const segments: string[][] = [];
  let argv: string[] = [];
  let word = '';
  let started = false;
  let quote = '';
  // PowerShell treats smart quotes as syntax even inside ASCII quoting.
  let simple = !/[\u2018-\u201f\p{Pi}\p{Pf}\uff02\uff07]/u.test(command);
  const flush = () => {
    if (started) argv.push(word);
    word = '';
    started = false;
  };
  for (let index = 0; index < command.length; index++) {
    const ch = command[index];
    const literalDollar = quote === "'" || (quote === '"' && /[ \t"]/.test(command[index + 1]));
    if (ch === '`' || ch === '\\' || (ch === '$' && !literalDollar) || /[\r\n\0]/.test(ch)) simple = false;
    if (quote) {
      if (ch === quote) quote = '';
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/[;&|\r\n]/.test(ch)) {
      simple = false;
      flush();
      if (argv.length) segments.push(argv);
      argv = [];
    } else if (ch === ' ' || ch === '\t') {
      flush();
    } else {
      if (/[<>()[\]{}*?!#~^%]|\s/.test(ch)) simple = false;
      started = true;
      word += ch;
    }
  }
  flush();
  if (argv.length) segments.push(argv);
  return { segments, simple: simple && !quote && segments.length === 1 };
}

function inspectionOrDispatch([bin, ...args]: string[]): boolean {
  const [group, action, ...rest] = args;
  if (bin === 'agenteam') {
    if (group === 'employee' && action === 'guardrails') {
      return rest.filter(arg => arg !== '--json').length === 1
        && rest.every(arg => arg === '--json' || /^[\w.-]+$/.test(arg) && !arg.startsWith('-'));
    }
    return ['employee', 'session', 'agent', 'team', 'task', 'record'].includes(group)
      && (['show', 'list', 'state', 'get', 'current'].includes(action)
        || (['employee', 'session'].includes(group) && action === 'send'));
  }
  if (bin === 'gh') {
    return ((group === 'pr' && ['view', 'checks', 'diff', 'list'].includes(action))
      || (group === 'issue' && action === 'view'))
      && rest.every(arg => !arg.startsWith('-') || /^(?:--(?:json|jq|repo|state|limit|name-only|patch|color|comments|required|base|head|author|search)|-[RqLs])$/.test(arg));
  }
  if (bin === 'git') {
    const [sub, ...params] = group === '-C' ? rest : args;
    if (sub === 'branch') {
      return params.every(arg => (params.includes('--list') && !arg.startsWith('-'))
        || ['-a', '-r', '-v', '-vv', '--all', '--remotes', '--list', '--show-current'].includes(arg));
    }
    return ['status', 'diff', 'log', 'show', 'show-ref'].includes(sub)
      && params.every(arg => !arg.startsWith('-') || /^(?:--(?:stat|shortstat|name-only|name-status|oneline|short|branch|staged|cached|no-color|no-ext-diff|no-textconv|graph|all|heads|tags|verify|grep|since|until|author|max-count)(?:=.*)?|--|-[sbp]|-n\d*)$/.test(arg));
  }
  if (bin === 'find') {
    return args.every(arg => !arg.startsWith('-') || /^-(?:name|iname|path|type|print|print0|maxdepth|mindepth|size|mtime|empty|not|or|and)$/.test(arg));
  }
  if (bin === 'rg') {
    return args.every(arg => !arg.startsWith('-') || /^(?:--(?:files|hidden|glob|line-number|fixed-strings|ignore-case|count|files-with-matches)|--|-[inFlwgc]+|-[ABC]\d*)$/.test(arg));
  }
  return ['pwd', 'ls', 'cat', 'head', 'tail', 'wc'].includes(bin);
}

function waits(argv: string[], depth = 0): boolean {
  for (let i = 0; i < argv.length; i++) {
    if (/^[a-z_]\w*=/i.test(argv[i])) continue;
    const name = argv[i].split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, '');
    if (['if', 'then', 'do', 'else', 'elif', '!'].includes(name)) continue;
    if (['command', 'env', 'nohup'].includes(name)) {
      while (argv[i + 1]?.startsWith('-')) {
        const option = argv[++i];
        if (option === '--') break;
        if (name === 'env' && ['-u', '--unset', '-C', '--chdir'].includes(option)) i++;
      }
      continue;
    }
    const powershell = name === 'powershell' || name === 'pwsh';
    if (powershell || ['bash', 'sh', 'dash', 'zsh'].includes(name)) {
      for (let j = i + 1; j < argv.length; j++) {
        const arg = argv[j];
        if (powershell ? /^-(?:command|c)$/i.test(arg) : /^-[a-z]*c[a-z]*$/i.test(arg)) {
          // Bound recursion on untrusted command text. Only the shell's
          // script argument is code, not any following positional data.
          if (depth >= 8) return true;
          const script = powershell ? argv.slice(j + 1).join(' ') : argv[j + 1] ?? '';
          return shellWords(script).segments.some(segment => waits(segment, depth + 1));
        }
        if (!arg.startsWith('-') || arg === '--') break;
      }
      return false;
    }
    return ['sleep', 'start-sleep', 'timeout', 'watch', 'while', 'until', 'for'].includes(name);
  }
  return false;
}

export function coordinatorToolDenial(ctx: Context, tool: string, input: unknown): string | undefined {
  if (!fileTools.has(tool) && !shellTools.has(tool)) return;
  const policy = policyFor(ctx);
  if (!policy) return;
  const args = (input ?? {}) as Record<string, unknown>;
  if (shellTools.has(tool)) {
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    const { simple, segments } = shellWords(command);
    if (policy.noWaitDispatch && segments.some(segment => waits(segment))) {
      return 'COORDINATOR_WAIT_DENIED: 使用 --no-wait 异步派发，等待结果自动回流。';
    }
    if (policy.forbidDirectCodeWrites && (!simple || !inspectionOrDispatch(segments[0]))) return writeDenied;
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
