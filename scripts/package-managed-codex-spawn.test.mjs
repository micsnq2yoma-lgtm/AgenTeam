import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildWindowsAuthenticodeScript,
  resolveSpawnInvocation,
  windowsPowerShellEnv,
} from './package-managed-codex-spawn.js';

test('windowsPowerShellEnv strips PSModulePath case-insensitively without mutating input', () => {
  const input = {
    PATH: 'C:\\Windows\\System32',
    PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules',
    PSMODULEPATH: 'C:\\Users\\runner\\Documents\\PowerShell\\Modules',
  };
  const clean = windowsPowerShellEnv(input);
  assert.deepEqual(clean, { PATH: 'C:\\Windows\\System32' });
  assert.equal(input.PSModulePath, 'C:\\Program Files\\PowerShell\\7\\Modules');
});

test(
  'powershell.exe reads Authenticode even when parent PSModulePath is polluted by PowerShell 7 modules',
  { skip: process.platform !== 'win32' },
  () => {
    const scratch = mkdtempSync(join(tmpdir(), 'managed-codex-psmod-'));
    try {
      const fakeSecurityDir = join(scratch, 'Microsoft.PowerShell.Security');
      mkdirSync(fakeSecurityDir, { recursive: true });
      writeFileSync(
        join(fakeSecurityDir, 'Microsoft.PowerShell.Security.psd1'),
        "@{ RootModule = 'NonExistentPS7.dll'; ModuleVersion = '7.0.0.0'; PowerShellVersion = '7.4'; CmdletsToExport = @('Get-AuthenticodeSignature') }\n",
      );
      const pollutedEnv = {
        ...process.env,
        PSModulePath: `${scratch};${process.env.PSModulePath ?? ''}`,
      };
      const script = buildWindowsAuthenticodeScript(process.execPath);
      const invocation = resolveSpawnInvocation(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { env: pollutedEnv },
      );
      const result = spawnSync(invocation.command, invocation.args, {
        encoding: 'utf8',
        env: invocation.env,
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const encodedJson = (result.stdout ?? '').replace(/[^A-Za-z0-9+/=]/g, '');
      const parsed = JSON.parse(Buffer.from(encodedJson, 'base64').toString('utf8'));
      assert.ok(
        ['Valid', 'NotSigned', 'HashMismatch', 'UnknownError', 'NotTrusted', 'Incompatible'].includes(parsed.status),
        `unexpected Authenticode status: ${parsed.status}`,
      );
      assert.equal(typeof parsed.statusMessage, 'string');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  },
);
