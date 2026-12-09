import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { verifyInstaller } from './agenteam-release.mjs';
import { importProfile } from './import-agenteam-profile.mjs';

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'agenteam-release-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('the release verifier accepts Tauri signatures and rejects altered files and foreign keys', async t => {
  const dir = await scratch(t);
  const cli = resolve(import.meta.dirname, '../node_modules/@tauri-apps/cli/tauri.js');
  const signer = (...args) => execFileSync(process.execPath, [cli, 'signer', ...args], { stdio: 'pipe' });
  const artifact = join(dir, 'candidate.exe');
  const key = join(dir, 'test.key');
  await writeFile(artifact, 'release verifier fixture');
  signer('generate', '--ci', '--password', 'fixture', '--write-keys', key);
  signer('sign', '--password', 'fixture', '--private-key-path', key, artifact);
  const signature = await readFile(artifact + '.sig', 'utf8');
  const publicKey = await readFile(key + '.pub', 'utf8');
  await verifyInstaller(artifact, signature, publicKey);
  const componentKey = await readFile(resolve(import.meta.dirname, '../src-tauri/component-resources.pub'), 'utf8');
  await assert.rejects(verifyInstaller(artifact, signature, componentKey), /signing key/);
  await writeFile(artifact, 'altered release verifier fixture');
  await assert.rejects(verifyInstaller(artifact, signature, publicKey), /Invalid installer signature/);
});

test('first-launch import copies portable content once and excludes pending updates and credentials', async t => {
  const home = await scratch(t);
  const legacy = join(home, '.myagents');
  await mkdir(join(legacy, 'skills'), { recursive: true });
  await writeFile(join(legacy, 'skills', 'hello.md'), 'hello');
  await writeFile(join(legacy, 'pending_update.bin'), 'old installer');
  await writeFile(join(legacy, 'config.json'), 'private');
  assert.deepEqual(await importProfile(home), ['skills']);
  const dest = join(home, '.agenteam');
  assert.equal(await readFile(join(dest, 'skills', 'hello.md'), 'utf8'), 'hello');
  await assert.rejects(readFile(join(dest, 'config.json')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(dest, 'pending_update.bin')), { code: 'ENOENT' });
  await assert.rejects(importProfile(home), /already has a profile/);
  assert.equal(await readFile(join(legacy, 'config.json'), 'utf8'), 'private');
});

test('Windows upgrade verification script enforces disposable-runner guard, resource checks, and post-upgrade launch smoke', async () => {
  const repoRoot = resolve(import.meta.dirname, '..');
  const upgradeScript = await readFile(join(repoRoot, 'qa/verify-windows-candidate-upgrade.ps1'), 'utf8');
  const releaseWorkflow = await readFile(join(repoRoot, '.github/workflows/release.yml'), 'utf8');

  assert.match(upgradeScript, /GITHUB_ACTIONS\s+-ne\s+'true'/);
  assert.match(upgradeScript, /RUNNER_OS\s+-ne\s+'Windows'/);
  assert.match(upgradeScript, /GITHUB_REPOSITORY\s+-ne\s+'micsnq2yoma-lgtm\/AgenTeam'/);

  for (const requiredResource of [
    'server-dist.js',
    'nodejs/node.exe',
    'cli/agenteam.cjs',
    'document-processing',
    'claude-agent-sdk/claude.exe',
    'legal',
  ]) {
    assert.ok(upgradeScript.includes(`'${requiredResource}'`), `upgrade script must verify ${requiredResource}`);
  }

  assert.match(upgradeScript, /verify-license-contract\.mjs\s+--list-legal-files/);
  assert.match(upgradeScript, /skills\/upgrade-fixture/);
  assert.match(upgradeScript, /config\.json/);
  assert.match(upgradeScript, /Assert-UserDataIntact\s+'post-upgrade'/);
  assert.match(upgradeScript, /Assert-UserDataIntact\s+'post-launch'/);
  assert.match(upgradeScript, /app\.lock/);
  assert.match(upgradeScript, /Start-Sleep\s+-Seconds\s+3/);
  assert.match(upgradeScript, /taskkill\.exe\s+\/PID\s+\$app\.Id\s+\/T\s+\/F/);

  assert.match(releaseWorkflow, /timeout-minutes:\s*10[\s\S]*verify-windows-candidate-upgrade\.ps1/);
  assert.match(releaseWorkflow, /Start-Sleep\s+-Seconds\s+3/);
  assert.match(releaseWorkflow, /taskkill\.exe\s+\/PID\s+\$app\.Id\s+\/T\s+\/F/);
});

test('self-hosted release mirror, updater endpoint, upgrade feed, and release CI caches stay aligned', async () => {
  const repoRoot = resolve(import.meta.dirname, '..');
  const tauriConf = JSON.parse(await readFile(join(repoRoot, 'src-tauri/tauri.conf.json'), 'utf8'));
  const upgradeScript = await readFile(join(repoRoot, 'qa/verify-windows-candidate-upgrade.ps1'), 'utf8');
  const publishScript = await readFile(join(repoRoot, 'publish_windows.ps1'), 'utf8');
  const releaseWorkflow = await readFile(join(repoRoot, '.github/workflows/release.yml'), 'utf8');

  assert.deepEqual(tauriConf.plugins.updater.endpoints, [
    'https://download.agenteamhub.com/releases/latest.json',
  ]);
  assert.match(upgradeScript, /https:\/\/download\.agenteamhub\.com\/releases\/latest\.json/);
  assert.doesNotMatch(upgradeScript, /api\.github\.com\/repos\/micsnq2yoma-lgtm\/AgenTeam\/releases\/latest/);
  assert.match(publishScript, /https:\/\/download\.agenteamhub\.com\/releases/);
  assert.match(publishScript, /--base-url\s+\$BaseUrl/);
  assert.match(
    releaseWorkflow,
    /Swatinem\/rust-cache@v2[\s\S]*workspaces:\s*\|\s*\r?\n\s*src-tauri\s*\r?\n\s*src-tauri\/document-worker\s*\r?\n[\s\S]*cache-on-failure:\s*true/,
  );
  assert.match(releaseWorkflow, /actions\/setup-node@v4[\s\S]*cache:\s*'npm'/);
  assert.match(releaseWorkflow, /publish_r2:[\s\S]*default:\s*false/);
  assert.doesNotMatch(releaseWorkflow, /branches:\s*\[codex\/agenteam-release\]/);
  assert.doesNotMatch(releaseWorkflow, /^ {2}draft:\r?$/m);
  assert.match(
    releaseWorkflow,
    /publish_r2:\s*\r?\n\s*if:\s*github\.ref_type == 'tag' \|\| \(github\.event_name == 'workflow_dispatch' && inputs\.publish_r2 == true\)/,
  );
  assert.match(releaseWorkflow, /needs:\s*\[windows,\s*upgrade\]/);
  assert.match(releaseWorkflow, /node scripts\/publish-r2-release\.mjs candidate/);
  assert.match(
    releaseWorkflow,
    /files=\(candidate\/latest\.json candidate\/\*-setup\.exe\.sig candidate\/SHA256SUMS\)/,
  );
  assert.match(releaseWorkflow, /gh release create "\$GITHUB_REF_NAME" "\$\{files\[@\]\}"/);
  assert.doesNotMatch(releaseWorkflow, /gh release create[^\n]*candidate\/\*/);
  assert.equal(tauriConf.bundle.windows.nsis.compression, 'zlib');

  const cargoToml = await readFile(join(repoRoot, 'src-tauri/Cargo.toml'), 'utf8');
  assert.match(cargoToml, /\[profile\.release\][\s\S]*opt-level\s*=\s*3[\s\S]*lto\s*=\s*"thin"[\s\S]*codegen-units\s*=\s*16[\s\S]*strip\s*=\s*true/);
});
