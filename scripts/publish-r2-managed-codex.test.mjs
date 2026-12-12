import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_MANAGED_CODEX_PUBLIC_BASE_URL,
  publishManagedCodexToR2,
} from './publish-r2-managed-codex.mjs';

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'agenteam-codex-r2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('publishManagedCodexToR2 verifies signatures, uploads zip before manifest, and validates CDN', async (t) => {
  const dir = await scratch(t);
  const cli = resolve(import.meta.dirname, '../node_modules/@tauri-apps/cli/tauri.js');
  const signer = (...args) => execFileSync(process.execPath, [cli, 'signer', ...args], { stdio: 'pipe' });

  const keyPath = join(dir, 'component.key');
  signer('generate', '--ci', '--password', 'fixture', '--write-keys', keyPath);
  const pubKey = (await readFile(`${keyPath}.pub`, 'utf8')).trim();

  const version = '0.177.3';
  const runtimeSet = `codex-${version}`;
  const platform = 'win32-x64';
  const outDir = join(dir, 'dist');
  const platformDir = join(outDir, 'sets', runtimeSet, platform);
  const artifactDir = join(platformDir, 'artifacts');
  await mkdir(artifactDir, { recursive: true });

  const zipName = `managed-codex-${version}-${platform}.zip`;
  const zipPath = join(artifactDir, zipName);
  const zipBody = Buffer.from('managed-codex-fixture-archive-bytes');
  await writeFile(zipPath, zipBody);
  const zipSha = createHash('sha256').update(zipBody).digest('hex');
  await writeFile(`${zipPath}.sha256`, `${zipSha}  ${zipName}\n`);

  signer('sign', '--password', 'fixture', '--private-key-path', keyPath, zipPath);
  const zipSig = (await readFile(`${zipPath}.sig`, 'utf8')).trim();

  const manifest = {
    schemaVersion: 1,
    runtimeSet,
    codexVersion: version,
    platform,
    generatedAt: '2026-12-12T00:00:00.000Z',
    artifacts: {
      [platform]: {
        url: `${DEFAULT_MANAGED_CODEX_PUBLIC_BASE_URL}/${runtimeSet}/${platform}/artifacts/${zipName}`,
        sha256: zipSha,
        signature: zipSig,
        executableRelativePath: 'vendor/x86_64-pc-windows-msvc/codex/codex.exe',
        fileAllowlist: ['vendor/x86_64-pc-windows-msvc/codex/codex.exe'],
        archiveType: 'zip',
      },
    },
  };
  const manifestPath = join(platformDir, 'manifest-v1.json');
  const manifestRaw = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(manifestPath, manifestRaw);
  signer('sign', '--password', 'fixture', '--private-key-path', keyPath, manifestPath);
  const manifestSig = (await readFile(`${manifestPath}.sig`, 'utf8')).trim();

  const uploaded = [];
  const fakeClient = {
    async uploadFile(key, filePath, meta) {
      const content = await readFile(filePath);
      uploaded.push({ key, size: content.length, meta });
      return { key, size: content.length, multipart: false, parts: 1 };
    },
  };

  const fetched = [];
  const fakeFetch = async (url, init = {}) => {
    fetched.push({ method: init.method ?? 'GET', url });
    if (init.method === 'HEAD' && url.endsWith(`/${zipName}`)) {
      return new Response(null, {
        status: 200,
        headers: { 'content-length': String(zipBody.length) },
      });
    }
    if (url.includes('/manifest-v1.json.sig')) {
      return new Response(manifestSig, { status: 200 });
    }
    if (url.includes('/manifest-v1.json')) {
      return new Response(manifestRaw, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const summary = await publishManagedCodexToR2(outDir, {
    codexVersion: version,
    platforms: [platform],
    componentPublicKey: pubKey,
    client: fakeClient,
    fetchImpl: fakeFetch,
    sleep: async () => {},
  });

  assert.equal(summary.codexVersion, version);
  assert.equal(summary.runtimeSet, runtimeSet);
  assert.deepEqual(
    uploaded.map((entry) => entry.key),
    [
      `components/codex/runtime-sets/${runtimeSet}/${platform}/artifacts/${zipName}`,
      `components/codex/runtime-sets/${runtimeSet}/${platform}/artifacts/${zipName}.sha256`,
      `components/codex/runtime-sets/${runtimeSet}/${platform}/manifest-v1.json`,
      `components/codex/runtime-sets/${runtimeSet}/${platform}/manifest-v1.json.sig`,
    ],
  );
  assert.equal(fetched.length, 3);
  assert.equal(fetched[0].method, 'HEAD');
  assert.equal(fetched[1].method, 'GET');
  assert.equal(fetched[2].method, 'GET');
});

test('publishManagedCodexToR2 rejects artifacts signed by a mismatched key before uploading', async (t) => {
  const dir = await scratch(t);
  const cli = resolve(import.meta.dirname, '../node_modules/@tauri-apps/cli/tauri.js');
  const signer = (...args) => execFileSync(process.execPath, [cli, 'signer', ...args], { stdio: 'pipe' });

  const keyPath = join(dir, 'wrong.key');
  signer('generate', '--ci', '--password', 'fixture', '--write-keys', keyPath);

  const version = '0.177.3';
  const runtimeSet = `codex-${version}`;
  const platform = 'win32-x64';
  const outDir = join(dir, 'dist');
  const platformDir = join(outDir, 'sets', runtimeSet, platform);
  const artifactDir = join(platformDir, 'artifacts');
  await mkdir(artifactDir, { recursive: true });

  const zipName = `managed-codex-${version}-${platform}.zip`;
  const zipPath = join(artifactDir, zipName);
  await writeFile(zipPath, 'fixture');
  await writeFile(`${zipPath}.sha256`, `0000  ${zipName}\n`);
  signer('sign', '--password', 'fixture', '--private-key-path', keyPath, zipPath);
  const zipSig = (await readFile(`${zipPath}.sig`, 'utf8')).trim();

  const manifestPath = join(platformDir, 'manifest-v1.json');
  await writeFile(
    manifestPath,
    JSON.stringify({
      schemaVersion: 1,
      runtimeSet,
      codexVersion: version,
      platform,
      artifacts: {
        [platform]: {
          url: `${DEFAULT_MANAGED_CODEX_PUBLIC_BASE_URL}/${runtimeSet}/${platform}/artifacts/${zipName}`,
          signature: zipSig,
        },
      },
    }),
  );
  signer('sign', '--password', 'fixture', '--private-key-path', keyPath, manifestPath);

  let uploadCalled = false;
  await assert.rejects(
    publishManagedCodexToR2(outDir, {
      codexVersion: version,
      platforms: [platform],
      client: {
        async uploadFile() {
          uploadCalled = true;
        },
      },
      sleep: async () => {},
    }),
    /signing key/,
  );
  assert.equal(uploadCalled, false);
});
