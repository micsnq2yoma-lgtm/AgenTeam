import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// This is an offline migration of one locked release, not a configurable feed
// for prepare-cuse-bundle or the application.
const SOURCE_FEED = 'https://download.myagents.io/cuse/bundles';
const VERSION = '0.4.8';
const KINDS = ['mcp', 'skill'];
const PLATFORMS = ['macos-universal', 'windows-x64'];
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_ZIP_BYTES = 64 * 1024 * 1024;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const requireValue = (value, message) => { if (!value) throw new Error(`Cuse relocation: ${message}`); };
const encode = value => Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8');
const releasePrefix = feed => `${feed}/releases/v${VERSION}`;
const zipName = (kind, platform) => `cuse-${kind}-v${VERSION}-${platform}.zip`;

function checkKeys(value, keys, label) {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value)
    && isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort()), `unknown or incomplete ${label} shape`);
}

function checkDescriptor(value, url, maxBytes) {
  checkKeys(value, ['url', 'size', 'sha256'], 'descriptor');
  requireValue(value.url === url && typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256)
    && Number.isSafeInteger(value.size) && value.size > 0 && value.size <= maxBytes, 'invalid artifact descriptor');
}

function parseJson(bytes, label) {
  requireValue(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= MAX_MANIFEST_BYTES, `invalid ${label} size`);
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new Error(`Cuse relocation: invalid ${label} JSON/UTF-8`); }
}

function checkTargetFeed(feed) {
  // Inspect the original string before URL parsing can normalize explicit :443,
  // dot segments, backslashes or encoded traversal into an apparently safe URL.
  const match = typeof feed === 'string' && /^https:\/\/([a-z0-9.-]+)((?:\/[A-Za-z0-9._-]+)+)$/.exec(feed);
  requireValue(match && match[1].length <= 253 && match[1].split('.').every(label =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    && match[2].split('/').slice(1).every(segment => segment !== '.' && segment !== '..')
    && new URL(feed).href === feed, 'target feed must be a canonical HTTPS host/path without credentials, port, query, fragment or encoding');
  requireValue(feed !== SOURCE_FEED, 'target feed must differ from the source feed');
}

function checkManifest(manifest, feed) {
  checkKeys(manifest, ['schema_version', 'version', 'source_commit', 'packages'], 'manifest');
  requireValue(manifest.schema_version === 1 && manifest.version === VERSION
    && typeof manifest.source_commit === 'string' && /^[a-f0-9]{40}$/.test(manifest.source_commit), 'invalid release identity');
  checkKeys(manifest.packages, KINDS, 'packages');
  for (const kind of KINDS) {
    checkKeys(manifest.packages[kind], PLATFORMS, `${kind} platforms`);
    for (const platform of PLATFORMS) {
      checkDescriptor(manifest.packages[kind][platform], `${releasePrefix(feed)}/${zipName(kind, platform)}`, MAX_ZIP_BYTES);
    }
  }
}

export function relocateCuseManifest({ manifestBytes, sourceLockBytes, targetFeed }) {
  checkTargetFeed(targetFeed);
  const sourceLock = parseJson(sourceLockBytes, 'source lock');
  checkKeys(sourceLock, ['schema_version', 'version', 'manifest'], 'source lock');
  requireValue(sourceLock.schema_version === 1 && sourceLock.version === VERSION, 'source lock must pin Cuse 0.4.8');
  checkDescriptor(sourceLock.manifest, `${releasePrefix(SOURCE_FEED)}/manifest.json`, MAX_MANIFEST_BYTES);
  requireValue(Buffer.isBuffer(manifestBytes) && manifestBytes.length === sourceLock.manifest.size
    && hash(manifestBytes) === sourceLock.manifest.sha256, 'source manifest size/SHA256 mismatch');
  const source = parseJson(manifestBytes, 'source manifest');
  checkManifest(source, SOURCE_FEED);
  const relocated = structuredClone(source);
  for (const kind of KINDS) {
    for (const platform of PLATFORMS) {
      relocated.packages[kind][platform].url = `${releasePrefix(targetFeed)}/${zipName(kind, platform)}`;
    }
  }
  const outputBytes = encode(relocated);
  const roundTrip = parseJson(outputBytes, 'relocated manifest');
  checkManifest(roundTrip, targetFeed);
  // Check the serialized result, including all ZIP identities, before any IO.
  for (const kind of KINDS) {
    for (const platform of PLATFORMS) roundTrip.packages[kind][platform].url = source.packages[kind][platform].url;
  }
  requireValue(isDeepStrictEqual(roundTrip, source), 'relocation changed non-URL manifest fields');
  const candidateLock = structuredClone(sourceLock);
  candidateLock.manifest = { url: `${releasePrefix(targetFeed)}/manifest.json`, size: outputBytes.length, sha256: hash(outputBytes) };
  return { manifestBytes: outputBytes, candidateLockBytes: encode(candidateLock) };
}

export function stageCuseRelocation({ manifestPath, sourceLockPath = join(ROOT, 'scripts/cuse-release-lock.json'), targetFeed, outputDir }) {
  requireValue(typeof outputDir === 'string' && outputDir.length > 0, 'an explicit new output directory is required');
  const result = relocateCuseManifest({
    manifestBytes: fs.readFileSync(manifestPath), sourceLockBytes: fs.readFileSync(sourceLockPath), targetFeed,
  });
  const destination = resolve(outputDir);
  // Exclusive creation refuses existing files, directories and symlinks. No
  // active lock, input manifest or archive is ever an output of this tool.
  fs.mkdirSync(destination);
  try {
    fs.writeFileSync(join(destination, 'manifest.json'), result.manifestBytes, { flag: 'wx' });
    fs.writeFileSync(join(destination, 'cuse-release-lock.candidate.json'), result.candidateLockBytes, { flag: 'wx' });
    requireValue(fs.readFileSync(join(destination, 'manifest.json')).equals(result.manifestBytes)
      && fs.readFileSync(join(destination, 'cuse-release-lock.candidate.json')).equals(result.candidateLockBytes), 'staged bytes differ from candidate');
  } catch (error) {
    // Only this invocation's newly created staging directory is removed.
    fs.rmSync(destination, { recursive: true, force: true });
    throw error;
  }
  return destination;
}

const USAGE = 'Usage: node scripts/relocate-cuse-manifest.mjs --manifest <local manifest.json> --target-feed <https://host/path> --output-dir <new staging directory> [--source-lock <local lock.json>]\nOffline Cuse 0.4.8 URL relocation only. No downloads, ZIP writes, publication or active lock/feed changes. The output parent must already exist.';

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === '--help') console.log(USAGE);
    else {
      const options = {};
      const flags = { '--manifest': 'manifestPath', '--source-lock': 'sourceLockPath', '--target-feed': 'targetFeed', '--output-dir': 'outputDir' };
      for (let i = 0; i < args.length; i += 2) {
        requireValue(Object.hasOwn(flags, args[i]) && args[i + 1] && !args[i + 1].startsWith('--')
          && !Object.hasOwn(options, flags[args[i]]), USAGE);
        options[flags[args[i]]] = args[i + 1];
      }
      requireValue(options.manifestPath && options.targetFeed && options.outputDir, USAGE);
      const destination = stageCuseRelocation(options);
      console.log(`Cuse 0.4.8 relocation staged at ${destination}; review and publish before changing the active feed/lock.`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
