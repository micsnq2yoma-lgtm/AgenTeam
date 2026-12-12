import { createHash, createHmac } from 'node:crypto';
import { open, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RELEASE_BASE_URL } from './agenteam-release.mjs';

export const DEFAULT_R2_BUCKET = 'agenteam-downloads';
export const DEFAULT_MULTIPART_THRESHOLD_BYTES = 32 * 1024 * 1024; // 32 MiB
export const DEFAULT_PART_SIZE_BYTES = 32 * 1024 * 1024; // 32 MiB (R2 S3 min is 5 MiB)
export const DEFAULT_PART_CONCURRENCY = 4;
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
export const LATEST_CACHE_CONTROL = 'no-cache, max-age=0';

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
  }) {
    if (!accountId && !endpointUrl) {
      throw new Error('Missing R2_ACCOUNT_ID');
    }
    if (!accessKeyId || !secretAccessKey) {
      throw new Error('Missing R2_ACCESS_KEY_ID or R2_SECRET_ACCESS_KEY');
    }
    if (!bucket) {
      throw new Error('Missing R2_BUCKET');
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

  async sendSigned({ method, key, query = {}, headers = {}, body = Buffer.alloc(0), maxAttempts = 3 }) {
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

  async putObjectBuffer(key, buffer, { contentType, cacheControl } = {}) {
    const headers = {};
    if (contentType) headers['content-type'] = contentType;
    if (cacheControl) headers['cache-control'] = cacheControl;
    await this.sendSigned({
      method: 'PUT',
      key,
      headers,
      body: buffer,
    });
  }

  async uploadFile(key, filePath, { contentType, cacheControl } = {}) {
    const info = await stat(filePath);
    if (info.size < this.multipartThresholdBytes) {
      const data = await readFile(filePath);
      await this.putObjectBuffer(key, data, { contentType, cacheControl });
      return { key, size: info.size, multipart: false, parts: 1 };
    }
    return this.uploadFileMultipart(key, filePath, info.size, { contentType, cacheControl });
  }

  async uploadFileMultipart(key, filePath, totalSize, { contentType, cacheControl } = {}) {
    const initHeaders = {};
    if (contentType) initHeaders['content-type'] = contentType;
    if (cacheControl) initHeaders['cache-control'] = cacheControl;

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

      await this.sendSigned({
        method: 'POST',
        key,
        query: { uploadId },
        headers: { 'content-type': 'application/xml' },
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
}

async function verifyPublicHead({ url, expectedBytes, fetchImpl, sleep, attempts = 5 }) {
  let lastDetail = '';
  for (let i = 1; i <= attempts; i += 1) {
    try {
      const res = await fetchImpl(url, { method: 'HEAD' });
      const lengthHeader = res.headers.get('content-length');
      const remoteBytes = lengthHeader ? Number(lengthHeader) : NaN;
      if (res.status === 200 && remoteBytes === expectedBytes) {
        return { status: res.status, contentLength: remoteBytes };
      }
      lastDetail = `HTTP ${res.status}, Content-Length=${lengthHeader} (expected ${expectedBytes})`;
    } catch (err) {
      lastDetail = err instanceof Error ? err.message : String(err);
    }
    if (i < attempts) await sleep(1500 * i);
  }
  throw new Error(`Public installer HEAD verification failed for ${url}: ${lastDetail}`);
}

async function verifyPublicLatestManifest({
  url,
  expectedVersion,
  expectedInstallerUrl,
  expectedSignature,
  platformKey = 'windows-x86_64',
  fetchImpl,
  sleep,
  attempts = 5,
}) {
  let lastDetail = '';
  for (let i = 1; i <= attempts; i += 1) {
    try {
      const res = await fetchImpl(`${url}?_verify=${Date.now()}`, {
        method: 'GET',
        headers: { 'cache-control': 'no-cache' },
      });
      if (res.status === 200) {
        const json = await res.json();
        const entry = json?.platforms?.[platformKey];
        if (
          json?.version === expectedVersion
          && entry?.url === expectedInstallerUrl
          && entry?.signature === expectedSignature
        ) {
          return json;
        }
        lastDetail = `Manifest mismatch (${platformKey}): version=${json?.version} (expected ${expectedVersion}), url=${entry?.url}`;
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

/**
 * Publish a signed & verified candidate directory directly to Cloudflare R2:
 * 1. Upload releases/v<ver>/{exe, sig, SHA256SUMS, latest.json} (immutable cache; multipart for >32MiB)
 * 2. HEAD verify https://download.agenteamhub.com/releases/v<ver>/<exe> (HTTP 200 + exact byte count)
 * 3. Overwrite releases/latest.json (no-cache, max-age=0)
 * 4. GET verify https://download.agenteamhub.com/releases/latest.json matches version/url/signature
 */
export async function publishReleaseToR2(directory, options = {}) {
  const dir = resolve(directory);
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  const publicBaseUrl = String(
    options.publicBaseUrl ?? env.RELEASE_PUBLIC_BASE_URL ?? DEFAULT_RELEASE_BASE_URL,
  ).trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^\s]+$/.test(publicBaseUrl)) {
    throw new Error(`Invalid publicBaseUrl: ${publicBaseUrl}`);
  }

  const manifestPath = join(dir, 'latest.json');
  const manifestRaw = await readFile(manifestPath, 'utf8');
  const manifest = JSON.parse(manifestRaw);
  const version = String(manifest?.version || '').trim();
  const winEntry = manifest?.platforms?.['windows-x86_64'];
  if (!/^\d+\.\d+\.\d+$/.test(version) || !winEntry?.url || !winEntry?.signature) {
    throw new Error(`Invalid latest.json in ${dir}: expected version and windows-x86_64 url/signature`);
  }

  const exeName = `AgenTeam_${version}_x64-setup.exe`;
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

  const exeStat = await stat(exePath);
  await stat(sigPath);
  await stat(sumsPath);

  const client = options.client ?? new R2S3Client({
    accountId: options.accountId ?? env.R2_ACCOUNT_ID,
    accessKeyId: options.accessKeyId ?? env.R2_ACCESS_KEY_ID,
    secretAccessKey: options.secretAccessKey ?? env.R2_SECRET_ACCESS_KEY,
    bucket: options.bucket ?? env.R2_BUCKET ?? DEFAULT_R2_BUCKET,
    endpointUrl: options.endpointUrl ?? env.R2_ENDPOINT_URL,
    fetchImpl,
    sleep,
    multipartThresholdBytes: options.multipartThresholdBytes,
    partSizeBytes: options.partSizeBytes,
    partConcurrency: options.partConcurrency,
  });

  const versionPrefix = `releases/v${version}`;
  const uploaded = [];

  // 1. Upload versioned artifacts first (immutable)
  uploaded.push(
    await client.uploadFile(`${versionPrefix}/${exeName}`, exePath, {
      contentType: 'application/octet-stream',
      cacheControl: IMMUTABLE_CACHE_CONTROL,
    }),
  );
  uploaded.push(
    await client.uploadFile(`${versionPrefix}/${sigName}`, sigPath, {
      contentType: 'text/plain; charset=utf-8',
      cacheControl: IMMUTABLE_CACHE_CONTROL,
    }),
  );
  uploaded.push(
    await client.uploadFile(`${versionPrefix}/SHA256SUMS`, sumsPath, {
      contentType: 'text/plain; charset=utf-8',
      cacheControl: IMMUTABLE_CACHE_CONTROL,
    }),
  );
  uploaded.push(
    await client.uploadFile(`${versionPrefix}/latest.json`, manifestPath, {
      contentType: 'application/json; charset=utf-8',
      cacheControl: IMMUTABLE_CACHE_CONTROL,
    }),
  );

  // 2. Verify public CDN HEAD returns HTTP 200 and exact byte length BEFORE flipping latest.json
  const headCheck = await verifyPublicHead({
    url: expectedInstallerUrl,
    expectedBytes: exeStat.size,
    fetchImpl,
    sleep,
    attempts: options.verifyAttempts ?? 5,
  });

  // 3. Flip production releases/latest.json with no-cache headers
  const latestUpload = await client.uploadFile('releases/latest.json', manifestPath, {
    contentType: 'application/json; charset=utf-8',
    cacheControl: LATEST_CACHE_CONTROL,
  });
  uploaded.push(latestUpload);

  // 4. Verify GET releases/latest.json reflects the exact new version & signature
  const latestPublicUrl = `${publicBaseUrl}/latest.json`;
  const verifiedManifest = await verifyPublicLatestManifest({
    url: latestPublicUrl,
    expectedVersion: version,
    expectedInstallerUrl,
    expectedSignature: winEntry.signature,
    fetchImpl,
    sleep,
    attempts: options.verifyAttempts ?? 5,
  });

  return {
    version,
    installerUrl: expectedInstallerUrl,
    latestUrl: latestPublicUrl,
    installerBytes: exeStat.size,
    headCheck,
    verifiedVersion: verifiedManifest.version,
    uploaded,
  };
}

/**
 * Publish a signed & notarized macOS candidate directory directly to Cloudflare R2
 * on the isolated `releases/latest-macos.json` feed (never touches Windows `releases/latest.json`):
 * 1. Upload releases/v<ver>/{dmg, app.tar.gz, app.tar.gz.sig, SHA256SUMS.macos, latest-macos.json}
 * 2. HEAD verify both .dmg and .app.tar.gz (HTTP 200 + exact byte lengths)
 * 3. Overwrite releases/latest-macos.json (no-cache, max-age=0)
 * 4. GET verify https://download.agenteamhub.com/releases/latest-macos.json
 */
export async function publishMacosReleaseToR2(directory, options = {}) {
  const dir = resolve(directory);
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  const publicBaseUrl = String(
    options.publicBaseUrl ?? env.RELEASE_PUBLIC_BASE_URL ?? DEFAULT_RELEASE_BASE_URL,
  ).trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^\s]+$/.test(publicBaseUrl)) {
    throw new Error(`Invalid publicBaseUrl: ${publicBaseUrl}`);
  }

  const manifestPath = join(dir, 'latest-macos.json');
  const manifestRaw = await readFile(manifestPath, 'utf8');
  const manifest = JSON.parse(manifestRaw);
  const version = String(manifest?.version || '').trim();
  const macEntry = manifest?.platforms?.['darwin-aarch64'];
  if (!/^\d+\.\d+\.\d+$/.test(version) || !macEntry?.url || !macEntry?.signature) {
    throw new Error(`Invalid latest-macos.json in ${dir}: expected version and darwin-aarch64 url/signature`);
  }

  const dmgName = `AgenTeam_${version}_aarch64.dmg`;
  const tarName = `AgenTeam_${version}_aarch64.app.tar.gz`;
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

  const dmgStat = await stat(dmgPath);
  const tarStat = await stat(tarPath);
  await stat(sigPath);
  await stat(sumsPath);

  const client = options.client ?? new R2S3Client({
    accountId: options.accountId ?? env.R2_ACCOUNT_ID,
    accessKeyId: options.accessKeyId ?? env.R2_ACCESS_KEY_ID,
    secretAccessKey: options.secretAccessKey ?? env.R2_SECRET_ACCESS_KEY,
    bucket: options.bucket ?? env.R2_BUCKET ?? DEFAULT_R2_BUCKET,
    endpointUrl: options.endpointUrl ?? env.R2_ENDPOINT_URL,
    fetchImpl,
    sleep,
    multipartThresholdBytes: options.multipartThresholdBytes,
    partSizeBytes: options.partSizeBytes,
    partConcurrency: options.partConcurrency,
  });

  const versionPrefix = `releases/v${version}`;
  const uploaded = [];

  uploaded.push(
    await client.uploadFile(`${versionPrefix}/${dmgName}`, dmgPath, {
      contentType: 'application/octet-stream',
      cacheControl: IMMUTABLE_CACHE_CONTROL,
    }),
  );
  uploaded.push(
    await client.uploadFile(`${versionPrefix}/${tarName}`, tarPath, {
      contentType: 'application/gzip',
      cacheControl: IMMUTABLE_CACHE_CONTROL,
    }),
  );
  uploaded.push(
    await client.uploadFile(`${versionPrefix}/${sigName}`, sigPath, {
      contentType: 'text/plain; charset=utf-8',
      cacheControl: IMMUTABLE_CACHE_CONTROL,
    }),
  );
  uploaded.push(
    await client.uploadFile(`${versionPrefix}/SHA256SUMS.macos`, sumsPath, {
      contentType: 'text/plain; charset=utf-8',
      cacheControl: IMMUTABLE_CACHE_CONTROL,
    }),
  );
  uploaded.push(
    await client.uploadFile(`${versionPrefix}/latest-macos.json`, manifestPath, {
      contentType: 'application/json; charset=utf-8',
      cacheControl: IMMUTABLE_CACHE_CONTROL,
    }),
  );

  const dmgHeadCheck = await verifyPublicHead({
    url: expectedDmgUrl,
    expectedBytes: dmgStat.size,
    fetchImpl,
    sleep,
    attempts: options.verifyAttempts ?? 5,
  });
  const tarHeadCheck = await verifyPublicHead({
    url: expectedTarUrl,
    expectedBytes: tarStat.size,
    fetchImpl,
    sleep,
    attempts: options.verifyAttempts ?? 5,
  });

  const latestUpload = await client.uploadFile('releases/latest-macos.json', manifestPath, {
    contentType: 'application/json; charset=utf-8',
    cacheControl: LATEST_CACHE_CONTROL,
  });
  uploaded.push(latestUpload);

  const latestPublicUrl = `${publicBaseUrl}/latest-macos.json`;
  const verifiedManifest = await verifyPublicLatestManifest({
    url: latestPublicUrl,
    expectedVersion: version,
    expectedInstallerUrl: expectedTarUrl,
    expectedSignature: macEntry.signature,
    platformKey: 'darwin-aarch64',
    fetchImpl,
    sleep,
    attempts: options.verifyAttempts ?? 5,
  });

  return {
    version,
    dmgUrl: expectedDmgUrl,
    updaterUrl: expectedTarUrl,
    latestUrl: latestPublicUrl,
    dmgBytes: dmgStat.size,
    updaterBytes: tarStat.size,
    dmgHeadCheck,
    tarHeadCheck,
    verifiedVersion: verifiedManifest.version,
    uploaded,
  };
}

function parseCliArgs(argv) {
  let directory = null;
  let publicBaseUrl;
  let bucket;
  let platform = 'windows-x86_64';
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
    } else if (!arg.startsWith('--') && !directory) {
      directory = arg;
    } else {
      throw new Error(
        'Usage: node scripts/publish-r2-release.mjs <signed-directory> [--platform <windows-x86_64|darwin-aarch64>] [--bucket <name>] [--public-base-url <url>]',
      );
    }
  }
  if (!directory) {
    throw new Error(
      'Usage: node scripts/publish-r2-release.mjs <signed-directory> [--platform <windows-x86_64|darwin-aarch64>] [--bucket <name>] [--public-base-url <url>]',
    );
  }
  return { directory, publicBaseUrl, bucket, platform };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { directory, publicBaseUrl, bucket, platform } = parseCliArgs(process.argv.slice(2));
  const publishFn = platform === 'darwin-aarch64' ? publishMacosReleaseToR2 : publishReleaseToR2;
  const summary = await publishFn(directory, {
    ...(publicBaseUrl ? { publicBaseUrl } : {}),
    ...(bucket ? { bucket } : {}),
  });
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}
