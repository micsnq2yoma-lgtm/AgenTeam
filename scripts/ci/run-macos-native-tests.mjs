import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const MACOS_NATIVE_SUITES = Object.freeze([
  'cliproxy::',
  'browser_identity_store::',
  'grok_auth::',
  'updater::',
]);

export const MIN_TOTAL_MACOS_NATIVE_TESTS = 148;
export const DYLD_SWIFT_PATH = '/usr/lib/swift';

/**
 * Parse `cargo test --lib --no-run --message-format=json` stdout and extract
 * the single `app_lib` unit-test binary path. Throws if count !== 1.
 */
export function extractUniqueAppLibTestBinary(stdoutText) {
  const binaries = new Set();
  for (const rawLine of String(stdoutText ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      msg?.reason === 'compiler-artifact' &&
      msg?.target?.name === 'app_lib' &&
      msg?.profile?.test === true &&
      typeof msg?.executable === 'string' &&
      msg.executable.length > 0
    ) {
      binaries.add(msg.executable);
    }
  }
  const list = [...binaries];
  if (list.length !== 1) {
    throw new Error(
      `Expected exactly 1 app_lib test executable from cargo JSON output, found ${list.length}: ${JSON.stringify(list)}`,
    );
  }
  return list[0];
}

/**
 * Parse libtest summary line:
 * `test result: ok. 42 passed; 0 failed; 1 ignored; 0 measured; 2000 filtered out`
 */
export function parseRustTestSummary(outputText) {
  const match = String(outputText ?? '').match(
    /test result:\s*(\w+)\.\s*(\d+)\s+passed;\s*(\d+)\s+failed;\s*(\d+)\s+ignored;/,
  );
  if (!match) {
    throw new Error('Could not find libtest summary line in test output');
  }
  return {
    outcome: match[1],
    passed: Number(match[2]),
    failed: Number(match[3]),
    ignored: Number(match[4]),
  };
}

/**
 * Count enumerated tests from `<test_bin> <suite> --list`.
 */
export function parseListedTestCount(listOutputText) {
  let count = 0;
  for (const line of String(listOutputText ?? '').split(/\r?\n/)) {
    if (line.trimEnd().endsWith(': test')) {
      count += 1;
    }
  }
  return count;
}

/**
 * Extract cargo fingerprint dirty-reason diagnostics from stderr when
 * `CARGO_LOG=cargo::core::compiler::fingerprint=info` is enabled.
 */
export function extractFingerprintLines(stderrText, maxLines = 40) {
  const lines = [];
  for (const rawLine of String(stderrText ?? '').split(/\r?\n/)) {
    if (rawLine.includes('fingerprint') || rawLine.includes('dirty:')) {
      lines.push(rawLine.trim());
      if (lines.length >= maxLines) break;
    }
  }
  return lines;
}

function defaultSpawn(command, args, options) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
}

/**
 * Compile `app_lib` test binary ONCE, then run all 4 macOS native suites as
 * independent sequential child processes with conservation assertions.
 */
export function runMacosNativeSuites({
  cwd = process.cwd(),
  env = process.env,
  suites = MACOS_NATIVE_SUITES,
  minTotalPassed = MIN_TOTAL_MACOS_NATIVE_TESTS,
  spawnImpl = defaultSpawn,
  summaryFile = '',
} = {}) {
  const buildEnv = {
    ...env,
    CARGO_LOG: env.CARGO_LOG || 'cargo::core::compiler::fingerprint=info',
  };

  const buildStart = Date.now();
  const buildRes = spawnImpl(
    'cargo',
    [
      'test',
      '--manifest-path',
      'src-tauri/Cargo.toml',
      '--locked',
      '--lib',
      '--no-run',
      '--message-format=json',
    ],
    { cwd, env: buildEnv },
  );
  const compileMs = Date.now() - buildStart;
  if (buildRes.stderr) {
    process.stderr.write(buildRes.stderr);
  }
  if (buildRes.status !== 0) {
    throw new Error(`cargo test --no-run failed with exit code ${buildRes.status}`);
  }

  const fingerprintLines = extractFingerprintLines(buildRes.stderr);
  const binaryPath = extractUniqueAppLibTestBinary(buildRes.stdout);

  const runEnv = {
    ...env,
    DYLD_FALLBACK_LIBRARY_PATH: DYLD_SWIFT_PATH,
  };

  const suiteResults = [];
  let totalPassed = 0;
  let totalIgnored = 0;

  for (const suite of suites) {
    const listRes = spawnImpl(binaryPath, [suite, '--list'], { cwd, env: runEnv });
    if (listRes.status !== 0) {
      throw new Error(`Listing tests for ${suite} failed with exit code ${listRes.status}`);
    }
    const listedCount = parseListedTestCount(listRes.stdout);
    if (listedCount <= 0) {
      throw new Error(`Suite ${suite} enumerated 0 tests (refusing silent empty pass)`);
    }

    const start = Date.now();
    const runRes = spawnImpl(binaryPath, [suite, '--color', 'never'], { cwd, env: runEnv });
    const durationMs = Date.now() - start;
    if (runRes.stdout) process.stdout.write(runRes.stdout);
    if (runRes.stderr) process.stderr.write(runRes.stderr);
    if (runRes.status !== 0) {
      throw new Error(`Suite ${suite} failed with exit code ${runRes.status}`);
    }

    const summary = parseRustTestSummary(runRes.stdout);
    if (summary.outcome !== 'ok' || summary.failed !== 0) {
      throw new Error(`Suite ${suite} did not report clean ok summary: ${JSON.stringify(summary)}`);
    }
    if (summary.passed <= 0) {
      throw new Error(`Suite ${suite} passed 0 tests (refusing silent empty pass)`);
    }
    if (summary.passed + summary.ignored !== listedCount) {
      throw new Error(
        `Suite ${suite} test count conservation failed: listed=${listedCount}, passed=${summary.passed}, ignored=${summary.ignored}`,
      );
    }

    totalPassed += summary.passed;
    totalIgnored += summary.ignored;
    suiteResults.push({
      suite,
      listedCount,
      passed: summary.passed,
      ignored: summary.ignored,
      durationMs,
    });
  }

  if (totalPassed < minTotalPassed) {
    throw new Error(
      `macOS native suite total passed (${totalPassed}) fell below conservation floor (${minTotalPassed})`,
    );
  }

  const report = {
    binaryPath,
    compileMs,
    totalPassed,
    totalIgnored,
    suites: suiteResults,
    fingerprintDiagnosticsCount: fingerprintLines.length,
    fingerprintDiagnosticsSample: fingerprintLines.slice(0, 15),
  };

  if (summaryFile) {
    const rows = suiteResults
      .map(
        (s) =>
          `| \`${s.suite}\` | ${s.listedCount} | ${s.passed} | ${s.ignored} | ${(s.durationMs / 1000).toFixed(2)}s |`,
      )
      .join('\n');
    const fpBlock =
      fingerprintLines.length > 0
        ? `\n<details><summary>Cargo fingerprint diagnostics (${fingerprintLines.length} lines)</summary>\n\n\`\`\`text\n${fingerprintLines.slice(0, 20).join('\n')}\n\`\`\`\n</details>\n`
        : '';
    const md = [
      '### macOS Native Suites (Single-Compile Execution)',
      '',
      `- **Single compile duration**: \`${(compileMs / 1000).toFixed(2)}s\``,
      `- **Total passed**: \`${totalPassed}\` (floor: \`${minTotalPassed}\`), ignored: \`${totalIgnored}\``,
      '',
      '| Suite | Listed | Passed | Ignored | Duration |',
      '| --- | ---: | ---: | ---: | ---: |',
      rows,
      fpBlock,
      '',
    ].join('\n');
    appendFileSync(summaryFile, md, 'utf8');
  }

  return report;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  try {
    const report = runMacosNativeSuites({
      summaryFile: process.env.GITHUB_STEP_SUMMARY || '',
    });
    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    console.error(`[run-macos-native-tests] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
