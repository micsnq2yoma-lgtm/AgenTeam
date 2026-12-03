// Independent L4 probe: all inputs read-only; mutations only in a fresh scratch output.
// Usage: node probe.mjs <fresh-output-directory> <input-directory> <repository-directory>
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFile, writeFile, mkdir, cp, lstat, readdir, realpath, rename, unlink, rmdir, symlink, link } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
assert.equal(process.argv.length, 5, 'Usage: node probe.mjs <fresh-output-directory> <input-directory> <repository-directory>');
const input = path.resolve(process.argv[3]);
const repo = path.resolve(process.argv[4]);
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
const out = path.resolve(process.argv[2]);
assert(out.startsWith(here + path.sep), 'Scratch must stay within L4 output directory');
await mkdir(out); // refuses overwrite; never deletes an existing directory
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fixtures = {
  'manifest.original.json': 'scripts/fixtures/cuse-v0.4.8/manifest.original.json',
  'cuse-release-lock.original.json': 'scripts/fixtures/cuse-v0.4.8/cuse-release-lock.original.json',
  'manifest.json': 'specs/handoff/upstream_cdn_migration/cuse/v0.4.8/manifest.json',
  'cuse-release-lock.candidate.json': 'specs/handoff/upstream_cdn_migration/cuse/v0.4.8/cuse-release-lock.candidate.json',
};
const bytes = {};
// Pin reviewed bytes directly so rebases and shallow checkouts preserve the evidence.
const reviewedHashes = {
  'manifest.original.json': '4ad1a28c33f31b5d7522b42f3593e582868733d3de49bd9f2a07d16fb17fd955',
  'cuse-release-lock.original.json': '29a0ed4332df1ebbaba12764cc9e3ee2eb4767f83be4cee21b6aa65cb5eeb1d7',
  'manifest.json': '3f288ef2aaae4a914b80cebbf0d548c5b95627ddd1184f4421fe5627d9ee522a',
  'cuse-release-lock.candidate.json': '17647cb0fd6da5d004d8eb6a7de0b751f81d3f9189e194061851255928e32e11',
};
for (const [name, relative] of Object.entries(fixtures)) {
  bytes[name] = execFileSync('git', ['show', `${commit}:${relative}`], { cwd: repo, maxBuffer: 1_000_000 });
  assert.equal(hash(bytes[name]), reviewedHashes[name], `Reviewed fixture changed: ${name}`);
  assert.deepEqual(await readFile(path.join(repo, relative)), bytes[name], `Repository drift: ${name}`);
  assert.deepEqual(await readFile(path.join(input, 'inputs', name)), bytes[name], `Input differs from fixed commit: ${name}`);
}
const originalLock = JSON.parse(bytes['cuse-release-lock.original.json']);
assert.deepEqual(originalLock, { schema_version: 1, version: '0.4.8', manifest: {
  url: 'https://download.myagents.io/cuse/bundles/releases/v0.4.8/manifest.json',
  size: 1191, sha256: '4ad1a28c33f31b5d7522b42f3593e582868733d3de49bd9f2a07d16fb17fd955',
}});
assert.equal(hash(bytes['manifest.original.json']), originalLock.manifest.sha256);
assert.equal(bytes['manifest.original.json'].length, originalLock.manifest.size);
const original = JSON.parse(bytes['manifest.original.json']);
const candidate = JSON.parse(bytes['manifest.json']);
const candidateLock = JSON.parse(bytes['cuse-release-lock.candidate.json']);
assert.equal(candidateLock.manifest.size, bytes['manifest.json'].length);
assert.equal(candidateLock.manifest.sha256, hash(bytes['manifest.json']));
assert.equal(candidate.version, '0.4.8');
assert.equal(candidate.source_commit, 'bb243f7f1025814137e0056aa305961b846f34cf');
const expected = [];
for (const [kind, platforms] of Object.entries(original.packages)) {
  for (const [platform, item] of Object.entries(platforms)) {
    const next = candidate.packages[kind][platform];
    const name = `cuse-${kind}-v0.4.8-${platform}.zip`;
    assert.equal(item.url, `https://download.myagents.io/cuse/bundles/releases/v0.4.8/${name}`);
    assert.equal(next.url, `https://download.agenteamhub.com/components/cuse/bundles/releases/v0.4.8/${name}`);
    assert.deepEqual({ ...next, url: item.url }, item);
    const downloaded = await readFile(path.join(input, 'downloads', name));
    assert.equal(downloaded.length, item.size);
    assert.equal(hash(downloaded), item.sha256);
    expected.push({ path: new URL(next.url).pathname.slice(1), size: item.size, sha256: item.sha256 });
    item.url = next.url;
  }
}
assert.equal(expected.length, 4);
assert.deepEqual(candidate, original, 'Only the four known URLs may change');
expected.push({ path: new URL(candidateLock.manifest.url).pathname.slice(1), size: bytes['manifest.json'].length, sha256: hash(bytes['manifest.json']) });
expected.push({ path: 'components/cuse/bundles/latest.json', size: bytes['cuse-release-lock.candidate.json'].length, sha256: hash(bytes['cuse-release-lock.candidate.json']) });
const originalRoot = path.join(input, 'publication-root');
async function inspectTree(root) {
  assert((await lstat(root)).isDirectory());
  assert(!(await lstat(root)).isSymbolicLink());
  const canonical = await realpath(root);
  const seen = [];
  async function walk(directory, prefix = '') {
    for (const name of await readdir(directory)) {
      const absolute = path.join(directory, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      const info = await lstat(absolute);
      assert(!info.isSymbolicLink());
      assert((await realpath(absolute)).startsWith(canonical + path.sep));
      if (info.isDirectory()) {
        assert(expected.some(file => file.path.startsWith(relative + '/')));
        await walk(absolute, relative);
      } else {
        assert(info.isFile());
        const data = await readFile(absolute);
        seen.push({ path: relative, size: data.length, sha256: hash(data), links: info.nlink });
      }
    }
  }
  await walk(root);
  const sort = rows => rows.sort((a,b) => a.path.localeCompare(b.path));
  assert.deepEqual(
    sort(seen.map(({ path, size, sha256 }) => ({ path, size, sha256 }))),
    sort([...expected]),
  );
  return seen;
}
const before = await inspectTree(originalRoot);
const invBefore = await readFile(path.join(input, 'inventory.json'));
const results = [];
function run(root, inventory, expectPass, name) {
  const result = spawnSync(process.execPath, [path.join(input, 'verify-local.mjs'), root, inventory], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  if (expectPass) assert.equal(result.status, 0, `${name}: ${result.stderr}`);
  else assert.notEqual(result.status, 0, `${name}: verifier accepted corruption`);
  results.push({ name, result: expectPass ? 'PASS accepted' : 'PASS rejected', exit: result.status });
}
run(originalRoot, path.join(input, 'inventory.json'), true, 'Untouched real artifacts');
const tree = path.join(out, 'tree');
const inventory = path.join(out, 'inventory.json');
await cp(originalRoot, tree, { recursive: true, errorOnExist: true, force: false });
await writeFile(inventory, invBefore, { flag: 'wx' });
const manifestPath = path.join(tree, 'components/cuse/bundles/releases/v0.4.8/manifest.json');
const latestPath = path.join(tree, 'components/cuse/bundles/latest.json');
const zipPath = path.join(tree, expected.find(x => x.path.endsWith('.zip')).path);
for (const [name, filename] of [['Manifest one-byte change', manifestPath], ['ZIP one-byte change', zipPath], ['latest one-byte change', latestPath]]) {
  const valid = await readFile(filename);
  const corrupt = Buffer.from(valid); corrupt[0] ^= 1;
  await writeFile(filename, corrupt);
  run(tree, inventory, false, name);
  await writeFile(filename, valid);
}
await rename(zipPath, path.join(out, 'withheld.zip'));
run(tree, inventory, false, 'Missing ZIP');
await rename(path.join(out, 'withheld.zip'), zipPath);
await writeFile(path.join(tree, 'extra.txt'), 'extra');
run(tree, inventory, false, 'Extra file');
await unlink(path.join(tree, 'extra.txt'));
await mkdir(path.join(tree, 'empty-extra'));
run(tree, inventory, false, 'Extra empty directory');
await rmdir(path.join(tree, 'empty-extra'));
await writeFile(latestPath, bytes['cuse-release-lock.original.json']);
run(tree, inventory, false, 'Original upstream lock substituted as latest');
await writeFile(latestPath, bytes['cuse-release-lock.candidate.json']);
await writeFile(manifestPath, bytes['manifest.original.json']);
const forged = JSON.parse(invBefore);
forged.files.find(x=>x.path.endsWith('/manifest.json')).size = bytes['manifest.original.json'].length;
forged.files.find(x=>x.path.endsWith('/manifest.json')).sha256 = hash(bytes['manifest.original.json']);
await writeFile(inventory, JSON.stringify(forged));
run(tree, inventory, false, 'Original manifest with matching forged inventory');
await writeFile(manifestPath, bytes['manifest.json']);
await writeFile(inventory, invBefore);
const traversal = JSON.parse(invBefore); traversal.files[0].path = '../outside.zip';
await writeFile(inventory, JSON.stringify(traversal));
run(tree, inventory, false, 'Forged inventory traversal');
await writeFile(inventory, invBefore);
const releasePath = path.join(tree, 'components/cuse/bundles/releases/v0.4.8');
const outsideRelease = path.join(out, 'outside-release');
await rename(releasePath, outsideRelease);
await symlink(outsideRelease, releasePath, 'junction');
run(tree, inventory, false, 'Expected release directory junction escapes root');
await unlink(releasePath);
await rename(outsideRelease, releasePath);
const rootLink = path.join(out, 'root-junction');
await symlink(tree, rootLink, 'junction');
run(rootLink, inventory, false, 'Root junction');
await unlink(rootLink);
const symlinkTarget = path.join(out, 'outside-file.zip');
await rename(zipPath, symlinkTarget);
let symbolicCreated = false;
try { await symlink(symlinkTarget, zipPath, 'file'); symbolicCreated = true; }
catch (error) {
  if (!['EPERM','EACCES'].includes(error.code)) throw error;
  results.push({ name: 'File symbolic link', result: 'NOT VERIFIED', reason: error.code });
}
if (symbolicCreated) {
  run(tree, inventory, false, 'Expected ZIP file symbolic link escapes root');
  await unlink(zipPath);
}
await rename(symlinkTarget, zipPath);
// Hardlinks are regular files. Document actual acceptance; this is not a deployment isolation sandbox.
await rename(zipPath, symlinkTarget);
await link(symlinkTarget, zipPath);
run(tree, inventory, true, 'Identical hardlink accepted as ordinary file (scope limitation)');
await unlink(zipPath);
await rename(symlinkTarget, zipPath);
run(tree, inventory, true, 'Scratch restored');
assert.deepEqual(await inspectTree(originalRoot), before);
assert.deepEqual(await readFile(path.join(input, 'inventory.json')), invBefore);
await writeFile(path.join(out, 'results.json'), JSON.stringify({ commit, independentFiles: before, results, inputUnchanged: true }, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ cases: results.length, results, inputUnchanged: true }, null, 2));
