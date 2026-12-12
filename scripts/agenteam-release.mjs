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

export async function prepareMacosRelease(directory, options = {}) {
  const { version, productName, plugins } = config;
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const macosConf = JSON.parse(await readFile(join(root, 'src-tauri/tauri.macos.conf.json'), 'utf8'));
  const expectedMacosEndpoint = `${DEFAULT_RELEASE_BASE_URL}/latest-macos.json`;
  if (
    productName !== 'AgenTeam'
    || pkg.version !== version
    || !/^\d+\.\d+\.\d+$/.test(version)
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
  const tarName = `AgenTeam_${version}_aarch64.app.tar.gz`;
  const dmgPath = join(directory, dmgName);
  const tarPath = join(directory, tarName);
  const sigPath = `${tarPath}.sig`;
  const signature = (await readFile(sigPath, 'utf8')).trim();
  await verifyInstaller(tarPath, signature, plugins.updater.pubkey);
  const manifest = {
    version,
    platforms: {
      'darwin-aarch64': {
        signature,
        url: `${baseUrl}/v${version}/${tarName}`,
      },
    },
  };
  const feed = join(directory, 'latest-macos.json');
  await writeFile(feed, JSON.stringify(manifest, null, 2) + '\n');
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
    } else if (!arg.startsWith('--') && !directory) {
      directory = arg;
    } else {
      throw new Error('Usage: node scripts/agenteam-release.mjs <signed-installer-directory> [--platform <windows-x86_64|darwin-aarch64>] [--base-url <url>]');
    }
  }
  if (!directory) {
    throw new Error('Usage: node scripts/agenteam-release.mjs <signed-installer-directory> [--platform <windows-x86_64|darwin-aarch64>] [--base-url <url>]');
  }
  return { directory, baseUrl, platform };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { directory, baseUrl, platform } = parseCliArgs(process.argv.slice(2));
  if (platform === 'darwin-aarch64') {
    await prepareMacosRelease(resolve(directory), baseUrl ? { baseUrl } : {});
  } else {
    await prepareRelease(resolve(directory), baseUrl ? { baseUrl } : {});
  }
}
