import { lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { isPeerReviewOrigin, type SessionOrigin } from '../../shared/session-origin';
import type { EmployeeRecord } from '../../shared/types/employee';
import type { RuntimeType } from '../../shared/types/runtime';
import { getSessionMetadata } from '../SessionStore';
import { readEmployeesStoreStrict, resolveEmployeesFilePath } from './employee-store';

interface Context {
  employeeId?: string;
  sessionId?: string;
  homeDir?: string;
  workspacePath?: string;
  cwd?: string;
  runtime?: RuntimeType;
  origin?: SessionOrigin;
  forceForbidDirectCodeWrites?: boolean;
}

// Scope fallback to the exact roster and session. Successful reads, including
// an explicit disable, always supersede the previous policy.
const lastPolicy = new Map<string, NonNullable<EmployeeRecord['coordinatorGuardrails']>>();

function isPeerReviewGuardedContext(ctx: Context): boolean {
  if (ctx.forceForbidDirectCodeWrites === true || isPeerReviewOrigin(ctx.origin)) {
    return true;
  }
  if (ctx.sessionId) {
    try {
      const meta = getSessionMetadata(ctx.sessionId);
      if (isPeerReviewOrigin(meta?.origin)) {
        return true;
      }
    } catch {
      // Ignore metadata lookup errors; fail-closed fallback applies when origin/flag is present.
    }
  }
  return false;
}

function policyFor(ctx: Context) {
  const peerReviewGuarded = isPeerReviewGuardedContext(ctx);
  if (!ctx.employeeId && !ctx.sessionId) {
    return peerReviewGuarded ? { forbidDirectCodeWrites: true } : undefined;
  }
  const path = resolveEmployeesFilePath(ctx);
  const key = JSON.stringify([path, ctx.sessionId || ctx.employeeId]);
  let basePolicy: EmployeeRecord['coordinatorGuardrails'] | undefined;
  try {
    if (lastPolicy.has(key)) lstatSync(path); // missing roster also counts as a read failure
    const { employees } = readEmployeesStoreStrict(ctx);
    const employee = (ctx.employeeId && employees.find(item => item.id === ctx.employeeId))
      || employees.find(item => item.activeSessionId === ctx.sessionId || (!!ctx.sessionId && item.archivedSessionIds.includes(ctx.sessionId)));
    basePolicy = employee?.coordinatorGuardrails;
    if (basePolicy) lastPolicy.set(key, basePolicy);
    else lastPolicy.delete(key);
  } catch {
    basePolicy = lastPolicy.get(key);
  }
  if (peerReviewGuarded) {
    return { ...basePolicy, forbidDirectCodeWrites: true };
  }
  return basePolicy;
}

const ANTIGRAVITY_GUARDRAIL_ENFORCED_MODES = new Set<string>([
  'plan',
  'default',
  'auto',
  'accept-edits',
  'dangerously-skip-permissions',
]);

const CODEX_GUARDRAIL_ENFORCED_MODES = new Set<string>([
  'suggest',
  'read-only-unattended',
  'auto-edit',
  'full-auto',
  'no-restrictions',
]);

export function shouldEnforceReadOnlyGuardrail(ctx: Context): boolean {
  return policyFor(ctx)?.forbidDirectCodeWrites === true;
}

// External adapters without host read-only enforcement can edit without a host
// permission callback. Antigravity and Codex enforce `forbidDirectCodeWrites`
// underneath via `SessionStartOptions.enforceReadOnlyGuardrail` (locked ACP
// plan + write rejection for Antigravity; locked read-only-unattended sandbox
// for Codex). Claude Code has no equivalent host layer and stays fail-closed
// (`plan` only).
export function assertCoordinatorRuntimePermission(ctx: Context, mode: string | undefined): void {
  if (!ctx.runtime || ctx.runtime === 'builtin') return;
  if (ctx.runtime === 'antigravity' && (mode === undefined || ANTIGRAVITY_GUARDRAIL_ENFORCED_MODES.has(mode))) return;
  if (ctx.runtime === 'codex' && (mode === undefined || CODEX_GUARDRAIL_ENFORCED_MODES.has(mode))) return;
  if (mode === (ctx.runtime === 'codex' ? 'suggest' : 'plan')) return;
  if (policyFor(ctx)?.forbidDirectCodeWrites) {
    throw new Error('COORDINATOR_WRITE_DENIED: select read-only mode or delegate via agenteam employee send.');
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
        ? 'Builtin tool gate active. Use Write/Edit for documents. Run one simple inspection (git status/diff/log, gh pr view/checks/diff, gh issue view, rg, find, head, tail, wc, agenteam list/show commands, pool status, dispatch plan/list/enqueue/cancel) or agenteam employee/session send at a time.'
        : 'External runtimes require read-only mode. Delegate writes.',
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
  const smartQuotes = /[\u2018-\u201f\p{Pi}\p{Pf}\uff02\uff07]/u.test(command);
  let simple = !smartQuotes;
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
    } else if (/[;&|(){}\r\n]/.test(ch)) {
      simple = false;
      flush();
      if (argv.length) segments.push(argv);
      argv = [];
    } else if (ch === ' ' || ch === '\t') {
      flush();
    } else {
      if (/[<>[\]*?!#~^%]|\s/.test(ch)) simple = false;
      started = true;
      word += ch;
    }
  }
  flush();
  if (argv.length) segments.push(argv);
  return { segments, smartQuotes, simple: simple && !quote && segments.length === 1 };
}

function inspectionOrDispatch([bin, ...args]: string[]): boolean {
  const [group, action, ...rest] = args;
  if (bin === 'agenteam') {
    if (group === 'matter') return ['list', 'get', 'create'].includes(action);
    if (group === 'pool') return action === 'status' && rest.every(arg => arg === '--json');
    if (group === 'dispatch') return ['plan', 'enqueue', 'list', 'cancel'].includes(action);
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

const shellValueOptions = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']);
const psValueOptions = new Set([
  'executionpolicy', 'ep', 'windowstyle', 'w', 'workingdirectory', 'wd', 'inputformat', 'if',
  'outputformat', 'of', 'configurationname', 'config', 'custompipename', 'version', 'settingsfile',
]);

function decodePowerShell(value?: string): string | undefined {
  if (!value) return;
  // Buffer.from silently drops malformed characters and incomplete quanta.
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length % 2 || bytes.toString('base64') !== value) return;
  try {
    return new TextDecoder('utf-16le', { fatal: true }).decode(bytes).trim() || undefined;
  } catch { return; }
}

function containsWait(parsed: ReturnType<typeof shellWords>, depth = 0): boolean {
  return depth > 8 || parsed.smartQuotes || parsed.segments.some(segment => waits(segment, depth));
}

function shellWaits(args: string[], powershell: boolean, depth: number): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (powershell) {
      if (!/^[-/]./.test(arg)) break;
      const option = arg.slice(1).toLowerCase();
      if (option === 'ec' || 'encodedcommand'.startsWith(option)) {
        const script = decodePowerShell(args[i + 1]);
        return !script || containsWait(shellWords(script), depth + 1);
      }
      if ('command'.startsWith(option)) {
        return containsWait(shellWords(args.slice(i + 1).join(' ')), depth + 1);
      }
      if (psValueOptions.has(option)) i++;
    } else {
      if (!/^[-+]./.test(arg)) break;
      if (shellValueOptions.has(arg)) i++;
      else if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) {
        return containsWait(shellWords(args[i + 1] ?? ''), depth + 1);
      }
    }
  }
  return false;
}

function waits(argv: string[], depth: number): boolean {
  for (let i = 0; i < argv.length; i++) {
    if (/^[a-z_]\w*=/i.test(argv[i])) continue;
    const name = argv[i].split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, '');
    if (['if', 'then', 'do', 'else', 'elif', '!'].includes(name)) continue;
    if (['command', 'env', 'nohup', 'time', 'exec'].includes(name)) {
      while (argv[i + 1]?.startsWith('-')) {
        const option = argv[++i];
        if (option === '--') break;
        if (name === 'command' && /^-p*[vV][pvV]*$/.test(option)) return false;
        if (name === 'exec' && option === '-a') i++;
        if (name === 'time' && ['-f', '--format', '-o', '--output'].includes(option)) i++;
        if (name !== 'env') continue;
        if (option.startsWith('-S') || /^--split-string(?:=|$)/.test(option)) {
          const value = option === '-S' || option === '--split-string'
            ? argv[++i] : option.replace(/^(?:-S|--split-string=)/, '');
          if (!value) return true;
          // env inserts the split words before the remaining arguments.
          const split = shellWords(value);
          if (!split.segments.length) return true;
          split.segments[0].unshift('env');
          split.segments[split.segments.length - 1].push(...argv.slice(i + 1));
          return containsWait(split, depth + 1);
        }
        if (['-u', '--unset', '-C', '--chdir', '--argv0'].includes(option)) i++;
        // Signal names are optional. Never consume a bare command as a signal.
        if (/^--(?:default|ignore|block)-signal$/.test(option)
          && /^(?:SIG)?(?:INT|TERM|HUP|PIPE|QUIT|USR[12]|\d+)$/i.test(argv[i + 1])) i++;
      }
      continue;
    }
    const powershell = name === 'powershell' || name === 'pwsh';
    if (powershell || ['bash', 'sh', 'dash', 'zsh', 'ksh'].includes(name)) {
      return shellWaits(argv.slice(i + 1), powershell, depth);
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
    const parsed = shellWords(command);
    if (policy.noWaitDispatch && containsWait(parsed)) {
      return 'COORDINATOR_WAIT_DENIED: 使用 --no-wait 异步派发，等待结果自动回流。';
    }
    if (policy.forbidDirectCodeWrites && (!parsed.simple || !inspectionOrDispatch(parsed.segments[0]))) return writeDenied;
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
