import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;
const win = process.platform === 'win32';
const repo = realpathSync.native(resolve(fileURLToPath(new URL('../../', import.meta.url))));
const executable = realpathSync.native(process.execPath);
const bin = dirname(executable);
const children = ['home', 'tmp', 'data', 'config', 'cache'];
let exitCode = 1;
let stage = 'host';
function requireGate(valid) {
  if (!valid) throw new Error('precondition');
}

function directory(path) {
  requireGate(isAbsolute(path) && lstatSync(path).isDirectory() && realpathSync.native(path) === path);
}

function checkCheckout() {
  requireGate(realpathSync.native(process.cwd()) === repo);
  requireGate(!readdirSync(repo).some(name => /^\.env(?:\.|$)/i.test(name) && name !== '.env.example'));
  for (const file of ['tsconfig.json', 'vitest.config.ts', 'node_modules/vitest/vitest.mjs',
    'node_modules/tsx/package.json', 'scripts/ci/run-inbox-platform.mjs']) {
    const path = join(repo, file);
    requireGate(lstatSync(path).isFile() && realpathSync.native(path) === path);
  }
}

// This file is the only preload in the clean environment. Check the actual
// volume in each fork before Vitest or tsx runs any test or store code.
function preflight() {
  stage = 'root';
  const root = env.INBOX_CI_ROOT;
  directory(root);
  requireGate(dirname(root) === env.INBOX_CI_PARENT && env.NODE_OPTIONS === '--import=' + import.meta.url);
  requireGate(/^at04-[a-zA-Z0-9]+$/.test(basename(root)));
  for (const name of children) directory(join(root, name));
  const marker = join(root, 'owner');
  requireGate(lstatSync(marker).isFile() && readFileSync(marker, 'utf8') === root);
  const tmp = join(root, 'tmp');
  const child = env.INBOX_CHILD_ROOT;
  if (child) {
    directory(child);
    requireGate(dirname(child) === tmp && basename(child).startsWith('result-mode-'));
    for (const name of ['home', 'data']) {
      const path = join(child, name);
      if (lstatSync(path, { throwIfNoEntry: false })) directory(path);
    }
    const token = join(child, 'marker');
    requireGate(lstatSync(token).isFile() && readFileSync(token, 'utf8') === 'synthetic-04');
  }
  const active = child || root;
  requireGate(env.TSX_TSCONFIG_PATH === join(repo, 'tsconfig.json') && env.TSX_DISABLE_CACHE === '1');
  requireGate(env.HOME === join(active, 'home') && env.USERPROFILE === env.HOME &&
    env.AGENTEAM_DATA_DIR === join(active, 'data') && env.AGENTEAM_QA_SANDBOX === '1' &&
    !env.AGENTEAM_HOME && !env.AGENTEAM_CONFIG_DIR &&
    [env.TEMP, env.TMP, env.TMPDIR].every(value => value === tmp));
  checkCheckout();
  stage = 'link-capability';
  const probe = mkdtempSync(join(tmp, 'probe-'));
  directory(probe);
  const original = join(probe, 'file');
  const hard = join(probe, 'hard');
  const sym = join(probe, 'sym');
  writeFileSync(original, randomUUID(), { flag: 'wx', mode: 0o600 });
  linkSync(original, hard);
  symlinkSync(original, sym, 'file');
  const initial = lstatSync(original, { bigint: true });
  requireGate(initial.isFile() && initial.nlink === 2n && initial.ino !== 0n &&
    lstatSync(hard).isFile() && lstatSync(sym).isSymbolicLink() && realpathSync.native(sym) === original);
  for (const name of [hard, sym]) {
    const value = statSync(name, { bigint: true });
    requireGate(value.dev === initial.dev && value.ino === initial.ino && value.nlink === 2n);
  }
  env.INBOX_GUARD_PID = String(process.pid);
  console.error('Inbox preflight passed', child ? 'publisher/recovery' : 'vitest', 'hardlink=2 symlink=verified');
}

function launch() {
  requireGate(env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted' &&
    (win || process.platform === 'darwin') && !env.NODE_OPTIONS && !env.NODE_PATH);
  checkCheckout();
  requireGate(isAbsolute(env.RUNNER_TEMP));
  const parent = realpathSync.native(env.RUNNER_TEMP);
  directory(parent);
  const root = mkdtempSync(join(parent, 'at04-'));
  directory(root);
  requireGate(dirname(root) === parent);
  for (const name of children) mkdirSync(join(root, name), { mode: 0o700 });
  writeFileSync(join(root, 'owner'), root, { flag: 'wx', mode: 0o600 });
  const home = join(root, 'home');
  const tmp = join(root, 'tmp');
  const config = join(root, 'config');
  const cache = join(root, 'cache');
  const guard = '--import=' + import.meta.url;
  const clean = {
    PATH: win ? [bin, join(env.SystemRoot, 'System32')].join(delimiter) : bin,
    ...(win ? { SystemRoot: env.SystemRoot } : {}),
    HOME: home, USERPROFILE: home, TMP: tmp, TEMP: tmp, TMPDIR: tmp,
    APPDATA: config, LOCALAPPDATA: cache, XDG_CONFIG_HOME: config, XDG_CACHE_HOME: cache,
    AGENTEAM_QA_SANDBOX: '1', AGENTEAM_DATA_DIR: join(root, 'data'),
    TSX_TSCONFIG_PATH: join(repo, 'tsconfig.json'), TSX_DISABLE_CACHE: '1',
    INBOX_CI_PARENT: parent, INBOX_CI_ROOT: root, NODE_OPTIONS: guard, INBOX_GUARD_OPTION: guard, CI: 'true',
  };
  stage = 'toolchain';
  const npm = JSON.parse(readFileSync(join(bin, win ? '.' : '../lib', 'node_modules/npm/package.json'), 'utf8')).version;
  const [major, minor] = process.versions.node.split('.').map(Number);
  const [npmMajor, npmMinor] = npm.split('.').map(Number);
  requireGate(major === 24 && minor >= 14 && (npmMajor > 11 || npmMajor === 11 && npmMinor >= 15));
  console.log(JSON.stringify({ run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, job: env.GITHUB_JOB,
    sha: env.GITHUB_SHA, head: env.INBOX_PR_HEAD, image: env.ImageOS, arch: process.arch,
    platform: process.platform, node: process.version, npm, uv: process.versions.uv }));
  const counts = new Map([['reply-body', 12], ['result-mode', 13]].map(([name, count]) =>
    [join(repo, 'src/server/inbox', name + '.unit.test.ts'), count]));
  const report = join(root, 'report.json');
  stage = 'vitest';
  const run = spawnSync(executable, [join(repo, 'node_modules/vitest/vitest.mjs'), 'run',
    '--config', 'vitest.config.ts', '--project', 'unit', '--no-file-parallelism', '--bail=1',
    '--reporter=json', '--outputFile', report, ...counts.keys()], { cwd: repo, env: clean, stdio: 'inherit' });
  if (run.error) throw run.error;
  if (run.status !== 0) exitCode = run.status ?? 1;
  stage = 'case-report';
  const data = JSON.parse(readFileSync(report, 'utf8'));
  let passed = data.success && data.testResults.length === 2 && data.numPassedTests === 25;
  for (const suite of data.testResults) {
    const path = resolve(suite.name);
    requireGate(counts.has(path));
    passed &&= suite.assertionResults.length === counts.get(path);
    counts.delete(path);
    for (const item of suite.assertionResults) {
      const code = item.failureMessages?.join(' ').match(/\b(?:EACCES|EPERM|ENOENT|EEXIST|EXDEV|ETIMEDOUT|ENOTSUP)\b/)?.[0];
      console.log(basename(path), item.fullName, item.status, code ?? '');
      passed &&= item.status === 'passed';
    }
  }
  requireGate(run.status === 0 && passed && !counts.size);
}

try {
  if (import.meta.main) launch();
  else preflight();
} catch (error) {
  console.error('Inbox platform guard failed', stage, error.code ?? 'PRECONDITION');
  process.exit(exitCode);
}
