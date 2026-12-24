import { linkSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { coerceExternalRuntimePermissionMode } from '../runtimes/external-session/runtime-config';
import {
  assertCoordinatorRuntimePermission,
  coordinatorPreToolUse,
  coordinatorToolDenial,
  shouldEnforceReadOnlyGuardrail,
} from './coordinator-guardrails';
import { writeEmployees } from './employee-store';
import { buildSystemPromptAppend } from '../system-prompt';

it('coordinator enforces the current employee policy against the team root, including linked parents', () => {
  const homeDir = mkdtempSync(join(tmpdir(), 'coord-'));
  try {
    const root = join(homeDir, 'Team');
    const repo = root + '-Hub';
    mkdirSync(root);
    mkdirSync(repo);
    writeFileSync(join(repo, 'out.md'), 'external');
    linkSync(join(repo, 'out.md'), join(root, 'hard.md'));
    symlinkSync(repo, join(root, 'escape'), 'junction');
    symlinkSync(join(repo, 'missing'), join(root, 'dangling'), 'junction');
    const context = { homeDir, sessionId: 's', workspacePath: root, cwd: root };
    const employee = { id: 'e', teamAgentId: 'team', name: 'Lead', activeSessionId: 's', archivedSessionIds: [], createdAt: 'now', updatedAt: 'now' };
    const deny = (file_path: string) => coordinatorToolDenial(context, 'Write', { file_path });
    writeEmployees([employee], { homeDir });
    expect(deny(repo)).toBeUndefined();
    writeEmployees([{ ...employee, coordinatorGuardrails: { forbidDirectCodeWrites: true, noWaitDispatch: true } }], { homeDir });
    expect(shouldEnforceReadOnlyGuardrail({ ...context, runtime: 'antigravity' })).toBe(true);
    expect(shouldEnforceReadOnlyGuardrail({ ...context, runtime: 'codex' })).toBe(true);
    for (const mode of ['plan', 'default', 'auto', 'accept-edits', 'dangerously-skip-permissions', undefined]) {
      expect(() => assertCoordinatorRuntimePermission({ ...context, runtime: 'antigravity' }, mode)).not.toThrow();
    }
    expect(() => assertCoordinatorRuntimePermission({ ...context, runtime: 'antigravity' }, 'full_access')).toThrow('COORDINATOR_WRITE_DENIED');
    const codex = { ...context, runtime: 'codex' as const };
    for (const mode of ['suggest', 'read-only-unattended', 'auto-edit', 'full-auto', 'no-restrictions', undefined]) {
      expect(() => assertCoordinatorRuntimePermission(codex, mode)).not.toThrow();
    }
    expect(() => assertCoordinatorRuntimePermission(codex, 'accept-edits')).toThrow('COORDINATOR_WRITE_DENIED');
    expect(coerceExternalRuntimePermissionMode('read-only-unattended', 'codex', 'start')).toBe('read-only-unattended');
    // Claude Code has no equivalent host read-only enforcement layer and MUST stay fail-closed (plan only).
    const claude = { ...context, runtime: 'claude-code' as const };
    expect(() => assertCoordinatorRuntimePermission(claude, 'plan')).not.toThrow();
    for (const mode of ['default', 'acceptEdits', 'bypassPermissions', 'dangerously-skip-permissions', 'auto', undefined]) {
      expect(() => assertCoordinatorRuntimePermission(claude, mode)).toThrow('COORDINATOR_WRITE_DENIED');
    }
    for (const path of ['hard.md', join(repo, 'new.md'), 'escape/sub/plan.md', 'dangling/day.md', '../Team-Hub/new.md', 'workspace/app.ts', '~/a.md', repo, '../Team-Hub/a.ts', '..\\Team-Hub/a.ts', 'escape/new/a.ts', 'escape', 'escape/../x', 'C:\\other\\x', '']) {
      expect(deny(path)).toContain('employee send');
    }
    expect(coordinatorToolDenial({ ...context, cwd: repo }, 'Edit', { file_path: 'src/plan.md' })).toBeTruthy();
    expect(coordinatorToolDenial(context, 'NotebookEdit', { notebook_path: join(repo, 'a.ipynb') })).toBeTruthy();
    for (const file of ['memory/a.md', 'workspace/plan.md', '.claude/rules/a.md']) expect(deny(file)).toBeUndefined();
    if (process.platform === 'win32') {
      expect(deny(join(root.toUpperCase(), 'memory/x.md'))).toBeUndefined();
      expect(deny(root + '/escape\\nested/file.md')).toBeTruthy();
    }
    expect(coordinatorToolDenial(context, 'Read', { file_path: repo })).toBeUndefined();
    expect(coordinatorToolDenial(context, 'Bash', { command: 'git -C ../Team-Hub commit -am change' })).toBeTruthy();
    expect(coordinatorToolDenial(context, 'Bash', { command: 'sleep 60' })).toBeTruthy();
    for (const command of ['matter list', 'matter get m', 'matter create --title demo', 'pool status', 'dispatch plan', 'dispatch enqueue', 'dispatch list', 'dispatch cancel']) {
      expect(coordinatorToolDenial(context, 'Bash', { command: 'agenteam ' + command + ' --json' })).toBeUndefined();
    }
    for (const action of ['update', 'deliver', 'undo', 'remove', 'list > file']) {
      expect(coordinatorToolDenial(context, 'Bash', { command: 'agenteam matter ' + action })).toBeTruthy();
    }
    expect(coordinatorToolDenial(context, 'Bash', { command: 'agenteam dispatch resume' })).toBeTruthy();
    expect(coordinatorToolDenial(context, 'Bash', { command: 'agenteam employee send e --no-wait -p work' })).toBeUndefined();
    expect(coordinatorPreToolUse(context, 'Edit', { file_path: join(root, 'escape', 'new.md') })).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    });
    expect(coordinatorPreToolUse(context, 'Edit', { file_path: 'memory/day.md' })).toBeUndefined();
    for (const runtime of ['builtin', 'codex', 'claude-code', 'antigravity'] as const) {
      const prompt = buildSystemPromptAppend({ type: 'desktop' }, { ...context, executionCwd: repo, runtime });
      expect(prompt).toContain('--no-wait');
      expect(prompt).toContain('Use absolute paths under the team workspace: ' + root);
      if (runtime === 'builtin') {
        expect(prompt).toContain('gh pr');
        expect(prompt).not.toContain('External runtimes require read-only mode');
      } else expect(prompt).toContain('External runtimes require read-only mode');
    }
    writeEmployees([{ ...employee, coordinatorGuardrails: { forbidDirectCodeWrites: false } }], { homeDir });
    expect(deny(repo)).toBeUndefined();
    writeEmployees([{ ...employee, coordinatorGuardrails: { noWaitDispatch: true } }], { homeDir });
    expect(deny(repo)).toBeUndefined();
    expect(coordinatorToolDenial(context, 'Bash', { command: 'agenteam session send s -p work; sleep 30' })).toBeTruthy();
    expect(coordinatorToolDenial(context, 'Bash', { command: 'agenteam session send s -p "check sleep logic"' })).toBeUndefined();
  } finally { rmSync(homeDir, { recursive: true, force: true }); }
});

it('checks shell arguments, quoted prompts and command positions against the current roster', () => {
  const homeDir = mkdtempSync(join(tmpdir(), 'shell-policy-'));
  try {
    const ctx = { homeDir, sessionId: 'sid', workspacePath: homeDir };
    const employee = { id: 'id', teamAgentId: 'team', name: 'Lead', activeSessionId: 'sid', archivedSessionIds: [], createdAt: 'now', updatedAt: 'now' };
    const gate = (command: string) => coordinatorToolDenial(ctx, 'Bash', { command });
    writeEmployees([{ ...employee, coordinatorGuardrails: { forbidDirectCodeWrites: true, noWaitDispatch: true } }], { homeDir });
    for (const cmd of [
      'git diff “--output=C:/outside/out”', 'find . “-delete”', 'find . “-exec” rm "{}" +',
      'rg “--pre=cmd” pat .', 'git diff "“--output=out”"', "find . '‘-delete’'",
      'find . ＂-delete＂', 'rg «--pre=cmd» x .', 'find . ‟-delete‟',
      "git diff --out''put=C:/outside", "rg --pr''e=script x .", 'git diff --out\\put=x',
      'git diff -oout', 'gh pr merge 2', 'git branch -D old', 'git branch new', 'find . -delete',
      'find . -exec touch x', 'find . -fprint out', 'agenteam employee guardrails id --no-wait-dispatch false',
      'agenteam employee send e -p "$(pwd)"', 'agenteam session send s -p "`pwd`"', 'cat x > out', 'cat "x',
    ]) expect.soft(gate(cmd), cmd).toContain('DENIED');
    for (const cmd of [
      'gh pr view 2 --json state', 'gh pr checks', 'gh pr diff', 'gh pr list', 'gh issue view 2',
      'agenteam agent list', 'agenteam team show id', 'agenteam team list', 'agenteam task list',
      'agenteam record list', 'agenteam employee guardrails id', 'agenteam employee current',
      'git branch --list feat', 'git branch -a', 'git show-ref', 'find . -name "*.ts"', 'head a', 'tail a', 'wc -l a',
      'agenteam session send s --prompt "A && B | C > D $ value"',
      'agenteam employee send e -p "修正 A && B"', "agenteam session send s --prompt 'x | y > $z'",
    ]) expect.soft(gate(cmd), cmd).toBeUndefined();
    const corrupt = () => writeFileSync(join(homeDir, 'employees.json'), '{');
    const restore = () => writeFileSync(join(homeDir, 'employees.json'), '[]');
    corrupt();
    expect(gate('touch x')).toContain('COORDINATOR_WRITE_DENIED');
    expect.soft(coordinatorToolDenial({ ...ctx, sessionId: 'unknown' }, 'Write', {})).toBeUndefined();
    restore();
    writeEmployees([{ ...employee, coordinatorGuardrails: { noWaitDispatch: true } }], { homeDir });
    const encode = (script: string) => Buffer.from(script, 'utf16le').toString('base64');
    for (const cmd of [
      'rg sleep src/ | head -n 5', 'git status && echo ok', 'command -v sleep', 'command -V sleep',
      'command -pv sleep', 'echo "(sleep 5)"', "env -S 'rg sleep src/'",
      'pwsh -EncodedCommand ' + encode('Get-Date'), "bash -o pipefail -c 'rg sleep src/'",
      "bash -c 'rg sleep src/'", 'env command rg sleep src/', 'rg sleep src/', 'git log --grep for', 'echo "while true; sleep"']) {
      expect.soft(gate(cmd), cmd).toBeUndefined();
    }
    for (const cmd of [
      'sle‘ep’ 5', 'sle“ep” 5', 'sle＂ep＂ 5', 'sle«ep» 5', '{ sleep 5; }', '(sleep 5)',
      'time sleep 5', 'exec sleep 5', 'exec -a worker sleep 5', 'time -p (sleep 5)',
      "bash -o pipefail -c 'sleep 5'", "bash +o pipefail -c 'sleep 5'", "bash --rcfile x -c 'sleep 5'",
      "bash -O extglob -c 'sleep 5'", "bash +O extglob -c 'sleep 5'", "ksh --init-file x -c 'sleep 5'",
      "powershell -NoProfile -ExecutionPolicy Bypass -Command 'Start-Sleep 5'",
      "powershell -WindowStyle Hidden -Command 'Start-Sleep 5'",
      "pwsh /ep Bypass /w Hidden /wd tmp /if text /of text /config x /CustomPipeName y /c 'sleep 5'",
      ...['-EncodedCommand', '-encodedcommand', '-e', '-en', '/ENC', '-ec', '-encoded'].map(
        flag => 'powershell ' + flag + ' ' + encode('Start-Sleep 5'),
      ),
      'pwsh -enc', 'powershell -e %%%', 'pwsh -ec QQ==', 'pwsh -e ' + encode(' '),
      'pwsh -e ' + encode('sle“ep” 5'), 'pwsh -e ' + encode('env sleep 5'),
      "env -S 'sleep 5'", "env --split-string='sleep 5'", "env --split-string 'sleep 5'",
      "env -S 'bash -c' 'sleep 5'", 'env -u FOO sleep 5', 'env -C /tmp sleep 5',
      'env --unset FOO --chdir /tmp sleep 5', 'env --default-signal INT sleep 5',
      'env --default-signal sleep 5', 'command -v sleep && sleep 5',
      'env sleep 5', 'env FOO=bar nohup command sleep 5', 'if true; then sleep 5; fi',
      'if false; then echo ok; else timeout 3; fi', 'command sleep 5', 'nohup sleep 5',
      "bash -c 'sleep 5'", "powershell -Command 'Start-Sleep 5'", "sh -c 'env sleep 1'",
      "bash -lc 'sh -c \"sleep 5\"'", 'sleep 5', 'while true; do echo ok; done', 'echo ok | timeout 3', 'echo ok && sleep 3',
    ]) {
      expect.soft(gate(cmd), cmd).toContain('WAIT_DENIED');
    }
    writeEmployees([employee], { homeDir });
    expect(gate('sleep 5')).toBeUndefined();
    corrupt();
    expect(gate('sleep 5')).toBeUndefined();
  } finally { rmSync(homeDir, { recursive: true, force: true }); }
});

it('rejects a file symlink to a workspace document hard-linked outside', (test) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'linked-policy-'));
  try {
    const root = join(homeDir, 'team');
    mkdirSync(root);
    writeFileSync(join(homeDir, 'external.md'), 'original');
    linkSync(join(homeDir, 'external.md'), join(root, 'linked.md'));
    try {
      symlinkSync(join(root, 'linked.md'), join(root, 'alias.md'), 'file');
    } catch (err) {
      if (process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'EPERM') {
        return test.skip('Windows file symlink privilege unavailable');
      }
      throw err;
    }
    writeEmployees([{
      id: 'id', teamAgentId: 'team', name: 'Lead', activeSessionId: 'sid', archivedSessionIds: [],
      createdAt: 'now', updatedAt: 'now', coordinatorGuardrails: { forbidDirectCodeWrites: true },
    }], { homeDir });
    const context = { homeDir, workspacePath: root, sessionId: 'sid' };
    expect(coordinatorToolDenial(context, 'Edit', { file_path: 'alias.md' })).toContain('WRITE_DENIED');
  } finally { rmSync(homeDir, { recursive: true, force: true }); }
});

it('retains read-only and approval semantics when restoring foreign employee modes', () => {
  expect(coerceExternalRuntimePermissionMode('suggest', 'antigravity', 'resume')).toBe('plan');
  expect(coerceExternalRuntimePermissionMode('accept-edits', 'codex', 'resume')).toBe('auto-edit');
});
