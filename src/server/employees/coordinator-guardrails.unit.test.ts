import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { coordinatorPreToolUse, coordinatorToolDenial } from './coordinator-guardrails';
import { writeEmployees } from './employee-store';
import { buildSystemPromptAppend } from '../system-prompt';

it('coordinator enforces the current employee policy against the team root, including linked parents', () => {
  const homeDir = mkdtempSync(join(tmpdir(), 'coord-'));
  try {
    const root = join(homeDir, 'Team');
    const repo = root + '-Hub';
    mkdirSync(root);
    mkdirSync(repo);
    symlinkSync(repo, join(root, 'escape'), 'junction');
    symlinkSync(join(repo, 'missing'), join(root, 'dangling'), 'junction');
    const context = { homeDir, sessionId: 's', workspacePath: root, cwd: root };
    const employee = { id: 'e', teamAgentId: 'team', name: 'Lead', activeSessionId: 's', archivedSessionIds: [], createdAt: 'now', updatedAt: 'now' };
    const deny = (file_path: string) => coordinatorToolDenial(context, 'Write', { file_path });
    writeEmployees([employee], { homeDir });
    expect(deny(repo)).toBeUndefined();
    writeEmployees([{ ...employee, coordinatorGuardrails: { forbidDirectCodeWrites: true, noWaitDispatch: true } }], { homeDir });
    for (const path of [join(repo, 'new.md'), 'escape/sub/plan.md', 'dangling/day.md', '../Team-Hub/new.md', 'workspace/app.ts', '~/a.md', repo, '../Team-Hub/a.ts', '..\\Team-Hub/a.ts', 'escape/new/a.ts', 'escape', 'escape/../x', 'C:\\other\\x', '']) {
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
    expect(coordinatorToolDenial(context, 'Bash', { command: 'agenteam employee send e --no-wait -p work' })).toBeUndefined();
    expect(coordinatorPreToolUse(context, 'Edit', { file_path: join(root, 'escape', 'new.md') })).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    });
    expect(coordinatorPreToolUse(context, 'Edit', { file_path: 'memory/day.md' })).toBeUndefined();
    for (const runtime of ['builtin', 'codex', 'claude-code', 'antigravity'] as const) {
      const prompt = buildSystemPromptAppend({ type: 'desktop' }, { ...context, runtime });
      expect(prompt).toContain('--no-wait');
      expect(prompt).toContain('External runtimes rely on this instruction');
    }
    writeEmployees([{ ...employee, coordinatorGuardrails: { forbidDirectCodeWrites: false } }], { homeDir });
    expect(deny(repo)).toBeUndefined();
    writeEmployees([{ ...employee, coordinatorGuardrails: { noWaitDispatch: true } }], { homeDir });
    expect(deny(repo)).toBeUndefined();
    expect(coordinatorToolDenial(context, 'Bash', { command: 'agenteam session send s -p work; sleep 30' })).toBeTruthy();
    expect(coordinatorToolDenial(context, 'Bash', { command: 'agenteam session send s -p "check sleep logic"' })).toBeUndefined();
  } finally { rmSync(homeDir, { recursive: true, force: true }); }
});
