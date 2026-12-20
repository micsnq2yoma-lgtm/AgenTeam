import {
  createHash,
  createHmac,
} from 'node:crypto';
import { open, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_RELEASE_BASE_URL,
  TAURI_UPDATER_PUBKEY,
  artifactFilenameForTarget,
  assertReleaseId,
  assertReleaseTarget,
  assertStrictSemver,
  buildCandidateArtifactKey,
  buildCandidateMetadata,
  compareStrictSemver,
  getMinisignSignatureAlgorithm,
  isStrictSemver,
  validateReleaseManifest,
  verifyInstaller,
  verifyMinisignDigest,
} from './agenteam-release.mjs';

export const DEFAULT_R2_BUCKET = 'agenteam-downloads';
export const DEFAULT_MULTIPART_THRESHOLD_BYTES = 32 * 1024 * 1024; // 32 MiB
export const DEFAULT_PART_SIZE_BYTES = 32 * 1024 * 1024; // 32 MiB (R2 S3 min is 5 MiB)
export const DEFAULT_PART_CONCURRENCY = 4;
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
export const LATEST_CACHE_CONTROL = 'no-cache, max-age=0';
export const BETA_R2_ENV_KEYS = Object.freeze([
  'BETA_R2_ACCOUNT_ID',
  'BETA_R2_BUCKET',
  'BETA_R2_ACCESS_KEY_ID',
  'BETA_R2_SECRET_ACCESS_KEY',
]);

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key, data) {
  return createHmac('sha256', key).update(data).digest();
}

function encodeS3PathComponent(segment) {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function encodeS3Path(objectPath) {
  return objectPath
    .split('/')
    .map((segment) => encodeS3PathComponent(segment))
    .join('/');
}

function formatAmzDate(date) {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

/**
 * Compute AWS Signature Version 4 headers for Cloudflare R2 S3-compatible requests.
 */
export function signS3Request({
  method,
  endpointUrl,
  path: rawPath,
  query = {},
  headers = {},
  body = Buffer.alloc(0),
  accessKeyId,
  secretAccessKey,
  region = 'auto',
  service = 's3',
  date = new Date(),
}) {
  const parsedEndpoint = new URL(endpointUrl);
  const { amzDate, dateStamp } = formatAmzDate(date);
  const payloadHash = sha256Hex(body);
  const canonicalUri = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;

  const queryEntries = Object.entries(query)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => [encodeS3PathComponent(key), encodeS3PathComponent(String(value))])
    .sort(([aKey, aVal], [bKey, bVal]) =>
      aKey === bKey ? (aVal < bVal ? -1 : aVal > bVal ? 1 : 0) : (aKey < bKey ? -1 : 1),
    );
  const canonicalQueryString = queryEntries.map(([k, v]) => `${k}=${v}`).join('&');

  const normalizedHeaders = new Map();
  normalizedHeaders.set('host', parsedEndpoint.host.toLowerCase());
  normalizedHeaders.set('x-amz-content-sha256', payloadHash);
  normalizedHeaders.set('x-amz-date', amzDate);
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || v === null) continue;
    normalizedHeaders.set(k.toLowerCase(), String(v).trim().replace(/\s+/g, ' '));
  }

  const sortedHeaderKeys = [...normalizedHeaders.keys()].sort();
  const canonicalHeaders = sortedHeaderKeys
    .map((k) => `${k}:${normalizedHeaders.get(k)}\n`)
    .join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const outHeaders = {};
  for (const [k, v] of normalizedHeaders.entries()) {
    if (k === 'host') continue;
    outHeaders[k] = v;
  }
  outHeaders.authorization = authorization;

  const url = `${parsedEndpoint.origin}${canonicalUri}${canonicalQueryString ? `?${canonicalQueryString}` : ''}`;
  return { url, headers: outHeaders };
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function extractXmlTag(xml, tagName) {
  const match = String(xml).match(new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`, 'i'));
  return match ? match[1].trim() : '';
}

function normalizeHeaderValue(value) {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

async function consumeResponseChunks(res, onChunk) {
  const body = res.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        await onChunk(Buffer.from(value));
      }
    } finally {
      if (typeof reader.releaseLock === 'function') reader.releaseLock();
    }
    return;
  }
  if (body && typeof body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of body) await onChunk(Buffer.from(chunk));
    return;
  }
  if (typeof res.arrayBuffer === 'function') {
    await onChunk(Buffer.from(await res.arrayBuffer()));
    return;
  }
  if (typeof res.text === 'function') {
    await onChunk(Buffer.from(await res.text(), 'utf8'));
    return;
  }
  if (typeof res.json === 'function') {
    await onChunk(Buffer.from(JSON.stringify(await res.json()), 'utf8'));
    return;
  }
  throw new Error('R2 response body is not readable');
}

async function readResponseBuffer(res) {
  const chunks = [];
  await consumeResponseChunks(res, async (chunk) => {
    chunks.push(chunk);
  });
  return Buffer.concat(chunks);
}

export async function hashFileInfo(filePath) {
  const handle = await open(filePath, 'r');
  const hash = createHash('sha256');
  let size = 0;
  try {
    while (true) {
      const chunk = Buffer.allocUnsafe(1024 * 1024);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      const slice = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
      hash.update(slice);
      size += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return { sha256: hash.digest('hex'), size };
}

export class R2S3Client {
  constructor({
    accountId,
    accessKeyId,
    secretAccessKey,
    bucket = DEFAULT_R2_BUCKET,
    endpointUrl,
    fetchImpl = fetch,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    multipartThresholdBytes = DEFAULT_MULTIPART_THRESHOLD_BYTES,
    partSizeBytes = DEFAULT_PART_SIZE_BYTES,
    partConcurrency = DEFAULT_PART_CONCURRENCY,
    credentialLabel = 'R2',
  }) {
    const accountVar = credentialLabel === 'BETA_R2' ? 'BETA_R2_ACCOUNT_ID' : 'R2_ACCOUNT_ID';
    const accessVars = credentialLabel === 'BETA_R2'
      ? 'BETA_R2_ACCESS_KEY_ID or BETA_R2_SECRET_ACCESS_KEY'
      : 'R2_ACCESS_KEY_ID or R2_SECRET_ACCESS_KEY';
    const bucketVar = credentialLabel === 'BETA_R2' ? 'BETA_R2_BUCKET' : 'R2_BUCKET';
    if (!accountId && !endpointUrl) {
      throw new Error(`Missing ${accountVar}`);
    }
    if (!accessKeyId || !secretAccessKey) {
      throw new Error(`Missing ${accessVars}`);
    }
    if (!bucket) {
      throw new Error(`Missing ${bucketVar}`);
    }
    this.endpointUrl = (endpointUrl || `https://${accountId}.r2.cloudflarestorage.com`).replace(/\/+$/, '');
    this.accessKeyId = accessKeyId;
    this.secretAccessKey = secretAccessKey;
    this.bucket = bucket;
    this.fetchImpl = fetchImpl;
    this.sleep = sleep;
    this.multipartThresholdBytes = multipartThresholdBytes;
    this.partSizeBytes = partSizeBytes;
    this.partConcurrency = Math.max(1, partConcurrency);
  }

  objectPath(key) {
    const cleanKey = key.replace(/^\/+/, '');
    return `/${encodeS3Path(`${this.bucket}/${cleanKey}`)}`;
  }

  async sendSigned({
    method,
    key,
    query = {},
    headers = {},
    body = Buffer.alloc(0),
    maxAttempts = 3,
    acceptStatuses = [],
  }) {
    const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const { url, headers: signedHeaders } = signS3Request({
        method,
        endpointUrl: this.endpointUrl,
        path: this.objectPath(key),
        query,
        headers,
        body: bodyBuf,
        accessKeyId: this.accessKeyId,
        secretAccessKey: this.secretAccessKey,
      });
      try {
        const res = await this.fetchImpl(url, {
          method,
          headers: signedHeaders,
          body: method === 'GET' || method === 'HEAD' || method === 'DELETE' ? undefined : bodyBuf,
        });
        if (res.ok) return res;
        if (acceptStatuses.includes(res.status)) return res;
        const text = await res.text().catch(() => '');
        const retryable = res.status === 429 || res.status >= 500;
        const err = new Error(`R2 S3 ${method} ${key} failed with HTTP ${res.status}: ${text.slice(0, 300)}`);
        err.status = res.status;
        if (!retryable || attempt === maxAttempts) throw err;
        lastError = err;
      } catch (err) {
        lastError = err;
        if (attempt === maxAttempts || (err.status && err.status < 500 && err.status !== 429)) {
          throw err;
        }
      }
      await this.sleep(Math.min(1000 * (2 ** (attempt - 1)), 5000));
    }
    throw lastError;
  }

  async putObjectBuffer(
    key,
    buffer,
    {
      contentType,
      cacheControl,
      headers: extraHeaders = {},
      ifNoneMatch,
      ifMatch,
      acceptStatuses = [],
    } = {},
  ) {
    const headers = { ...extraHeaders };
    if (contentType) headers['content-type'] = contentType;
    if (cacheControl) headers['cache-control'] = cacheControl;
    if (ifNoneMatch !== undefined) headers['if-none-match'] = ifNoneMatch;
    if (ifMatch !== undefined) {
      headers['if-match'] = assertStrongEtag(ifMatch, `PUT ${key} If-Match`);
    }
    return this.sendSigned({
      method: 'PUT',
      key,
      headers,
      body: buffer,
      acceptStatuses,
    });
  }

  async uploadFile(
    key,
    filePath,
    {
      contentType,
      cacheControl,
      headers,
      ifNoneMatch,
      ifMatch,
    } = {},
  ) {
    const info = await stat(filePath);
    if (info.size < this.multipartThresholdBytes) {
      const data = await readFile(filePath);
      await this.putObjectBuffer(key, data, {
        contentType,
        cacheControl,
        headers,
        ifNoneMatch,
        ifMatch,
      });
      return { key, size: info.size, multipart: false, parts: 1 };
    }
    return this.uploadFileMultipart(key, filePath, info.size, {
      contentType,
      cacheControl,
      headers,
      ifNoneMatch,
      ifMatch,
    });
  }

  async uploadFileMultipart(
    key,
    filePath,
    totalSize,
    {
      contentType,
      cacheControl,
      headers: extraHeaders = {},
      ifNoneMatch,
      ifMatch,
    } = {},
  ) {
    const strongIfMatch = ifMatch !== undefined
      ? assertStrongEtag(ifMatch, `multipart upload ${key} If-Match`)
      : undefined;
    const initHeaders = { ...extraHeaders };
    if (contentType) initHeaders['content-type'] = contentType;
    if (cacheControl) initHeaders['cache-control'] = cacheControl;
    if (ifNoneMatch !== undefined) initHeaders['if-none-match'] = ifNoneMatch;
    if (strongIfMatch !== undefined) initHeaders['if-match'] = strongIfMatch;

    const initRes = await this.sendSigned({
      method: 'POST',
      key,
      query: { uploads: '' },
      headers: initHeaders,
      body: Buffer.alloc(0),
    });
    const initXml = await initRes.text();
    const uploadId = extractXmlTag(initXml, 'UploadId');
    if (!uploadId) {
      throw new Error(`R2 CreateMultipartUpload did not return an UploadId for ${key}`);
    }

    const totalParts = Math.ceil(totalSize / this.partSizeBytes);
    const completedParts = new Array(totalParts);
    let nextPartIndex = 0;

    const handle = await open(filePath, 'r');
    try {
      const worker = async () => {
        while (true) {
          const partIndex = nextPartIndex;
          nextPartIndex += 1;
          if (partIndex >= totalParts) return;

          const partNumber = partIndex + 1;
          const offset = partIndex * this.partSizeBytes;
          const length = Math.min(this.partSizeBytes, totalSize - offset);
          const chunk = Buffer.allocUnsafe(length);
          let bytesReadTotal = 0;
          while (bytesReadTotal < length) {
            const { bytesRead } = await handle.read(
              chunk,
              bytesReadTotal,
              length - bytesReadTotal,
              offset + bytesReadTotal,
            );
            if (bytesRead === 0) {
              throw new Error(`Unexpected EOF reading ${filePath} at offset ${offset + bytesReadTotal}`);
            }
            bytesReadTotal += bytesRead;
          }

          const res = await this.sendSigned({
            method: 'PUT',
            key,
            query: { partNumber: String(partNumber), uploadId },
            body: chunk,
          });
          const etag = res.headers.get('etag');
          if (!etag) {
            throw new Error(`R2 UploadPart ${partNumber} for ${key} did not return an ETag header`);
          }
          completedParts[partIndex] = { partNumber, etag };
        }
      };

      const workers = Array.from(
        { length: Math.min(this.partConcurrency, totalParts) },
        () => worker(),
      );
      await Promise.all(workers);

      const completeXml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<CompleteMultipartUpload>',
        ...completedParts.map(
          (p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`,
        ),
        '</CompleteMultipartUpload>',
      ].join('');

      const completeHeaders = { 'content-type': 'application/xml' };
      if (ifNoneMatch !== undefined) completeHeaders['if-none-match'] = ifNoneMatch;
      if (strongIfMatch !== undefined) completeHeaders['if-match'] = strongIfMatch;
      await this.sendSigned({
        method: 'POST',
        key,
        query: { uploadId },
        headers: completeHeaders,
        body: Buffer.from(completeXml, 'utf8'),
      });

      return { key, size: totalSize, multipart: true, parts: totalParts };
    } catch (error) {
      await this.sendSigned({
        method: 'DELETE',
        key,
        query: { uploadId },
        maxAttempts: 2,
      }).catch(() => {});
      throw error;
    } finally {
      await handle.close();
    }
  }

  async getObject(key, { acceptNotFound = true } = {}) {
    const res = await this.sendSigned({
      method: 'GET',
      key,
      // Disable transparent gzip/br compression on JSON objects so Cloudflare R2
      // preserves a strong ETag instead of downgrading it to a Weak ETag (W/"...").
      headers: { 'accept-encoding': 'identity' },
      acceptStatuses: acceptNotFound ? [404] : [],
    });
    if (res.status === 404) return null;
    const body = await readResponseBuffer(res);
    return {
      status: res.status,
      body,
      etag: res.headers.get('etag'),
      contentType: res.headers.get('content-type'),
      cacheControl: res.headers.get('cache-control'),
    };
  }

  async headObject(key) {
    const res = await this.sendSigned({
      method: 'HEAD',
      key,
      acceptStatuses: [404],
    });
    if (res.status === 404) return null;
    return {
      status: res.status,
      etag: res.headers.get('etag'),
      contentLength: res.headers.get('content-length'),
      contentType: res.headers.get('content-type'),
      cacheControl: res.headers.get('cache-control'),
    };
  }

  async listCommonPrefixes(prefix) {
    const res = await this.sendSigned({
      method: 'GET',
      key: '',
      query: { 'list-type': '2', prefix, delimiter: '/' },
    });
    const xml = await res.text();
    const prefixes = [];
    const prefixRe = /<CommonPrefixes>[\s\S]*?<Prefix>([\s\S]*?)<\/Prefix>[\s\S]*?<\/CommonPrefixes>/gi;
    let match;
    while ((match = prefixRe.exec(xml)) !== null) {
      prefixes.push(match[1].trim());
    }
    const keys = [];
    const keyRe = /<Contents>[\s\S]*?<Key>([\s\S]*?)<\/Key>[\s\S]*?<\/Contents>/gi;
    while ((match = keyRe.exec(xml)) !== null) {
      keys.push(match[1].trim());
    }
    return { prefixes, keys };
  }

  async downloadFile(key, destinationPath) {
    const res = await this.sendSigned({ method: 'GET', key });
    const handle = await open(destinationPath, 'w');
    const hash = createHash('sha256');
    let size = 0;
    try {
      await consumeResponseChunks(res, async (chunk) => {
        hash.update(chunk);
        size += chunk.length;
        await handle.write(chunk);
      });
    } finally {
      await handle.close();
    }
    return {
      key,
      size,
      sha256: hash.digest('hex'),
      etag: res.headers.get('etag'),
    };
  }
}

export function resolveBetaR2Config(env = process.env, overrides = {}) {
  const accountId = overrides.accountId ?? env.BETA_R2_ACCOUNT_ID;
  const accessKeyId = overrides.accessKeyId ?? env.BETA_R2_ACCESS_KEY_ID;
  const secretAccessKey = overrides.secretAccessKey ?? env.BETA_R2_SECRET_ACCESS_KEY;
  const bucket = overrides.bucket ?? env.BETA_R2_BUCKET;
  const endpointUrl = overrides.endpointUrl
    ?? env.BETA_R2_ENDPOINT
    ?? env.BETA_R2_ENDPOINT_URL;
  const missing = [];
  if (!accountId && !endpointUrl) missing.push('BETA_R2_ACCOUNT_ID');
  if (!bucket) missing.push('BETA_R2_BUCKET');
  if (!accessKeyId) missing.push('BETA_R2_ACCESS_KEY_ID');
  if (!secretAccessKey) missing.push('BETA_R2_SECRET_ACCESS_KEY');
  if (missing.length > 0) {
    throw new Error(`Missing private candidate R2 credentials: ${missing.join(', ')}`);
  }
  return { accountId, accessKeyId, secretAccessKey, bucket, endpointUrl };
}

function createBetaR2Client({ env, options = {}, fetchImpl, sleep }) {
  const config = resolveBetaR2Config(env, {
    accountId: options.betaAccountId ?? options.privateAccountId,
    accessKeyId: options.betaAccessKeyId ?? options.privateAccessKeyId,
    secretAccessKey: options.betaSecretAccessKey ?? options.privateSecretAccessKey,
    bucket: options.privateBucket ?? options.betaBucket,
    endpointUrl: options.betaEndpointUrl ?? options.privateEndpointUrl,
  });
  return new R2S3Client({
    ...config,
    credentialLabel: 'BETA_R2',
    fetchImpl,
    sleep,
    multipartThresholdBytes: options.multipartThresholdBytes,
    partSizeBytes: options.partSizeBytes,
    partConcurrency: options.partConcurrency,
  });
}

function createPublicR2Client(env, options, fetchImpl, sleep) {
  return new R2S3Client({
    accountId: options.accountId ?? env.R2_ACCOUNT_ID,
    accessKeyId: options.accessKeyId ?? env.R2_ACCESS_KEY_ID,
    secretAccessKey: options.secretAccessKey ?? env.R2_SECRET_ACCESS_KEY,
    bucket: options.bucket ?? env.R2_BUCKET ?? DEFAULT_R2_BUCKET,
    endpointUrl: options.endpointUrl ?? env.R2_ENDPOINT_URL ?? env.R2_ENDPOINT,
    fetchImpl,
    sleep,
    multipartThresholdBytes: options.multipartThresholdBytes,
    partSizeBytes: options.partSizeBytes,
    partConcurrency: options.partConcurrency,
  });
}

function assertNoSecretLogging(value, secrets = []) {
  if (value === undefined || value === null) return;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of secrets) {
    if (secret && text.includes(secret)) {
      throw new Error('Refusing to emit output containing a secret credential');
    }
  }
}

export function normalizePublicBaseUrl(raw) {
  const url = String(raw).trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^\s]+$/.test(url)) {
    throw new Error(`Invalid publicBaseUrl: ${url}`);
  }
  return url;
}

async function hashResponseBody(res) {
  const sha = createHash('sha256');
  const blake = createHash('blake2b512');
  const chunks = [];
  let bytes = 0;
  await consumeResponseChunks(res, async (chunk) => {
    sha.update(chunk);
    blake.update(chunk);
    bytes += chunk.length;
    chunks.push(chunk);
  });
  return {
    sha256: sha.digest('hex'),
    blake2b512: blake.digest(),
    rawBytes: Buffer.concat(chunks),
    bytes,
  };
}

export async function verifyPublicArtifact({
  url,
  expectedSha256,
  expectedBytes,
  signature,
  pubkey = TAURI_UPDATER_PUBKEY,
  expectedContentType,
  expectedCacheControl,
  fetchImpl,
  sleep,
  attempts = 5,
}) {
  const normalizedExpectedSha = String(expectedSha256 ?? '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalizedExpectedSha)) {
    throw new Error('Invalid expected SHA-256 for public artifact verification');
  }
  let algorithm = null;
  if (signature) {
    algorithm = getMinisignSignatureAlgorithm(signature, pubkey);
  }
  let lastDetail = '';
  for (let i = 1; i <= attempts; i += 1) {
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: { 'cache-control': 'no-cache' },
      });
      if (res.status !== 200) {
        lastDetail = `HTTP ${res.status}`;
      } else {
        const contentType = res.headers?.get?.('content-type') ?? null;
        const cacheControl = res.headers?.get?.('cache-control') ?? null;
        if (
          expectedContentType
          && normalizeHeaderValue(contentType) !== normalizeHeaderValue(expectedContentType)
        ) {
          throw new Error(
            `Content-Type mismatch: got ${JSON.stringify(contentType)}, expected ${JSON.stringify(expectedContentType)}`,
          );
        }
        if (
          expectedCacheControl
          && normalizeHeaderValue(cacheControl) !== normalizeHeaderValue(expectedCacheControl)
        ) {
          throw new Error(
            `Cache-Control mismatch: got ${JSON.stringify(cacheControl)}, expected ${JSON.stringify(expectedCacheControl)}`,
          );
        }
        const content = await hashResponseBody(res);
        if (content.bytes !== expectedBytes) {
          throw new Error(
            `byte length mismatch: got ${content.bytes}, expected ${expectedBytes}`,
          );
        }
        if (content.sha256 !== normalizedExpectedSha) {
          throw new Error(
            `SHA-256 mismatch: got ${content.sha256}, expected ${normalizedExpectedSha}`,
          );
        }
        if (signature) {
          verifyMinisignDigest({
            wrappedSignature: signature,
            wrappedKey: pubkey,
            ...(algorithm === 'ED'
              ? { blake2b512: content.blake2b512 }
              : { rawBytes: content.rawBytes }),
          });
        }
        return {
          status: res.status,
          bytes: content.bytes,
          sha256: content.sha256,
          contentType,
          cacheControl,
          signatureVerified: Boolean(signature),
        };
      }
    } catch (err) {
      lastDetail = err instanceof Error ? err.message : String(err);
    }
    if (i < attempts) await sleep(1500 * i);
  }
  throw new Error(`Public artifact verification failed for ${url}: ${lastDetail}`);
}

export async function verifyPublicText({
  url,
  expectedText,
  expectedContentType,
  expectedCacheControl,
  fetchImpl,
  sleep,
  attempts = 5,
}) {
  let lastDetail = '';
  for (let i = 1; i <= attempts; i += 1) {
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: { 'cache-control': 'no-cache' },
      });
      if (res.status !== 200) {
        lastDetail = `HTTP ${res.status}`;
      } else {
        const contentType = res.headers?.get?.('content-type') ?? null;
        const cacheControl = res.headers?.get?.('cache-control') ?? null;
        if (
          expectedContentType
          && normalizeHeaderValue(contentType) !== normalizeHeaderValue(expectedContentType)
        ) {
          throw new Error(
            `Content-Type mismatch: got ${JSON.stringify(contentType)}, expected ${JSON.stringify(expectedContentType)}`,
          );
        }
        if (
          expectedCacheControl
          && normalizeHeaderValue(cacheControl) !== normalizeHeaderValue(expectedCacheControl)
        ) {
          throw new Error(
            `Cache-Control mismatch: got ${JSON.stringify(cacheControl)}, expected ${JSON.stringify(expectedCacheControl)}`,
          );
        }
        const text = await res.text();
        if (text.trim() !== String(expectedText).trim()) {
          throw new Error('content mismatch');
        }
        return { status: res.status, text };
      }
    } catch (err) {
      lastDetail = err instanceof Error ? err.message : String(err);
    }
    if (i < attempts) await sleep(1500 * i);
  }
  throw new Error(`Public text verification failed for ${url}: ${lastDetail}`);
}

export async function verifyPublicManifest({
  url,
  expectedVersion,
  expectedInstallerUrl,
  expectedSignature,
  expectedNotes,
  platformKey,
  publicBaseUrl,
  expectedCacheControl = LATEST_CACHE_CONTROL,
  expectedContentType = 'application/json; charset=utf-8',
  fetchImpl,
  sleep,
  attempts = 5,
}) {
  const separator = url.includes('?') ? '&' : '?';
  const requestUrl = `${url}${separator}_verify=${Date.now()}`;
  let lastDetail = '';
  for (let i = 1; i <= attempts; i += 1) {
    try {
      const res = await fetchImpl(requestUrl, {
        method: 'GET',
        headers: { 'cache-control': 'no-cache' },
      });
      if (res.status === 200) {
        const contentType = res.headers?.get?.('content-type') ?? null;
        const cacheControl = res.headers?.get?.('cache-control') ?? null;
        if (
          expectedContentType
          && normalizeHeaderValue(contentType) !== normalizeHeaderValue(expectedContentType)
        ) {
          throw new Error(
            `Content-Type mismatch: got ${JSON.stringify(contentType)}, expected ${JSON.stringify(expectedContentType)}`,
          );
        }
        if (
          expectedCacheControl
          && normalizeHeaderValue(cacheControl) !== normalizeHeaderValue(expectedCacheControl)
        ) {
          throw new Error(
            `Cache-Control mismatch: got ${JSON.stringify(cacheControl)}, expected ${JSON.stringify(expectedCacheControl)}`,
          );
        }
        const json = await res.json();
        validateReleaseManifest(json, {
          target: platformKey,
          version: expectedVersion,
          baseUrl: publicBaseUrl,
        });
        const entry = json?.platforms?.[platformKey];
        const notesMatch = expectedNotes === undefined || json?.notes === expectedNotes;
        if (
          json?.version === expectedVersion
          && entry?.url === expectedInstallerUrl
          && entry?.signature === expectedSignature
          && notesMatch
        ) {
          return json;
        }
        lastDetail = `Manifest mismatch (${platformKey}): version=${json?.version} (expected ${expectedVersion}), url=${entry?.url}, notesMatch=${notesMatch}`;
      } else {
        lastDetail = `HTTP ${res.status}`;
      }
    } catch (err) {
      lastDetail = err instanceof Error ? err.message : String(err);
    }
    if (i < attempts) await sleep(1500 * i);
  }
  throw new Error(`Public manifest verification failed for ${url}: ${lastDetail}`);
}

async function readCurrentManifest(client, manifestKey) {
  if (typeof client.getObject !== 'function') {
    throw new Error(`R2 client does not support conditional manifest reads for ${manifestKey}`);
  }
  const current = await client.getObject(manifestKey);
  if (!current) return null;
  return current;
}

export function assertMonotonicVersion(candidateVersion, currentVersion) {
  assertStrictSemver(candidateVersion, 'candidate version');
  if (currentVersion === null || currentVersion === undefined) return;
  assertStrictSemver(currentVersion, 'current production version');
  if (compareStrictSemver(candidateVersion, currentVersion) <= 0) {
    throw new Error(
      `Version monotonicity violation: candidate ${candidateVersion} must be strictly greater than current production ${currentVersion}`,
    );
  }
}

const STRONG_ETAG_RE = /^"[^"\r\n]+"$/;

export function isWeakEtag(etag) {
  return typeof etag === 'string' && /^W\//i.test(etag.trim());
}

export function assertStrongEtag(etag, context = 'If-Match') {
  if (typeof etag !== 'string' || !etag.trim()) {
    throw new Error(`Missing strong ETag for ${context}; refusing conditional write`);
  }
  const trimmed = etag.trim();
  if (isWeakEtag(trimmed)) {
    throw new Error(
      `Weak ETag (${trimmed}) cannot be used for ${context}; RFC 9110 If-Match requires a strong entity-tag`,
    );
  }
  if (!STRONG_ETAG_RE.test(trimmed)) {
    throw new Error(
      `Invalid strong ETag (${trimmed}) for ${context}; expected a quoted strong entity-tag ("...")`,
    );
  }
  return trimmed;
}

export async function resolveStrongEtagForConditionalWrite(client, key, candidateEtag) {
  const trimmed = typeof candidateEtag === 'string' ? candidateEtag.trim() : '';
  if (trimmed && !isWeakEtag(trimmed)) {
    return assertStrongEtag(trimmed, `conditional write for ${key}`);
  }
  if (client && typeof client.headObject === 'function') {
    const head = await client.headObject(key);
    if (!head) {
      throw new Error(`Object ${key} disappeared during HEAD strong-ETag fallback; refusing conditional write`);
    }
    const headTrimmed = typeof head.etag === 'string' ? head.etag.trim() : '';
    if (isWeakEtag(headTrimmed)) {
      throw new Error(
        `Weak ETag (${headTrimmed}) returned by both GET and HEAD for ${key}; refusing conditional write`,
      );
    }
    if (!headTrimmed) {
      throw new Error(
        `Missing strong ETag for ${key} after HEAD fallback; refusing unconditional manifest update`,
      );
    }
    return assertStrongEtag(headTrimmed, `HEAD strong-ETag fallback for ${key}`);
  }
  if (isWeakEtag(trimmed)) {
    return assertStrongEtag(trimmed, `conditional write for ${key}`);
  }
  throw new Error(`Missing ETag for ${key}; refusing unconditional manifest update`);
}

export async function putConditionalBuffer({
  client,
  key,
  buffer,
  contentType,
  cacheControl,
  ifNoneMatch,
  ifMatch,
}) {
  const validatedIfMatch = ifMatch !== undefined
    ? assertStrongEtag(ifMatch, `conditional PUT ${key} If-Match`)
    : undefined;
  try {
    const result = await client.putObjectBuffer(key, buffer, {
      contentType,
      cacheControl,
      ...(ifNoneMatch !== undefined ? { ifNoneMatch } : {}),
      ...(validatedIfMatch !== undefined ? { ifMatch: validatedIfMatch } : {}),
    });
    return result ?? { key, bytes: buffer.length };
  } catch (err) {
    if (err?.status === 412) {
      const condition = validatedIfMatch !== undefined
        ? `If-Match: ${validatedIfMatch}`
        : 'If-None-Match: *';
      const wrapped = new Error(
        `Conditional write conflict (HTTP 412) for ${key} (${condition})`,
      );
      wrapped.status = 412;
      wrapped.key = key;
      throw wrapped;
    }
    throw err;
  }
}

export async function putConditionalFileOrVerifyExisting({
  client,
  key,
  filePath,
  buffer,
  contentType,
  cacheControl,
  ifNoneMatch = '*',
  size,
  verifyExisting,
}) {
  const useFileUpload = Boolean(filePath) && !buffer && typeof client.uploadFile === 'function';
  const payload = useFileUpload
    ? null
    : buffer ?? await readFile(filePath);
  const expectedBytes = size ?? payload?.length;
  try {
    // Stream files through uploadFile so large installers use S3 Multipart Upload
    // (with conditional headers on init/complete) instead of buffering into RAM.
    const result = useFileUpload
      ? await client.uploadFile(key, filePath, {
          contentType,
          cacheControl,
          ifNoneMatch,
        })
      : await client.putObjectBuffer(key, payload, {
          contentType,
          cacheControl,
          ifNoneMatch,
        });
    return { uploaded: true, result: result ?? { key, bytes: expectedBytes } };
  } catch (err) {
    if (err?.status !== 412) throw err;
  }
  await verifyExisting();
  return {
    uploaded: false,
    result: { key, status: 412, existing: true, bytes: expectedBytes },
  };
}

async function verifyExistingPublicArtifact({
  url,
  expectedSha256,
  expectedBytes,
  signature,
  pubkey,
  expectedContentType,
  expectedCacheControl,
  fetchImpl,
  sleep,
  attempts,
}) {
  try {
    return await verifyPublicArtifact({
      url,
      expectedSha256,
      expectedBytes,
      signature,
      pubkey,
      expectedContentType,
      expectedCacheControl,
      fetchImpl,
      sleep,
      attempts,
    });
  } catch (err) {
    throw new Error(
      `HTTP 412: existing public object at ${url} does not match candidate bytes/signature: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function verifyExistingPublicText({
  url,
  expectedText,
  expectedContentType,
  expectedCacheControl,
  fetchImpl,
  sleep,
  attempts,
}) {
  try {
    return await verifyPublicText({
      url,
      expectedText,
      expectedContentType,
      expectedCacheControl,
      fetchImpl,
      sleep,
      attempts,
    });
  } catch (err) {
    throw new Error(
      `HTTP 412: existing public object at ${url} does not match expected content: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Seal a signed candidate into the private candidate bucket:
 * - uploads `candidates/<release_id>/<target>/<sha256>/<artifact>` and `.sig`
 * - recomputes SHA-256 from the local artifact and verifies minisign before upload
 * - uses If-None-Match: * (no overwrite); 412 is idempotent only if existing bytes verify identically
 * - uses independent BETA_R2_* credentials only (never falls back to public R2_* keys)
 */
export async function sealCandidateToPrivateR2(directory, options = {}) {
  const dir = resolve(directory);
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const releaseId = options.releaseId ?? options.release_id;
  assertReleaseId(releaseId);
  const target = assertReleaseTarget(options.target);
  const version = assertStrictSemver(options.version, 'candidate version');
  const pubkey = options.pubkey ?? TAURI_UPDATER_PUBKEY;
  if (!pubkey) throw new Error('Missing updater public key for candidate verification');

  const artifactName = artifactFilenameForTarget(target, version);
  const artifactPath = options.artifactPath ? resolve(options.artifactPath) : join(dir, artifactName);
  const sigPath = `${artifactPath}.sig`;
  const sigRaw = await readFile(sigPath);
  const signature = sigRaw.toString('utf8').trim();
  if (!signature) throw new Error(`Empty signature file: ${sigPath}`);

  await verifyInstaller(artifactPath, signature, pubkey);
  const { sha256, size } = await hashFileInfo(artifactPath);
  if (size <= 0) throw new Error(`Candidate artifact is empty: ${artifactPath}`);
  const artifactKey = buildCandidateArtifactKey({
    release_id: releaseId,
    target,
    version,
    sha256,
  });
  const sigKey = `${artifactKey}.sig`;

  const client = options.privateClient
    ?? options.client
    ?? createBetaR2Client({ env, options, fetchImpl, sleep });

  const contentType = target === 'windows-x86_64'
    ? 'application/octet-stream'
    : 'application/gzip';

  const artifactResult = await putConditionalFileOrVerifyExisting({
    client,
    key: artifactKey,
    filePath: artifactPath,
    contentType,
    ifNoneMatch: '*',
    size,
    verifyExisting: async () => {
      if (typeof client.getObject !== 'function') {
        throw new Error('Cannot verify existing private candidate artifact on HTTP 412');
      }
      const existing = await client.getObject(artifactKey);
      if (!existing) throw new Error(`HTTP 412 but private candidate artifact is missing: ${artifactKey}`);
      if (existing.body.length !== size || sha256Hex(existing.body) !== sha256) {
        throw new Error(
          `HTTP 412: existing private candidate artifact differs from local bytes for ${artifactKey}`,
        );
      }
      try {
        const digest = createHash('blake2b512').update(existing.body).digest();
        verifyMinisignDigest({
          wrappedSignature: signature,
          wrappedKey: pubkey,
          ...(getMinisignSignatureAlgorithm(signature, pubkey) === 'ED'
            ? { blake2b512: digest }
            : { rawBytes: existing.body }),
        });
      } catch (err) {
        throw new Error(
          `HTTP 412: existing private candidate artifact signature verification failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  });

  const sigBuffer = sigRaw;
  const sigResult = await putConditionalFileOrVerifyExisting({
    client,
    key: sigKey,
    filePath: sigPath,
    buffer: sigBuffer,
    contentType: 'text/plain; charset=utf-8',
    ifNoneMatch: '*',
    size: sigBuffer.length,
    verifyExisting: async () => {
      if (typeof client.getObject !== 'function') {
        throw new Error('Cannot verify existing private candidate signature on HTTP 412');
      }
      const existing = await client.getObject(sigKey);
      if (!existing) throw new Error(`HTTP 412 but private candidate signature is missing: ${sigKey}`);
      if (existing.body.toString('utf8').trim() !== signature) {
        throw new Error(`HTTP 412: existing private candidate signature differs for ${sigKey}`);
      }
    },
  });

  const summary = {
    release_id: releaseId,
    version,
    target,
    artifact_key: artifactKey,
    sig_key: sigKey,
    sha256,
    size_bytes: size,
    signature,
    artifact: {
      uploaded: artifactResult.uploaded,
      existing: artifactResult.result?.existing ?? false,
    },
    sig: {
      uploaded: sigResult.uploaded,
      existing: sigResult.result?.existing ?? false,
    },
  };

  if (options.source_sha !== undefined || options.sourceSha !== undefined) {
    summary.metadata = buildCandidateMetadata({
      release_id: releaseId,
      version,
      target,
      artifact_key: artifactKey,
      sha256,
      size_bytes: size,
      signature,
      source_sha: options.source_sha ?? options.sourceSha,
      ...(options.notes !== undefined ? { notes: options.notes } : {}),
      ...(options.pub_date !== undefined
        ? { pub_date: options.pub_date }
        : options.pubDate !== undefined
          ? { pub_date: options.pubDate }
          : {}),
    });
  }

  assertNoSecretLogging(summary, [
    client.accessKeyId,
    client.secretAccessKey,
    env.BETA_R2_ACCESS_KEY_ID,
    env.BETA_R2_SECRET_ACCESS_KEY,
    env.R2_ACCESS_KEY_ID,
    env.R2_SECRET_ACCESS_KEY,
  ]);
  return summary;
}

/**
 * Publish a signed & verified candidate directory directly to Cloudflare R2.
 * Direct production publishing requires explicit confirmation via CLI; official
 * releases should seal to the private candidate bucket and use promote-release.mjs.
 */
export async function publishReleaseToR2(directory, options = {}) {
  const dir = resolve(directory);
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const pubkey = options.pubkey ?? TAURI_UPDATER_PUBKEY;
  if (!pubkey) throw new Error('Missing updater public key for public release verification');
  const publicBaseUrl = normalizePublicBaseUrl(
    options.publicBaseUrl ?? env.RELEASE_PUBLIC_BASE_URL ?? DEFAULT_RELEASE_BASE_URL,
  );

  const manifestPath = join(dir, 'latest.json');
  const manifestRaw = await readFile(manifestPath, 'utf8');
  const manifest = JSON.parse(manifestRaw);
  if (!isStrictSemver(manifest?.version)) {
    throw new Error(`Invalid latest.json in ${dir}: version must be strict 3-part SemVer`);
  }
  validateReleaseManifest(manifest, {
    target: 'windows-x86_64',
    version: manifest.version,
    baseUrl: publicBaseUrl,
  });
  const version = manifest.version;
  const winEntry = manifest.platforms['windows-x86_64'];

  const exeName = artifactFilenameForTarget('windows-x86_64', version);
  const sigName = `${exeName}.sig`;
  const exePath = join(dir, exeName);
  const sigPath = join(dir, sigName);
  const sumsPath = join(dir, 'SHA256SUMS');

  const expectedInstallerUrl = `${publicBaseUrl}/v${version}/${exeName}`;
  if (winEntry.url !== expectedInstallerUrl) {
    throw new Error(
      `latest.json URL mismatch: got ${winEntry.url}, expected ${expectedInstallerUrl}`,
    );
  }

  const signature = String(winEntry.signature).trim();
  const sigRaw = await readFile(sigPath);
  if (sigRaw.toString('utf8').trim() !== signature) {
    throw new Error('latest.json signature differs from the .sig file');
  }
  await verifyInstaller(exePath, signature, pubkey);
  const exeInfo = await hashFileInfo(exePath);
  const sigInfo = await hashFileInfo(sigPath);
  const sumsInfo = await hashFileInfo(sumsPath);
  const sumsRaw = await readFile(sumsPath);

  const client = options.client ?? createPublicR2Client(env, options, fetchImpl, sleep);

  const manifestKey = 'releases/latest.json';
  const current = await readCurrentManifest(client, manifestKey);
  let prevEtag = null;
  if (current) {
    let currentManifest;
    try {
      currentManifest = JSON.parse(current.body.toString('utf8'));
    } catch (err) {
      throw new Error(
        `Cannot parse current public ${manifestKey}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!isStrictSemver(currentManifest?.version)) {
      throw new Error(`Invalid current production manifest version in ${manifestKey}`);
    }
    assertMonotonicVersion(version, currentManifest.version);
    prevEtag = await resolveStrongEtagForConditionalWrite(client, manifestKey, current.etag);
  }

  const versionPrefix = `releases/v${version}`;
  const uploaded = [];
  const verifyAttempts = options.verifyAttempts ?? 5;

  const exeKey = `${versionPrefix}/${exeName}`;
  const sigKey = `${versionPrefix}/${sigName}`;
  const sumsKey = `${versionPrefix}/SHA256SUMS`;
  const versionManifestKey = `${versionPrefix}/latest.json`;
  const exePublicUrl = expectedInstallerUrl;
  const sigPublicUrl = `${expectedInstallerUrl}.sig`;
  const sumsPublicUrl = `${publicBaseUrl}/v${version}/SHA256SUMS`;
  const versionManifestPublicUrl = `${publicBaseUrl}/v${version}/latest.json`;

  const exeUpload = await putConditionalFileOrVerifyExisting({
    client,
    key: exeKey,
    filePath: exePath,
    contentType: 'application/octet-stream',
    cacheControl: IMMUTABLE_CACHE_CONTROL,
    ifNoneMatch: '*',
    size: exeInfo.size,
    verifyExisting: async () => {
      await verifyExistingPublicArtifact({
        url: exePublicUrl,
        expectedSha256: exeInfo.sha256,
        expectedBytes: exeInfo.size,
        signature,
        pubkey,
        expectedContentType: 'application/octet-stream',
        expectedCacheControl: IMMUTABLE_CACHE_CONTROL,
        fetchImpl,
        sleep,
        attempts: verifyAttempts,
      });
    },
  });
  uploaded.push(exeUpload.result);

  const sigUpload = await putConditionalFileOrVerifyExisting({
    client,
    key: sigKey,
    filePath: sigPath,
    contentType: 'text/plain; charset=utf-8',
    cacheControl: IMMUTABLE_CACHE_CONTROL,
    ifNoneMatch: '*',
    size: sigInfo.size,
    verifyExisting: async () => {
      await verifyExistingPublicText({
        url: sigPublicUrl,
        expectedText: signature,
        expectedContentType: 'text/plain; charset=utf-8',
        expectedCacheControl: IMMUTABLE_CACHE_CONTROL,
        fetchImpl,
        sleep,
        attempts: verifyAttempts,
      });
    },
  });
  uploaded.push(sigUpload.result);

  const sumsUpload = await putConditionalFileOrVerifyExisting({
    client,
    key: sumsKey,
    filePath: sumsPath,
    contentType: 'text/plain; charset=utf-8',
    cacheControl: IMMUTABLE_CACHE_CONTROL,
    ifNoneMatch: '*',
    size: sumsInfo.size,
    verifyExisting: async () => {
      await verifyExistingPublicText({
        url: sumsPublicUrl,
        expectedText: sumsRaw.toString('utf8'),
        expectedContentType: 'text/plain; charset=utf-8',
        expectedCacheControl: IMMUTABLE_CACHE_CONTROL,
        fetchImpl,
        sleep,
        attempts: verifyAttempts,
      });
    },
  });
  uploaded.push(sumsUpload.result);

  const versionManifestUpload = await putConditionalFileOrVerifyExisting({
    client,
    key: versionManifestKey,
    filePath: manifestPath,
    contentType: 'application/json; charset=utf-8',
    cacheControl: IMMUTABLE_CACHE_CONTROL,
    ifNoneMatch: '*',
    size: Buffer.byteLength(manifestRaw),
    verifyExisting: async () => {
      await verifyExistingPublicText({
        url: versionManifestPublicUrl,
        expectedText: manifestRaw,
        expectedContentType: 'application/json; charset=utf-8',
        expectedCacheControl: IMMUTABLE_CACHE_CONTROL,
        fetchImpl,
        sleep,
        attempts: verifyAttempts,
      });
    },
  });
  uploaded.push(versionManifestUpload.result);

  // Public stream readback BEFORE flipping latest.json
  const publicReadback = await verifyPublicArtifact({
    url: exePublicUrl,
    expectedSha256: exeInfo.sha256,
    expectedBytes: exeInfo.size,
    signature,
    pubkey,
    expectedContentType: 'application/octet-stream',
    expectedCacheControl: IMMUTABLE_CACHE_CONTROL,
    fetchImpl,
    sleep,
    attempts: verifyAttempts,
  });
  const publicSigReadback = await verifyPublicText({
    url: sigPublicUrl,
    expectedText: signature,
    expectedContentType: 'text/plain; charset=utf-8',
    expectedCacheControl: IMMUTABLE_CACHE_CONTROL,
    fetchImpl,
    sleep,
    attempts: verifyAttempts,
  });

  // Flip production releases/latest.json atomically with If-Match/If-None-Match
  const manifestBuffer = Buffer.from(manifestRaw, 'utf8');
  const latestUpload = await putConditionalBuffer({
    client,
    key: manifestKey,
    buffer: manifestBuffer,
    contentType: 'application/json; charset=utf-8',
    cacheControl: LATEST_CACHE_CONTROL,
    ...(prevEtag !== null ? { ifMatch: prevEtag } : { ifNoneMatch: '*' }),
  });
  uploaded.push(latestUpload);

  const latestPublicUrl = `${publicBaseUrl}/latest.json`;
  const verifiedManifest = await verifyPublicManifest({
    url: latestPublicUrl,
    expectedVersion: version,
    expectedInstallerUrl,
    expectedSignature: signature,
    ...(manifest.notes !== undefined ? { expectedNotes: manifest.notes } : {}),
    platformKey: 'windows-x86_64',
    publicBaseUrl,
    fetchImpl,
    sleep,
    attempts: verifyAttempts,
  });

  const summary = {
    version,
    installerUrl: expectedInstallerUrl,
    latestUrl: latestPublicUrl,
    installerBytes: exeInfo.size,
    sha256: exeInfo.sha256,
    publicReadback,
    publicSigReadback,
    verifiedVersion: verifiedManifest.version,
    uploaded,
  };
  assertNoSecretLogging(summary, [
    client.accessKeyId,
    client.secretAccessKey,
    env.R2_ACCESS_KEY_ID,
    env.R2_SECRET_ACCESS_KEY,
  ]);
  return summary;
}

/**
 * Publish a signed & notarized macOS candidate directory directly to Cloudflare R2
 * on the isolated `releases/latest-macos.json` feed (never touches Windows `releases/latest.json`).
 */
export async function publishMacosReleaseToR2(directory, options = {}) {
  const dir = resolve(directory);
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const pubkey = options.pubkey ?? TAURI_UPDATER_PUBKEY;
  if (!pubkey) throw new Error('Missing updater public key for macOS release verification');
  const publicBaseUrl = normalizePublicBaseUrl(
    options.publicBaseUrl ?? env.RELEASE_PUBLIC_BASE_URL ?? DEFAULT_RELEASE_BASE_URL,
  );

  const manifestPath = join(dir, 'latest-macos.json');
  const manifestRaw = await readFile(manifestPath, 'utf8');
  const manifest = JSON.parse(manifestRaw);
  if (!isStrictSemver(manifest?.version)) {
    throw new Error(`Invalid latest-macos.json in ${dir}: version must be strict 3-part SemVer`);
  }
  validateReleaseManifest(manifest, {
    target: 'darwin-aarch64',
    version: manifest.version,
    baseUrl: publicBaseUrl,
  });
  const version = manifest.version;
  const macEntry = manifest.platforms['darwin-aarch64'];

  const dmgName = `AgenTeam_${version}_aarch64.dmg`;
  const tarName = artifactFilenameForTarget('darwin-aarch64', version);
  const sigName = `${tarName}.sig`;
  const dmgPath = join(dir, dmgName);
  const tarPath = join(dir, tarName);
  const sigPath = join(dir, sigName);
  const sumsPath = join(dir, 'SHA256SUMS.macos');

  const expectedDmgUrl = `${publicBaseUrl}/v${version}/${dmgName}`;
  const expectedTarUrl = `${publicBaseUrl}/v${version}/${tarName}`;
  if (macEntry.url !== expectedTarUrl) {
    throw new Error(
      `latest-macos.json URL mismatch: got ${macEntry.url}, expected ${expectedTarUrl}`,
    );
  }

  const signature = String(macEntry.signature).trim();
  const sigRaw = await readFile(sigPath);
  if (sigRaw.toString('utf8').trim() !== signature) {
    throw new Error('latest-macos.json signature differs from the .sig file');
  }
  await verifyInstaller(tarPath, signature, pubkey);
  const dmgInfo = await hashFileInfo(dmgPath);
  const tarInfo = await hashFileInfo(tarPath);
  const sigInfo = await hashFileInfo(sigPath);
  const sumsInfo = await hashFileInfo(sumsPath);
  const sumsRaw = await readFile(sumsPath);

  const client = options.client ?? createPublicR2Client(env, options, fetchImpl, sleep);

  const manifestKey = 'releases/latest-macos.json';
  const current = await readCurrentManifest(client, manifestKey);
  let prevEtag = null;
  if (current) {
    let currentManifest;
    try {
      currentManifest = JSON.parse(current.body.toString('utf8'));
    } catch (err) {
      throw new Error(
        `Cannot parse current public ${manifestKey}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!isStrictSemver(currentManifest?.version)) {
      throw new Error(`Invalid current production manifest version in ${manifestKey}`);
    }
    assertMonotonicVersion(version, currentManifest.version);
    prevEtag = await resolveStrongEtagForConditionalWrite(client, manifestKey, current.etag);
  }

  const versionPrefix = `releases/v${version}`;
  const uploaded = [];
  const verifyAttempts = options.verifyAttempts ?? 5;

  const dmgKey = `${versionPrefix}/${dmgName}`;
  const tarKey = `${versionPrefix}/${tarName}`;
  const sigKey = `${versionPrefix}/${sigName}`;
  const sumsKey = `${versionPrefix}/SHA256SUMS.macos`;
  const versionManifestKey = `${versionPrefix}/latest-macos.json`;
  const sigPublicUrl = `${expectedTarUrl}.sig`;
  const sumsPublicUrl = `${publicBaseUrl}/v${version}/SHA256SUMS.macos`;
  const versionManifestPublicUrl = `${publicBaseUrl}/v${version}/latest-macos.json`;

  const dmgUpload = await putConditionalFileOrVerifyExisting({
    client,
    key: dmgKey,
    filePath: dmgPath,
    contentType: 'application/octet-stream',
    cacheControl: IMMUTABLE_CACHE_CONTROL,
    ifNoneMatch: '*',
    size: dmgInfo.size,
    verifyExisting: async () => {
      await verifyExistingPublicArtifact({
        url: expectedDmgUrl,
        expectedSha256: dmgInfo.sha256,
        expectedBytes: dmgInfo.size,
        expectedContentType: 'application/octet-stream',
        expectedCacheControl: IMMUTABLE_CACHE_CONTROL,
        fetchImpl,
        sleep,
        attempts: verifyAttempts,
      });
    },
  });
  uploaded.push(dmgUpload.result);

  const tarUpload = await putConditionalFileOrVerifyExisting({
    client,
    key: tarKey,
    filePath: tarPath,
    contentType: 'application/gzip',
    cacheControl: IMMUTABLE_CACHE_CONTROL,
    ifNoneMatch: '*',
    size: tarInfo.size,
    verifyExisting: async () => {
      await verifyExistingPublicArtifact({
        url: expectedTarUrl,
        expectedSha256: tarInfo.sha256,
        expectedBytes: tarInfo.size,
        signature,
        pubkey,
        expectedContentType: 'application/gzip',
        expectedCacheControl: IMMUTABLE_CACHE_CONTROL,
        fetchImpl,
        sleep,
        attempts: verifyAttempts,
      });
    },
  });
  uploaded.push(tarUpload.result);

  const sigUpload = await putConditionalFileOrVerifyExisting({
    client,
    key: sigKey,
    filePath: sigPath,
    contentType: 'text/plain; charset=utf-8',
    cacheControl: IMMUTABLE_CACHE_CONTROL,
    ifNoneMatch: '*',
    size: sigInfo.size,
    verifyExisting: async () => {
      await verifyExistingPublicText({
        url: sigPublicUrl,
        expectedText: signature,
        expectedContentType: 'text/plain; charset=utf-8',
        expectedCacheControl: IMMUTABLE_CACHE_CONTROL,
        fetchImpl,
        sleep,
        attempts: verifyAttempts,
      });
    },
  });
  uploaded.push(sigUpload.result);

  const sumsUpload = await putConditionalFileOrVerifyExisting({
    client,
    key: sumsKey,
    filePath: sumsPath,
    contentType: 'text/plain; charset=utf-8',
    cacheControl: IMMUTABLE_CACHE_CONTROL,
    ifNoneMatch: '*',
    size: sumsInfo.size,
    verifyExisting: async () => {
      await verifyExistingPublicText({
        url: sumsPublicUrl,
        expectedText: sumsRaw.toString('utf8'),
        expectedContentType: 'text/plain; charset=utf-8',
        expectedCacheControl: IMMUTABLE_CACHE_CONTROL,
        fetchImpl,
        sleep,
        attempts: verifyAttempts,
      });
    },
  });
  uploaded.push(sumsUpload.result);

  const versionManifestUpload = await putConditionalFileOrVerifyExisting({
    client,
    key: versionManifestKey,
    filePath: manifestPath,
    contentType: 'application/json; charset=utf-8',
    cacheControl: IMMUTABLE_CACHE_CONTROL,
    ifNoneMatch: '*',
    size: Buffer.byteLength(manifestRaw),
    verifyExisting: async () => {
      await verifyExistingPublicText({
        url: versionManifestPublicUrl,
        expectedText: manifestRaw,
        expectedContentType: 'application/json; charset=utf-8',
        expectedCacheControl: IMMUTABLE_CACHE_CONTROL,
        fetchImpl,
        sleep,
        attempts: verifyAttempts,
      });
    },
  });
  uploaded.push(versionManifestUpload.result);

  const dmgReadback = await verifyPublicArtifact({
    url: expectedDmgUrl,
    expectedSha256: dmgInfo.sha256,
    expectedBytes: dmgInfo.size,
    expectedContentType: 'application/octet-stream',
    expectedCacheControl: IMMUTABLE_CACHE_CONTROL,
    fetchImpl,
    sleep,
    attempts: verifyAttempts,
  });
  const tarReadback = await verifyPublicArtifact({
    url: expectedTarUrl,
    expectedSha256: tarInfo.sha256,
    expectedBytes: tarInfo.size,
    signature,
    pubkey,
    expectedContentType: 'application/gzip',
    expectedCacheControl: IMMUTABLE_CACHE_CONTROL,
    fetchImpl,
    sleep,
    attempts: verifyAttempts,
  });
  const sigReadback = await verifyPublicText({
    url: sigPublicUrl,
    expectedText: signature,
    expectedContentType: 'text/plain; charset=utf-8',
    expectedCacheControl: IMMUTABLE_CACHE_CONTROL,
    fetchImpl,
    sleep,
    attempts: verifyAttempts,
  });

  const manifestBuffer = Buffer.from(manifestRaw, 'utf8');
  const latestUpload = await putConditionalBuffer({
    client,
    key: manifestKey,
    buffer: manifestBuffer,
    contentType: 'application/json; charset=utf-8',
    cacheControl: LATEST_CACHE_CONTROL,
    ...(prevEtag !== null ? { ifMatch: prevEtag } : { ifNoneMatch: '*' }),
  });
  uploaded.push(latestUpload);

  const latestPublicUrl = `${publicBaseUrl}/latest-macos.json`;
  const verifiedManifest = await verifyPublicManifest({
    url: latestPublicUrl,
    expectedVersion: version,
    expectedInstallerUrl: expectedTarUrl,
    expectedSignature: signature,
    ...(manifest.notes !== undefined ? { expectedNotes: manifest.notes } : {}),
    platformKey: 'darwin-aarch64',
    publicBaseUrl,
    fetchImpl,
    sleep,
    attempts: verifyAttempts,
  });

  const summary = {
    version,
    dmgUrl: expectedDmgUrl,
    updaterUrl: expectedTarUrl,
    latestUrl: latestPublicUrl,
    dmgBytes: dmgInfo.size,
    updaterBytes: tarInfo.size,
    dmgSha256: dmgInfo.sha256,
    updaterSha256: tarInfo.sha256,
    dmgReadback,
    tarReadback,
    sigReadback,
    verifiedVersion: verifiedManifest.version,
    uploaded,
  };
  assertNoSecretLogging(summary, [
    client.accessKeyId,
    client.secretAccessKey,
    env.R2_ACCESS_KEY_ID,
    env.R2_SECRET_ACCESS_KEY,
  ]);
  return summary;
}

function parseCliArgs(argv) {
  let directory = null;
  let publicBaseUrl;
  let bucket;
  let platform = 'windows-x86_64';
  let target;
  let releaseId;
  let version;
  let privateCandidate = false;
  let confirmDirectProductionPublish = false;
  let sourceSha;
  let notes;
  let pubDate;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--public-base-url') {
      publicBaseUrl = argv[++i];
      if (!publicBaseUrl) throw new Error('Missing value for --public-base-url');
    } else if (arg === '--bucket') {
      bucket = argv[++i];
      if (!bucket) throw new Error('Missing value for --bucket');
    } else if (arg === '--platform') {
      platform = argv[++i];
      if (!platform || !['windows-x86_64', 'darwin-aarch64'].includes(platform)) {
        throw new Error(`Unsupported --platform value: ${platform}`);
      }
    } else if (arg === '--target') {
      target = argv[++i];
      if (!target || !['windows-x86_64', 'darwin-aarch64'].includes(target)) {
        throw new Error(`Unsupported --target value: ${target}`);
      }
    } else if (arg === '--release-id') {
      releaseId = argv[++i];
      if (!releaseId) throw new Error('Missing value for --release-id');
    } else if (arg === '--version') {
      version = argv[++i];
      if (!version) throw new Error('Missing value for --version');
    } else if (arg === '--source-sha') {
      sourceSha = argv[++i];
      if (!sourceSha) throw new Error('Missing value for --source-sha');
    } else if (arg === '--notes') {
      notes = argv[++i];
      if (notes === undefined) throw new Error('Missing value for --notes');
    } else if (arg === '--pub-date') {
      pubDate = argv[++i];
      if (!pubDate) throw new Error('Missing value for --pub-date');
    } else if (arg === '--private-candidate' || arg === '--seal-candidate') {
      privateCandidate = true;
    } else if (arg === '--confirm-direct-production-publish') {
      confirmDirectProductionPublish = true;
    } else if (!arg.startsWith('--') && !directory) {
      directory = arg;
    } else {
      throw new Error(
        'Usage: node scripts/publish-r2-release.mjs <signed-directory> [--platform <windows-x86_64|darwin-aarch64>] [--bucket <name>] [--public-base-url <url>] [--confirm-direct-production-publish]\n'
        + '   or: node scripts/publish-r2-release.mjs <signed-directory> --private-candidate --release-id <rel_...> --target <windows-x86_64|darwin-aarch64> --version <X.Y.Z> [--source-sha <sha>] [--notes <text>] [--pub-date <RFC3339>]',
      );
    }
  }
  if (!directory) {
    throw new Error(
      'Usage: node scripts/publish-r2-release.mjs <signed-directory> [--platform <windows-x86_64|darwin-aarch64>] [--bucket <name>] [--public-base-url <url>] [--confirm-direct-production-publish]\n'
      + '   or: node scripts/publish-r2-release.mjs <signed-directory> --private-candidate --release-id <rel_...> --target <windows-x86_64|darwin-aarch64> --version <X.Y.Z> [--source-sha <sha>] [--notes <text>] [--pub-date <RFC3339>]',
    );
  }
  return {
    directory,
    publicBaseUrl,
    bucket,
    platform,
    target,
    releaseId,
    version,
    privateCandidate,
    confirmDirectProductionPublish,
    sourceSha,
    notes,
    pubDate,
  };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.privateCandidate) {
    const summary = await sealCandidateToPrivateR2(args.directory, {
      releaseId: args.releaseId,
      target: args.target ?? args.platform,
      version: args.version,
      ...(args.sourceSha !== undefined ? { source_sha: args.sourceSha } : {}),
      ...(args.notes !== undefined ? { notes: args.notes } : {}),
      ...(args.pubDate !== undefined ? { pub_date: args.pubDate } : {}),
    });
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }
  if (!args.confirmDirectProductionPublish) {
    throw new Error(
      'Direct production publish is disabled by default. Seal candidates to the private bucket with --private-candidate and promote them via scripts/promote-release.mjs; to intentionally perform legacy direct production publishing, pass --confirm-direct-production-publish.',
    );
  }
  const publishFn = args.platform === 'darwin-aarch64'
    ? publishMacosReleaseToR2
    : publishReleaseToR2;
  const summary = await publishFn(args.directory, {
    ...(args.publicBaseUrl ? { publicBaseUrl: args.publicBaseUrl } : {}),
    ...(args.bucket ? { bucket: args.bucket } : {}),
  });
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`[publish-r2-release] ERROR: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
