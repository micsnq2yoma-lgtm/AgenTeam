import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  IMMUTABLE_CACHE_CONTROL,
  LATEST_CACHE_CONTROL,
  R2S3Client,
  assertMonotonicVersion,
  publishMacosReleaseToR2,
  publishReleaseToR2,
  putConditionalBuffer,
  resolveBetaR2Config,
  sealCandidateToPrivateR2,
  signS3Request,
} from './publish-r2-release.mjs';

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'agenteam-r2-publish-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function signArtifact(dir, fileName, bytes) {
  const cli = resolve(import.meta.dirname, '../node_modules/@tauri-apps/cli/tauri.js');
  const signer = (...args) => execFileSync(process.execPath, [cli, 'signer', ...args], { stdio: 'pipe' });
  const key = join(dir, 'fixture-signing.key');
  signer('generate', '--ci', '--password', 'fixture', '--write-keys', key);
  const artifactPath = join(dir, fileName);
  await writeFile(artifactPath, bytes);
  signer('sign', '--password', 'fixture', '--private-key-path', key, artifactPath);
  const signature = (await readFile(`${artifactPath}.sig`, 'utf8')).trim();
  const pubkey = await readFile(`${key}.pub`, 'utf8');
  return { artifactPath, signature, pubkey };
}

/**
 * In-memory S3-compatible R2 + public download host. Enforces conditional
 * If-None-Match / If-Match headers so tests exercise real request headers.
 */
function createMockR2Fetch({ publicBucket = 'agenteam-downloads' } = {}) {
  const buckets = new Map();
  const requests = [];
  const multipart = new Map();
  let etagSeq = 0;
  let uploadSeq = 0;
  let aborted = false;

  function ensureBucket(name) {
    if (!buckets.has(name)) buckets.set(name, new Map());
    return buckets.get(name);
  }

  function seed(bucket, key, { body, contentType = 'application/octet-stream', cacheControl = '', etag, getEtag, headEtag } = {}) {
    const map = ensureBucket(bucket);
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body ?? '');
    const resolvedEtag = etag ?? `"etag-seed-${++etagSeq}"`;
    map.set(key, {
      body: buf,
      contentType,
      cacheControl,
      etag: resolvedEtag,
      getEtag: getEtag !== undefined ? getEtag : resolvedEtag,
      headEtag: headEtag !== undefined ? headEtag : resolvedEtag,
    });
  }

  function headersObject(headers) {
    const result = {};
    if (!headers) return result;
    if (typeof headers.forEach === 'function') {
      headers.forEach((value, key) => {
        result[String(key).toLowerCase()] = String(value);
      });
      return result;
    }
    for (const [key, value] of Object.entries(headers)) {
      result[String(key).toLowerCase()] = String(value);
    }
    return result;
  }

  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const parsed = new URL(url);
    const headers = headersObject(init.headers);
    const rawPath = parsed.pathname.split('/').filter(Boolean);
    const decodedSegments = rawPath.map((segment) => decodeURIComponent(segment));
    const body = init.body === undefined || init.body === null
      ? null
      : Buffer.isBuffer(init.body)
        ? init.body
        : Buffer.from(init.body);
    const record = {
      method,
      url: parsed.toString(),
      host: parsed.host,
      pathname: `/${decodedSegments.join('/')}`,
      search: parsed.search,
      headers,
      bodySize: body ? body.length : 0,
      ...(method === 'POST' && parsed.searchParams.has('uploadId')
        ? { bodyText: body ? body.toString('utf8') : '' }
        : {}),
    };
    requests.push(record);

    if (parsed.host === 'download.agenteamhub.com') {
      const key = decodedSegments.join('/');
      const obj = ensureBucket(publicBucket).get(key);
      if (!obj) {
        return new Response('Not Found', {
          status: 404,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      }
      const responseHeaders = {
        'content-type': obj.contentType,
        'cache-control': obj.cacheControl,
        'content-length': String(obj.body.length),
        etag: obj.etag,
      };
      if (method === 'HEAD') return new Response(null, { status: 200, headers: responseHeaders });
      if (method === 'GET') {
        return new Response(obj.body, { status: 200, headers: responseHeaders });
      }
      throw new Error(`Unexpected public method: ${method} ${url}`);
    }

    const bucket = decodedSegments[0] ?? '';
    const key = decodedSegments.slice(1).join('/');
    const map = ensureBucket(bucket);

    if (method === 'POST' && parsed.searchParams.has('uploads')) {
      if (headers['if-none-match'] === '*' && map.has(key)) {
        return new Response('Precondition Failed', { status: 412 });
      }
      const uploadId = `mp-${++uploadSeq}`;
      multipart.set(uploadId, {
        key,
        bucket,
        parts: new Map(),
        contentType: headers['content-type'] || 'application/octet-stream',
        cacheControl: headers['cache-control'] || '',
      });
      return new Response(
        `<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
        { status: 200 },
      );
    }

    if (method === 'PUT' && parsed.searchParams.has('partNumber')) {
      const uploadId = parsed.searchParams.get('uploadId');
      const upload = multipart.get(uploadId);
      if (!upload) return new Response('NoSuchUpload', { status: 404 });
      const partNumber = Number(parsed.searchParams.get('partNumber'));
      upload.parts.set(partNumber, body ?? Buffer.alloc(0));
      return new Response('', { status: 200, headers: { etag: `"etag-part-${partNumber}"` } });
    }

    if (method === 'POST' && parsed.searchParams.has('uploadId')) {
      const uploadId = parsed.searchParams.get('uploadId');
      const upload = multipart.get(uploadId);
      if (!upload) return new Response('NoSuchUpload', { status: 404 });
      if (headers['if-none-match'] === '*' && map.has(key)) {
        return new Response('Precondition Failed', { status: 412 });
      }
      const ordered = [...upload.parts.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, part]) => part);
      const full = Buffer.concat(ordered);
      const etag = `"etag-${++etagSeq}"`;
      map.set(key, {
        body: full,
        contentType: upload.contentType,
        cacheControl: upload.cacheControl,
        etag,
      });
      multipart.delete(uploadId);
      return new Response('<CompleteMultipartUploadResult/>', { status: 200, headers: { etag } });
    }

    if (method === 'DELETE' && parsed.searchParams.has('uploadId')) {
      const uploadId = parsed.searchParams.get('uploadId');
      multipart.delete(uploadId);
      aborted = true;
      return new Response('', { status: 204 });
    }

    if (method === 'GET' && parsed.searchParams.get('list-type') === '2') {
      const prefix = parsed.searchParams.get('prefix') || '';
      const keys = [...map.keys()].filter((item) => item.startsWith(prefix));
      return new Response(
        `<ListBucketResult>${keys.map((item) => `<Contents><Key>${item}</Key></Contents>`).join('')}</ListBucketResult>`,
        { status: 200 },
      );
    }

    if (method === 'PUT') {
      if (headers['if-none-match'] === '*' && map.has(key)) {
        return new Response('Precondition Failed', { status: 412 });
      }
      if (headers['if-match'] !== undefined) {
        const existing = map.get(key);
        if (!existing || /^W\//i.test(headers['if-match']) || existing.etag !== headers['if-match']) {
          return new Response('Precondition Failed', { status: 412 });
        }
      }
      const etag = `"etag-${++etagSeq}"`;
      map.set(key, {
        body: body ?? Buffer.alloc(0),
        contentType: headers['content-type'] || 'application/octet-stream',
        cacheControl: headers['cache-control'] || '',
        etag,
      });
      return new Response('', { status: 200, headers: { etag } });
    }

    if (method === 'GET' || method === 'HEAD') {
      const obj = map.get(key);
      if (!obj) return new Response('Not Found', { status: 404 });
      const selectedEtag = method === 'HEAD'
        ? (obj.headEtag !== undefined ? obj.headEtag : obj.etag)
        : (obj.getEtag !== undefined ? obj.getEtag : obj.etag);
      const responseHeaders = {
        'content-type': obj.contentType,
        'cache-control': obj.cacheControl,
        'content-length': String(obj.body.length),
        ...(selectedEtag !== null && selectedEtag !== undefined ? { etag: selectedEtag } : {}),
      };
      if (method === 'HEAD') return new Response(null, { status: 200, headers: responseHeaders });
      return new Response(obj.body, { status: 200, headers: responseHeaders });
    }

    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };

  return {
    fetchImpl,
    requests,
    seed,
    ensureBucket,
    isAborted: () => aborted,
  };
}

function manifestFor(version, artifactName, signature, baseUrl = 'https://download.agenteamhub.com/releases') {
  return {
    version,
    platforms: {
      'windows-x86_64': {
        signature,
        url: `${baseUrl}/v${version}/${artifactName}`,
      },
    },
  };
}

test('signS3Request produces deterministic AWS SigV4 authorization and canonical query ordering', () => {
  const signed = signS3Request({
    method: 'PUT',
    endpointUrl: 'https://acc123.r2.cloudflarestorage.com',
    path: '/agenteam-downloads/releases/v0.8.5/AgenTeam_0.8.5_x64-setup.exe',
    query: { uploadId: 'u-1', partNumber: '2' },
    headers: { 'content-type': 'application/octet-stream' },
    body: Buffer.from('chunk-bytes'),
    accessKeyId: 'AKIAEXAMPLE',
    secretAccessKey: 'SECRETEXAMPLE',
    date: new Date('2026-12-08T16:00:00.000Z'),
  });

  assert.equal(
    signed.url,
    'https://acc123.r2.cloudflarestorage.com/agenteam-downloads/releases/v0.8.5/AgenTeam_0.8.5_x64-setup.exe?partNumber=2&uploadId=u-1',
  );
  assert.match(
    signed.headers.authorization,
    /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/20261208\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
  );
  assert.equal(signed.headers['x-amz-date'], '20261208T160000Z');
  assert.equal(signed.headers['x-amz-content-sha256'].length, 64);
});

test('publishReleaseToR2 uses S3 Multipart Upload, conditional headers, streamed public readback before flipping latest.json', async (t) => {
  const dir = await scratch(t);
  const version = '0.8.5';
  const exeName = `AgenTeam_${version}_x64-setup.exe`;
  const exeBytes = Buffer.alloc(1024 * 1024 + 512, 0x41); // >1 MiB with 512 KiB part size => 3 parts
  const signed = await signArtifact(dir, exeName, exeBytes);
  const signature = signed.signature;
  const manifest = manifestFor(version, exeName, signature);
  const manifestRaw = `${JSON.stringify(manifest, null, 2)}\n`;
  const expectedSha = createHash('sha256').update(exeBytes).digest('hex');

  await writeFile(join(dir, 'SHA256SUMS'), `${expectedSha}  ${exeName}\n`);
  await writeFile(join(dir, 'latest.json'), manifestRaw);

  const mock = createMockR2Fetch();
  mock.seed('agenteam-downloads', 'releases/latest.json', {
    body: Buffer.from(JSON.stringify({ version: '0.8.4', platforms: {} })),
    contentType: 'application/json; charset=utf-8',
    cacheControl: LATEST_CACHE_CONTROL,
    etag: '"etag-stable"',
  });

  const result = await publishReleaseToR2(dir, {
    accountId: 'acc123',
    accessKeyId: 'KEYID',
    secretAccessKey: 'SECRETKEY-DO-NOT-LEAK',
    bucket: 'agenteam-downloads',
    pubkey: signed.pubkey,
    fetchImpl: mock.fetchImpl,
    sleep: async () => {},
    multipartThresholdBytes: 512 * 1024,
    partSizeBytes: 512 * 1024,
    partConcurrency: 2,
    verifyAttempts: 1,
  });

  assert.equal(result.version, version);
  assert.equal(result.installerBytes, exeBytes.length);
  assert.equal(result.sha256, expectedSha);
  assert.equal(result.verifiedVersion, version);
  assert.equal(result.publicReadback.signatureVerified, true);
  assert.equal(result.uploaded.length, 5);
  assert.ok(!JSON.stringify(result).includes('SECRETKEY-DO-NOT-LEAK'));
  assert.ok(!JSON.stringify(result).includes('KEYID'));

  const partRequests = mock.requests.filter(
    (request) => request.method === 'PUT' && request.search.includes('partNumber='),
  );
  assert.deepEqual(
    partRequests.map((request) => Number(new URL(request.url).searchParams.get('partNumber'))).sort((a, b) => a - b),
    [1, 2, 3],
  );
  assert.equal(partRequests.reduce((sum, request) => sum + request.bodySize, 0), exeBytes.length);

  const completeRequests = mock.requests.filter(
    (request) => request.method === 'POST' && request.search.includes('uploadId='),
  );
  assert.equal(completeRequests.length, 1);
  assert.equal(completeRequests[0].headers['if-none-match'], '*');
  assert.match(completeRequests[0].bodyText, /<PartNumber>1<\/PartNumber><ETag>&quot;etag-part-1&quot;<\/ETag>/);
  assert.match(completeRequests[0].bodyText, /<PartNumber>3<\/PartNumber><ETag>&quot;etag-part-3&quot;<\/ETag>/);

  const initRequests = mock.requests.filter(
    (request) => request.method === 'POST' && request.search.includes('uploads='),
  );
  assert.equal(initRequests.length, 1);
  assert.equal(initRequests[0].headers['if-none-match'], '*');

  const versionedPuts = mock.requests.filter(
    (request) => request.method === 'PUT'
      && request.pathname.includes(`/releases/v${version}/`)
      && !request.search.includes('partNumber='),
  );
  assert.equal(versionedPuts.length, 3);
  for (const request of versionedPuts) {
    assert.equal(request.headers['if-none-match'], '*');
    assert.equal(request.headers['if-match'], undefined);
  }

  const rootPut = mock.requests.find(
    (request) => request.method === 'PUT' && request.pathname.endsWith('/releases/latest.json'),
  );
  assert.ok(rootPut);
  assert.equal(rootPut.headers['if-match'], '"etag-stable"');
  assert.equal(rootPut.headers['if-none-match'], undefined);

  const publicArtifactGetIndex = mock.requests.findIndex(
    (request) => request.method === 'GET' && request.pathname === `/releases/v${version}/${exeName}`,
  );
  const rootPutIndex = mock.requests.indexOf(rootPut);
  assert.ok(publicArtifactGetIndex >= 0);
  assert.ok(publicArtifactGetIndex < rootPutIndex, 'public stream readback must run before root latest.json flip');

  const storedLatest = JSON.parse(
    mock.ensureBucket('agenteam-downloads').get('releases/latest.json').body.toString('utf8'),
  );
  assert.equal(storedLatest.version, version);
  assert.equal(storedLatest.platforms['windows-x86_64'].signature, signature);
});

test('publishReleaseToR2 aborts multipart upload on part failure and never flips latest.json on tampered public readback', async (t) => {
  const dir = await scratch(t);
  const version = '0.8.5';
  const exeName = `AgenTeam_${version}_x64-setup.exe`;
  const exeBytes = Buffer.alloc(600_000, 0x42);
  const signed = await signArtifact(dir, exeName, exeBytes);
  const manifest = manifestFor(version, exeName, signed.signature);
  const manifestRaw = `${JSON.stringify(manifest)}\n`;
  await writeFile(join(dir, 'SHA256SUMS'), `abc  ${exeName}\n`);
  await writeFile(join(dir, 'latest.json'), manifestRaw);

  // Case 1: Multipart upload fails on part 2 -> must call DELETE ?uploadId=... to abort
  const failingMock = createMockR2Fetch();
  const failingFetch = async (url, init = {}) => {
    const parsed = new URL(url);
    if (
      (init.method || 'GET').toUpperCase() === 'PUT'
      && parsed.searchParams.get('partNumber') === '2'
    ) {
      return new Response('Denied', { status: 403 });
    }
    return failingMock.fetchImpl(url, init);
  };
  await assert.rejects(
    publishReleaseToR2(dir, {
      accountId: 'acc123',
      accessKeyId: 'KEYID',
      secretAccessKey: 'SECRETKEY',
      pubkey: signed.pubkey,
      fetchImpl: failingFetch,
      sleep: async () => {},
      multipartThresholdBytes: 200_000,
      partSizeBytes: 200_000,
      partConcurrency: 1,
      verifyAttempts: 1,
    }),
    /HTTP 403/,
  );
  assert.equal(failingMock.isAborted(), true, 'Failed multipart upload must issue AbortMultipartUpload DELETE');

  // Case 2: Public readback returns tampered bytes -> must abort BEFORE flipping releases/latest.json
  const tamperedMock = createMockR2Fetch();
  const tamperedBytes = Buffer.from(exeBytes);
  tamperedBytes[0] ^= 0xff;
  const tamperedFetch = async (url, init = {}) => {
    const parsed = new URL(url);
    if (
      (init.method || 'GET').toUpperCase() === 'GET'
      && parsed.host === 'download.agenteamhub.com'
      && parsed.pathname === `/releases/v${version}/${exeName}`
    ) {
      return new Response(tamperedBytes, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'cache-control': IMMUTABLE_CACHE_CONTROL,
          'content-length': String(tamperedBytes.length),
        },
      });
    }
    return tamperedMock.fetchImpl(url, init);
  };
  await assert.rejects(
    publishReleaseToR2(dir, {
      accountId: 'acc123',
      accessKeyId: 'KEYID',
      secretAccessKey: 'SECRETKEY',
      pubkey: signed.pubkey,
      fetchImpl: tamperedFetch,
      sleep: async () => {},
      verifyAttempts: 1,
    }),
    /Public artifact verification failed/,
  );
  const latestPut = tamperedMock.requests.find(
    (request) => request.method === 'PUT' && request.pathname.endsWith('/releases/latest.json'),
  );
  assert.equal(latestPut, undefined, 'Must never flip releases/latest.json when streamed public bytes differ');
});

test('sealCandidateToPrivateR2 uses independent BETA_R2 credentials, readable keys, If-None-Match: * and idempotent 412 verification', async (t) => {
  const dir = await scratch(t);
  const version = '0.8.15';
  const artifactName = `AgenTeam_${version}_x64-setup.exe`;
  const exeBytes = Buffer.alloc(180_000, 0x43);
  const signed = await signArtifact(dir, artifactName, exeBytes);
  const sha256 = createHash('sha256').update(exeBytes).digest('hex');
  const releaseId = 'rel_0123456789abcdef';

  const secret = 'beta-secret-value-do-not-leak';
  const env = {
    BETA_R2_ACCOUNT_ID: 'betaacc',
    BETA_R2_BUCKET: 'agenteam-beta-private',
    BETA_R2_ACCESS_KEY_ID: 'BETAKEYID',
    BETA_R2_SECRET_ACCESS_KEY: secret,
    R2_ACCOUNT_ID: 'pubacc',
    R2_ACCESS_KEY_ID: 'PUBKEYID',
    R2_SECRET_ACCESS_KEY: 'public-secret-must-not-be-used',
  };
  const mock = createMockR2Fetch();
  const options = {
    releaseId,
    target: 'windows-x86_64',
    version,
    pubkey: signed.pubkey,
    env,
    fetchImpl: mock.fetchImpl,
    sleep: async () => {},
  };

  const summary = await sealCandidateToPrivateR2(dir, options);

  const expectedKey = `candidates/${releaseId}/windows-x86_64/${sha256}/${artifactName}`;
  assert.equal(summary.release_id, releaseId);
  assert.equal(summary.version, version);
  assert.equal(summary.sha256, sha256);
  assert.equal(summary.size_bytes, exeBytes.length);
  assert.equal(summary.artifact_key, expectedKey);
  assert.equal(summary.sig_key, `${expectedKey}.sig`);
  assert.equal(summary.artifact.uploaded, true);
  assert.equal(summary.sig.uploaded, true);
  assert.ok(!JSON.stringify(summary).includes(secret));
  assert.ok(!JSON.stringify(summary).includes('BETAKEYID'));
  assert.ok(!JSON.stringify(summary).includes('PUBKEYID'));

  const putRequests = mock.requests.filter((request) => request.method === 'PUT');
  assert.equal(putRequests.length, 2);
  for (const request of putRequests) {
    assert.equal(request.headers['if-none-match'], '*');
    assert.match(request.headers.authorization, /Credential=BETAKEYID\//);
    assert.ok(!request.headers.authorization.includes('PUBKEYID'));
  }
  assert.ok(mock.requests.every((request) => request.host === 'betaacc.r2.cloudflarestorage.com'));

  // Second seal: objects already exist -> 412 handled by reading back existing bytes + verifying signature.
  const mockSecond = createMockR2Fetch();
  mockSecond.seed('agenteam-beta-private', expectedKey, {
    body: exeBytes,
    contentType: 'application/octet-stream',
  });
  mockSecond.seed('agenteam-beta-private', `${expectedKey}.sig`, {
    body: Buffer.from(await readFile(`${signed.artifactPath}.sig`)),
    contentType: 'text/plain; charset=utf-8',
  });
  const second = await sealCandidateToPrivateR2(dir, {
    ...options,
    fetchImpl: mockSecond.fetchImpl,
  });
  assert.equal(second.artifact.uploaded, false);
  assert.equal(second.artifact.existing, true);
  assert.equal(second.sig.uploaded, false);
  assert.equal(second.sig.existing, true);
});

test('sealCandidateToPrivateR2 rejects tampered artifacts/signatures with zero private writes', async (t) => {
  const dir = await scratch(t);
  const version = '0.8.15';
  const artifactName = `AgenTeam_${version}_x64-setup.exe`;
  const signed = await signArtifact(dir, artifactName, Buffer.from('authentic installer bytes'));
  const tampered = Buffer.from('tampered installer bytes!');
  const mock = createMockR2Fetch();
  const env = {
    BETA_R2_ACCOUNT_ID: 'betaacc',
    BETA_R2_BUCKET: 'agenteam-beta-private',
    BETA_R2_ACCESS_KEY_ID: 'BETAKEYID',
    BETA_R2_SECRET_ACCESS_KEY: 'betasecret',
  };

  await writeFile(signed.artifactPath, tampered);
  await assert.rejects(
    sealCandidateToPrivateR2(dir, {
      releaseId: 'rel_0123456789abcdef',
      target: 'windows-x86_64',
      version,
      pubkey: signed.pubkey,
      env,
      fetchImpl: mock.fetchImpl,
      sleep: async () => {},
    }),
    /Invalid installer signature/,
  );
  assert.equal(mock.requests.length, 0);
});

test('resolveBetaR2Config requires independent BETA_R2_* credentials, monotonic version guard blocks downgrade/equal, and CLI direct publish requires explicit confirmation', async (t) => {
  assert.throws(
    () => resolveBetaR2Config({
      R2_ACCOUNT_ID: 'pub',
      R2_BUCKET: 'agenteam-downloads',
      R2_ACCESS_KEY_ID: 'pubkey',
      R2_SECRET_ACCESS_KEY: 'pubsecret',
    }),
    /Missing private candidate R2 credentials: BETA_R2_ACCOUNT_ID, BETA_R2_BUCKET, BETA_R2_ACCESS_KEY_ID, BETA_R2_SECRET_ACCESS_KEY/,
  );

  assert.throws(() => assertMonotonicVersion('0.8.15', '0.8.15'), /Version monotonicity violation/);
  assert.throws(() => assertMonotonicVersion('0.8.14', '0.8.15'), /Version monotonicity violation/);
  assert.throws(() => assertMonotonicVersion('0.8.010', '0.8.9'), /Invalid candidate version/);
  assert.doesNotThrow(() => assertMonotonicVersion('0.8.16', '0.8.15'));

  const dir = await scratch(t);
  const version = '0.8.5';
  const exeName = `AgenTeam_${version}_x64-setup.exe`;
  const signed = await signArtifact(dir, exeName, Buffer.from('candidate bytes for monotonic check'));
  const manifest = manifestFor(version, exeName, signed.signature);
  const manifestRaw = `${JSON.stringify(manifest)}\n`;
  await writeFile(join(dir, 'SHA256SUMS'), `sum\n`);
  await writeFile(join(dir, 'latest.json'), manifestRaw);

  const mock = createMockR2Fetch();
  mock.seed('agenteam-downloads', 'releases/latest.json', {
    body: Buffer.from(JSON.stringify({ version: '0.8.5' })),
    contentType: 'application/json; charset=utf-8',
    cacheControl: LATEST_CACHE_CONTROL,
    etag: '"etag-current"',
  });
  await assert.rejects(
    publishReleaseToR2(dir, {
      accountId: 'acc123',
      accessKeyId: 'KEYID',
      secretAccessKey: 'SECRETKEY',
      pubkey: signed.pubkey,
      fetchImpl: mock.fetchImpl,
      sleep: async () => {},
      verifyAttempts: 1,
    }),
    /Version monotonicity violation: candidate 0\.8\.5 must be strictly greater than current production 0\.8\.5/,
  );
  assert.equal(mock.requests.filter((request) => request.method === 'PUT').length, 0);

  const scriptPath = resolve(import.meta.dirname, 'publish-r2-release.mjs');
  assert.throws(
    () => {
      execFileSync(process.execPath, [scriptPath, dir], { encoding: 'utf8', stdio: 'pipe' });
    },
    (error) => {
      assert.equal(error.status, 1);
      assert.match(String(error.stderr), /Direct production publish is disabled by default/);
      assert.match(String(error.stderr), /--confirm-direct-production-publish/);
      assert.ok(!String(error.stderr).includes('SECRETKEY'));
      return true;
    },
  );
});

test('R2S3Client.getObject sends accept-encoding: identity and includes it in SigV4 SignedHeaders', async () => {
  const mock = createMockR2Fetch();
  mock.seed('agenteam-downloads', 'releases/latest.json', {
    body: Buffer.from(JSON.stringify({ version: '0.8.16', platforms: {} })),
    contentType: 'application/json; charset=utf-8',
    cacheControl: LATEST_CACHE_CONTROL,
    etag: '"d2c2f67a0e792e873ccf0dffa98394d6"',
  });

  const client = new R2S3Client({
    accountId: 'acc123',
    accessKeyId: 'KEYID',
    secretAccessKey: 'SECRETKEY',
    bucket: 'agenteam-downloads',
    fetchImpl: mock.fetchImpl,
    sleep: async () => {},
  });

  const obj = await client.getObject('releases/latest.json');
  assert.equal(obj.etag, '"d2c2f67a0e792e873ccf0dffa98394d6"');

  const getReq = mock.requests.find((r) => r.method === 'GET' && r.pathname.endsWith('/releases/latest.json'));
  assert.ok(getReq, 'expected GET request');
  assert.equal(getReq.headers['accept-encoding'], 'identity');
  assert.match(getReq.headers.authorization, /SignedHeaders=[^,]*\baccept-encoding\b/);
});

test('publishReleaseToR2 falls back to HEAD strong ETag when GET returns Weak ETag W/"..."', async (t) => {
  const dir = await scratch(t);
  const version = '0.8.17';
  const exeName = `AgenTeam_${version}_x64-setup.exe`;
  const exeBytes = Buffer.from('windows-installer-weak-etag-test');
  const signed = await signArtifact(dir, exeName, exeBytes);
  const manifest = manifestFor(version, exeName, signed.signature);
  const expectedSha = createHash('sha256').update(exeBytes).digest('hex');

  await writeFile(join(dir, 'SHA256SUMS'), `${expectedSha}  ${exeName}\n`);
  await writeFile(join(dir, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  const strongEtag = '"d2c2f67a0e792e873ccf0dffa98394d6"';
  const weakEtag = `W/${strongEtag}`;
  const mock = createMockR2Fetch();
  mock.seed('agenteam-downloads', 'releases/latest.json', {
    body: Buffer.from(JSON.stringify({ version: '0.8.16', platforms: {} })),
    contentType: 'application/json; charset=utf-8',
    cacheControl: LATEST_CACHE_CONTROL,
    etag: strongEtag,
    getEtag: weakEtag,
    headEtag: strongEtag,
  });

  await publishReleaseToR2(dir, {
    accountId: 'acc123',
    accessKeyId: 'KEYID',
    secretAccessKey: 'SECRETKEY',
    pubkey: signed.pubkey,
    fetchImpl: mock.fetchImpl,
    sleep: async () => {},
    verifyAttempts: 1,
  });

  const s3Get = mock.requests.find(
    (r) => r.host === 'acc123.r2.cloudflarestorage.com' && r.method === 'GET' && r.pathname.endsWith('/releases/latest.json'),
  );
  const s3Head = mock.requests.find(
    (r) => r.host === 'acc123.r2.cloudflarestorage.com' && r.method === 'HEAD' && r.pathname.endsWith('/releases/latest.json'),
  );
  const s3Put = mock.requests.find(
    (r) => r.host === 'acc123.r2.cloudflarestorage.com' && r.method === 'PUT' && r.pathname.endsWith('/releases/latest.json'),
  );
  assert.ok(s3Get, 'expected S3 GET for releases/latest.json');
  assert.equal(s3Get.headers['accept-encoding'], 'identity');
  assert.ok(s3Head, 'expected S3 HEAD fallback when GET returned Weak ETag');
  assert.ok(s3Put, 'expected S3 PUT for releases/latest.json');
  assert.equal(s3Put.headers['if-match'], strongEtag);
  assert.ok(!/^W\//i.test(s3Put.headers['if-match']), 'If-Match must never send Weak ETag');
});

test('publishMacosReleaseToR2 falls back to HEAD strong ETag when GET returns Weak ETag W/"..."', async (t) => {
  const dir = await scratch(t);
  const version = '0.8.17';
  const dmgName = `AgenTeam_${version}_aarch64.dmg`;
  const tarName = `AgenTeam_${version}_aarch64.app.tar.gz`;
  const dmgBytes = Buffer.from('macos-dmg-bytes');
  const tarBytes = Buffer.from('macos-tar-bytes');
  await writeFile(join(dir, dmgName), dmgBytes);
  const signedTar = await signArtifact(dir, tarName, tarBytes);
  const dmgSha = createHash('sha256').update(dmgBytes).digest('hex');
  const tarSha = createHash('sha256').update(tarBytes).digest('hex');
  const manifest = {
    version,
    platforms: {
      'darwin-aarch64': {
        signature: signedTar.signature,
        url: `https://download.agenteamhub.com/releases/v${version}/${tarName}`,
      },
    },
  };
  await writeFile(join(dir, 'SHA256SUMS.macos'), `${dmgSha}  ${dmgName}\n${tarSha}  ${tarName}\n`);
  await writeFile(join(dir, 'latest-macos.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  const strongEtag = '"abc1234567890def"';
  const weakEtag = `W/${strongEtag}`;
  const mock = createMockR2Fetch();
  mock.seed('agenteam-downloads', 'releases/latest-macos.json', {
    body: Buffer.from(JSON.stringify({ version: '0.8.16', platforms: {} })),
    contentType: 'application/json; charset=utf-8',
    cacheControl: LATEST_CACHE_CONTROL,
    etag: strongEtag,
    getEtag: weakEtag,
    headEtag: strongEtag,
  });

  await publishMacosReleaseToR2(dir, {
    accountId: 'acc123',
    accessKeyId: 'KEYID',
    secretAccessKey: 'SECRETKEY',
    pubkey: signedTar.pubkey,
    fetchImpl: mock.fetchImpl,
    sleep: async () => {},
    verifyAttempts: 1,
  });

  const s3Head = mock.requests.find(
    (r) => r.host === 'acc123.r2.cloudflarestorage.com' && r.method === 'HEAD' && r.pathname.endsWith('/releases/latest-macos.json'),
  );
  const s3Put = mock.requests.find(
    (r) => r.host === 'acc123.r2.cloudflarestorage.com' && r.method === 'PUT' && r.pathname.endsWith('/releases/latest-macos.json'),
  );
  assert.ok(s3Head, 'expected S3 HEAD fallback for latest-macos.json');
  assert.ok(s3Put, 'expected S3 PUT for latest-macos.json');
  assert.equal(s3Put.headers['if-match'], strongEtag);
});

test('publishReleaseToR2 fails closed with 0 PUTs when both GET and HEAD return Weak ETag or empty ETag', async (t) => {
  const dir = await scratch(t);
  const version = '0.8.17';
  const exeName = `AgenTeam_${version}_x64-setup.exe`;
  const exeBytes = Buffer.from('windows-installer-fail-closed');
  const signed = await signArtifact(dir, exeName, exeBytes);
  const manifest = manifestFor(version, exeName, signed.signature);
  const expectedSha = createHash('sha256').update(exeBytes).digest('hex');

  await writeFile(join(dir, 'SHA256SUMS'), `${expectedSha}  ${exeName}\n`);
  await writeFile(join(dir, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  for (const scenario of [
    { name: 'both-weak', getEtag: 'W/"weak-etag"', headEtag: 'W/"weak-etag"', pattern: /Weak ETag/i },
    { name: 'both-empty', getEtag: '', headEtag: '', pattern: /ETag/i },
  ]) {
    const mock = createMockR2Fetch();
    mock.seed('agenteam-downloads', 'releases/latest.json', {
      body: Buffer.from(JSON.stringify({ version: '0.8.16', platforms: {} })),
      contentType: 'application/json; charset=utf-8',
      cacheControl: LATEST_CACHE_CONTROL,
      etag: '"unused"',
      getEtag: scenario.getEtag,
      headEtag: scenario.headEtag,
    });

    await assert.rejects(
      publishReleaseToR2(dir, {
        accountId: 'acc123',
        accessKeyId: 'KEYID',
        secretAccessKey: 'SECRETKEY',
        pubkey: signed.pubkey,
        fetchImpl: mock.fetchImpl,
        sleep: async () => {},
        verifyAttempts: 1,
      }),
      scenario.pattern,
      `scenario ${scenario.name} should fail closed`,
    );
    assert.equal(
      mock.requests.filter((r) => r.method === 'PUT').length,
      0,
      `scenario ${scenario.name} must issue 0 PUT requests`,
    );
  }
});

test('putConditionalBuffer and R2S3Client.putObjectBuffer reject Weak ETag before any network request', async () => {
  const mock = createMockR2Fetch();
  const client = new R2S3Client({
    accountId: 'acc123',
    accessKeyId: 'KEYID',
    secretAccessKey: 'SECRETKEY',
    bucket: 'agenteam-downloads',
    fetchImpl: mock.fetchImpl,
    sleep: async () => {},
  });

  await assert.rejects(
    client.putObjectBuffer('releases/latest.json', Buffer.from('{}'), {
      ifMatch: 'W/"d2c2f67a0e792e873ccf0dffa98394d6"',
    }),
    /Weak ETag/i,
  );
  await assert.rejects(
    putConditionalBuffer({
      client,
      key: 'releases/latest.json',
      buffer: Buffer.from('{}'),
      ifMatch: 'W/"d2c2f67a0e792e873ccf0dffa98394d6"',
    }),
    /Weak ETag/i,
  );
  assert.equal(mock.requests.length, 0, 'low-level Weak ETag guard must fail before issuing any HTTP request');
});

test('publishReleaseToR2 preserves and verifies top-level notes field in latest.json', async (t) => {
  const dir = await scratch(t);
  const version = '0.8.20';
  const exeName = `AgenTeam_${version}_x64-setup.exe`;
  const exeBytes = Buffer.from('signed-windows-installer-with-notes');
  const signed = await signArtifact(dir, exeName, exeBytes);
  await writeFile(join(dir, 'SHA256SUMS'), 'deadbeef  fixture\n', 'utf8');
  const expectedNotes = '### 新增\n- 支持版本更新说明与跳过版本';
  const manifest = {
    version,
    notes: expectedNotes,
    platforms: {
      'windows-x86_64': {
        signature: signed.signature,
        url: `https://download.agenteamhub.com/releases/v${version}/${exeName}`,
      },
    },
  };
  await writeFile(join(dir, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  const mock = createMockR2Fetch();
  const result = await publishReleaseToR2(dir, {
    accountId: 'acc123',
    accessKeyId: 'KEYID',
    secretAccessKey: 'SECRETKEY',
    pubkey: signed.pubkey,
    fetchImpl: mock.fetchImpl,
    sleep: async () => {},
    verifyAttempts: 1,
  });
  assert.equal(result.version, version);
  const published = JSON.parse(
    mock.ensureBucket('agenteam-downloads').get('releases/latest.json').body.toString('utf8'),
  );
  assert.equal(published.notes, expectedNotes);
});
