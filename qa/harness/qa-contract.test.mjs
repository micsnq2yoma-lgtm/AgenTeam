import assert from 'node:assert/strict';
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
import { join } from 'node:path';
import test from 'node:test';
import { launchQaCandidate } from './cdp-launcher.mjs';
import {
  hashFileStreaming,
  verifyEvidencePack,
  writeEvidencePack,
} from './evidence-pack.mjs';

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
    waitForCdpImpl: async () => ({ Browser: 'WebView2-Mock' }),
    connectOverCdpImpl: async () => fakeBrowser,
    env: {
      AGENTEAM_CONFIG_DIR: join(fakeHome, 'extra-config'),
      AGENTEAM_HOME: join(fakeHome, 'extra-home'),
    },
  });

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
