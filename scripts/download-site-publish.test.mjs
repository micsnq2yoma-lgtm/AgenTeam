import assert from 'node:assert/strict';
import test from 'node:test';
import { publicationOrder, uploadFile, validateRemotePath } from './download-site-publish.mjs';

test('remote paths stay plain and relative to the site root', () => {
  assert.equal(validateRemotePath('components/cliproxy/manifest-v1.json'), 'components/cliproxy/manifest-v1.json');
  for (const path of ['/etc/passwd', '../x', 'a/../b', 'a//b', 'a/./b', 'a b', "a'b", 'a;b', '.hidden', 'a/$(x)', '']) {
    assert.throws(() => validateRemotePath(path), /plain relative path/, path);
  }
});

test('immutable artifacts are uploaded before mutable pointers, signature before manifest', () => {
  const order = publicationOrder([
    'darwin-arm64/manifest-v1.json',
    'darwin-arm64/artifacts/a.zip',
    'darwin-arm64/manifest-v1.json.sig',
    'win32-x64/artifacts/b.zip',
  ], ['manifest-v1.json.sig', 'manifest-v1.json']);
  assert.deepEqual(order, [
    { file: 'darwin-arm64/artifacts/a.zip', immutable: true },
    { file: 'win32-x64/artifacts/b.zip', immutable: true },
    { file: 'darwin-arm64/manifest-v1.json.sig', immutable: false },
    { file: 'darwin-arm64/manifest-v1.json', immutable: false },
  ]);
});

test('uploads require an explicit operator host and a safe root before any connection', () => {
  assert.throws(() => uploadFile('unused', 'components/x', { env: {} }), /AGENTEAM_DOWNLOAD_SSH/);
  assert.throws(() => uploadFile('unused', 'components/x', { env: { AGENTEAM_DOWNLOAD_SSH: 'root@host', AGENTEAM_DOWNLOAD_ROOT: '/data/x; rm -rf /' } }), /AGENTEAM_DOWNLOAD_ROOT/);
  assert.throws(() => uploadFile('unused', '../x', { env: { AGENTEAM_DOWNLOAD_SSH: 'root@host' } }), /plain relative path/);
  assert.throws(() => uploadFile('unused', 'components/x', { env: { AGENTEAM_DOWNLOAD_SSH: 'root@host -oProxyCommand=x' } }), /AGENTEAM_DOWNLOAD_SSH/);
});
