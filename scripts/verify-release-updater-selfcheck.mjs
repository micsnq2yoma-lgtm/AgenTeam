#!/usr/bin/env node
/**
 * Release in-app updater preparation self-check gate.
 *
 * Launches the freshly built & installed Release `AgenTeam.exe` inside a
 * disposable `--qa-sandbox` with `--agenteam-updater-selfcheck` against an
 * ephemeral loopback HTTP manifest server signed with a disposable per-run
 * Ed25519 keypair (never touching production signing keys, user profiles, or
 * external networks).
 *
 * The Release binary runs the real production `updater::coordinator` flow:
 *   1. `check_for_update` -> downloads loopback payload & verifies Minisign signature
 *   2. `prepare_install` -> reloads verified cache, re-checks manifest, and calls
 *      `build_plugin_update_from_manifest` (`tauri_plugin_updater::Update`
 *      construction in Release mode, catching Release-only bugs such as
 *      `Error::InsecureTransportProtocol`)
 *   3. Stops strictly before installer execution (zero host side effects).
 */
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_EXPECTED_VERSION = '99.99.99';
const DEFAULT_TARGET = 'windows-x86_64';
const DEFAULT_TIMEOUT_MS = 45_000;

export function buildSelfCheckManifest({ version, target, payloadUrl, signature }) {
  return {
    version,
    notes: 'Automated Release updater preparation self-check (loopback only)',
    pub_date: '2026-12-16T00:00:00Z',
    platforms: {
      [target]: {
        url: payloadUrl,
        signature,
      },
    },
  };
}

export function buildSelfCheckArgs({
  sandboxDir,
  manifestUrl,
  pubkey,
  expectedVersion,
  resultFile,
}) {
  return [
    '--qa-sandbox',
    sandboxDir,
    '--agenteam-updater-selfcheck',
    '--manifest-url',
    manifestUrl,
    '--pubkey',
    pubkey,
    '--expected-version',
    expectedVersion,
    '--result-file',
    resultFile,
  ];
}

export function validateSelfCheckReport(report, expected) {
  if (!report || typeof report !== 'object') {
    throw new Error('Updater self-check did not produce a valid JSON report');
  }
  if (report.ok !== true) {
    throw new Error(
      `Release updater self-check failed: ${report.error || 'unknown error'}`,
    );
  }
  if (expected.requireReleaseBuild !== false && report.releaseBuild !== true) {
    throw new Error(
      'Release updater self-check ran against a non-Release (debug_assertions) binary',
    );
  }
  if (report.pluginUpdateConstructed !== true) {
    throw new Error(
      'Release updater self-check did not construct tauri_plugin_updater::Update',
    );
  }
  if (report.signatureVerified !== true) {
    throw new Error(
      'Release updater self-check did not verify the update payload signature',
    );
  }
  if (report.preparedVersion !== expected.expectedVersion) {
    throw new Error(
      `Release updater self-check version mismatch: expected ${expected.expectedVersion}, got ${report.preparedVersion}`,
    );
  }
  if (report.preparedBytes !== expected.expectedBytes) {
    throw new Error(
      `Release updater self-check payload size mismatch: expected ${expected.expectedBytes}, got ${report.preparedBytes}`,
    );
  }
  if (expected.manifestRequests < 2) {
    throw new Error(
      `Expected at least 2 loopback manifest fetches (check + prepare_install), saw ${expected.manifestRequests}`,
    );
  }
  if (expected.payloadRequests < 1) {
    throw new Error(
      `Expected at least 1 loopback payload fetch, saw ${expected.payloadRequests}`,
    );
  }
}

export function generateEphemeralSignedPayload({ scratchDir, expectedVersion, tauriCliPath }) {
  const keyDir = join(scratchDir, 'keys');
  mkdirSync(keyDir, { recursive: true });
  const keyPath = join(keyDir, 'selfcheck.key');
  const payloadFilename = `AgenTeam_${expectedVersion}_x64-setup.exe`;
  const payloadPath = join(scratchDir, payloadFilename);
  const payloadBytes = Buffer.alloc(4096, 0x5a);
  Buffer.from(`AGENTEAM-UPDATER-SELFCHECK-${expectedVersion}\n`).copy(payloadBytes);
  writeFileSync(payloadPath, payloadBytes);

  const runSigner = (...args) =>
    execFileSync(process.execPath, [tauriCliPath, 'signer', ...args], {
      stdio: 'pipe',
    });

  runSigner('generate', '--ci', '--password', 'selfcheck', '--write-keys', keyPath);
  runSigner('sign', '--password', 'selfcheck', '--private-key-path', keyPath, payloadPath);

  const pubkey = readFileSync(`${keyPath}.pub`, 'utf8').trim();
  const signature = readFileSync(`${payloadPath}.sig`, 'utf8').trim();
  return { payloadFilename, payloadBytes, pubkey, signature };
}

function spawnWithTimeout(executable, args, options) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(executable, args, {
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, options.timeoutMs);

    child.once('error', (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal, timedOut, stdout, stderr });
    });
  });
}

export async function runReleaseUpdaterSelfCheck({
  executablePath,
  expectedVersion = DEFAULT_EXPECTED_VERSION,
  target = DEFAULT_TARGET,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  requireReleaseBuild = true,
  tauriCliPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../node_modules/@tauri-apps/cli/tauri.js',
  ),
  spawnCommand = null,
}) {
  if (!executablePath || !existsSync(executablePath)) {
    throw new Error(`Release executable not found: ${executablePath}`);
  }
  const scratchDir = mkdtempSync(join(tmpdir(), 'agenteam-updater-selfcheck-'));
  const sandboxDir = join(scratchDir, 'sandbox');
  const resultFile = join(scratchDir, 'result.json');
  mkdirSync(sandboxDir, { recursive: true });

  let server = null;
  try {
    const { payloadFilename, payloadBytes, pubkey, signature } =
      generateEphemeralSignedPayload({
        scratchDir,
        expectedVersion,
        tauriCliPath,
      });

    let manifestRequests = 0;
    let payloadRequests = 0;
    let manifestJson = '';

    server = createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/latest.json') {
        manifestRequests += 1;
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(manifestJson),
        });
        res.end(manifestJson);
        return;
      }
      if (reqUrl.pathname === `/${payloadFilename}`) {
        payloadRequests += 1;
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': payloadBytes.length,
        });
        res.end(payloadBytes);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    const manifestUrl = `http://127.0.0.1:${port}/latest.json`;
    const payloadUrl = `http://127.0.0.1:${port}/${payloadFilename}`;
    manifestJson = `${JSON.stringify(
      buildSelfCheckManifest({
        version: expectedVersion,
        target,
        payloadUrl,
        signature,
      }),
      null,
      2,
    )}\n`;

    const args = buildSelfCheckArgs({
      sandboxDir,
      manifestUrl,
      pubkey,
      expectedVersion,
      resultFile,
    });
    const env = {
      ...process.env,
      AGENTEAM_QA_ALLOW_REAL_UPDATES: '1',
    };

    const runResult = spawnCommand
      ? await spawnCommand(executablePath, args, { env, timeoutMs })
      : await spawnWithTimeout(executablePath, args, { env, timeoutMs });

    if (runResult.timedOut) {
      throw new Error(
        `Release updater self-check timed out after ${timeoutMs}ms`,
      );
    }

    let report = null;
    if (existsSync(resultFile)) {
      report = JSON.parse(readFileSync(resultFile, 'utf8'));
    }

    if (runResult.code !== 0) {
      const detail = report?.error || runResult.stderr.trim() || runResult.stdout.trim() || 'no diagnostic output';
      throw new Error(
        `Release updater self-check exited with code ${runResult.code}: ${detail}`,
      );
    }

    validateSelfCheckReport(report, {
      expectedVersion,
      expectedBytes: payloadBytes.length,
      manifestRequests,
      payloadRequests,
      requireReleaseBuild,
    });

    return {
      report,
      manifestRequests,
      payloadRequests,
    };
  } finally {
    if (server) {
      server.closeAllConnections?.();
      server.close();
    }
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const parsed = {
    executablePath: '',
    expectedVersion: DEFAULT_EXPECTED_VERSION,
    target: DEFAULT_TARGET,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--exe' && argv[i + 1]) {
      parsed.executablePath = argv[++i];
    } else if (arg === '--expected-version' && argv[i + 1]) {
      parsed.expectedVersion = argv[++i];
    } else if (arg === '--target' && argv[i + 1]) {
      parsed.target = argv[++i];
    } else if (arg === '--timeout-ms' && argv[i + 1]) {
      parsed.timeoutMs = Number(argv[++i]);
    }
  }
  return parsed;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cli = parseCliArgs(process.argv.slice(2));
  if (!cli.executablePath) {
    console.error('Usage: node scripts/verify-release-updater-selfcheck.mjs --exe <path-to-AgenTeam.exe>');
    process.exit(2);
  }
  runReleaseUpdaterSelfCheck(cli)
    .then(({ report, manifestRequests, payloadRequests }) => {
      console.log(
        `[release-updater-gate] PASS: Release ${report.runningVersion} (${report.target}) ` +
          `verified signature & constructed tauri_plugin_updater::Update for v${report.preparedVersion} ` +
          `(${report.preparedBytes} bytes; manifestFetches=${manifestRequests}, payloadFetches=${payloadRequests})`,
      );
    })
    .catch((error) => {
      console.error(`[release-updater-gate] FAIL: ${error.message}`);
      process.exit(1);
    });
}
