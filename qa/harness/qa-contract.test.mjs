import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { launchQaCandidate } from './cdp-launcher.mjs';
import {
  hashFileStreaming,
  verifyEvidencePack,
  writeEvidencePack,
} from './evidence-pack.mjs';

const helperPath = fileURLToPath(new URL('./ensure-qa-window.ps1', import.meta.url));

test('Windows helper runs hidden with exact candidate arguments and cleans up on rejection', async (t) => {
  const dir = scratch(t, 'qa-window-');
  const binaryPath = join(dir, 'AgenTeam.exe');
  writeFileSync(binaryPath, 'stub');
  const sandboxDir = join(dir, 'sandbox');
  const child = new EventEmitter();
  child.pid = 12345;
  child.exitCode = null;
  child.kill = (signal) => {
    child.signalCode = signal;
    child.emit('exit', null, signal);
    return true;
  };
  const failure = new Error('window unavailable');
  let invocation;
  await assert.rejects(launchQaCandidate({
    binaryPath, sandboxDir, cdpPort: 9444, mockHubUrl: 'http://127.0.0.1:41111',
    platform: 'win32',
    spawnImpl: () => child,
    waitForCdpImpl: async () => {},
    execFileImpl: async (command, args, options) => {
      invocation = { command, args, options };
      assert.ok(existsSync(join(sandboxDir, '.qa-cdp.lock')));
      throw failure;
    },
    connectOverCdpImpl: async () => assert.fail('must not attach after helper failure'),
  }), failure);
  assert.equal(invocation.command, 'powershell.exe');
  assert.deepEqual(invocation.args, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', helperPath, '-CandidatePid', String(child.pid),
  ]);
  assert.equal(invocation.options.windowsHide, true);
  assert.equal(child.signalCode, 'SIGTERM');
  assert.equal(existsSync(join(sandboxDir, '.qa-cdp.lock')), false);
});

test('QA window script parses and avoids activation APIs', () => {
  const script = readFileSync(helperPath, 'utf8');
  assert.ok(script.trim());
  assert.doesNotMatch(script, /SetForegroundWindow|BringWindowToTop|SetActiveWindow|HWND_TOPMOST/i);
  if (process.platform === 'win32') {
    execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      '$errors = $null; $null = [System.Management.Automation.Language.Parser]::ParseFile($env:QA_SCRIPT, [ref]$null, [ref]$errors); if ($errors.Count) { throw $errors[0] }',
    ], { windowsHide: true, env: { ...process.env, QA_SCRIPT: helperPath } });
  }
  assert.match(script, /IsIconic\(main\)/);
  assert.match(script, /w <= 0 \|\| h <= 0/);
});

function scratch(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('cdp-launcher satisfies data-root.ts QA sandbox env contract and scrubs conflicting legacy dir vars', async (t) => {
  const fakeHome = scratch(t, 'qa-env-home-');
  mkdirSync(join(fakeHome, '.agenteam'), { recursive: true });
  const sandboxDir = join(scratch(t, 'qa-env-sandbox-'), 'run-1');
  const fakeBin = join(scratch(t, 'qa-env-bin-'), 'AgenTeam.exe');
  writeFileSync(fakeBin, 'stub-binary', 'utf8');

  const savedEnv = {
    AGENTEAM_QA_SANDBOX: process.env.AGENTEAM_QA_SANDBOX,
    AGENTEAM_DATA_DIR: process.env.AGENTEAM_DATA_DIR,
    AGENTEAM_CONFIG_DIR: process.env.AGENTEAM_CONFIG_DIR,
    AGENTEAM_HOME: process.env.AGENTEAM_HOME,
  };
  process.env.AGENTEAM_QA_SANDBOX = '0';
  process.env.AGENTEAM_DATA_DIR = join(fakeHome, 'legacy-data');
  process.env.AGENTEAM_CONFIG_DIR = join(fakeHome, 'legacy-config');
  process.env.AGENTEAM_HOME = join(fakeHome, 'legacy-home');
  t.after(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const fakeChild = new EventEmitter();
  fakeChild.pid = 4242;
  const checkedPids = [];
  fakeChild.exitCode = null;
  fakeChild.signalCode = null;
  fakeChild.kill = (signal) => {
    if (signal === 'SIGKILL') {
      fakeChild.signalCode = 'SIGKILL';
      fakeChild.emit('exit', null, 'SIGKILL');
    }
    return true;
  };

  let spawnedEnv = null;
  let spawnedArgs = null;
  const spawnImpl = (command, args, options) => {
    assert.ok(args.includes('--qa-no-focus'));
    assert.equal(options.windowsHide ?? false, false, 'DEF-008: preserve native no-activate window show');
    spawnedEnv = options.env;
    spawnedArgs = args;
    return fakeChild;
  };
  const fakeBrowser = {
    contexts: () => [{ pages: () => [{ bringToFront: () => { throw new Error('must stay focusless'); } }] }],
    close: async () => {},
  };

  const session = await launchQaCandidate({
    binaryPath: fakeBin,
    sandboxDir,
    cdpPort: 9555,
    mockHubUrl: 'http://127.0.0.1:41111',
    homeDir: fakeHome,
    spawnImpl,
    execFileImpl: async (_command, args) => { checkedPids.push(Number(args.at(-1))); },
    waitForCdpImpl: async () => ({ Browser: 'WebView2-Mock' }),
    connectOverCdpImpl: async () => fakeBrowser,
    env: {
      AGENTEAM_CONFIG_DIR: join(fakeHome, 'extra-config'),
      AGENTEAM_HOME: join(fakeHome, 'extra-home'),
    },
  });

  assert.deepEqual(checkedPids, process.platform === 'win32' ? [fakeChild.pid] : []);
  assert.ok(spawnedArgs.includes('--qa-sandbox'));
  assert.equal(spawnedEnv.AGENTEAM_QA_SANDBOX, '1');
  assert.equal(spawnedEnv.AGENTEAM_DATA_DIR, session.sandboxDir);
  assert.equal(spawnedEnv.AGENTEAM_CONFIG_DIR, undefined);
  assert.equal(spawnedEnv.AGENTEAM_HOME, undefined);
  assert.equal(spawnedEnv.AGENTEAM_QA_CDP_PORT, '9555');
  assert.equal(spawnedEnv.AGENTEAM_QA_NO_FOCUS, '1');
  assert.equal(spawnedEnv.AGENTEAM_QA_MOCK_HUB_URL, 'http://127.0.0.1:41111');
  assert.equal(spawnedEnv.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS, '--remote-debugging-port=9555');

  await session.cleanup();
  assert.equal(existsSync(session.lockFilePath), false);
});

test('hashFileStreaming recomputes digest and size independently in chunks', (t) => {
  const dir = scratch(t, 'qa-hash-');
  const filePath = join(dir, 'candidate.bin');
  const bytes = Buffer.alloc(1024 * 1024 + 137, 0x61);
  writeFileSync(filePath, bytes);

  const result = hashFileStreaming(filePath);
  const expectedSha = createHash('sha256').update(bytes).digest('hex');
  assert.equal(result.sha256, expectedSha);
  assert.equal(result.sizeBytes, bytes.length);
});

test('evidence pack independently hashes candidatePath, rejects mismatched external digest, records size, and detects post-pack candidate tamper', (t) => {
  const candidateDir = scratch(t, 'qa-ev-cand-');
  const candidatePath = join(candidateDir, 'AgenTeam_0.8.15_x64-setup.exe');
  const bytes = Buffer.alloc(1024 * 1024 + 42, 0x62);
  writeFileSync(candidatePath, bytes);
  const actualSha = createHash('sha256').update(bytes).digest('hex');

  // Mismatched external digest must fail and not silently trust the caller.
  const mismatchPack = join(scratch(t, 'qa-ev-mismatch-'), 'pack');
  const wrongDigest = '0'.repeat(64);
  assert.throws(
    () => writeEvidencePack({
      outputDir: mismatchPack,
      verdict: 'PASS',
      candidatePath,
      candidateSha256: wrongDigest,
      summary: 'digest mismatch',
    }),
    /Candidate SHA-256 mismatch for/,
  );
  assert.equal(existsSync(join(mismatchPack, 'verdict.json')), false);

  // Matching external digest succeeds and binds independent digest + size.
  const packDir = join(scratch(t, 'qa-ev-pack-'), 'pack');
  const created = writeEvidencePack({
    outputDir: packDir,
    verdict: 'PASS',
    candidatePath,
    candidateSha256: actualSha.toUpperCase(),
    summary: 'independent digest',
    checks: [{ name: 'candidate-digest', status: 'PASS' }],
  });
  assert.equal(created.candidateSha256, actualSha);
  assert.equal(created.candidateSizeBytes, bytes.length);

  const verdictJson = JSON.parse(readFileSync(join(packDir, 'verdict.json'), 'utf8'));
  const runJson = JSON.parse(readFileSync(join(packDir, 'run.json'), 'utf8'));
  const report = readFileSync(join(packDir, 'report.md'), 'utf8');
  assert.equal(verdictJson.candidateSha256, actualSha);
  assert.equal(verdictJson.candidateSizeBytes, bytes.length);
  assert.equal(runJson.candidateSha256, actualSha);
  assert.equal(runJson.candidateSizeBytes, bytes.length);
  assert.equal(runJson.candidatePath, candidatePath);
  assert.match(report, /Candidate Size \(bytes\)/);

  assert.deepEqual(verifyEvidencePack(packDir), {
    ok: true,
    runId: created.runId,
    verdict: 'PASS',
    candidateSha256: actualSha,
    errors: [],
  });

  // Tamper candidate bytes on disk after evidence pack creation.
  const tampered = Buffer.from(bytes);
  tampered[0] ^= 0xff;
  writeFileSync(candidatePath, Buffer.concat([tampered, Buffer.from([0x00])]));
  const tamperedVerify = verifyEvidencePack(packDir);
  assert.equal(tamperedVerify.ok, false);
  assert.equal(tamperedVerify.reason, 'verification-failed');
  assert.ok(
    tamperedVerify.errors.some((error) => error.startsWith('Candidate file SHA-256 does not match evidence pack:')),
  );
  assert.ok(
    tamperedVerify.errors.some((error) => error.startsWith('Candidate file size does not match evidence pack:')),
  );

  // Digest-only mode without candidatePath stays supported.
  const digestOnlyDir = join(scratch(t, 'qa-ev-digest-only-'), 'pack');
  const digestOnly = writeEvidencePack({
    outputDir: digestOnlyDir,
    verdict: 'BLOCKED',
    candidateSha256: actualSha,
    summary: 'digest only',
  });
  assert.equal(digestOnly.candidateSizeBytes, null);
  assert.equal(verifyEvidencePack(digestOnlyDir).ok, true);
});

test('verify-windows-candidate-upgrade.ps1 allows legacy unsigned transition only when no .sig is present or required, and enforces verification otherwise', (t) => {
  const repoRoot = resolve(import.meta.dirname, '../..');
  const scriptPath = join(repoRoot, 'qa/verify-windows-candidate-upgrade.ps1');
  const scriptText = readFileSync(scriptPath, 'utf8');

  // Cross-platform static contract checks
  assert.match(scriptText, /\[switch\]\$RequireSignature/);
  assert.match(scriptText, /AGENTEAM_REQUIRE_CANDIDATE_SIGNATURE/);
  assert.match(scriptText, /function Resolve-CandidateSignatureAction/);
  assert.match(scriptText, /Write-Warning\s+"Candidate signature file not found/);
  assert.match(scriptText, /Assert-Signature \$candidate\.FullName \$candidateSignature 'candidate'/);

  if (process.platform !== 'win32') return;

  const dir = scratch(t, 'qa-upgrade-sig-');
  const candidatePath = join(dir, 'AgenTeam_0.8.15_x64-setup.exe');
  writeFileSync(candidatePath, 'fake-installer-bytes', 'utf8');
  const explicitMissingSig = join(dir, 'explicit-missing.sig');

  // Real PowerShell AST syntax check + behavioral verification of Resolve-CandidateSignatureAction & Assert-Signature
  const psDriver = [
    "$ErrorActionPreference = 'Stop'",
    `$scriptPath = '${scriptPath.replace(/'/g, "''")}'`,
    '$tokens = $null; $parseErrors = $null',
    '$ast = [System.Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref]$tokens, [ref]$parseErrors)',
    'if ($parseErrors.Count -gt 0) { throw ("PowerShell parse errors: " + ($parseErrors -join "; ")) }',
    '$fnAst = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and ($n.Name -eq "Resolve-CandidateSignatureAction" -or $n.Name -eq "Assert-Signature") }, $true)',
    'if ($fnAst.Count -ne 2) { throw "Expected 2 helper functions in upgrade script" }',
    'foreach ($fn in $fnAst) { Invoke-Expression $fn.Extent.Text }',
    `$cand = '${candidatePath.replace(/'/g, "''")}'`,
    `$explicitMissing = '${explicitMissingSig.replace(/'/g, "''")}'`,
    `$signatureDir = '${join(dir, 'sigs').replace(/'/g, "''")}'`,
    'New-Item -ItemType Directory -Path $signatureDir -Force | Out-Null',
    `$tauriConf = Get-Content -Raw -LiteralPath '${join(repoRoot, 'src-tauri/tauri.conf.json').replace(/'/g, "''")}' | ConvertFrom-Json`,
    '$updaterPubkey = $tauriConf.plugins.updater.pubkey',
    // Case 1: Legacy release.yml transition (no .sig, no -RequireSignature, no env, no explicit path) -> SkipLegacy
    '$r1 = Resolve-CandidateSignatureAction -CandidatePath $cand -ExplicitSignaturePath "" -RequireSignatureFlag $false -RequireSignatureEnv ""',
    'if ($r1.Action -ne "SkipLegacy") { throw "Case 1 expected SkipLegacy, got $($r1.Action)" }',
    // Case 2: -RequireSignature without .sig -> throw Candidate signature file not found
    '$threw2 = $false; try { Resolve-CandidateSignatureAction -CandidatePath $cand -ExplicitSignaturePath "" -RequireSignatureFlag $true -RequireSignatureEnv "" | Out-Null } catch { if ($_.Exception.Message -match "Candidate signature file not found") { $threw2 = $true } else { throw } }',
    'if (-not $threw2) { throw "Case 2 expected throw for -RequireSignature" }',
    // Case 3: AGENTEAM_REQUIRE_CANDIDATE_SIGNATURE=1 without .sig -> throw
    '$threw3 = $false; try { Resolve-CandidateSignatureAction -CandidatePath $cand -ExplicitSignaturePath "" -RequireSignatureFlag $false -RequireSignatureEnv "1" | Out-Null } catch { if ($_.Exception.Message -match "Candidate signature file not found") { $threw3 = $true } else { throw } }',
    'if (-not $threw3) { throw "Case 3 expected throw for AGENTEAM_REQUIRE_CANDIDATE_SIGNATURE=1" }',
    // Case 4: Explicit -CandidateSignaturePath missing -> throw
    '$threw4 = $false; try { Resolve-CandidateSignatureAction -CandidatePath $cand -ExplicitSignaturePath $explicitMissing -RequireSignatureFlag $false -RequireSignatureEnv "" | Out-Null } catch { if ($_.Exception.Message -match "Candidate signature file not found") { $threw4 = $true } else { throw } }',
    'if (-not $threw4) { throw "Case 4 expected throw for missing explicit -CandidateSignaturePath" }',
    // Case 5a: Adjacent .sig exists but is empty -> Verify -> Assert-Signature throws
    '[System.IO.File]::WriteAllText("$cand.sig", "   ", [System.Text.UTF8Encoding]::new($false))',
    '$r5a = Resolve-CandidateSignatureAction -CandidatePath $cand -ExplicitSignaturePath "" -RequireSignatureFlag $false -RequireSignatureEnv ""',
    'if ($r5a.Action -ne "Verify") { throw "Case 5a expected Verify when adjacent .sig exists" }',
    '$threw5a = $false; try { Assert-Signature $cand (Get-Content -Raw -LiteralPath $r5a.Path) "candidate" } catch { if ($_.Exception.Message -match "signature is missing") { $threw5a = $true } else { throw } }',
    'if (-not $threw5a) { throw "Case 5a expected throw for empty adjacent .sig" }',
    // Case 5b: Adjacent .sig exists but is corrupted -> Verify -> Assert-Signature throws
    '[System.IO.File]::WriteAllText("$cand.sig", "corrupted-invalid-minisign-payload", [System.Text.UTF8Encoding]::new($false))',
    '$r5b = Resolve-CandidateSignatureAction -CandidatePath $cand -ExplicitSignaturePath "" -RequireSignatureFlag $false -RequireSignatureEnv ""',
    'if ($r5b.Action -ne "Verify") { throw "Case 5b expected Verify when adjacent .sig exists" }',
    '$threw5b = $false; try { Assert-Signature $cand (Get-Content -Raw -LiteralPath $r5b.Path) "candidate" } catch { if ($_.Exception.Message -match "signature verification failed") { $threw5b = $true } else { throw } }',
    'if (-not $threw5b) { throw "Case 5b expected throw for corrupted adjacent .sig" }',
    'Write-Output "ALL_PS_SIG_CASES_PASSED"',
  ].join('\n');

  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psDriver],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  assert.match(out, /ALL_PS_SIG_CASES_PASSED/);
});
