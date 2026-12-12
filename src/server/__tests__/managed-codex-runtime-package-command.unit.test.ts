import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import managedCodexRuntimeLock from '../../shared/managed-codex-runtime.json';
import upstreamNativeInventory from './fixtures/managed-codex-native-files.json';

// The publish helper lives under scripts/ because it is an operator entrypoint,
// but its Windows process-spawn behavior is part of the managed runtime contract.
import {
  buildWindowsAuthenticodeScript,
  formatCommandFailure,
  resolveSpawnInvocation,
  windowsPowerShellEnv,
} from '../../../scripts/package-managed-codex-spawn.js';
import {
  managedCodexMacHelperSigningCandidates,
  managedCodexSignerEnv,
  resolveManagedCodexPackageIdentity,
  shouldSignManagedCodexPackage,
  macNativePathPolicy,
  windowsNativePathPolicy,
  windowsNativeSigningForPath,
  validateManagedCodexNativePaths,
} from '../../../scripts/package-managed-codex-policy.js';

describe('managed Codex package command spawning', () => {
  it.each(['darwin-arm64', 'darwin-x64', 'win32-x64'] as const)(
    'accepts the exact native inventory extracted from the pinned upstream %s package', (platform) => {
      expect(upstreamNativeInventory.version).toBe(managedCodexRuntimeLock.version);
      expect(() => validateManagedCodexNativePaths(platform, upstreamNativeInventory.platforms[platform])).not.toThrow();
    },
  );

  it.each(['darwin-arm64', 'darwin-x64'])('requires upstream signatures for the %s voice host and dylibs', (platform) => {
    const policy = macNativePathPolicy(platform);
    const root = policy.codexPath.replace('/bin/codex', '');
    const paths = [...policy.openAiSignedPaths, ...policy.helperPaths];
    expect(paths).toHaveLength(29);
    expect(policy.openAiSignedPaths.has(`${root}/codex-resources/voice/bin/codex-voice-host`)).toBe(true);
    expect(policy.openAiSignedPaths.has(`${root}/codex-resources/voice/lib/libglib-2.0.0.dylib`)).toBe(true);
    expect(policy.openAiSignedPaths.has(`${root}/codex-resources/voice/plugins/libgstapp.dylib`)).toBe(true);
    expect([...policy.helperPaths]).toEqual([`${root}/codex-path/rg`]);
    expect(() => validateManagedCodexNativePaths(platform, paths)).not.toThrow();
    // 0.163.0 removed the patched shell; stale package layouts must still fail.
    expect(() => validateManagedCodexNativePaths(platform, [...paths, `${root}/codex-resources/zsh/bin/zsh`])).toThrow('native file set changed');
    // A new library must not gain trust merely by being under voice/lib.
    expect(() => validateManagedCodexNativePaths(platform, [...paths, `${root}/codex-resources/voice/lib/unreviewed.dylib`])).toThrow('native file set changed');
    expect(() => validateManagedCodexNativePaths(platform, paths.filter(path => !path.endsWith('/libglib-2.0.0.dylib')))).toThrow('native file set changed');
    expect(() => validateManagedCodexNativePaths(platform, [...paths.slice(1), paths[1]])).toThrow('native file set changed');
  });

  it('retains the Windows signed binaries and unsigned rg boundary', () => {
    const policy = windowsNativePathPolicy();
    const paths = [...policy.openAiSignedPaths, ...policy.microsoftSignedPaths, ...policy.unsignedHelperPaths];
    expect(paths).toHaveLength(32);
    expect(() => validateManagedCodexNativePaths('win32-x64', paths)).not.toThrow();
    expect([...policy.unsignedHelperPaths]).toEqual(['vendor/x86_64-pc-windows-msvc/codex-path/rg.exe']);
    expect(() => validateManagedCodexNativePaths('win32-x64', [...paths, 'vendor/x86_64-pc-windows-msvc/bin/unknown.exe'])).toThrow('native file set changed');
    const microsoftCrt = 'vendor/x86_64-pc-windows-msvc/codex-resources/voice/bin/vcruntime140.dll';
    expect(() => validateManagedCodexNativePaths('win32-x64', paths.filter(path => path !== microsoftCrt))).toThrow('native file set changed');
    expect(() => validateManagedCodexNativePaths('win32-x64', [...paths.slice(1), paths[1]])).toThrow('native file set changed');
    expect(() => validateManagedCodexNativePaths('darwin-unknown', paths)).toThrow('Unsupported');
  });

  it('keeps Microsoft CRT and OpenAI voice DLL signatures separate', () => {
    const root = 'vendor/x86_64-pc-windows-msvc';
    const openAiSigning = {
      type: 'authenticode', publisher: 'OpenAI OpCo, LLC', certificateSha256: 'openai-certificate',
    };
    expect(windowsNativeSigningForPath(`${root}/bin/codex.exe`, openAiSigning)).toBe(openAiSigning);
    expect(windowsNativeSigningForPath(`${root}/codex-resources/voice/bin/glib-2.0-0.dll`, openAiSigning)).toBe(openAiSigning);
    expect(windowsNativeSigningForPath(`${root}/codex-resources/voice/bin/vcruntime140.dll`, openAiSigning)).toEqual({
      type: 'authenticode', publisher: 'Microsoft Corporation',
    });
    expect(windowsNativeSigningForPath(`${root}/codex-resources/voice/bin/vcruntime140.dll`, undefined)).toBeUndefined();
    expect(() => windowsNativeSigningForPath(`${root}/codex-resources/voice/bin/unknown.dll`, openAiSigning)).toThrow('unrecognized signed native file');
    expect(() => windowsNativeSigningForPath(`${root}/codex-path/rg.exe`, openAiSigning)).toThrow('unrecognized signed native file');
  });

  it('keeps signed releases pinned to the shared lock', () => {
    expect(() => resolveManagedCodexPackageIdentity({
      lockedVersion: '0.144.1',
      requestedVersion: '0.145.0',
      allowUnsigned: false,
    })).toThrow('Signed Managed Codex packages must use locked version');
    expect(resolveManagedCodexPackageIdentity({
      lockedVersion: '0.144.1',
      requestedVersion: '0.145.0',
      allowUnsigned: true,
    })).toEqual({
      codexVersion: '0.145.0',
      runtimeSet: 'codex-0.145.0',
    });
  });

  it('never emits AgenTeam signatures for unsigned probe packages', () => {
    expect(shouldSignManagedCodexPackage({ allowUnsigned: true })).toBe(false);
    expect(shouldSignManagedCodexPackage({ allowUnsigned: false })).toBe(true);
  });

  it('accepts official OpenAI helper signatures before the legacy ad-hoc shape', () => {
    expect(managedCodexMacHelperSigningCandidates({
      teamId: '2DC432GLL2',
      signingIdentity: 'Developer ID Application: OpenAI OpCo, LLC (2DC432GLL2)',
    })).toEqual([
      {
        action: 'preserved-upstream-openai-signature',
        signing: {
          type: 'codesign',
          teamId: '2DC432GLL2',
          signingIdentity: 'Developer ID Application: OpenAI OpCo, LLC (2DC432GLL2)',
        },
      },
      {
        action: 'preserved-upstream-ad-hoc-signature',
        signing: { type: 'codesign', teamId: 'not set' },
      },
    ]);
  });

  it('passes only the component key password to the signer and never updater key material', () => {
    expect(managedCodexSignerEnv({
      TAURI_SIGNING_PRIVATE_KEY: 'updater-key',
      TAURI_PRIVATE_KEY: 'legacy-updater-key',
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'updater-password',
      AGENTEAM_COMPONENT_SIGNING_PRIVATE_KEY: 'component-key',
      AGENTEAM_COMPONENT_SIGNING_PRIVATE_KEY_PASSWORD: 'component-password',
      PATH: '/usr/bin',
    })).toEqual({
      TAURI_PRIVATE_KEY_PASSWORD: 'component-password',
      PATH: '/usr/bin',
    });
    expect(managedCodexSignerEnv({ TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'updater-password' })).toEqual({});
  });

  it('does not expose runtime version overrides from official publish entrypoints', () => {
    const bash = readFileSync('publish_managed_codex_runtime.sh', 'utf8');
    const powershell = readFileSync('publish_managed_codex_runtime.ps1', 'utf8');

    expect(bash).not.toContain('--runtime-set');
    expect(bash).not.toContain('--codex-version');
    expect(bash).not.toContain('--skip-package');
    expect(powershell).not.toMatch(/\[string\]\$(?:RuntimeSet|CodexVersion)\b/);
    expect(powershell).not.toMatch(/\[switch\]\$SkipPackage\b/);
  });

  it('runs npm through npm-cli.js on Windows instead of spawning the shim', () => {
    const invocation = resolveSpawnInvocation('npm', ['view', '@openai/codex@0.0.0-test-win32-x64'], {
      platform: 'win32',
      nodeExecPath: 'C:\\Program Files\\nodejs\\node.exe',
      fileExists: (path: string) => path.endsWith('\\node_modules\\npm\\bin\\npm-cli.js'),
    });

    expect(invocation.command).toBe('C:\\Program Files\\nodejs\\node.exe');
    expect(invocation.args[0]).toBe('C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js');
    expect(invocation.args.slice(1)).toEqual(['view', '@openai/codex@0.0.0-test-win32-x64']);
    expect(invocation.displayCommand).toBe('npm');
    expect(invocation.displayArgs).toEqual(['view', '@openai/codex@0.0.0-test-win32-x64']);
  });

  it('runs npx through npx-cli.js on Windows instead of spawning the shim', () => {
    const invocation = resolveSpawnInvocation('npx', ['tauri', 'signer'], {
      platform: 'win32',
      nodeExecPath: 'C:\\Program Files\\nodejs\\node.exe',
      fileExists: (path: string) => path.endsWith('\\node_modules\\npm\\bin\\npx-cli.js'),
    });

    expect(invocation.command).toBe('C:\\Program Files\\nodejs\\node.exe');
    expect(invocation.args[0]).toBe('C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js');
    expect(invocation.args.slice(1)).toEqual(['tauri', 'signer']);
    expect(invocation.displayCommand).toBe('npx');
  });

  it('keeps spawn errors visible while redacting sensitive args', () => {
    const message = formatCommandFailure('npm', ['view', '--token=secret-value'], {
      error: new Error('spawnSync npm ENOENT'),
      stdout: '',
      stderr: '',
    });

    expect(message).toContain('Command failed: npm view <redacted>');
    expect(message).toContain('spawnSync npm ENOENT');
    expect(message).not.toContain('secret-value');
  });

  it('strips inherited PSModulePath (case-insensitive) when spawning Windows PowerShell 5.1', () => {
    const baseEnv = {
      PATH: 'C:\\Windows\\System32',
      SystemRoot: 'C:\\Windows',
      PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules',
      PSMODULEPATH: 'C:\\Users\\runner\\Documents\\PowerShell\\Modules',
    };

    const stripped = windowsPowerShellEnv(baseEnv);
    expect(stripped).toEqual({
      PATH: 'C:\\Windows\\System32',
      SystemRoot: 'C:\\Windows',
    });
    expect(baseEnv.PSModulePath).toBe('C:\\Program Files\\PowerShell\\7\\Modules');

    const psInvocation = resolveSpawnInvocation('powershell.exe', ['-NoProfile', '-Command', 'exit 0'], {
      platform: 'win32',
      env: baseEnv,
    });
    expect(psInvocation.command).toBe('powershell.exe');
    expect(psInvocation.env).toEqual({
      PATH: 'C:\\Windows\\System32',
      SystemRoot: 'C:\\Windows',
    });

    const fullPathInvocation = resolveSpawnInvocation(
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      ['-NoProfile'],
      { platform: 'win32', env: baseEnv },
    );
    expect(fullPathInvocation.env).toEqual({
      PATH: 'C:\\Windows\\System32',
      SystemRoot: 'C:\\Windows',
    });

    const pwshInvocation = resolveSpawnInvocation('pwsh.exe', ['-NoProfile'], {
      platform: 'win32',
      env: baseEnv,
    });
    expect(pwshInvocation.env).toBeUndefined();

    const macInvocation = resolveSpawnInvocation('powershell.exe', ['-NoProfile'], {
      platform: 'darwin',
      env: baseEnv,
    });
    expect(macInvocation.env).toBeUndefined();
  });

  it('pins PSModulePath to $PSHOME\\Modules and imports Microsoft.PowerShell.Security in Authenticode script', () => {
    const script = buildWindowsAuthenticodeScript("C:\\Users\\O'Brien\\codex.exe");
    expect(script).toContain("$env:PSModulePath = Join-Path $PSHOME 'Modules'");
    expect(script).toContain('Import-Module Microsoft.PowerShell.Security -ErrorAction Stop');
    expect(script).toContain("Get-AuthenticodeSignature -LiteralPath 'C:\\Users\\O''Brien\\codex.exe'");
  });

  it.runIf(process.platform === 'win32')(
    'reads Authenticode via powershell.exe even when parent PSModulePath is polluted by PowerShell 7 modules',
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
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr || result.stdout).toBe(0);
        const encodedJson = (result.stdout ?? '').replace(/[^A-Za-z0-9+/=]/g, '');
        const parsed = JSON.parse(Buffer.from(encodedJson, 'base64').toString('utf8')) as {
          status: string;
          statusMessage: string;
          subject: string | null;
          sha256: string | null;
        };
        expect(['Valid', 'NotSigned', 'HashMismatch', 'UnknownError', 'NotTrusted', 'Incompatible']).toContain(parsed.status);
        expect(typeof parsed.statusMessage).toBe('string');
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );
});
