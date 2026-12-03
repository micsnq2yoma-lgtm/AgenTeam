import { createHash } from 'node:crypto';
import { readFile, lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';

export const sourceFeed = 'https://download.myagents.io/cuse/bundles';
export const targetFeed = 'https://download.agenteamhub.com/components/cuse/bundles';
export const relativeFeed = 'components/cuse/bundles';
export const release = 'releases/v0.4.8';
export const sourceManifestHash = '4ad1a28c33f31b5d7522b42f3593e582868733d3de49bd9f2a07d16fb17fd955';
export const manifestHash = '3f288ef2aaae4a914b80cebbf0d548c5b95627ddd1184f4421fe5627d9ee522a';
export const lockHash = '17647cb0fd6da5d004d8eb6a7de0b751f81d3f9189e194061851255928e32e11';
export const packages = [
  ['mcp', 'macos-universal', 7461738, '6b733d50e40fe5d84a36db3caee9661d6c9131dbe8cecd2f3a29ba394de2c47f'],
  ['mcp', 'windows-x64', 3054701, '54c45d149cc5d79f6bef839122ccecf0eeb1baa48abb09097398517863a30208'],
  ['skill', 'macos-universal', 7503129, '1bfd3f22a189eac9a85902f9d9c4b835c4a10273a7a89d9a0cc26fd108967af8'],
  ['skill', 'windows-x64', 3096545, 'a0725b4d0505f3b5495a0ae7226429ae8dee4a3b76ae24ff18e3dc16c056ffd0'],
].map(([kind, platform, size, sha256]) => {
  const name = `cuse-${kind}-v0.4.8-${platform}.zip`;
  return { kind, platform, size, sha256, name, path: `${relativeFeed}/${release}/${name}`, sourceUrl: `${sourceFeed}/${release}/${name}`, targetUrl: `${targetFeed}/${release}/${name}` };
});
export const expectedInventory = {
  schemaVersion: 1,
  purpose: 'Local-only publication preflight; target URLs not requested or published',
  files: [
    ...packages.map(({ path: relativePath, size, sha256, sourceUrl, targetUrl }) => ({ path: relativePath, size, sha256, sourceUrl, targetUrl })),
    { path: `${relativeFeed}/${release}/manifest.json`, size: 1251, sha256: manifestHash, sourceUrl: `${sourceFeed}/${release}/manifest.json`, targetUrl: `${targetFeed}/${release}/manifest.json`, transformation: 'Only four package URLs relocated; source manifest 1191 bytes, SHA256 ' + sourceManifestHash },
    { path: `${relativeFeed}/latest.json`, size: 269, sha256: lockHash, sourceUrl: null, targetUrl: `${targetFeed}/latest.json`, provenance: 'Exact repository cuse-release-lock.candidate.json; generated pointer, not downloaded from upstream latest.json' },
  ],
};

export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export async function checkFile(filename, size, sha256) {
  const info = await lstat(filename);
  assert(info.isFile() && !info.isSymbolicLink(), 'Expected regular file');
  assert.equal(info.size, size, 'Unexpected byte length');
  const bytes = await readFile(filename);
  assert.equal(bytes.length, size);
  assert.equal(digest(bytes), sha256, 'SHA256 mismatch');
  return bytes;
}
export function validateManifests(sourceBytes, candidateBytes, lockBytes) {
  assert.equal(sourceBytes.length, 1191);
  assert.equal(digest(sourceBytes), sourceManifestHash);
  assert.equal(candidateBytes.length, 1251);
  assert.equal(digest(candidateBytes), manifestHash);
  assert.equal(lockBytes.length, 269);
  assert.equal(digest(lockBytes), lockHash);
  const source = JSON.parse(sourceBytes);
  const candidate = JSON.parse(candidateBytes);
  for (const pkg of packages) {
    assert.deepEqual(source.packages[pkg.kind][pkg.platform], { sha256: pkg.sha256, size: pkg.size, url: pkg.sourceUrl });
    assert.deepEqual(candidate.packages[pkg.kind][pkg.platform], { sha256: pkg.sha256, size: pkg.size, url: pkg.targetUrl });
    source.packages[pkg.kind][pkg.platform].url = pkg.targetUrl;
  }
  assert.deepEqual(source, candidate, 'Non-URL fields changed');
  assert.deepEqual(JSON.parse(lockBytes), { schema_version: 1, version: '0.4.8', manifest: { url: `${targetFeed}/${release}/manifest.json`, size: 1251, sha256: manifestHash } });
}
export async function verifyPublication(root, inventoryPath) {
  const resolvedRoot = path.resolve(root);
  assert((await lstat(resolvedRoot)).isDirectory(), 'Root must be directory');
  assert(!(await lstat(resolvedRoot)).isSymbolicLink(), 'Root must not be symlink');
  const canonicalRoot = await realpath(resolvedRoot);
  const seen = [];
  async function walk(dir, prefix = '') {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const info = await lstat(abs);
      assert(!info.isSymbolicLink(), 'Links forbidden');
      const canonical = await realpath(abs);
      assert(canonical.startsWith(canonicalRoot + path.sep), 'Outside publication root');
      if (info.isDirectory()) {
        assert(expectedInventory.files.some((file) => file.path.startsWith(rel + '/')), 'Unexpected directory');
        await walk(abs, rel);
      } else {
        assert(info.isFile(), 'Non-regular entry forbidden');
        seen.push(rel);
      }
    }
  }
  await walk(resolvedRoot);
  assert.deepEqual(seen.sort(), expectedInventory.files.map((file) => file.path).sort(), 'Publication directory must contain exactly six expected regular files');
  for (const file of expectedInventory.files) await checkFile(path.join(resolvedRoot, ...file.path.split('/')), file.size, file.sha256);
  const inventory = JSON.parse(await readFile(inventoryPath, 'utf8'));
  assert.deepEqual(inventory, expectedInventory, 'Inventory differs from pinned contract');
  return { files: seen.length, bytes: expectedInventory.files.reduce((total, file) => total + file.size, 0), result: 'PASS', scope: 'Local regular files, exact path set, size/SHA256 and inventory only; no network, extraction, execution or deployment' };
}
