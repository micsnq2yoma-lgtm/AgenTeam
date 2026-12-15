import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { verifyInstaller } from './agenteam-release.mjs';
import {
  IMMUTABLE_CACHE_CONTROL,
  LATEST_CACHE_CONTROL,
  publishMacosReleaseToR2,
} from './publish-r2-release.mjs';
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
    /Swatinem\/rust-cache@v2[\s\S]*workspaces:\s*\|\s*\r?\n\s*src-tauri -> target\s*\r?\n\s*src-tauri\/document-worker -> target\s*\r?\n[\s\S]*shared-key:\s*'windows-release'[\s\S]*cache-all-crates:\s*true[\s\S]*cache-on-failure:\s*true/,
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

test('ISS-017 macOS unsigned DMG workflow and isolated release.yml channel uphold all redlines', async () => {
  const repoRoot = resolve(import.meta.dirname, '..');
  const macosConf = JSON.parse(await readFile(join(repoRoot, 'src-tauri/tauri.macos.conf.json'), 'utf8'));
  const unsignedWorkflow = await readFile(join(repoRoot, '.github/workflows/macos-unsigned-dmg.yml'), 'utf8');
  const releaseWorkflow = await readFile(join(repoRoot, '.github/workflows/release.yml'), 'utf8');

  // macOS isolated static feed & bundle identity
  assert.equal(macosConf.identifier, 'com.agenteam.desktop');
  assert.equal(macosConf.bundle.macOS.minimumSystemVersion, '13.5');
  assert.deepEqual(macosConf.plugins.updater.endpoints, [
    'https://download.agenteamhub.com/releases/latest-macos.json',
  ]);

  // macos-unsigned-dmg.yml: free macos-26 runner, never self-hosted, dual caches, Info.plist checks, 14-day artifact
  assert.match(unsignedWorkflow, /runs-on:\s*macos-26/);
  assert.doesNotMatch(unsignedWorkflow, /self-hosted/i);
  assert.match(unsignedWorkflow, /Swatinem\/rust-cache@v2[\s\S]*src-tauri[\s\S]*src-tauri\/document-worker/);
  assert.match(unsignedWorkflow, /path:\s*src-tauri\/resources\/document-processing-cache\/prepared/);
  assert.match(unsignedWorkflow, /\.\/build_macos\.sh\s+--ci\s+--unsigned\s+--target/);
  assert.match(unsignedWorkflow, /CFBundleIdentifier/);
  assert.match(unsignedWorkflow, /com\.agenteam\.desktop/);
  assert.match(unsignedWorkflow, /LSMinimumSystemVersion/);
  assert.match(unsignedWorkflow, /13\.5/);
  assert.match(unsignedWorkflow, /retention-days:\s*14/);

  // release.yml: isolated macos_arm64 -> publish_macos_r2 channel, never blocks Windows publish_r2
  const buildMacosScript = await readFile(join(repoRoot, 'build_macos.sh'), 'utf8');
  const extractWorkflowStep = (workflowText, stepName) => {
    const marker = `      - name: ${stepName}`;
    const start = workflowText.indexOf(marker);
    assert.notEqual(start, -1, `missing workflow step: ${stepName}`);
    const rest = workflowText.slice(start + marker.length);
    const nextStep = rest.search(/\r?\n {6}- (?:name:|uses:)|\r?\n {2}[a-z0-9_-]+:/i);
    return nextStep === -1 ? workflowText.slice(start) : workflowText.slice(start, start + marker.length + nextStep);
  };

  assert.doesNotMatch(releaseWorkflow, /self-hosted/i);
  assert.match(
    releaseWorkflow,
    /publish_macos_r2:\r?\n(?:\s+[^\r\n]+\r?\n){0,4}\s+type:\s*boolean\r?\n(?:\s+[^\r\n]+\r?\n){0,3}\s+default:\s*false/,
  );
  assert.match(
    releaseWorkflow,
    /macos_arm64:\s*\r?\n\s*if:\s*github\.repository == 'micsnq2yoma-lgtm\/AgenTeam' && \(github\.ref_type == 'tag' \|\| \(github\.event_name == 'workflow_dispatch' && inputs\.publish_macos_r2 == true\)\)\s*\r?\n\s*runs-on:\s*macos-26\s*\r?\n\s*environment:\s*agenteam-signing/,
  );
  const signingGateStep = extractWorkflowStep(releaseWorkflow, 'Check Apple Developer ID and Notary secrets');
  assert.match(signingGateStep, /id:\s*signing_gate/);
  assert.match(signingGateStep, /signing_ready=false/);
  assert.match(signingGateStep, /TAURI_SIGNING_PRIVATE_KEY:\s*\$\{\{\s*secrets\.TAURI_SIGNING_PRIVATE_KEY\s*\}\}/);
  assert.match(signingGateStep, /\[ -n "\$\{TAURI_SIGNING_PRIVATE_KEY:-\}" \]/);

  // macOS runners use BSD base64 (-D), never GNU --decode
  const managedCodexWorkflow = await readFile(join(repoRoot, '.github/workflows/publish-managed-codex.yml'), 'utf8');
  assert.doesNotMatch(releaseWorkflow, /base64\s+--decode/);
  assert.doesNotMatch(managedCodexWorkflow, /base64\s+--decode/);
  const keychainStep = extractWorkflowStep(releaseWorkflow, 'Import Apple Developer ID certificate and API key into ephemeral keychain');
  assert.match(keychainStep, /printf '%s' "\$APPLE_CERTIFICATE_BASE64" \| base64 -D > "\$CERT_PATH"/);
  assert.match(keychainStep, /printf '%s' "\$APPLE_API_KEY_BASE64" \| base64 -D > "\$API_KEY_PATH"/);
  assert.match(managedCodexWorkflow, /printf '%s' "\$APPLE_CERTIFICATE_BASE64" \| base64 -D > "\$CERT_PATH"/);

  // Signed macOS Tauri build step must supply TAURI_SIGNING_PRIVATE_KEY(+PASSWORD) for createUpdaterArtifacts: true
  const signedBuildStep = extractWorkflowStep(releaseWorkflow, 'Build, sign, and notarize AgenTeam.app (aarch64)');
  assert.match(signedBuildStep, /TAURI_SIGNING_PRIVATE_KEY:\s*\$\{\{\s*secrets\.TAURI_SIGNING_PRIVATE_KEY\s*\}\}/);
  assert.match(signedBuildStep, /TAURI_SIGNING_PRIVATE_KEY_PASSWORD:\s*\$\{\{\s*secrets\.TAURI_SIGNING_PRIVATE_KEY_PASSWORD\s*\}\}/);
  assert.match(signedBuildStep, /\.\/build_macos\.sh --ci --target aarch64-apple-darwin(?:\r?\n|$)/);
  assert.doesNotMatch(signedBuildStep, /--allow-missing-updater-key/);

  // Unsigned and --allow-missing-updater-key paths must disable createUpdaterArtifacts so Tauri CLI 2.11+ never hard-fails without a key
  const unsignedFnMatch = buildMacosScript.match(/build_unsigned_target\(\)\s*\{[\s\S]{0,400}?\r?\n\}/);
  assert.ok(unsignedFnMatch, 'build_unsigned_target() function must exist in build_macos.sh');
  assert.match(unsignedFnMatch[0], /"createUpdaterArtifacts":false/);
  assert.match(
    buildMacosScript,
    /if \[ "\$ALLOW_MISSING_UPDATER_KEY" = true \] && \[ -z "\$\{TAURI_SIGNING_PRIVATE_KEY:-\}" \]; then\r?\n\s+BUILD_ASSETS_CONFIG='[^']*"createUpdaterArtifacts":false[^']*'\r?\nelse\r?\n\s+BUILD_ASSETS_CONFIG='[^']*'\r?\nfi/,
  );
  assert.match(releaseWorkflow, /security set-key-partition-list -S apple-tool:,apple:,codesign:/);
  assert.match(releaseWorkflow, /COPYFILE_DISABLE=1 tar -C "\$\{BUNDLE_DIR\}\/macos" -czf "\$TAR_PATH" "AgenTeam\.app"/);
  assert.match(releaseWorkflow, /xcrun stapler validate "\$\{VERIFY_TMP\}\/AgenTeam\.app"/);
  assert.match(releaseWorkflow, /xcrun notarytool submit "\$DMG_PATH"/);
  assert.match(releaseWorkflow, /xcrun stapler staple "\$DMG_PATH"/);
  assert.match(releaseWorkflow, /com\.apple\.security\.get-task-allow/);
  assert.match(
    releaseWorkflow,
    /publish_macos_r2:\s*\r?\n\s*if:\s*needs\.macos_arm64\.outputs\.artifact_ready == 'true' && \(github\.ref_type == 'tag' \|\| \(github\.event_name == 'workflow_dispatch' && inputs\.publish_macos_r2 == true\)\)\s*\r?\n\s*needs:\s*\[macos_arm64\]/,
  );
  assert.match(releaseWorkflow, /node scripts\/agenteam-release\.mjs candidate-macos --platform darwin-aarch64/);
  assert.match(releaseWorkflow, /node scripts\/publish-r2-release\.mjs candidate-macos --platform darwin-aarch64/);
});

test('publishMacosReleaseToR2 uploads macOS artifacts and flips only releases/latest-macos.json', async t => {
  const dir = await scratch(t);
  const version = '0.8.11';
  const dmgName = `AgenTeam_${version}_aarch64.dmg`;
  const tarName = `AgenTeam_${version}_aarch64.app.tar.gz`;
  const sigName = `${tarName}.sig`;
  const dmgBytes = Buffer.from('fake-dmg-payload');
  const tarBytes = Buffer.from('fake-tar-payload-signed-content');
  const baseUrl = 'https://download.agenteamhub.com/releases';
  const tarUrl = `${baseUrl}/v${version}/${tarName}`;
  const latestUrl = `${baseUrl}/latest-macos.json`;

  const cli = resolve(import.meta.dirname, '../node_modules/@tauri-apps/cli/tauri.js');
  const signer = (...args) => execFileSync(process.execPath, [cli, 'signer', ...args], { stdio: 'pipe' });
  const key = join(dir, 'macos-signing.key');
  signer('generate', '--ci', '--password', 'fixture', '--write-keys', key);
  await writeFile(join(dir, dmgName), dmgBytes);
  await writeFile(join(dir, tarName), tarBytes);
  signer('sign', '--password', 'fixture', '--private-key-path', key, join(dir, tarName));
  const signature = (await readFile(join(dir, sigName), 'utf8')).trim();
  const publicKey = await readFile(`${key}.pub`, 'utf8');
  const sumsRaw = `deadbeef  fixture\n`;
  await writeFile(join(dir, 'SHA256SUMS.macos'), sumsRaw);
  const manifest = {
    version,
    platforms: {
      'darwin-aarch64': {
        signature,
        url: tarUrl,
      },
    },
  };
  const manifestRaw = JSON.stringify(manifest, null, 2) + '\n';
  await writeFile(join(dir, 'latest-macos.json'), manifestRaw);

  const uploadedKeys = [];
  const uploadedOptions = new Map();
  const mockClient = {
    async getObject() {
      return null;
    },
    async putObjectBuffer(keyName, buffer, options = {}) {
      uploadedKeys.push(keyName);
      uploadedOptions.set(keyName, options);
      return { key: keyName, bytes: buffer.length };
    },
  };
  const mockFetch = async (url) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    if (path === `/releases/v${version}/${dmgName}`) {
      return new Response(dmgBytes, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'cache-control': IMMUTABLE_CACHE_CONTROL,
          'content-length': String(dmgBytes.length),
        },
      });
    }
    if (path === `/releases/v${version}/${tarName}`) {
      return new Response(tarBytes, {
        status: 200,
        headers: {
          'content-type': 'application/gzip',
          'cache-control': IMMUTABLE_CACHE_CONTROL,
          'content-length': String(tarBytes.length),
        },
      });
    }
    if (path === `/releases/v${version}/${sigName}`) {
      return new Response(`${signature}\n`, {
        status: 200,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': IMMUTABLE_CACHE_CONTROL,
          'content-length': String(Buffer.byteLength(`${signature}\n`)),
        },
      });
    }
    if (path === '/releases/latest-macos.json') {
      return new Response(manifestRaw, {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': LATEST_CACHE_CONTROL,
          'content-length': String(Buffer.byteLength(manifestRaw)),
        },
      });
    }
    throw new Error(`Unexpected public fetch: ${url}`);
  };

  const result = await publishMacosReleaseToR2(dir, {
    client: mockClient,
    fetchImpl: mockFetch,
    sleep: async () => {},
    verifyAttempts: 1,
    pubkey: publicKey,
  });

  assert.equal(result.version, version);
  assert.equal(result.latestUrl, latestUrl);
  assert.equal(result.verifiedVersion, version);
  assert.ok(uploadedKeys.includes('releases/latest-macos.json'));
  assert.ok(!uploadedKeys.includes('releases/latest.json'), 'must NEVER touch Windows releases/latest.json');
  assert.ok(uploadedKeys.includes(`releases/v${version}/${dmgName}`));
  assert.ok(uploadedKeys.includes(`releases/v${version}/${tarName}`));
  assert.ok(uploadedKeys.includes(`releases/v${version}/${sigName}`));
  assert.equal(uploadedOptions.get(`releases/v${version}/${dmgName}`).ifNoneMatch, '*');
  assert.equal(uploadedOptions.get('releases/latest-macos.json').ifNoneMatch, '*');
  assert.equal(uploadedOptions.get('releases/latest.json'), undefined);
  assert.equal(result.tarReadback.signatureVerified, true);
});

test('CI speedup: test.yml push macOS path filter and Windows release Rust cache warming stay aligned', async () => {
  const repoRoot = resolve(import.meta.dirname, '..');
  const testWorkflow = await readFile(join(repoRoot, '.github/workflows/test.yml'), 'utf8');
  const releaseWorkflow = await readFile(join(repoRoot, '.github/workflows/release.yml'), 'utf8');
  const warmWorkflow = await readFile(join(repoRoot, '.github/workflows/warm-windows-release-cache.yml'), 'utf8');

  // 1. test.yml macos-path-filter covers pull_request and push safely via env vars
  const filterJobStart = testWorkflow.indexOf('  macos-path-filter:');
  const filterJobEnd = testWorkflow.indexOf('  macos-cliproxy:');
  assert.ok(filterJobStart !== -1 && filterJobEnd > filterJobStart, 'macos-path-filter job must exist before macos-cliproxy');
  const filterJob = testWorkflow.slice(filterJobStart, filterJobEnd);
  assert.match(filterJob, /if:\s*github\.event_name == 'pull_request' \|\| github\.event_name == 'push'/);
  assert.match(filterJob, /fetch-depth:\s*0/);
  assert.match(filterJob, /EVENT_NAME:\s*\$\{\{\s*github\.event_name\s*\}\}/);
  assert.match(filterJob, /PUSH_BEFORE_SHA:\s*\$\{\{\s*github\.event\.before\s*\}\}/);
  assert.match(filterJob, /PUSH_HEAD_SHA:\s*\$\{\{\s*github\.sha\s*\}\}/);
  const filterRunIndex = filterJob.indexOf('        run: |');
  assert.notEqual(filterRunIndex, -1);
  const filterRunScript = filterJob.slice(filterRunIndex);
  assert.doesNotMatch(filterRunScript, /\$\{\{/, 'macos-path-filter run script must pass GitHub expressions through env');
  assert.match(filterRunScript, /0000000000000000000000000000000000000000/);
  assert.match(filterRunScript, /git cat-file -e "\$\{PUSH_BEFORE_SHA\}\^\{commit\}"/);
  assert.match(filterRunScript, /git diff --name-only "\$PUSH_BEFORE_SHA" "\$PUSH_HEAD_SHA"/);
  assert.match(filterRunScript, /else[\s\S]*echo "run_macos=true" >> "\$GITHUB_OUTPUT"/);

  const regexMatch = filterRunScript.match(/MACOS_PATH_REGEX='([^']+)'/);
  assert.ok(regexMatch, 'macos-path-filter must define a shared MACOS_PATH_REGEX');
  const pathRegex = new RegExp(regexMatch[1]);
  for (const skipped of [
    'src/renderer/App.tsx',
    'CHANGELOG.md',
    'docs/release.md',
    'scripts/agenteam-release.test.mjs',
  ]) {
    assert.equal(pathRegex.test(skipped), false, `expected ${skipped} to skip macOS gate`);
  }
  for (const matched of [
    'src-tauri/Cargo.toml',
    'vendor/tao/Cargo.toml',
    'scripts/build_macos.sh',
    'scripts/prepare-cliproxy.mjs',
    'scripts/macos-notary.sh',
    '.github/workflows/test.yml',
    '.github/workflows/release.yml',
    'rust-toolchain.toml',
  ]) {
    assert.equal(pathRegex.test(matched), true, `expected ${matched} to trigger macOS gate`);
  }

  // 2. release.yml windows job and warm-windows-release-cache.yml share identical Rust cache & build inputs
  const releaseWinStart = releaseWorkflow.indexOf('  windows:');
  const releaseWinEnd = releaseWorkflow.indexOf('  upgrade:');
  assert.ok(releaseWinStart !== -1 && releaseWinEnd > releaseWinStart);
  const releaseWinJob = releaseWorkflow.slice(releaseWinStart, releaseWinEnd);

  for (const [label, block] of [
    ['release.yml windows job', releaseWinJob],
    ['warm-windows-release-cache.yml', warmWorkflow],
  ]) {
    assert.match(block, /runs-on:\s*windows-2022/, `${label} must run on windows-2022`);
    assert.match(block, /CARGO_INCREMENTAL:\s*'0'/, `${label} must set CARGO_INCREMENTAL: '0'`);
    assert.match(block, /CMAKE_BUILD_PARALLEL_LEVEL:\s*'4'/, `${label} must set CMAKE_BUILD_PARALLEL_LEVEL: '4'`);
    assert.match(
      block,
      /uses:\s*dtolnay\/rust-toolchain@1\.92\.0\r?\n\s+with:\r?\n\s+targets:\s*x86_64-pc-windows-msvc/,
      `${label} must pin dtolnay/rust-toolchain@1.92.0 with x86_64-pc-windows-msvc`,
    );
    assert.match(
      block,
      /uses:\s*Swatinem\/rust-cache@v2[\s\S]*workspaces:\s*\|\r?\n\s+src-tauri -> target\r?\n\s+src-tauri\/document-worker -> target\r?\n\s+shared-key:\s*'windows-release'\r?\n\s+cache-all-crates:\s*true\r?\n\s+cache-on-failure:\s*true/,
      `${label} must share identical dual-workspace windows-release rust-cache settings`,
    );
  }
  assert.match(
    releaseWinJob,
    /uses:\s*actions\/cache@v4[\s\S]*path:\s*src-tauri\/resources\/document-processing-cache\/prepared[\s\S]*key:\s*docproc-prepared-\$\{\{\s*runner\.os\s*\}\}-x86_64-pc-windows-msvc-/,
  );

  // 3. warm-windows-release-cache.yml security & trigger guardrails
  assert.match(warmWorkflow, /permissions:\s*\r?\n\s+contents:\s*read/);
  assert.doesNotMatch(warmWorkflow, /contents:\s*write/);
  assert.doesNotMatch(warmWorkflow, /\bsecrets\./);
  assert.doesNotMatch(warmWorkflow, /^\s*environment:/m);
  assert.match(warmWorkflow, /if:\s*github\.repository == 'micsnq2yoma-lgtm\/AgenTeam'/);
  assert.match(
    warmWorkflow,
    /concurrency:\s*\r?\n\s+group:\s*warm-windows-release-cache-\$\{\{\s*github\.ref\s*\}\}\r?\n\s+cancel-in-progress:\s*true/,
  );
  assert.match(warmWorkflow, /workflow_dispatch:/);
  for (const triggerPath of [
    'src-tauri/Cargo.lock',
    'src-tauri/Cargo.toml',
    'src-tauri/document-worker/Cargo.lock',
    'src-tauri/document-worker/Cargo.toml',
    'rust-toolchain.toml',
    '.github/workflows/warm-windows-release-cache.yml',
  ]) {
    assert.ok(warmWorkflow.includes(`'${triggerPath}'`), `warm workflow must watch ${triggerPath}`);
  }
  assert.match(
    warmWorkflow,
    /cargo build --manifest-path src-tauri\/document-worker\/Cargo\.toml --locked --release --target x86_64-pc-windows-msvc/,
  );
  assert.match(
    warmWorkflow,
    /cargo build --manifest-path src-tauri\/Cargo\.toml --locked --release --target x86_64-pc-windows-msvc/,
  );
});
