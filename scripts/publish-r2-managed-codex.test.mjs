import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_MANAGED_CODEX_PUBLIC_BASE_URL,
  MANAGED_CODEX_R2_KEY_PREFIX,
  assertManagedCodexObjectKey,
  publishManagedCodexToR2,
  resolveManagedCodexR2Config,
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

test('resolveManagedCodexR2Config prefers R2_COMPONENTS_* over legacy R2_*', () => {
  const config = resolveManagedCodexR2Config({
    R2_ACCOUNT_ID: 'legacy-account',
    R2_BUCKET: 'legacy-bucket',
    R2_ACCESS_KEY_ID: 'legacy-key',
    R2_SECRET_ACCESS_KEY: 'legacy-secret',
    R2_ENDPOINT_URL: 'https://legacy-endpoint.example',
    R2_COMPONENTS_ACCOUNT_ID: 'components-account',
    R2_COMPONENTS_BUCKET: 'components-bucket',
    R2_COMPONENTS_ACCESS_KEY_ID: 'components-key',
    R2_COMPONENTS_SECRET_ACCESS_KEY: 'components-secret',
    R2_COMPONENTS_ENDPOINT_URL: 'https://components-endpoint.example',
  });

  assert.deepEqual(config, {
    accountId: 'components-account',
    accessKeyId: 'components-key',
    secretAccessKey: 'components-secret',
    bucket: 'components-bucket',
    endpointUrl: 'https://components-endpoint.example',
  });
});

test('resolveManagedCodexR2Config falls back per variable to legacy R2_* and default bucket', () => {
  const config = resolveManagedCodexR2Config({
    R2_ACCOUNT_ID: 'legacy-account',
    R2_ACCESS_KEY_ID: 'legacy-key',
    R2_SECRET_ACCESS_KEY: 'legacy-secret',
    R2_COMPONENTS_ACCOUNT_ID: 'components-account',
    R2_COMPONENTS_ACCESS_KEY_ID: '   ',
    R2_COMPONENTS_SECRET_ACCESS_KEY: '',
    R2_COMPONENTS_BUCKET: '',
  });

  assert.deepEqual(config, {
    accountId: 'components-account',
    accessKeyId: 'legacy-key',
    secretAccessKey: 'legacy-secret',
    bucket: 'agenteam-downloads',
    endpointUrl: undefined,
  });
});

test('resolveManagedCodexR2Config rejects incomplete credentials without leaking provided values', () => {
  let missingSecretError;
  try {
    resolveManagedCodexR2Config({
      R2_COMPONENTS_ACCOUNT_ID: 'fixture-account-value',
      R2_COMPONENTS_ACCESS_KEY_ID: 'fixture-access-key-value',
      R2_COMPONENTS_BUCKET: 'fixture-bucket-value',
    });
    assert.fail('expected incomplete credentials to be rejected');
  } catch (error) {
    missingSecretError = error;
  }
  assert.match(
    missingSecretError.message,
    /Missing Managed Codex R2 credentials: R2_COMPONENTS_SECRET_ACCESS_KEY or R2_SECRET_ACCESS_KEY/,
  );
  assert.doesNotMatch(missingSecretError.message, /fixture-account-value/);
  assert.doesNotMatch(missingSecretError.message, /fixture-access-key-value/);
  assert.doesNotMatch(missingSecretError.message, /fixture-bucket-value/);

  assert.throws(
    () => resolveManagedCodexR2Config({
      R2_ACCESS_KEY_ID: 'legacy-key',
      R2_SECRET_ACCESS_KEY: 'legacy-secret',
    }),
    /R2_COMPONENTS_ACCOUNT_ID or R2_ACCOUNT_ID/,
  );
  assert.throws(
    () => resolveManagedCodexR2Config({
      R2_COMPONENTS_ACCOUNT_ID: 'account',
      R2_COMPONENTS_SECRET_ACCESS_KEY: 'secret',
    }),
    /R2_COMPONENTS_ACCESS_KEY_ID or R2_ACCESS_KEY_ID/,
  );
});

test('publishManagedCodexToR2 rejects incomplete credentials before touching storage', async (t) => {
  const dir = await scratch(t);
  let fetchCalled = false;

  await assert.rejects(
    publishManagedCodexToR2(dir, {
      codexVersion: '0.177.3',
      platforms: ['win32-x64'],
      componentPublicKey: 'unused',
      env: {
        R2_COMPONENTS_ACCOUNT_ID: 'fixture-account-value',
        R2_COMPONENTS_ACCESS_KEY_ID: 'fixture-access-key-value',
      },
      fetchImpl: async () => {
        fetchCalled = true;
        throw new Error('unexpected fetch');
      },
      sleep: async () => {},
    }),
    /Missing Managed Codex R2 credentials: R2_COMPONENTS_SECRET_ACCESS_KEY or R2_SECRET_ACCESS_KEY/,
  );
  assert.equal(fetchCalled, false);
});

test('assertManagedCodexObjectKey enforces the components/codex/ prefix and rejects traversal', () => {
  const validKey = 'components/codex/runtime-sets/codex-0.177.3/win32-x64/manifest-v1.json';
  assert.equal(assertManagedCodexObjectKey(validKey), validKey);
  assert.equal(validKey.startsWith(MANAGED_CODEX_R2_KEY_PREFIX), true);

  for (const key of [
    'releases/v0.8.15/AgenTeam.exe',
    'components/codex/../releases/v0.8.15/AgenTeam.exe',
    'components/codex/runtime-sets/../../releases/v0.8.15/AgenTeam.exe',
    '/components/codex/runtime-sets/manifest-v1.json',
    'components/codex//runtime-sets/manifest-v1.json',
    'components\\codex\\runtime-sets\\manifest-v1.json',
    'components/codex/./runtime-sets/manifest-v1.json',
    '',
  ]) {
    assert.throws(() => assertManagedCodexObjectKey(key), /Managed Codex/);
  }
});

test('publishManagedCodexToR2 rejects non-component prefixes and traversal with zero S3 uploads', async (t) => {
  const dir = await scratch(t);

  for (const r2Prefix of [
    'releases',
    'releases/v0.8.15',
    'components/codex/../releases',
    'components/codex/runtime-sets/../../releases',
    'components/other/runtime-sets',
    '/components/codex/../secrets',
    'components\\codex\\runtime-sets',
  ]) {
    let uploadCalls = 0;
    await assert.rejects(
      publishManagedCodexToR2(dir, {
        codexVersion: '0.177.3',
        platforms: ['win32-x64'],
        componentPublicKey: 'unused',
        r2Prefix,
        client: {
          async uploadFile() {
            uploadCalls += 1;
            throw new Error('upload must not be called');
          },
        },
      }),
      /Managed Codex R2 prefix/,
      `expected prefix rejection for ${r2Prefix}`,
    );
    assert.equal(uploadCalls, 0, `expected zero S3 PUT calls for ${r2Prefix}`);
  }

  let envUploadCalls = 0;
  await assert.rejects(
    publishManagedCodexToR2(dir, {
      codexVersion: '0.177.3',
      platforms: ['win32-x64'],
      componentPublicKey: 'unused',
      env: { MANAGED_CODEX_R2_PREFIX: 'releases/v0.8.15' },
      client: {
        async uploadFile() {
          envUploadCalls += 1;
          throw new Error('upload must not be called');
        },
      },
    }),
    /Managed Codex R2 prefix/,
  );
  assert.equal(envUploadCalls, 0);
});
