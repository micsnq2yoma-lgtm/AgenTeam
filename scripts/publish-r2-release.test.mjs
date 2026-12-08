import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  IMMUTABLE_CACHE_CONTROL,
  LATEST_CACHE_CONTROL,
  publishReleaseToR2,
  signS3Request,
} from './publish-r2-release.mjs';

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'agenteam-r2-publish-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function mockRes(body, { status = 200, headers = {} } = {}) {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const textBody = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => map.get(String(name).toLowerCase()) ?? null,
    },
    async text() {
      return textBody;
    },
    async json() {
      return JSON.parse(textBody);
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

test('publishReleaseToR2 uses S3 Multipart Upload for large installers, HEAD-verifies before flipping latest.json, and GET-verifies live manifest', async (t) => {
  const dir = await scratch(t);
  const version = '0.8.5';
  const exeName = `AgenTeam_${version}_x64-setup.exe`;
  const exeBytes = Buffer.alloc(1024 * 1024 + 512, 0x41); // >1 MiB with 512 KiB test part size => 3 parts
  const sigText = 'dW50cnVzdGVkIGNvbW1lbnQ6IGZpeHR1cmU=';
  const manifest = {
    version,
    platforms: {
      'windows-x86_64': {
        signature: sigText,
        url: `https://download.agenteamhub.com/releases/v${version}/${exeName}`,
      },
    },
  };

  await writeFile(join(dir, exeName), exeBytes);
  await writeFile(join(dir, `${exeName}.sig`), `${sigText}\n`);
  await writeFile(join(dir, 'SHA256SUMS'), `deadbeef  ${exeName}\n`);
  await writeFile(join(dir, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  const events = [];
  const uploadedParts = new Map();
  let completeBody = '';
  let latestFlipped = false;

  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const parsed = new URL(url);
    events.push({ method, host: parsed.host, pathname: parsed.pathname, search: parsed.search, headers: init.headers || {} });

    if (parsed.host === 'acc123.r2.cloudflarestorage.com') {
      if (method === 'POST' && parsed.search === '?uploads=') {
        assert.equal(init.headers['cache-control'], IMMUTABLE_CACHE_CONTROL);
        return mockRes('<InitiateMultipartUploadResult><UploadId>mp-001</UploadId></InitiateMultipartUploadResult>');
      }
      if (method === 'PUT' && parsed.searchParams.has('partNumber')) {
        const partNumber = Number(parsed.searchParams.get('partNumber'));
        uploadedParts.set(partNumber, Buffer.from(init.body).length);
        return mockRes('', { headers: { etag: `"etag-part-${partNumber}"` } });
      }
      if (method === 'POST' && parsed.searchParams.get('uploadId') === 'mp-001') {
        completeBody = Buffer.from(init.body).toString('utf8');
        return mockRes('<CompleteMultipartUploadResult/>');
      }
      if (method === 'PUT' && parsed.pathname.endsWith('/releases/latest.json')) {
        assert.equal(init.headers['cache-control'], LATEST_CACHE_CONTROL);
        latestFlipped = true;
        return mockRes('', { headers: { etag: '"etag-latest"' } });
      }
      if (method === 'PUT') {
        assert.equal(init.headers['cache-control'], IMMUTABLE_CACHE_CONTROL);
        return mockRes('', { headers: { etag: '"etag-small"' } });
      }
    }

    if (parsed.host === 'download.agenteamhub.com' && method === 'HEAD') {
      // Must verify HEAD BEFORE releases/latest.json is flipped!
      assert.equal(latestFlipped, false, 'HEAD check must run before flipping releases/latest.json');
      return mockRes('', { status: 200, headers: { 'content-length': String(exeBytes.length) } });
    }

    if (parsed.host === 'download.agenteamhub.com' && method === 'GET') {
      assert.equal(latestFlipped, true, 'GET check must run after flipping releases/latest.json');
      return mockRes(manifest, { status: 200, headers: { 'content-type': 'application/json' } });
    }

    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };

  const result = await publishReleaseToR2(dir, {
    accountId: 'acc123',
    accessKeyId: 'KEYID',
    secretAccessKey: 'SECRETKEY',
    bucket: 'agenteam-downloads',
    fetchImpl,
    sleep: async () => {},
    multipartThresholdBytes: 512 * 1024,
    partSizeBytes: 512 * 1024,
    partConcurrency: 2,
  });

  assert.equal(result.version, version);
  assert.equal(result.installerBytes, exeBytes.length);
  assert.equal(result.verifiedVersion, version);
  assert.deepEqual([...uploadedParts.keys()].sort((a, b) => a - b), [1, 2, 3]);
  assert.equal(uploadedParts.get(1) + uploadedParts.get(2) + uploadedParts.get(3), exeBytes.length);
  assert.match(completeBody, /<PartNumber>1<\/PartNumber><ETag>&quot;etag-part-1&quot;<\/ETag>/);
  assert.match(completeBody, /<PartNumber>3<\/PartNumber><ETag>&quot;etag-part-3&quot;<\/ETag>/);
});

test('publishReleaseToR2 aborts multipart upload on part failure and never flips latest.json if HEAD size mismatches', async (t) => {
  const dir = await scratch(t);
  const version = '0.8.5';
  const exeName = `AgenTeam_${version}_x64-setup.exe`;
  const exeBytes = Buffer.alloc(600_000, 0x42);
  const manifest = {
    version,
    platforms: {
      'windows-x86_64': {
        signature: 'sig',
        url: `https://download.agenteamhub.com/releases/v${version}/${exeName}`,
      },
    },
  };
  await writeFile(join(dir, exeName), exeBytes);
  await writeFile(join(dir, `${exeName}.sig`), 'sig\n');
  await writeFile(join(dir, 'SHA256SUMS'), `abc  ${exeName}\n`);
  await writeFile(join(dir, 'latest.json'), JSON.stringify(manifest));

  // Case 1: Multipart upload fails on part 2 -> must call DELETE ?uploadId=... to abort
  let aborted = false;
  await assert.rejects(
    publishReleaseToR2(dir, {
      accountId: 'acc123',
      accessKeyId: 'KEYID',
      secretAccessKey: 'SECRETKEY',
      sleep: async () => {},
      multipartThresholdBytes: 200_000,
      partSizeBytes: 200_000,
      partConcurrency: 1,
      fetchImpl: async (url, init = {}) => {
        const method = (init.method || 'GET').toUpperCase();
        const parsed = new URL(url);
        if (method === 'POST' && parsed.search === '?uploads=') {
          return mockRes('<InitiateMultipartUploadResult><UploadId>abort-me</UploadId></InitiateMultipartUploadResult>');
        }
        if (method === 'PUT' && parsed.searchParams.get('partNumber') === '1') {
          return mockRes('', { headers: { etag: '"e1"' } });
        }
        if (method === 'PUT' && parsed.searchParams.get('partNumber') === '2') {
          return mockRes('Denied', { status: 403 });
        }
        if (method === 'DELETE' && parsed.searchParams.get('uploadId') === 'abort-me') {
          aborted = true;
          return mockRes('', { status: 204 });
        }
        throw new Error(`Unexpected ${method} ${url}`);
      },
    }),
    /HTTP 403/,
  );
  assert.equal(aborted, true, 'Failed multipart upload must issue AbortMultipartUpload DELETE');

  // Case 2: HEAD returns wrong Content-Length -> must abort BEFORE overwriting releases/latest.json
  let touchedLatest = false;
  await assert.rejects(
    publishReleaseToR2(dir, {
      accountId: 'acc123',
      accessKeyId: 'KEYID',
      secretAccessKey: 'SECRETKEY',
      sleep: async () => {},
      verifyAttempts: 2,
      fetchImpl: async (url, init = {}) => {
        const method = (init.method || 'GET').toUpperCase();
        const parsed = new URL(url);
        if (parsed.pathname.endsWith('/releases/latest.json')) {
          touchedLatest = true;
          return mockRes('');
        }
        if (method === 'HEAD') {
          return mockRes('', { status: 200, headers: { 'content-length': '123' } });
        }
        return mockRes('', { headers: { etag: '"ok"' } });
      },
    }),
    /HEAD verification failed/,
  );
  assert.equal(touchedLatest, false, 'Must never flip releases/latest.json when HEAD length mismatches');
});
