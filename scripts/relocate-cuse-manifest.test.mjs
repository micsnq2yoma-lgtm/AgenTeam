import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { relocateCuseManifest, stageCuseRelocation } from './relocate-cuse-manifest.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const VERIFY_LOCAL = join(ROOT, 'specs/handoff/upstream_cdn_migration/acceptance/cuse-publication/verify-local.mjs');
const SOURCE_FEED = 'https://download.myagents.io/cuse/bundles';
const TARGET_FEED = 'https://downloads.example.test/components/cuse/bundles';
const KINDS = ['mcp', 'skill'];
const PLATFORMS = ['macos-universal', 'windows-x64'];
const digest = bytes => ({ size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
const encode = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

test('publication replay explains missing arguments and gives a fixed missing-file diagnostic', () => {
  const noArgs = spawnSync(process.execPath, [VERIFY_LOCAL], { encoding: 'utf8' });
  assert.equal(noArgs.status, 2);
  assert.match(noArgs.stderr, /Usage: node verify-local\.mjs <publication-root>/);
  assert.match(noArgs.stderr, /not included in Git/);
  const missing = spawnSync(process.execPath, [VERIFY_LOCAL, join(ROOT, 'missing-publication-canary')], { encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /expected file, or the inventory is missing/);
  assert.doesNotMatch(missing.stderr, /canary|node:|at verify/);
});

function fixture(mutate = () => {}) {
  const manifest = { packages: {}, schema_version: 1, source_commit: 'a'.repeat(40), version: '0.4.8' };
  for (const kind of KINDS) {
    manifest.packages[kind] = {};
    for (const platform of PLATFORMS) {
      manifest.packages[kind][platform] = {
        ...digest(Buffer.from(`synthetic ${kind} ${platform}`)),
        url: `${SOURCE_FEED}/releases/v0.4.8/cuse-${kind}-v0.4.8-${platform}.zip`,
      };
    }
  }
  mutate(manifest);
  const manifestBytes = encode(manifest);
  const sourceLock = { schema_version: 1, version: '0.4.8', manifest: { url: `${SOURCE_FEED}/releases/v0.4.8/manifest.json`, ...digest(manifestBytes) } };
  return { manifest, sourceLock, manifestBytes, sourceLockBytes: encode(sourceLock), targetFeed: TARGET_FEED };
}

function context(t, source = fixture()) {
  const root = fs.mkdtempSync(join(tmpdir(), 'cuse-relocation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manifestPath = join(root, 'source.json');
  const sourceLockPath = join(root, 'source-lock.json');
  fs.writeFileSync(manifestPath, source.manifestBytes);
  fs.writeFileSync(sourceLockPath, source.sourceLockBytes);
  return { root, manifestPath, sourceLockPath, targetFeed: TARGET_FEED, outputDir: join(root, 'staging') };
}

test('relocates all four URLs and preserves every non-URL field and ZIP filename', () => {
  const source = fixture();
  const result = relocateCuseManifest(source);
  const manifest = JSON.parse(result.manifestBytes);
  for (const kind of KINDS) {
    for (const platform of PLATFORMS) {
      const before = source.manifest.packages[kind][platform];
      const after = manifest.packages[kind][platform];
      assert.deepEqual(after, { ...before, url: before.url.replace(SOURCE_FEED, TARGET_FEED) });
      after.url = before.url;
    }
  }
  assert.deepEqual(manifest, source.manifest);
  assert.deepEqual(source.manifestBytes, encode(source.manifest), 'source bytes were mutated');
  assert.deepEqual(source.sourceLockBytes, encode(source.sourceLock), 'source lock was mutated');
  assert.equal(result.manifestBytes.includes(Buffer.from(SOURCE_FEED)), false);
  assert.deepEqual(result, relocateCuseManifest(source), 'same inputs must produce identical bytes');
});

test('candidate lock hashes the exact UTF-8 output including final newline', () => {
  const source = fixture();
  // Input formatting is not an output byte authority; the old lock is.
  source.manifestBytes = Buffer.from(JSON.stringify(source.manifest).replaceAll(',', ',\r\n'));
  Object.assign(source.sourceLock.manifest, digest(source.manifestBytes));
  source.sourceLockBytes = encode(source.sourceLock);
  const result = relocateCuseManifest(source);
  assert.equal(result.manifestBytes.at(-1), 10);
  assert.equal(result.manifestBytes.includes(Buffer.from('\r')), false);
  assert.deepEqual(JSON.parse(result.candidateLockBytes), {
    ...source.sourceLock,
    manifest: { url: `${TARGET_FEED}/releases/v0.4.8/manifest.json`, ...digest(result.manifestBytes) },
  });
  assert.notEqual(digest(result.manifestBytes.subarray(0, -1)).sha256, JSON.parse(result.candidateLockBytes).manifest.sha256);
});

test('replays the locked real v0.4.8 fixture to the reviewed candidate without Git byte conversion', () => {
  const fixtureRoot = join(ROOT, 'scripts/fixtures/cuse-v0.4.8');
  const candidateRoot = join(ROOT, 'specs/handoff/upstream_cdn_migration/cuse/v0.4.8');
  const manifestBytes = fs.readFileSync(join(fixtureRoot, 'manifest.original.json'));
  const sourceLockBytes = fs.readFileSync(join(fixtureRoot, 'cuse-release-lock.original.json'));
  assert.deepEqual(digest(manifestBytes), {
    size: 1191, sha256: '4ad1a28c33f31b5d7522b42f3593e582868733d3de49bd9f2a07d16fb17fd955',
  });
  const targetFeed = 'https://download.agenteamhub.com/components/cuse/bundles';
  const expected = relocateCuseManifest({ manifestBytes, sourceLockBytes, targetFeed });
  assert.deepEqual(fs.readFileSync(join(candidateRoot, 'manifest.json')), expected.manifestBytes);
  assert.deepEqual(fs.readFileSync(join(candidateRoot, 'cuse-release-lock.candidate.json')), expected.candidateLockBytes);
  assert.deepEqual(digest(expected.manifestBytes), {
    size: 1251, sha256: '3f288ef2aaae4a914b80cebbf0d548c5b95627ddd1184f4421fe5627d9ee522a',
  });
  for (const path of [
    'scripts/fixtures/cuse-v0.4.8/manifest.original.json',
    'scripts/fixtures/cuse-v0.4.8/cuse-release-lock.original.json',
    'specs/handoff/upstream_cdn_migration/cuse/v0.4.8/manifest.json',
    'specs/handoff/upstream_cdn_migration/cuse/v0.4.8/cuse-release-lock.candidate.json',
  ]) {
    const raw = spawnSync('git', ['hash-object', '--no-filters', path], { cwd: ROOT, encoding: 'utf8' });
    const filtered = spawnSync('git', ['-c', 'core.autocrlf=true', 'hash-object', `--path=${path}`, path], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(raw.status, 0, raw.stderr);
    assert.equal(filtered.status, 0, filtered.stderr);
    assert.equal(filtered.stdout, raw.stdout, `${path}: checkout policy must preserve locked bytes`);
  }
});

for (const [name, mutate] of [
  ['version', manifest => { manifest.version = '0.4.9'; }],
  ['source commit', manifest => { manifest.source_commit = 'b'.repeat(40); }],
  ['ZIP size', manifest => { manifest.packages.skill['windows-x64'].size++; }],
  ['ZIP hash', manifest => { manifest.packages.mcp['macos-universal'].sha256 = 'b'.repeat(64); }],
  ['ZIP URL', manifest => { manifest.packages.mcp['windows-x64'].url += '?changed'; }],
]) {
  test(`rejects ${name} drift against the original source lock without staging`, t => {
    const source = fixture();
    mutate(source.manifest);
    source.manifestBytes = encode(source.manifest);
    const options = context(t, source);
    assert.throws(() => stageCuseRelocation(options), /source manifest size\/SHA256 mismatch/);
    assert.equal(fs.existsSync(options.outputDir), false);
  });
}

for (const [name, mutate] of [
  ['schema version', manifest => { manifest.schema_version = 2; }],
  ['release version', manifest => { manifest.version = '0.4.9'; }],
  ['invalid source commit', manifest => { manifest.source_commit = 'not-a-commit'; }],
  ['unknown top-level field', manifest => { manifest.notes = { url: SOURCE_FEED }; }],
  ['unknown package', manifest => { manifest.packages.other = manifest.packages.skill; }],
  ['missing mcp', manifest => { delete manifest.packages.mcp; }],
  ['unknown platform', manifest => { manifest.packages.skill.linux = manifest.packages.skill['windows-x64']; }],
  ['missing platform', manifest => { delete manifest.packages.mcp['windows-x64']; }],
  ['array packages', manifest => { manifest.packages = []; }],
  ['null descriptor', manifest => { manifest.packages.skill['windows-x64'] = null; }],
  ['unknown descriptor field', manifest => { manifest.packages.mcp['windows-x64'].signature = 'unknown'; }],
  ['zero size', manifest => { manifest.packages.skill['windows-x64'].size = 0; }],
  ['fractional size', manifest => { manifest.packages.skill['windows-x64'].size = 1.5; }],
  ['oversized ZIP', manifest => { manifest.packages.skill['windows-x64'].size = 64 * 1024 * 1024 + 1; }],
  ['uppercase SHA256', manifest => { manifest.packages.mcp['windows-x64'].sha256 = 'A'.repeat(64); }],
  ['array SHA256', manifest => { manifest.packages.mcp['windows-x64'].sha256 = ['a'.repeat(64)]; }],
  ['wrong source host', manifest => { manifest.packages.skill['windows-x64'].url = manifest.packages.skill['windows-x64'].url.replace('download.myagents.io', 'unexpected.example.test'); }],
  ['wrong ZIP filename', manifest => { manifest.packages.mcp['windows-x64'].url = manifest.packages.skill['windows-x64'].url; }],
  ['encoded source traversal', manifest => { manifest.packages.skill['windows-x64'].url = manifest.packages.skill['windows-x64'].url.replace('/releases/', '/%2e%2e/releases/'); }],
]) {
  test(`rejects ${name} even if the supplied lock matches the bytes`, () => {
    assert.throws(() => relocateCuseManifest(fixture(mutate)), /Cuse relocation:/);
  });
}

for (const [name, mutate] of [
  ['version', lock => { lock.version = '0.4.9'; }],
  ['schema', lock => { lock.schema_version = 2; }],
  ['unknown field', lock => { lock.extra = true; }],
  ['manifest shape', lock => { lock.manifest.extra = true; }],
  ['source URL', lock => { lock.manifest.url += '?x'; }],
  ['size', lock => { lock.manifest.size++; }],
  ['SHA256', lock => { lock.manifest.sha256 = 'f'.repeat(64); }],
]) {
  test(`rejects a mismatched source lock ${name}`, () => {
    const source = fixture();
    mutate(source.sourceLock);
    source.sourceLockBytes = encode(source.sourceLock);
    assert.throws(() => relocateCuseManifest(source), /Cuse relocation:/);
  });
}

for (const feed of [
  'http://downloads.example.test/cuse/bundles', 'https://user:secret@downloads.example.test/cuse/bundles',
  'https://downloads.example.test:443/cuse/bundles', 'https://downloads.example.test:8443/cuse/bundles',
  `${TARGET_FEED}?query`, `${TARGET_FEED}#fragment`, `${TARGET_FEED}/`, ` ${TARGET_FEED}`, `${TARGET_FEED}\n`,
  `${TARGET_FEED}/../other`, `${TARGET_FEED}/./other`, `${TARGET_FEED}/%2e%2e/other`, `${TARGET_FEED}/%252e%252e`,
  `${TARGET_FEED}/%2F..`, `${TARGET_FEED}/%5c..`, `${TARGET_FEED}/%41`, `${TARGET_FEED}\\other`,
  'https://downloads.example.test//cuse/bundles', 'https://downloads..example.test/cuse/bundles',
  'https://-downloads.example.test/cuse/bundles', 'https://DOWNLOADS.example.test/cuse/bundles',
  'https://downloads.example.test', 'https://[::1]/cuse/bundles', SOURCE_FEED, null,
]) {
  test(`rejects noncanonical or unchanged target feed ${JSON.stringify(feed)}`, () => {
    assert.throws(() => relocateCuseManifest({ ...fixture(), targetFeed: feed }), /target feed/);
  });
}

test('rejects malformed JSON and invalid UTF-8 after checking locked bytes', () => {
  for (const manifestBytes of [Buffer.from('{'), Buffer.from([0xff])]) {
    const source = fixture();
    Object.assign(source.sourceLock.manifest, digest(manifestBytes));
    assert.throws(() => relocateCuseManifest({ ...source, manifestBytes, sourceLockBytes: encode(source.sourceLock) }), /JSON\/UTF-8/);
  }
  assert.throws(() => relocateCuseManifest({ ...fixture(), sourceLockBytes: Buffer.from('{') }), /JSON\/UTF-8/);
});

test('stages only manifest/candidate lock and never reads ZIPs, fetches or edits sources', t => {
  const source = fixture();
  const options = context(t, source);
  const zipPath = join(options.root, 'untouched.zip');
  fs.writeFileSync(zipPath, 'sentinel bytes');
  const originalRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (path, ...args) => {
    assert.notEqual(path, zipPath, 'ZIP must not be read');
    return originalRead(path, ...args);
  });
  t.mock.method(globalThis, 'fetch', () => { throw new Error('must stay offline'); });
  assert.equal(stageCuseRelocation(options), options.outputDir);
  assert.deepEqual(fs.readdirSync(options.outputDir).sort(), ['cuse-release-lock.candidate.json', 'manifest.json']);
  const output = fs.readFileSync(join(options.outputDir, 'manifest.json'));
  assert.deepEqual(JSON.parse(fs.readFileSync(join(options.outputDir, 'cuse-release-lock.candidate.json'))).manifest,
    { url: `${TARGET_FEED}/releases/v0.4.8/manifest.json`, ...digest(output) });
  assert.deepEqual(fs.readFileSync(options.manifestPath), source.manifestBytes);
  assert.deepEqual(fs.readFileSync(options.sourceLockPath), source.sourceLockBytes);
  assert.equal(originalRead(zipPath, 'utf8'), 'sentinel bytes');
});

test('requires a new explicit output directory and preserves existing destinations', t => {
  const options = context(t);
  assert.throws(() => stageCuseRelocation({ ...options, outputDir: undefined }), /explicit new output/);
  fs.mkdirSync(options.outputDir);
  assert.throws(() => stageCuseRelocation(options), /EEXIST/);
  fs.writeFileSync(join(options.outputDir, 'keep'), 'old');
  assert.throws(() => stageCuseRelocation(options), /EEXIST/);
  assert.equal(fs.readFileSync(join(options.outputDir, 'keep'), 'utf8'), 'old');
  assert.throws(() => stageCuseRelocation({ ...options, outputDir: options.sourceLockPath }), /EEXIST/);
});

test('second-file write failure removes this invocation staging without changing inputs', t => {
  const options = context(t);
  const before = fs.readdirSync(options.root).sort();
  const originalWrite = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (path, ...args) => {
    if (path.endsWith('cuse-release-lock.candidate.json')) throw new Error('injected disk write failure');
    return originalWrite(path, ...args);
  });
  assert.throws(() => stageCuseRelocation(options), /injected disk write failure/);
  assert.deepEqual(fs.readdirSync(options.root).sort(), before);
});

test('readback corruption fails and removes staging before reporting success', t => {
  const options = context(t);
  const originalRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (path === join(options.outputDir, 'manifest.json')) return Buffer.from('corrupt');
    return originalRead(path, ...args);
  });
  assert.throws(() => stageCuseRelocation(options), /staged bytes differ/);
  assert.equal(fs.existsSync(options.outputDir), false);
});

test('CLI works offline with explicit inputs, rejects ambiguous flags and leaves active lock/feed unchanged', t => {
  const options = context(t);
  const activePaths = ['scripts/cuse-release-lock.json', 'scripts/prepare-cuse-bundle.mjs'].map(path => join(ROOT, path));
  const before = activePaths.map(path => fs.readFileSync(path));
  const cli = join(ROOT, 'scripts/relocate-cuse-manifest.mjs');
  const args = ['--manifest', options.manifestPath, '--source-lock', options.sourceLockPath,
    '--target-feed', TARGET_FEED, '--output-dir', options.outputDir];
  const success = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  assert.equal(success.status, 0, success.stderr);
  assert.match(success.stdout, /review and publish before changing the active feed\/lock/);
  for (const extra of [['--force'], ['--target-feed', TARGET_FEED], ['--source-lock']]) {
    const failure = spawnSync(process.execPath, [cli, ...args, ...extra], { encoding: 'utf8' });
    assert.equal(failure.status, 1);
    assert.match(failure.stderr, /Usage:/);
  }
  assert.deepEqual(activePaths.map(path => fs.readFileSync(path)), before);
});
