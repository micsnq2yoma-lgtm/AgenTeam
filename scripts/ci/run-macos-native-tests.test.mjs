import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DYLD_SWIFT_PATH,
  MACOS_NATIVE_SUITES,
  extractUniqueAppLibTestBinary,
  parseListedTestCount,
  parseRustTestSummary,
  runMacosNativeSuites,
} from './run-macos-native-tests.mjs';

test('extractUniqueAppLibTestBinary extracts the single app_lib test executable and rejects 0 or >1 binaries', () => {
  const okJsonl = [
    JSON.stringify({ reason: 'compiler-artifact', target: { name: 'serde' }, profile: { test: false }, executable: null }),
    JSON.stringify({ reason: 'compiler-artifact', target: { name: 'app_lib' }, profile: { test: false }, executable: '/tmp/not-test' }),
    JSON.stringify({ reason: 'compiler-artifact', target: { name: 'app_lib' }, profile: { test: true }, executable: '/tmp/target/debug/deps/app_lib-abc123' }),
  ].join('\n');
  assert.equal(extractUniqueAppLibTestBinary(okJsonl), '/tmp/target/debug/deps/app_lib-abc123');

  assert.throws(() => extractUniqueAppLibTestBinary(''), /found 0/);

  const dupJsonl = [
    JSON.stringify({ reason: 'compiler-artifact', target: { name: 'app_lib' }, profile: { test: true }, executable: '/tmp/app_lib-1' }),
    JSON.stringify({ reason: 'compiler-artifact', target: { name: 'app_lib' }, profile: { test: true }, executable: '/tmp/app_lib-2' }),
  ].join('\n');
  assert.throws(() => extractUniqueAppLibTestBinary(dupJsonl), /found 2/);
});

test('runMacosNativeSuites compiles once, runs 4 independent sequential suites with DYLD_FALLBACK_LIBRARY_PATH, and enforces 148 conservation floor', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'macos-suites-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const summaryFile = join(dir, 'summary.md');

  const counts = {
    'cliproxy::': 50,
    'browser_identity_store::': 30,
    'grok_auth::': 35,
    'updater::': 35,
  };
  const calls = [];
  const spawnImpl = (cmd, args, opts) => {
    calls.push({ cmd, args, env: opts.env });
    if (cmd === 'cargo') {
      assert.equal(opts.env.CARGO_LOG, 'cargo::core::compiler::fingerprint=info');
      return {
        status: 0,
        stdout: JSON.stringify({
          reason: 'compiler-artifact',
          target: { name: 'app_lib' },
          profile: { test: true },
          executable: '/tmp/app_lib-deadbeef',
        }),
        stderr: 'INFO cargo::core::compiler::fingerprint: dirty: the file `src/lib.rs` has changed\n',
      };
    }
    assert.equal(cmd, '/tmp/app_lib-deadbeef');
    assert.equal(opts.env.DYLD_FALLBACK_LIBRARY_PATH, DYLD_SWIFT_PATH);
    const suite = args[0];
    const n = counts[suite];
    if (args[1] === '--list') {
      const lines = Array.from({ length: n }, (_, i) => `${suite}case_${i}: test`).join('\n');
      return { status: 0, stdout: `${lines}\n`, stderr: '' };
    }
    return {
      status: 0,
      stdout: `test result: ok. ${n} passed; 0 failed; 0 ignored; 0 measured; 900 filtered out\n`,
      stderr: '',
    };
  };

  const report = runMacosNativeSuites({
    spawnImpl,
    summaryFile,
  });

  assert.equal(calls.filter((c) => c.cmd === 'cargo').length, 1);
  assert.equal(calls.filter((c) => c.cmd === '/tmp/app_lib-deadbeef').length, MACOS_NATIVE_SUITES.length * 2);
  assert.equal(report.totalPassed, 150);
  assert.equal(report.fingerprintDiagnosticsCount, 1);

  const md = readFileSync(summaryFile, 'utf8');
  assert.match(md, /Single-Compile Execution/);
  assert.match(md, /Total passed.*150/);
  assert.match(md, /fingerprint/);
});

test('runMacosNativeSuites rejects silent 0-test pass and total below conservation floor', () => {
  assert.equal(parseListedTestCount('a::b: test\nc::d: test\n2 tests, 0 benchmarks\n'), 2);
  assert.deepEqual(
    parseRustTestSummary('test result: ok. 12 passed; 0 failed; 1 ignored; 0 measured; 50 filtered out'),
    { outcome: 'ok', passed: 12, failed: 0, ignored: 1 },
  );

  // Below 148 floor must fail
  assert.throws(
    () =>
      runMacosNativeSuites({
        minTotalPassed: 148,
        spawnImpl: (cmd, args) => {
          if (cmd === 'cargo') {
            return {
              status: 0,
              stdout: JSON.stringify({
                reason: 'compiler-artifact',
                target: { name: 'app_lib' },
                profile: { test: true },
                executable: '/tmp/app_lib-1',
              }),
              stderr: '',
            };
          }
          if (args[1] === '--list') return { status: 0, stdout: `${args[0]}t1: test\n`, stderr: '' };
          return {
            status: 0,
            stdout: 'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n',
            stderr: '',
          };
        },
      }),
    /below conservation floor/,
  );
});
