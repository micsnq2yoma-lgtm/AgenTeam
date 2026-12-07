import { describe, expect, it } from 'vitest';
import { isSmartAutoSafeBashCommand } from '../smart-auto-policy';

describe('isSmartAutoSafeBashCommand', () => {
  it.each([
    'ls -la',
    'pwd',
    'cat package.json',
    'rg PermissionMode src/',
    'find src -name "*.ts"',
    'git status',
    'git diff --stat',
    'git log -n 5 --oneline',
    'git branch --list',
    'git worktree list',
    'git remote -v',
    'gh pr view 100',
    'gh run list --limit 5',
    'node --version',
    'npm test',
    'npm run typecheck',
    'npm run lint',
    'npm run test:unit',
    'npx tsc --noEmit',
    'npx eslint src/shared/config-types.ts',
    'npx prettier --check src/shared/config-types.ts',
    'cargo check --manifest-path src-tauri/Cargo.toml',
    'cargo test --locked',
    'cargo fmt --check',
    'pytest tests/',
    'go test ./...',
  ])('auto-approves safe read-only / local verification command: %s', (cmd) => {
    expect(isSmartAutoSafeBashCommand(cmd)).toBe(true);
  });

  it.each([
    '',
    'rm -rf dist',
    'del /f /q file.txt',
    'mv a.txt b.txt',
    'chmod +x script.sh',
    'sudo ls',
    'curl -X POST https://example.com',
    'git push origin main',
    'git reset --hard HEAD~1',
    'git clean -fd',
    'git branch -D feat/x',
    'gh pr merge 100 --squash',
    'npm publish',
    'npm install lodash',
    'npx eslint --fix src/a.ts',
    'npx prettier --write src/a.ts',
    'cargo clippy --fix',
    'find . -delete',
    'find . -exec rm {} ;',
    'ls && rm -rf /tmp/x',
    'ls; rm -rf /tmp/x',
    'echo hi > out.txt',
    'cat $(whoami)',
    'cat `whoami`',
    'ls\nrm -rf /',
    'cat /etc/passwd',
    'cat ~/.ssh/id_rsa',
    'ls ../../outside',
    'ls "unclosed',
  ])('prompts user for destructive, chained, redirected, or sensitive command: %s', (cmd) => {
    expect(isSmartAutoSafeBashCommand(cmd)).toBe(false);
  });
});
