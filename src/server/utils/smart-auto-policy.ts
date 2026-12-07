/**
 * Conservative command classifier for builtin `smartAuto` permission mode.
 *
 * `smartAuto` auto-approves read-only inspection and standard local dev/test
 * commands while forcing any destructive, mutating, shell-chained, redirected,
 * or out-of-workspace command through the interactive `canUseTool` prompt.
 */

const FORBIDDEN_SHELL_SYNTAX = /[\r\n\0;|&<>`]|[$]\(/;

const SENSITIVE_OR_ESCAPE_PATH =
  /(?:^|[\s"'=])(?:\.\.(?:[\\/]|$)|\/(?:etc|usr|var|root|proc|sys|dev)\b|~\/?\.(?:ssh|aws|gnupg|kube|npmrc)\b|[A-Za-z]:\\Windows\b)/i;

const READONLY_SINGLE_COMMANDS = new Set([
  'ls',
  'dir',
  'pwd',
  'echo',
  'cat',
  'head',
  'tail',
  'wc',
  'which',
  'where',
  'whoami',
  'date',
  'uname',
  'stat',
  'file',
  'tree',
  'rg',
  'grep',
  'get-childitem',
  'get-content',
  'get-location',
  'select-string',
  'test-path',
  'get-item',
]);

const READONLY_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'grep',
  'ls-files',
  'describe',
  'shortlog',
]);

const SAFE_DEV_SCRIPT_PREFIXES = ['test', 'lint', 'typecheck', 'check', 'build', 'verify'];

function tokenizeSimpleCommand(cmd: string): string[] | null {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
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
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote) return null; // unbalanced quotes -> ask user
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function isSafeScriptName(name: string): boolean {
  const lower = name.toLowerCase();
  return SAFE_DEV_SCRIPT_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}:`) || lower.startsWith(`${prefix}-`),
  );
}

/**
 * Return `true` only when `command` is a single, non-destructive, read-only or
 * standard local verification command that is safe to auto-approve in
 * `smartAuto` mode without prompting the user.
 */
export function isSmartAutoSafeBashCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (FORBIDDEN_SHELL_SYNTAX.test(trimmed)) return false;
  if (SENSITIVE_OR_ESCAPE_PATH.test(trimmed)) return false;

  const tokens = tokenizeSimpleCommand(trimmed);
  if (!tokens || tokens.length === 0) return false;

  const bin = tokens[0]!.toLowerCase();
  const rest = tokens.slice(1);
  const restLower = rest.map((t) => t.toLowerCase());

  // 1. Plain read-only filesystem / inspection commands
  if (READONLY_SINGLE_COMMANDS.has(bin)) {
    return true;
  }

  // 2. `find` without destructive flags
  if (bin === 'find') {
    const hasMutatingFlag = restLower.some(
      (flag) => flag === '-delete' || flag === '-exec' || flag === '-execdir' || flag === '-ok' || flag === '-okdir',
    );
    return !hasMutatingFlag;
  }

  // 3. Read-only `git` queries
  if (bin === 'git') {
    let idx = 0;
    while (idx < restLower.length && (restLower[idx] === '-c' || restLower[idx] === '-p' || restLower[idx] === '--no-pager')) {
      idx += restLower[idx] === '-c' ? 2 : 1;
    }
    if (restLower[idx] === '-c' || restLower[idx] === '--git-dir' || restLower[idx] === '--work-tree') {
      return false;
    }
    const sub = restLower[idx];
    if (!sub) return false;
    if (READONLY_GIT_SUBCOMMANDS.has(sub)) return true;
    if (sub === 'branch') {
      return !restLower.slice(idx + 1).some((arg) => /^-[dDmMcC]$/.test(arg) || arg === '--delete' || arg === '--move' || arg === '--copy');
    }
    if (sub === 'worktree') {
      return restLower[idx + 1] === 'list';
    }
    if (sub === 'remote') {
      return restLower.length === idx + 1 || (restLower.length === idx + 2 && (restLower[idx + 1] === '-v' || restLower[idx + 1] === '--verbose'));
    }
    return false;
  }

  // 4. Read-only GitHub CLI queries
  if (bin === 'gh') {
    const group = restLower[0];
    const action = restLower[1];
    if ((group === 'pr' || group === 'issue') && (action === 'view' || action === 'list' || action === 'status' || action === 'checks' || action === 'diff')) {
      return true;
    }
    if (group === 'run' && (action === 'view' || action === 'list')) return true;
    if (group === 'repo' && action === 'view') return true;
    return false;
  }

  // 5. Local verification & test runners (no publish/install/arbitrary eval)
  if (bin === 'node') {
    return restLower.length === 1 && (restLower[0] === '-v' || restLower[0] === '--version');
  }
  if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn') {
    const sub = restLower[0];
    if (sub === 'test' || sub === 't') return true;
    if (sub === 'run' && restLower[1]) return isSafeScriptName(restLower[1]);
    if (bin !== 'npm' && sub && isSafeScriptName(sub)) return true;
    return false;
  }
  if (bin === 'npx') {
    const tool = restLower[0];
    if (tool === 'tsc' || tool === 'vitest' || tool === 'jest') return true;
    if (tool === 'eslint' && !restLower.includes('--fix')) return true;
    if (tool === 'prettier' && restLower.includes('--check') && !restLower.includes('--write')) return true;
    return false;
  }
  if (bin === 'vitest' || bin === 'tsc' || bin === 'pytest') {
    return true;
  }
  if (bin === 'eslint') {
    return !restLower.includes('--fix');
  }
  if (bin === 'cargo') {
    const sub = restLower[0];
    if (sub === 'check' || sub === 'test') return true;
    if (sub === 'clippy' && !restLower.includes('--fix')) return true;
    if (sub === 'fmt' && restLower.includes('--check')) return true;
    return false;
  }
  if (bin === 'go') {
    return restLower[0] === 'test' || restLower[0] === 'vet' || restLower[0] === 'version';
  }
  if (bin === 'python' || bin === 'python3') {
    if (restLower.length === 1 && (restLower[0] === '-v' || restLower[0] === '--version')) return true;
    if (restLower[0] === '-m' && (restLower[1] === 'pytest' || restLower[1] === 'unittest')) return true;
    return false;
  }

  return false;
}
