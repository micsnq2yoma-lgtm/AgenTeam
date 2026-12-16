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
  assert.match(
    releaseWorkflow,
    /node scripts\/publish-r2-release\.mjs candidate --confirm-direct-production-publish(?:\r?\n|$)/,
  );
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
  assert.match(
    releaseWorkflow,
    /node scripts\/publish-r2-release\.mjs candidate-macos --platform darwin-aarch64 --confirm-direct-production-publish(?:\r?\n|$)/,
  );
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

test('release.yml windows job enforces Release in-app updater self-check before artifact upload and R2 publish', async () => {
  const repoRoot = resolve(import.meta.dirname, '..');
  const releaseWorkflow = await readFile(join(repoRoot, '.github/workflows/release.yml'), 'utf8');
  const winStart = releaseWorkflow.indexOf('  windows:');
  const winEnd = releaseWorkflow.indexOf('  upgrade:');
  assert.ok(winStart !== -1 && winEnd > winStart);
  const winJob = releaseWorkflow.slice(winStart, winEnd);

  const installIdx = winJob.indexOf('Install and launch the candidate on the disposable runner');
  const selfcheckIdx = winJob.indexOf('Verify Release in-app updater preparation self-check');
  const uploadIdx = winJob.indexOf('uses: actions/upload-artifact@v4');
  assert.ok(installIdx !== -1 && selfcheckIdx !== -1 && uploadIdx !== -1);
  assert.ok(
    installIdx < selfcheckIdx && selfcheckIdx < uploadIdx,
    'Release updater self-check must run after candidate install and strictly before artifact upload / publish_r2',
  );
  assert.match(winJob, /node scripts\/verify-release-updater-selfcheck\.mjs --exe \$exe/);
});

test('verify-release-updater-selfcheck runs loopback manifest/payload verification and fails closed on Release-only InsecureTransportProtocol', async t => {
  const { runReleaseUpdaterSelfCheck, validateSelfCheckReport } = await import(
    './verify-release-updater-selfcheck.mjs'
  );
  const dir = await scratch(t);
  const fakeExe = join(dir, 'AgenTeam.exe');
  await writeFile(fakeExe, 'fake-release-binary');

  // 1. Positive path: simulated Release binary fetches manifest twice (check + prepare_install),
  // fetches signed payload once, verifies signature, constructs plugin Update, writes report, exits 0.
  const passResult = await runReleaseUpdaterSelfCheck({
    executablePath: fakeExe,
    expectedVersion: '99.99.99',
    spawnCommand: async (_exe, args, options) => {
      assert.equal(options.env.AGENTEAM_QA_ALLOW_REAL_UPDATES, '1');
      assert.ok(args.includes('--qa-sandbox'));
      assert.ok(args.includes('--agenteam-updater-selfcheck'));
      const manifestUrl = args[args.indexOf('--manifest-url') + 1];
      const resultFile = args[args.indexOf('--result-file') + 1];
      assert.match(manifestUrl, /^http:\/\/127\.0\.0\.1:\d+\/latest\.json$/);

      const firstManifestRes = await fetch(manifestUrl);
      assert.equal(firstManifestRes.status, 200);
      const manifest = await firstManifestRes.json();
      const payloadRes = await fetch(manifest.platforms['windows-x86_64'].url);
      assert.equal(payloadRes.status, 200);
      const payloadBuf = Buffer.from(await payloadRes.arrayBuffer());

      const secondManifestRes = await fetch(manifestUrl);
      assert.equal(secondManifestRes.status, 200);

      await writeFile(
        resultFile,
        JSON.stringify({
          ok: true,
          releaseBuild: true,
          runningVersion: '0.8.19',
          target: 'windows-x86_64',
          preparedVersion: '99.99.99',
          preparedBytes: payloadBuf.length,
          signatureVerified: true,
          pluginUpdateConstructed: true,
          error: null,
        }),
      );
      return { code: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
    },
  });
  assert.equal(passResult.report.ok, true);
  assert.equal(passResult.manifestRequests, 2);
  assert.equal(passResult.payloadRequests, 1);

  // 2. Negative path: simulated PR #315 regression (Release-only InsecureTransportProtocol)
  // MUST fail closed and block publish_r2.
  await assert.rejects(
    runReleaseUpdaterSelfCheck({
      executablePath: fakeExe,
      expectedVersion: '99.99.99',
      spawnCommand: async (_exe, args) => {
        const resultFile = args[args.indexOf('--result-file') + 1];
        await writeFile(
          resultFile,
          JSON.stringify({
            ok: false,
            releaseBuild: true,
            runningVersion: '0.8.19',
            target: 'windows-x86_64',
            preparedVersion: null,
            preparedBytes: 0,
            signatureVerified: false,
            pluginUpdateConstructed: false,
            error: 'prepare_install failed: SERVER_ERROR (InsecureTransportProtocol)',
          }),
        );
        return { code: 1, signal: null, timedOut: false, stdout: '', stderr: '' };
      },
    }),
    /InsecureTransportProtocol/,
  );

  // 3. Report validator rejects non-Release build or insufficient loopback manifest fetches.
  assert.throws(
    () =>
      validateSelfCheckReport(
        {
          ok: true,
          releaseBuild: false,
          preparedVersion: '99.99.99',
          preparedBytes: 4096,
          signatureVerified: true,
          pluginUpdateConstructed: true,
        },
        { expectedVersion: '99.99.99', expectedBytes: 4096, manifestRequests: 2, payloadRequests: 1 },
      ),
    /non-Release/,
  );
  assert.throws(
    () =>
      validateSelfCheckReport(
        {
          ok: true,
          releaseBuild: true,
          preparedVersion: '99.99.99',
          preparedBytes: 4096,
          signatureVerified: true,
          pluginUpdateConstructed: true,
        },
        { expectedVersion: '99.99.99', expectedBytes: 4096, manifestRequests: 1, payloadRequests: 1 },
      ),
    /at least 2 loopback manifest fetches/,
  );
});
