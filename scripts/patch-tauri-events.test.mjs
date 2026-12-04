import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { patchTauriEvents, repairVendoredTauri } from './patch-tauri-events.mjs';

const root = resolve(import.meta.dirname, '..');
const installed = resolve(root, 'node_modules/@tauri-apps/api');
const repair = JSON.parse(readFileSync(resolve(import.meta.dirname, 'patches/tauri-events.json'), 'utf8'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function fixture(run) {
  const directory = mkdtempSync(resolve(tmpdir(), 'agenteam-tauri-patch-'));
  try {
    writeFileSync(resolve(directory, 'package.json'), JSON.stringify({ name: '@tauri-apps/api', version: repair.apiVersion }));
    for (const [name, patch] of Object.entries(repair.files)) {
      const bytes = readFileSync(resolve(installed, name), 'utf8');
      writeFileSync(resolve(directory, name), digest(bytes) === patch.original ? bytes : bytes.replace(patch.to, patch.from));
    }
    return run(directory);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

test('installed event dependency has the paired repair', () => patchTauriEvents(installed, true));
test('both distribution formats are patched exactly and reruns are idempotent', () => fixture(directory => {
  assert.throws(() => patchTauriEvents(directory, true), /npm run postinstall/);
  patchTauriEvents(directory); patchTauriEvents(directory); patchTauriEvents(directory, true);
  for (const [name, patch] of Object.entries(repair.files)) assert.equal(digest(readFileSync(resolve(directory, name))), patch.repaired);
}));
test('unexpected distribution bytes abort before either format is written', () => fixture(directory => {
  writeFileSync(resolve(directory, 'event.cjs'), 'unexpected bytes');
  assert.throws(() => patchTauriEvents(directory), /Unexpected Tauri/);
  assert.equal(digest(readFileSync(resolve(directory, 'event.js'))), repair.files['event.js'].original);
}));
test('upgrades require explicit lifetime regression review', () => fixture(directory => {
  writeFileSync(resolve(directory, 'package.json'), JSON.stringify({ name: '@tauri-apps/api', version: '2.12.0' }));
  assert.throws(() => patchTauriEvents(directory), /before upgrading/);
}));
test('vendored Rust change is restricted to its documented event generator', () => {
  const directory = resolve(root, 'vendor/tauri');
  const upstream = JSON.parse(readFileSync(resolve(directory, 'UPSTREAM_FILES.json'), 'utf8'));
  for (const [file, sha] of Object.entries(upstream)) {
    assert.equal(digest(readFileSync(resolve(directory, file))), file === repair.nativeFile ? repair.nativeSha256 : sha, file);
  }
});
test('old Windows CRLF checkout is restored only when every source byte is verified', () => {
  const directory = mkdtempSync(resolve(tmpdir(), 'agenteam-tauri-vendor-'));
  try {
    const upstream = JSON.parse(readFileSync(resolve(root, 'vendor/tauri/UPSTREAM_FILES.json'), 'utf8'));
    for (const name of Object.keys(upstream)) {
      const destination = resolve(directory, name);
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(resolve(root, 'vendor/tauri', name), destination);
    }
    const native = resolve(directory, repair.nativeFile);
    const cargo = resolve(directory, 'Cargo.toml');
    const convert = file => writeFileSync(file, readFileSync(file, 'utf8').replaceAll('\n', '\r\n'));
    convert(native);
    convert(cargo);
    assert.throws(() => repairVendoredTauri(directory, true), /CRLF conversion/);
    repairVendoredTauri(directory);
    repairVendoredTauri(directory, true);
    assert.equal(digest(readFileSync(native)), repair.nativeSha256);
    assert.equal(digest(readFileSync(cargo)), upstream['Cargo.toml']);

    convert(native);
    writeFileSync(cargo, 'unrelated local edit');
    assert.throws(() => repairVendoredTauri(directory), /Unexpected vendored Tauri bytes: Cargo.toml/);
    assert.notEqual(digest(readFileSync(native)), repair.nativeSha256, 'failure must not partially restore files');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
test('Windows Git checkout preserves every vendored upstream byte', () => {
  const directory = mkdtempSync(resolve(tmpdir(), 'agenteam-tauri-checkout-'));
  try {
    const repository = resolve(directory, 'repo');
    const checkout = resolve(directory, 'checkout');
    mkdirSync(repository);
    mkdirSync(checkout);
    const upstream = JSON.parse(readFileSync(resolve(root, 'vendor/tauri/UPSTREAM_FILES.json'), 'utf8'));
    const files = ['.gitattributes', ...Object.keys(upstream).map(file => `vendor/tauri/${file}`)];
    for (const file of files) {
      const destination = resolve(repository, file);
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(resolve(root, file), destination);
    }
    const git = (...args) => execFileSync('git', args, { cwd: repository, stdio: 'pipe' });
    git('init', '--quiet');
    git('-c', 'core.autocrlf=false', 'add', '--', ...files);
    git('-c', 'core.autocrlf=true', 'checkout-index', '--all', `--prefix=${checkout.replaceAll('\\', '/')}/`);
    for (const [file, sha] of Object.entries(upstream)) {
      assert.equal(digest(readFileSync(resolve(checkout, 'vendor/tauri', file))), file === repair.nativeFile ? repair.nativeSha256 : sha, file);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
test('app builds select the paired dependency and verify the npm patch', () => {
  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies['@tauri-apps/api'], repair.apiVersion);
  for (const name of ['predev:web', 'prebuild:web', 'pretypecheck']) assert.ok(pkg.scripts[name].includes('patch-tauri-events.mjs --check'), name);
  assert.ok(pkg.scripts.postinstall.includes('patch-tauri-events.mjs'));
  const cargo = readFileSync(resolve(root, 'src-tauri/Cargo.toml'), 'utf8');
  assert.match(cargo, /\[patch\.crates-io\]\s+tauri = \{ path = "\.\.\/vendor\/tauri" \}/);
  assert.equal((cargo.match(/tauri = \{ version = "=2\.11\.2"/g) ?? []).length, 2);
});
