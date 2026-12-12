import { existsSync } from 'node:fs';
import { dirname, join, win32 } from 'node:path';

function pathApiForPlatform(platform) {
  return platform === 'win32' ? win32 : { dirname, join };
}

function psSingleQuote(value) {
  return value.replace(/'/g, "''");
}

function isWindowsPowerShellCommand(command) {
  if (typeof command !== 'string') return false;
  const leaf = win32.basename(command).toLowerCase();
  return leaf === 'powershell' || leaf === 'powershell.exe';
}

/**
 * Strip any inherited PSModulePath (case-insensitive on Windows) before spawning
 * Windows PowerShell 5.1 (`powershell.exe`). When invoked from PowerShell 7
 * (`pwsh.exe`, e.g. GitHub Actions `shell: pwsh`), an inherited PS7 PSModulePath
 * causes Windows PowerShell 5.1 to fail autoloading built-in modules such as
 * `Microsoft.PowerShell.Security` with `CouldNotAutoloadMatchingModule`.
 *
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {NodeJS.ProcessEnv}
 */
export function windowsPowerShellEnv(baseEnv = process.env) {
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (key.toLowerCase() === 'psmodulepath') continue;
    env[key] = value;
  }
  return env;
}

export function buildWindowsAuthenticodeScript(executablePath) {
  return `
$ErrorActionPreference = 'Stop'
$env:PSModulePath = Join-Path $PSHOME 'Modules'
Import-Module Microsoft.PowerShell.Security -ErrorAction Stop
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = $utf8NoBom
[Console]::OutputEncoding = $utf8NoBom
$sig = Get-AuthenticodeSignature -LiteralPath '${psSingleQuote(executablePath)}'
$cert = $sig.SignerCertificate
$sha256 = $null
if ($cert -ne $null) {
  $sha256 = [System.BitConverter]::ToString($cert.GetCertHash('SHA256')).Replace('-', '').ToLowerInvariant()
}
$json = [ordered]@{
  status = [string]$sig.Status
  statusMessage = [string]$sig.StatusMessage
  subject = if ($cert -ne $null) { [string]$cert.Subject } else { $null }
  sha256 = $sha256
} | ConvertTo-Json -Compress
[Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json))
`;
}

export function resolveSpawnInvocation(command, args, options = {}) {
  const platform = options.platform ?? process.platform;
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const fileExists = options.fileExists ?? existsSync;
  if (platform === 'win32' && (command === 'npm' || command === 'npx')) {
    const pathApi = pathApiForPlatform(platform);
    const cliName = command === 'npm' ? 'npm-cli.js' : 'npx-cli.js';
    const cliPath = pathApi.join(pathApi.dirname(nodeExecPath), 'node_modules', 'npm', 'bin', cliName);
    if (fileExists(cliPath)) {
      return {
        command: nodeExecPath,
        args: [cliPath, ...args],
        displayCommand: command,
        displayArgs: args,
      };
    }
  }
  if (platform === 'win32' && isWindowsPowerShellCommand(command)) {
    return {
      command,
      args,
      displayCommand: command,
      displayArgs: args,
      env: windowsPowerShellEnv(options.env ?? process.env),
    };
  }
  return {
    command,
    args,
    displayCommand: command,
    displayArgs: args,
  };
}

export function formatCommandFailure(command, args, result) {
  const renderedArgs = args.map((arg) => (
    /password|private[-_]?key|secret|token/i.test(arg) ? '<redacted>' : arg
  ));
  return [
    `Command failed: ${command} ${renderedArgs.join(' ')}`,
    result.error?.message,
    result.stdout?.trim(),
    result.stderr?.trim(),
  ].filter(Boolean).join('\n');
}
