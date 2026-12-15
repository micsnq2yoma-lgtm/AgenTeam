import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_RELEASE_BASE_URL,
  SHA256_LOWER_HEX_RE,
  TAURI_UPDATER_PUBKEY,
  artifactFilenameForTarget,
  assertReleaseId,
  assertReleaseTarget,
  assertStrictSemver,
  buildCandidateArtifactKey,
  buildReleaseManifest,
  renderReleaseManifest,
  targetManifestFilename,
  targetPublicManifestObjectKey,
  validateReleaseManifest,
  verifyInstaller,
} from './agenteam-release.mjs';
import {
  DEFAULT_R2_BUCKET,
  IMMUTABLE_CACHE_CONTROL,
  LATEST_CACHE_CONTROL,
  R2S3Client,
  assertMonotonicVersion,
  hashFileInfo,
  normalizePublicBaseUrl,
  putConditionalBuffer,
  putConditionalFileOrVerifyExisting,
  resolveBetaR2Config,
  verifyPublicArtifact,
  verifyPublicManifest,
  verifyPublicText,
} from './publish-r2-release.mjs';

function assertNoSecretLogging(value, secrets = []) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of secrets) {
    if (secret && text.includes(secret)) {
      throw new Error('Refusing to emit output containing a secret credential');
    }
  }
}

function normalizeHubUrl(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const url = String(raw).trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s]+$/.test(url)) {
    throw new Error(`Invalid Hub URL: ${raw}`);
  }
  return url;
}

function resolveHubConfig(options, env) {
  const hubUrl = normalizeHubUrl(
    options.hubUrl
      ?? options.hubBaseUrl
      ?? env.DESKTOP_RELEASE_HUB_URL
      ?? env.AGENTEAM_HUB_URL
      ?? env.AGENTEAM_HUB_BASE_URL,
  );
  if (!hubUrl) return null;
  const token = options.hubToken
    ?? options.adminToken
    ?? env.DESKTOP_RELEASE_ADMIN_TOKEN;
  if (typeof token !== 'string' || token.trim() === '') {
    throw new Error('Missing DESKTOP_RELEASE_ADMIN_TOKEN for Hub promote callback');
  }
  if (token.trim().startsWith('pt_')) {
    throw new Error(
      'Refusing to use pt_ PublisherToken for desktop release admin promote; use DESKTOP_RELEASE_ADMIN_TOKEN',
    );
  }
  return { hubUrl, token: token.trim() };
}

function createPrivateClient({ env, options, fetchImpl, sleep }) {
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

function createPublicClient({ env, options, fetchImpl, sleep }) {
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

function extractShaCandidates(prefix, targetPrefix, releaseId, target) {
  const found = new Set();
  const regex = new RegExp(`^candidates/${releaseId}/${target}/([0-9a-f]{64})/`);
  for (const item of prefix) {
    const match = String(item).match(regex);
    if (match) found.add(match[1]);
  }
  for (const key of targetPrefix.keys ?? []) {
    const match = String(key).match(regex);
    if (match) found.add(match[1]);
  }
  return [...found];
}

async function readPrivateObjectToFile(privateClient, key, destinationPath) {
  if (typeof privateClient.downloadFile === 'function') {
    try {
      return await privateClient.downloadFile(key, destinationPath);
    } catch (err) {
      throw new Error(
        `Failed to read private candidate object ${key}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (typeof privateClient.getObject === 'function') {
    let existing;
    try {
      existing = await privateClient.getObject(key, { acceptNotFound: true });
    } catch (err) {
      throw new Error(
        `Failed to read private candidate object ${key}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!existing) throw new Error(`Private candidate object not found: ${key}`);
    await writeFile(destinationPath, existing.body);
    const info = await hashFileInfo(destinationPath);
    return { key, ...info, etag: existing.etag };
  }
  throw new Error('Private R2 client supports neither downloadFile nor getObject');
}

async function readPrivateSig(privateClient, key) {
  if (typeof privateClient.getObject === 'function') {
    const existing = await privateClient.getObject(key, { acceptNotFound: true });
    if (!existing) throw new Error(`Private candidate signature not found: ${key}`);
    return existing.body;
  }
  throw new Error('Private R2 client does not support reading candidate signature objects');
}

async function callHubPromote({
  hub,
  releaseId,
  promotedBy,
  fetchImpl,
}) {
  const url = `${hub.hubUrl}/v1/desktop-updates/admin/candidates/${encodeURIComponent(releaseId)}/promote`;
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${hub.token}`,
    },
    body: JSON.stringify(promotedBy ? { promoted_by: promotedBy } : {}),
  });
  if (response.status !== 200) {
    const text = await response.text().catch(() => '');
    throw new Error(
      `Hub promote callback failed with HTTP ${response.status}: ${text.slice(0, 300)}`,
    );
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (body && typeof body === 'object' && body.status !== undefined && body.status !== 'PROMOTED') {
    throw new Error(
      `Hub promote callback returned unexpected status ${JSON.stringify(body.status)}`,
    );
  }
  return {
    status: body?.status ?? 'PROMOTED',
    url,
    ...(body && typeof body === 'object'
      ? {
          release_id: body.release_id ?? releaseId,
          promoted_at: body.promoted_at,
          promoted_by: body.promoted_by,
        }
      : {}),
  };
}

/**
 * Zero-rebuild, zero-resign single-package promotion:
 * private candidate -> verify SHA-256 + minisign -> public versioned objects
 * (If-None-Match: *) -> public stream readback -> conditional latest manifest
 * (If-Match: <prev_etag> or If-None-Match: * for first release) -> optional Hub
 * admin callback with independent DESKTOP_RELEASE_ADMIN_TOKEN.
 */
export async function promoteRelease(options = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const pubkey = options.pubkey ?? TAURI_UPDATER_PUBKEY;
  if (!pubkey) throw new Error('Missing updater public key for Promote verification');

  const releaseId = options.releaseId ?? options.release_id;
  assertReleaseId(releaseId);
  const target = assertReleaseTarget(options.target);
  const version = assertStrictSemver(options.version, 'candidate version');
  let sha256 = options.sha256;
  if (sha256 !== undefined && sha256 !== null) {
    sha256 = String(sha256).trim();
    if (!SHA256_LOWER_HEX_RE.test(sha256)) {
      throw new Error('Invalid sha256: must be 64 lowercase hex characters');
    }
  } else {
    sha256 = null;
  }
  const dryRun = Boolean(options.dryRun ?? options.dry_run);
  const publicBaseUrl = normalizePublicBaseUrl(
    options.publicBaseUrl ?? options.public_base_url ?? env.RELEASE_PUBLIC_BASE_URL ?? DEFAULT_RELEASE_BASE_URL,
  );
  const hub = resolveHubConfig(options, env);
  const verifyAttempts = options.verifyAttempts ?? 5;

  const privateClient = options.privateClient
    ?? options.betaClient
    ?? createPrivateClient({ env, options, fetchImpl, sleep });
  const publicClient = options.client
    ?? createPublicClient({ env, options, fetchImpl, sleep });

  if (!sha256) {
    if (typeof privateClient.listCommonPrefixes !== 'function') {
      throw new Error('Cannot discover candidate sha256; pass --sha256 or use an R2 client supporting listing');
    }
    const targetPrefix = `candidates/${releaseId}/${target}/`;
    const listing = await privateClient.listCommonPrefixes(targetPrefix);
    const candidates = extractShaCandidates(
      listing.prefixes ?? [],
      listing,
      releaseId,
      target,
    );
    if (candidates.length !== 1) {
      throw new Error(
        `Expected exactly one sealed candidate under ${targetPrefix}, found ${candidates.length}`,
      );
    }
    sha256 = candidates[0];
  }

  const artifactName = artifactFilenameForTarget(target, version);
  const artifactKey = buildCandidateArtifactKey({
    release_id: releaseId,
    target,
    version,
    sha256,
  });
  const sigKey = `${artifactKey}.sig`;
  const manifestName = targetManifestFilename(target);
  const manifestKey = targetPublicManifestObjectKey(target);
  const manifestUrl = `${publicBaseUrl}/${manifestName}`;
  const artifactUrl = `${publicBaseUrl}/v${version}/${artifactName}`;
  const publicArtifactKey = `releases/v${version}/${artifactName}`;
  const publicSigKey = `${publicArtifactKey}.sig`;
  const versionManifestKey = `releases/v${version}/${manifestName}`;
  const versionManifestUrl = `${publicBaseUrl}/v${version}/${manifestName}`;
  const contentType = target === 'windows-x86_64'
    ? 'application/octet-stream'
    : 'application/gzip';

  const tempDir = await mkdtemp(join(tmpdir(), 'agenteam-promote-'));
  try {
    // 1. Read & verify private candidate with streamed SHA-256 + minisign
    const privateArtifactPath = join(tempDir, artifactName);
    const downloaded = await readPrivateObjectToFile(privateClient, artifactKey, privateArtifactPath);
    if (downloaded.size <= 0) {
      throw new Error(`Private candidate artifact is empty: ${artifactKey}`);
    }
    if (downloaded.sha256 !== sha256) {
      throw new Error(
        `Private candidate SHA-256 mismatch for ${artifactKey}: got ${downloaded.sha256}, expected ${sha256}`,
      );
    }
    const localHash = await hashFileInfo(privateArtifactPath);
    if (localHash.sha256 !== sha256 || localHash.size !== downloaded.size) {
      throw new Error(`Private candidate re-hash mismatch for ${artifactKey}`);
    }
    const sigRaw = await readPrivateSig(privateClient, sigKey);
    const signature = sigRaw.toString('utf8').trim();
    if (!signature) throw new Error(`Private candidate signature is empty: ${sigKey}`);
    try {
      await verifyInstaller(privateArtifactPath, signature, pubkey);
    } catch (err) {
      throw new Error(
        `Candidate signature verification failed for ${artifactKey}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // 2. Read current public manifest + ETag and assert strict version monotonicity
    let current = null;
    if (typeof publicClient.getObject !== 'function') {
      throw new Error(`Public R2 client does not support reading ${manifestKey}`);
    }
    try {
      current = await publicClient.getObject(manifestKey);
    } catch (err) {
      throw new Error(
        `Failed to read current public manifest ${manifestKey}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    let currentVersion = null;
    let prevEtag = null;
    if (current) {
      let currentManifest;
      try {
        currentManifest = JSON.parse(current.body.toString('utf8'));
      } catch (err) {
        throw new Error(
          `Cannot parse current public manifest ${manifestKey}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (typeof currentManifest?.version !== 'string') {
        throw new Error(`Current public manifest ${manifestKey} is missing version`);
      }
      currentVersion = currentManifest.version;
      assertMonotonicVersion(version, currentVersion);
      if (typeof current.etag !== 'string' || !current.etag.trim()) {
        throw new Error(`Missing ETag for ${manifestKey}; refusing unconditional manifest update`);
      }
      prevEtag = current.etag;
    }

    const manifest = buildReleaseManifest({
      target,
      version,
      signature,
      baseUrl: publicBaseUrl,
    });
    validateReleaseManifest(manifest, { target, version, baseUrl: publicBaseUrl });
    const manifestRaw = renderReleaseManifest(manifest);
    const manifestBuffer = Buffer.from(manifestRaw, 'utf8');

    if (dryRun) {
      return {
        dryRun: true,
        releaseId,
        release_id: releaseId,
        target,
        version,
        sha256,
        size_bytes: downloaded.size,
        artifact_key: artifactKey,
        sig_key: sigKey,
        public_artifact_key: publicArtifactKey,
        artifactUrl,
        artifact_url: artifactUrl,
        manifestKey,
        public_manifest_key: manifestKey,
        manifestUrl,
        previousVersion: currentVersion,
        current_version: currentVersion,
        previous_etag: prevEtag,
        signatureVerified: true,
      };
    }

    // 3. Write public versioned objects with If-None-Match: *
    const uploaded = [];
    const artifactUpload = await putConditionalFileOrVerifyExisting({
      client: publicClient,
      key: publicArtifactKey,
      filePath: privateArtifactPath,
      contentType,
      cacheControl: IMMUTABLE_CACHE_CONTROL,
      ifNoneMatch: '*',
      size: downloaded.size,
      verifyExisting: async () => {
        try {
          await verifyPublicArtifact({
            url: artifactUrl,
            expectedSha256: sha256,
            expectedBytes: downloaded.size,
            signature,
            pubkey,
            expectedContentType: contentType,
            expectedCacheControl: IMMUTABLE_CACHE_CONTROL,
            fetchImpl,
            sleep,
            attempts: verifyAttempts,
          });
        } catch (err) {
          throw new Error(
            `HTTP 412: existing public object at ${artifactUrl} does not match candidate bytes/signature: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
    });
    uploaded.push(artifactUpload.result);

    const sigUpload = await putConditionalFileOrVerifyExisting({
      client: publicClient,
      key: publicSigKey,
      filePath: `${privateArtifactPath}.sig`,
      buffer: sigRaw,
      contentType: 'text/plain; charset=utf-8',
      cacheControl: IMMUTABLE_CACHE_CONTROL,
      ifNoneMatch: '*',
      size: sigRaw.length,
      verifyExisting: async () => {
        try {
          await verifyPublicText({
            url: `${artifactUrl}.sig`,
            expectedText: signature,
            expectedContentType: 'text/plain; charset=utf-8',
            expectedCacheControl: IMMUTABLE_CACHE_CONTROL,
            fetchImpl,
            sleep,
            attempts: verifyAttempts,
          });
        } catch (err) {
          throw new Error(
            `HTTP 412: existing public signature at ${artifactUrl}.sig does not match candidate: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
    });
    uploaded.push(sigUpload.result);

    const versionManifestUpload = await putConditionalFileOrVerifyExisting({
      client: publicClient,
      key: versionManifestKey,
      filePath: join(tempDir, manifestName),
      buffer: manifestBuffer,
      contentType: 'application/json; charset=utf-8',
      cacheControl: IMMUTABLE_CACHE_CONTROL,
      ifNoneMatch: '*',
      size: manifestBuffer.length,
      verifyExisting: async () => {
        try {
          await verifyPublicText({
            url: versionManifestUrl,
            expectedText: manifestRaw,
            expectedContentType: 'application/json; charset=utf-8',
            expectedCacheControl: IMMUTABLE_CACHE_CONTROL,
            fetchImpl,
            sleep,
            attempts: verifyAttempts,
          });
        } catch (err) {
          throw new Error(
            `HTTP 412: existing public manifest at ${versionManifestUrl} does not match candidate: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
    });
    uploaded.push(versionManifestUpload.result);

    // 4. Public stream readback BEFORE updating root manifest
    const publicReadback = await verifyPublicArtifact({
      url: artifactUrl,
      expectedSha256: sha256,
      expectedBytes: downloaded.size,
      signature,
      pubkey,
      expectedContentType: contentType,
      expectedCacheControl: IMMUTABLE_CACHE_CONTROL,
      fetchImpl,
      sleep,
      attempts: verifyAttempts,
    });
    const publicSigReadback = await verifyPublicText({
      url: `${artifactUrl}.sig`,
      expectedText: signature,
      expectedContentType: 'text/plain; charset=utf-8',
      expectedCacheControl: IMMUTABLE_CACHE_CONTROL,
      fetchImpl,
      sleep,
      attempts: verifyAttempts,
    });

    // 5. Atomically update root latest manifest with If-Match prev ETag (or If-None-Match for first release)
    const latestUpload = await putConditionalBuffer({
      client: publicClient,
      key: manifestKey,
      buffer: manifestBuffer,
      contentType: 'application/json; charset=utf-8',
      cacheControl: LATEST_CACHE_CONTROL,
      ...(prevEtag !== null ? { ifMatch: prevEtag } : { ifNoneMatch: '*' }),
    });
    uploaded.push(latestUpload);

    const verifiedManifest = await verifyPublicManifest({
      url: manifestUrl,
      expectedVersion: version,
      expectedInstallerUrl: artifactUrl,
      expectedSignature: signature,
      platformKey: target,
      publicBaseUrl,
      fetchImpl,
      sleep,
      attempts: verifyAttempts,
    });

    let hubPromote = null;
    if (hub) {
      try {
        hubPromote = await callHubPromote({
          hub,
          releaseId,
          promotedBy: options.promotedBy ?? options.promoted_by,
          fetchImpl,
        });
      } catch (err) {
        throw new Error(
          `Hub promote callback failed after public publication: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const summary = {
      dryRun: false,
      releaseId,
      release_id: releaseId,
      target,
      version,
      sha256,
      size_bytes: downloaded.size,
      artifact_key: artifactKey,
      sig_key: sigKey,
      artifactUrl,
      manifestUrl,
      latestUrl: manifestUrl,
      verifiedVersion: verifiedManifest.version,
      publicReadback,
      publicSigReadback,
      uploaded,
      hubPromote,
    };
    assertNoSecretLogging(summary, [
      privateClient.accessKeyId,
      privateClient.secretAccessKey,
      publicClient.accessKeyId,
      publicClient.secretAccessKey,
      env.BETA_R2_ACCESS_KEY_ID,
      env.BETA_R2_SECRET_ACCESS_KEY,
      env.R2_ACCESS_KEY_ID,
      env.R2_SECRET_ACCESS_KEY,
      env.DESKTOP_RELEASE_ADMIN_TOKEN,
      hub?.token,
    ]);
    return summary;
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export const promoteCandidate = promoteRelease;

function parseCliArgs(argv) {
  let releaseId;
  let target;
  let version;
  let sha256;
  let publicBaseUrl;
  let bucket;
  let dryRun = false;
  let hubUrl;
  let promotedBy;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--release-id') {
      releaseId = argv[++i];
      if (!releaseId) throw new Error('Missing value for --release-id');
    } else if (arg === '--target') {
      target = argv[++i];
      if (!target) throw new Error('Missing value for --target');
    } else if (arg === '--version') {
      version = argv[++i];
      if (!version) throw new Error('Missing value for --version');
    } else if (arg === '--sha256') {
      sha256 = argv[++i];
      if (!sha256) throw new Error('Missing value for --sha256');
    } else if (arg === '--public-base-url') {
      publicBaseUrl = argv[++i];
      if (!publicBaseUrl) throw new Error('Missing value for --public-base-url');
    } else if (arg === '--bucket') {
      bucket = argv[++i];
      if (!bucket) throw new Error('Missing value for --bucket');
    } else if (arg === '--hub-url') {
      hubUrl = argv[++i];
      if (!hubUrl) throw new Error('Missing value for --hub-url');
    } else if (arg === '--promoted-by') {
      promotedBy = argv[++i];
      if (!promotedBy) throw new Error('Missing value for --promoted-by');
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else {
      throw new Error(
        'Usage: node scripts/promote-release.mjs --release-id <rel_...> --target <windows-x86_64|darwin-aarch64> --version <X.Y.Z> [--sha256 <64hex>] [--bucket <name>] [--public-base-url <url>] [--dry-run] [--hub-url <url>] [--promoted-by <user>]',
      );
    }
  }
  if (!releaseId || !target || !version) {
    throw new Error(
      'Usage: node scripts/promote-release.mjs --release-id <rel_...> --target <windows-x86_64|darwin-aarch64> --version <X.Y.Z> [--sha256 <64hex>] [--bucket <name>] [--public-base-url <url>] [--dry-run] [--hub-url <url>] [--promoted-by <user>]',
    );
  }
  return {
    releaseId,
    target,
    version,
    sha256,
    publicBaseUrl,
    bucket,
    dryRun,
    hubUrl,
    promotedBy,
  };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const summary = await promoteRelease({
    releaseId: args.releaseId,
    target: args.target,
    version: args.version,
    ...(args.sha256 !== undefined ? { sha256: args.sha256 } : {}),
    ...(args.publicBaseUrl !== undefined ? { publicBaseUrl: args.publicBaseUrl } : {}),
    ...(args.bucket !== undefined ? { bucket: args.bucket } : {}),
    ...(args.dryRun ? { dryRun: true } : {}),
    ...(args.hubUrl !== undefined ? { hubUrl: args.hubUrl } : {}),
    ...(args.promotedBy !== undefined ? { promotedBy: args.promotedBy } : {}),
  });
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`[promote-release] ERROR: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
