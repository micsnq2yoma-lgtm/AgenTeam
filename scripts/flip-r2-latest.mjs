import { appendFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_R2_BUCKET,
  LATEST_CACHE_CONTROL,
  encodeS3Path,
  signS3Request,
} from './publish-r2-release.mjs';

export const DEFAULT_PUBLIC_BASE_URL = 'https://download.agenteamhub.com';
export const SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const LATEST_CONTENT_TYPE = 'application/json; charset=utf-8';
const LATEST_OBJECT_KEY = 'releases/latest.json';

/**
 * Sanitize untrusted audit text before writing to `$GITHUB_STEP_SUMMARY`:
 * collapses CR/LF and all ASCII control chars into single spaces and escapes
 * Markdown/HTML-breaking characters so injected headings/lists cannot form.
 */
export function sanitizeSummaryText(value) {
  let out = '';
  for (const ch of String(value ?? '')) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) {
      out += ' ';
    } else {
      out += ch;
    }
  }
  const collapsed = out.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '(none)';
  return collapsed.replace(/[\\`*_{}[\]()#+\-!<>|]/g, (ch) => `\\${ch}`);
}

export function formatStepSummary({ targetVersion, reason, dryRun = false }) {
  const safeReason = sanitizeSummaryText(reason);
  const status = dryRun ? 'Dry-run preflight checks passed' : 'Verified on public endpoint';
  return [
    '## Flip R2 `releases/latest.json`',
    '',
    `- **Target Version**: \`${targetVersion}\``,
    `- **Audit Reason**: ${safeReason}`,
    `- **Status**: ${status}`,
    '',
  ].join('\n');
}

export function parseCliArgs(argv, env = process.env) {
  let targetVersion = env.TARGET_VERSION ?? '';
  let reason = env.FLIP_REASON ?? '';
  let publicBaseUrl = env.PUBLIC_BASE_URL || DEFAULT_PUBLIC_BASE_URL;
  let summaryFile = env.GITHUB_STEP_SUMMARY ?? '';
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target-version') {
      targetVersion = argv[++i] ?? '';
    } else if (arg.startsWith('--target-version=')) {
      targetVersion = arg.slice('--target-version='.length);
    } else if (arg === '--reason') {
      reason = argv[++i] ?? '';
    } else if (arg.startsWith('--reason=')) {
      reason = arg.slice('--reason='.length);
    } else if (arg === '--public-base-url') {
      publicBaseUrl = argv[++i] ?? '';
    } else if (arg.startsWith('--public-base-url=')) {
      publicBaseUrl = arg.slice('--public-base-url='.length);
    } else if (arg === '--summary-file') {
      summaryFile = argv[++i] ?? '';
    } else if (arg.startsWith('--summary-file=')) {
      summaryFile = arg.slice('--summary-file='.length);
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    targetVersion: typeof targetVersion === 'string' ? targetVersion : String(targetVersion),
    reason: String(reason),
    publicBaseUrl: String(publicBaseUrl || DEFAULT_PUBLIC_BASE_URL).trim().replace(/\/+$/, ''),
    summaryFile: String(summaryFile).trim(),
    dryRun,
  };
}

/**
 * Atomically flip R2 `releases/latest.json` to an already-published versioned
 * manifest `releases/v<targetVersion>/latest.json` after 5 safety checks.
 */
export async function flipR2Latest({
  targetVersion,
  reason = '',
  publicBaseUrl = DEFAULT_PUBLIC_BASE_URL,
  summaryFile = '',
  dryRun = false,
  accountId = process.env.R2_ACCOUNT_ID,
  accessKeyId = process.env.R2_ACCESS_KEY_ID,
  secretAccessKey = process.env.R2_SECRET_ACCESS_KEY,
  bucket = process.env.R2_BUCKET || DEFAULT_R2_BUCKET,
  endpointUrl,
  fetchImpl = fetch,
  now = () => Date.now(),
  date = () => new Date(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  verifyAttempts = 3,
} = {}) {
  const baseUrl = String(publicBaseUrl || DEFAULT_PUBLIC_BASE_URL).trim().replace(/\/+$/, '');

  // Guard 1: Strict 3-part SemVer validation without trimming (0 network requests on failure).
  if (typeof targetVersion !== 'string' || !SEMVER_RE.test(targetVersion)) {
    throw new Error(
      `Invalid target_version ${JSON.stringify(targetVersion)}: must match strict 3-part SemVer (X.Y.Z)`,
    );
  }
  const version = targetVersion;

  // Guard 2: Fetch versioned manifest and verify HTTP 200 + valid JSON.
  const versionedPrefix = `${baseUrl}/releases/v${version}/`;
  const versionedLatestUrl = `${versionedPrefix}latest.json`;
  const manifestRes = await fetchImpl(versionedLatestUrl, { method: 'GET' });
  if (manifestRes.status !== 200) {
    throw new Error(
      `Versioned manifest check failed: GET ${versionedLatestUrl} returned HTTP ${manifestRes.status}`,
    );
  }
  const manifestText = await manifestRes.text();
  let parsed;
  try {
    parsed = JSON.parse(manifestText);
  } catch (err) {
    throw new Error(
      `Versioned manifest is not valid JSON (${versionedLatestUrl}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Guard 3: Validate version, non-empty Windows signature, and installer URL prefix.
  if (!parsed || typeof parsed !== 'object' || parsed.version !== version) {
    throw new Error(
      `Manifest version mismatch: expected "${version}", got "${parsed?.version ?? ''}"`,
    );
  }
  const winPlatform = parsed.platforms?.['windows-x86_64'];
  const signature = winPlatform?.signature;
  if (typeof signature !== 'string' || signature.trim().length === 0) {
    throw new Error(
      `Manifest missing non-empty platforms['windows-x86_64'].signature for v${version}`,
    );
  }
  const installerUrl = winPlatform?.url;
  if (typeof installerUrl !== 'string' || !installerUrl.startsWith(versionedPrefix)) {
    throw new Error(
      `Manifest platforms['windows-x86_64'].url must start with "${versionedPrefix}", got "${installerUrl ?? ''}"`,
    );
  }

  // Guard 4: Verify installer artifact exists and is non-empty via HEAD.
  const headRes = await fetchImpl(installerUrl, { method: 'HEAD' });
  const rawLength = headRes.headers?.get?.('content-length');
  const contentLength = rawLength !== null && rawLength !== undefined ? Number(rawLength) : NaN;
  if (headRes.status !== 200 || !Number.isFinite(contentLength) || contentLength <= 0) {
    throw new Error(
      `Installer artifact check failed: HEAD ${installerUrl} returned HTTP ${headRes.status}, content-length=${rawLength}`,
    );
  }

  if (dryRun) {
    if (summaryFile) {
      await appendFile(
        summaryFile,
        formatStepSummary({ targetVersion: version, reason, dryRun: true }),
        'utf8',
      );
    }
    return {
      ok: true,
      dryRun: true,
      targetVersion: version,
      reason: sanitizeSummaryText(reason),
      versionedLatestUrl,
      installerUrl,
      installerBytes: contentLength,
      objectKey: LATEST_OBJECT_KEY,
    };
  }

  // Guard 5: Atomically PUT only `releases/latest.json` (never touch `releases/v*/`).
  const resolvedEndpoint = (
    endpointUrl || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '')
  ).replace(/\/+$/, '');
  if (!resolvedEndpoint) {
    throw new Error('Missing R2_ACCOUNT_ID');
  }
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('Missing R2_ACCESS_KEY_ID or R2_SECRET_ACCESS_KEY');
  }
  if (!bucket) {
    throw new Error('Missing R2_BUCKET');
  }

  const bodyBuf = Buffer.from(manifestText, 'utf8');
  const signed = signS3Request({
    method: 'PUT',
    endpointUrl: resolvedEndpoint,
    path: `/${encodeS3Path(`${bucket}/${LATEST_OBJECT_KEY}`)}`,
    headers: {
      'content-type': LATEST_CONTENT_TYPE,
      'cache-control': LATEST_CACHE_CONTROL,
    },
    body: bodyBuf,
    accessKeyId,
    secretAccessKey,
    date: date(),
  });

  const putRes = await fetchImpl(signed.url, {
    method: 'PUT',
    headers: signed.headers,
    body: bodyBuf,
  });
  if (!putRes.ok) {
    const errText = await putRes.text().catch(() => '');
    throw new Error(
      `R2 PUT ${LATEST_OBJECT_KEY} failed with HTTP ${putRes.status}: ${errText.slice(0, 300)}`,
    );
  }

  // Post-PUT public verification with cache-busting query string.
  let verifiedVersion = '';
  let lastVerifyError = '';
  const attempts = Math.max(1, verifyAttempts);
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const verifyUrl = `${baseUrl}/${LATEST_OBJECT_KEY}?_cb=${now()}`;
    try {
      const verifyRes = await fetchImpl(verifyUrl, { method: 'GET' });
      if (verifyRes.status === 200) {
        const verifyJson = JSON.parse(await verifyRes.text());
        verifiedVersion = String(verifyJson?.version ?? '');
        if (verifiedVersion === version) {
          if (summaryFile) {
            await appendFile(
              summaryFile,
              formatStepSummary({ targetVersion: version, reason, dryRun: false }),
              'utf8',
            );
          }
          return {
            ok: true,
            dryRun: false,
            targetVersion: version,
            verifiedVersion,
            reason: sanitizeSummaryText(reason),
            versionedLatestUrl,
            installerUrl,
            installerBytes: contentLength,
            objectKey: LATEST_OBJECT_KEY,
            publicLatestUrl: `${baseUrl}/${LATEST_OBJECT_KEY}`,
          };
        }
        lastVerifyError = `expected version "${version}", got "${verifiedVersion}"`;
      } else {
        lastVerifyError = `HTTP ${verifyRes.status}`;
      }
    } catch (err) {
      lastVerifyError = err instanceof Error ? err.message : String(err);
    }
    if (attempt < attempts) {
      await sleep(1000 * attempt);
    }
  }

  throw new Error(
    `Post-flip verification failed for ${baseUrl}/${LATEST_OBJECT_KEY}: ${lastVerifyError}`,
  );
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const result = await flipR2Latest(opts);
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(`[flip-r2-latest] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
