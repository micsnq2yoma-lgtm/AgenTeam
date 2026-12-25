import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, cpSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareCliproxy } from './prepare-cliproxy.mjs';

const source = JSON.parse(readFileSync(new URL('../src/shared/managed-cliproxy-source.json', import.meta.url)));
const bytes = Buffer.from('test artifact');
const sha256 = createHash('sha256').update(bytes).digest('hex');
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'cliproxy clean build '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'src/shared'), { recursive: true });
  mkdirSync(join(root, '.github/cliproxy'), { recursive: true });
  writeFileSync(join(root, 'src/shared/managed-cliproxy-source.json'), JSON.stringify(source));
  const manifest = JSON.parse(readFileSync(new URL('../.github/cliproxy/manifest-v1.json', import.meta.url)));
  const bundled = manifest.releases.find(release => release.version === source.version && release.commit === source.commit);
  assert.ok(bundled, 'signed snapshot contains the bundled source');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: bundled.compatibility.minAppVersion }));
  for (const platform of Object.keys(source.platforms)) {
    const a = bundled.artifacts[platform];
    Object.assign(a, { sha256, size: bytes.length, url: `https://download.agenteamhub.com/components/cliproxy/${source.version}-${platform}-${sha256}.zip` });
  }
  writeFileSync(join(root, '.github/cliproxy/manifest-v1.json'), JSON.stringify(manifest));
  writeFileSync(join(root, '.github/cliproxy/manifest-v1.json.sig'), 'fixture signature; Rust verifies real signatures');
  return root;
}
for (const platform of Object.keys(source.platforms)) {
  test(`clean ${platform} build stages signed trust anchors offline without artifact.zip and removes stale archive`, async t => {
    const repoRoot = fixture(t); let calls = 0;
    const out = join(repoRoot, 'src-tauri/resources/cliproxy');
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'artifact.zip'), 'stale-archive');
    const options = { repoRoot, platform, distributionDir: '', fetchImpl: async () => { calls++; return new Response(bytes); } };
    await prepareCliproxy(options);
    assert.equal(calls, 0);
    assert.equal(existsSync(join(out, 'manifest-v1.json')), true);
    assert.equal(existsSync(join(out, 'manifest-v1.json.sig')), true);
    assert.equal(existsSync(join(out, 'artifact.zip')), false);
  });
}
test('explicit distribution is offline, validates local archive fail-closed, and never writes artifact.zip', async t => {
  const repoRoot = fixture(t); const distributionDir = join(repoRoot, 'custom distribution');
  cpSync(join(repoRoot, '.github/cliproxy'), distributionDir, { recursive: true });
  const out = join(repoRoot, 'src-tauri/resources/cliproxy');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'artifact.zip'), 'stale-archive');
  const options = { repoRoot, platform: 'win32-x64', distributionDir, fetchImpl: () => { throw new Error('unexpected network'); } };
  await assert.rejects(prepareCliproxy(options), /ENOENT/);
  assert.equal(readFileSync(join(out, 'artifact.zip'), 'utf8'), 'stale-archive');
  const name = `${source.version}-win32-x64-${sha256}.zip`;
  writeFileSync(join(distributionDir, name), 'bad');
  await assert.rejects(prepareCliproxy(options), /integrity|size/);
  assert.equal(readFileSync(join(out, 'artifact.zip'), 'utf8'), 'stale-archive');
  writeFileSync(join(distributionDir, name), bytes);
  await prepareCliproxy(options);
  assert.equal(existsSync(join(out, 'manifest-v1.json')), true);
  assert.equal(existsSync(join(out, 'manifest-v1.json.sig')), true);
  assert.equal(existsSync(join(out, 'artifact.zip')), false);
});
