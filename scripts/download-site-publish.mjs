#!/usr/bin/env node
// Upload release files to the self-hosted static download site over SSH.
//
// Required context: specs/handoff/upstream_cdn_migration.md §3.1 / §4.2.
// The site (download.agenteamhub.com) is a read-only Caddy file_server over a
// directory that only the release operator writes. Each file is streamed to a
// temporary name in its final directory and renamed into place, so readers see
// either the old or the new complete file. Immutable files are never replaced
// with different bytes; mutable pointers (manifests, signatures, latest.json)
// are uploaded last. Credentials come from the operator's SSH configuration:
//   AGENTEAM_DOWNLOAD_SSH       user@host (required)
//   AGENTEAM_DOWNLOAD_SSH_KEY   identity file (optional)
//   AGENTEAM_DOWNLOAD_ROOT      server directory (default /data/download-site)
// This script never reads or prints signing keys.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PUBLIC_ORIGIN = 'https://download.agenteamhub.com';
const SAFE_PATH = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

export function validateRemotePath(path) {
  if (typeof path !== 'string' || !SAFE_PATH.test(path) || path.split('/').some(part => part === '.' || part === '..')) {
    throw new Error('Remote path must be a plain relative path');
  }
  return path;
}

/** Immutable files first, mutable pointers last (in the order given). */
export function publicationOrder(files, mutableNames) {
  const mutable = new Set(mutableNames);
  const isMutable = file => mutable.has(file.split('/').pop());
  const pointers = files.filter(isMutable)
    .sort((a, b) => mutableNames.indexOf(a.split('/').pop()) - mutableNames.indexOf(b.split('/').pop()));
  return [...files.filter(file => !isMutable(file)).sort(), ...pointers]
    .map(file => ({ file, immutable: !isMutable(file) }));
}

const REMOTE_SCRIPT = [
  'set -eu',
  'target="$1/$2"; dir=$(dirname "$target"); mkdir -p "$dir"',
  'tmp=$(mktemp "$dir/.incoming.XXXXXX"); trap \'rm -f "$tmp"\' EXIT',
  'cat > "$tmp"; chmod 0644 "$tmp"',
  'if [ "$3" = immutable ] && [ -e "$target" ]; then',
  '  if cmp -s "$tmp" "$target"; then exit 0; fi',
  '  echo "immutable file already published with different bytes" >&2; exit 65',
  'fi',
  'mv -f "$tmp" "$target"; trap - EXIT',
].join('\n');

function sshArgs(env) {
  const host = env.AGENTEAM_DOWNLOAD_SSH;
  if (!host || !/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/.test(host)) throw new Error('Set AGENTEAM_DOWNLOAD_SSH=user@host');
  const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20'];
  if (env.AGENTEAM_DOWNLOAD_SSH_KEY) args.push('-i', env.AGENTEAM_DOWNLOAD_SSH_KEY, '-o', 'IdentitiesOnly=yes');
  return [...args, host];
}

export function uploadFile(localPath, remotePath, { immutable, env = process.env } = {}) {
  const root = env.AGENTEAM_DOWNLOAD_ROOT || '/data/download-site';
  if (!/^\/[A-Za-z0-9._/-]+$/.test(root)) throw new Error('Invalid AGENTEAM_DOWNLOAD_ROOT');
  validateRemotePath(remotePath);
  const command = `sh -c '${REMOTE_SCRIPT.replaceAll("'", "'\\''")}' upload ${root} ${remotePath} ${immutable ? 'immutable' : 'mutable'}`;
  const result = spawnSync('ssh', [...sshArgs(env), command], { input: readFileSync(localPath), stdio: ['pipe', 'ignore', 'pipe'], maxBuffer: 1 << 20 });
  if (result.error || result.status !== 0) {
    const reason = result.status === 65 ? 'immutable file already published with different bytes' : 'upload failed';
    throw new Error(`${remotePath}: ${reason}`);
  }
}

export async function verifyPublic(remotePath, bytes) {
  const response = await fetch(`${PUBLIC_ORIGIN}/${validateRemotePath(remotePath)}`, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(600_000) });
  if (!response.ok) throw new Error(`${remotePath}: public GET returned HTTP ${response.status}`);
  const published = Buffer.from(await response.arrayBuffer());
  const digest = value => createHash('sha256').update(value).digest('hex');
  if (published.length !== bytes.length || digest(published) !== digest(bytes)) throw new Error(`${remotePath}: public bytes differ`);
}

function listFiles(dir) {
  return readdirSync(dir, { recursive: true })
    .map(name => String(name).split('\\').join('/'))
    .filter(name => statSync(join(dir, name)).isFile());
}

async function main() {
  const args = process.argv.slice(2);
  const usage = 'Usage: download-site-publish.mjs <local-dir> <remote-prefix> [--mutable a,b] [--force] [--no-verify]';
  if (args.length < 2) throw new Error(usage);
  const [localDir, prefix] = args;
  const option = name => { const i = args.indexOf(name); return i > 1 ? args[i + 1] : undefined; };
  const mutable = (option('--mutable') ?? 'manifest-v1.json.sig,manifest-v1.json').split(',').filter(Boolean);
  validateRemotePath(prefix);
  const dir = resolve(localDir);
  const plan = publicationOrder(listFiles(dir), mutable)
    .map(entry => ({ ...entry, immutable: entry.immutable && !args.includes('--force') }));
  for (const { file, immutable } of plan) {
    uploadFile(join(dir, file), `${prefix}/${file}`, { immutable });
    console.log(`uploaded ${prefix}/${file}${immutable ? '' : ' (mutable)'}`);
  }
  if (args.includes('--no-verify')) return;
  for (const { file } of plan) {
    await verifyPublic(`${prefix}/${file}`, readFileSync(join(dir, file)));
    console.log(`verified ${PUBLIC_ORIGIN}/${prefix}/${file}`);
  }
  console.log(`Published ${plan.length} files from ${relative(process.cwd(), dir) || '.'}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
