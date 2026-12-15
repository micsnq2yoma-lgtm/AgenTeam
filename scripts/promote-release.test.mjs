import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { LATEST_CACHE_CONTROL, IMMUTABLE_CACHE_CONTROL } from './publish-r2-release.mjs';
import { promoteRelease } from './promote-release.mjs';

const PUBLIC_BUCKET = 'agenteam-downloads';
const PRIVATE_BUCKET = 'agenteam-beta-private';
const PUBLIC_BUCKET_URL = 'https://download.agenteamhub.com/releases';

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'agenteam-promote-test-'));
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

function createPromoteMockFetch() {
  const buckets = new Map();
  const requests = [];
  const events = [];
  const multipart = new Map();
  let etagSeq = 0;
  let uploadSeq = 0;

  function ensureBucket(name) {
    if (!buckets.has(name)) buckets.set(name, new Map());
    return buckets.get(name);
  }

  function seed(bucket, key, { body, contentType = 'application/octet-stream', cacheControl = '', etag, getEtag, headEtag } = {}) {
    const map = ensureBucket(bucket);
    const resolvedEtag = etag ?? `"etag-seed-${++etagSeq}"`;
    map.set(key, {
      body: Buffer.isBuffer(body) ? body : Buffer.from(body ?? ''),
      contentType,
      cacheControl,
      etag: resolvedEtag,
      getEtag: getEtag !== undefined ? getEtag : resolvedEtag,
      headEtag: headEtag !== undefined ? headEtag : resolvedEtag,
    });
  }

  function normalizeHeaders(headers) {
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
    const headers = normalizeHeaders(init.headers);
    const decoded = parsed.pathname.split('/').filter(Boolean).map((segment) => decodeURIComponent(segment));
    const body = init.body === undefined || init.body === null
      ? null
      : Buffer.isBuffer(init.body)
        ? init.body
        : Buffer.from(init.body);
    const request = {
      method,
      url: parsed.toString(),
      host: parsed.host,
      pathname: `/${decoded.join('/')}`,
      search: parsed.search,
      headers,
      bodySize: body ? body.length : 0,
    };
    requests.push(request);
    events.push({ type: 'request', method, host: parsed.host, pathname: request.pathname, search: parsed.search });

    if (parsed.host === 'download.agenteamhub.com') {
      const key = decoded.join('/');
      const obj = ensureBucket(PUBLIC_BUCKET).get(key);
      if (!obj) return new Response('Not Found', { status: 404 });
      const responseHeaders = {
        'content-type': obj.contentType,
        'cache-control': obj.cacheControl,
        'content-length': String(obj.body.length),
        etag: obj.etag,
      };
      if (method === 'HEAD') return new Response(null, { status: 200, headers: responseHeaders });
      if (method === 'GET') return new Response(obj.body, { status: 200, headers: responseHeaders });
      throw new Error(`Unexpected public method: ${method} ${url}`);
    }

    const bucket = decoded[0] ?? '';
    const key = decoded.slice(1).join('/');
    const map = ensureBucket(bucket);

    if (method === 'POST' && parsed.searchParams.has('uploads')) {
      if (headers['if-none-match'] === '*' && map.has(key)) {
        return new Response('Precondition Failed', { status: 412 });
      }
      const uploadId = `mp-${++uploadSeq}`;
      multipart.set(uploadId, {
        key,
        parts: new Map(),
        contentType: headers['content-type'],
        cacheControl: headers['cache-control'],
      });
      return new Response(
        `<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
        { status: 200 },
      );
    }
    if (method === 'PUT' && parsed.searchParams.has('partNumber')) {
      const upload = multipart.get(parsed.searchParams.get('uploadId'));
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
      const full = Buffer.concat(
        [...upload.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, part]) => part),
      );
      const etag = `"etag-${++etagSeq}"`;
      map.set(key, {
        body: full,
        contentType: upload.contentType || 'application/octet-stream',
        cacheControl: upload.cacheControl || '',
        etag,
      });
      multipart.delete(uploadId);
      return new Response('<CompleteMultipartUploadResult/>', { status: 200, headers: { etag } });
    }
    if (method === 'DELETE' && parsed.searchParams.has('uploadId')) {
      multipart.delete(parsed.searchParams.get('uploadId'));
      return new Response('', { status: 204 });
    }

    if (method === 'GET' && parsed.searchParams.get('list-type') === '2') {
      const prefix = parsed.searchParams.get('prefix') || '';
      const delimiter = parsed.searchParams.get('delimiter') || '';
      const prefixes = new Set();
      const contents = [];
      for (const item of map.keys()) {
        if (!item.startsWith(prefix)) continue;
        if (delimiter) {
          const remainder = item.slice(prefix.length);
          const index = remainder.indexOf(delimiter);
          if (index >= 0) {
            prefixes.add(`${prefix}${remainder.slice(0, index + delimiter.length)}`);
            continue;
          }
        }
        contents.push(item);
      }
      const xml = `<ListBucketResult>${[...prefixes].map((p) => `<CommonPrefixes><Prefix>${p}</Prefix></CommonPrefixes>`).join('')}${contents.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`;
      return new Response(xml, { status: 200 });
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

  return { fetchImpl, requests, events, seed, ensureBucket };
}

function createEnv(overrides = {}) {
  return {
    BETA_R2_ACCOUNT_ID: 'betaacc',
    BETA_R2_BUCKET: PRIVATE_BUCKET,
    BETA_R2_ACCESS_KEY_ID: 'BETAKEYID',
    BETA_R2_SECRET_ACCESS_KEY: 'BETA-SECRET-DO-NOT-LEAK',
    R2_ACCOUNT_ID: 'pubacc',
    R2_BUCKET: PUBLIC_BUCKET,
    R2_ACCESS_KEY_ID: 'PUBKEYID',
    R2_SECRET_ACCESS_KEY: 'PUB-SECRET-DO-NOT-LEAK',
    ...overrides,
  };
}

async function seedCandidate(mock, signed, { releaseId, target, sha256, artifactName, signature }) {
  const key = `candidates/${releaseId}/${target}/${sha256}/${artifactName}`;
  const bytes = await readFile(signed.artifactPath);
  mock.seed(PRIVATE_BUCKET, key, { body: bytes, contentType: 'application/octet-stream' });
  mock.seed(PRIVATE_BUCKET, `${key}.sig`, {
    body: Buffer.from(signature),
    contentType: 'text/plain; charset=utf-8',
  });
  return key;
}

test('promoteRelease promotes sealed candidate with conditional writes, public readback ordering, Hub callback and zero secret leakage', async (t) => {
  const dir = await scratch(t);
  const releaseId = 'rel_abcdef0123456789';
  const target = 'windows-x86_64';
  const version = '0.8.16';
  const artifactName = `AgenTeam_${version}_x64-setup.exe`;
  const bytes = Buffer.alloc(220_000, 0x51);
  const signed = await signArtifact(dir, artifactName, bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');

  const mock = createPromoteMockFetch();
  await seedCandidate(mock, signed, {
    releaseId,
    target,
    version,
    sha256,
    artifactName,
    signature: signed.signature,
  });
  mock.seed(PUBLIC_BUCKET, 'releases/latest.json', {
    body: Buffer.from(JSON.stringify({ version: '0.8.15', platforms: {} })),
    contentType: 'application/json; charset=utf-8',
    cacheControl: LATEST_CACHE_CONTROL,
    etag: '"etag-prev"',
  });

  const hubRequests = [];
  const adminToken = 'ADMIN-SECRET-TOKEN-DO-NOT-LEAK';
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.host === 'hub.example') {
      const record = {
        method: (init.method || 'GET').toUpperCase(),
        pathname: parsed.pathname,
        headers: init.headers,
        body: init.body ? String(init.body) : null,
      };
      hubRequests.push(record);
      mock.events.push({ type: 'hub' });
      return new Response(
        JSON.stringify({
          status: 'PROMOTED',
          release_id: releaseId,
          promoted_at: '2026-12-15T01:00:00Z',
          promoted_by: 'release-bot',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return mock.fetchImpl(url, init);
  };

  // Omit sha256 so promote discovers the unique sealed digest via listing.
  const summary = await promoteRelease({
    releaseId,
    target,
    version,
    pubkey: signed.pubkey,
    env: createEnv({
      DESKTOP_RELEASE_ADMIN_TOKEN: adminToken,
      PUBLISHER_TOKEN: 'pt_NEVER_READ_THIS_TOKEN',
    }),
    fetchImpl,
    sleep: async () => {},
    verifyAttempts: 1,
    hubUrl: 'https://hub.example',
    promotedBy: 'release-bot',
  });

  assert.equal(summary.dryRun, false);
  assert.equal(summary.releaseId, releaseId);
  assert.equal(summary.version, version);
  assert.equal(summary.sha256, sha256);
  assert.equal(summary.size_bytes, bytes.length);
  assert.equal(summary.artifactUrl, `${PUBLIC_BUCKET_URL}/v${version}/${artifactName}`);
  assert.equal(summary.manifestUrl, `${PUBLIC_BUCKET_URL}/latest.json`);
  assert.equal(summary.verifiedVersion, version);
  assert.equal(summary.publicReadback.signatureVerified, true);
  assert.equal(summary.publicSigReadback.signatureVerified, undefined);
  assert.equal(summary.uploaded.length, 4);
  assert.equal(summary.hubPromote.status, 'PROMOTED');
  assert.equal(summary.hubPromote.release_id, releaseId);
  assert.equal(summary.hubPromote.url, `https://hub.example/v1/desktop-updates/admin/candidates/${releaseId}/promote`);

  const summaryJson = JSON.stringify(summary);
  for (const secret of [
    'BETA-SECRET-DO-NOT-LEAK',
    'PUB-SECRET-DO-NOT-LEAK',
    'BETAKEYID',
    'PUBKEYID',
    adminToken,
    'pt_NEVER_READ_THIS_TOKEN',
  ]) {
    assert.ok(!summaryJson.includes(secret), `Summary must not leak ${secret}`);
  }

  // Private reads use BETA_R2 credentials only; public writes use public R2 credentials only.
  const betaReads = mock.requests.filter((request) => request.host === 'betaacc.r2.cloudflarestorage.com');
  assert.equal(betaReads.length, 3, 'list + download + sig read');
  for (const request of betaReads) {
    assert.equal(request.method, 'GET');
    assert.match(request.headers.authorization, /Credential=BETAKEYID\//);
  }

  const publicWrites = mock.requests.filter(
    (request) => request.host === 'pubacc.r2.cloudflarestorage.com'
      && ['PUT', 'POST', 'DELETE'].includes(request.method),
  );
  const versionedPuts = publicWrites.filter((request) => request.pathname.includes(`/releases/v${version}/`));
  assert.equal(versionedPuts.length, 3);
  for (const request of versionedPuts) {
    assert.equal(request.method, 'PUT');
    assert.equal(request.headers['if-none-match'], '*');
    assert.equal(request.headers['if-match'], undefined);
    assert.equal(request.headers['cache-control'], IMMUTABLE_CACHE_CONTROL);
    assert.match(request.headers.authorization, /Credential=PUBKEYID\//);
  }
  const rootPut = publicWrites.find(
    (request) => request.pathname.endsWith('/releases/latest.json'),
  );
  assert.ok(rootPut);
  assert.equal(rootPut.headers['if-match'], '"etag-prev"');
  assert.equal(rootPut.headers['if-none-match'], undefined);
  assert.equal(rootPut.headers['cache-control'], LATEST_CACHE_CONTROL);

  const artifactReadbackIndex = mock.events.findIndex(
    (event) => event.type === 'request'
      && event.method === 'GET'
      && event.host === 'download.agenteamhub.com'
      && event.pathname === `/releases/v${version}/${artifactName}`,
  );
  const manifestReadbackIndex = mock.events.findIndex(
    (event) => event.type === 'request'
      && event.method === 'GET'
      && event.host === 'download.agenteamhub.com'
      && event.pathname === '/releases/latest.json',
  );
  const rootPutIndex = mock.events.findIndex(
    (event) => event.type === 'request'
      && event.method === 'PUT'
      && event.pathname.endsWith('/releases/latest.json'),
  );
  const hubIndex = mock.events.findIndex((event) => event.type === 'hub');
  assert.ok(artifactReadbackIndex >= 0 && artifactReadbackIndex < rootPutIndex, 'readback before root flip');
  assert.ok(rootPutIndex < manifestReadbackIndex, 'post-flip manifest readback');
  assert.ok(manifestReadbackIndex < hubIndex, 'Hub callback runs after public verification');

  assert.equal(hubRequests.length, 1);
  assert.equal(hubRequests[0].method, 'POST');
  assert.equal(
    hubRequests[0].pathname,
    `/v1/desktop-updates/admin/candidates/${releaseId}/promote`,
  );
  assert.equal(hubRequests[0].headers.authorization, `Bearer ${adminToken}`);
  assert.deepEqual(JSON.parse(hubRequests[0].body), { promoted_by: 'release-bot' });

  const storedLatest = JSON.parse(
    mock.ensureBucket(PUBLIC_BUCKET).get('releases/latest.json').body.toString('utf8'),
  );
  assert.equal(storedLatest.version, version);
  assert.equal(storedLatest.platforms['windows-x86_64'].signature, signed.signature);
  assert.equal(
    storedLatest.platforms['windows-x86_64'].url,
    `${PUBLIC_BUCKET_URL}/v${version}/${artifactName}`,
  );
});

test('promoteRelease --dry-run verifies candidate and reads manifest with zero public writes or Hub callback', async (t) => {
  const dir = await scratch(t);
  const releaseId = 'rel_abcdef0123456789';
  const target = 'windows-x86_64';
  const version = '0.8.16';
  const artifactName = `AgenTeam_${version}_x64-setup.exe`;
  const bytes = Buffer.alloc(4096, 0x52);
  const signed = await signArtifact(dir, artifactName, bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');

  const mock = createPromoteMockFetch();
  await seedCandidate(mock, signed, {
    releaseId,
    target,
    version,
    sha256,
    artifactName,
    signature: signed.signature,
  });
  mock.seed(PUBLIC_BUCKET, 'releases/latest.json', {
    body: Buffer.from(JSON.stringify({ version: '0.8.15' })),
    contentType: 'application/json; charset=utf-8',
    cacheControl: LATEST_CACHE_CONTROL,
    etag: '"etag-prev"',
  });
  const hubCalls = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.host === 'hub.example') {
      hubCalls.push(url);
      return new Response(JSON.stringify({ status: 'PROMOTED' }), { status: 200 });
    }
    return mock.fetchImpl(url, init);
  };

  const summary = await promoteRelease({
    releaseId,
    target,
    version,
    sha256,
    pubkey: signed.pubkey,
    env: createEnv({ DESKTOP_RELEASE_ADMIN_TOKEN: 'admin-token' }),
    fetchImpl,
    sleep: async () => {},
    verifyAttempts: 1,
    dryRun: true,
    hubUrl: 'https://hub.example',
  });

  assert.equal(summary.dryRun, true);
  assert.equal(summary.previousVersion, '0.8.15');
  assert.equal(summary.previous_etag, '"etag-prev"');
  assert.equal(summary.signatureVerified, true);
  assert.equal(summary.artifact_url, `${PUBLIC_BUCKET_URL}/v${version}/${artifactName}`);
  assert.equal(hubCalls.length, 0);

  const publicRequests = mock.requests.filter(
    (request) => request.host === 'pubacc.r2.cloudflarestorage.com' || request.host === 'download.agenteamhub.com',
  );
  assert.equal(publicRequests.length, 1, 'only GET of current manifest');
  assert.equal(publicRequests[0].method, 'GET');
  assert.equal(publicRequests[0].pathname, `/agenteam-downloads/releases/latest.json`);
  assert.equal(
    mock.ensureBucket(PUBLIC_BUCKET).get('releases/latest.json').body.toString('utf8'),
    JSON.stringify({ version: '0.8.15' }),
  );
});

test('promoteRelease first release on macOS uses If-None-Match: * on latest-macos.json and never touches Windows manifest', async (t) => {
  const dir = await scratch(t);
  const releaseId = 'rel_0123456789abcdef';
  const target = 'darwin-aarch64';
  const version = '0.8.16';
  const artifactName = `AgenTeam_${version}_aarch64.app.tar.gz`;
  const bytes = Buffer.alloc(4096, 0x53);
  const signed = await signArtifact(dir, artifactName, bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');

  const mock = createPromoteMockFetch();
  await seedCandidate(mock, signed, {
    releaseId,
    target,
    version,
    sha256,
    artifactName,
    signature: signed.signature,
  });
  const summary = await promoteRelease({
    releaseId,
    target,
    version,
    sha256,
    pubkey: signed.pubkey,
    env: createEnv(),
    fetchImpl: mock.fetchImpl,
    sleep: async () => {},
    verifyAttempts: 1,
  });

  assert.equal(summary.target, target);
  assert.equal(summary.manifestUrl, `${PUBLIC_BUCKET_URL}/latest-macos.json`);
  assert.equal(summary.artifactUrl, `${PUBLIC_BUCKET_URL}/v${version}/${artifactName}`);
  assert.equal(summary.verifiedVersion, version);

  const versionedPuts = mock.requests.filter(
    (request) => request.method === 'PUT' && request.pathname.includes(`/releases/v${version}/`),
  );
  assert.equal(versionedPuts.length, 3);
  for (const request of versionedPuts) {
    assert.equal(request.headers['if-none-match'], '*');
  }
  const artifactPut = versionedPuts.find((request) => request.pathname.endsWith(artifactName));
  assert.equal(artifactPut.headers['content-type'], 'application/gzip');

  const rootPut = mock.requests.find(
    (request) => request.method === 'PUT' && request.pathname.endsWith('/releases/latest-macos.json'),
  );
  assert.ok(rootPut);
  assert.equal(rootPut.headers['if-none-match'], '*');
  assert.equal(rootPut.headers['if-match'], undefined);

  const publicBucket = mock.ensureBucket(PUBLIC_BUCKET);
  assert.equal(publicBucket.has('releases/latest.json'), false);
  assert.equal(publicBucket.has(`releases/v${version}/latest.json`), false);
  const stored = JSON.parse(publicBucket.get('releases/latest-macos.json').body.toString('utf8'));
  assert.equal(stored.version, version);
  assert.ok(stored.platforms['darwin-aarch64']);
  assert.equal(stored.platforms['windows-x86_64'], undefined);
});

test('promoteRelease rejects strict input violations, bad SHA, tampered candidate/signature and monotonicity before any public write', async (t) => {
  const dir = await scratch(t);
  const releaseId = 'rel_abcdef0123456789';
  const target = 'windows-x86_64';
  const version = '0.8.16';
  const artifactName = `AgenTeam_${version}_x64-setup.exe`;
  const bytes = Buffer.alloc(2048, 0x54);
  const signed = await signArtifact(dir, artifactName, bytes);
  const authenticSha = createHash('sha256').update(bytes).digest('hex');

  const baseEnv = createEnv();

  // Strict input validation happens before any network call.
  for (const [override, pattern] of [
    [{ target: 'linux-x86_64' }, /Unsupported release target/i],
    [{ version: 'v0.8.16' }, /Invalid/],
    [{ version: '0.8.16-beta.1' }, /Invalid/],
    [{ version: '0.8.016' }, /Invalid|leading zero/i],
    [{ releaseId: 'rel_short' }, /Invalid release_id|release_id/i],
    [{ releaseId: 'rel_ABCDEF0123456789' }, /Invalid release_id|release_id/i],
    [{ sha256: 'ABCDEF' }, /Invalid sha256/],
    [{ sha256: authenticSha.toUpperCase() }, /Invalid sha256/],
  ]) {
    const mock = createPromoteMockFetch();
    await assert.rejects(
      promoteRelease({
        releaseId,
        target,
        version,
        sha256: authenticSha,
        pubkey: signed.pubkey,
        env: baseEnv,
        fetchImpl: mock.fetchImpl,
        sleep: async () => {},
        ...override,
      }),
      pattern,
    );
    assert.equal(mock.requests.length, 0, `validation failure should not issue requests: ${JSON.stringify(override)}`);
  }

  // SHA mismatch: private object bytes differ from requested expected sha.
  {
    const mock = createPromoteMockFetch();
    const wrongSha = createHash('sha256').update(Buffer.from('different bytes')).digest('hex');
    const key = `candidates/${releaseId}/${target}/${wrongSha}/${artifactName}`;
    mock.seed(PRIVATE_BUCKET, key, { body: bytes, contentType: 'application/octet-stream' });
    mock.seed(PRIVATE_BUCKET, `${key}.sig`, { body: Buffer.from(signed.signature) });
    await assert.rejects(
      promoteRelease({
        releaseId,
        target,
        version,
        sha256: wrongSha,
        pubkey: signed.pubkey,
        env: baseEnv,
        fetchImpl: mock.fetchImpl,
        sleep: async () => {},
        verifyAttempts: 1,
      }),
      /Private candidate SHA-256 mismatch/,
    );
    assert.equal(mock.requests.filter((r) => r.method !== 'GET').length, 0);
    assert.equal(mock.requests.filter((r) => r.host === 'pubacc.r2.cloudflarestorage.com').length, 0);
  }

  // Tampered private artifact: bytes match expected SHA but Minisign signature belongs to original bytes.
  {
    const mock = createPromoteMockFetch();
    const tampered = Buffer.from(bytes);
    tampered[10] ^= 0xff;
    const tamperedSha = createHash('sha256').update(tampered).digest('hex');
    const key = `candidates/${releaseId}/${target}/${tamperedSha}/${artifactName}`;
    mock.seed(PRIVATE_BUCKET, key, { body: tampered, contentType: 'application/octet-stream' });
    mock.seed(PRIVATE_BUCKET, `${key}.sig`, { body: Buffer.from(signed.signature) });
    mock.seed(PUBLIC_BUCKET, 'releases/latest.json', {
      body: Buffer.from(JSON.stringify({ version: '0.8.15' })),
      contentType: 'application/json; charset=utf-8',
      etag: '"etag-prev"',
    });
    await assert.rejects(
      promoteRelease({
        releaseId,
        target,
        version,
        sha256: tamperedSha,
        pubkey: signed.pubkey,
        env: baseEnv,
        fetchImpl: mock.fetchImpl,
        sleep: async () => {},
        verifyAttempts: 1,
      }),
      /Candidate signature verification failed/,
    );
    assert.equal(
      mock.requests.filter((r) => r.host === 'pubacc.r2.cloudflarestorage.com' || r.method === 'PUT').length,
      0,
      'signature failure must abort before any public write',
    );
  }

  // Monotonicity: equal and lower versions are blocked before any public write.
  for (const currentVersion of ['0.8.16', '0.8.17']) {
    const mock = createPromoteMockFetch();
    await seedCandidate(mock, signed, {
      releaseId,
      target,
      version,
      sha256: authenticSha,
      artifactName,
      signature: signed.signature,
    });
    mock.seed(PUBLIC_BUCKET, 'releases/latest.json', {
      body: Buffer.from(JSON.stringify({ version: currentVersion })),
      contentType: 'application/json; charset=utf-8',
      etag: '"etag-prev"',
    });
    await assert.rejects(
      promoteRelease({
        releaseId,
        target,
        version,
        sha256: authenticSha,
        pubkey: signed.pubkey,
        env: baseEnv,
        fetchImpl: mock.fetchImpl,
        sleep: async () => {},
        verifyAttempts: 1,
      }),
      new RegExp(`Version monotonicity violation: candidate ${version.replace(/\./g, '\\.')} must be strictly greater than current production ${currentVersion.replace(/\./g, '\\.')}`),
    );
    assert.equal(
      mock.requests.filter((r) => r.host === 'pubacc.r2.cloudflarestorage.com' && r.method !== 'GET').length,
      0,
      'monotonicity violation must not write public objects',
    );
  }
});

test('promoteRelease rejects pt_ admin tokens, never reads publisher tokens, and surfaces 412 root conflicts without overwriting latest.json', async (t) => {
  const dir = await scratch(t);
  const releaseId = 'rel_abcdef0123456789';
  const target = 'windows-x86_64';
  const version = '0.8.16';
  const artifactName = `AgenTeam_${version}_x64-setup.exe`;
  const bytes = Buffer.alloc(2048, 0x55);
  const signed = await signArtifact(dir, artifactName, bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');

  // pt_ PublisherToken is forbidden even if explicitly provided as DESKTOP_RELEASE_ADMIN_TOKEN.
  {
    const mock = createPromoteMockFetch();
    await seedCandidate(mock, signed, {
      releaseId,
      target,
      version,
      sha256,
      artifactName,
      signature: signed.signature,
    });
    await assert.rejects(
      promoteRelease({
        releaseId,
        target,
        version,
        sha256,
        pubkey: signed.pubkey,
        env: createEnv({ DESKTOP_RELEASE_ADMIN_TOKEN: 'pt_forbidden_token' }),
        fetchImpl: mock.fetchImpl,
        sleep: async () => {},
        hubUrl: 'https://hub.example',
      }),
      /Refusing to use pt_ PublisherToken/,
    );
    assert.equal(mock.requests.length, 0);
  }

  // Missing DESKTOP_RELEASE_ADMIN_TOKEN must fail even when PUBLISHER_TOKEN / HUB_PUBLISHER_TOKEN are set.
  {
    const mock = createPromoteMockFetch();
    await assert.rejects(
      promoteRelease({
        releaseId,
        target,
        version,
        sha256,
        pubkey: signed.pubkey,
        env: createEnv({
          PUBLISHER_TOKEN: 'pt_should_not_be_read',
          AGENTEAM_PUBLISHER_TOKEN: 'pt_also_not_read',
        }),
        fetchImpl: mock.fetchImpl,
        sleep: async () => {},
        hubUrl: 'https://hub.example',
      }),
      /Missing DESKTOP_RELEASE_ADMIN_TOKEN/,
    );
    assert.equal(mock.requests.length, 0);
  }

  // 412 conflict on root latest.json must throw and leave previous manifest untouched.
  {
    const mock = createPromoteMockFetch();
    await seedCandidate(mock, signed, {
      releaseId,
      target,
      version,
      sha256,
      artifactName,
      signature: signed.signature,
    });
    const originalLatest = JSON.stringify({ version: '0.8.15', platforms: {} });
    mock.seed(PUBLIC_BUCKET, 'releases/latest.json', {
      body: Buffer.from(originalLatest),
      contentType: 'application/json; charset=utf-8',
      cacheControl: LATEST_CACHE_CONTROL,
      etag: '"etag-prev"',
    });
    const fetchImpl = async (url, init = {}) => {
      const parsed = new URL(url);
      if (
        (init.method || 'GET').toUpperCase() === 'PUT'
        && parsed.pathname.endsWith('/releases/latest.json')
      ) {
        return new Response('Precondition Failed', { status: 412 });
      }
      return mock.fetchImpl(url, init);
    };
    await assert.rejects(
      promoteRelease({
        releaseId,
        target,
        version,
        sha256,
        pubkey: signed.pubkey,
        env: createEnv(),
        fetchImpl,
        sleep: async () => {},
        verifyAttempts: 1,
      }),
      /Conditional write conflict \(HTTP 412\) for releases\/latest\.json \(If-Match: "etag-prev"\)/,
    );
    assert.equal(
      mock.ensureBucket(PUBLIC_BUCKET).get('releases/latest.json').body.toString('utf8'),
      originalLatest,
    );
  }

  // CLI contract: missing required flags fails with usage guidance.
  const scriptPath = resolve(import.meta.dirname, 'promote-release.mjs');
  assert.throws(
    () => execFileSync(process.execPath, [scriptPath], { encoding: 'utf8', stdio: 'pipe' }),
    (error) => {
      assert.equal(error.status, 1);
      assert.match(String(error.stderr), /Usage: node scripts\/promote-release\.mjs --release-id <rel_\.\.\.>/);
      return true;
    },
  );
});

test('promoteRelease sends accept-encoding: identity and falls back to HEAD strong ETag when GET returns Weak ETag W/"..."', async (t) => {
  const dir = await scratch(t);
  const version = '0.8.17';
  const target = 'windows-x86_64';
  const releaseId = 'rel_weaketagtest12345678';
  const artifactName = `AgenTeam_${version}_x64-setup.exe`;
  const bytes = Buffer.from('promote-weak-etag-fallback-bytes');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const signed = await signArtifact(dir, artifactName, bytes);

  const strongEtag = '"d2c2f67a0e792e873ccf0dffa98394d6"';
  const weakEtag = `W/${strongEtag}`;
  const mock = createPromoteMockFetch();
  await seedCandidate(mock, signed, {
    releaseId,
    target,
    version,
    sha256,
    artifactName,
    signature: signed.signature,
  });
  mock.seed(PUBLIC_BUCKET, 'releases/latest.json', {
    body: Buffer.from(JSON.stringify({ version: '0.8.16', platforms: {} })),
    contentType: 'application/json; charset=utf-8',
    cacheControl: LATEST_CACHE_CONTROL,
    etag: strongEtag,
    getEtag: weakEtag,
    headEtag: strongEtag,
  });

  await promoteRelease({
    releaseId,
    target,
    version,
    sha256,
    pubkey: signed.pubkey,
    env: createEnv(),
    fetchImpl: mock.fetchImpl,
    sleep: async () => {},
    verifyAttempts: 1,
  });

  const s3Get = mock.requests.find(
    (r) => r.host === 'pubacc.r2.cloudflarestorage.com' && r.method === 'GET' && r.pathname.endsWith('/releases/latest.json'),
  );
  const s3Head = mock.requests.find(
    (r) => r.host === 'pubacc.r2.cloudflarestorage.com' && r.method === 'HEAD' && r.pathname.endsWith('/releases/latest.json'),
  );
  const s3Put = mock.requests.find(
    (r) => r.host === 'pubacc.r2.cloudflarestorage.com' && r.method === 'PUT' && r.pathname.endsWith('/releases/latest.json'),
  );
  assert.ok(s3Get, 'expected S3 GET for releases/latest.json');
  assert.equal(s3Get.headers['accept-encoding'], 'identity');
  assert.ok(s3Head, 'expected S3 HEAD fallback for releases/latest.json');
  assert.ok(s3Put, 'expected S3 PUT for releases/latest.json');
  assert.equal(s3Put.headers['if-match'], strongEtag);
});

test('promoteRelease fails closed with 0 PUTs when both GET and HEAD return Weak ETag or empty ETag', async (t) => {
  const dir = await scratch(t);
  const version = '0.8.17';
  const target = 'windows-x86_64';
  const releaseId = 'rel_weaketagfail12345678';
  const artifactName = `AgenTeam_${version}_x64-setup.exe`;
  const bytes = Buffer.from('promote-weak-etag-fail-closed');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const signed = await signArtifact(dir, artifactName, bytes);

  for (const scenario of [
    { name: 'both-weak', getEtag: 'W/"weak-etag"', headEtag: 'W/"weak-etag"', pattern: /Weak ETag/i },
    { name: 'both-empty', getEtag: '', headEtag: '', pattern: /ETag/i },
  ]) {
    const mock = createPromoteMockFetch();
    await seedCandidate(mock, signed, {
      releaseId,
      target,
      version,
      sha256,
      artifactName,
      signature: signed.signature,
    });
    mock.seed(PUBLIC_BUCKET, 'releases/latest.json', {
      body: Buffer.from(JSON.stringify({ version: '0.8.16', platforms: {} })),
      contentType: 'application/json; charset=utf-8',
      cacheControl: LATEST_CACHE_CONTROL,
      etag: '"unused"',
      getEtag: scenario.getEtag,
      headEtag: scenario.headEtag,
    });

    await assert.rejects(
      promoteRelease({
        releaseId,
        target,
        version,
        sha256,
        pubkey: signed.pubkey,
        env: createEnv(),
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
