import { createHash, createPublicKey, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const config = JSON.parse(await readFile(join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
export const DEFAULT_RELEASE_BASE_URL = 'https://download.agenteamhub.com/releases';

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

// Minisign wraps an Ed25519 key and key ID in a packet. Modern signatures
// prehash the artifact with BLAKE2b-512. The global signature binds the comment.
export async function verifyInstaller(path, wrappedSignature, wrappedKey) {
  const lines = wrapped => Buffer.from(wrapped.trim(), 'base64').toString('utf8').trimEnd().split(/\r?\n/);
  const key = Buffer.from(lines(wrappedKey)[1], 'base64');
  const [, sigLine, comment, globalLine] = lines(wrappedSignature);
  const sig = Buffer.from(sigLine, 'base64');
  if (key.length !== 42 || sig.length !== 74 || key.toString('ascii', 0, 2) !== 'Ed'
    || !sig.subarray(2, 10).equals(key.subarray(2, 10)) || !comment?.startsWith('trusted comment: ')) {
    throw new Error('Installer signature does not match the AgenTeam signing key');
  }
  const publicKey = createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key.subarray(10)]),
    type: 'spki', format: 'der',
  });
  const signature = sig.subarray(10);
  const algorithm = sig.toString('ascii', 0, 2);
  if (!['Ed', 'ED'].includes(algorithm)) throw new Error('Unsupported minisign algorithm');
  const content = algorithm === 'ED' ? await digest(path, 'blake2b512') : await readFile(path);
  const trusted = Buffer.concat([signature, Buffer.from(comment.slice('trusted comment: '.length))]);
  if (!verify(null, content, publicKey, signature) || !verify(null, trusted, publicKey, Buffer.from(globalLine, 'base64'))) {
    throw new Error('Invalid installer signature');
  }
}

export async function prepareRelease(directory, options = {}) {
  const { version, productName, plugins } = config;
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const expectedEndpoint = `${DEFAULT_RELEASE_BASE_URL}/latest.json`;
  if (productName !== 'AgenTeam' || pkg.version !== version || !/^\d+\.\d+\.\d+$/.test(version)
    || plugins.updater.endpoints[0] !== expectedEndpoint) {
    throw new Error('Inconsistent release configuration');
  }
  const baseUrl = normalizeBaseUrl(
    options.baseUrl ?? process.env.AGENTEAM_RELEASE_BASE_URL ?? DEFAULT_RELEASE_BASE_URL,
  );
  const name = `AgenTeam_${version}_x64-setup.exe`;
  const path = join(directory, name);
  const signature = (await readFile(path + '.sig', 'utf8')).trim();
  await verifyInstaller(path, signature, plugins.updater.pubkey);
  const manifest = { version, platforms: { 'windows-x86_64': {
    signature, url: `${baseUrl}/v${version}/${name}`,
  } } };
  const feed = join(directory, 'latest.json');
  await writeFile(feed, JSON.stringify(manifest, null, 2) + '\n');
  const sums = [];
  for (const file of [path, path + '.sig', feed]) {
    sums.push(`${(await digest(file, 'sha256')).toString('hex')}  ${basename(file)}`);
  }
  await writeFile(join(directory, 'SHA256SUMS'), sums.join('\n') + '\n');
}

function parseCliArgs(argv) {
  let directory = null;
  let baseUrl;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--base-url') {
      baseUrl = argv[index + 1];
      index += 1;
      if (!baseUrl) throw new Error('Missing value for --base-url');
    } else if (!arg.startsWith('--') && !directory) {
      directory = arg;
    } else {
      throw new Error('Usage: node scripts/agenteam-release.mjs <signed-installer-directory> [--base-url <url>]');
    }
  }
  if (!directory) {
    throw new Error('Usage: node scripts/agenteam-release.mjs <signed-installer-directory> [--base-url <url>]');
  }
  return { directory, baseUrl };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { directory, baseUrl } = parseCliArgs(process.argv.slice(2));
  await prepareRelease(resolve(directory), baseUrl ? { baseUrl } : {});
}
