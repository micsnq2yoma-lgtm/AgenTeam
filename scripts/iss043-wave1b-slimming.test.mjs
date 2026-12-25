import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

test('browser-host source files import playwright-core instead of full playwright package', () => {
  for (const rel of [
    'src/server/browser-host/context-registry.ts',
    'src/server/browser-host/runtime-settings.ts',
  ]) {
    const content = readFileSync(join(repoRoot, rel), 'utf8');
    assert.doesNotMatch(content, /from\s+['"]playwright['"]/, `${rel} must import playwright-core`);
    assert.doesNotMatch(content, /import\(\s*['"]playwright['"]\s*\)/, `${rel} must dynamically import playwright-core`);
    assert.match(content, /['"]playwright-core['"]/, `${rel} must reference playwright-core`);
  }
});

test('esbuild-bundle.mjs enables minify + keepNames and drops bare playwright external', () => {
  const esbuildScript = readFileSync(join(repoRoot, 'scripts/esbuild-bundle.mjs'), 'utf8');
  assert.match(esbuildScript, /\bminify:\s*true\b/);
  assert.match(esbuildScript, /\bkeepNames:\s*true\b/);
  assert.doesNotMatch(esbuildScript, /['"]playwright['"]\s*,/);
  assert.doesNotMatch(esbuildScript, /['"]playwright\/\*['"]\s*,/);
  assert.match(esbuildScript, /['"]playwright-core['"]/);
});

test('tauri.conf.json removes tsx-runtime and full playwright, and stages pruned shared-runtime', () => {
  const tauriConf = JSON.parse(readFileSync(join(repoRoot, 'src-tauri/tauri.conf.json'), 'utf8'));
  const resources = tauriConf.bundle.resources;
  assert.equal(resources['../src-tauri/resources/tsx-runtime'], undefined);
  assert.equal(resources['../src-tauri/resources/playwright-control/playwright'], undefined);
  assert.equal(resources['../src/shared'], undefined);
  assert.equal(resources['../src-tauri/resources/shared-runtime'], 'shared');
  assert.equal(resources['../src-tauri/resources/playwright-control/@playwright/mcp'], 'node_modules/@playwright/mcp');
  assert.equal(resources['../src-tauri/resources/playwright-control/playwright-core'], 'node_modules/playwright-core');
});

test('prepare-shared-runtime.mjs stages only non-TS, non-test runtime assets', async () => {
  const modPath = join(repoRoot, 'scripts/prepare-shared-runtime.mjs');
  assert.equal(existsSync(modPath), true, 'scripts/prepare-shared-runtime.mjs must exist');
  const { prepareSharedRuntime } = await import(new URL('./prepare-shared-runtime.mjs', import.meta.url));
  const scratch = mkdtempSync(join(tmpdir(), 'agenteam-shared-runtime-'));
  try {
    prepareSharedRuntime(scratch);
    const files = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else files.push(full);
      }
    };
    walk(scratch);
    assert.ok(files.length > 0, 'shared-runtime must retain runtime json/md files');
    for (const file of files) {
      assert.doesNotMatch(file, /\.[cm]?tsx?$/i, `shared-runtime must exclude TS source: ${file}`);
      assert.doesNotMatch(file, /[/\\](?:fixtures|__fixtures__|__snapshots__|__tests__)[/\\]/i, `shared-runtime must exclude fixtures/tests: ${file}`);
    }
    assert.equal(existsSync(join(scratch, 'managed-browser-runtime.json')), true);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('download_nodejs.ps1 prunes corepack and npm docs/man', () => {
  const script = readFileSync(join(repoRoot, 'scripts/download_nodejs.ps1'), 'utf8');
  assert.match(script, /corepack/i);
  assert.match(script, /node_modules\\npm\\docs/);
  assert.match(script, /node_modules\\npm\\man/);
});

test('release.yml enables LTO=fat and CGU=1 without touching ci.yml, and installer.nsi sets 64MB LZMA dict', () => {
  const releaseYml = readFileSync(join(repoRoot, '.github/workflows/release.yml'), 'utf8');
  assert.match(releaseYml, /CARGO_PROFILE_RELEASE_LTO:\s*['"]?fat['"]?/);
  assert.match(releaseYml, /CARGO_PROFILE_RELEASE_CODEGEN_UNITS:\s*['"]?1['"]?/);

  const ciYmlPath = join(repoRoot, '.github/workflows/ci.yml');
  if (existsSync(ciYmlPath)) {
    const ciYml = readFileSync(ciYmlPath, 'utf8');
    assert.doesNotMatch(ciYml, /CARGO_PROFILE_RELEASE_LTO/);
    assert.doesNotMatch(ciYml, /CARGO_PROFILE_RELEASE_CODEGEN_UNITS/);
  }

  const nsi = readFileSync(join(repoRoot, 'src-tauri/nsis/installer.nsi'), 'utf8');
  assert.match(nsi, /SetCompressorDictSize\s+64/);
});

test('upgrade-trees.ps1 and verify-windows-candidate-upgrade.ps1 clean retired tsx-runtime and playwright trees', () => {
  const upgradeTrees = readFileSync(join(repoRoot, 'src-tauri/nsis/upgrade-trees.ps1'), 'utf8');
  assert.match(upgradeTrees, /'tsx-runtime'/);
  assert.match(upgradeTrees, /'node_modules\\playwright'/);

  const qaVerify = readFileSync(join(repoRoot, 'qa/verify-windows-candidate-upgrade.ps1'), 'utf8');
  assert.match(qaVerify, /tsx-runtime/);
  assert.match(qaVerify, /node_modules\/playwright/);
});

test('plugin-bridge ts-loader-hooks relaxes PLUGIN_PATH_RE to cover custom pluginDir roots', async () => {
  const hooksMod = await import(new URL('../src/server/plugin-bridge/ts-loader-hooks.ts', import.meta.url));
  assert.equal(typeof hooksMod.isPluginHookTargetUrl, 'function', 'isPluginHookTargetUrl must be exported');
  const customDir = resolve(tmpdir(), 'my-custom-openclaw-plugin');
  const fileUrl = `file:///${join(customDir, 'src', 'index.ts').replace(/\\/g, '/')}`;
  assert.equal(hooksMod.isPluginHookTargetUrl(fileUrl, customDir), true);
  const outsideUrl = `file:///${join(tmpdir(), 'unrelated-dir', 'index.ts').replace(/\\/g, '/')}`;
  assert.equal(hooksMod.isPluginHookTargetUrl(outsideUrl, customDir), false);
});
