import { createHash, createPublicKey, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_RELEASE_NOTES_BYTES,
  extractReleaseNotesFromFile,
  truncateUtf8Bytes,
} from './extract-release-notes.mjs';

const root = resolve(import.meta.dirname, '..');
const config = JSON.parse(await readFile(join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
export const DEFAULT_RELEASE_BASE_URL = 'https://download.agenteamhub.com/releases';
export const TAURI_UPDATER_PUBKEY = config?.plugins?.updater?.pubkey ?? '';
export const STRICT_SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
export const RELEASE_TARGETS = Object.freeze(['windows-x86_64', 'darwin-aarch64']);
export const RELEASE_ID_RE = /^rel_[a-z0-9]{16,48}$/;
export const SHA256_LOWER_HEX_RE = /^[0-9a-f]{64}$/;
export const PUBLIC_MANIFEST_FILES = Object.freeze({
  'windows-x86_64': 'latest.json',
  'darwin-aarch64': 'latest-macos.json',
});
export const PUBLIC_MANIFEST_OBJECT_KEYS = Object.freeze({
  'windows-x86_64': 'releases/latest.json',
  'darwin-aarch64': 'releases/latest-macos.json',
});

function normalizeBaseUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^\s]+$/.test(trimmed)) {
    throw new Error(`Invalid release base URL: ${rawUrl}`);
  }
  return trimmed;
}

async function digest(path, algorithm) {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest();
}

export function isStrictSemver(value) {
  return typeof value === 'string' && STRICT_SEMVER_RE.test(value);
}

export function assertStrictSemver(value, label = 'version') {
  if (!isStrictSemver(value)) {
    throw new Error(
      `Invalid ${label} ${JSON.stringify(value)}: must match strict 3-part SemVer (X.Y.Z without prerelease/build or leading zeros)`,
    );
  }
  return value;
}

export function parseStrictSemver(value) {
  if (!isStrictSemver(value)) return null;
  return value.split('.').map((part) => BigInt(part));
}

export function compareStrictSemver(left, right) {
  const a = parseStrictSemver(assertStrictSemver(left, 'left version'));
  const b = parseStrictSemver(assertStrictSemver(right, 'right version'));
  for (let index = 0; index < 3; index += 1) {
    if (a[index] < b[index]) return -1;
    if (a[index] > b[index]) return 1;
  }
  return 0;
}

export function isStrictlyNewerVersion(candidate, previous) {
  return compareStrictSemver(candidate, previous) > 0;
}

export function isReleaseTarget(target) {
  return typeof target === 'string' && RELEASE_TARGETS.includes(target);
}

export function assertReleaseTarget(target) {
  if (!isReleaseTarget(target)) {
    throw new Error(
      `Unsupported release target ${JSON.stringify(target)}: expected one of ${RELEASE_TARGETS.join(', ')}`,
    );
  }
  return target;
}

export function isValidReleaseId(value) {
  return typeof value === 'string' && RELEASE_ID_RE.test(value);
}

export function assertReleaseId(value) {
  if (!isValidReleaseId(value)) {
    throw new Error(
      `Invalid release_id ${JSON.stringify(value)}: must match ${RELEASE_ID_RE}`,
    );
  }
  return value;
}

export function artifactFilenameForTarget(target, version) {
  assertReleaseTarget(target);
  assertStrictSemver(version, 'release version');
  if (target === 'windows-x86_64') {
    return `AgenTeam_${version}_x64-setup.exe`;
  }
  return `AgenTeam_${version}_aarch64.app.tar.gz`;
}

export function targetManifestFilename(target) {
  assertReleaseTarget(target);
  return PUBLIC_MANIFEST_FILES[target];
}

export function targetPublicManifestObjectKey(target) {
  assertReleaseTarget(target);
  return PUBLIC_MANIFEST_OBJECT_KEYS[target];
}

export function buildCandidateArtifactKey({
  release_id,
  releaseId,
  target,
  version,
  sha256,
}) {
  const rid = release_id ?? releaseId;
  assertReleaseId(rid);
  assertReleaseTarget(target);
  assertStrictSemver(version, 'candidate version');
  if (typeof sha256 !== 'string' || !SHA256_LOWER_HEX_RE.test(sha256)) {
    throw new Error('Invalid candidate sha256: must be 64 lowercase hex characters');
  }
  return `candidates/${rid}/${target}/${sha256}/${artifactFilenameForTarget(target, version)}`;
}

export function buildReleaseManifest({
  target,
  version,
  signature,
  baseUrl = DEFAULT_RELEASE_BASE_URL,
  notes,
}) {
  assertReleaseTarget(target);
  assertStrictSemver(version, 'manifest version');
  if (typeof signature !== 'string' || signature.trim().length === 0) {
    throw new Error('Release manifest signature must be a non-empty string');
  }
  if (notes !== undefined && typeof notes !== 'string') {
    throw new Error('Release manifest notes must be a string when provided');
  }
  const normalizedBaseUrl = normalizeBaseUrl(baseUrl);
  const filename = artifactFilenameForTarget(target, version);
  const manifest = {
    version,
    ...(notes !== undefined
      ? { notes: truncateUtf8Bytes(notes.trim(), MAX_RELEASE_NOTES_BYTES) }
      : {}),
    platforms: {
      [target]: {
        signature: signature.trim(),
        url: `${normalizedBaseUrl}/v${version}/${filename}`,
      },
    },
  };
  return manifest;
}

export function renderReleaseManifest(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function validateReleaseManifest(
  manifest,
  { target, version, baseUrl } = {},
) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Release manifest must be a JSON object');
  }
  const manifestVersion = assertStrictSemver(manifest.version, 'manifest version');
  if (version !== undefined && manifestVersion !== version) {
    throw new Error(
      `Manifest version mismatch: expected "${version}", got "${manifestVersion}"`,
    );
  }
  if (manifest.notes !== undefined) {
    if (typeof manifest.notes !== 'string') {
      throw new Error('Release manifest notes must be a string when provided');
    }
    if (Buffer.byteLength(manifest.notes, 'utf8') > MAX_RELEASE_NOTES_BYTES) {
      throw new Error(
        `Release manifest notes exceed ${MAX_RELEASE_NOTES_BYTES} UTF-8 bytes`,
      );
    }
  }
  const platforms = manifest.platforms;
  if (!platforms || typeof platforms !== 'object' || Array.isArray(platforms)) {
    throw new Error('Release manifest missing platforms object');
  }
  const keys = Object.keys(platforms);
  if (target !== undefined) {
    assertReleaseTarget(target);
    if (keys.length !== 1 || keys[0] !== target) {
      throw new Error(
        `Release manifest must contain exactly the "${target}" platform, got: ${keys.join(', ') || '(none)'}`,
      );
    }
  } else if (keys.length !== 1 || !isReleaseTarget(keys[0])) {
    throw new Error(`Release manifest must contain exactly one supported target, got: ${keys.join(', ') || '(none)'}`);
  }
  const resolvedTarget = target ?? keys[0];
  const entry = platforms[resolvedTarget];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`Release manifest missing platforms["${resolvedTarget}"]`);
  }
  if (typeof entry.signature !== 'string' || entry.signature.trim().length === 0) {
    throw new Error(`Release manifest missing non-empty signature for "${resolvedTarget}"`);
  }
  const expectedUrl = buildReleaseManifest({
    target: resolvedTarget,
    version: manifestVersion,
    signature: entry.signature,
    baseUrl: baseUrl ?? DEFAULT_RELEASE_BASE_URL,
  }).platforms[resolvedTarget].url;
  if (entry.url !== expectedUrl) {
    throw new Error(
      `Release manifest URL mismatch for "${resolvedTarget}": got ${entry.url}, expected ${expectedUrl}`,
    );
  }
  return manifest;
}

export function validateCandidateMetadata(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error('Candidate metadata must be a JSON object');
  }
  const releaseId = assertReleaseId(record.release_id);
  const version = assertStrictSemver(record.version, 'candidate version');
  const target = assertReleaseTarget(record.target);
  if (typeof record.sha256 !== 'string' || !SHA256_LOWER_HEX_RE.test(record.sha256)) {
    throw new Error('Invalid candidate sha256: must be 64 lowercase hex characters');
  }
  if (!Number.isSafeInteger(record.size_bytes) || record.size_bytes <= 0) {
    throw new Error('Candidate size_bytes must be a positive integer');
  }
  if (typeof record.signature !== 'string' || record.signature.trim().length === 0) {
    throw new Error('Candidate signature must be a non-empty string');
  }
  if (typeof record.source_sha !== 'string' || record.source_sha.trim().length === 0) {
    throw new Error('Candidate source_sha must be a non-empty string');
  }
  if (record.notes !== undefined && typeof record.notes !== 'string') {
    throw new Error('Candidate notes must be a string when provided');
  }
  if (record.pub_date !== undefined) {
    if (
      typeof record.pub_date !== 'string'
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(record.pub_date)
    ) {
      throw new Error('Candidate pub_date must be a UTC RFC 3339 timestamp');
    }
  }
  const expectedKey = buildCandidateArtifactKey({
    release_id: releaseId,
    target,
    version,
    sha256: record.sha256,
  });
  if (record.artifact_key !== undefined && record.artifact_key !== expectedKey) {
    throw new Error(
      `Candidate artifact_key mismatch: got ${record.artifact_key}, expected ${expectedKey}`,
    );
  }
  const canonical = {
    release_id: releaseId,
    version,
    target,
    artifact_key: expectedKey,
    sha256: record.sha256,
    size_bytes: record.size_bytes,
    signature: record.signature,
  };
  if (record.notes !== undefined) canonical.notes = record.notes;
  if (record.pub_date !== undefined) canonical.pub_date = record.pub_date;
  canonical.source_sha = record.source_sha;
  return canonical;
}

export function buildCandidateMetadata(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Candidate metadata input must be an object');
  }
  const releaseId = input.release_id ?? input.releaseId;
  return validateCandidateMetadata({
    ...input,
    release_id: releaseId,
    artifact_key: input.artifact_key ?? buildCandidateArtifactKey({
      release_id: releaseId,
      target: input.target,
      version: input.version,
      sha256: input.sha256,
    }),
  });
}

function decodeMinisignKey(wrappedKey) {
  const lines = Buffer.from(String(wrappedKey ?? '').trim(), 'base64')
    .toString('utf8')
    .trimEnd()
    .split(/\r?\n/);
  const keyPacket = Buffer.from(lines[1] ?? '', 'base64');
  const keyId = keyPacket.subarray(2, 10);
  if (keyPacket.length !== 42 || keyPacket.toString('ascii', 0, 2) !== 'Ed') {
    throw new Error('Installer signature does not match the AgenTeam signing key');
  }
  const publicKey = createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), keyPacket.subarray(10)]),
    type: 'spki',
    format: 'der',
  });
  return { keyId, publicKey };
}

function decodeMinisignSignature(wrappedSignature, wrappedKey) {
  const { keyId, publicKey } = decodeMinisignKey(wrappedKey);
  const lines = Buffer.from(String(wrappedSignature ?? '').trim(), 'base64')
    .toString('utf8')
    .trimEnd()
    .split(/\r?\n/);
  const [, sigLine, comment, globalLine] = lines;
  const sig = Buffer.from(sigLine ?? '', 'base64');
  if (
    sig.length !== 74
    || !sig.subarray(2, 10).equals(keyId)
    || !comment?.startsWith('trusted comment: ')
    || !globalLine
  ) {
    throw new Error('Installer signature does not match the AgenTeam signing key');
  }
  const algorithm = sig.toString('ascii', 0, 2);
  if (!['Ed', 'ED'].includes(algorithm)) {
    throw new Error('Unsupported minisign algorithm');
  }
  return {
    algorithm,
    signature: sig.subarray(10),
    trustedComment: comment,
    globalSignature: Buffer.from(globalLine, 'base64'),
    publicKey,
  };
}

export function getMinisignSignatureAlgorithm(wrappedSignature, wrappedKey) {
  return decodeMinisignSignature(wrappedSignature, wrappedKey).algorithm;
}

export function verifyMinisignDigest({
  wrappedSignature,
  wrappedKey,
  blake2b512,
  rawBytes,
}) {
  const parsed = decodeMinisignSignature(wrappedSignature, wrappedKey);
  const content = parsed.algorithm === 'ED' ? blake2b512 : rawBytes;
  if (!content) {
    throw new Error(`Missing ${parsed.algorithm === 'ED' ? 'BLAKE2b-512 digest' : 'raw bytes'} for signature verification`);
  }
  const trusted = Buffer.concat([
    parsed.signature,
    Buffer.from(parsed.trustedComment.slice('trusted comment: '.length)),
  ]);
  if (
    !verify(null, content, parsed.publicKey, parsed.signature)
    || !verify(null, trusted, parsed.publicKey, parsed.globalSignature)
  ) {
    throw new Error('Invalid installer signature');
  }
  return true;
}

// Minisign wraps an Ed25519 key and key ID in a packet. Modern signatures
// prehash the artifact with BLAKE2b-512. The global signature binds the comment.
export async function verifyInstaller(path, wrappedSignature, wrappedKey) {
  const parsed = decodeMinisignSignature(wrappedSignature, wrappedKey);
  if (parsed.algorithm === 'ED') {
    const prehash = await digest(path, 'blake2b512');
    verifyMinisignDigest({ wrappedSignature, wrappedKey, blake2b512: prehash });
    return;
  }
  const rawBytes = await readFile(path);
  verifyMinisignDigest({ wrappedSignature, wrappedKey, rawBytes });
}

export async function prepareRelease(directory, options = {}) {
  const { version, productName, plugins } = config;
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const expectedEndpoint = `${DEFAULT_RELEASE_BASE_URL}/latest.json`;
  if (
    productName !== 'AgenTeam'
    || pkg.version !== version
    || !isStrictSemver(version)
    || plugins.updater.endpoints[0] !== expectedEndpoint
  ) {
    throw new Error('Inconsistent release configuration');
  }
  const baseUrl = normalizeBaseUrl(
    options.baseUrl ?? process.env.AGENTEAM_RELEASE_BASE_URL ?? DEFAULT_RELEASE_BASE_URL,
  );
  const name = artifactFilenameForTarget('windows-x86_64', version);
  const path = join(directory, name);
  const signature = (await readFile(path + '.sig', 'utf8')).trim();
  await verifyInstaller(path, signature, plugins.updater.pubkey);
  const notes = options.notes !== undefined
    ? options.notes
    : await extractReleaseNotesFromFile(
        options.changelogPath ?? join(root, 'CHANGELOG.md'),
        version,
      );
  const manifest = buildReleaseManifest({
    target: 'windows-x86_64',
    version,
    signature,
    baseUrl,
    notes,
  });
  const feed = join(directory, 'latest.json');
  await writeFile(feed, renderReleaseManifest(manifest));
  const sums = [];
  for (const file of [path, path + '.sig', feed]) {
    sums.push(`${(await digest(file, 'sha256')).toString('hex')}  ${basename(file)}`);
  }
  await writeFile(join(directory, 'SHA256SUMS'), sums.join('\n') + '\n');
}

export async function prepareMacosRelease(directory, options = {}) {
  const { version, productName, plugins } = config;
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const macosConf = JSON.parse(await readFile(join(root, 'src-tauri/tauri.macos.conf.json'), 'utf8'));
  const expectedMacosEndpoint = `${DEFAULT_RELEASE_BASE_URL}/latest-macos.json`;
  if (
    productName !== 'AgenTeam'
    || pkg.version !== version
    || !isStrictSemver(version)
    || macosConf.identifier !== 'com.agenteam.desktop'
    || macosConf.bundle?.macOS?.minimumSystemVersion !== '13.5'
    || macosConf.plugins?.updater?.endpoints?.[0] !== expectedMacosEndpoint
  ) {
    throw new Error('Inconsistent macOS release configuration');
  }
  const baseUrl = normalizeBaseUrl(
    options.baseUrl ?? process.env.AGENTEAM_RELEASE_BASE_URL ?? DEFAULT_RELEASE_BASE_URL,
  );
  const dmgName = `AgenTeam_${version}_aarch64.dmg`;
  const tarName = artifactFilenameForTarget('darwin-aarch64', version);
  const dmgPath = join(directory, dmgName);
  const tarPath = join(directory, tarName);
  const sigPath = `${tarPath}.sig`;
  const signature = (await readFile(sigPath, 'utf8')).trim();
  await verifyInstaller(tarPath, signature, plugins.updater.pubkey);
  const notes = options.notes !== undefined
    ? options.notes
    : await extractReleaseNotesFromFile(
        options.changelogPath ?? join(root, 'CHANGELOG.md'),
        version,
      );
  const manifest = buildReleaseManifest({
    target: 'darwin-aarch64',
    version,
    signature,
    baseUrl,
    notes,
  });
  const feed = join(directory, 'latest-macos.json');
  await writeFile(feed, renderReleaseManifest(manifest));
  const sums = [];
  for (const file of [dmgPath, tarPath, sigPath, feed]) {
    sums.push(`${(await digest(file, 'sha256')).toString('hex')}  ${basename(file)}`);
  }
  await writeFile(join(directory, 'SHA256SUMS.macos'), sums.join('\n') + '\n');
}

function parseCliArgs(argv) {
  let directory = null;
  let baseUrl;
  let platform = 'windows-x86_64';
  let changelogPath;
  let notes;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--base-url') {
      baseUrl = argv[index + 1];
      index += 1;
      if (!baseUrl) throw new Error('Missing value for --base-url');
    } else if (arg === '--platform') {
      platform = argv[index + 1];
      index += 1;
      if (!platform || !['windows-x86_64', 'darwin-aarch64'].includes(platform)) {
        throw new Error(`Unsupported --platform value: ${platform}`);
      }
    } else if (arg === '--changelog') {
      changelogPath = argv[index + 1];
      index += 1;
      if (!changelogPath) throw new Error('Missing value for --changelog');
    } else if (arg === '--notes') {
      notes = argv[index + 1];
      index += 1;
      if (notes === undefined) throw new Error('Missing value for --notes');
    } else if (!arg.startsWith('--') && !directory) {
      directory = arg;
    } else {
      throw new Error('Usage: node scripts/agenteam-release.mjs <signed-installer-directory> [--platform <windows-x86_64|darwin-aarch64>] [--base-url <url>] [--changelog <path>] [--notes <text>]');
    }
  }
  if (!directory) {
    throw new Error('Usage: node scripts/agenteam-release.mjs <signed-installer-directory> [--platform <windows-x86_64|darwin-aarch64>] [--base-url <url>] [--changelog <path>] [--notes <text>]');
  }
  return { directory, baseUrl, platform, changelogPath, notes };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { directory, baseUrl, platform, changelogPath, notes } = parseCliArgs(process.argv.slice(2));
  const opts = {
    ...(baseUrl ? { baseUrl } : {}),
    ...(changelogPath ? { changelogPath: resolve(changelogPath) } : {}),
    ...(notes !== undefined ? { notes } : {}),
  };
  if (platform === 'darwin-aarch64') {
    await prepareMacosRelease(resolve(directory), opts);
  } else {
    await prepareRelease(resolve(directory), opts);
  }
}
