import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

// Usage: node probe.mjs --repo <checkout> --output <scratch-directory>
// Replays against the explicitly staged/committed candidate; writes only to scratch.
// No ZIPs, user data, credentials, network or product state are used.
const args = process.argv.slice(2);
const config = {};
for (let i = 0; i < args.length; i += 2) {
  assert.ok(['--repo', '--output'].includes(args[i]) && args[i + 1] && !Object.hasOwn(config, args[i]), 'Expected --repo <checkout> --output <scratch-directory>');
  config[args[i]] = args[i + 1];
}
const ROOT = path.resolve(config['--repo'] || process.cwd());
const HERE = config['--output'] ? path.resolve(config['--output']) : fs.mkdtempSync(path.join(tmpdir(), 'cuse-relocation-l4-'));
fs.mkdirSync(HERE, { recursive: true });
const RUN = fs.mkdtempSync(path.join(HERE, 'run-'));
const git = (...args) => execFileSync('git', ['-C', ROOT, ...args]);
const blob = p => git('cat-file', 'blob', `:${p}`);
const digest = b => ({ size: b.length, sha256: createHash('sha256').update(b).digest('hex') });
const encode = j => Buffer.from(JSON.stringify(j, null, 2) + '\n');
const pSource = 'scripts/fixtures/cuse-v0.4.8/manifest.original.json';
const pSourceLock = 'scripts/fixtures/cuse-v0.4.8/cuse-release-lock.original.json';
const pCandidate = 'specs/handoff/upstream_cdn_migration/cuse/v0.4.8/manifest.json';
const pCandidateLock = 'specs/handoff/upstream_cdn_migration/cuse/v0.4.8/cuse-release-lock.candidate.json';
const reviewedPaths = [
  '.gitattributes', 'package.json', pSource, pSourceLock,
  'scripts/relocate-cuse-manifest.mjs', 'scripts/relocate-cuse-manifest.test.mjs',
  'specs/handoff/PARALLEL_KICKOFF.md', 'specs/handoff/README.md',
  'specs/handoff/upstream_cdn_migration.md', pCandidate, pCandidateLock,
  'specs/handoff/upstream_cdn_migration/delivery.md',
  'specs/tech_docs/build_resource_preparation.md', 'specs/tech_docs/cuse_bundle.md',
];
const protectedPaths = ['scripts/prepare-cuse-bundle.mjs', 'scripts/cuse-release-lock.json', 'src-tauri/upstream-resources.pub'];
const protectedBefore = protectedPaths.map(p => fs.readFileSync(path.join(ROOT, p)));
const stageListBefore = git('ls-files', '--stage').toString();
const sourceBytes = blob(pSource);
const sourceLockBytes = blob(pSourceLock);
const source = JSON.parse(sourceBytes);
const lock = JSON.parse(sourceLockBytes);
const target = 'https://download.agenteamhub.com/components/cuse/bundles';
const from = 'https://download.myagents.io/cuse/bundles';
const REVIEWED_BASE = '13f65266f6e619a0a934ffa08ddda075f2b0c7d4';
const reviewedBlobs = {
  'scripts/cuse-release-lock.json': 'd90c5bfa75f47fab5e2a761c7ccb7743ac428afb',
  'scripts/prepare-cuse-bundle.mjs': '141901ded810b95671cf4ffc203061fe6fc64cde',
  'src-tauri/upstream-resources.pub': '95a1d4d950c45aab94c8e322d9cc7a0b917b6abd',
};
const subject = await import(pathToFileURL(path.join(ROOT, 'scripts/relocate-cuse-manifest.mjs')));
const call = extra => subject.relocateCuseManifest({ manifestBytes: sourceBytes, sourceLockBytes, targetFeed: target, ...extra });
const report = { node: process.version, reviewedBase: REVIEWED_BASE, currentHead: git('rev-parse', 'HEAD').toString().trim(), hashes: {}, workDirectory: RUN };
for (const p of reviewedPaths) report.hashes[p] = digest(blob(p));
fs.writeFileSync(path.join(HERE, 'candidate-index-hashes.json'), encode(report));

test('index and core.autocrlf=true export preserve all four exact JSON byte sequences', () => {
  assert.equal(git('diff', '--name-only').toString().trim(), '', 'tracked working files must match the staged candidate');
  const out = path.join(RUN, 'index-export');
  fs.mkdirSync(out);
  git('-c', 'core.autocrlf=true', 'checkout-index', `--prefix=${out.replaceAll('\\', '/')}/`, '--', pSource, pSourceLock, pCandidate, pCandidateLock);
  for (const p of [pSource, pSourceLock, pCandidate, pCandidateLock]) {
    assert.deepEqual(fs.readFileSync(path.join(out, p)), blob(p));
    assert.deepEqual(fs.readFileSync(path.join(ROOT, p)), blob(p));
    assert.match(git('check-attr', '--cached', 'text', '--', p).toString(), /: text: unset/);
  }
  assert.deepEqual(digest(blob(pSource)), { size: 1191, sha256: '4ad1a28c33f31b5d7522b42f3593e582868733d3de49bd9f2a07d16fb17fd955' });
  assert.deepEqual(digest(blob(pCandidate)), { size: 1251, sha256: '3f288ef2aaae4a914b80cebbf0d548c5b95627ddd1184f4421fe5627d9ee522a' });
  for (const [mp, lp] of [[pSource, pSourceLock], [pCandidate, pCandidateLock]]) {
    const descriptor = JSON.parse(blob(lp)).manifest;
    assert.deepEqual(digest(blob(mp)), { size: descriptor.size, sha256: descriptor.sha256 });
  }
});

test('exactly four semantic leaf differences, all authorized URLs; ZIP identity immutable', () => {
  const changed = [];
  function compare(a, b, at = '') {
    if (a && typeof a === 'object') {
      assert.deepEqual(Object.keys(b).sort(), Object.keys(a).sort(), at);
      for (const key of Object.keys(a)) compare(a[key], b[key], `${at}/${key}`);
    } else if (a !== b) changed.push({ at, a, b });
  }
  compare(source, JSON.parse(blob(pCandidate)));
  assert.equal(changed.length, 4);
  assert.deepEqual(changed.map(c => c.at).sort(), [
    '/packages/mcp/macos-universal/url', '/packages/mcp/windows-x64/url',
    '/packages/skill/macos-universal/url', '/packages/skill/windows-x64/url',
  ]);
  for (const c of changed) {
    assert.equal(c.b, c.a.replace(from, target));
    assert.equal(new URL(c.b).pathname.split('/').at(-1), new URL(c.a).pathname.split('/').at(-1));
  }
  const relocated = call();
  assert.deepEqual(relocated.manifestBytes, blob(pCandidate));
  assert.deepEqual(relocated.candidateLockBytes, blob(pCandidateLock));
});

test('target URL canonicalization attacks rejected without staging', () => {
  for (const feed of [
    'http://download.agenteamhub.com/components/cuse/bundles',
    'https://public:dummy@download.agenteamhub.com/components/cuse/bundles',
    `${target}:443`, 'https://download.agenteamhub.com:443/components/cuse/bundles',
    `${target}/..`, `${target}/.`, `${target}/%2e%2e`, `${target}/%252f`,
    `${target}\\..\\other`, `${target}//other`, `${target}?x`, `${target}#x`,
    `${target}/`, `${target}\n`, `\t${target}`, `${target}\u0000`,
    'https://download.agenteamhub.com./components/cuse/bundles',
    'https://download.agenteamhub.com%2e.attacker.test/components/cuse/bundles',
    'https://download.agenteamhub.com@attacker.test/components/cuse/bundles',
    'https://DOWNLOAD.agenteamhub.com/components/cuse/bundles', from,
  ]) assert.throws(() => call({ targetFeed: feed }), /target feed/);
});

test('changed source bytes rejected under reviewed old lock, even valid JSON', () => {
  for (const mutate of [
    m => { m.source_commit = 'a'.repeat(40); },
    m => { m.packages.mcp['windows-x64'].sha256 = 'a'.repeat(64); },
    m => { m.packages.skill['macos-universal'].size += 1; },
    m => { m.packages.skill['windows-x64'].url += '?changed'; },
  ]) {
    const m = structuredClone(source); mutate(m);
    assert.throws(() => call({ manifestBytes: encode(m) }), /size\/SHA256 mismatch/);
  }
  assert.throws(() => call({ manifestBytes: Buffer.concat([sourceBytes, Buffer.from('\n')]) }), /size\/SHA256 mismatch/);
});

test('matching attacker-supplied digest does not bypass shape or source descriptor policy', () => {
  const bad = [
    m => { m.version = '0.4.9'; }, m => { m.extra = {}; },
    m => { m.packages.mcp.extra = m.packages.mcp['windows-x64']; },
    m => { delete m.packages.mcp; },
    m => { m.packages.mcp['windows-x64'].url = m.packages.skill['windows-x64'].url; },
    m => { m.packages.skill['windows-x64'].url += '#fragment'; },
    m => { m.packages.skill['windows-x64'].url = m.packages.skill['windows-x64'].url.replace('/releases/', '/%2e%2e/releases/'); },
    m => { m.packages.mcp['macos-universal'].size = 1.5; },
    m => { m.packages.skill['windows-x64'].sha256 = ['a'.repeat(64)]; },
  ];
  for (const mutate of bad) {
    const m = structuredClone(source); mutate(m); const bytes = encode(m);
    const l = structuredClone(lock); Object.assign(l.manifest, digest(bytes));
    assert.throws(() => call({ manifestBytes: bytes, sourceLockBytes: encode(l) }), /Cuse relocation:/);
  }
  for (const mutate of [
    l => { l.version = '0.4.9'; }, l => { l.manifest.url += '?x'; },
    l => { l.manifest.size += 1; }, l => { l.extra = 'unknown'; },
    l => { l.manifest.sha256 = 'F'.repeat(64); },
  ]) {
    const l = structuredClone(lock); mutate(l);
    assert.throws(() => call({ sourceLockBytes: encode(l) }), /Cuse relocation:/);
  }
});

function options(name) {
  return { manifestPath: path.join(ROOT, pSource), sourceLockPath: path.join(ROOT, pSourceLock), targetFeed: target, outputDir: path.join(RUN, name) };
}

test('CLI produces exact staged bytes and preserves pre-existing directory / file', () => {
  const opts = options('cli-stage');
  const args = ['--manifest', opts.manifestPath, '--source-lock', opts.sourceLockPath, '--target-feed', target, '--output-dir', opts.outputDir];
  const cli = path.join(ROOT, 'scripts/relocate-cuse-manifest.mjs');
  const run = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(fs.readFileSync(path.join(opts.outputDir, 'manifest.json')), blob(pCandidate));
  assert.deepEqual(fs.readFileSync(path.join(opts.outputDir, 'cuse-release-lock.candidate.json')), blob(pCandidateLock));
  fs.writeFileSync(path.join(opts.outputDir, 'keep.txt'), 'do not replace');
  const again = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  assert.equal(again.status, 1);
  assert.equal(fs.readFileSync(path.join(opts.outputDir, 'keep.txt'), 'utf8'), 'do not replace');
  const outputFile = path.join(RUN, 'existing-file'); fs.writeFileSync(outputFile, 'do not replace');
  assert.throws(() => subject.stageCuseRelocation({ ...opts, outputDir: outputFile }), /EEXIST/);
  assert.equal(fs.readFileSync(outputFile, 'utf8'), 'do not replace');
});

test('ordinary second write and readback failures remove only new staging', () => {
  const sentinel = path.join(RUN, 'sibling-sentinel'); fs.writeFileSync(sentinel, 'preserve');
  const write = fs.writeFileSync;
  try {
    fs.writeFileSync = (name, ...args) => {
      if (String(name).endsWith('cuse-release-lock.candidate.json')) throw new Error('L4 disk failure');
      return write(name, ...args);
    };
    const opts = options('failed-write');
    assert.throws(() => subject.stageCuseRelocation(opts), /L4 disk failure/);
    assert.equal(fs.existsSync(opts.outputDir), false);
  } finally { fs.writeFileSync = write; }
  const read = fs.readFileSync;
  const opts = options('failed-readback');
  try {
    fs.readFileSync = (name, ...args) => String(name).startsWith(opts.outputDir) ? Buffer.from('corrupted') : read(name, ...args);
    assert.throws(() => subject.stageCuseRelocation(opts), /staged bytes differ/);
    assert.equal(fs.existsSync(opts.outputDir), false);
  } finally { fs.readFileSync = read; }
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'preserve');
});

test('source validation failure creates no output and missing parent remains missing', () => {
  const badSource = path.join(RUN, 'invalid-source.json'); fs.writeFileSync(badSource, '{}');
  const opts = { ...options('invalid-stage'), manifestPath: badSource };
  assert.throws(() => subject.stageCuseRelocation(opts), /size\/SHA256 mismatch/);
  assert.equal(fs.existsSync(opts.outputDir), false);
  const absent = path.join(RUN, 'missing-parent');
  assert.throws(() => subject.stageCuseRelocation({ ...options('unused'), outputDir: path.join(absent, 'stage') }), /ENOENT/);
  assert.equal(fs.existsSync(absent), false);
});

test('no network, ZIP reads or extra writes in direct staging path', () => {
  const opts = options('io-observation');
  const reads = []; const writes = []; const read = fs.readFileSync; const write = fs.writeFileSync; const fetch = globalThis.fetch;
  try {
    globalThis.fetch = () => { throw new Error('L4 forbids network'); };
    fs.readFileSync = (name, ...args) => { reads.push(String(name)); return read(name, ...args); };
    fs.writeFileSync = (name, ...args) => { writes.push(String(name)); return write(name, ...args); };
    subject.stageCuseRelocation(opts);
  } finally { fs.readFileSync = read; fs.writeFileSync = write; globalThis.fetch = fetch; }
  assert.deepEqual(reads, [opts.manifestPath, opts.sourceLockPath, path.join(opts.outputDir, 'manifest.json'), path.join(opts.outputDir, 'cuse-release-lock.candidate.json')]);
  assert.deepEqual(writes, [path.join(opts.outputDir, 'manifest.json'), path.join(opts.outputDir, 'cuse-release-lock.candidate.json')]);
  assert.equal(reads.some(p => p.endsWith('.zip')), false);
  assert.equal(writes.some(p => p.endsWith('.zip')), false);
});

test('local relative document links resolve; branch and package wire tests into Test CI', () => {
  const docs = reviewedPaths.filter(p => p.endsWith('.md'));
  for (const p of docs) {
    for (const match of blob(p).toString().matchAll(/\[[^\]]*\]\(([^\s)]+)\)/g)) {
      const url = match[1]; if (/^(https?:|#)/.test(url)) continue;
      assert.equal(fs.existsSync(path.resolve(ROOT, path.dirname(p), url.split('#')[0])), true, `${p}: ${url}`);
    }
  }
  const pkg = JSON.parse(blob('package.json'));
  assert.match(pkg.scripts['test:build-scripts'], /node --test .*scripts\/relocate-cuse-manifest\.test\.mjs/);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/test.yml'), 'utf8');
  assert.match(workflow, /branches:.*"dev\/\*\*"/);
  assert.match(workflow, /run: npm run test:build-scripts/);
});

test('no active configuration, source fixture or Git index modification', () => {
  assert.deepEqual(protectedPaths.map(p => fs.readFileSync(path.join(ROOT, p))), protectedBefore);
  for (const p of protectedPaths) {
    assert.deepEqual(blob(p), git('cat-file', 'blob', `HEAD:${p}`));
    assert.equal(git('rev-parse', `:${p}`).toString().trim(), reviewedBlobs[p]);
  }
  assert.deepEqual(fs.readFileSync(path.join(ROOT, pSource)), sourceBytes);
  assert.deepEqual(fs.readFileSync(path.join(ROOT, pSourceLock)), sourceLockBytes);
  assert.equal(git('ls-files', '--stage').toString(), stageListBefore);
});
