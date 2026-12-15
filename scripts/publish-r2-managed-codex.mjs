import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyInstaller } from './agenteam-release.mjs';
import {
  DEFAULT_R2_BUCKET,
  IMMUTABLE_CACHE_CONTROL,
  LATEST_CACHE_CONTROL,
  R2S3Client,
} from './publish-r2-release.mjs';

export const DEFAULT_MANAGED_CODEX_PUBLIC_BASE_URL =
  'https://download.agenteamhub.com/components/codex/runtime-sets';
export const DEFAULT_MANAGED_CODEX_R2_PREFIX = 'components/codex/runtime-sets';
export const MANAGED_CODEX_R2_KEY_PREFIX = 'components/codex/';

const SUPPORTED_PLATFORMS = new Set(['win32-x64', 'darwin-arm64', 'darwin-x64']);
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const R2_KEY_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function pickNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') {
      return value;
    }
  }
  return undefined;
}

export function resolveManagedCodexR2Config(env = process.env, options = {}) {
  const config = {
    accountId: pickNonEmpty(options.accountId, env.R2_COMPONENTS_ACCOUNT_ID, env.R2_ACCOUNT_ID),
    accessKeyId: pickNonEmpty(
      options.accessKeyId,
      env.R2_COMPONENTS_ACCESS_KEY_ID,
      env.R2_ACCESS_KEY_ID,
    ),
    secretAccessKey: pickNonEmpty(
      options.secretAccessKey,
      env.R2_COMPONENTS_SECRET_ACCESS_KEY,
      env.R2_SECRET_ACCESS_KEY,
    ),
    bucket: pickNonEmpty(
      options.bucket,
      env.R2_COMPONENTS_BUCKET,
      env.R2_BUCKET,
      DEFAULT_R2_BUCKET,
    ),
    endpointUrl: pickNonEmpty(options.endpointUrl, env.R2_COMPONENTS_ENDPOINT_URL, env.R2_ENDPOINT_URL),
  };

  const missing = [];
  if (!config.accountId && !config.endpointUrl) {
    missing.push('R2_COMPONENTS_ACCOUNT_ID or R2_ACCOUNT_ID');
  }
  if (!config.accessKeyId) {
    missing.push('R2_COMPONENTS_ACCESS_KEY_ID or R2_ACCESS_KEY_ID');
  }
  if (!config.secretAccessKey) {
    missing.push('R2_COMPONENTS_SECRET_ACCESS_KEY or R2_SECRET_ACCESS_KEY');
  }
  if (missing.length > 0) {
    throw new Error(`Missing Managed Codex R2 credentials: ${missing.join('; ')}`);
  }
  return config;
}

function assertValidManagedCodexKeySegments(key, kind) {
  const segments = key.split('/');
  for (const segment of segments) {
    if (
      segment === ''
      || segment === '.'
      || segment === '..'
      || segment.includes('\\')
      || !R2_KEY_SEGMENT_RE.test(segment)
    ) {
      throw new Error(
        `Invalid Managed Codex ${kind} (path traversal or invalid segment): ${JSON.stringify(key)}`,
      );
    }
  }
}

export function assertManagedCodexObjectKey(key) {
  if (typeof key !== 'string' || key.length === 0) {
    throw new Error('Invalid Managed Codex R2 object key: key must be a non-empty string');
  }
  if (!key.startsWith(MANAGED_CODEX_R2_KEY_PREFIX)) {
    throw new Error(
      `Refusing to write Managed Codex object outside ${MANAGED_CODEX_R2_KEY_PREFIX}: ${JSON.stringify(key)}`,
    );
  }
  assertValidManagedCodexKeySegments(key, 'R2 object key');
  return key;
}

function normalizeManagedCodexR2Prefix(rawPrefix) {
  const prefix = String(rawPrefix ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (prefix !== 'components/codex' && !prefix.startsWith(MANAGED_CODEX_R2_KEY_PREFIX)) {
    throw new Error(
      `Refusing Managed Codex R2 prefix outside ${MANAGED_CODEX_R2_KEY_PREFIX}: ${JSON.stringify(prefix)}`,
    );
  }
  assertValidManagedCodexKeySegments(prefix, 'R2 prefix');
  return prefix;
}

async function readDefaultCodexVersion(repoRoot) {
  const raw = await readFile(join(repoRoot, 'src/shared/managed-codex-runtime.json'), 'utf8');
  const parsed = JSON.parse(raw);
  const version = String(parsed?.version ?? '').trim();
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid managed-codex-runtime.json version: ${version}`);
  }
  return version;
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
  throw new Error(`Public artifact HEAD verification failed for ${url}: ${lastDetail}`);
}

async function verifyPublicText({ url, expectedText, fetchImpl, sleep, attempts = 5 }) {
  let lastDetail = '';
  for (let i = 1; i <= attempts; i += 1) {
    try {
      const res = await fetchImpl(`${url}?_verify=${Date.now()}`, {
        method: 'GET',
        headers: { 'cache-control': 'no-cache' },
      });
      if (res.status === 200) {
        const text = await res.text();
        if (text.trim() === expectedText.trim()) {
          return text;
        }
        lastDetail = `Body mismatch (got ${text.length} chars, expected ${expectedText.length} chars)`;
      } else {
        lastDetail = `HTTP ${res.status}`;
      }
    } catch (err) {
      lastDetail = err instanceof Error ? err.message : String(err);
    }
    if (i < attempts) await sleep(1500 * i);
  }
  throw new Error(`Public GET verification failed for ${url}: ${lastDetail}`);
}

/**
 * Publish packaged & signed Managed Codex runtime sets directly to Cloudflare R2:
 * 1. Locally verify manifest-v1.json + manifest-v1.json.sig and zip + artifact signature
 *    against src-tauri/component-resources.pub before uploading anything.
 * 2. Upload immutable zip + sha256 first, then HEAD-verify exact byte length on CDN.
 * 3. Upload manifest-v1.json + manifest-v1.json.sig with no-cache headers.
 * 4. GET-verify both manifest-v1.json and manifest-v1.json.sig from public CDN.
 */
export async function publishManagedCodexToR2(outDir, options = {}) {
  const repoRoot = resolve(import.meta.dirname, '..');
  const rootDir = resolve(outDir);
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  const codexVersion = String(
    options.codexVersion ?? (await readDefaultCodexVersion(repoRoot)),
  ).trim();
  if (!SEMVER_RE.test(codexVersion)) {
    throw new Error(`Invalid codexVersion: ${codexVersion}`);
  }
  const runtimeSet = `codex-${codexVersion}`;

  const platforms = options.platforms ?? ['win32-x64'];
  if (!Array.isArray(platforms) || platforms.length === 0) {
    throw new Error('At least one platform is required');
  }
  for (const platform of platforms) {
    if (!SUPPORTED_PLATFORMS.has(platform)) {
      throw new Error(`Unsupported Managed Codex platform: ${platform}`);
    }
  }

  const publicBaseUrl = String(
    options.publicBaseUrl ?? env.MANAGED_CODEX_PUBLIC_BASE_URL ?? DEFAULT_MANAGED_CODEX_PUBLIC_BASE_URL,
  ).trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^\s]+$/.test(publicBaseUrl)) {
    throw new Error(`Invalid publicBaseUrl: ${publicBaseUrl}`);
  }

  const r2Prefix = normalizeManagedCodexR2Prefix(
    options.r2Prefix ?? env.MANAGED_CODEX_R2_PREFIX ?? DEFAULT_MANAGED_CODEX_R2_PREFIX,
  );

  const componentPubKey = (
    options.componentPublicKey
    ?? await readFile(join(repoRoot, 'src-tauri/component-resources.pub'), 'utf8')
  ).trim();

  const client = options.client ?? new R2S3Client({
    ...resolveManagedCodexR2Config(env, options),
    fetchImpl,
    sleep,
    multipartThresholdBytes: options.multipartThresholdBytes,
    partSizeBytes: options.partSizeBytes,
    partConcurrency: options.partConcurrency,
  });

  const results = [];

  for (const platform of platforms) {
    const platformDir = join(rootDir, 'sets', runtimeSet, platform);
    const manifestPath = join(platformDir, 'manifest-v1.json');
    const manifestSigPath = join(platformDir, 'manifest-v1.json.sig');
    const zipName = `managed-codex-${codexVersion}-${platform}.zip`;
    const zipPath = join(platformDir, 'artifacts', zipName);
    const sha256Path = `${zipPath}.sha256`;

    const manifestRaw = await readFile(manifestPath, 'utf8');
    const manifestSig = (await readFile(manifestSigPath, 'utf8')).trim();
    const manifest = JSON.parse(manifestRaw);

    if (
      manifest?.schemaVersion !== 1
      || manifest?.runtimeSet !== runtimeSet
      || manifest?.codexVersion !== codexVersion
      || manifest?.platform !== platform
    ) {
      throw new Error(`Invalid manifest metadata in ${manifestPath}`);
    }

    const artifact = manifest?.artifacts?.[platform];
    const expectedZipUrl = `${publicBaseUrl}/${runtimeSet}/${platform}/artifacts/${zipName}`;
    if (!artifact || artifact.url !== expectedZipUrl || !artifact.signature) {
      throw new Error(
        `Invalid manifest artifact entry for ${platform}: expected url=${expectedZipUrl}`,
      );
    }

    // 1. Verify both manifest signature and artifact zip signature against component-resources.pub
    await verifyInstaller(manifestPath, manifestSig, componentPubKey);
    await verifyInstaller(zipPath, artifact.signature, componentPubKey);

    const zipStat = await stat(zipPath);
    await stat(sha256Path);

    const platformPrefix = `${r2Prefix}/${runtimeSet}/${platform}`;
    const zipKey = assertManagedCodexObjectKey(`${platformPrefix}/artifacts/${zipName}`);
    const sha256Key = assertManagedCodexObjectKey(`${zipKey}.sha256`);
    const manifestKey = assertManagedCodexObjectKey(`${platformPrefix}/manifest-v1.json`);
    const manifestSigKey = assertManagedCodexObjectKey(`${manifestKey}.sig`);
    const uploaded = [];

    // 2. Upload immutable zip + sha256 first
    uploaded.push(
      await client.uploadFile(zipKey, zipPath, {
        contentType: 'application/zip',
        cacheControl: IMMUTABLE_CACHE_CONTROL,
      }),
    );
    uploaded.push(
      await client.uploadFile(sha256Key, sha256Path, {
        contentType: 'text/plain; charset=utf-8',
        cacheControl: IMMUTABLE_CACHE_CONTROL,
      }),
    );

    // 3. Verify public CDN HEAD on zip before publishing manifest
    const zipHead = await verifyPublicHead({
      url: expectedZipUrl,
      expectedBytes: zipStat.size,
      fetchImpl,
      sleep,
      attempts: options.verifyAttempts ?? 5,
    });

    // 4. Upload manifest-v1.json + manifest-v1.json.sig
    uploaded.push(
      await client.uploadFile(manifestKey, manifestPath, {
        contentType: 'application/json; charset=utf-8',
        cacheControl: LATEST_CACHE_CONTROL,
      }),
    );
    uploaded.push(
      await client.uploadFile(manifestSigKey, manifestSigPath, {
        contentType: 'text/plain; charset=utf-8',
        cacheControl: LATEST_CACHE_CONTROL,
      }),
    );

    // 5. Verify public CDN GET for manifest and signature
    const manifestUrl = `${publicBaseUrl}/${runtimeSet}/${platform}/manifest-v1.json`;
    const manifestSigUrl = `${publicBaseUrl}/${runtimeSet}/${platform}/manifest-v1.json.sig`;
    await verifyPublicText({
      url: manifestUrl,
      expectedText: manifestRaw,
      fetchImpl,
      sleep,
      attempts: options.verifyAttempts ?? 5,
    });
    await verifyPublicText({
      url: manifestSigUrl,
      expectedText: manifestSig,
      fetchImpl,
      sleep,
      attempts: options.verifyAttempts ?? 5,
    });

    results.push({
      platform,
      runtimeSet,
      codexVersion,
      manifestUrl,
      manifestSigUrl,
      zipUrl: expectedZipUrl,
      zipBytes: zipStat.size,
      zipHead,
      uploaded,
    });
  }

  return {
    codexVersion,
    runtimeSet,
    platforms: results,
  };
}

function parseCliArgs(argv) {
  let outDir = null;
  let codexVersion;
  let platforms;
  let publicBaseUrl;
  let bucket;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--codex-version') {
      codexVersion = argv[++i];
      if (!codexVersion) throw new Error('Missing value for --codex-version');
    } else if (arg === '--platforms') {
      const raw = argv[++i];
      if (!raw) throw new Error('Missing value for --platforms');
      platforms = raw.split(',').map((p) => p.trim()).filter(Boolean);
    } else if (arg === '--public-base-url') {
      publicBaseUrl = argv[++i];
      if (!publicBaseUrl) throw new Error('Missing value for --public-base-url');
    } else if (arg === '--bucket') {
      bucket = argv[++i];
      if (!bucket) throw new Error('Missing value for --bucket');
    } else if (!arg.startsWith('--') && !outDir) {
      outDir = arg;
    } else {
      throw new Error(
        'Usage: node scripts/publish-r2-managed-codex.mjs <out-dir> [--codex-version <ver>] [--platforms <list>] [--bucket <name>] [--public-base-url <url>]',
      );
    }
  }
  if (!outDir) {
    throw new Error(
      'Usage: node scripts/publish-r2-managed-codex.mjs <out-dir> [--codex-version <ver>] [--platforms <list>] [--bucket <name>] [--public-base-url <url>]',
    );
  }
  return { outDir, codexVersion, platforms, publicBaseUrl, bucket };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { outDir, codexVersion, platforms, publicBaseUrl, bucket } = parseCliArgs(process.argv.slice(2));
  const summary = await publishManagedCodexToR2(outDir, {
    ...(codexVersion ? { codexVersion } : {}),
    ...(platforms ? { platforms } : {}),
    ...(publicBaseUrl ? { publicBaseUrl } : {}),
    ...(bucket ? { bucket } : {}),
  });
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}
