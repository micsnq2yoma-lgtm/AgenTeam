#!/usr/bin/env node
// Re-sign the CLIProxy unit-test approval fixture with a throwaway key.
//
// Required context: specs/handoff/upstream_cdn_migration.md §4.3 (a).
// Unit tests trust `component-test-key.pub` in addition to the production
// component key; release builds do not compile that test key in. Each run
// creates a fresh key pair in a private temporary directory, signs the fixture,
// replaces the committed test public key and signature, then deletes the
// private key. No production signing material is read or required.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
const fixtures = join(repo, 'src-tauri/src/cliproxy/fixtures');
const manifest = join(fixtures, 'internal-manifest.json');
const cli = join(repo, 'node_modules/@tauri-apps/cli/tauri.js');

const scratch = mkdtempSync(join(tmpdir(), 'agenteam-cliproxy-test-key-'));
try {
  const key = join(scratch, 'component-test.key');
  const password = 'unit-test-only';
  const signer = (...args) => execFileSync(process.execPath, [cli, 'signer', ...args], { stdio: 'pipe' });
  signer('generate', '--ci', '--password', password, '--write-keys', key);
  const copy = join(scratch, 'internal-manifest.json');
  writeFileSync(copy, readFileSync(manifest));
  signer('sign', '--password', password, '--private-key-path', key, copy);
  writeFileSync(join(fixtures, 'internal-manifest.json.sig'), readFileSync(`${copy}.sig`, 'utf8').trim());
  writeFileSync(join(fixtures, 'component-test-key.pub'), readFileSync(`${key}.pub`, 'utf8').trim());
  console.log('Signed internal-manifest.json with a new unit-test key; the private key was discarded.');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
